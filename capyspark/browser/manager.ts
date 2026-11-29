/**
 * One agent's browser (docs/capyspark.md, "Browser"): started on first use,
 * started again when it was closed, stopped with CapySpark's process. It
 * keeps track of the tabs, reads pages through the in-page library
 * (page-script.ts) in an isolated world, and acts on them with CDP input
 * events — never the X pointer or keyboard, so it needs no desktop turn and
 * never gets in another agent's way.
 *
 * After an action it waits for the page to settle (a navigation to load, the
 * network to go quiet, both bounded) and reports what changed. JavaScript
 * dialogs are answered at once (alerts and "leave page?" accepted, confirm
 * and prompt dismissed) and reported; file choosers are suppressed;
 * downloads go to the agent's workspace or are refused.
 */
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { screenshotGeometry } from "../../lib/agent/coords";
import { CdpConnection } from "./cdp";
import { editingCommand, modifierBit, parseKeys, type KeyChord } from "./keys";
import { killBrowser, launchBrowser, type BrowserTransport } from "./launch";
import { PAGE_LIBRARY, type RawSnapshot, type SnapshotToken } from "./page-script";
import { diffSnapshots, formatSnapshot, pageHeader, renderTokens, SNAPSHOT_LIMIT } from "./snapshot";

type Json = Record<string, unknown>;

export interface BrowserManagerOptions {
  /** The browser to run (looked for again before each start), or null when there is none. */
  executable: () => string | null;
  userDataDir: string;
  headless: boolean;
  display?: string;
  transport: BrowserTransport;
  extraArgs?: string[];
  /** The agent's working directory: download paths are shown relative to it. */
  cwd: string;
  /** Where finished downloads go (in a writable workspace), or null: downloads are refused. */
  downloadDir: string | null;
  log?: (message: string) => void;
  /**
   * Before a visible browser opens its window or brings a tab to the front
   * (Target.createTarget, Target.activateTarget): both raise the window, which
   * takes the keyboard focus.
   */
  beforeFocus?: (signal: AbortSignal) => Promise<void>;
  /**
   * Before a browser process starts: the server checks there is memory for
   * one more (lib/system/memory.ts). Throws (a BrowserError) when there isn't.
   */
  beforeLaunch?: (signal: AbortSignal) => Promise<void>;
  /** The browser started (its window's owner, on the shared desktop). */
  onLaunched?: (pid: number) => void;
  /** The browser process is gone (closed, crashed, or it failed to start after beforeLaunch). */
  onClosed?: () => void;
  /** A download was saved. */
  onDownloaded?: (file: string) => void;
}

interface Tab {
  targetId: string;
  sessionId: string;
  frameId: string;
  /** The isolated world's execution context in the current document. */
  world: number | null;
  loading: boolean;
  /** Requests in flight: id → when they started. */
  requests: Map<string, number>;
  /** Documents loaded in the main frame since attaching. */
  navigations: number;
  /** The page text the model last got (for change lists). */
  lastText: string | null;
}

interface Download {
  guid: string;
  name: string;
  received: number;
  total: number;
  done: Promise<void>;
  finish: () => void;
  finished: boolean;
}

export interface ActionResult {
  text: string;
  /** The element acted on, as the page describes it. */
  target?: string;
}

export interface BrowserScreenshot {
  data: string;
  mimeType: "image/jpeg";
  width: number;
  height: number;
  title: string;
  url: string;
}

const MAX_DOWNLOAD_BYTES = 500 * 1024 * 1024;
const REF = /^e\d+$/;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const quote = (text: string) => JSON.stringify(text);

export class BrowserError extends Error {}

function cancelled(signal: AbortSignal) {
  if (signal.aborted) throw new BrowserError("Cancelled.");
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** A file name a download may be saved under: no folders, no control characters. */
export function downloadName(suggested: string): string {
  const base = path.basename(suggested.replace(/\\/g, "/"));
  const clean = base.replace(/[\u0000-\u001f\u007f/:*?"<>|]/g, "_").replace(/^\.+/, "").trim().slice(0, 150);
  return clean || "download";
}

/** `dir/name`, or "name (2).ext" and so on when that exists. */
export function uniquePath(dir: string, name: string): string {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let n = 1; ; n++) {
    const candidate = path.join(dir, n === 1 ? name : `${stem} (${n})${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
}

export class BrowserManager {
  private browser: { process: ChildProcess; connection: CdpConnection; pid: number } | null = null;
  private starting: Promise<void> | null = null;
  private stopping = false;
  private readonly attached = new Map<string, Tab>();
  private readonly sessions = new Map<string, Tab>();
  /** Page targets in the order they appeared, and their titles and URLs. */
  private order: string[] = [];
  private readonly info = new Map<string, { title: string; url: string }>();
  private current: string | null = null;
  private notes: string[] = [];
  private nextRef = 1;
  private readonly downloads = new Map<string, Download>();
  private downloadsBegun = 0;
  /** Tabs the page opened while an action ran. */
  private opened: string[] | null = null;
  private readonly stagingDir: string;
  private readonly onExit = () => {
    if (this.browser) killBrowser(this.browser.process);
  };

  constructor(private readonly options: BrowserManagerOptions) {
    this.stagingDir = path.join(options.userDataDir, "..", "browser-downloads");
  }

  get running(): boolean {
    return this.browser !== null;
  }

  private get connection(): CdpConnection {
    if (!this.browser) throw new BrowserError("The browser is not running.");
    return this.browser.connection;
  }

  private send<T = Json>(method: string, params: Json = {}, sessionId?: string, timeoutMs?: number): Promise<T> {
    return this.connection.send<T>(method, params, sessionId, timeoutMs);
  }

  // --- the browser process -----------------------------------------------------

  private async start(signal: AbortSignal) {
    this.starting ??= this.launch(signal).finally(() => {
      this.starting = null;
    });
    await this.starting;
  }

  private async launch(signal: AbortSignal) {
    const executable = this.options.executable();
    if (!executable) {
      throw new BrowserError("No Chrome or Chromium was found on this machine. Install one (scripts/install-ubuntu-deps.sh --chrome) or set CAPYDESK_BROWSER.");
    }
    await this.options.beforeLaunch?.(signal);
    let launched: Awaited<ReturnType<typeof launchBrowser>>;
    try {
      if (!this.options.headless) await this.options.beforeFocus?.(signal);
      cancelled(signal);
      launched = await launchBrowser({
        executable,
        userDataDir: this.options.userDataDir,
        headless: this.options.headless,
        display: this.options.display,
        transport: this.options.transport,
        extraArgs: this.options.extraArgs,
        log: this.options.log,
      });
    } catch (error) {
      // The room it was given is free again.
      this.options.onClosed?.();
      throw error;
    }
    this.browser = launched;
    this.stopping = false;
    this.attached.clear();
    this.sessions.clear();
    this.order = [];
    this.info.clear();
    this.current = null;
    process.on("exit", this.onExit);
    const { connection, process: child } = launched;
    const lost = (why: string) => {
      if (this.browser !== launched) return;
      this.browser = null;
      process.off("exit", this.onExit);
      killBrowser(child);
      this.options.onClosed?.();
      if (!this.stopping) this.notes.push(`The browser closed (${why}); the next browser tool starts it again.`);
      // Downloads in progress end with it.
      for (const download of [...this.downloads.values()]) this.endDownload(download);
    };
    child.once("exit", () => lost("its process ended"));
    connection.onClose((reason) => lost(reason));
    this.listen(connection);
    this.options.onLaunched?.(launched.pid);
    this.options.log?.(`browser started (pid ${launched.pid}, ${this.options.headless ? "headless" : `on ${this.options.display ?? "the desktop"}`})`);

    await connection.send("Target.setDiscoverTargets", { discover: true });
    const { targetInfos } = await connection.send<{ targetInfos: Json[] }>("Target.getTargets");
    for (const info of targetInfos) this.seen(info);
    if (this.options.downloadDir) {
      fs.mkdirSync(this.stagingDir, { recursive: true, mode: 0o700 });
      await connection.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: this.stagingDir, eventsEnabled: true });
    } else {
      await connection.send("Browser.setDownloadBehavior", { behavior: "deny", eventsEnabled: true });
    }
  }

  /** Stop the browser (CapySpark's process ends). */
  async close() {
    const browser = this.browser;
    if (!browser) return;
    this.stopping = true;
    const exited = new Promise<void>((resolve) => {
      if (browser.process.exitCode !== null || browser.process.signalCode !== null) resolve();
      else browser.process.once("exit", () => resolve());
    });
    await browser.connection.send("Browser.close", {}, undefined, 1_000).catch(() => {});
    await Promise.race([exited, sleep(1_500)]);
    killBrowser(browser.process);
    browser.connection.close();
    if (this.browser === browser) {
      this.browser = null;
      this.options.onClosed?.();
    }
    process.off("exit", this.onExit);
  }

  private isPage(info: Json): boolean {
    const url = String(info.url ?? "");
    return info.type === "page" && !url.startsWith("devtools://") && !url.startsWith("chrome-extension://");
  }

  private seen(info: Json) {
    const id = String(info.targetId);
    if (!this.isPage(info)) return;
    if (!this.order.includes(id)) {
      this.order.push(id);
      if (this.opened && info.openerId) this.opened.push(id);
    }
    this.info.set(id, { title: String(info.title ?? ""), url: String(info.url ?? "") });
  }

  private listen(connection: CdpConnection) {
    const tabOf = (sessionId: string | undefined) => (sessionId ? this.sessions.get(sessionId) : undefined);
    connection.on("Target.targetCreated", ({ targetInfo }) => this.seen(targetInfo as Json));
    connection.on("Target.targetInfoChanged", ({ targetInfo }) => this.seen(targetInfo as Json));
    connection.on("Target.targetDestroyed", ({ targetId }) => {
      const id = String(targetId);
      this.order = this.order.filter((item) => item !== id);
      this.info.delete(id);
      const tab = this.attached.get(id);
      if (tab) {
        this.attached.delete(id);
        this.sessions.delete(tab.sessionId);
      }
      if (this.current === id) this.current = null;
    });
    connection.on("Target.detachedFromTarget", ({ sessionId }) => {
      const tab = this.sessions.get(String(sessionId));
      if (!tab) return;
      this.sessions.delete(tab.sessionId);
      this.attached.delete(tab.targetId);
    });
    connection.on("Page.frameStartedLoading", ({ frameId }, sessionId) => {
      const tab = tabOf(sessionId);
      if (tab && frameId === tab.frameId) tab.loading = true;
    });
    connection.on("Page.frameStoppedLoading", ({ frameId }, sessionId) => {
      const tab = tabOf(sessionId);
      if (tab && frameId === tab.frameId) tab.loading = false;
    });
    connection.on("Page.loadEventFired", (_params, sessionId) => {
      const tab = tabOf(sessionId);
      if (tab) tab.loading = false;
    });
    connection.on("Page.frameNavigated", ({ frame }, sessionId) => {
      const tab = tabOf(sessionId);
      const main = frame as { id: string; parentId?: string };
      if (!tab || main.parentId) return;
      tab.frameId = main.id;
      tab.world = null;
      tab.navigations++;
    });
    connection.on("Page.javascriptDialogOpening", ({ type, message }, sessionId) => {
      const tab = tabOf(sessionId);
      if (!tab) return;
      const accept = type === "alert" || type === "beforeunload";
      void connection.send("Page.handleJavaScriptDialog", { accept }, sessionId).catch(() => {});
      const text = String(message ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
      this.notes.push(`The page showed ${type === "beforeunload" ? "a \"leave this page?\" dialog" : `a ${String(type)} dialog`}${text ? ` (${quote(text)})` : ""}; it was ${accept ? "accepted" : "dismissed (Cancel)"}.`);
    });
    connection.on("Page.fileChooserOpened", () => {
      this.notes.push("The page asked for a file to upload; uploading files is not supported, so none was chosen.");
    });
    connection.on("Inspector.targetCrashed", (_params, sessionId) => {
      if (tabOf(sessionId)) this.notes.push("The page crashed; reload it (browser_navigate with action reload).");
    });
    connection.on("Network.requestWillBeSent", ({ requestId, type, request }, sessionId) => {
      const tab = tabOf(sessionId);
      const url = String((request as Json | undefined)?.url ?? "");
      if (!tab || type === "WebSocket" || type === "EventSource" || url.startsWith("data:")) return;
      tab.requests.set(String(requestId), Date.now());
    });
    const finished = ({ requestId }: Json, sessionId: string | undefined) => tabOf(sessionId)?.requests.delete(String(requestId));
    connection.on("Network.loadingFinished", finished);
    connection.on("Network.loadingFailed", finished);
    connection.on("Browser.downloadWillBegin", ({ guid, suggestedFilename }) => {
      this.downloadsBegun++;
      let finish = () => {};
      const done = new Promise<void>((resolve) => {
        finish = resolve;
      });
      this.downloads.set(String(guid), { guid: String(guid), name: downloadName(String(suggestedFilename ?? "")), received: 0, total: 0, done, finish, finished: false });
      if (!this.options.downloadDir) this.notes.push(`The page tried to download "${String(suggestedFilename)}"; downloads are turned off for this agent (its primary workspace is read-only).`);
    });
    connection.on("Browser.downloadProgress", (params) => void this.downloadProgress(params));
  }

  // --- downloads -----------------------------------------------------------------

  private async downloadProgress({ guid, state, receivedBytes, totalBytes }: Json) {
    const download = this.downloads.get(String(guid));
    if (!download || download.finished) return;
    download.received = Number(receivedBytes) || 0;
    download.total = Number(totalBytes) || 0;
    if (state === "inProgress") {
      if (download.received > MAX_DOWNLOAD_BYTES) {
        await this.send("Browser.cancelDownload", { guid: download.guid }).catch(() => {});
        this.notes.push(`The download of "${download.name}" was stopped: it is larger than ${formatBytes(MAX_DOWNLOAD_BYTES)}.`);
        this.endDownload(download);
      }
      return;
    }
    if (state === "canceled") {
      if (this.options.downloadDir) this.notes.push(`The download of "${download.name}" was cancelled.`);
      this.endDownload(download);
      return;
    }
    if (state !== "completed" || !this.options.downloadDir) return;
    const staged = path.join(this.stagingDir, download.guid);
    try {
      fs.mkdirSync(this.options.downloadDir, { recursive: true });
      const target = uniquePath(this.options.downloadDir, download.name);
      try {
        fs.renameSync(staged, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
        fs.copyFileSync(staged, target);
        fs.rmSync(staged, { force: true });
      }
      const shown = path.relative(this.options.cwd, target) || target;
      this.notes.push(`Downloaded "${download.name}" (${formatBytes(download.received)}) to ${shown.startsWith("..") ? target : shown}.`);
      this.options.onDownloaded?.(target);
    } catch (error) {
      this.notes.push(`The download of "${download.name}" finished but could not be saved: ${(error as Error).message}`);
    }
    this.endDownload(download);
  }

  private endDownload(download: Download) {
    download.finished = true;
    download.finish();
    this.downloads.delete(download.guid);
  }

  // --- tabs ------------------------------------------------------------------

  private async attach(targetId: string): Promise<Tab> {
    const existing = this.attached.get(targetId);
    if (existing) return existing;
    const { sessionId } = await this.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    const tab: Tab = { targetId, sessionId, frameId: targetId, world: null, loading: false, requests: new Map(), navigations: 0, lastText: null };
    this.attached.set(targetId, tab);
    this.sessions.set(sessionId, tab);
    await Promise.all([
      this.send("Page.enable", {}, sessionId),
      this.send("Network.enable", { maxTotalBufferSize: 1024 * 1024, maxResourceBufferSize: 512 * 1024 }, sessionId),
      this.send("Page.setInterceptFileChooserDialog", { enabled: true }, sessionId).catch(() => {}),
      // Pages behave as focused although their window may not be the active one on the desktop.
      this.send("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId).catch(() => {}),
    ]);
    const { frameTree } = await this.send<{ frameTree: { frame: { id: string } } }>("Page.getFrameTree", {}, sessionId);
    tab.frameId = frameTree.frame.id;
    return tab;
  }

  /** The tab the agent works in, started and attached. */
  private async ensure(signal: AbortSignal): Promise<Tab> {
    if (!this.browser) await this.start(signal);
    cancelled(signal);
    let id = this.current && this.order.includes(this.current) ? this.current : this.order.at(-1) ?? null;
    if (!id) id = (await this.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" })).targetId;
    const tab = await this.attach(id);
    this.current = id;
    return tab;
  }

  /** The current tab, without starting the browser; null when there is none. */
  private async currentTab(): Promise<Tab | null> {
    if (!this.browser) return null;
    const id = this.current && this.order.includes(this.current) ? this.current : this.order.at(-1);
    return id ? this.attach(id) : null;
  }

  // --- the page library ----------------------------------------------------------

  private async world(tab: Tab): Promise<number> {
    if (tab.world !== null) return tab.world;
    const { executionContextId } = await this.send<{ executionContextId: number }>(
      "Page.createIsolatedWorld",
      { frameId: tab.frameId, worldName: "capydesk", grantUniveralAccess: false },
      tab.sessionId,
    );
    tab.world = executionContextId;
    return executionContextId;
  }

  /** Call a function of the page library in the tab's isolated world. */
  private async call<T>(tab: Tab, method: string, ...args: unknown[]): Promise<T> {
    const expression = `(${PAGE_LIBRARY})(${this.nextRef}).${method}(${args.map((arg) => JSON.stringify(arg ?? null)).join(", ")})`;
    for (let attempt = 0; ; attempt++) {
      const contextId = await this.world(tab);
      try {
        const reply = await this.send<{ result?: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>(
          "Runtime.evaluate",
          { expression, contextId, returnByValue: true, awaitPromise: true, userGesture: true },
          tab.sessionId,
          20_000,
        );
        if (reply.exceptionDetails) {
          throw new BrowserError(`The page script failed: ${reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text ?? "error"}`);
        }
        return reply.result?.value as T;
      } catch (error) {
        // The document changed under the world (a navigation): make a new one, once.
        if (attempt === 0 && !(error instanceof BrowserError) && /context|destroyed|not found/i.test((error as Error).message)) {
          tab.world = null;
          continue;
        }
        throw error;
      }
    }
  }

  private async read(tab: Tab, links = false): Promise<{ raw: RawSnapshot; text: string; plain: string }> {
    const raw = await this.call<RawSnapshot>(tab, "snapshot", { links });
    this.nextRef = Math.max(this.nextRef, raw.next);
    const text = renderTokens(raw.tokens);
    const plain = links ? renderTokens(raw.tokens.map((token): SnapshotToken => (token.t === "el" && token.href ? { ...token, href: undefined } : token))) : text;
    return { raw, text, plain };
  }

  private refError(ref: string, kind: string): BrowserError {
    return new BrowserError(kind === "detached"
      ? `${ref} is no longer on the page (the page changed). Take a new browser_snapshot and use a ref from it.`
      : `${ref} is not on the current page: refs belong to the page and tab they came from. Take a new browser_snapshot and use a ref from it.`);
  }

  private checkRef(ref: unknown): string {
    if (typeof ref !== "string" || !REF.test(ref.trim())) throw new BrowserError(`"${String(ref)}" is not a ref; refs look like e12 (from browser_snapshot).`);
    return ref.trim();
  }

  // --- waiting -----------------------------------------------------------------

  /** Wait for the page to settle: a document load finished and no request started in the last moment, within bounds. */
  private async settle(tab: Tab, signal: AbortSignal, { maxMs = 4_000, loadMs = 20_000, quietMs = 400 } = {}) {
    const started = Date.now();
    await sleep(150);
    let quietSince = 0;
    for (;;) {
      cancelled(signal);
      if (!this.browser || !this.attached.has(tab.targetId)) return;
      const now = Date.now();
      for (const [id, at] of tab.requests) if (now - at > 60_000) tab.requests.delete(id);
      // Requests running for long (long polling, streams) don't hold the page up.
      const busy = tab.loading || [...tab.requests.values()].some((at) => now - at < 5_000);
      if (busy) quietSince = 0;
      else if (!quietSince) quietSince = now;
      else if (now - quietSince >= quietMs) return;
      if (now - started > (tab.loading ? loadMs : maxMs)) {
        if (tab.loading) this.notes.push("The page was still loading; what it shows may change.");
        return;
      }
      await sleep(50);
    }
  }

  /** Wait until a tab attached late (a new tab) has loaded its document. */
  private async waitReady(tab: Tab, signal: AbortSignal, ms = 15_000) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      cancelled(signal);
      const reply = await this.send<{ result?: { value?: string } }>("Runtime.evaluate", { expression: "document.readyState", returnByValue: true }, tab.sessionId).catch(() => null);
      if (reply?.result?.value === "complete") break;
      await sleep(100);
    }
    await this.settle(tab, signal, { maxMs: 2_000 });
  }

  private takeNotes(): string[] {
    const notes = this.notes;
    this.notes = [];
    return notes;
  }

  /** The result of an action: what was done, notes, and the page (or what changed on it). */
  private async report(tab: Tab, done: string, fresh: boolean): Promise<string> {
    const { raw, plain } = await this.read(tab);
    let body: string | null = null;
    if (!fresh && tab.lastText !== null) {
      const diff = diffSnapshots(tab.lastText, plain);
      if (!diff.large) body = `${pageHeader(raw)}\n\n${diff.text}`;
    }
    body ??= formatSnapshot(raw, plain);
    tab.lastText = plain;
    return [done, ...this.takeNotes(), "", body].join("\n");
  }

  /** Run an action on the current tab, wait for its effects, and report them. */
  private async act(signal: AbortSignal, run: (tab: Tab) => Promise<{ done: string; target?: string }>, wait: { maxMs?: number; loadMs?: number } = {}): Promise<ActionResult> {
    const tab = await this.ensure(signal);
    const before = tab.navigations;
    const downloadsBefore = new Set(this.downloads.keys());
    this.opened = [];
    let outcome: { done: string; target?: string };
    let opened: string[];
    try {
      outcome = await run(tab);
      await this.settle(tab, signal, wait);
    } finally {
      opened = (this.opened ?? []).filter((id) => this.order.includes(id));
      this.opened = null;
    }
    let active = tab;
    if (opened.length) {
      // A visible browser already shows a tab the page opened (a click is a user gesture): no activation needed.
      active = await this.attach(opened.at(-1)!);
      this.current = active.targetId;
      if (this.options.headless) await this.send("Target.activateTarget", { targetId: active.targetId }).catch(() => {});
      await this.waitReady(active, signal);
      this.notes.push(`It opened a new tab; you are now in it (tab ${this.order.indexOf(active.targetId) + 1} of ${this.order.length}). browser_tabs switches back.`);
    } else if (!this.attached.has(tab.targetId) && this.browser) {
      // The page closed its own tab (window.close()).
      active = await this.ensure(signal);
      this.notes.push("The page closed its tab; you are now in the last tab left.");
    }
    const started = [...this.downloads.values()].filter((download) => !downloadsBefore.has(download.guid));
    if (started.length) {
      const all = Promise.all(started.map((download) => download.done));
      await Promise.race([all, sleep(60_000)]);
      for (const download of started) {
        if (!download.finished) this.notes.push(`"${download.name}" is still downloading (${formatBytes(download.received)} so far); it is saved when done.`);
      }
    }
    if (!this.browser) return { text: [outcome.done, ...this.takeNotes()].join("\n"), target: outcome.target };
    const fresh = active !== tab || active.navigations !== before;
    return { text: await this.report(active, outcome.done, fresh), target: outcome.target };
  }

  // --- input -------------------------------------------------------------------

  private async mouseClick(tab: Tab, x: number, y: number, count: number) {
    const mouse = (params: Json) => this.send("Input.dispatchMouseEvent", { x, y, modifiers: 0, ...params }, tab.sessionId);
    await mouse({ type: "mouseMoved", button: "none", buttons: 0 });
    for (let click = 1; click <= count; click++) {
      await mouse({ type: "mousePressed", button: "left", buttons: 1, clickCount: click });
      await mouse({ type: "mouseReleased", button: "left", buttons: 0, clickCount: click });
    }
  }

  private async pressChord(tab: Tab, chord: KeyChord) {
    const key = (params: Json) => this.send("Input.dispatchKeyEvent", params, tab.sessionId);
    let modifiers = 0;
    for (const held of chord.held) {
      modifiers |= modifierBit(held);
      await key({ type: "rawKeyDown", modifiers, key: held.key, code: held.code, windowsVirtualKeyCode: held.keyCode });
    }
    const { key: name, code, keyCode, text } = chord.key;
    const command = process.platform === "darwin" ? editingCommand(chord) : undefined;
    await key({
      type: text ? "keyDown" : "rawKeyDown",
      modifiers: chord.modifiers,
      key: name,
      code,
      windowsVirtualKeyCode: keyCode,
      ...(text ? { text, unmodifiedText: text } : {}),
      ...(command ? { commands: [command] } : {}),
    });
    await key({ type: "keyUp", modifiers: chord.modifiers, key: name, code, windowsVirtualKeyCode: keyCode });
    for (const held of [...chord.held].reverse()) {
      modifiers &= ~modifierBit(held);
      await key({ type: "keyUp", modifiers, key: held.key, code: held.code, windowsVirtualKeyCode: held.keyCode });
    }
  }

  // --- what the tools call -------------------------------------------------------

  /** The element a ref names, for approvals ("button \"Place order\""); throws when it is gone. */
  async describe(ref: string): Promise<string> {
    const name = this.checkRef(ref);
    const tab = await this.currentTab();
    if (!tab) throw new BrowserError("The browser is not open, so refs from before are gone. Open a page with browser_navigate first.");
    const reply = await this.call<{ target?: string; error?: string }>(tab, "describeRef", name);
    if (reply.error) throw this.refError(name, reply.error);
    return reply.target ?? name;
  }

  /** The focused element of the current page, if the browser runs and one is. */
  async describeFocused(): Promise<string | null> {
    const tab = await this.currentTab().catch(() => null);
    if (!tab) return null;
    const reply = await this.call<{ target: string | null }>(tab, "describeFocused").catch(() => null);
    return reply?.target ?? null;
  }

  async navigate(input: { url?: string; action?: "back" | "forward" | "reload" }, signal: AbortSignal): Promise<ActionResult> {
    return this.act(signal, async (tab) => {
      if (input.action === "back" || input.action === "forward") {
        const history = await this.send<{ currentIndex: number; entries: { id: number; url: string }[] }>("Page.getNavigationHistory", {}, tab.sessionId);
        const index = history.currentIndex + (input.action === "back" ? -1 : 1);
        const entry = history.entries[index];
        if (!entry) throw new BrowserError(`There is no page to go ${input.action} to.`);
        await this.send("Page.navigateToHistoryEntry", { entryId: entry.id }, tab.sessionId);
        return { done: `Went ${input.action} to ${entry.url}.` };
      }
      if (input.action === "reload") {
        await this.send("Page.reload", {}, tab.sessionId);
        return { done: "Reloaded the page." };
      }
      const url = input.url!;
      const downloads = this.downloadsBegun;
      const reply = await this.send<{ errorText?: string }>("Page.navigate", { url }, tab.sessionId, 60_000);
      if (reply.errorText) {
        // A link to a file: the navigation stops and a download starts (announced a moment later).
        if (reply.errorText.includes("ERR_ABORTED")) {
          for (let waited = 0; waited < 2_000 && this.downloadsBegun === downloads; waited += 50) await sleep(50);
          if (this.downloadsBegun > downloads) return { done: `${url} is a file download.` };
        }
        throw new BrowserError(`Could not open ${url}: ${reply.errorText}.`);
      }
      return { done: `Opened ${url}.` };
    }, { maxMs: 3_000, loadMs: 30_000 });
  }

  async snapshot(input: { offset?: number; links?: boolean; waitFor?: string }, signal: AbortSignal): Promise<string> {
    const tab = await this.ensure(signal);
    let waited = "";
    if (input.waitFor) {
      const deadline = Date.now() + 10_000;
      let found = false;
      while (!found && Date.now() < deadline) {
        cancelled(signal);
        found = await this.call<boolean>(tab, "hasText", input.waitFor).catch(() => false);
        if (!found) await sleep(250);
      }
      waited = found ? "" : `${quote(input.waitFor)} did not appear within 10 s.\n`;
    }
    const { raw, text, plain } = await this.read(tab, input.links);
    tab.lastText = plain;
    const notes = this.takeNotes();
    return `${waited}${notes.length ? `${notes.join("\n")}\n\n` : ""}${formatSnapshot(raw, text, input.offset ?? 0, SNAPSHOT_LIMIT)}`;
  }

  async click(input: { ref: string; double?: boolean }, signal: AbortSignal): Promise<ActionResult> {
    const ref = this.checkRef(input.ref);
    return this.act(signal, async (tab) => {
      const point = await this.call<{ error?: string; x?: number; y?: number; script?: boolean; covered?: string; coveredRef?: string; target?: string }>(tab, "clickPoint", ref);
      if (point.error) throw this.refError(ref, point.error);
      if (point.covered) {
        throw new BrowserError(`${ref} (${point.target}) is covered by ${point.covered}${point.coveredRef ? ` [${point.coveredRef}]` : ""}, which would get the click instead. Close or move past it first.`);
      }
      if (point.script) {
        await this.call(tab, "scriptClick", ref);
        return { done: `Clicked ${point.target} [${ref}] (by script: it has no visible area on screen).`, target: point.target };
      }
      await this.mouseClick(tab, point.x!, point.y!, input.double ? 2 : 1);
      return { done: `${input.double ? "Double-clicked" : "Clicked"} ${point.target} [${ref}].`, target: point.target };
    });
  }

  async type(input: { ref: string; text: string; clear?: boolean; submit?: boolean }, signal: AbortSignal): Promise<ActionResult> {
    const ref = this.checkRef(input.ref);
    const clear = input.clear !== false;
    return this.act(signal, async (tab) => {
      type Prepared = { error?: string; ok?: boolean; focused?: boolean; direct?: boolean; target?: string };
      let prepared = await this.call<Prepared>(tab, "prepareType", ref, clear);
      if (prepared.error === "unknown" || prepared.error === "detached") throw this.refError(ref, prepared.error);
      if (prepared.error) {
        const why = prepared.error === "disabled" ? "is disabled" : prepared.error === "readonly" ? "is read-only" : "is not a text field";
        throw new BrowserError(`${ref} (${prepared.target}) ${why}; type into a text field (textbox).`);
      }
      if (!prepared.direct && !prepared.focused) {
        // Some fields take the focus only from a real click.
        const point = await this.call<{ x?: number; y?: number }>(tab, "clickPoint", ref);
        if (point.x !== undefined && point.y !== undefined) await this.mouseClick(tab, point.x, point.y, 1);
        prepared = await this.call<Prepared>(tab, "prepareType", ref, clear);
        if (!prepared.focused) throw new BrowserError(`${ref} (${prepared.target}) did not take the keyboard focus, so nothing was typed.`);
      }
      if (prepared.direct) await this.call(tab, "setValue", ref, input.text);
      else if (input.text) await this.send("Input.insertText", { text: input.text }, tab.sessionId);
      else if (clear) await this.pressChord(tab, parseKeys("Backspace")[0]);
      if (input.submit) await this.pressChord(tab, parseKeys("Enter")[0]);
      const what = input.text ? `Typed ${[...input.text].length} characters into` : "Cleared";
      return { done: `${what} ${prepared.target} [${ref}]${input.submit ? " and pressed Enter" : ""}.`, target: prepared.target };
    }, input.submit ? { maxMs: 4_000, loadMs: 20_000 } : { maxMs: 1_500 });
  }

  async select(input: { ref: string; value: string }, signal: AbortSignal): Promise<ActionResult> {
    const ref = this.checkRef(input.ref);
    return this.act(signal, async (tab) => {
      const reply = await this.call<{ error?: string; options?: string[]; selected?: string; target?: string }>(tab, "selectOption", ref, input.value);
      switch (reply.error) {
        case undefined:
          return { done: `Selected ${quote(reply.selected ?? input.value)} in ${reply.target} [${ref}].`, target: reply.target };
        case "unknown":
        case "detached":
          throw this.refError(ref, reply.error);
        case "not-select":
          throw new BrowserError(`${ref} (${reply.target}) is not a <select> list. For other drop-downs, click it open and click the option.`);
        case "no-option":
          throw new BrowserError(`${reply.target} [${ref}] has no option ${quote(input.value)}. Its options: ${(reply.options ?? []).join(" | ")}`);
        default:
          throw new BrowserError(`${reply.target} [${ref}]: ${reply.error === "disabled" ? "the list is disabled" : "that option is disabled"}.`);
      }
    });
  }

  async scroll(input: { direction?: "up" | "down" | "left" | "right"; amount?: number; ref?: string }, signal: AbortSignal): Promise<ActionResult> {
    return this.act(signal, async (tab) => {
      if (input.ref) {
        const ref = this.checkRef(input.ref);
        const reply = await this.call<{ error?: string; target?: string }>(tab, "scrollTo", ref);
        if (reply.error) throw this.refError(ref, reply.error);
        return { done: `Scrolled ${reply.target} [${ref}] into view.`, target: reply.target };
      }
      const direction = input.direction ?? "down";
      const amount = Math.min(20, Math.max(0.1, input.amount ?? 1));
      const metrics = await this.send<{ cssVisualViewport: { clientWidth: number; clientHeight: number } }>("Page.getLayoutMetrics", {}, tab.sessionId);
      const { clientWidth: width, clientHeight: height } = metrics.cssVisualViewport;
      const vertical = direction === "up" || direction === "down";
      const sign = direction === "up" || direction === "left" ? -1 : 1;
      const delta = Math.round(sign * amount * 0.85 * (vertical ? height : width));
      const before = await this.call<{ x: number; y: number; height: number; width: number; viewport: number }>(tab, "scrollState");
      await this.send("Input.dispatchMouseEvent", {
        type: "mouseWheel", x: Math.round(width / 2), y: Math.round(height / 2), deltaX: vertical ? 0 : delta, deltaY: vertical ? delta : 0,
      }, tab.sessionId);
      await sleep(250);
      const after = await this.call<{ x: number; y: number; height: number; width: number; viewport: number }>(tab, "scrollState");
      const moved = vertical ? after.y !== before.y : after.x !== before.x;
      const where = `the view shows ${after.y}–${Math.min(after.height, after.y + after.viewport)} px of the page's ${after.height} px`;
      return { done: moved ? `Scrolled ${direction}; ${where}.` : `The page itself did not scroll ${direction} (an inner area may have; ${where}).` };
    }, { maxMs: 2_000 });
  }

  async press(input: { keys: string; ref?: string }, signal: AbortSignal): Promise<ActionResult> {
    const chords = parseKeys(input.keys);
    return this.act(signal, async (tab) => {
      let target: string | undefined;
      if (input.ref) {
        const ref = this.checkRef(input.ref);
        const reply = await this.call<{ error?: string; target?: string }>(tab, "focus", ref);
        if (reply.error) throw this.refError(ref, reply.error);
        target = reply.target;
      }
      for (const chord of chords) await this.pressChord(tab, chord);
      return { done: `Pressed ${input.keys.trim()}${target ? ` in ${target} [${input.ref}]` : ""}.`, target };
    });
  }

  async screenshot(signal: AbortSignal): Promise<BrowserScreenshot> {
    const tab = await this.ensure(signal);
    const metrics = await this.send<{ cssVisualViewport: { pageX: number; pageY: number; clientWidth: number; clientHeight: number } }>("Page.getLayoutMetrics", {}, tab.sessionId);
    const viewport = metrics.cssVisualViewport;
    const width = Math.max(1, Math.floor(viewport.clientWidth));
    const height = Math.max(1, Math.floor(viewport.clientHeight));
    const geometry = screenshotGeometry(width, height);
    const shot = await this.send<{ data: string }>("Page.captureScreenshot", {
      format: "jpeg",
      quality: 80,
      clip: { x: viewport.pageX, y: viewport.pageY, width, height, scale: 1 / geometry.scale },
    }, tab.sessionId, 30_000);
    const info = this.info.get(tab.targetId);
    return { data: shot.data, mimeType: "image/jpeg", width: geometry.width, height: geometry.height, title: info?.title ?? "", url: info?.url ?? "" };
  }

  /** Bring a tab to the front; a visible browser first waits for the agent's desktop turn (it raises the window). */
  private async focusTab(targetId: string, signal: AbortSignal) {
    if (!this.options.headless) await this.options.beforeFocus?.(signal);
    cancelled(signal);
    await this.send("Target.activateTarget", { targetId }).catch(() => {});
  }

  async tabs(input: { action: "list" | "select" | "new" | "close"; index?: number }, signal: AbortSignal): Promise<string> {
    if (input.action === "list" && !this.browser) return "The browser is not open; browser_navigate opens it.";
    const tab = await this.ensure(signal);
    const { targetInfos } = await this.send<{ targetInfos: Json[] }>("Target.getTargets");
    for (const info of targetInfos) this.seen(info);
    const list = () => this.order.map((id, index) => {
      const info = this.info.get(id);
      return `${index + 1}. ${id === this.current ? "(current) " : ""}${info?.title.trim() || "(no title)"} — ${info?.url ?? ""}`;
    }).join("\n");
    const pick = (fallback: string) => {
      if (input.index === undefined) return fallback;
      const id = this.order[input.index - 1];
      if (!id) throw new BrowserError(`There is no tab ${input.index}; there are ${this.order.length}.\n${list()}`);
      return id;
    };
    switch (input.action) {
      case "list":
        return `Tabs:\n${list()}`;
      case "new": {
        if (!this.options.headless) await this.options.beforeFocus?.(signal);
        const { targetId } = await this.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
        this.seen({ targetId, type: "page", url: "about:blank", title: "" });
        await this.attach(targetId);
        this.current = targetId;
        return `Opened a new blank tab and switched to it; browser_navigate loads a page in it.\nTabs:\n${list()}`;
      }
      case "select": {
        const id = pick(tab.targetId);
        const selected = await this.attach(id);
        this.current = id;
        await this.focusTab(id, signal);
        const { raw, plain } = await this.read(selected);
        selected.lastText = plain;
        return `Switched to tab ${this.order.indexOf(id) + 1}.\n\n${formatSnapshot(raw, plain)}`;
      }
      case "close": {
        const id = pick(tab.targetId);
        if (this.order.length === 1) {
          await this.send("Page.navigate", { url: "about:blank" }, (await this.attach(id)).sessionId);
          return "That was the only tab: it now shows a blank page instead.";
        }
        await this.send("Target.closeTarget", { targetId: id });
        this.order = this.order.filter((item) => item !== id);
        if (this.current === id) {
          this.current = this.order.at(-1) ?? null;
          if (this.current) await this.focusTab(this.current, signal);
        }
        return `Closed the tab.\nTabs:\n${list()}`;
      }
    }
  }
}
