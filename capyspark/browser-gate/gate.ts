/**
 * The browser gate (docs/browser-gate-design.md): one Chrome for one agent,
 * driven over a pipe (no debugging port), and a WebSocket on 127.0.0.1
 * through which one client, browser-harness's daemon in the agent's
 * sandbox, speaks CDP to it.
 *
 * - The address carries a random token and is written to a file in the
 *   agent's tmp folder, which only that agent's sandboxed commands can see.
 * - Every request goes through the rules (rules.ts) and gets an id of the
 *   gate's own, so the gate's requests and the client's never collide.
 * - A new client replaces the old one, whose sessions are detached first.
 * - Chrome starts headless on the first connection, downloads into the
 *   agent's primary workspace, and closes after a while without requests.
 * - Login mode: the user signs in to sites in a visible Chrome on the same
 *   profile while the client is kept out.
 */
import type { ChildProcess } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { Duplex } from "node:stream";

import WebSocket, { WebSocketServer } from "ws";

import type { CdpConnection } from "../browser/cdp";
import { killBrowser, launchBrowser } from "../browser/launch";
import { checkRequest, type RuleContext } from "./rules";

type Json = Record<string, unknown>;

/** Where login mode shows its browser: an X display (":0"), the system's own windows (no display, macOS) or headless (tests). */
export type LoginWhere = { display?: string; headless?: boolean };
export type LoginTarget = ({ ok: true } & LoginWhere) | { ok: false; reason: string };

export interface GateOptions {
  agentId: string;
  /** The Chrome or Chromium binary. */
  executable: string;
  /** This gate's Chrome profile. */
  profileDir: string;
  /** Where the address is written: `<agent dir>/tmp/.browser-gate/ws`. */
  tokenFile: string;
  /** More switches (CAPYDESK_BROWSER_ARGS). */
  extraArgs?: string[];
  /** CapyDesk's own port, which navigation may not reach. */
  capyDeskPort: number | null;
  localFile: RuleContext["localFile"];
  /** The folder downloads go to (created when missing), or null to refuse downloads. Read at each start. */
  downloadDir: () => string | null;
  loginDisplay: () => LoginTarget | Promise<LoginTarget>;
  /** Close the browser after this long without a request; 0: never. */
  idleMs: number;
  /** How often the address file is checked (and rewritten when it is gone or changed). */
  tokenCheckMs?: number;
  /** Login mode ends by itself after this long. */
  loginTimeoutMs?: number;
  /** Asked before Chrome starts (run by CapyDesk: one of the machine's browser slots); throws to refuse. */
  beforeLaunch?: (mode: "agent" | "login") => Promise<void>;
  /** Chrome is gone, or didn't start after beforeLaunch allowed it. */
  onBrowserStopped?: () => void;
  /** What status() reports changed: Chrome, the client or login mode (not the last request's time). */
  onChange?: () => void;
  log?: (message: string) => void;
}

export interface GateStatus {
  agentId: string;
  port: number | null;
  browser: { pid: number; mode: "agent" | "login" } | null;
  client: boolean;
  login: boolean;
  lastActivity: string | null;
  idleMs: number;
}

/** Close codes the client sees. */
export const CLOSE = {
  stopping: 1001,
  failed: 1011,
  replaced: 4001,
  login: 4002,
  idle: 4003,
  browserExited: 4004,
} as const;

/** The client's requests are renumbered from here; the gate's own (CdpConnection's) count up from 1. */
const CLIENT_ID_BASE = 2 ** 30;
const MAX_MESSAGE = 64 * 1024 * 1024;

interface LoginState {
  timer: NodeJS.Timeout;
  where: LoginWhere;
}

interface Running {
  process: ChildProcess;
  connection: CdpConnection;
  pid: number;
  mode: "agent" | "login";
  /** The gate is closing it: its end needs no explanation. */
  closing?: boolean;
}

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/** A WebSocket close reason fits in 123 bytes. */
function closeReason(text: string): string {
  let reason = text;
  while (Buffer.byteLength(reason) > 123) reason = reason.slice(0, -1);
  return reason;
}

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export class BrowserGate {
  private server: http.Server | null = null;
  private readonly sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE, perMessageDeflate: false });
  private url = "";
  private token = "";
  private port: number | null = null;
  private browser: Running | null = null;
  private starting: Promise<Running> | null = null;
  private closing: Promise<void> | null = null;
  private client: WebSocket | null = null;
  /** The client's messages that came before its browser was up. */
  private waiting: string[] = [];
  private readonly pending = new Map<number, { client: WebSocket; id: number; method: string }>();
  private nextId = CLIENT_ID_BASE;
  /** The client's sessions, detached when it goes. */
  private readonly sessions = new Set<string>();
  /** Sessions of a client that is gone: their events are not passed on. */
  private readonly retired = new Set<string>();
  private lastActivity = 0;
  private login: LoginState | null = null;
  private timers: NodeJS.Timeout[] = [];
  private stopped = false;
  private readonly rules: RuleContext;
  private readonly log: (message: string) => void;

  constructor(private readonly options: GateOptions) {
    this.log = options.log ?? (() => {});
    this.rules = { capyDeskPort: options.capyDeskPort, localFile: options.localFile };
  }

  /** Listen, and write the address for the agent. */
  async start(): Promise<void> {
    this.token = randomBytes(32).toString("base64url");
    const server = http.createServer((_, response) => response.writeHead(404, { "Content-Length": "0" }).end());
    server.on("upgrade", (request, socket, head) => this.upgrade(request, socket, head));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
    this.url = `ws://127.0.0.1:${this.port}/cdp/${this.token}`;
    this.writeTokenFile();
    const idleEvery = this.options.idleMs ? Math.max(50, Math.min(30_000, Math.floor(this.options.idleMs / 4))) : 30_000;
    this.timers = [setInterval(() => this.writeTokenFile(), this.options.tokenCheckMs ?? 10_000), setInterval(() => this.checkIdle(), idleEvery)];
    for (const timer of this.timers) timer.unref();
    this.log(`listening on 127.0.0.1:${this.port} for agent ${this.options.agentId}`);
  }

  /** Close everything; the address file goes too. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    for (const timer of this.timers) clearInterval(timer);
    if (this.login) clearTimeout(this.login.timer);
    this.login = null;
    this.dropClient(CLOSE.stopping, "the browser gate is stopping");
    await this.starting?.catch(() => {});
    await this.closeBrowser("the gate is stopping");
    try {
      if (fs.readFileSync(this.options.tokenFile, "utf8") === this.url) fs.rmSync(this.options.tokenFile, { force: true });
    } catch {
      /* already gone */
    }
    for (const socket of this.sockets.clients) socket.terminate();
    const server = this.server;
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    this.log("stopped");
  }

  status(): GateStatus {
    return {
      agentId: this.options.agentId,
      port: this.port,
      browser: this.browser ? { pid: this.browser.pid, mode: this.browser.mode } : null,
      client: this.client !== null,
      login: this.login !== null,
      lastActivity: this.lastActivity ? new Date(this.lastActivity).toISOString() : null,
      idleMs: this.options.idleMs,
    };
  }

  // ---------------------------------------------------------------------------
  // The address file
  // ---------------------------------------------------------------------------

  private writeTokenFile() {
    if (this.stopped) return;
    const file = this.options.tokenFile;
    try {
      if (fs.readFileSync(file, "utf8") === this.url) return;
    } catch {
      /* missing: write it */
    }
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const temporary = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, this.url, { mode: 0o600 });
      fs.chmodSync(temporary, 0o600);
      fs.renameSync(temporary, file);
    } catch (error) {
      this.log(`could not write ${file}: ${(error as Error).message}`);
    }
  }

  // ---------------------------------------------------------------------------
  // Clients
  // ---------------------------------------------------------------------------

  private upgrade(request: http.IncomingMessage, socket: Duplex, head: Buffer) {
    const refuse = (status: string) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    if (!sameText(request.url ?? "", `/cdp/${this.token}`)) return refuse("404 Not Found");
    // Web pages' WebSockets always carry an Origin; browser-harness's doesn't.
    if (request.headers.origin !== undefined) return refuse("403 Forbidden");
    if (this.login || this.stopped) return refuse("503 Service Unavailable");
    this.sockets.handleUpgrade(request, socket, head, (client) => this.accept(client));
  }

  private accept(client: WebSocket) {
    if (this.client) {
      this.log("a new connection replaced the previous one");
      this.dropClient(CLOSE.replaced, "replaced by a newer connection");
    }
    this.client = client;
    this.waiting = [];
    this.lastActivity = Date.now();
    this.changed();
    client.on("message", (data: WebSocket.RawData) => {
      if (this.client !== client) return;
      this.lastActivity = Date.now();
      const text = data.toString();
      if (this.browser?.mode === "agent" && !this.waiting.length) this.forward(client, text);
      else this.waiting.push(text);
    });
    client.on("close", () => {
      if (this.client !== client) return;
      this.client = null;
      this.release(client);
      this.changed();
    });
    client.on("error", () => {});
    this.ensureBrowser().then(
      () => {
        if (this.client !== client) return;
        const waiting = this.waiting;
        this.waiting = [];
        for (const text of waiting) this.forward(client, text);
      },
      (error: Error) => {
        this.log(`the browser did not start: ${error.message}`);
        if (this.client !== client) return;
        this.client = null;
        this.waiting = [];
        client.close(CLOSE.failed, closeReason(`the browser did not start: ${error.message}`));
        this.changed();
      },
    );
  }

  /** Close the client's connection (after releasing what it held). */
  private dropClient(code: number, reason: string) {
    const client = this.client;
    if (!client) return;
    this.client = null;
    this.release(client);
    client.close(code, closeReason(reason));
    this.changed();
  }

  private changed() {
    try {
      this.options.onChange?.();
    } catch (error) {
      this.log(`onChange failed: ${(error as Error).message}`);
    }
  }

  /** Forget a client's requests and detach its sessions, so the next client starts clean. */
  private release(client: WebSocket) {
    this.waiting = [];
    for (const [id, entry] of this.pending) if (entry.client === client) this.pending.delete(id);
    const running = this.browser;
    if (!running || running.mode !== "agent" || running.connection.closed) {
      this.sessions.clear();
      return;
    }
    const ignore = () => {};
    for (const sessionId of this.sessions) {
      this.retired.add(sessionId);
      running.connection.send("Target.detachFromTarget", { sessionId }, undefined, 5_000).catch(ignore);
    }
    this.sessions.clear();
    running.connection.send("Target.setAutoAttach", { autoAttach: false, waitForDebuggerOnStart: false }, undefined, 5_000).catch(ignore);
    running.connection.send("Target.setDiscoverTargets", { discover: false }, undefined, 5_000).catch(ignore);
  }

  private reply(client: WebSocket, message: Json) {
    if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(message));
  }

  /** A client request: checked, renumbered, sent. */
  private forward(client: WebSocket, text: string) {
    const running = this.browser;
    if (!running || running.mode !== "agent") return;
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      this.reply(client, { error: { code: -32700, message: "Message must be JSON" } });
      return;
    }
    const id = isObject(message) ? message.id : undefined;
    if (
      !isObject(message) ||
      !Number.isInteger(id) ||
      typeof message.method !== "string" ||
      (message.sessionId !== undefined && typeof message.sessionId !== "string") ||
      (message.params !== undefined && !isObject(message.params))
    ) {
      if (Number.isInteger(id)) this.reply(client, { id, error: { code: -32600, message: "Invalid request" } });
      return;
    }
    const method = message.method;
    const params = message.params as Json | undefined;
    const sessionId = message.sessionId as string | undefined;
    const verdict = checkRequest(method, params, this.rules);
    if (!verdict.allow) {
      this.reply(client, { id, error: { code: -32601, message: `${method} is not allowed by the browser gate: ${verdict.reason}` }, ...(sessionId ? { sessionId } : {}) });
      return;
    }
    const outgoing = this.nextId++;
    this.pending.set(outgoing, { client, id: id as number, method });
    const request: Json = { id: outgoing, method };
    const sent = verdict.params ?? params;
    if (sent !== undefined) request.params = sent;
    if (sessionId) request.sessionId = sessionId;
    running.connection.sendRaw(JSON.stringify(request));
  }

  /** Everything from the browser that isn't the gate's own: answers to the client, and events. */
  private fromBrowser(running: Running, text: string, message: Json) {
    if (this.browser !== running) return;
    if (typeof message.id === "number") {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      if (entry.client !== this.client) return;
      const result = message.result;
      if ((entry.method === "Target.attachToTarget" || entry.method === "Target.attachToBrowserTarget") && isObject(result) && typeof result.sessionId === "string") {
        this.sessions.add(result.sessionId);
      }
      this.reply(entry.client, { ...message, id: entry.id });
      return;
    }
    const params = isObject(message.params) ? message.params : undefined;
    const sessionId = typeof message.sessionId === "string" ? message.sessionId : undefined;
    const target = typeof params?.sessionId === "string" ? params.sessionId : undefined;
    if (message.method === "Target.attachedToTarget" && target) {
      // A child of a released session belongs to no one either.
      if (sessionId && this.retired.has(sessionId)) {
        this.retired.add(target);
        return;
      }
      this.sessions.add(target);
    } else if (message.method === "Target.detachedFromTarget" && target) {
      this.sessions.delete(target);
      if (this.retired.delete(target)) return;
    }
    if (sessionId && this.retired.has(sessionId)) return;
    if (this.client?.readyState === WebSocket.OPEN) this.client.send(text);
  }

  // ---------------------------------------------------------------------------
  // The browser
  // ---------------------------------------------------------------------------

  private ensureBrowser(): Promise<Running> {
    if (this.browser?.mode === "agent" && !this.browser.closing) return Promise.resolve(this.browser);
    if (!this.starting) {
      this.starting = (async () => {
        await this.closing;
        if (this.stopped) throw new Error("the browser gate is stopping");
        return this.launch("agent", { headless: true });
      })().finally(() => {
        this.starting = null;
      });
    }
    return this.starting;
  }

  private async launch(mode: Running["mode"], where: { headless: boolean; display?: string }): Promise<Running> {
    await this.options.beforeLaunch?.(mode);
    let launched: Awaited<ReturnType<typeof launchBrowser>>;
    try {
      if (this.stopped) throw new Error("the browser gate is stopping");
      launched = await launchBrowser({
        executable: this.options.executable,
        userDataDir: this.options.profileDir,
        headless: where.headless,
        display: where.display,
        transport: "pipe",
        extraArgs: this.options.extraArgs,
        log: this.log,
      });
    } catch (error) {
      this.options.onBrowserStopped?.();
      throw error;
    }
    const running: Running = { ...launched, mode };
    this.browser = running;
    this.changed();
    launched.connection.onRaw((text, message) => this.fromBrowser(running, text, message));
    launched.connection.onClose((reason) => this.gone(running, `the browser connection closed (${reason})`));
    launched.process.once("exit", (code, signal) => this.gone(running, `the browser exited (${signal ?? `code ${code}`})`));
    this.log(`browser started (pid ${launched.pid}${mode === "login" ? ", for signing in" : ""})`);
    if (mode === "agent") await this.setDownloads(running);
    return running;
  }

  private async setDownloads(running: Running) {
    let folder: string | null = null;
    try {
      folder = this.options.downloadDir();
      if (folder) fs.mkdirSync(folder, { recursive: true });
    } catch (error) {
      this.log(`no download folder: ${(error as Error).message}`);
      folder = null;
    }
    const params = folder ? { behavior: "allow", downloadPath: folder } : { behavior: "deny" };
    await running.connection.send("Browser.setDownloadBehavior", params).catch((error: Error) => this.log(`downloads not set: ${error.message}`));
  }

  /** The browser ended (closed by the gate, crashed or killed). */
  private gone(running: Running, reason: string) {
    if (this.browser !== running) return;
    this.browser = null;
    running.connection.onRaw(null);
    this.pending.clear();
    this.sessions.clear();
    this.retired.clear();
    killBrowser(running.process);
    if (!running.closing) this.log(reason);
    this.options.onBrowserStopped?.();
    if (running.mode === "login") this.finishLogin("the browser closed");
    else this.dropClient(CLOSE.browserExited, "the browser exited");
    this.changed();
  }

  /** Close the browser, gently first. */
  private closeBrowser(reason: string): Promise<void> {
    const running = this.browser;
    if (!running) return this.closing ?? Promise.resolve();
    if (running.closing) return this.closing ?? Promise.resolve();
    running.closing = true;
    this.log(`closing the browser: ${reason}`);
    const done = running.process.exitCode !== null || running.process.signalCode !== null;
    const exited = done ? Promise.resolve() : new Promise<void>((resolve) => running.process.once("exit", () => resolve()));
    running.connection.send("Browser.close", {}, undefined, 5_000).catch(() => {});
    const timer = setTimeout(() => killBrowser(running.process), 5_000);
    const closing = exited.then(() => {
      clearTimeout(timer);
      this.gone(running, reason);
      if (this.closing === closing) this.closing = null;
    });
    this.closing = closing;
    return closing;
  }

  private checkIdle() {
    const running = this.browser;
    const idleMs = this.options.idleMs;
    if (!running || running.mode !== "agent" || running.closing || !idleMs || this.starting) return;
    if (Date.now() - this.lastActivity < idleMs) return;
    this.dropClient(CLOSE.idle, "the browser was idle and is closed; connect again to start it");
    void this.closeBrowser(`no requests for ${Math.round(idleMs / 1000)} s`);
  }

  // ---------------------------------------------------------------------------
  // Login mode
  // ---------------------------------------------------------------------------

  /** Show a browser on the agent's profile for the user to sign in; the client is kept out until it ends. Returns where it shows. */
  async startLogin(): Promise<LoginWhere> {
    if (this.stopped) throw new Error("the browser gate is stopping");
    if (this.login) return this.login.where;
    const target = await this.options.loginDisplay();
    if (!target.ok) throw new Error(target.reason);
    // Another call may have started it meanwhile.
    const started = this.login as LoginState | null;
    if (started) return started.where;
    const where: LoginWhere = { ...(target.display ? { display: target.display } : {}), ...(target.headless ? { headless: true } : {}) };
    this.login = { where, timer: setTimeout(() => this.finishLogin("signing in took too long"), this.options.loginTimeoutMs ?? 30 * 60_000) };
    this.login.timer.unref();
    this.log("login mode: the agent is kept out");
    this.changed();
    this.dropClient(CLOSE.login, "the user is signing in to sites in this browser; try again later");
    await this.starting?.catch(() => {});
    await this.closeBrowser("login mode");
    if (!this.login) throw new Error("login mode ended before the browser started");
    let running: Running;
    try {
      running = await this.launch("login", { headless: target.headless ?? false, display: target.display });
    } catch (error) {
      this.finishLogin(`the browser did not start: ${(error as Error).message}`);
      throw error;
    }
    // Login ends when the user closes the last window (when Chrome doesn't quit by itself then).
    const pages = new Set<string>();
    running.connection.on("Target.targetCreated", (params) => {
      const info = params.targetInfo as Json | undefined;
      if (info?.type === "page" && typeof info.targetId === "string") pages.add(info.targetId);
    });
    running.connection.on("Target.targetDestroyed", (params) => {
      if (typeof params.targetId === "string" && pages.delete(params.targetId) && pages.size === 0) this.finishLogin("the window was closed");
    });
    await running.connection.send("Target.setDiscoverTargets", { discover: true }).catch(() => {});
    return where;
  }

  /** End login mode (the user is done, the window closed, or it took too long). */
  finishLogin(reason: string) {
    const login = this.login;
    if (!login) return;
    this.login = null;
    clearTimeout(login.timer);
    this.log(`login mode ended: ${reason}`);
    if (this.browser?.mode === "login") void this.closeBrowser("login mode ended");
    this.changed();
  }
}
