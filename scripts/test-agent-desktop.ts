import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { DesktopLease, USER_ACTOR } from "../lib/desktop/lease";
import { attributeWindows, isAppWindow, parseWindowList, type Attribution } from "../lib/desktop/windows";
import { saveProfile } from "../lib/agent/profile-store";
import type { ServerMessage } from "../lib/agent/protocol";
import { AgentRegistry } from "../lib/agent/registry";

const settle = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A promise's state without awaiting it. */
function track<T>(promise: Promise<T>) {
  const state: { done: boolean; value?: T; error?: Error } = { done: false };
  promise.then((value) => Object.assign(state, { done: true, value }), (error) => Object.assign(state, { done: true, error }));
  return state;
}

test("lease: one agent acting alone is never stale", async () => {
  const lease = new DesktopLease();
  try {
    for (let i = 0; i < 3; i++) assert.deepEqual(await lease.acquire("a"), { stale: false });
    assert.equal(lease.info().holder, "a");
  } finally {
    lease.dispose();
  }
});

test("lease: others wait in line, and act only after looking at the screen again", async () => {
  const lease = new DesktopLease();
  try {
    await lease.acquire("a");
    const b = track(lease.acquire("b"));
    await settle();
    assert.equal(b.done, false);
    assert.deepEqual(lease.info().queue, ["b"]);
    lease.release("a");
    await settle();
    // a acted since b's last (absent) screenshot: b must look first.
    assert.deepEqual(b.value, { stale: true, lastActor: "a" });
    lease.saw("b");
    assert.deepEqual(await lease.acquire("b"), { stale: false });
    // a looks at the screen after b's action, so it may act.
    lease.release("b");
    lease.saw("a");
    assert.deepEqual(await lease.acquire("a"), { stale: false });
  } finally {
    lease.dispose();
  }
});

test("lease: a wait the agent withdraws leaves the line; the turn goes to the next and nobody turns stale for it", async () => {
  const lease = new DesktopLease();
  try {
    await lease.acquire("a");
    lease.saw("c");
    const withdraw = new AbortController();
    const b = track(lease.acquire("b", { signal: withdraw.signal }));
    const c = track(lease.acquire("c"));
    await settle();
    assert.deepEqual(lease.info().queue, ["b", "c"]);
    withdraw.abort(); // e.g. a note that gave up waiting for the desktop
    await settle();
    assert.match(String(b.error?.message), /aborted/);
    assert.deepEqual(lease.info().queue, ["c"]);
    lease.release("a");
    await settle();
    assert.equal(c.done, true);
  } finally {
    lease.dispose();
  }
});

test("lease: a screenshot taken before someone else's action is stale", async () => {
  const lease = new DesktopLease();
  try {
    lease.saw("a");
    await lease.acquire("b");
    lease.release("b");
    assert.deepEqual(await lease.acquire("a"), { stale: true, lastActor: "b" });
    // A forced action (opening a window) never depends on a screenshot.
    assert.deepEqual(await lease.acquire("a", { force: true }), { stale: false });
  } finally {
    lease.dispose();
  }
});

test("lease: the holder loses it after being idle", async () => {
  const lease = new DesktopLease({ idleMs: 20 });
  try {
    await lease.acquire("a");
    const b = track(lease.acquire("b"));
    await sleep(40);
    assert.equal(b.done, true);
    assert.equal(lease.info().holder, "b");
  } finally {
    lease.dispose();
  }
});

test("lease: a long holder yields to waiting agents", async () => {
  let now = 0;
  const lease = new DesktopLease({ maxHoldMs: 1000, now: () => now });
  try {
    await lease.acquire("a");
    const b = track(lease.acquire("b"));
    now = 500;
    assert.deepEqual(await lease.acquire("a"), { stale: false }); // still within its minute
    now = 1600;
    const a = track(lease.acquire("a"));
    await settle();
    assert.equal(b.done, true);
    assert.equal(a.done, false);
    assert.deepEqual(lease.info(), { holder: "b", queue: ["a"], userControl: false });
  } finally {
    lease.dispose();
  }
});

test("lease: nobody acts while the user has control; afterwards everyone looks again", async () => {
  const lease = new DesktopLease();
  try {
    await lease.acquire("a");
    lease.saw("a");
    lease.pauseForUser();
    const a = track(lease.acquire("a"));
    await settle();
    assert.equal(a.done, false);
    lease.resumeFromUser();
    await settle();
    assert.deepEqual(a.value, { stale: true, lastActor: USER_ACTOR });
  } finally {
    lease.dispose();
  }
});

test("lease: an agent that stops leaves the line", async () => {
  const lease = new DesktopLease();
  try {
    await lease.acquire("a");
    const b = track(lease.acquire("b"));
    lease.release("b");
    await settle();
    assert.equal(b.error?.message, "aborted");
    assert.deepEqual(lease.info().queue, []);
  } finally {
    lease.dispose();
  }
});

test("windows: xdotool output is parsed and non-app windows are left out", () => {
  const output = [
    "@@WINDOW 41943043",
    "WINDOW=41943043", "X=0", "Y=0", "WIDTH=1280", "HEIGHT=800", "SCREEN=0",
    "PID=812",
    "NAME=Desktop",
    "@@WINDOW 52428804",
    "WINDOW=52428804", "X=40", "Y=60", "WIDTH=968", "HEIGHT=544", "SCREEN=0",
    "PID=",
    "NAME=Agent Terminal · 研究员",
    "@@WINDOW 62914563",
    "WINDOW=62914563", "X=200", "Y=100", "WIDTH=900", "HEIGHT=600", "SCREEN=0",
    "PID=4242",
    "NAME=notes.txt - Mousepad",
    "@@WINDOW 77",
    "PID=1",
    "NAME=no geometry",
    "",
  ].join("\n");
  const windows = parseWindowList(output);
  assert.deepEqual(windows.map((w) => w.id), ["41943043", "52428804", "62914563"]);
  assert.deepEqual(windows[2], { id: "62914563", x: 200, y: 100, width: 900, height: 600, title: "notes.txt - Mousepad", pid: 4242 });
  assert.equal(windows[1].pid, undefined);
  const screen = { width: 1280, height: 800 };
  assert.deepEqual(windows.filter((w) => isAppWindow(w, screen)).map((w) => w.id), ["52428804", "62914563"]);
  assert.ok(!isAppWindow({ id: "1", x: 10, y: 10, width: 40, height: 20, title: "tooltip" }, screen));
});

test("windows: owners come from terminal titles, launched processes, then launch timing", () => {
  const state: Attribution = { owners: new Map(), firstSeen: new Map() };
  const parents = new Map([[5001, 5000], [5000, 1]]);
  const launches = [
    { agentId: "dev", pid: 5000, at: 1_000 },
    { agentId: "researcher", pid: 6000, at: 2_000 },
  ];
  const terminalTitles = new Map([["Agent Terminal", "main"], ["Agent Terminal · 研究员", "researcher"]]);
  const windows = [
    { id: "1", x: 0, y: 0, width: 500, height: 400, title: "Agent Terminal · 研究员" },
    { id: "2", x: 0, y: 0, width: 500, height: 400, title: "notes.txt - Mousepad", pid: 5001 }, // child of dev's launch
    { id: "3", x: 0, y: 0, width: 500, height: 400, title: "Firefox", pid: 900 }, // reused process, appeared after researcher's launch
    { id: "4", x: 0, y: 0, width: 500, height: 400, title: "Unrelated", pid: 901 },
  ];
  attributeWindows(windows.slice(0, 3), state, { launches, terminalTitles, parentOf: (pid) => parents.get(pid) ?? null, now: 3_000 });
  assert.deepEqual(Object.fromEntries(state.owners), { 1: "researcher", 2: "dev", 3: "researcher" });
  // Too long after any launch: no owner. Owners are sticky; closed windows are forgotten.
  attributeWindows([windows[1], windows[3]], state, { launches, terminalTitles, parentOf: () => null, now: 60_000 });
  assert.deepEqual(Object.fromEntries(state.owners), { 2: "dev" });
  assert.deepEqual([...state.firstSeen.keys()], ["2", "4"]);
});

test("registry: desktop requests take turns and show in the agent summaries", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-desktop-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  saveProfile(dir, { id: "b", name: "B" });
  saveProfile(dir, { id: "offline", name: "Shell only", desktop: { mode: "none" } });
  const registry = new AgentRegistry({ stateDir: dir, limits: { total: 2 * 1024 ** 3, maxRunningAgents: 3, maxDesktops: 0 } });
  t.after(() => registry.shutdown());
  const ask = (id: string, request: unknown) =>
    (registry as unknown as { desktopRequest(id: string, r: unknown): Promise<unknown> }).desktopRequest(id, request);
  const messages: ServerMessage[] = [];
  registry.addClient({ send: (message) => { messages.push(message); } });

  assert.deepEqual(await ask("main", { op: "acquire", tool: "click" }), { ok: true });
  const b = track(ask("b", { op: "acquire", tool: "click" }));
  await sleep(200);
  const summary = messages.filter((m): m is Extract<ServerMessage, { type: "agents" }> => m.type === "agents").at(-1)!;
  const lease = Object.fromEntries(summary.agents.map((agent) => [agent.id, agent.lease]));
  assert.deepEqual(lease, { main: { holding: true }, b: { holding: false, waiting: 1 }, offline: undefined });

  registry.lease.release("main"); // main's run ended
  await settle();
  assert.deepEqual(b.value, { ok: true, stale: true, by: "默认" });
  assert.deepEqual(await ask("b", { op: "saw" }), { ok: true });
  assert.deepEqual(await ask("b", { op: "acquire", tool: "click" }), { ok: true });
  assert.deepEqual(await ask("b", { op: "teleport" }), { ok: false, error: "unknown desktop request" });
});
