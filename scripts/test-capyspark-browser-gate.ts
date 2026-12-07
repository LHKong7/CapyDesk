/**
 * The browser gate (docs/browser-gate-design.md): its rules and file checks,
 * the agent checks, the control socket and the command, and the gate itself
 * against a real Chrome (skipped when none is installed; set CAPYDESK_BROWSER
 * to run that part).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";

import WebSocket from "ws";

import { parseExtraArgs } from "../capyspark/browser/launch";
import {
  GateConfigError,
  agentWorkspaces,
  controlSocketPath,
  downloadDirOf,
  idleMsFrom,
  loginDisplayOf,
  resolveGateAgent,
  type GateAgent,
} from "../capyspark/browser-gate/agent";
import { EXIT, main, runGate } from "../capyspark/browser-gate/cli";
import { GateNotRunningError, GateRunningError, controlRequest, serveControl, type ControlHandlers } from "../capyspark/browser-gate/control";
import { createLocalFile } from "../capyspark/browser-gate/files";
import { BrowserGate, CLOSE, type GateOptions, type GateStatus } from "../capyspark/browser-gate/gate";
import { checkRequest, type FileVerdict, type RuleContext } from "../capyspark/browser-gate/rules";
import type { AgentProfile } from "../lib/agent/agent-config";
import { saveProfile } from "../lib/agent/profile-store";
import { findBrowser, type BrowserBinary } from "../lib/desktop/browser";
import { WorkspaceManager } from "../lib/workspace/manager";

const context = (localFile: RuleContext["localFile"] = (file) => ({ ok: true, path: `/host${file}` })): RuleContext => ({ capyDeskPort: 3000, localFile });

describe("the gate's rules", () => {
  test("allowed domains pass as they are", () => {
    for (const method of ["Page.enable", "Runtime.evaluate", "DOM.getDocument", "Input.dispatchMouseEvent", "Target.attachToTarget", "Network.enable", "Accessibility.getFullAXTree", "Browser.getVersion"]) {
      assert.deepEqual(checkRequest(method, { x: 1 }, context()), { allow: true }, method);
    }
  });

  test("other domains and listed methods are refused", () => {
    for (const method of ["Browser.close", "Browser.setDownloadBehavior", "Browser.grantPermissions", "Storage.getCookies", "SystemInfo.getInfo", "Tracing.start", "IO.read", "Extensions.loadUnpacked"]) {
      const verdict = checkRequest(method, {}, context());
      assert.equal(verdict.allow, false, method);
    }
    for (const method of ["Page.setDownloadBehavior", "Page.handleFileChooser", "Network.loadNetworkResource", "Network.getAllCookies", "Target.exposeDevToolsProtocol", "Target.sendMessageToTarget", "Target.createBrowserContext", "Target.openDevTools", "Target.setRemoteLocations"]) {
      const verdict = checkRequest(method, {}, context());
      assert.equal(verdict.allow, false, method);
      assert.ok(!verdict.allow && verdict.reason.length > 0);
    }
    assert.equal(checkRequest("Runtime.evaluate;rm", {}, context()).allow, false);
    assert.equal(checkRequest("evaluate", {}, context()).allow, false);
  });

  test("navigation URLs are checked and replaced by the checked form", () => {
    assert.deepEqual(checkRequest("Page.navigate", { url: "https://example.com/a b" }, context()), { allow: true, params: { url: "https://example.com/a%20b" } });
    assert.deepEqual(checkRequest("Page.navigate", { url: "example.com", frameId: "F" }, context()), { allow: true, params: { url: "https://example.com/", frameId: "F" } });
    assert.deepEqual(checkRequest("Page.navigate", { url: "about:blank" }, context()), { allow: true, params: { url: "about:blank" } });
    for (const url of ["file:///etc/passwd", "FILE:///etc/passwd", "chrome://settings", "javascript:alert(1)", "data:text/html,hi", "view-source:https://a.b", "https://u:p@example.com/", "http://127.0.0.1:3000/", "localhost:3000"]) {
      assert.equal(checkRequest("Page.navigate", { url }, context()).allow, false, url);
    }
    assert.equal(checkRequest("Page.navigate", {}, context()).allow, false);
    assert.equal(checkRequest("Page.navigate", { url: 7 }, context()).allow, false);
    // Chrome drops tabs and newlines from URLs: what goes on is never the original text.
    const sneaky = checkRequest("Page.navigate", { url: "fil\te:///etc/passwd" }, context());
    assert.ok(!sneaky.allow || !String(sneaky.params?.url).startsWith("file:"));
  });

  test("new tabs: the same check, an empty url is about:blank", () => {
    assert.deepEqual(checkRequest("Target.createTarget", { url: "" }, context()), { allow: true, params: { url: "about:blank" } });
    assert.deepEqual(checkRequest("Target.createTarget", { url: "about:blank", background: true }, context()), { allow: true, params: { url: "about:blank", background: true } });
    assert.equal(checkRequest("Target.createTarget", { url: "file:///" }, context()).allow, false);
    assert.equal(checkRequest("Target.createTarget", {}, context()).allow, false);
  });

  test("interception may not send a request somewhere else unchecked", () => {
    assert.deepEqual(checkRequest("Fetch.continueRequest", { requestId: "r" }, context()), { allow: true });
    assert.equal(checkRequest("Fetch.continueRequest", { requestId: "r", url: "file:///etc/passwd" }, context()).allow, false);
    assert.equal(checkRequest("Network.continueInterceptedRequest", { interceptionId: "i", url: "chrome://version" }, context()).allow, false);
  });

  test("uploads and drops: every path goes through localFile and is replaced by its answer", () => {
    assert.deepEqual(checkRequest("DOM.setFileInputFiles", { files: ["/tmp/a.png", "/w/b.txt"], nodeId: 4 }, context()), {
      allow: true,
      params: { files: ["/host/tmp/a.png", "/host/w/b.txt"], nodeId: 4 },
    });
    const refuse = (file: string): FileVerdict => (file.includes("secret") ? { ok: false, reason: `${file} is outside` } : { ok: true, path: file });
    assert.deepEqual(checkRequest("DOM.setFileInputFiles", { files: ["/tmp/a", "/state/secret"] }, context(refuse)), { allow: false, reason: "/state/secret is outside" });
    assert.equal(checkRequest("DOM.setFileInputFiles", { files: "/tmp/a" }, context()).allow, false);
    assert.equal(checkRequest("DOM.setFileInputFiles", {}, context()).allow, false);
    assert.deepEqual(checkRequest("Input.dispatchDragEvent", { type: "drop", x: 1, y: 2, data: { items: [], files: ["/tmp/a"], dragOperationsMask: 1 } }, context()), {
      allow: true,
      params: { type: "drop", x: 1, y: 2, data: { items: [], files: ["/host/tmp/a"], dragOperationsMask: 1 } },
    });
    assert.deepEqual(checkRequest("Input.dispatchDragEvent", { type: "dragEnter", x: 1, y: 2, data: { items: [], dragOperationsMask: 1 } }, context()), { allow: true });
    assert.equal(checkRequest("Input.dispatchDragEvent", { type: "drop", data: { items: [], files: ["/state/secret"] } }, context(refuse)).allow, false);
  });
});

describe("which files Chrome may read", () => {
  let root: string;
  let stateDir: string;
  let tmpDir: string;
  let workspace: string;
  let outside: string;

  before(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gate-files-")));
    stateDir = path.join(root, "state");
    tmpDir = path.join(stateDir, "agents", "a1", "tmp");
    workspace = path.join(stateDir, "workspaces", "w1", "files");
    outside = path.join(root, "outside");
    for (const dir of [tmpDir, workspace, outside, path.join(stateDir, "capyspark")]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "shot.png"), "png");
    fs.writeFileSync(path.join(workspace, "report.pdf"), "pdf");
    fs.writeFileSync(path.join(outside, "notes.txt"), "notes");
    fs.writeFileSync(path.join(stateDir, "capyspark", "auth.json"), "{}");
    fs.symlinkSync(path.join(stateDir, "capyspark", "auth.json"), path.join(tmpDir, "link.json"));
    fs.mkdirSync(path.join(tmpDir, "folder"));
  });
  after(() => fs.rmSync(root, { recursive: true, force: true }));

  const localFile = (sandboxed = true) =>
    createLocalFile({ stateDir, tmpDir, workspaces: () => [{ name: "Work", path: workspace, access: "read" }], sandboxed });

  test("/tmp is the agent's tmp folder in the sandbox", () => {
    assert.deepEqual(localFile()("/tmp/shot.png"), { ok: true, path: path.join(tmpDir, "shot.png") });
    assert.deepEqual(localFile()("/tmp/../tmp/shot.png"), { ok: true, path: path.join(tmpDir, "shot.png") });
  });

  test("workspaces are readable, read-only ones too", () => {
    assert.deepEqual(localFile()(path.join(workspace, "report.pdf")), { ok: true, path: path.join(workspace, "report.pdf") });
  });

  test("the state directory and everything outside are not, through links neither", () => {
    for (const file of [path.join(stateDir, "capyspark", "auth.json"), path.join(outside, "notes.txt"), "/tmp/link.json", path.join(tmpDir, "link.json")]) {
      const verdict = localFile()(file);
      assert.equal(verdict.ok, false, file);
    }
  });

  test("relative paths, missing files and folders are refused", () => {
    assert.equal(localFile()("shot.png").ok, false);
    assert.equal(localFile()("/tmp/missing.png").ok, false);
    assert.equal(localFile()("/tmp/folder").ok, false);
  });

  test("without a sandbox /tmp is the system's: the agent's tmp only by its own path", () => {
    assert.equal(localFile(false)("/tmp/shot.png").ok, false);
    assert.deepEqual(localFile(false)(path.join(tmpDir, "shot.png")), { ok: true, path: path.join(tmpDir, "shot.png") });
  });
});

// --- the gate, with a real browser ------------------------------------------------------------

const binary = findBrowser();
const skip = binary ? false : "no Chrome or Chromium installed (set CAPYDESK_BROWSER to run this part)";

type Json = Record<string, unknown>;

/** A CDP client as browser-harness's daemon is one: a WebSocket, flat sessions, no Origin. */
class Client {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (value: Json) => void; reject: (error: Error) => void }>();
  readonly events: Json[] = [];
  readonly closed: Promise<{ code: number; reason: string }>;

  private constructor(private readonly socket: WebSocket) {
    socket.on("message", (data: WebSocket.RawData) => {
      const message = JSON.parse(data.toString()) as Json;
      if (typeof message.id === "number") {
        const pending = this.pending.get(message.id);
        this.pending.delete(message.id);
        const error = message.error as { message: string } | undefined;
        if (error) pending?.reject(new Error(error.message));
        else pending?.resolve((message.result ?? {}) as Json);
      } else this.events.push(message);
    });
    this.closed = new Promise((resolve) => socket.on("close", (code, reason) => resolve({ code, reason: reason.toString() })));
  }

  static open(url: string, headers: Record<string, string> = {}): Promise<Client> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url, { headers, maxPayload: 256 * 1024 * 1024 });
      socket.once("open", () => resolve(new Client(socket)));
      socket.once("unexpected-response", (_, response) => {
        socket.terminate();
        reject(new Error(`HTTP ${response.statusCode}`));
      });
      socket.once("error", reject);
    });
  }

  send(method: string, params: Json = {}, sessionId?: string): Promise<Json> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  }

  async waitForEvent(method: string, sessionId?: string, timeoutMs = 10_000): Promise<Json> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.events.find((event) => event.method === method && (!sessionId || event.sessionId === sessionId));
      if (found) return found;
      if (Date.now() > deadline) throw new Error(`no ${method} event`);
      await sleep(50);
    }
  }

  close() {
    this.socket.close();
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, timeoutMs = 10_000, what = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

const PAGE = `<!doctype html><html><head><title>Gate test</title></head><body>
<input type="file" id="f"><a id="dl" href="/download">Download</a>
<button id="b" style="position:absolute;left:200px;top:200px;width:100px;height:40px" onclick="document.title='clicked'">Click</button>
</body></html>`;

describe("the browser gate", { skip }, () => {
  let root: string;
  let stateDir: string;
  let tmpDir: string;
  let workspace: string;
  let tokenFile: string;
  let site: http.Server;
  let siteUrl: string;
  let gate: BrowserGate;

  const options = (overrides: Partial<GateOptions> = {}): GateOptions => ({
    agentId: "a1",
    executable: binary!.path,
    profileDir: path.join(stateDir, "agents", "a1", "harness-browser"),
    tokenFile,
    extraArgs: parseExtraArgs(process.env.CAPYDESK_BROWSER_ARGS),
    capyDeskPort: 3000,
    localFile: createLocalFile({ stateDir, tmpDir, workspaces: () => [{ name: "Work", path: workspace, access: "write" }], sandboxed: true }),
    downloadDir: () => path.join(workspace, "downloads"),
    loginDisplay: () => ({ ok: true, headless: true }),
    idleMs: 0,
    tokenCheckMs: 100,
    ...overrides,
  });

  const address = () => fs.readFileSync(tokenFile, "utf8");

  /** A tab on the test site, attached with a flat session. */
  async function openPage(client: Client): Promise<string> {
    const { targetId } = (await client.send("Target.createTarget", { url: "about:blank" })) as { targetId: string };
    const { sessionId } = (await client.send("Target.attachToTarget", { targetId, flatten: true })) as { sessionId: string };
    await client.send("Page.enable", {}, sessionId);
    await client.send("Page.navigate", { url: `${siteUrl}/` }, sessionId);
    await client.waitForEvent("Page.loadEventFired", sessionId);
    return sessionId;
  }

  const evaluate = async (client: Client, expression: string, sessionId: string) =>
    ((await client.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId)) as { result: { value: unknown } }).result.value;

  before(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gate-")));
    stateDir = path.join(root, "state");
    tmpDir = path.join(stateDir, "agents", "a1", "tmp");
    workspace = path.join(stateDir, "workspaces", "w1", "files");
    tokenFile = path.join(tmpDir, ".browser-gate", "ws");
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(path.join(stateDir, "capyspark"), { recursive: true });
    fs.writeFileSync(path.join(stateDir, "capyspark", "auth.json"), "{}");
    site = http.createServer((request, response) => {
      if (request.url === "/download") {
        response.writeHead(200, { "Content-Type": "text/plain", "Content-Disposition": 'attachment; filename="report.txt"' }).end("downloaded");
      } else response.writeHead(200, { "Content-Type": "text/html" }).end(PAGE);
    });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
    gate = new BrowserGate(options());
    await gate.start();
  });

  after(async () => {
    await gate?.stop();
    await new Promise<void>((resolve) => site.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("writes its address where only the agent can read it, and keeps it there", async () => {
    assert.match(address(), /^ws:\/\/127\.0\.0\.1:\d+\/cdp\/[A-Za-z0-9_-]{43}$/);
    assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
    const first = address();
    fs.rmSync(tokenFile);
    await until(() => fs.existsSync(tokenFile), 2_000, "the address file");
    assert.equal(address(), first);
    assert.equal(gate.status().browser, null, "no browser before the first connection");
  });

  test("serves browser-harness's sequence of calls", async () => {
    const client = await Client.open(address());
    try {
      await client.send("Target.setDiscoverTargets", { discover: true });
      const { sessionId: browserSession } = (await client.send("Target.attachToBrowserTarget")) as { sessionId: string };
      await client.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, browserSession);
      const sessionId = await openPage(client);
      await Promise.all(["DOM.enable", "Runtime.enable", "Network.enable"].map((method) => client.send(method, {}, sessionId)));
      for (const type of ["mousePressed", "mouseReleased"]) {
        await client.send("Input.dispatchMouseEvent", { type, x: 250, y: 220, button: "left", clickCount: 1 }, sessionId);
      }
      assert.equal(await evaluate(client, "document.title", sessionId), "clicked");
      const shot = (await client.send("Page.captureScreenshot", { format: "png" }, sessionId)) as { data: string };
      assert.equal(Buffer.from(shot.data, "base64").subarray(1, 4).toString(), "PNG");
      assert.ok(client.events.some((event) => event.method === "Target.targetCreated"), "discovery events arrive");
    } finally {
      client.close();
    }
  });

  test("refuses a wrong token, other paths and web pages", async () => {
    await assert.rejects(Client.open(`${address()}x`), /HTTP 404/);
    await assert.rejects(Client.open(address().replace(/\/cdp\/.*/, "/json/version")), /HTTP 404/);
    await assert.rejects(Client.open(address(), { Origin: "https://example.com" }), /HTTP 403/);
  });

  test("relays the client's protocol to a headless browser", async () => {
    const client = await Client.open(address());
    try {
      const version = await client.send("Browser.getVersion");
      assert.match(String(version.product), /Chrome|Chromium|Edg/);
      assert.match(String(version.userAgent), /Headless/);
      const sessionId = await openPage(client);
      assert.equal(await evaluate(client, "document.title", sessionId), "Gate test");
      assert.equal(gate.status().browser?.mode, "agent");
      assert.equal(gate.status().client, true);
    } finally {
      client.close();
    }
  });

  test("refuses what would leave the agent's boundary, and goes on", async () => {
    const client = await Client.open(address());
    try {
      await assert.rejects(client.send("Storage.getCookies"), /not allowed by the browser gate/);
      await assert.rejects(client.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: root }), /not allowed by the browser gate/);
      await assert.rejects(client.send("Target.createTarget", { url: "file:///etc/passwd" }), /not allowed by the browser gate/);
      const sessionId = await openPage(client);
      await assert.rejects(client.send("Page.navigate", { url: "file:///etc/passwd" }, sessionId), /not allowed by the browser gate/);
      await assert.rejects(client.send("Page.navigate", { url: "http://127.0.0.1:3000/" }, sessionId), /not allowed by the browser gate/);
      // Page scripts can't go to file: themselves (Chrome's rule the gate relies on).
      await evaluate(client, "location.href = 'file:///etc/passwd'; window.open('file:///etc/hosts'); 1", sessionId);
      await sleep(500);
      assert.equal(await evaluate(client, "location.protocol", sessionId), "http:");
      const { targetInfos } = (await client.send("Target.getTargets")) as { targetInfos: { url: string }[] };
      assert.ok(targetInfos.every((target) => !target.url.startsWith("file:")), JSON.stringify(targetInfos.map((target) => target.url)));
      assert.equal(await evaluate(client, "1 + 1", sessionId), 2);
    } finally {
      client.close();
    }
  });

  test("uploads only from the agent's /tmp and workspaces", async () => {
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "upload.txt"), "hello");
    const client = await Client.open(address());
    try {
      const sessionId = await openPage(client);
      const { root: documentRoot } = (await client.send("DOM.getDocument", {}, sessionId)) as { root: { nodeId: number } };
      const { nodeId } = (await client.send("DOM.querySelector", { nodeId: documentRoot.nodeId, selector: "#f" }, sessionId)) as { nodeId: number };
      await client.send("DOM.setFileInputFiles", { nodeId, files: ["/tmp/upload.txt"] }, sessionId);
      assert.equal(await evaluate(client, "document.getElementById('f').files[0].name", sessionId), "upload.txt");
      assert.equal(await evaluate(client, "document.getElementById('f').files[0].text()", sessionId), "hello");
      await assert.rejects(
        client.send("DOM.setFileInputFiles", { nodeId, files: [path.join(stateDir, "capyspark", "auth.json")] }, sessionId),
        /not allowed by the browser gate: .*outside your workspaces/,
      );
    } finally {
      client.close();
    }
  });

  test("downloads land in the primary workspace", async () => {
    const client = await Client.open(address());
    try {
      const sessionId = await openPage(client);
      await evaluate(client, "document.getElementById('dl').click(); 1", sessionId);
      const file = path.join(workspace, "downloads", "report.txt");
      await until(() => fs.existsSync(file) && fs.readFileSync(file, "utf8") === "downloaded", 10_000, "the download");
    } finally {
      client.close();
    }
  });

  test("a new connection replaces the old one and starts clean", async () => {
    const first = await Client.open(address());
    const sessionId = await openPage(first);
    const second = await Client.open(address());
    try {
      assert.equal((await first.closed).code, CLOSE.replaced);
      await assert.rejects(second.send("Runtime.evaluate", { expression: "1" }, sessionId));
      const { targetInfos } = (await second.send("Target.getTargets")) as { targetInfos: unknown[] };
      assert.ok(targetInfos.length > 0);
    } finally {
      second.close();
    }
  });

  test("login mode keeps the client out until it ends", async () => {
    const client = await Client.open(address());
    await client.send("Browser.getVersion");
    await gate.startLogin();
    assert.equal((await client.closed).code, CLOSE.login);
    assert.equal(gate.status().login, true);
    assert.equal(gate.status().browser?.mode, "login");
    await assert.rejects(Client.open(address()), /HTTP 503/);
    gate.finishLogin("test done");
    assert.equal(gate.status().login, false);
    await until(() => gate.status().browser === null, 10_000, "the login browser to close");
    const again = await Client.open(address());
    try {
      assert.ok((await again.send("Browser.getVersion")).product);
      assert.equal(gate.status().browser?.mode, "agent");
    } finally {
      again.close();
    }
  });

  test("a browser that dies takes its client along and comes back on the next connection", async () => {
    const client = await Client.open(address());
    await client.send("Browser.getVersion");
    const pid = gate.status().browser!.pid;
    process.kill(pid, "SIGKILL");
    assert.equal((await client.closed).code, CLOSE.browserExited);
    const again = await Client.open(address());
    try {
      assert.ok((await again.send("Browser.getVersion")).product);
      assert.notEqual(gate.status().browser?.pid, pid);
    } finally {
      again.close();
    }
  });

  test("closes an idle browser, and stopping removes the address", async () => {
    const idleRoot = path.join(root, "idle");
    const idleToken = path.join(idleRoot, "tmp", ".browser-gate", "ws");
    const idle = new BrowserGate(options({ profileDir: path.join(idleRoot, "harness-browser"), tokenFile: idleToken, idleMs: 400 }));
    await idle.start();
    try {
      const client = await Client.open(fs.readFileSync(idleToken, "utf8"));
      await client.send("Browser.getVersion");
      assert.equal((await client.closed).code, CLOSE.idle);
      await until(() => idle.status().browser === null, 10_000, "the idle browser to close");
    } finally {
      await idle.stop();
    }
    assert.equal(fs.existsSync(idleToken), false);
  });
});

// ---------------------------------------------------------------------------
// The agent, the control socket and the command (no Chrome needed)
// ---------------------------------------------------------------------------

const FAKE_BROWSER: BrowserBinary = { path: "/nonexistent/chrome", source: "env", snap: false };

/** A state directory with agents: a1 (boundary confirm, a managed workspace), open (boundary off). */
function makeState(): { root: string; stateDir: string; workspace: string; profile: AgentProfile } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gate-cli-")));
  const stateDir = path.join(root, "state");
  const workspaces = new WorkspaceManager({ stateDir, roots: [root], homePath: root });
  const created = workspaces.create({ name: "Work", snapshots: false });
  const profile: AgentProfile = { id: "a1", name: "Browser", boundary: "confirm", desktop: { mode: "none" }, workspaces: { primary: created.id }, createdAt: 1 };
  saveProfile(stateDir, profile);
  saveProfile(stateDir, { id: "open", name: "Open", desktop: { mode: "none" }, createdAt: 2 });
  return { root, stateDir, workspace: created.path, profile };
}

const resolve = (stateDir: string, agentId: string, more: Partial<Parameters<typeof resolveGateAgent>[0]> = {}) =>
  resolveGateAgent({ stateDir, agentId, env: {}, sandbox: () => true, findBrowser: () => FAKE_BROWSER, ...more });

/** Run `fn` with CAPYDESK_STATE_DIR set to `stateDir`. */
async function inState<T>(stateDir: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.CAPYDESK_STATE_DIR;
  process.env.CAPYDESK_STATE_DIR = stateDir;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.CAPYDESK_STATE_DIR;
    else process.env.CAPYDESK_STATE_DIR = previous;
  }
}

/** Run `fn` with stdout and stderr captured. */
async function captured<T>(fn: () => Promise<T>): Promise<{ value: T; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const write = { out: process.stdout.write, err: process.stderr.write };
  process.stdout.write = ((chunk: string | Uint8Array) => (out.push(String(chunk)), true)) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => (err.push(String(chunk)), true)) as typeof process.stderr.write;
  try {
    return { value: await fn(), out: out.join(""), err: err.join("") };
  } finally {
    process.stdout.write = write.out;
    process.stderr.write = write.err;
  }
}

describe("the agent a gate serves", () => {
  let state: ReturnType<typeof makeState>;
  before(() => (state = makeState()));
  after(() => fs.rmSync(state.root, { recursive: true, force: true }));

  test("finds the agent's files", () => {
    const agent = resolve(state.stateDir, "a1");
    const agentDir = path.join(state.stateDir, "agents", "a1");
    assert.equal(agent.agentDir, agentDir);
    assert.equal(agent.tmpDir, path.join(agentDir, "tmp"));
    assert.equal(agent.tokenFile, path.join(agentDir, "tmp", ".browser-gate", "ws"));
    assert.equal(agent.profileDir, path.join(agentDir, "harness-browser"));
    assert.equal(agent.controlSocket, controlSocketPath(state.stateDir, "a1"));
    assert.equal(agent.sandboxed, true);
    assert.equal(agent.idleMs, 15 * 60_000);
  });

  test("refuses agents it can't keep apart", () => {
    const refused = (agentId: string, more = {}, pattern?: RegExp) =>
      assert.throws(() => resolve(state.stateDir, agentId, more), (error: Error) => error instanceof GateConfigError && (!pattern || pattern.test(error.message)));
    refused("../a1", {}, /not an agent id/);
    refused("main", {}, /default agent/);
    refused("ghost", {}, /no agent "ghost"/);
    refused("open", {}, /no workspace boundary/);
    refused("a1", { sandbox: () => false }, /bubblewrap/);
    refused("a1", { findBrowser: () => null }, /no Chrome/);
    refused("a1", { env: { CAPYDESK_BROWSER_GATE_IDLE: "soon" } }, /CAPYDESK_BROWSER_GATE_IDLE/);
    assert.equal(resolve(state.stateDir, "a1", { sandbox: () => false, allowUnsandboxed: true }).sandboxed, false);
  });

  test("reads the idle time in minutes", () => {
    assert.equal(idleMsFrom(undefined), 15 * 60_000);
    assert.equal(idleMsFrom(""), 15 * 60_000);
    assert.equal(idleMsFrom("0"), 0);
    assert.equal(idleMsFrom("2.5"), 150_000);
    assert.throws(() => idleMsFrom("-1"), GateConfigError);
  });

  test("puts the control socket elsewhere when the path is too long for one", () => {
    assert.equal(controlSocketPath("/srv/state", "a1"), "/srv/state/run/browser-gate-a1.sock");
    const long = controlSocketPath(`/srv/${"x".repeat(100)}`, "a1");
    assert.ok(long.startsWith(os.tmpdir()), long);
    assert.ok(long.endsWith("browser-gate-a1.sock"));
    assert.ok(Buffer.byteLength(long) < 104);
  });

  test("downloads go to the primary workspace, read again each time", () => {
    const workspaces = agentWorkspaces(state.stateDir, "a1");
    assert.equal(workspaces.length, 1);
    assert.equal(downloadDirOf(workspaces), path.join(state.workspace, "downloads"));
    assert.equal(downloadDirOf([]), null);
    assert.equal(downloadDirOf([{ id: "w", name: "W", path: "/w", access: "read", primary: true }]), null);
    assert.deepEqual(agentWorkspaces(state.stateDir, "ghost"), []);
  });

  test("login mode needs the desktop, except on a Mac", async () => {
    assert.deepEqual(await loginDisplayOf(state.stateDir, "darwin"), { ok: true });
    const linux = await loginDisplayOf(state.stateDir, "linux");
    assert.equal(linux.ok, false);
    assert.match(!linux.ok ? linux.reason : "", /npm run desktop -- start/);
  });
});

describe("the control socket", () => {
  let root: string;
  before(() => (root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gate-ctl-")))));
  after(() => fs.rmSync(root, { recursive: true, force: true }));

  const handlers = (overrides: Partial<ControlHandlers> = {}): ControlHandlers & { calls: string[] } => {
    const calls: string[] = [];
    return {
      calls,
      status: () => ({ agentId: "a1" }),
      login: async () => ({ display: ":1" }),
      loginDone: () => void calls.push("login_done"),
      stop: () => void calls.push("stop"),
      ...overrides,
    };
  };

  test("answers the commands, and only its owner may connect", async () => {
    const socket = path.join(root, "run", "a.sock");
    const fake = handlers();
    const server = await serveControl(socket, fake);
    try {
      assert.equal(fs.statSync(socket).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.dirname(socket)).mode & 0o777, 0o700);
      assert.deepEqual(await controlRequest(socket, "status"), { agentId: "a1" });
      assert.deepEqual(await controlRequest(socket, "login"), { display: ":1" });
      assert.equal(await controlRequest(socket, "login_done"), undefined);
      assert.equal(await controlRequest(socket, "stop"), undefined);
      await until(() => fake.calls.includes("stop"), 2_000, "stop");
      assert.deepEqual(fake.calls, ["login_done", "stop"]);
      // Unknown commands and junk get an error, and the connection stays usable.
      const answers = await new Promise<string>((done) => {
        const raw = net.connect(socket, () => raw.write('not json\n{"type":"exec","id":"x"}\n{"type":"status","id":"y"}\n'));
        let text = "";
        raw.on("data", (chunk) => {
          text += chunk.toString();
          if (text.split("\n").length > 2) {
            raw.destroy();
            done(text);
          }
        });
      });
      const [unknown, status] = answers.trim().split("\n").map((line) => JSON.parse(line) as { id: string; success: boolean; error?: string });
      assert.deepEqual([unknown.id, unknown.success], ["x", false]);
      assert.match(unknown.error ?? "", /unknown command/);
      assert.deepEqual([status.id, status.success], ["y", true]);
    } finally {
      await server.close();
    }
    assert.equal(fs.existsSync(socket), false, "closing removes the socket");
    await assert.rejects(controlRequest(socket, "status"), GateNotRunningError);
  });

  test("passes errors on", async () => {
    const socket = path.join(root, "b.sock");
    const server = await serveControl(socket, handlers({ login: async () => Promise.reject(new Error("the desktop is not running")) }));
    try {
      await assert.rejects(controlRequest(socket, "login"), /the desktop is not running/);
    } finally {
      await server.close();
    }
  });

  test("refuses a second gate, replaces a dead one's socket, leaves other files alone", async () => {
    const socket = path.join(root, "c.sock");
    const first = await serveControl(socket, handlers());
    try {
      await assert.rejects(serveControl(socket, handlers()), GateRunningError);
      assert.deepEqual(await controlRequest(socket, "status"), { agentId: "a1" }, "the first one still answers");
    } finally {
      await first.close();
    }

    // A gate killed with SIGKILL leaves its socket file behind.
    const dead = path.join(root, "d.sock");
    const child = spawn(process.execPath, ["-e", "require('net').createServer().listen(process.argv[1], () => console.log('up'))", dead], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise<void>((done) => child.stdout!.once("data", () => done()));
    child.kill("SIGKILL");
    await new Promise((done) => child.once("exit", done));
    assert.ok(fs.lstatSync(dead).isSocket());
    const next = await serveControl(dead, handlers());
    try {
      assert.deepEqual(await controlRequest(dead, "status"), { agentId: "a1" });
    } finally {
      await next.close();
    }

    const file = path.join(root, "e.sock");
    fs.writeFileSync(file, "mine");
    await assert.rejects(serveControl(file, handlers()), /not a socket/);
    assert.equal(fs.readFileSync(file, "utf8"), "mine");
  });
});

describe("the browser-gate command", () => {
  let state: ReturnType<typeof makeState>;
  let agent: GateAgent;
  before(() => {
    state = makeState();
    agent = resolve(state.stateDir, "a1");
  });
  after(() => fs.rmSync(state.root, { recursive: true, force: true }));

  test("runs until stopped through its control socket", async () => {
    const running = await runGate(agent);
    try {
      await stoppedByCommand(running);
    } finally {
      await running.shutdown();
    }
  });

  async function stoppedByCommand(running: Awaited<ReturnType<typeof runGate>>) {
    assert.match(fs.readFileSync(agent.tokenFile, "utf8"), /^ws:\/\/127\.0\.0\.1:\d+\/cdp\//);
    const status = await controlRequest<GateStatus & { pid: number; sandboxed: boolean }>(agent.controlSocket, "status");
    assert.equal(status.agentId, "a1");
    assert.equal(status.browser, null);
    assert.equal(status.pid, process.pid);
    assert.equal(status.sandboxed, true);
    assert.ok(status.port);

    // A second gate for the same agent leaves the first one's address alone.
    const address = fs.readFileSync(agent.tokenFile, "utf8");
    await assert.rejects(runGate(agent), GateRunningError);
    assert.equal(fs.readFileSync(agent.tokenFile, "utf8"), address);
    assert.deepEqual((await controlRequest<GateStatus>(agent.controlSocket, "status")).port, status.port);

    const { value, out } = await inState(state.stateDir, () => captured(() => main(["stop", "a1"])));
    assert.equal(value, EXIT.ok);
    assert.match(out, /stopping/);
    assert.equal(await running.done, EXIT.ok);
    assert.equal(fs.existsSync(agent.tokenFile), false);
    assert.equal(fs.existsSync(agent.controlSocket), false);
  }

  test("stops when the agent's boundary is turned off", async () => {
    const running = await runGate(agent, { checkEveryMs: 30 });
    saveProfile(state.stateDir, { ...state.profile, boundary: undefined });
    try {
      assert.equal(await running.done, EXIT.config);
    } finally {
      saveProfile(state.stateDir, state.profile);
      await running.shutdown();
    }
    assert.equal(fs.existsSync(agent.tokenFile), false);
  });

  test("checks its arguments and says when no gate runs", async () => {
    await inState(state.stateDir, async () => {
      for (const argv of [[], ["run"], ["fly", "a1"], ["status", "a1", "--force"], ["login", "--done"]]) {
        const { value, err } = await captured(() => main(argv));
        assert.equal(value, EXIT.config, argv.join(" "));
        assert.match(err, /Usage/);
      }
      const status = await captured(() => main(["status", "a1"]));
      assert.equal(status.value, EXIT.failed);
      assert.match(status.err, /not running/);
      const run = await captured(() => main(["run", "open"]));
      assert.equal(run.value, EXIT.config);
      assert.match(run.err, /no workspace boundary/);
    });
  });

  test("starts and ends login mode for the user", { skip }, async () => {
    const running = await runGate({ ...agent, browser: binary! }, { env: { CAPYDESK_BROWSER_ARGS: process.env.CAPYDESK_BROWSER_ARGS }, loginDisplay: () => ({ ok: true, headless: true }) });
    try {
      assert.deepEqual(await controlRequest(agent.controlSocket, "login"), { headless: true });
      const status = await controlRequest<GateStatus>(agent.controlSocket, "status");
      assert.equal(status.login, true);
      assert.equal(status.browser?.mode, "login");
      await controlRequest(agent.controlSocket, "login_done");
      assert.equal((await controlRequest<GateStatus>(agent.controlSocket, "status")).login, false);
      await until(() => running.gate.status().browser === null, 10_000, "the login browser to close");
    } finally {
      await running.shutdown();
    }
  });
});
