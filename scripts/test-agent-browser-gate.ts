/**
 * Agents using browser-harness through the browser gate (docs/browser-gate-design.md,
 * "由 CapyDesk 管理"): the profile setting and what it changes.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";

import WebSocket from "ws";

import { browserMode, needsRestart, normalizeProfile, type AgentProfile } from "../lib/agent/agent-config";
import type { BrowserReply, BrowserRequest } from "../lib/agent/approval-shared";
import { parseClientMessage } from "../lib/agent/agent-ws";
import type { AgentClient } from "../lib/agent/bridge";
import { BrowserGates, gateProblem } from "../lib/agent/browser-gates";
import { browserGateEntry } from "../lib/agent/capyspark-entry";
import { agentDir, agentPaths, BROWSER_HARNESS_SKILL, buildCapySparkConfig, builtinSkillsDir } from "../lib/agent/profile";
import { saveProfile } from "../lib/agent/profile-store";
import type { ServerMessage } from "../lib/agent/protocol";
import { AgentRegistry } from "../lib/agent/registry";
import { findBrowser } from "../lib/desktop/browser";
import type { GroupProfile } from "../lib/group/group-config";
import type { TaskProfile } from "../lib/tasks/task-config";
import { WorkspaceManager } from "../lib/workspace/manager";

const GiB = 1024 ** 3;
const STATE = "/srv/capydesk/.capydesk";

function tempState(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "capydesk-gate-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function config(profile: AgentProfile) {
  return buildCapySparkConfig({
    profile,
    paths: agentPaths(STATE, profile.id),
    stateDir: STATE,
    capySparkDir: `${STATE}/capyspark`,
    skillsDir: `${STATE}/skills`,
    cwd: "/home/user",
    workspaces: [],
    sandbox: true,
    gateway: { socket: "/run/gateway.sock", token: "t" },
    terminalRunner: "/srv/capydesk/capyspark/terminal-runner.sh",
  });
}

test("browser-harness needs a workspace boundary and is not for the default agent", () => {
  assert.deepEqual(normalizeProfile({ name: "a", boundary: "confirm", browser: { mode: "harness" } }, "agent-a").browser, { mode: "harness" });
  assert.deepEqual(normalizeProfile({ name: "a", boundary: "strict", browser: { mode: "harness" } }, "agent-a").browser, { mode: "harness" });
  // The built-in tools are the default and not stored.
  assert.equal(normalizeProfile({ name: "a", browser: { mode: "tools" } }, "agent-a").browser, undefined);
  assert.equal(normalizeProfile({ name: "a", browser: null }, "agent-a").browser, undefined);
  assert.throws(() => normalizeProfile({ name: "a", browser: { mode: "harness" } }, "agent-a"), /先给 agent 打开工作区边界/);
  assert.throws(() => normalizeProfile({ name: "a", boundary: "off", browser: { mode: "harness" } }, "agent-a"), /先给 agent 打开工作区边界/);
  assert.throws(() => normalizeProfile({ name: "默认", boundary: "confirm", browser: { mode: "harness" } }, "main"), /默认 agent 不能使用 browser-harness/);
  for (const browser of [{ mode: "cdp" }, "harness", [], { mode: 1 }]) {
    assert.throws(() => normalizeProfile({ name: "a", boundary: "confirm", browser }, "agent-a"), /浏览器设置无效/, JSON.stringify(browser));
  }
  assert.equal(browserMode({ id: "a", name: "a" }), "tools");
});

test("switching the browser restarts the agent", () => {
  const base: AgentProfile = { id: "a", name: "a", boundary: "confirm" };
  assert.ok(needsRestart(base, { ...base, browser: { mode: "harness" } }));
  assert.ok(needsRestart({ ...base, browser: { mode: "harness" } }, base));
  assert.ok(!needsRestart({ ...base, browser: { mode: "harness" } }, { ...base, browser: { mode: "harness" }, name: "b" }));
});

test("with browser-harness CapySpark drops its browser tools and loads the built-in skill", () => {
  const plain = config({ id: "dev", name: "dev", boundary: "confirm", skills: ["pdf-tools"] });
  assert.equal(plain.browser, undefined);
  assert.deepEqual(plain.skills.dirs, [`${STATE}/skills/pdf-tools`]);

  const harness = config({ id: "dev", name: "dev", boundary: "confirm", skills: ["pdf-tools"], browser: { mode: "harness" } });
  assert.deepEqual(harness.browser, { mode: "harness" });
  const skill = path.join(builtinSkillsDir(), BROWSER_HARNESS_SKILL);
  assert.deepEqual(harness.skills.dirs, [`${STATE}/skills/pdf-tools`, skill]);
  // The skill ships with the code; its name is the directory's.
  const text = fs.readFileSync(path.join(skill, "SKILL.md"), "utf8");
  assert.match(text, /^---\nname: browser-harness\ndescription: .+\n---\n/);
  assert.match(text, /\bbh <<'PY'/);
});

test("client messages: browser_gate is shape-checked", () => {
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: "browser_gate", requestId: "r", agentId: "a1", op: "login" })), {
    type: "browser_gate", requestId: "r", agentId: "a1", op: "login",
  });
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: "browser_gate", requestId: "r", agentId: "a1", op: "login_done", extra: 1 })), {
    type: "browser_gate", requestId: "r", agentId: "a1", op: "login_done",
  });
  for (const message of [
    { type: "browser_gate", requestId: "r", agentId: "a1", op: "stop" },
    { type: "browser_gate", requestId: "r", agentId: "../a1", op: "login" },
    { type: "browser_gate", agentId: "a1", op: "login" },
  ]) assert.equal(parseClientMessage(JSON.stringify(message)), null, JSON.stringify(message));
});

test("why a gate can't run, as the agent's settings say it", () => {
  assert.match(gateProblem("another browser gate is running for this agent (/s/run/browser-gate-a1.sock)", "a1"), /systemctl disable --now capydesk-browser-gate@a1/);
  assert.match(gateProblem("bubblewrap can't run here (see npm run desktop:doctor): …", "a1"), /bubblewrap 不能运行/);
  assert.match(gateProblem("no Chrome or Chromium found: install one", "a1"), /没有找到 Chrome/);
  assert.equal(gateProblem("something else", "a1"), "something else");
  assert.equal(gateProblem("", "a1"), "浏览器网关无法为这个 agent 运行。");
});

test("group members and task runs use the browser tools: their instances drop the setting", (t) => {
  const dir = tempState(t);
  const registry = new AgentRegistry({ stateDir: dir, homePath: dir, workspaceRoots: [dir], limits: { total: 2 * GiB, maxRunningAgents: 3, maxDesktops: 0 } });
  t.after(() => registry.shutdown());
  const agent: AgentProfile = { id: "agent-a", name: "a", boundary: "confirm", browser: { mode: "harness" }, desktop: { mode: "none" } };
  const internals = registry as unknown as {
    instanceProfile(agent: AgentProfile, group: GroupProfile): AgentProfile;
    taskInstanceProfile(agent: AgentProfile, task: TaskProfile, board: boolean): AgentProfile;
  };
  const group = { id: "0a1b2c3d", name: "g", members: ["agent-a"], replyMode: "host", host: "agent-a", limits: { perRound: 6, depth: 4 } } as unknown as GroupProfile;
  const member = internals.instanceProfile(agent, group);
  assert.equal(member.browser, undefined);
  assert.equal(member.boundary, "confirm");
  const task = { id: "0123abcd", name: "t", agentId: "agent-a", prompt: "p", trigger: { kind: "manual" } } as unknown as TaskProfile;
  assert.equal(internals.taskInstanceProfile(agent, task, false).browser, undefined);
  assert.deepEqual(agent.browser, { mode: "harness" }, "the agent's own profile is unchanged");
});

// ---------------------------------------------------------------------------
// The server runs the gates (real gate processes)
// ---------------------------------------------------------------------------

async function waitFor<T>(what: string, check: () => T | undefined | null | false, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * A state directory with agents a1 (boundary confirm, a managed workspace, set
 * to browser-harness) and open (no boundary), and a stand-in Chrome
 * (Chrome only starts when the gate allows it).
 */
function gateState(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gates-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateDir = path.join(root, "state");
  const workspace = new WorkspaceManager({ stateDir, roots: [root], homePath: root }).create({ name: "Work", snapshots: false });
  const a1: AgentProfile = { id: "a1", name: "Browser", boundary: "confirm", browser: { mode: "harness" }, desktop: { mode: "none" }, workspaces: { primary: workspace.id }, createdAt: 1 };
  // On disk without a boundary (and so without the setting, which needs one): its gate refuses to serve it.
  const open: AgentProfile = { id: "open", name: "Open", browser: { mode: "harness" }, desktop: { mode: "none" }, createdAt: 2 };
  saveProfile(stateDir, a1);
  saveProfile(stateDir, { ...open, browser: undefined });
  const chrome = path.join(root, "fake-chrome");
  fs.writeFileSync(chrome, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const harness = { harness: path.join(root, "browser-harness"), bh: path.join(root, "bh") };
  const env = { ...process.env, CAPYDESK_BROWSER: findBrowser()?.path ?? chrome, CAPYDESK_BROWSER_GATE_IDLE: undefined };
  return { root, stateDir, a1, open, chrome, harness, env, tokenFile: path.join(agentDir(stateDir, "a1"), "tmp", ".browser-gate", "ws") };
}

function gatesFor(t: TestContext, state: ReturnType<typeof gateState>, browser: (agentId: string, request: BrowserRequest) => BrowserReply, env = state.env) {
  const requests: [string, BrowserRequest["op"]][] = [];
  const logs: string[] = [];
  const gates = new BrowserGates({
    stateDir: state.stateDir,
    allowUnsandboxed: true,
    env,
    harnessPaths: state.harness,
    log: (line) => logs.push(line),
    onChange: () => {},
    browser: async (agentId, request) => {
      requests.push([agentId, request.op]);
      return browser(agentId, request);
    },
  });
  t.after(() => gates.shutdown());
  return { gates, requests, logs };
}

/** The close code and reason of a connection to the gate's address. */
function closeOf(url: string): Promise<{ code: number; reason: string }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.on("close", (code, reason) => resolve({ code, reason: reason.toString() }));
    socket.on("error", reject);
  });
}

describe("CapyDesk runs the browser gates", () => {
  test("a gate that can't serve its agent fails with the reason and is not restarted", { timeout: 60_000 }, async (t) => {
    const state = gateState(t);
    const { gates, logs } = gatesFor(t, state, () => ({ ok: true }));
    gates.set(state.open);
    assert.equal(gates.state("open")?.state, "starting");
    const failed = await waitFor("the gate to fail", () => gates.state("open")?.state === "failed" && gates.state("open"));
    assert.match(failed.error ?? "", /没有工作区边界/);
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    assert.equal(gates.state("open")?.state, "failed", "not restarted");
    assert.equal(gates.alive("open"), false);
    assert.equal(logs.filter((line) => /cannot run/.test(line)).length, 1);
    // Saving the settings again tries again.
    gates.set(state.open);
    assert.equal(gates.state("open")?.state, "starting");
    await waitFor("the gate to fail again", () => gates.state("open")?.state === "failed");
  });

  test("a running gate: its state, a browser slot refused (1011, and for login), stopping", { timeout: 60_000 }, async (t) => {
    const state = gateState(t);
    const { gates, requests } = gatesFor(t, state, () => ({ ok: false, error: "no room: test" }));
    gates.set(state.a1);
    const running = await waitFor("the gate to run", () => gates.state("a1")?.state === "running" && gates.state("a1"));
    assert.deepEqual(running, { state: "running", chrome: "off", client: false, lastActivity: null, harnessInstalled: false });
    fs.writeFileSync(state.harness.harness, "");
    fs.writeFileSync(state.harness.bh, "");
    assert.equal(gates.alive("a1"), true);

    // The agent connects: Chrome needs a slot first, and there is none.
    const url = fs.readFileSync(state.tokenFile, "utf8");
    const closed = await closeOf(url);
    assert.equal(closed.code, 1011);
    assert.match(closed.reason, /^the browser did not start: no room: test$/);
    assert.deepEqual(requests, [["a1", "browser_start"]]);
    await waitFor("the last request to be reported", () => gates.state("a1")?.lastActivity);

    // Signing in needs a slot too (and, on Linux, a running desktop).
    await assert.rejects(gates.login("a1"), /no room: test|desktop/);
    await gates.loginDone("a1");
    assert.equal(gates.state("a1")?.chrome, "off");

    await gates.remove("a1");
    assert.equal(gates.state("a1"), undefined);
    assert.equal(gates.alive("a1"), false);
    assert.equal(fs.existsSync(state.tokenFile), false, "the address goes with the gate");
    await assert.rejects(gates.login("a1"), /没有使用 browser-harness/);
  });

  test("a gate stops when the server's end of stdin closes", { timeout: 60_000 }, async (t) => {
    const state = gateState(t);
    const { entry, nodeArgs } = browserGateEntry();
    const child = spawn(process.execPath, [...nodeArgs, entry, "run", "a1", "--managed", "--allow-unsandboxed"], {
      env: { ...state.env, CAPYDESK_STATE_DIR: state.stateDir },
      stdio: ["pipe", "pipe", "pipe"],
    });
    t.after(() => child.kill("SIGKILL"));
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    const ready = await waitFor("ready", () => out.split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((record) => record.type === "ready"));
    assert.equal(ready.status.agentId, "a1");
    assert.ok(fs.existsSync(state.tokenFile));
    child.stdin.end();
    assert.equal(await exited, 0);
    assert.equal(fs.existsSync(state.tokenFile), false);
  });

  test("with a real Chrome: the gate's Chrome takes a slot while it runs and gives it back", { timeout: 90_000, skip: findBrowser() ? false : "no Chrome or Chromium installed" }, async (t) => {
    const state = gateState(t);
    const { gates, requests } = gatesFor(t, state, () => ({ ok: true }));
    gates.set(state.a1);
    await waitFor("the gate to run", () => gates.state("a1")?.state === "running");
    const socket = new WebSocket(fs.readFileSync(state.tokenFile, "utf8"));
    t.after(() => socket.terminate());
    await new Promise((resolve, reject) => socket.once("open", resolve).once("error", reject));
    const reply = new Promise<{ id: number; result?: { product?: string } }>((resolve) => socket.once("message", (data) => resolve(JSON.parse(data.toString()))));
    socket.send(JSON.stringify({ id: 1, method: "Browser.getVersion" }));
    assert.match((await reply).result?.product ?? "", /Chrome|Chromium|Headless/);
    const busy = await waitFor("Chrome and the client in the state", () => gates.state("a1")?.chrome === "agent" && gates.state("a1")?.client && gates.state("a1"));
    assert.equal(busy.state, "running");
    assert.deepEqual(requests, [["a1", "browser_start"]]);
    await gates.remove("a1");
    assert.deepEqual(requests, [["a1", "browser_start"], ["a1", "browser_stopped"]]);
  });

  test("the registry runs the gates of agents set to browser-harness and shows their state", { timeout: 90_000 }, async (t) => {
    const state = gateState(t);
    fs.rmSync(path.join(state.stateDir, "agents", "open"), { recursive: true, force: true });
    const registry = new AgentRegistry({
      stateDir: state.stateDir,
      homePath: state.root,
      workspaceRoots: [state.root],
      limits: { total: 2 * GiB, maxRunningAgents: 3, maxDesktops: 0, maxBrowsers: 1 },
      browserGates: { allowUnsandboxed: true, env: { ...state.env, CAPYDESK_BROWSER: state.chrome }, harnessPaths: state.harness },
    });
    t.after(() => registry.shutdown());
    const messages: ServerMessage[] = [];
    const client: AgentClient = { send: (message) => { messages.push(message); } };
    registry.addClient(client);
    const summary = () => (messages.filter((m) => m.type === "agents").at(-1) as Extract<ServerMessage, { type: "agents" }> | undefined)?.agents.find((agent) => agent.id === "a1");
    await waitFor("the gate in the roster", () => summary()?.browserGate?.state === "running");
    assert.equal(messages.filter((m) => m.type === "agents").at(-1)?.type, "agents");
    assert.equal((summary() as { browserGate?: unknown }).browserGate !== undefined, true);
    assert.equal(registry.get("main")?.summary().browserGate, undefined);

    // Chrome would start: the gate asks for the machine's one browser slot, gets it, and gives it back when Chrome fails.
    const closed = await closeOf(fs.readFileSync(state.tokenFile, "utf8"));
    assert.equal(closed.code, 1011);
    const roster = () => messages.filter((m): m is Extract<ServerMessage, { type: "agents" }> => m.type === "agents").at(-1)!;
    await waitFor("the slot to be free again", () => roster().resources.runningBrowsers === 0);

    // Signing in: answered by the gate (here it can't open a browser: the stand-in Chrome fails, or there is no desktop).
    const reply = async (requestId: string, agentId: string, op: "login" | "login_done") => {
      await registry.handle({ type: "browser_gate", requestId, agentId, op }, client);
      return messages.find((m) => m.type === "reply" && m.requestId === requestId) as Extract<ServerMessage, { type: "reply" }>;
    };
    assert.match((await reply("l1", "a1", "login")).error ?? "", /browser|desktop/i);
    assert.deepEqual((await reply("l2", "a1", "login_done")).data, { ok: true });
    assert.match((await reply("l3", "main", "login")).error ?? "", /没有使用 browser-harness/);
    assert.match((await reply("l4", "nobody", "login")).error ?? "", /不存在/);
    await waitFor("the slot to be free again", () => roster().resources.runningBrowsers === 0);

    // Back to the browser tools: the gate stops.
    await registry.handle({ type: "update_agent", agentId: "a1", profile: { ...state.a1, browser: undefined } }, client);
    await waitFor("the gate to go", () => !summary()?.browserGate);
    await waitFor("the address to go", () => !fs.existsSync(state.tokenFile));
  });
});
