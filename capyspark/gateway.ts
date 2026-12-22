/**
 * CapySpark's model gateway (docs/agent-runtime-design.md, "模型与厂商兼容：模型网关").
 *
 * One per server. It runs pi's own ModelRuntime (pi-ai's providers,
 * auth.json, models.json, OAuth refresh, remote catalogs) so CapySpark reaches
 * every vendor exactly as pi does, and it is the only process that reads
 * stored credentials.
 *
 *   server    ⇄ stdio (JSONL)            admin: tokens, provider list, logins, catalog, mcp.*
 *   CapySpark ⇄ Unix socket (JSONL)      models.list / models.get / llm.stream / llm.complete,
 *                                        mcp.config / mcp.authorize (capyspark/gateway/mcp.ts)
 *
 * Usage: node gateway.mjs --socket <path> --capyspark-dir <dir> [--state-dir <dir>] [--version <CapyDesk version>]
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

import { type AssistantMessage, type AssistantMessageEvent, type Context, isContextOverflow, type Model, type Provider } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

import { configureHttpDispatcher, DEFAULT_HTTP_IDLE_TIMEOUT_MS } from "./gateway/http";
import { createLlamaProvider } from "./gateway/llama/provider.js";
import { McpService } from "./gateway/mcp";
import { AudioFlags, Hearing, mayRefuseAudio, prepareAudio, withoutAudio } from "./gateway/audio";
import { transcribe, voiceProviders } from "./gateway/voice";
import { readJsonl, response, writeJsonl, type Json } from "./jsonl";
import { slimEvent } from "./llm";
import { readCapySparkSettings } from "./settings";
import type { AudioContent } from "../lib/agent/audio";

type Runtime = Awaited<ReturnType<typeof ModelRuntime.create>>;

function parseArgs(argv: string[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--") && i + 1 < argv.length) result[argv[i].slice(2)] = argv[++i];
  }
  return result;
}

const args = parseArgs(process.argv.slice(2));
const capySparkDir = path.resolve(args["capyspark-dir"] ?? path.join(process.cwd(), ".capydesk", "capyspark"));
const socketPath = args.socket;
const version = args.version ?? "0.0.0";
if (!socketPath) {
  process.stderr.write("--socket is required\n");
  process.exit(2);
}
// CAPYSPARK_OFFLINE is pi's PI_OFFLINE under CapySpark's name; ModelRuntime reads the latter.
if (process.env.CAPYSPARK_OFFLINE && process.env.PI_OFFLINE === undefined) process.env.PI_OFFLINE = process.env.CAPYSPARK_OFFLINE;

/**
 * CapySpark's own client identity (not pi's): its User-Agent, no attribution headers.
 * The User-Agent has pi-ai's "detailed" format (`node/` + process.version, e.g. "node/v22.1.0").
 */
const IDENTITY = {
  userAgent: { custom: `CapySpark/${version} (${process.platform}; node/${process.version}; ${process.arch})` },
  attribution: null,
};

const send = (record: Json) => writeJsonl(process.stdout, record);
const log = (message: string) => process.stderr.write(`[gateway] ${message}\n`);

// --- the model runtime ---------------------------------------------------------

const settings = () => readCapySparkSettings(capySparkDir);
const idleTimeout = settings().httpIdleTimeoutMs ?? DEFAULT_HTTP_IDLE_TIMEOUT_MS;
configureHttpDispatcher(idleTimeout);

let runtime: Runtime;
let mcp: McpService;
/** Which models take recordings (capyspark/gateway/audio.ts). */
const hearing = new Hearing(new AudioFlags(path.join(capySparkDir, "models.json")));

/** Refresh the remote catalogs (pi.dev, OpenRouter, Radius, llama.cpp); best effort, 15 s. */
async function refreshCatalog(providers?: string[], force = false) {
  try {
    const result = await runtime.refresh({ allowNetwork: true, force, providers, signal: AbortSignal.timeout(15_000) });
    for (const [provider, error] of result.errors) log(`catalog refresh of ${provider} failed: ${(error as Error).message}`);
  } catch (error) {
    log(`catalog refresh failed: ${(error as Error).message}`);
  }
}

/** A stable id of this installation for login flows that need one (e.g. OpenAI). */
function deviceId(): string {
  const file = path.join(capySparkDir, "device-id");
  try {
    const id = fs.readFileSync(file, "utf8").trim();
    if (id) return id;
  } catch {
    /* created below */
  }
  const id = randomUUID();
  fs.writeFileSync(file, `${id}\n`, { mode: 0o600 });
  return id;
}

/** The request options pi passes to streamSimple, from settings.json and pi's defaults. */
function requestOptions(requested: Json, signal: AbortSignal) {
  const current = settings();
  const idle = current.httpIdleTimeoutMs ?? DEFAULT_HTTP_IDLE_TIMEOUT_MS;
  const options: Json = {
    transport: current.transport ?? "auto",
    timeoutMs: current.retry.provider.timeoutMs ?? (idle === 0 ? 2_147_483_647 : idle),
    maxRetryDelayMs: current.retry.provider.maxRetryDelayMs,
    identity: IDENTITY,
    signal,
  };
  if (current.retry.provider.maxRetries !== undefined) options.maxRetries = current.retry.provider.maxRetries;
  if (current.websocketConnectTimeoutMs !== undefined) options.websocketConnectTimeoutMs = current.websocketConnectTimeoutMs;
  if (current.thinkingBudgets) options.thinkingBudgets = current.thinkingBudgets;
  // What a caller may set per request.
  for (const key of ["reasoning", "sessionId", "maxTokens", "temperature", "cacheRetention", "toolChoice"]) {
    if (requested[key] !== undefined) options[key] = requested[key];
  }
  return options;
}

function modelRef(model: Model<string>) {
  return {
    provider: model.provider,
    id: model.id,
    name: model.name,
    input: model.input,
    audio: hearing.hears(model),
    reasoning: model.reasoning,
    contextWindow: model.contextWindow,
  };
}

// --- requests shared by CapySpark and the server ---------------------------------------

interface Caller {
  agentId: string;
  groupId?: string;
  /** The MCP servers this agent may use (its profile's choice); undefined: every enabled one. */
  mcpServers?: string[];
  active: Map<string, AbortController>;
  write: (record: Json) => boolean;
}

async function modelsRequest(record: Json): Promise<unknown> {
  switch (record.type) {
    case "models.list": {
      const models = record.available ? await runtime.getAvailable() : runtime.getModels();
      return { models: models.map(modelRef) };
    }
    case "models.get": {
      const model = runtime.getModel(String(record.provider), String(record.modelId));
      if (!model) return { model: null };
      const available = (await runtime.getAvailable(model.provider)).some((m) => m.id === model.id);
      return { model: { ...model, audio: hearing.hears(model) }, available };
    }
    default:
      throw new Error(`unknown request ${String(record.type)}`);
  }
}

/**
 * One model call. Recordings go to models that hear; when the provider turns
 * such a request down before answering, it is sent again without them, and if
 * that works, the model is taken as one that doesn't hear from then on.
 */
async function streamModel(
  model: Model<string>,
  context: Context,
  options: Json,
  forward: (event: AssistantMessageEvent) => void,
): Promise<{ message: AssistantMessage; refusedAudio?: boolean }> {
  const audio = hearing.hears(model) ? prepareAudio(model, context) : null;
  if (audio) {
    const stream = runtime.streamSimple(model, audio.context, { ...options, onPayload: audio.onPayload });
    // Held back until the model answers: a refused request leaves no trace.
    let held: AssistantMessageEvent[] | null = [];
    for await (const event of stream) {
      if (held && (event.type === "start" || event.type === "error")) {
        held.push(event);
        continue;
      }
      held?.forEach(forward);
      held = null;
      forward(event);
    }
    const message = await stream.result();
    const refused = held !== null && message.stopReason === "error" && mayRefuseAudio(message.errorMessage)
      && !isContextOverflow(message, model.contextWindow);
    if (!refused) {
      held?.forEach(forward);
      return { message };
    }
    log(`${model.provider}/${model.id} refused a recording: ${message.errorMessage}`);
  }
  const stream = runtime.streamSimple(model, withoutAudio(context), options);
  for await (const event of stream) forward(event);
  const message = await stream.result();
  if (!audio || message.stopReason === "error" || message.stopReason === "aborted") return { message };
  hearing.refuse(model);
  return { message, refusedAudio: true };
}

/** A question about a recording to a chat model that hears; null when this one doesn't (or its provider has a request of its own). */
function askAboutRecording(provider: string, id: string): ((question: string, wav: string, signal: AbortSignal) => Promise<string>) | null {
  const model = runtime.getModel(provider, id);
  if (!model || !hearing.hears(model)) return null;
  return async (question, wav, signal) => {
    const recording: AudioContent = { type: "audio", data: wav, mimeType: "audio/wav" };
    const context = { messages: [{ role: "user", content: [{ type: "text", text: question }, recording], timestamp: Date.now() }] } as unknown as Context;
    const audio = prepareAudio(model, context, "")!;
    const message = await runtime.streamSimple(model, audio.context, { ...requestOptions({}, signal), onPayload: audio.onPayload }).result();
    if (message.stopReason === "error" || message.stopReason === "aborted") throw new Error(message.errorMessage ?? "没有收到回答。");
    return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
  };
}

async function llmRequest(caller: Caller, record: Json) {
  const id = String(record.id);
  const ref = (record.model ?? {}) as { provider?: string; id?: string };
  const model = runtime.getModel(String(ref.provider), String(ref.id));
  if (!model) {
    caller.write(response(id, String(record.type), { error: `Model ${ref.provider}/${ref.id} is not available.` }));
    return;
  }
  const controller = new AbortController();
  caller.active.set(id, controller);
  try {
    const context = record.context as Context;
    const options = requestOptions((record.options ?? {}) as Json, controller.signal);
    const forward = record.type === "llm.stream"
      ? (event: AssistantMessageEvent) => void caller.write({ type: "llm.event", id, event: slimEvent(event) })
      : () => {};
    const { message, refusedAudio } = await streamModel(model, context, options, forward);
    if (refusedAudio) caller.write({ type: "llm.notice", id, notice: "audio_refused" });
    send({ type: "usage", agentId: caller.agentId, groupId: caller.groupId, provider: model.provider, model: model.id, usage: message.usage });
    caller.write(response(id, String(record.type), { data: message }));
  } catch (error) {
    caller.write(response(id, String(record.type), { error: (error as Error).message }));
  } finally {
    caller.active.delete(id);
  }
}

// --- the socket for CapySpark processes -----------------------------------------------

const tokens = new Map<string, Omit<Caller, "active" | "write">>();

function serveSocket(): Promise<void> {
  fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.dirname(socketPath), 0o700);
  fs.rmSync(socketPath, { force: true });
  const server = net.createServer((socket) => {
    let caller: Caller | null = null;
    const write = (record: Json) => writeJsonl(socket, record);
    readJsonl(socket, (record) => {
      if (!caller) {
        const identity = record.type === "hello" && typeof record.token === "string" ? tokens.get(record.token) : undefined;
        if (!identity) {
          write({ type: "hello_error", error: "unknown token" });
          socket.end();
          return;
        }
        caller = { ...identity, active: new Map(), write };
        write({ type: "hello_ok", agentId: identity.agentId });
        return;
      }
      const current = caller;
      switch (record.type) {
        case "llm.stream":
        case "llm.complete":
          void llmRequest(current, record);
          return;
        case "llm.cancel":
          current.active.get(String(record.target))?.abort();
          return;
        default:
          void Promise.resolve(handleShared(current, record))
            .then((data) => write(response(record.id, String(record.type), { data })))
            .catch((error: Error) => write(response(record.id, String(record.type), { error: error.message })));
      }
    }, () => {
      for (const controller of caller?.active.values() ?? []) controller.abort();
    });
    socket.on("error", () => {});
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      fs.chmodSync(socketPath, 0o600);
      resolve();
    });
  });
}

/** Requests both CapySpark and the server may send; `caller` is null for the server. */
async function handleShared(caller: Caller | null, record: Json): Promise<unknown> {
  if (record.type === "models.list" || record.type === "models.get") return modelsRequest(record);
  // CapySpark may ask for its MCP configuration and tokens; the server for the settings page's requests too.
  if (typeof record.type === "string" && record.type.startsWith("mcp.")) return mcp.request(record, caller === null, caller?.mcpServers);
  throw new Error(`unknown request ${String(record.type)}`);
}

// --- the admin channel (stdio, from the server) -------------------------------------

interface Login {
  controller: AbortController;
  prompts: Map<string, { resolve: (value: string) => void; reject: (error: Error) => void }>;
}
const logins = new Map<string, Login>();

function providerList() {
  return [...runtime.getProviders()]
    .map((provider) => {
      const status = runtime.getProviderAuthStatus(provider.id);
      return {
        id: provider.id,
        name: provider.name,
        apiKey: provider.auth.apiKey ? { name: provider.auth.apiKey.name, setup: Boolean(provider.auth.apiKey.login) } : null,
        oauth: provider.auth.oauth ? { name: provider.auth.oauth.name } : null,
        configured: status.configured,
        source: status.source ?? null,
        oauthActive: runtime.isUsingOAuth(provider.id),
        models: provider.getModels().length,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * A login's channel to the browser: prompts (answered with auth.answer) and
 * notices go to the server by loginId; auth.cancel aborts `signal`. Provider
 * and MCP sign-ins share it.
 */
function openLogin(loginId: string) {
  const state: Login = { controller: new AbortController(), prompts: new Map() };
  logins.set(loginId, state);
  const interaction = {
    signal: state.controller.signal,
    prompt: (prompt: Json & { signal?: AbortSignal }) => new Promise<string>((resolve, reject) => {
      const promptId = randomUUID();
      const { signal, ...shown } = prompt;
      state.prompts.set(promptId, { resolve, reject });
      send({ type: "auth_prompt", loginId, promptId, prompt: shown });
      // The step was resolved another way (e.g. the OAuth callback arrived): close the prompt.
      signal?.addEventListener("abort", () => {
        if (!state.prompts.delete(promptId)) return;
        send({ type: "auth_prompt_closed", loginId, promptId });
        reject(new Error("aborted"));
      }, { once: true });
    }),
    notify: (event: Json) => send({ type: "auth_event", loginId, event }),
  };
  const close = () => {
    for (const prompt of state.prompts.values()) prompt.reject(new Error("aborted"));
    logins.delete(loginId);
  };
  return { interaction, close };
}

async function login(record: Json) {
  const providerId = String(record.providerId);
  const type = record.authType === "oauth" ? "oauth" : "api_key";
  const { interaction, close } = openLogin(String(record.loginId));
  try {
    await runtime.login(providerId, type, interaction as never, { agentName: "CapySpark", getDeviceId: deviceId });
    await runtime.settleCredentialWrites();
    void refreshCatalog([providerId]);
    return { providerId };
  } finally {
    close();
  }
}

/** An MCP server's OAuth sign-in, relayed like a provider login. */
async function mcpLogin(record: Json) {
  const { interaction, close } = openLogin(String(record.loginId));
  try {
    return await mcp.login(String(record.server), interaction as never);
  } finally {
    close();
  }
}

/** The server's own model calls (dreams' summaries), cancelled with llm.cancel by `callId`. */
const adminCalls = new Map<string, AbortController>();

/**
 * One model call for the server: the whole reply, usage included (the server
 * records it). An error or abort the provider reports comes back as the
 * message's `stopReason`, as for CapySpark.
 */
async function adminComplete(record: Json) {
  const ref = (record.model ?? {}) as { provider?: string; id?: string };
  const model = runtime.getModel(String(ref.provider), String(ref.id));
  if (!model) throw new Error(`Model ${ref.provider}/${ref.id} is not available.`);
  const callId = String(record.callId ?? record.id);
  const controller = new AbortController();
  adminCalls.get(callId)?.abort();
  adminCalls.set(callId, controller);
  try {
    const stream = runtime.streamSimple(model, record.context as Context, requestOptions((record.options ?? {}) as Json, controller.signal));
    const message = await stream.result();
    return { message, provider: model.provider, model: model.id };
  } finally {
    if (adminCalls.get(callId) === controller) adminCalls.delete(callId);
  }
}

async function adminRequest(record: Json): Promise<unknown> {
  switch (record.type) {
    case "llm.complete":
      return adminComplete(record);
    case "llm.cancel":
      adminCalls.get(String(record.callId))?.abort();
      return {};
    case "register_token":
      tokens.set(String(record.token), {
        agentId: String(record.agentId),
        ...(typeof record.groupId === "string" ? { groupId: record.groupId } : {}),
        ...(Array.isArray(record.mcpServers) ? { mcpServers: record.mcpServers.map(String) } : {}),
      });
      return {};
    case "revoke_token":
      tokens.delete(String(record.token));
      return {};
    case "providers.list":
      return { providers: providerList() };
    case "auth.login":
      return login(record);
    case "mcp.login":
      return mcpLogin(record);
    case "auth.answer": {
      const prompt = logins.get(String(record.loginId))?.prompts.get(String(record.promptId));
      if (prompt) {
        logins.get(String(record.loginId))!.prompts.delete(String(record.promptId));
        prompt.resolve(String(record.value ?? ""));
      }
      return {};
    }
    case "auth.cancel":
      logins.get(String(record.loginId))?.controller.abort();
      return {};
    case "auth.logout":
      await runtime.logout(String(record.providerId));
      await runtime.settleCredentialWrites();
      return { providers: providerList() };
    case "credentials_changed":
      // auth.json or models.json was changed by the server (the settings page); pick it up.
      hearing.forget(typeof record.providerId === "string" ? record.providerId : undefined);
      await refreshCatalog(typeof record.providerId === "string" ? [record.providerId] : undefined);
      return { providers: providerList() };
    case "catalog.refresh":
      await refreshCatalog(undefined, true);
      return { providers: providerList() };
    case "voice.providers":
      return { providers: voiceProviders(runtime) };
    case "voice.transcribe": {
      const text = await transcribe({ runtime, ask: askAboutRecording }, {
        provider: String(record.provider),
        model: String(record.model),
        language: String(record.language ?? "auto") as never,
        data: String(record.data ?? ""),
      }, IDENTITY.userAgent.custom);
      return { text };
    }
    default:
      return handleShared(null, record);
  }
}

async function main() {
  fs.mkdirSync(capySparkDir, { recursive: true, mode: 0o700 });
  // pi-coding-agent is an ES module only package: import it dynamically (tsx runs this file as CommonJS).
  const pi = await import("@earendil-works/pi-coding-agent");
  runtime = await pi.ModelRuntime.create({
    authPath: path.join(capySparkDir, "auth.json"),
    modelsPath: path.join(capySparkDir, "models.json"),
    allowModelNetwork: false,
  });
  // pi registers llama.cpp from a built-in extension; register the same provider here.
  runtime.registerNativeProvider(createLlamaProvider().provider as Provider);
  mcp = new McpService({
    capySparkDir,
    ...(args["state-dir"] ? { stateDir: path.resolve(args["state-dir"]) } : {}),
    version,
    log,
    // `auth.provider` servers send a model provider's credential (refreshed by the runtime when it is OAuth).
    providerToken: async (provider) => {
      try {
        return ((await runtime.getAuth(provider))?.auth as { apiKey?: string } | undefined)?.apiKey;
      } catch {
        return undefined;
      }
    },
  });

  readJsonl(process.stdin, (record) => {
    void adminRequest(record)
      .then((data) => send(response(record.id, String(record.type), { data })))
      .catch((error: Error) => send(response(record.id, String(record.type), { error: error.message })));
  }, () => process.exit(0));
  process.on("SIGTERM", () => process.exit(0));

  await serveSocket();
  send({ type: "ready", error: runtime.getError() ?? null });
  void refreshCatalog();
}

main().catch((error) => {
  log(`failed to start: ${(error as Error).stack ?? error}`);
  process.exit(1);
});
