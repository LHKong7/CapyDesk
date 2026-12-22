/**
 * MCP servers (docs/agent-runtime-design.md, "MCP"): what pi's built-in MCP
 * extension does for a session — connections, how tools reach the model,
 * `tool_search`, the resource tools, the `mcp_servers` prompt section and the
 * server log. Adapted from pi-coding-agent (MIT):
 * dist/extensions/mcp/{index,runtime,tools,resources,log}.js.
 *
 * The configuration comes from the model gateway (`mcp.config`): validated,
 * with `${VAR}` and `!command` values resolved. HTTP servers that sign in get
 * their access tokens from it as well (`mcp.authorize`); refresh tokens never
 * reach this process.
 *
 * When servers connect: HTTP servers and stdio servers with `direct` tools
 * when the module starts; the first run waits up to 10 s for servers whose
 * tools are declared to the model. A stdio server whose tools are all found
 * with `tool_search` starts when first needed (a search, a resource tool, a
 * call), and a stdio server unused for 10 minutes is stopped; its tools stay
 * known and the next call starts it again. stdio servers run in the agent's
 * sandbox (bwrap), in the primary workspace, with the workspaces as MCP roots.
 *
 * Exposure: `direct` tools are declared like built-in tools; `deferred` ones
 * (and pi's default `codemode`, as CapySpark has no code mode) once `tool_search`
 * found them, and from then on for the rest of the session (also after a
 * restart: the tools the conversation declared stay); `hidden` never. A tool
 * whose parameter names providers reject is never declared either (it would
 * make every request fail); the user is told once.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { getCurrentTools, type Tool as DeclaredTool } from "@earendil-works/pi-ai";
import {
  createMcpToolName,
  isMcpInputSchemaDeclarable,
  JSON_RPC_ERROR_CODES,
  limitMcpContent,
  McpAuthRequiredError,
  McpClient,
  McpError,
  McpHttpError,
  McpInitializeRejectedError,
  McpSessionExpiredError,
  McpTimeoutError,
  normalizeMcpInputSchema,
  PipeTransport,
  STATELESS_PROTOCOL_VERSION,
  StreamableHttpTransport,
  toLlmContent,
  type AuthProvider,
  type CallToolResult,
  type ContentBlock,
  type LlmContent,
  type McpPipe,
  type McpPipeHandlers,
  type McpTransport,
  type Resource,
  type ResourceTemplate,
  type Tool as McpTool,
} from "@earendil-works/pi-mcp";

import type { CapySparkConfig } from "../../lib/agent/capyspark-protocol";
import type { McpApproval } from "../../lib/agent/protocol";
import { sandboxCommandArgs } from "../../lib/workspace/sandbox";
import {
  configuredExposures,
  hasDeferredTools,
  hasDirectTools,
  capySparkExposure,
  toolApproval,
  toolExposure,
  type McpAuthorizeReply,
  type McpConfigReply,
  type McpResolvedServer,
} from "../mcp-config";
import { mcpFetch } from "../mcp-http";
import { rankTools, searchDocument } from "../mcp-search";
import { sandboxSpec } from "../sandbox";
import { readCapySparkSettings } from "../settings";
import { formatSize } from "../tools/truncate";
import type { JsonSchema, ToolContext, ToolDef, ToolResult } from "../tools/types";
import type { CapySparkModule, ModuleContext } from "./types";

const CLIENT = { name: "CapySpark", version: process.env.npm_package_version || "0.0.0" };
const DEFAULT_TIMEOUT_SECONDS = 60;
const STARTUP_WAIT_MS = 10_000;
const IDLE_STOP_MS = 10 * 60_000;
const STDERR_TAIL_CHARS = 2_000;
/** Delays between attempts to connect to an HTTP server after a transient error. */
const CONNECT_RETRY_DELAYS_MS = [250, 1_000];
/**
 * Delays before reopening the tool change subscription of a server on MCP 2026-07-28 after it ended, by the
 * number of ends in a row; one open longer than the last delay resets the count. After the last, tool changes
 * are not followed until the next connection.
 */
const LISTEN_RETRY_DELAYS_MS = [1_000, 5_000, 30_000];
/** Bounds connecting to a stdio server started again after it rejected `initialize` (it answered once already). */
const RESTART_CONNECT_TIMEOUT_MS = 10_000;
const KILL_AFTER_MS = 2_000;
const MAX_LOG_BYTES = 5 * 1024 * 1024;
/** Characters of a server description in the prompt section, and of the whole section (pi's limits). */
const MAX_SERVER_DESCRIPTION_CHARS = 250;
const MAX_SERVERS_SECTION_CHARS = 4096;

export const TOOL_SEARCH_TOOL = "tool_search";
export const DEFAULT_TOOL_SEARCH_LIMIT = 8;
export const LIST_MCP_RESOURCES_TOOL = "list_mcp_resources";
export const LIST_MCP_RESOURCE_TEMPLATES_TOOL = "list_mcp_resource_templates";
export const READ_MCP_RESOURCE_TOOL = "read_mcp_resource";
const RESOURCE_TOOLS = new Set([LIST_MCP_RESOURCES_TOOL, LIST_MCP_RESOURCE_TEMPLATES_TOOL, READ_MCP_RESOURCE_TOOL]);

export interface McpModuleOptions {
  /** How a server is reached instead of the default transports (tests: an in-memory pair). */
  createTransport?(server: McpResolvedServer): McpTransport | Promise<McpTransport>;
  /** How long the first run waits for servers with declared tools. */
  startupWaitMs?: number;
  /** After how long without calls a stdio server is stopped. */
  idleStopMs?: number;
}

type ConnectionState = "idle" | "connecting" | "connected" | "failed" | "needs-auth" | "disconnected" | "closed";

interface Server {
  entry: McpResolvedServer;
  state: ConnectionState;
  error?: string;
  client?: McpClient;
  opening?: Promise<McpClient>;
  /** The latest connection attempt, settled whatever happened. */
  ready?: Promise<void>;
  /** The tools it offered when last connected; kept while a stdio server is stopped. */
  tools: McpTool[];
  /** MCP tool name → the name the model sees. */
  names: Map<string, string>;
  /** The tool definitions, by the name the model sees. */
  defs: Map<string, ToolDef>;
  /** MCP tools the model can't be given: providers reject their parameter names. */
  undeclarable: Set<string>;
  toolsKnown: boolean;
  hasResources: boolean;
  instructions?: string;
  /** Calls in flight; an idle stop waits for none. */
  busy: number;
  idleTimer?: ReturnType<typeof setTimeout>;
}

/** The user has to sign in on the settings page (the gateway could not refresh the tokens). */
class SignInRequiredError extends Error {}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
const firstLine = (text: string) => (text.split("\n", 1)[0] ?? "").trim();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** pi-mcp's `mcpNamespace`: `mcp__<server>` with `-` as `_`. */
const namespaceOf = (server: string) => `mcp__${server.replace(/-/g, "_")}`;

/** Network failures and overloaded or restarting servers, worth another attempt. */
function isTransientError(error: unknown): boolean {
  if (error instanceof McpHttpError) return error.status === 408 || error.status === 429 || (error.status >= 500 && error.status !== 501);
  return error instanceof TypeError;
}

function signInMessage(server: string): string {
  return `MCP server "${server}" requires sign-in. The user can sign in on CapyDesk's settings page (模型服务 → MCP 服务器).`;
}

// --- the server log (pi's log.js) --------------------------------------------------------------

/** One `notifications/message` as a log line; continuation lines are indented. */
export function formatLogLine(server: string, params: unknown, now = new Date()): string {
  const message = typeof params === "object" && params !== null && !Array.isArray(params) ? (params as Record<string, unknown>) : { data: params };
  const level = typeof message.level === "string" ? message.level : "info";
  const logger = typeof message.logger === "string" && message.logger ? ` ${message.logger}:` : "";
  let data: string;
  try {
    data = typeof message.data === "string" ? message.data : JSON.stringify(message.data) ?? String(message.data);
  } catch {
    data = String(message.data);
  }
  return `${now.toISOString()} [${server}] ${level}${logger} ${data.replace(/\r?\n/g, "\n    ")}\n`;
}

/** Appends server log messages to mcp.log, rotated to mcp.log.1 past 5 MB. Errors are ignored. */
class ServerLog {
  private size: number | undefined;

  constructor(readonly file: string) {}

  private currentSize(): number {
    try {
      return fs.statSync(this.file).size;
    } catch {
      return 0;
    }
  }

  write(server: string, params: unknown) {
    const line = formatLogLine(server, params);
    try {
      if (this.size === undefined) {
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        this.size = this.currentSize();
      }
      if (this.size > MAX_LOG_BYTES) {
        // Another process may have rotated it already.
        if (this.currentSize() > MAX_LOG_BYTES) fs.renameSync(this.file, `${this.file}.1`);
        this.size = this.currentSize();
      }
      fs.appendFileSync(this.file, line);
      this.size += Buffer.byteLength(line);
    } catch {
      /* the log is best effort */
    }
  }
}

// --- stdio servers --------------------------------------------------------------------------------

/** Process groups of running stdio servers, killed if CapySpark exits without closing them. */
const liveGroups = new Set<number>();
let exitHook = false;

function killGroup(pid: number, signal: NodeJS.Signals) {
  try {
    // The whole group, so wrappers like npx, uvx or bwrap do not leave the server behind.
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      /* gone */
    }
  }
}

/** How a stdio server is started: in the agent's sandbox when it has one, in the primary workspace. */
export function stdioLaunch(server: McpResolvedServer, config: CapySparkConfig): { argv: string[]; cwd: string; env: Record<string, string> } {
  const transport = server.transport;
  if (transport.type !== "stdio") throw new Error(`MCP server "${server.name}" is not a stdio server.`);
  const cwd = path.resolve(config.cwd, transport.cwd ?? ".");
  const spec = sandboxSpec(config);
  const sandbox = spec ? sandboxCommandArgs(spec, cwd) : null;
  const command = [transport.command, ...transport.args];
  return { argv: sandbox ? ["bwrap", ...sandbox, ...command] : command, cwd, env: transport.env };
}

/** Start a program in its own process group, as an McpPipe for PipeTransport. */
function openProcess(launch: { argv: string[]; cwd: string; env: Record<string, string> }, handlers: McpPipeHandlers): Promise<McpPipe> {
  return new Promise((resolve, reject) => {
    const [command, ...args] = launch.argv;
    const child = spawn(command, args, { cwd: launch.cwd, env: { ...process.env, ...launch.env }, stdio: ["pipe", "pipe", "pipe"], detached: true });
    child.stdout.on("data", (chunk: Buffer) => handlers.onStdout(chunk));
    child.stderr.on("data", (chunk: Buffer) => handlers.onStderr(chunk));
    child.stdin.on("error", () => {});
    child.once("error", reject);
    child.once("spawn", () => {
      child.off("error", reject);
      child.on("error", () => {});
      const pid = child.pid!;
      liveGroups.add(pid);
      if (!exitHook) {
        exitHook = true;
        process.once("exit", () => {
          for (const group of liveGroups) killGroup(group, "SIGKILL");
        });
      }
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const exited = new Promise<void>((done) => {
        // Not "exit": children of the server can outlive it while still holding its pipes.
        child.once("close", () => {
          clearTimeout(killTimer);
          liveGroups.delete(pid);
          killGroup(pid, "SIGTERM");
          done();
        });
      });
      resolve({
        write: (data) => {
          child.stdin.write(data);
        },
        closeStdin: () => child.stdin.end(),
        close: () => {
          killGroup(pid, "SIGTERM");
          killTimer ??= setTimeout(() => killGroup(pid, "SIGKILL"), KILL_AFTER_MS);
          killTimer.unref?.();
        },
        exited,
      });
    });
  });
}

// --- results -----------------------------------------------------------------------------------------

type Content = ToolResult["content"];

/** Saves full outputs to the agent's scratch directory, named as the model sees it. */
function outputSaver(ctx: Pick<ToolContext, "tmpDir" | "tmpDirShown">) {
  return async (data: string | Uint8Array, extension: string) => {
    await fs.promises.mkdir(ctx.tmpDir, { recursive: true, mode: 0o700 });
    const name = `mcp-${Date.now()}-${randomBytes(4).toString("hex")}${extension}`;
    await fs.promises.writeFile(path.join(ctx.tmpDir, name), data, { mode: 0o600 });
    return path.join(ctx.tmpDirShown, name);
  };
}

/** File extension for a saved binary resource: the one its URI ends in, else `.bin`. */
function extensionOf(uri: string): string {
  let pathname = uri;
  try {
    pathname = new URL(uri).pathname;
  } catch {
    /* not a URL */
  }
  return /\.[A-Za-z0-9]{1,8}$/.exec(pathname)?.[0] ?? ".bin";
}

/** Blobs of these types are shown as text. */
function isTextMimeType(mimeType: string | undefined): boolean {
  if (!mimeType) return false;
  const type = mimeType.split(";", 1)[0].trim().toLowerCase();
  return type.startsWith("text/") || type === "application/json" || type.endsWith("+json") || type.endsWith("+xml");
}

const textOf = (content: LlmContent[]) => content.filter((block) => block.type === "text").map((block) => (block as { text: string }).text).join("\n");

// --- the module -------------------------------------------------------------------------------------------

export function mcpModule(context: ModuleContext, options: McpModuleOptions = {}): CapySparkModule | null {
  const { config, gateway, session } = context;
  // An empty list: this agent uses no MCP server.
  if (!gateway || (config.mcp.servers && config.mcp.servers.length === 0)) return null;
  const startupWaitMs = options.startupWaitMs ?? STARTUP_WAIT_MS;
  const idleStopMs = options.idleStopMs ?? IDLE_STOP_MS;

  let servers: Server[] = [];
  let configErrors: string[] = [];
  let serverLog: ServerLog | null = null;
  let closed = false;
  let waitedForStartup = false;
  /** Clients still connecting, closed at once on dispose. */
  const connecting = new Set<McpClient>();
  /** Pending, done, or failed (asked again before the next run). */
  let loading: Promise<boolean> | null = null;
  /** CapySpark tool name → `<server>\0<tool>`, so names stay unique and stable for the session. */
  const toolOwners = new Map<string, string>();
  /** `server\0tool` of the undeclarable tools the user was told about. */
  const toldUndeclarable = new Set<string>();
  /** Tools `tool_search` loaded (and MCP tools the conversation already declared): declared from then on. */
  const loaded = new Set<string>();
  /** Declarations of MCP tools from the conversation, used until their server connects. */
  const restored = new Map<string, DeclaredTool>();

  const timeoutMs = (server: Server) => (server.entry.timeout ?? DEFAULT_TIMEOUT_SECONDS) * 1000;
  const isHidden = (server: Server) => (server.entry.exposure ?? "codemode") === "hidden";

  /** The agent's workspaces, as MCP roots. */
  function roots() {
    const workspaces = config.workspaces.length ? config.workspaces : [{ path: config.cwd, name: path.basename(config.cwd) }];
    return workspaces.map((workspace) => ({ uri: pathToFileURL(workspace.path).href, name: workspace.name }));
  }

  function load(): Promise<boolean> {
    loading ??= gateway!.request<McpConfigReply>({ type: "mcp.config", ...(config.mcp.servers ? { servers: config.mcp.servers } : {}) }).then(
      (reply) => {
        if (closed) return true;
        configErrors = reply.errors;
        serverLog = new ServerLog(reply.logPath);
        servers = reply.servers.map((entry) => ({
          entry,
          state: entry.error ? "failed" : "idle",
          ...(entry.error ? { error: entry.error } : {}),
          tools: [],
          names: new Map(),
          defs: new Map(),
          undeclarable: new Set(),
          toolsKnown: false,
          hasResources: false,
          busy: 0,
        }));
        startEager();
        return true;
      },
      (error) => {
        context.log(`MCP configuration could not be read: ${errorMessage(error)}`);
        loading = null;
        return false;
      },
    );
    return loading;
  }

  /**
   * HTTP servers and stdio servers with `direct` tools connect in the
   * background (servers whose tools are all hidden never do); problems are
   * reported once.
   */
  function startEager() {
    const eager = servers.filter((server) => !server.entry.error
      && [...configuredExposures(server.entry)].some((exposure) => exposure !== "hidden")
      && (server.entry.transport.type === "http" || hasDirectTools(server.entry)));
    void Promise.all(eager.map(ensure)).then(() => reportProblems(eager));
  }

  function reportProblems(checked: Server[]) {
    if (closed) return;
    const lines = configErrors.map((error) => `配置：${error}`);
    for (const server of servers) {
      if (server.state === "needs-auth") lines.push(`${server.entry.name}：需要登录`);
      else if (server.state === "failed" && (checked.includes(server) || server.entry.error)) {
        lines.push(`${server.entry.name}：连接失败（${firstLine(server.error ?? "未知错误")}）`);
      }
    }
    if (lines.length) session.notify("warning", `MCP 服务器需要处理：\n${lines.map((line) => `  ${line}`).join("\n")}\n可以在“模型服务 → MCP 服务器”里查看。`);
  }

  // --- connections ---------------------------------------------------------------------------------

  async function createTransport(server: Server): Promise<McpTransport> {
    if (options.createTransport) return options.createTransport(server.entry);
    const transport = server.entry.transport;
    if (transport.type === "stdio") {
      const launch = stdioLaunch(server.entry, config);
      return new PipeTransport({ open: (handlers) => openProcess(launch, handlers) });
    }
    // The gateway's network settings (proxy variables, HTTP/1.1, idle timeout from settings.json).
    const fetch = await mcpFetch(readCapySparkSettings(config.paths.capySparkDir).httpIdleTimeoutMs);
    return new StreamableHttpTransport({
      url: transport.url,
      headers: transport.headers,
      fetch,
      ...(transport.auth === "none" ? {} : { authProvider: authProvider(server.entry.name) }),
    });
  }

  /** Tokens from the gateway; after a 401 (or 403 asking for more scope) the gateway refreshes them once. */
  function authProvider(name: string): AuthProvider {
    return {
      token: async () => (await gateway!.request<McpAuthorizeReply>({ type: "mcp.authorize", server: name })).token,
      onUnauthorized: async (unauthorized) => {
        const reply = await gateway!.request<McpAuthorizeReply>({
          type: "mcp.authorize",
          server: name,
          refresh: true,
          token: unauthorized.token,
          status: unauthorized.response.status,
          wwwAuthenticate: unauthorized.response.headers.get("www-authenticate") ?? undefined,
        });
        if (reply.signIn) throw new SignInRequiredError(signInMessage(name));
      },
    };
  }

  /** Connect (or reuse the connection); fails with the reason, which also shows in the server's state. */
  function connect(server: Server): Promise<McpClient> {
    if (closed) return Promise.reject(new Error(`MCP server "${server.entry.name}" is shut down.`));
    if (server.entry.error) return Promise.reject(new Error(`MCP server "${server.entry.name}" cannot start: ${server.entry.error}`));
    if (server.client?.connectionState === "connected") return Promise.resolve(server.client);
    server.opening ??= open(server).finally(() => {
      server.opening = undefined;
    });
    return server.opening;
  }

  /** Connect in the background; `server.ready` settles when it connected or failed. */
  function ensure(server: Server): Promise<void> {
    if (server.client?.connectionState === "connected") return Promise.resolve();
    const ready = connect(server).then(() => undefined, () => undefined);
    server.ready = ready;
    return ready;
  }

  async function open(server: Server): Promise<McpClient> {
    server.state = "connecting";
    const stdio = server.entry.transport.type === "stdio";
    const retries = stdio ? [] : CONNECT_RETRY_DELAYS_MS;
    /** Set once a stdio server was started again with the stateless revision; reported if that fails too. */
    let rejected: Error | undefined;
    for (let attempt = 0; ; ) {
      try {
        return await connectOnce(server, rejected !== undefined);
      } catch (error) {
        // A stdio server that only speaks the stateless revision may exit after rejecting `initialize`: start
        // it once more with that revision. Not after a timeout: such a server ignores requests it doesn't know.
        if (stdio && !closed && !rejected && error instanceof McpInitializeRejectedError && !(error.discoverError instanceof McpTimeoutError)) {
          rejected = error;
          continue;
        }
        const reported = rejected ?? error;
        const delay = retries[attempt++];
        if (closed || delay === undefined || !isTransientError(error)) throw connectFailed(server, reported);
        await sleep(delay);
      }
    }
  }

  async function connectOnce(server: Server, stateless = false): Promise<McpClient> {
    const client = new McpClient({
      ...CLIENT,
      requestTimeoutMs: timeoutMs(server),
      roots,
      ...(stateless ? { protocol: STATELESS_PROTOCOL_VERSION, connectTimeoutMs: Math.min(RESTART_CONNECT_TIMEOUT_MS, timeoutMs(server)) } : {}),
      // Servers on the stateless revision send log messages only for requests that ask for them.
      ...(serverLog ? { logLevel: "info" as const } : {}),
    });
    connecting.add(client);
    const name = server.entry.name;
    client.onNotification("notifications/message", (params) => serverLog?.write(name, params));
    let transport: McpTransport | undefined;
    try {
      transport = await createTransport(server);
      await client.connect(transport);
      const pipe = transport instanceof PipeTransport ? transport : undefined;
      client.onNotification("notifications/tools/list_changed", () => void refreshTools(server, client));
      client.onClose(() => {
        // Dropped (not stopped by us): shown as disconnected; the next call reconnects.
        if (server.client !== client || closed) return;
        server.client = undefined;
        server.state = "disconnected";
        const stderr = pipe?.stderr.trim().slice(-STDERR_TAIL_CHARS);
        server.error = stderr ? `Connection closed\n${stderr}` : "Connection closed";
      });
      // Servers without the tools capability (prompts or resources only) do not answer tools/list.
      const tools = client.serverCapabilities?.tools ? await client.listTools() : [];
      if (closed) throw new Error("shut down while connecting");
      if (client.connectionState !== "connected") throw new Error("connection closed during setup");
      server.client = client;
      setTools(server, tools);
      server.hasResources = client.serverCapabilities?.resources !== undefined;
      server.instructions = client.instructions?.trim() || undefined;
      server.state = "connected";
      server.error = undefined;
      scheduleIdleStop(server);
      if (client.protocolVersion === STATELESS_PROTOCOL_VERSION && client.serverCapabilities?.tools?.listChanged) {
        void watchToolChanges(server, client);
      }
      return client;
    } catch (error) {
      await client.close().catch(() => {});
      await transport?.close().catch(() => {});
      if (transport instanceof PipeTransport) {
        const stderr = transport.stderr.trim().slice(-STDERR_TAIL_CHARS);
        if (stderr && !(error instanceof SignInRequiredError)) throw new Error(`${errorMessage(error)}\n${stderr}`);
      }
      throw error;
    } finally {
      connecting.delete(client);
    }
  }

  /**
   * Servers on MCP 2026-07-28 send tool list changes only on a `subscriptions/listen` stream (pi's
   * watchToolChanges): kept open while `client` is the connection, reopened when it ends, and the tools
   * read again after reopening, since changes in between were missed.
   */
  async function watchToolChanges(server: Server, client: McpClient) {
    const current = () => server.client === client && !closed && client.connectionState === "connected";
    const lastDelay = LISTEN_RETRY_DELAYS_MS.at(-1)!;
    let ends = 0;
    for (let opened = 0; current(); opened++) {
      const openedAt = Date.now();
      try {
        const subscription = await client.listen({ toolsListChanged: true });
        if (!subscription.notifications.toolsListChanged) {
          subscription.close();
          return;
        }
        if (opened > 0) void refreshTools(server, client);
        await subscription.closed;
      } catch {
        // Reopened below, like one that ended.
      }
      ends = Date.now() - openedAt > lastDelay ? 1 : ends + 1;
      const delay = LISTEN_RETRY_DELAYS_MS[ends - 1];
      if (delay === undefined || !current()) return;
      await sleep(delay);
    }
  }

  /** OAuth servers that still reject the request after a refresh need the user to sign in again. */
  function needsSignIn(server: Server, error: unknown): boolean {
    const transport = server.entry.transport;
    return error instanceof SignInRequiredError || (transport.type === "http" && transport.auth !== "none" && error instanceof McpAuthRequiredError);
  }

  function connectFailed(server: Server, error: unknown): Error {
    if (needsSignIn(server, error) && !closed) {
      server.state = "needs-auth";
      server.error = undefined;
      return new Error(signInMessage(server.entry.name));
    }
    server.state = closed ? "closed" : "failed";
    server.error = errorMessage(error);
    return new Error(`MCP server "${server.entry.name}" failed to connect: ${server.error}`);
  }

  async function dropClient(server: Server, client: McpClient) {
    if (server.client === client) server.client = undefined;
    await client.close().catch(() => {});
  }

  /**
   * Run a request, reconnecting when needed. Read-only requests are retried
   * once after a transient HTTP error; tool calls are not, since they may have run.
   */
  async function withClient<T>(server: Server, run: (client: McpClient) => Promise<T>, readOnly = false): Promise<T> {
    server.busy++;
    clearTimeout(server.idleTimer);
    try {
      for (let attempt = 1; ; attempt++) {
        const client = await connect(server);
        try {
          return await run(client);
        } catch (error) {
          if (readOnly && attempt === 1 && error instanceof McpHttpError && isTransientError(error)) {
            await sleep(CONNECT_RETRY_DELAYS_MS[0]);
            continue;
          }
          if (error instanceof McpSessionExpiredError && attempt === 1) {
            // The server no longer knows the session, so it did not run the request: retry on a new one.
            if (server.client === client) server.client = undefined;
            continue;
          }
          if (!needsSignIn(server, error)) throw error;
          await dropClient(server, client);
          server.state = "needs-auth";
          throw new Error(signInMessage(server.entry.name));
        }
      }
    } finally {
      server.busy--;
      scheduleIdleStop(server);
    }
  }

  /** A stdio server unused for a while is stopped to free memory; its tools stay known. */
  function scheduleIdleStop(server: Server) {
    if (server.entry.transport.type !== "stdio" || closed) return;
    clearTimeout(server.idleTimer);
    server.idleTimer = setTimeout(() => {
      const client = server.client;
      if (server.busy > 0 || !client) return;
      server.client = undefined;
      server.state = "idle";
      void client.close().catch(() => {});
    }, idleStopMs);
    server.idleTimer.unref?.();
  }

  async function refreshTools(server: Server, client: McpClient) {
    try {
      const tools = await client.listTools();
      if (server.client !== client || closed) return;
      setTools(server, tools);
    } catch (error) {
      server.error = `Failed to refresh tools: ${errorMessage(error)}`;
    }
  }

  /**
   * How a tool reaches the model. One whose parameter names providers reject is `hidden`: declared, it
   * would make every request fail (pi leaves such tools to its code mode, which CapySpark doesn't have).
   */
  function exposureOf(server: Server, toolName: string) {
    if (server.undeclarable.has(toolName)) return "hidden";
    return capySparkExposure(toolExposure(server.entry, toolName));
  }

  /** Say once per tool that it can't be used. */
  function reportUndeclarable(server: Server) {
    const fresh = [...server.undeclarable].filter((name) => !toldUndeclarable.has(`${server.entry.name}\0${name}`)
      && capySparkExposure(toolExposure(server.entry, name)) !== "hidden");
    if (!fresh.length) return;
    for (const name of fresh) toldUndeclarable.add(`${server.entry.name}\0${name}`);
    session.notify("warning", `MCP 服务器 ${server.entry.name} 的工具 ${fresh.join("、")} 用不了：参数名里有模型服务不接受的字符，已跳过。`);
  }

  /**
   * Name the server's tools `mcp__<server>__<tool>` (pi's rules): all tools
   * whose names sanitize alike get a hash suffix, and a name stays with its
   * tool for the session.
   */
  function setTools(server: Server, tools: McpTool[]) {
    const serverName = server.entry.name;
    const plain = [...new Set(tools.map((tool) => tool.name))].map((tool) => createMcpToolName(serverName, tool));
    const current = new Set<string>();
    const names = new Map<string, string>();
    for (const tool of tools) {
      const owner = `${serverName}\0${tool.name}`;
      const name = createMcpToolName(serverName, tool.name, (candidate) => {
        const existing = toolOwners.get(candidate);
        return (existing !== undefined && existing !== owner) || current.has(candidate) || plain.indexOf(candidate) !== plain.lastIndexOf(candidate);
      });
      toolOwners.set(name, owner);
      current.add(name);
      names.set(tool.name, name);
    }
    server.tools = tools;
    server.names = names;
    server.undeclarable = new Set(tools.filter((tool) => !isMcpInputSchemaDeclarable(tool.inputSchema)).map((tool) => tool.name));
    reportUndeclarable(server);
    server.defs = new Map(tools.map((tool) => [names.get(tool.name)!, serverToolDef(server, tool, names.get(tool.name)!)]));
    server.toolsKnown = true;
  }

  /** Wait for connection attempts, or until the call is aborted. */
  async function waitFor(attempts: Promise<void>[], signal?: AbortSignal) {
    if (!attempts.length) return;
    await new Promise<void>((resolve) => {
      if (signal?.aborted) return resolve();
      signal?.addEventListener("abort", () => resolve(), { once: true });
      void Promise.all(attempts).then(() => resolve());
    });
  }

  /** Start the servers whose tools are not known yet (never connected), and wait for them. */
  async function discover(list: Server[], signal?: AbortSignal) {
    await waitFor(list
      .filter((server) => !server.entry.error && !server.toolsKnown && (server.state === "idle" || server.state === "connecting"))
      .map(ensure), signal);
  }

  // --- tools ---------------------------------------------------------------------------------------------

  async function callTool(server: Server, toolName: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const serverName = server.entry.name;
    const result = await withClient(server, (client) => {
      if (!server.tools.some((tool) => tool.name === toolName) || exposureOf(server, toolName) === "hidden") {
        throw new Error(`MCP tool "${serverName}/${toolName}" is no longer available.`);
      }
      return client.callTool(toolName, args ?? {}, {
        signal: ctx.signal,
        timeoutMs: timeoutMs(server),
        onProgress: (progress) => {
          const total = progress.total === undefined ? "" : `/${progress.total}`;
          ctx.onUpdate({ content: [{ type: "text", text: progress.message ?? `Progress ${progress.progress}${total}` }], details: { server: serverName, tool: toolName } });
        },
      });
    });
    return convertResult(serverName, toolName, result as CallToolResult, ctx);
  }

  /** Model-facing content of one block: resource links name read_mcp_resource; binary resources go to files. */
  async function blockContent(serverName: string, block: ContentBlock, ctx: Pick<ToolContext, "tmpDir" | "tmpDirShown">): Promise<LlmContent[]> {
    if (block.type === "resource_link") {
      const details = [block.mimeType, block.size === undefined ? undefined : formatSize(block.size)].filter(Boolean);
      const readable = servers.some((server) => server.entry.name === serverName && server.hasResources && !isHidden(server));
      const read = readable ? `. Read it with ${READ_MCP_RESOURCE_TOOL} (server "${serverName}")` : "";
      const description = block.description ? `: ${block.description}` : "";
      return [{ type: "text", text: `[Resource ${block.uri} "${block.title ?? block.name}"${details.length ? ` (${details.join(", ")})` : ""}${description}${read}]` }];
    }
    if (block.type === "resource" && "blob" in block.resource && !block.resource.mimeType?.startsWith("image/")) {
      const { uri, mimeType, blob } = block.resource;
      const data = Buffer.from(blob, "base64");
      if (isTextMimeType(mimeType)) return [{ type: "text", text: data.toString("utf8") }];
      const kind = `${mimeType ?? "unknown type"}, ${formatSize(data.length)}`;
      try {
        const file = await outputSaver(ctx)(data, extensionOf(uri));
        return [{ type: "text", text: `[Binary resource ${uri} (${kind}) saved to ${file}]` }];
      } catch (error) {
        return [{ type: "text", text: `[Binary resource ${uri} (${kind}) could not be saved: ${errorMessage(error)}]` }];
      }
    }
    return toLlmContent({ content: [block] });
  }

  async function modelContent(serverName: string, blocks: ContentBlock[], ctx: Pick<ToolContext, "tmpDir" | "tmpDirShown">) {
    return (await Promise.all(blocks.map((block) => blockContent(serverName, block, ctx)))).flat();
  }

  /** pi's convertMcpResult: text and images, 20 KB of text at most (the full text saved), `isError` as an error result. */
  async function convertResult(serverName: string, toolName: string, result: CallToolResult, ctx: ToolContext): Promise<ToolResult> {
    // Without content blocks, toLlmContent falls back to the structured content as JSON.
    const converted = result.content?.length ? await modelContent(serverName, result.content, ctx) : toLlmContent(result);
    if (result.isError && textOf(converted) === "") converted.push({ type: "text", text: `MCP tool ${serverName}/${toolName} returned an error` });
    const { content, fullOutputPath } = await limitMcpContent(converted, outputSaver(ctx));
    return {
      content: content as Content,
      details: { server: serverName, tool: toolName, ...(fullOutputPath ? { fullOutputPath } : {}) },
      ...(result.isError ? { isError: true } : {}),
    };
  }

  function serverToolDef(server: Server, tool: McpTool, name: string): ToolDef {
    const serverName = server.entry.name;
    return {
      name,
      label: `${serverName}/${tool.name}`,
      description: tool.description?.trim() || tool.title || tool.annotations?.title || `MCP tool ${tool.name} from server ${serverName}`,
      parameters: normalizeMcpInputSchema(tool.inputSchema ?? {}),
      access: "exec",
      approval: toolApproval(server.entry, tool.name),
      execute: (_id, args, ctx) => callTool(server, tool.name, args as Record<string, unknown>, ctx),
    };
  }

  /** A tool the conversation declared, before its server connected in this process. */
  function restoredToolDef(server: Server, declared: DeclaredTool): ToolDef {
    const { approval = "review", toolApproval: overrides } = server.entry;
    // The MCP tool name (for `toolApproval`) is not known yet: approve unless every setting says never.
    const conservative: McpApproval = approval === "never" && !Object.values(overrides ?? {}).includes("review") ? "never" : "review";
    return {
      name: declared.name,
      label: `${server.entry.name}/${declared.name}`,
      description: declared.description,
      parameters: declared.parameters as unknown as JsonSchema,
      access: "exec",
      approval: conservative,
      execute: async (_id, args, ctx) => {
        await connect(server);
        const tool = server.tools.find((candidate) => server.names.get(candidate.name) === declared.name);
        if (!tool) throw new Error(`MCP tool "${declared.name}" is no longer available.`);
        return callTool(server, tool.name, args as Record<string, unknown>, ctx);
      },
    };
  }

  // --- resources (pi's resources.ts) ---------------------------------------------------------------------

  /** Servers whose resources the resource tools reach: offering resources, not hidden. */
  const resourceServers = () => servers.filter((server) => server.hasResources && !isHidden(server) && !server.entry.error);

  function findResourceServer(name: string): Server {
    const server = resourceServers().find((candidate) => candidate.entry.name === name);
    if (server) return server;
    const available = resourceServers().map((candidate) => candidate.entry.name).join(", ");
    throw new Error(`MCP server "${name}" has no resources${available ? `. Servers with resources: ${available}` : ""}`);
  }

  /** MCP App user interfaces (`ui://`, `profile=mcp-app`) are left out: nothing here renders them. */
  const isAppResource = (item: { uri?: string; uriTemplate?: string; mimeType?: string }) =>
    (item.uri ?? item.uriTemplate ?? "").startsWith("ui://") || /;\s*profile\s*=\s*"?mcp-app"?/i.test(item.mimeType ?? "");

  function listed(server: string, item: Resource | ResourceTemplate) {
    const rest: Record<string, unknown> = { ...item };
    delete rest._meta;
    delete rest.icons;
    return { server, ...rest };
  }

  function stringArgument(args: Record<string, unknown>, key: string): string | undefined {
    const value = args[key];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string") throw new Error(`${key} must be a string`);
    return value.trim() || undefined;
  }

  /** Servers that do not implement `resources/templates/list` have no templates. */
  async function withoutTemplates<T>(list: () => Promise<T>, empty: T): Promise<T> {
    try {
      return await list();
    } catch (error) {
      if (error instanceof McpError && error.code === JSON_RPC_ERROR_CODES.methodNotFound) return empty;
      throw error;
    }
  }

  async function jsonResult(tool: string, server: string | undefined, payload: unknown, ctx: ToolContext): Promise<ToolResult> {
    const { content, fullOutputPath } = await limitMcpContent([{ type: "text", text: JSON.stringify(payload) }], outputSaver(ctx));
    return { content: content as Content, details: { server: server ?? "", tool, ...(fullOutputPath ? { fullOutputPath } : {}) } };
  }

  /** One page of one server, or every page of every server with resources. */
  async function listResources(
    args: Record<string, unknown>,
    ctx: ToolContext,
    key: "resources" | "resourceTemplates",
    page: (client: McpClient, cursor: string | undefined, server: Server) => Promise<{ items: (Resource | ResourceTemplate)[]; nextCursor?: string }>,
    all: (client: McpClient, server: Server) => Promise<(Resource | ResourceTemplate)[]>,
  ) {
    const serverName = stringArgument(args, "server");
    const cursor = stringArgument(args, "cursor");
    if (serverName) {
      const server = findResourceServer(serverName);
      const result = await withClient(server, (client) => page(client, cursor, server), true);
      return {
        server: server.entry.name,
        [key]: result.items.filter((item) => !isAppResource(item)).map((item) => listed(server.entry.name, item)),
        ...(result.nextCursor === undefined ? {} : { nextCursor: result.nextCursor }),
      };
    }
    if (cursor) throw new Error("cursor can only be used when a server is specified");
    // Servers not started yet may have resources too.
    await discover(servers.filter((server) => !isHidden(server)), ctx.signal);
    const reached = resourceServers().sort((a, b) => a.entry.name.localeCompare(b.entry.name));
    const results = await Promise.allSettled(reached.map((server) => withClient(server, (client) => all(client, server), true)));
    const items: unknown[] = [];
    const errors: { server: string; error: string }[] = [];
    results.forEach((result, index) => {
      const server = reached[index].entry.name;
      if (result.status === "fulfilled") items.push(...result.value.filter((item) => !isAppResource(item)).map((item) => listed(server, item)));
      else errors.push({ server, error: errorMessage(result.reason) });
    });
    return { [key]: items, ...(errors.length ? { errors } : {}) };
  }

  function resourceToolDefs(approval: McpApproval): ToolDef[] {
    const stringProperty = (description: string) => ({ type: "string", description });
    const listParameters = {
      type: "object",
      properties: {
        server: stringProperty("MCP server name. Omit to list every server with resources."),
        cursor: stringProperty("Opaque cursor from a previous call with the same server; omit for the first page."),
      },
      additionalProperties: false,
    };
    const requestOptions = (server: Server, ctx: ToolContext) => ({ signal: ctx.signal, timeoutMs: timeoutMs(server) });
    return [
      {
        name: LIST_MCP_RESOURCES_TOOL,
        label: LIST_MCP_RESOURCES_TOOL,
        description: "Lists resources provided by MCP servers. Resources allow servers to share data that provides context to language models, such as files, database schemas, or application-specific information. Prefer resources over web search when possible.",
        parameters: listParameters,
        access: "observe",
        approval,
        async execute(_id, args: Record<string, unknown>, ctx) {
          const payload = await listResources(args, ctx, "resources", async (client, cursor, server) => {
            const result = await client.listResourcesPage(cursor, requestOptions(server, ctx));
            return { items: result.resources, nextCursor: result.nextCursor };
          }, (client, server) => client.listResources(requestOptions(server, ctx)));
          return jsonResult(LIST_MCP_RESOURCES_TOOL, stringArgument(args, "server"), payload, ctx);
        },
      },
      {
        name: LIST_MCP_RESOURCE_TEMPLATES_TOOL,
        label: LIST_MCP_RESOURCE_TEMPLATES_TOOL,
        description: "Lists resource templates provided by MCP servers. Parameterized resource templates allow servers to share data that takes parameters and provides context to language models, such as files, database schemas, or application-specific information. Prefer resource templates over web search when possible.",
        parameters: listParameters,
        access: "observe",
        approval,
        async execute(_id, args: Record<string, unknown>, ctx) {
          const payload = await listResources(args, ctx, "resourceTemplates", async (client, cursor, server) => {
            const result = await withoutTemplates(() => client.listResourceTemplatesPage(cursor, requestOptions(server, ctx)), { resourceTemplates: [] });
            return { items: result.resourceTemplates, nextCursor: result.nextCursor };
          }, (client, server) => withoutTemplates(() => client.listResourceTemplates(requestOptions(server, ctx)), []));
          return jsonResult(LIST_MCP_RESOURCE_TEMPLATES_TOOL, stringArgument(args, "server"), payload, ctx);
        },
      },
      {
        name: READ_MCP_RESOURCE_TOOL,
        label: READ_MCP_RESOURCE_TOOL,
        description: "Read a specific resource from an MCP server given the server name and resource URI.",
        parameters: {
          type: "object",
          properties: {
            server: stringProperty("MCP server name exactly as configured. Must match the 'server' field returned by list_mcp_resources."),
            uri: stringProperty("Resource URI to read. Must be one of the URIs returned by list_mcp_resources."),
          },
          required: ["server", "uri"],
          additionalProperties: false,
        },
        access: "observe",
        approval,
        async execute(_id, args: Record<string, unknown>, ctx) {
          const serverName = stringArgument(args, "server");
          const uri = stringArgument(args, "uri");
          if (!serverName) throw new Error("server must be provided");
          if (!uri) throw new Error("uri must be provided");
          const server = findResourceServer(serverName);
          const result = await withClient(server, (client) => client.readResource(uri, requestOptions(server, ctx)), true);
          // Several contents (for example a directory) are labeled with their URIs.
          const blocks: ContentBlock[] = result.contents.flatMap((contents) => [
            ...(result.contents.length > 1 ? [{ type: "text" as const, text: `${contents.uri}:` }] : []),
            { type: "resource" as const, resource: contents },
          ]);
          const converted = await modelContent(server.entry.name, blocks, ctx);
          const { content, fullOutputPath } = await limitMcpContent(converted.length ? converted : [{ type: "text", text: `Resource ${uri} is empty.` }], outputSaver(ctx));
          return {
            content: content as Content,
            details: { server: server.entry.name, tool: READ_MCP_RESOURCE_TOOL, ...(fullOutputPath ? { fullOutputPath } : {}) },
          };
        },
      },
    ];
  }

  /**
   * The resource tools take the widest exposure of the servers they reach
   * (direct, else deferred), and need approval unless every one of them is
   * marked so it does not.
   */
  function resourceTools(): { defs: ToolDef[]; direct: boolean } {
    const reached = resourceServers();
    if (!reached.length) return { defs: [], direct: false };
    const direct = reached.some((server) => (server.entry.exposure ?? "codemode") === "direct");
    const approval: McpApproval = reached.every((server) => server.entry.approval === "never") ? "never" : "review";
    return { defs: resourceToolDefs(approval), direct };
  }

  // --- tool_search ---------------------------------------------------------------------------------------

  /** Tools `tool_search` can load: deferred ones (and pi's `codemode`) not declared yet. */
  function searchable(): { def: ToolDef; server?: Server }[] {
    const result: { def: ToolDef; server?: Server }[] = [];
    for (const server of servers) {
      if (server.entry.error) continue;
      for (const tool of server.tools) {
        const name = server.names.get(tool.name)!;
        const def = server.defs.get(name);
        if (!def || loaded.has(name) || exposureOf(server, tool.name) !== "deferred") continue;
        result.push({ def, server });
      }
    }
    const resources = resourceTools();
    if (!resources.direct) for (const def of resources.defs) if (!loaded.has(def.name)) result.push({ def });
    return result;
  }

  const toolSearchDef: ToolDef<{ query: string; limit?: number }> = {
    name: TOOL_SEARCH_TOOL,
    label: TOOL_SEARCH_TOOL,
    description: `# Tool discovery\n\nSearches over deferred tool metadata with BM25 and exposes matching tools for the next model call.\n\nSome of the tools, such as tools of MCP servers, may not have been provided to you upfront, and you should use this tool (\`${TOOL_SEARCH_TOOL}\`) to search for the required tools. For MCP tool discovery, always use \`${TOOL_SEARCH_TOOL}\`.`,
    promptSnippet: "Search for tools that are not loaded yet and load the matches",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query for deferred tools." },
        limit: { type: "number", description: `Maximum number of tools to return. Defaults to ${DEFAULT_TOOL_SEARCH_LIMIT}.` },
      },
      required: ["query"],
    },
    access: "observe",
    approval: "never",
    async execute(_id, { query, limit }, ctx) {
      if (!query?.trim()) throw new Error("query must not be empty");
      const max = limit ?? DEFAULT_TOOL_SEARCH_LIMIT;
      if (!Number.isInteger(max) || max <= 0) throw new Error("limit must be a positive integer");
      // Servers that were never started have tools to search too.
      await discover(servers.filter((server) => hasDeferredTools(server.entry)), ctx.signal);
      const candidates = searchable();
      const documents = candidates.map(({ def, server }) => searchDocument(def, server ? {
        name: namespaceOf(server.entry.name),
        description: server.entry.description,
        instructions: server.instructions,
      } : undefined));
      const matches = rankTools(query, documents, max);
      for (const match of matches) loaded.add(match.name);
      const found = matches.map((match) => candidates.find((candidate) => candidate.def.name === match.name)!.def);
      const text = found.length === 0
        ? "No matching tools found."
        : `Loaded ${found.length} tool${found.length === 1 ? "" : "s"}. They are available from your next call:\n${found
          .map((def) => `- ${def.name}: ${firstLine(def.description)}`)
          .join("\n")}`;
      return { content: [{ type: "text", text }], details: { loaded: found.map((def) => def.name) } };
    },
  };

  // --- the prompt section ----------------------------------------------------------------------------------

  const truncate = (text: string, max: number) => (text.length <= max ? text : max <= 1 ? "" : `${text.slice(0, max - 1).trimEnd()}…`);

  /**
   * The `mcp_servers` section: every server with tools found through
   * `tool_search`, with a one-line summary (its description, or the first
   * line of its instructions once connected). pi's format and limits.
   */
  function serversSection(): string | null {
    const listed = servers.filter((server) => !server.entry.error && hasDeferredTools(server.entry))
      .sort((a, b) => a.entry.name.localeCompare(b.entry.name));
    if (!listed.length) return null;
    const intro = "MCP servers whose tools are not declared to you. Load the tools of `tool_search` servers with `tool_search`.";
    const heads = listed.map((server) => `- ${namespaceOf(server.entry.name)} (tool_search)`);
    const omitted = (count: number) => (count > 0 ? [`- … ${count} more server${count === 1 ? "" : "s"}; find their tools with tool_search`] : []);
    const size = (kept: number) => [intro, ...heads.slice(0, kept), ...omitted(listed.length - kept)].join("\n").length;
    let kept = listed.length;
    while (kept > 0 && size(kept) > MAX_SERVERS_SECTION_CHARS) kept--;
    const perServer = kept === 0 ? 0 : Math.min(MAX_SERVER_DESCRIPTION_CHARS, Math.floor((MAX_SERVERS_SECTION_CHARS - size(kept)) / kept) - 2);
    const lines = listed.slice(0, kept).map((server, index) => {
      const summary = firstLine(server.entry.description || server.instructions || "");
      const shown = perServer > 0 ? truncate(summary, perServer) : "";
      return shown ? `${heads[index]}: ${shown}` : heads[index];
    });
    return [intro, ...lines, ...omitted(listed.length - kept)].join("\n");
  }

  // --- hooks ---------------------------------------------------------------------------------------------------

  void load();

  return {
    name: "mcp",

    tools() {
      const result: ToolDef[] = [];
      const names = new Set<string>();
      for (const server of servers) {
        if (server.entry.error) continue;
        for (const tool of server.tools) {
          const name = server.names.get(tool.name)!;
          const exposure = exposureOf(server, tool.name);
          const def = server.defs.get(name);
          if (!def || exposure === "hidden" || (exposure === "deferred" && !loaded.has(name))) continue;
          result.push(def);
          names.add(name);
        }
      }
      // Tools the conversation declared stay declared until their server says otherwise.
      for (const [name, declared] of restored) {
        if (names.has(name)) continue;
        const server = servers.find((candidate) => name.startsWith(`${namespaceOf(candidate.entry.name)}__`));
        if (server && !server.toolsKnown && !server.entry.error && !isHidden(server)) result.push(restoredToolDef(server, declared));
      }
      if (servers.some((server) => !server.entry.error && hasDeferredTools(server.entry))) result.push(toolSearchDef);
      const resources = resourceTools();
      for (const def of resources.defs) if (resources.direct || loaded.has(def.name)) result.push(def);
      return result;
    },

    async promptSections() {
      await load();
      return { mcp_servers: serversSection() };
    },

    /** The first run waits (up to 10 s) for the servers whose tools are declared to the model. */
    async beforeRun() {
      if (!(await load()) || waitedForStartup) return;
      waitedForStartup = true;
      const declared = servers.filter((server) => !server.entry.error && (hasDirectTools(server.entry)
        || [...restored.keys()].some((name) => name.startsWith(`${namespaceOf(server.entry.name)}__`))));
      const attempts = declared.map(ensure);
      if (!attempts.length) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finished = await Promise.race([
        Promise.all(attempts).then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), startupWaitMs);
        }),
      ]);
      clearTimeout(timer);
      if (!finished) session.notify("info", "MCP 服务器还在连接，连上以后它们的工具就能用了。");
    },

    /** A new (or reopened) conversation: the MCP tools it declared stay declared. */
    onSessionStart() {
      loaded.clear();
      restored.clear();
      for (const tool of getCurrentTools(session.messages as never)) {
        if (tool.name.startsWith("mcp__")) restored.set(tool.name, tool);
        if (tool.name.startsWith("mcp__") || RESOURCE_TOOLS.has(tool.name)) loaded.add(tool.name);
      }
    },

    async dispose() {
      closed = true;
      // A server still starting must not hold the shutdown until its timeout.
      await Promise.all([...connecting].map((client) => client.close().catch(() => {})));
      await Promise.all(servers.map(async (server) => {
        clearTimeout(server.idleTimer);
        server.state = "closed";
        const client = server.client;
        server.client = undefined;
        await Promise.all([client?.close().catch(() => {}), server.opening?.catch(() => {})]);
      }));
    },
  };
}
