/**
 * The CapySpark process (docs/agent-runtime-design.md, "协议"): one per agent,
 * started by lib/agent/capyspark-process.ts. JSONL on stdio:
 *
 *   server → CapySpark   { id, type: <command>, … }       (pi's RPC command names)
 *                        { type: "host_response", id, reply }
 *   CapySpark → server   { type: "response", id, command, success, data | error }
 *                        pi-shaped events, and { type: "ready" } at start
 *                        { type: "host_request", id, request } / { type: "host_cancel", id }
 *
 * The first command is `init` with the agent's configuration (CapySparkConfig).
 */

import type { ImageContent } from "@earendil-works/pi-ai";

import { AgentTerminal } from "./terminal";
import type { ServerReply, ServerRequest } from "../lib/agent/approval-shared";
import type { AudioContent } from "../lib/agent/audio";
import { CAPYSPARK_PROTOCOL, type HostReply, type HostRequest, type CapySparkConfig } from "../lib/agent/capyspark-protocol";
import type { BoundaryRules } from "../lib/workspace/boundary";
import { realpathDeep } from "../lib/workspace/paths";
import { sandboxArgs } from "../lib/workspace/sandbox";
import { HOME_WORKSPACE_ID } from "../lib/workspace/workspace-config";
import { readJsonl, response, writeJsonl, type Json } from "./jsonl";
import { SocketGateway, type ModelGateway } from "./llm";
import { activityModule, deniedNote } from "./modules/activity";
import { browserModule } from "./modules/browser";
import { groupModule, workspacesModule } from "./modules/context";
import { desktopModule } from "./modules/desktop";
import { dreamModule } from "./modules/dream";
import { documentsModule } from "./modules/documents";
import { knowledgeModule } from "./modules/knowledge";
import { mcpModule } from "./modules/mcp";
import { memoryModule } from "./modules/memory";
import { permissionModule } from "./modules/permission";
import { profileModule } from "./modules/profile";
import { sessionsModule } from "./modules/sessions";
import { subSessionsModule } from "./modules/subsessions";
import { sudoModule } from "./modules/sudo";
import type { HostClient, ModuleFactory } from "./modules/types";
import { preferOomKill } from "./oom";
import { releaseOldRecordings, releasePrunedScreenshots } from "./pruning";
import { boundaryRules, sandboxSpec } from "./sandbox";
import { ScriptedGateway } from "./script-model";
import { AgentSession } from "./session";
import { processImage, type ProcessedImage } from "./tools/images";
import type { ImageResizeLimits, TerminalBackend } from "./tools/types";

const out = (record: Json) => writeJsonl(process.stdout, record);
const log = (message: string) => process.stderr.write(`[capyspark] ${message}\n`);

/** Requests to the server over stdio. */
class StdioHost implements HostClient {
  private pending = new Map<string, (reply: HostReply) => void>();
  private next = 1;

  request(request: HostRequest, signal?: AbortSignal): Promise<HostReply> {
    if (signal?.aborted) return Promise.resolve({ cancelled: true });
    const id = `h${this.next++}`;
    return new Promise((resolve) => {
      const done = (reply: HostReply) => {
        signal?.removeEventListener("abort", cancel);
        this.pending.delete(id);
        resolve(reply);
      };
      const cancel = () => {
        if (!this.pending.has(id)) return;
        out({ type: "host_cancel", id });
        done({ cancelled: true });
      };
      this.pending.set(id, done);
      signal?.addEventListener("abort", cancel, { once: true });
      if (!out({ type: "host_request", id, request })) done({ cancelled: true });
    });
  }

  async server<T extends ServerReply>(request: ServerRequest, fallback: T, signal?: AbortSignal): Promise<T> {
    const reply = await this.request({ kind: "server", request }, signal);
    if (signal?.aborted) throw new Error("aborted");
    return "server" in reply ? (reply.server as T) : fallback;
  }

  resolve(record: Json) {
    this.pending.get(String(record.id))?.((record.reply ?? { cancelled: true }) as HostReply);
  }

  /** Withdraw every open request (abort, new session, shutdown): the server closes their cards. */
  cancelAll() {
    for (const [id, done] of [...this.pending.entries()]) {
      out({ type: "host_cancel", id });
      done({ cancelled: true });
    }
  }
}

// Before anything is started: the processes this one starts inherit it (capyspark/oom.ts).
preferOomKill();

const host = new StdioHost();
let session: AgentSession | null = null;
let gateway: ModelGateway | null = null;

function createTerminal(config: CapySparkConfig, rules: BoundaryRules) {
  const sandbox = sandboxSpec(config, rules);
  // Files a command changes are looked for in the writable workspaces (not in the whole home directory).
  const watched = config.workspaces
    .filter((workspace) => workspace.access === "write" && workspace.id !== HOME_WORKSPACE_ID)
    .map((workspace) => realpathDeep(workspace.path));
  return new AgentTerminal(config.paths.terminalDir, config.paths.terminalRunner, {
    sandbox: sandbox ? (job) => sandboxArgs(sandbox, job) : undefined,
    watch: watched.length ? watched : undefined,
    onChanged: (files) => void host.server({ op: "files_changed", paths: files, tool: "bash" }, { ok: true }).catch(() => {}),
    socket: config.paths.tmuxSocket,
    title: config.desktop.terminalTitle,
    window: config.desktop.mode !== "none",
    beforeOpenWindow: async (signal) => {
      // An aborted command (or a note that stops waiting) withdraws its place in the queue.
      await host.server({ op: "acquire", tool: "terminal", force: true }, { ok: true }, signal).catch(() => {});
    },
  });
}

/** A new image fitted to the model's limits, with pi's notes for the prompt (the session adds them). */
function normalizeImage(image: ImageContent, limits: ImageResizeLimits): Promise<ProcessedImage> {
  return processImage(Buffer.from(image.data, "base64"), image.mimeType, limits);
}

async function init(config: CapySparkConfig) {
  if (session) throw new Error("CapySpark is already initialized.");
  if (config.protocol !== CAPYSPARK_PROTOCOL) throw new Error(`Unsupported protocol ${String(config.protocol)}.`);
  process.chdir(config.cwd);
  const rules = boundaryRules(config);
  const terminal = createTerminal(config, rules);
  const backend: TerminalBackend = terminal.operations();
  const socketGateway = new SocketGateway(config.gateway.socket, config.gateway.token);
  // An agent test's process also has the scripted model (capyspark/script-model.ts).
  gateway = config.selfTest ? new ScriptedGateway(socketGateway) : socketGateway;
  const modules: ModuleFactory[] = [
    // First: it turns read/write on Office files to the document tools before anyone is asked about them.
    (context) => documentsModule(context),
    // Knowledge bases mounted on the agent: read through the server, nothing to approve.
    (context) => knowledgeModule(context),
    // Before the permission module: it names the element a ref points at, for the approval card and the reviewer.
    // None with browser-harness: the agent drives its gated Chrome with `bh` (the built-in skill says how).
    (context) => (config.browser?.mode === "harness" ? null : browserModule(context)),
    (context) => permissionModule(context, {
      rules,
      sandbox: config.boundary.mode !== "off" && config.boundary.sandbox,
      onDenied: (action) => void terminal.note(deniedNote(action)).catch(() => {}),
    }),
    sudoModule,
    (context) => activityModule(context, terminal),
    (context) => mcpModule(context),
    // The user profile comes before the group and the agent's memory in the prompt.
    (context) => profileModule(context),
    (context) => groupModule(context),
    (context) => memoryModule(context),
    (context) => dreamModule(context),
    // The agent's other chat tabs: the parallel_sessions section, sessions_list and session_send.
    (context) => sessionsModule(context),
    // Sub-sessions: session_spawn and session_wait in a chat; the sub_session section in a sub-session.
    (context) => subSessionsModule(context),
    (context) => workspacesModule(context),
    (context) => desktopModule(context),
  ];
  session = new AgentSession(config, {
    gateway,
    host,
    emit: out,
    terminal: backend,
    modules,
    log,
    transformContext: (messages) => releaseOldRecordings(releasePrunedScreenshots(messages)),
    normalizeImage,
  });
  if (gateway instanceof SocketGateway) gateway.onAudioRefused = (model) => session?.audioRefused(model);
  await session.init();
  return session.state();
}

function requireSession(): AgentSession {
  if (!session) throw new Error("CapySpark is not initialized.");
  return session;
}

async function handle(record: Json): Promise<unknown> {
  switch (record.type) {
    case "init":
      return init(record.config as CapySparkConfig);
    case "prompt": {
      const disposition = await requireSession().prompt(
        String(record.message ?? ""),
        Array.isArray(record.images) ? (record.images as ImageContent[]) : undefined,
        record.streamingBehavior === "steer" || record.streamingBehavior === "followUp" ? record.streamingBehavior : undefined,
        record.budget as never,
        Array.isArray(record.audio) ? (record.audio as AudioContent[]) : undefined,
      );
      return { disposition };
    }
    case "inject":
      requireSession().inject((record.messages ?? []) as never, record.deliver === "followUp" ? "followUp" : "context", record.budget as never);
      return {};
    case "abort":
      host.cancelAll();
      await requireSession().abort();
      return {};
    case "clear_queue":
      requireSession().clearQueue();
      return {};
    case "new_session":
      host.cancelAll();
      await requireSession().newSession();
      return { cancelled: false };
    case "switch_session":
      host.cancelAll();
      await requireSession().switchSession(String(record.sessionPath ?? ""));
      return { cancelled: false };
    case "set_model":
      return requireSession().setModel(String(record.provider), String(record.modelId));
    case "set_thinking_level":
      requireSession().setThinkingLevel(record.level as never);
      return {};
    case "compact":
      await requireSession().compact(typeof record.customInstructions === "string" ? record.customInstructions : undefined);
      return {};
    case "configure":
      requireSession().configure((record.config ?? {}) as never);
      return {};
    case "get_state":
      return requireSession().state();
    case "get_entries":
      return requireSession().entries(typeof record.since === "string" ? record.since : undefined);
    case "get_session_stats":
      return requireSession().sessionStats();
    case "get_last_assistant_text":
      return { text: requireSession().lastAssistantText() };
    case "get_available_models":
      return requireSession().availableModels();
    case "get_capabilities":
      return requireSession().capabilities();
    default:
      throw new Error(`Unknown command: ${String(record.type)}`);
  }
}

async function shutdown(code = 0) {
  host.cancelAll();
  try {
    await session?.dispose();
  } finally {
    gateway?.close();
    process.exit(code);
  }
}

readJsonl(process.stdin, (record) => {
  if (record.type === "host_response") {
    host.resolve(record);
    return;
  }
  void handle(record)
    .then((data) => out(response(record.id, String(record.type), { data })))
    .catch((error: Error) => out(response(record.id, String(record.type), { error: error.message })));
}, () => void shutdown());
process.on("SIGTERM", () => void shutdown());
process.on("SIGHUP", () => void shutdown());
process.on("uncaughtException", (error) => log(`uncaught: ${error.stack ?? error.message}`));
process.on("unhandledRejection", (error) => log(`unhandled: ${(error as Error)?.stack ?? String(error)}`));

out({ type: "ready", protocol: CAPYSPARK_PROTOCOL });
