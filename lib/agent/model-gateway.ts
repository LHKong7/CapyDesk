/**
 * The server's side of CapySpark's model gateway (capyspark/gateway.ts): starts it on
 * first use, restarts it after a crash, hands out a token per CapySpark process,
 * relays provider and MCP sign-ins between the browser and the gateway, and
 * asks it for the MCP settings page (capyspark/gateway/mcp.ts). Server-only.
 */
import { randomBytes, createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { JsonlProcess } from "./agent-process";
import { gatewayEntry } from "./capyspark-entry";
import type { HostReply, LoginEvent, LoginPrompt, ProviderInfo } from "./capyspark-protocol";
import type { McpServerList, McpTestResult } from "./protocol";
import type { VoiceLanguage, VoiceProvider } from "./voice";

export type { LoginEvent, LoginPrompt, ProviderInfo };

type Json = Record<string, unknown>;

/** A model's reply as the gateway returns it (pi-ai's AssistantMessage, the parts the server reads). */
export interface CompletedMessage {
  role: "assistant";
  content: { type: string; text?: string }[];
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost: { total: number } };
  stopReason: string;
  errorMessage?: string;
}

export interface LoginHandlers {
  prompt: (promptId: string, prompt: LoginPrompt) => void;
  event: (event: LoginEvent) => void;
  promptClosed: (promptId: string) => void;
}

class GatewayChild extends JsonlProcess {
  ready: Promise<void>;
  private markReady!: () => void;
  private markFailed!: (error: Error) => void;

  constructor(options: ConstructorParameters<typeof JsonlProcess>[0], private readonly onRecord: (record: Json) => void) {
    super(options);
    this.ready = new Promise((resolve, reject) => {
      this.markReady = resolve;
      this.markFailed = reject;
    });
    this.ready.catch(() => {});
  }

  async start() {
    this.spawnChild();
    this.once("exit", (exit) => this.markFailed(new Error(`The model gateway exited before it was ready.${exit.stderr ? `\n${exit.stderr}` : ""}`)));
  }

  protected route(record: Json) {
    if (record.type === "ready") this.markReady();
    else this.onRecord(record);
  }

  /** The gateway asks nothing of the server through host requests. */
  respondHost(...args: [string, HostReply]) {
    void args;
  }
}

/** A Unix socket path must stay under ~100 bytes; long state directories use a private temp folder. */
/** What the gateway knows about the CapySpark process holding a token (re-sent after a gateway restart). */
interface TokenIdentity {
  agentId: string;
  groupId?: string;
  mcpServers?: string[];
}

function socketPath(stateDir: string): string {
  const preferred = path.join(stateDir, "run", "gateway.sock");
  if (Buffer.byteLength(preferred) < 100) return preferred;
  const hash = createHash("sha256").update(path.resolve(stateDir)).digest("hex").slice(0, 12);
  return path.join(os.tmpdir(), `capydesk-${process.getuid?.() ?? "u"}-${hash}`, "gateway.sock");
}

/** The first wait before restarting an exited gateway, the longest, and how long it must run to count as stable. */
const RESTART_DELAY_MS = 1_000;
const MAX_RESTART_DELAY_MS = 30_000;
const STABLE_MS = 60_000;

export class ModelGateway {
  private child: GatewayChild | null = null;
  private starting: Promise<GatewayChild> | null = null;
  private stopping = false;
  /** Wait before bringing a gateway that exited back: doubles while it keeps exiting soon after starting. */
  private restartDelayMs = RESTART_DELAY_MS;
  private startedAt = 0;
  /** Every token handed out, re-registered after a restart. */
  private readonly tokens = new Map<string, TokenIdentity>();
  private readonly logins = new Map<string, LoginHandlers>();
  readonly socket: string;

  constructor(private readonly options: {
    stateDir: string;
    capySparkDir: string;
    version?: string;
    log?: (message: string) => void;
    onUsage?: (usage: { agentId: string; groupId?: string; provider: string; model: string; usage: Json }) => void;
  }) {
    this.socket = socketPath(options.stateDir);
  }

  private log(message: string) {
    this.options.log?.(message);
  }

  /** Start the gateway if it isn't running; resolves once it accepts requests. */
  ensureStarted(): Promise<GatewayChild> {
    if (this.child?.alive) return Promise.resolve(this.child);
    if (!this.starting) {
      this.starting = this.start().finally(() => {
        this.starting = null;
      });
    }
    return this.starting;
  }

  private async start(): Promise<GatewayChild> {
    this.stopping = false;
    const { entry, nodeArgs } = gatewayEntry();
    fs.mkdirSync(path.dirname(this.socket), { recursive: true, mode: 0o700 });
    const child = new GatewayChild({
      entry,
      nodeArgs,
      args: [
        "--socket", this.socket, "--capyspark-dir", this.options.capySparkDir, "--state-dir", this.options.stateDir,
        "--version", this.options.version ?? "0.0.0",
      ],
      cwd: process.cwd(),
      env: { ...process.env, NODE_ENV: undefined },
      label: "the model gateway",
    }, (record) => this.onRecord(record));
    child.on("exit", (exit) => {
      if (this.child !== child) return;
      this.child = null;
      for (const handlers of this.logins.values()) handlers.event({ type: "info", message: "模型网关已退出，登录已中断。" });
      this.logins.clear();
      if (this.stopping) return;
      // A gateway that keeps exiting soon after starting is retried less and less often.
      this.restartDelayMs = Date.now() - this.startedAt > STABLE_MS ? RESTART_DELAY_MS : Math.min(this.restartDelayMs * 2, MAX_RESTART_DELAY_MS);
      this.log(`model gateway exited (code ${exit.code})${exit.stderr ? `: ${exit.stderr.slice(-2000)}` : ""}; restarting in ${this.restartDelayMs / 1000} s`);
      // CapySpark processes reconnect on their next request; bring it back for them.
      setTimeout(() => {
        if (!this.stopping && !this.child) this.ensureStarted().catch((error) => this.log(`model gateway restart failed: ${(error as Error).message}`));
      }, this.restartDelayMs).unref?.();
    });
    this.child = child;
    this.startedAt = Date.now();
    await child.start();
    // A pending start timeout would keep the server (or a test) alive for a minute after the gateway is up.
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        child.ready,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("The model gateway did not start in time.")), 60_000);
        }),
      ]).finally(() => clearTimeout(timer));
    } catch (error) {
      // Never keep a gateway that didn't come up as the running one: the next request starts another.
      if (this.child === child) this.child = null;
      await child.stop().catch(() => {});
      throw error;
    }
    for (const [token, identity] of this.tokens) {
      await child.send({ type: "register_token", token, ...identity });
    }
    this.log("model gateway started");
    return child;
  }

  private onRecord(record: Json) {
    switch (record.type) {
      case "usage":
        this.options.onUsage?.(record as never);
        return;
      case "auth_prompt":
        this.logins.get(String(record.loginId))?.prompt(String(record.promptId), record.prompt as LoginPrompt);
        return;
      case "auth_prompt_closed":
        this.logins.get(String(record.loginId))?.promptClosed(String(record.promptId));
        return;
      case "auth_event":
        this.logins.get(String(record.loginId))?.event(record.event as LoginEvent);
        return;
    }
  }

  async request<T = unknown>(command: Json & { type: string }, timeoutMs = 60_000): Promise<T> {
    const child = await this.ensureStarted();
    return child.send<T>(command, timeoutMs);
  }

  /**
   * A token for one CapySpark process; it identifies the agent to the gateway and
   * limits which MCP servers' configuration and tokens it may ask for
   * (`mcpServers`, the profile's choice; undefined: every enabled one).
   */
  async issueToken(agentId: string, groupId?: string, mcpServers?: string[]): Promise<string> {
    const token = randomBytes(24).toString("base64url");
    const identity: TokenIdentity = { agentId, ...(groupId ? { groupId } : {}), ...(mcpServers ? { mcpServers: [...mcpServers] } : {}) };
    this.tokens.set(token, identity);
    try {
      await this.request({ type: "register_token", token, ...identity });
    } catch (error) {
      // Nobody got the token: it must not be registered again with every restart of the gateway.
      this.tokens.delete(token);
      throw error;
    }
    return token;
  }

  revokeToken(token: string) {
    if (!this.tokens.delete(token)) return;
    if (this.child?.alive) this.child.send({ type: "revoke_token", token }).catch(() => {});
  }

  async providers(): Promise<ProviderInfo[]> {
    const { providers } = await this.request<{ providers: ProviderInfo[] }>({ type: "providers.list" });
    return providers;
  }

  async availableModels(): Promise<{ provider: string; id: string; input: string[] }[]> {
    const { models } = await this.request<{ models: { provider: string; id: string; input: string[] }[] }>({ type: "models.list", available: true });
    return models;
  }

  /**
   * Run a provider's own setup or login flow (pi-ai's `login`): its prompts and
   * notices go to `handlers`, answers come back through `answer`. Resolves when
   * the credential is stored.
   */
  async login(loginId: string, providerId: string, authType: "api_key" | "oauth", handlers: LoginHandlers): Promise<void> {
    this.logins.set(loginId, handlers);
    try {
      await this.request({ type: "auth.login", loginId, providerId, authType }, 15 * 60_000);
    } finally {
      this.logins.delete(loginId);
    }
  }

  answer(loginId: string, promptId: string, value: string) {
    void this.request({ type: "auth.answer", loginId, promptId, value }).catch(() => {});
  }

  cancelLogin(loginId: string) {
    void this.request({ type: "auth.cancel", loginId }).catch(() => {});
  }

  /** The entries of CapySpark's mcp.json, secrets masked. */
  mcpServers(): Promise<McpServerList> {
    return this.request<McpServerList>({ type: "mcp.list" });
  }

  /** Add or replace (`entry`) or remove (null) an MCP server in mcp.json, keeping the rest of the file. */
  saveMcpServer(name: string, entry: Record<string, unknown> | null): Promise<McpServerList> {
    return this.request<McpServerList>({ type: "mcp.save", name, entry });
  }

  /**
   * An MCP server's OAuth sign-in, relayed like a provider login (same
   * handlers, same loginId space for answer and cancelLogin).
   */
  async mcpLogin(loginId: string, server: string, handlers: LoginHandlers): Promise<McpServerList> {
    this.logins.set(loginId, handlers);
    try {
      return await this.request<McpServerList>({ type: "mcp.login", loginId, server }, 15 * 60_000);
    } finally {
      this.logins.delete(loginId);
    }
  }

  mcpLogout(server: string): Promise<McpServerList & { removed: boolean }> {
    return this.request<McpServerList & { removed: boolean }>({ type: "mcp.logout", server });
  }

  /** Connect to one MCP server once and list its tools (it may take the server's timeout and retries). */
  testMcpServer(server: string): Promise<McpTestResult> {
    return this.request<McpTestResult>({ type: "mcp.test", server }, 3 * 60_000);
  }

  /** Providers that can take audio for voice input, with models to suggest. */
  async voiceProviders(): Promise<VoiceProvider[]> {
    const { providers } = await this.request<{ providers: VoiceProvider[] }>({ type: "voice.providers" });
    return providers;
  }

  /** A recording (base64 WAV) written down by a model (lib/agent/voice.ts). */
  async transcribe(request: { provider: string; model: string; language: VoiceLanguage; data: string }): Promise<string> {
    const { text } = await this.request<{ text: string }>({ type: "voice.transcribe", ...request }, 150_000);
    return text;
  }

  /**
   * One model call for the server (a dream's summaries): the reply message,
   * whose usage the caller records. `signal` cancels it. Throws when the
   * provider reports an error, or on abort.
   */
  async complete(request: {
    model: { provider: string; id: string };
    context: { systemPrompt?: string; messages: Json[] };
    options?: { maxTokens?: number; reasoning?: string; temperature?: number };
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<{ message: CompletedMessage; provider: string; model: string }> {
    if (request.signal?.aborted) throw new Error("aborted");
    const callId = randomBytes(9).toString("base64url");
    const cancel = () => {
      if (this.child?.alive) this.child.send({ type: "llm.cancel", callId }).catch(() => {});
    };
    request.signal?.addEventListener("abort", cancel, { once: true });
    try {
      const result = await this.request<{ message: CompletedMessage; provider: string; model: string }>({
        type: "llm.complete",
        callId,
        model: request.model,
        context: request.context as Json,
        options: request.options ?? {},
      }, request.timeoutMs ?? 5 * 60_000);
      if (request.signal?.aborted || result.message.stopReason === "aborted") throw new Error("aborted");
      if (result.message.stopReason === "error") throw new Error(result.message.errorMessage ?? "The model request failed.");
      return result;
    } catch (error) {
      if ((error as Error).message.includes("in time")) cancel();
      throw error;
    } finally {
      request.signal?.removeEventListener("abort", cancel);
    }
  }

  async logout(providerId: string): Promise<ProviderInfo[]> {
    const { providers } = await this.request<{ providers: ProviderInfo[] }>({ type: "auth.logout", providerId });
    return providers;
  }

  /** auth.json or models.json changed outside the gateway (the settings page): pick the change up. */
  async credentialsChanged(providerId?: string) {
    if (!this.child?.alive) return;
    await this.request({ type: "credentials_changed", ...(providerId ? { providerId } : {}) }).catch(() => {});
  }

  async stop() {
    this.stopping = true;
    const child = this.child;
    this.child = null;
    await child?.stop();
  }
}
