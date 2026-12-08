import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { normalizeProfile } from "../lib/agent/agent-config";
import { parseClientMessage } from "../lib/agent/agent-ws";
import type { AgentBridge } from "../lib/agent/bridge";
import { saveProfile } from "../lib/agent/profile-store";
import type { BridgeCommand, ServerMessage } from "../lib/agent/protocol";
import { AgentRegistry } from "../lib/agent/registry";
import { candidateDisplays } from "../lib/desktop/pool";

const GiB = 1024 ** 3;

function tempState(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "capydesk-pool-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function registry(t: TestContext, dir: string, maxDesktops: number, idleStopMs = 0, idleKeepMs?: number) {
  const instance = new AgentRegistry({ stateDir: dir, limits: { total: 4 * GiB, maxRunningAgents: 5, maxDesktops }, idleStopMs, idleKeepMs });
  t.after(() => instance.shutdown());
  return instance;
}

/** Make a bridge look running/idle without a pi process, and record what it is asked to do. */
function fake(bridge: AgentBridge, { status = "idle", alive = true, lastActiveAt = Date.now() } = {}) {
  const handled: BridgeCommand[] = [];
  let running = alive;
  Object.defineProperty(bridge, "processAlive", { get: () => running, configurable: true });
  Object.defineProperty(bridge, "status", { get: () => status, configurable: true });
  bridge.lastActiveAt = lastActiveAt;
  bridge.stopIfIdle = async () => {
    if (status !== "idle" || !running) return false;
    running = false;
    return true;
  };
  bridge.handle = async (message) => {
    handled.push(message);
  };
  return { handled, get running() { return running; } };
}

test("profiles may ask for a dedicated desktop", () => {
  assert.deepEqual(normalizeProfile({ name: "Solo", desktop: { mode: "dedicated" } }, "solo").desktop, { mode: "dedicated" });
});

test("display allocation skips displays held by X servers or other dedicated desktops", (t) => {
  const dir = tempState(t);
  const state = (display: number) => JSON.stringify({ version: 1, display, width: 1, height: 1, depth: 24, vncPort: 1, session: { name: "x", label: "x", command: [] }, passwordProtected: false, startedAt: "", pids: { xvfb: 1, session: 1, vnc: 1 } });
  fs.mkdirSync(path.join(dir, "desktops", "other"), { recursive: true });
  fs.writeFileSync(path.join(dir, "desktops", "other", "desktop.json"), state(101));
  fs.mkdirSync(path.join(dir, "desktops", "me"), { recursive: true });
  fs.writeFileSync(path.join(dir, "desktops", "me", "desktop.json"), state(104));
  const taken = new Set(["/tmp/.X100-lock", "/tmp/.X11-unix/X102"]);
  const displays = candidateDisplays(dir, "me", (file) => taken.has(String(file)));
  // 100 and 102 belong to running X servers, 101 to another agent; "me"'s own display stays available.
  assert.deepEqual(displays.slice(0, 3), [103, 104, 105]);
  assert.equal(displays.length, 100 - 3);
});

test("take-over: the shared desktop pauses its agents; a dedicated one only its own agent", async (t) => {
  const dir = tempState(t);
  saveProfile(dir, { id: "shared-a", name: "A" });
  saveProfile(dir, { id: "solo", name: "Solo", desktop: { mode: "dedicated" } });
  saveProfile(dir, { id: "shell", name: "Shell", desktop: { mode: "none" } });
  const agents = registry(t, dir, 2);
  const calls = Object.fromEntries(["main", "shared-a", "solo", "shell"].map((id) => [id, fake(agents.get(id)!).handled]));

  await agents.handle({ type: "take_over" });
  assert.deepEqual(Object.fromEntries(Object.entries(calls).map(([id, list]) => [id, list.length])), { main: 1, "shared-a": 1, solo: 0, shell: 0 });
  assert.equal(agents.lease.info().userControl, true);

  await agents.handle({ type: "take_over", desktopId: "solo" });
  await agents.handle({ type: "hand_back", desktopId: "solo", note: "done" });
  assert.deepEqual(calls.solo, [{ type: "take_over" }, { type: "hand_back", note: "done" }]);
  assert.equal(calls.main.length, 1); // the shared desktop is untouched
  await assert.rejects(agents.handle({ type: "take_over", desktopId: "shell" }), /不存在/);

  assert.deepEqual(parseClientMessage(JSON.stringify({ type: "take_over", desktopId: "solo" })), { type: "take_over", desktopId: "solo" });
  assert.equal(parseClientMessage(JSON.stringify({ type: "hand_back", desktopId: "../x" })), null);
});

test("an agent on its own desktop never waits for the shared desktop's turn", async (t) => {
  const dir = tempState(t);
  saveProfile(dir, { id: "solo", name: "Solo", desktop: { mode: "dedicated" } });
  const agents = registry(t, dir, 2);
  const ask = (id: string, request: unknown) =>
    (agents as unknown as { desktopRequest(id: string, r: unknown): Promise<unknown> }).desktopRequest(id, request);
  await ask("main", { op: "acquire", tool: "click" }); // main holds the shared desktop
  assert.deepEqual(await ask("solo", { op: "acquire", tool: "click" }), { ok: true });
  assert.equal(agents.lease.info().holder, "main");
});

test("dedicated desktops need memory for one", async (t) => {
  const dir = tempState(t);
  saveProfile(dir, { id: "solo", name: "Solo", desktop: { mode: "dedicated" } });
  const agents = registry(t, dir, 0);
  const admit = (id: string) => (agents as unknown as { admit(id: string): Promise<void> }).admit(id);
  await assert.rejects(admit("solo"), /内存不够开独占桌面/);
  await admit("main"); // shared-desktop agents are unaffected
});

test("idle agents are stopped after the idle time; busy or waiting ones are not", async (t) => {
  const dir = tempState(t);
  saveProfile(dir, { id: "busy", name: "Busy" });
  saveProfile(dir, { id: "fresh", name: "Fresh" });
  const agents = registry(t, dir, 0, 60_000);
  const now = Date.now();
  const old = fake(agents.get("main")!, { lastActiveAt: now - 120_000 });
  const busy = fake(agents.get("busy")!, { status: "running", lastActiveAt: now - 120_000 });
  const fresh = fake(agents.get("fresh")!, { lastActiveAt: now - 1_000 });
  await agents.stopIdleAgents(now, () => false);
  assert.deepEqual([old.running, busy.running, fresh.running], [false, true, true]);
});

test("while memory is plentiful, idle agents keep running until the longer keep time", async (t) => {
  const dir = tempState(t);
  saveProfile(dir, { id: "older", name: "Older" });
  saveProfile(dir, { id: "newer", name: "Newer" });
  const agents = registry(t, dir, 0, 60_000, 300_000);
  const now = Date.now();
  const oldest = fake(agents.get("main")!, { lastActiveAt: now - 400_000 });
  const older = fake(agents.get("older")!, { lastActiveAt: now - 200_000 });
  const newer = fake(agents.get("newer")!, { lastActiveAt: now - 120_000 });
  await agents.stopIdleAgents(now, () => true);
  assert.deepEqual([oldest.running, older.running, newer.running], [false, true, true], "past the keep time it stops anyway");

  // Memory runs short: the least recently active goes first, and memory is looked at again after each stop.
  const checks: boolean[] = [false, true];
  await agents.stopIdleAgents(now, () => checks.shift() ?? true);
  assert.deepEqual([older.running, newer.running], [false, true]);
});

test("when memory runs low, idle agents stop at once: those with a browser first, then the least recently active", async (t) => {
  const dir = tempState(t);
  saveProfile(dir, { id: "surfer", name: "Surfer" });
  saveProfile(dir, { id: "recent", name: "Recent" });
  saveProfile(dir, { id: "busy", name: "Busy" });
  const agents = registry(t, dir, 0, 60_000);
  const now = Date.now();
  const old = fake(agents.get("main")!, { lastActiveAt: now - 50_000 });
  const surfer = fake(agents.get("surfer")!, { lastActiveAt: now - 1_000 });
  const recent = fake(agents.get("recent")!, { lastActiveAt: now - 2_000 });
  const busy = fake(agents.get("busy")!, { status: "running", lastActiveAt: now - 90_000 });
  (agents as unknown as { browsers: Set<string> }).browsers.add("surfer");

  await agents.relieveMemoryPressure(() => false);
  assert.deepEqual([old.running, surfer.running, recent.running, busy.running], [true, true, true, true], "nothing stops while memory isn't low");

  // Low twice (before starting and after the first stop), then enough.
  const checks = [true, true, false];
  await agents.relieveMemoryPressure(() => checks.shift() ?? false);
  assert.deepEqual([old.running, surfer.running, recent.running, busy.running], [false, false, true, true]);
});

test("summaries say which desktop each agent works on; resources include desktop limits", async (t) => {
  const dir = tempState(t);
  saveProfile(dir, { id: "solo", name: "Solo", desktop: { mode: "dedicated" } });
  saveProfile(dir, { id: "shell", name: "Shell", desktop: { mode: "none" } });
  const agents = registry(t, dir, 3);
  const messages: ServerMessage[] = [];
  agents.addClient({ send: (message) => { messages.push(message); } });
  const roster = messages.find((m): m is Extract<ServerMessage, { type: "agents" }> => m.type === "agents")!;
  assert.deepEqual(Object.fromEntries(roster.agents.map((agent) => [agent.id, agent.desktop])), {
    main: { mode: "shared", id: "main" },
    solo: { mode: "dedicated", id: "solo" },
    shell: { mode: "none", id: undefined },
  });
  assert.equal(roster.resources.maxDesktops, 3);
  assert.equal(roster.resources.runningDesktops, 0);
});
