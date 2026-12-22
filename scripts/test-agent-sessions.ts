/**
 * Parallel sessions (docs/multi-session-memory-design.md): an agent's chat
 * tabs as session instances, the record of their sessions (tabs.json), the
 * session lock, and turn-taking on a dedicated desktop.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { maxSessions, needsRestart, normalizeProfile, parseTabInstanceId, tabInstanceId, type AgentProfile } from "../lib/agent/agent-config";
import { parseClientMessage } from "../lib/agent/agent-ws";
import type { AgentBridge, AgentClient } from "../lib/agent/bridge";
import type { DesktopReply, DesktopRequest } from "../lib/agent/approval-shared";
import { agentPaths, buildCapySparkConfig, tabPaths } from "../lib/agent/profile";
import { saveProfile } from "../lib/agent/profile-store";
import type { ServerMessage } from "../lib/agent/protocol";
import { AgentRegistry } from "../lib/agent/registry";
import { newestFreeSession, readTabs, tabsFile } from "../lib/agent/tabs";

const GiB = 1024 ** 3;
const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

function tempState(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "capydesk-sessions-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function registry(t: TestContext, dir: string) {
  const instance = new AgentRegistry({ stateDir: dir, limits: { total: 4 * GiB, maxRunningAgents: 5, maxDesktops: 2 }, idleStopMs: 0, browserGates: false });
  t.after(() => instance.shutdown());
  return instance;
}

type Internals = {
  bridges: Map<string, AgentBridge>;
  desktopRequest(id: string, request: DesktopRequest, signal?: AbortSignal): Promise<DesktopReply>;
  chooseSession(id: string): { file?: string; fresh?: boolean } | undefined;
};
const internals = (registry: AgentRegistry) => registry as unknown as Internals;

/** Send a request with a reply and return its data (or throw its error). */
async function ask(registry: AgentRegistry, message: Record<string, unknown>): Promise<Record<string, unknown>> {
  const replies: ServerMessage[] = [];
  const client: AgentClient = { send: (reply) => { replies.push(reply); } };
  const requestId = `r${Math.random()}`;
  await registry.handle({ ...message, requestId } as never, client);
  const reply = replies.find((m): m is Extract<ServerMessage, { type: "reply" }> => m.type === "reply" && m.requestId === requestId);
  assert.ok(reply, `no reply to ${String(message.type)}`);
  if (reply.error) throw new Error(reply.error);
  return reply.data as Record<string, unknown>;
}

/** A session file as CapySpark writes it, `minutes` old. */
function sessionFile(dir: string, id: string, minutes: number, text = "你好"): string {
  fs.mkdirSync(dir, { recursive: true });
  const at = new Date(Date.now() - minutes * 60_000);
  const file = path.join(dir, `${at.toISOString().replace(/[:.]/g, "-")}_${id}.jsonl`);
  fs.writeFileSync(file, [
    JSON.stringify({ type: "session", version: 3, id, timestamp: at.toISOString(), cwd: "/tmp" }),
    JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: at.toISOString(), message: { role: "user", content: text, timestamp: at.getTime() } }),
  ].join("\n") + "\n");
  fs.utimesSync(file, at, at);
  return file;
}

const uuid = (n: number) => `0190a6f0-0000-7000-8000-${String(n).padStart(12, "0")}`;

function setup(t: TestContext, profile: Partial<AgentProfile> = {}) {
  const dir = tempState(t);
  saveProfile(dir, { id: "dev", name: "开发者", desktop: { mode: "none" }, ...profile });
  return { dir, sessions: agentPaths(dir, "dev").sessionDir! };
}

test("tab ids and paths: the agent's settings, sessions and sandbox home; the tab's own terminal, tmp and browser", () => {
  assert.equal(tabInstanceId("dev", 2), "c-2-dev");
  assert.deepEqual(parseTabInstanceId("c-2-dev"), { agentId: "dev", index: 2 });
  // 9–39 are sub-sessions (scripts/test-agent-subsessions.ts).
  assert.deepEqual(parseTabInstanceId("c-12-dev"), { agentId: "dev", index: 12 });
  assert.equal(parseTabInstanceId("c-40-dev"), null);
  assert.equal(parseTabInstanceId("c-0-dev"), null);
  assert.equal(parseTabInstanceId("dev"), null);
  const dir = "/state";
  const agent = agentPaths(dir, "dev");
  const tab = tabPaths(dir, "dev", 2);
  assert.equal(tab.id, "c-2-dev");
  assert.equal(tab.settingsFile, agent.settingsFile);
  assert.equal(tab.sessionDir, agent.sessionDir);
  assert.equal(tab.sandboxHome, "/state/agents/dev/home");
  assert.equal(tab.terminalDir, "/state/agents/dev/tabs/2/agent-terminal");
  assert.equal(tab.tmuxSocket, "capydesk-agent-c-2-dev");
  // The default agent's tabs share its session directory, which follows its working directory.
  assert.equal(tabPaths(dir, "main", 1).sessionDir, undefined);
  // A sub-session's paths need its agent's session directory.
  assert.throws(() => tabPaths(dir, "dev", 9));
  assert.throws(() => tabPaths(dir, "dev", 40, "/x"));

  const config = buildCapySparkConfig({
    profile: { id: "c-2-dev", name: "开发者" },
    paths: tab,
    stateDir: dir,
    capySparkDir: "/state/capyspark",
    skillsDir: "/state/skills",
    cwd: "/work",
    workspaces: [],
    sandbox: false,
    newSession: true,
    gateway: { socket: "/s", token: "t" },
    terminalRunner: "/r",
  });
  assert.deepEqual(config.session, { mode: "new" });
  assert.equal(config.paths.home, "/state/agents/dev/home");
  assert.equal(config.paths.tmp, "/state/agents/dev/tabs/2/tmp");
  assert.equal(config.paths.sessionDir, "/state/agents/dev/sessions");
});

test("profiles: maxSessions is checked, defaults to 4 and doesn't restart the agent", () => {
  const profile = normalizeProfile({ name: "A", limits: { maxSessions: 2, maxTurnsPerRun: 30 } }, "a");
  assert.deepEqual(profile.limits, { maxSessions: 2, maxTurnsPerRun: 30 });
  assert.equal(maxSessions(profile), 2);
  assert.equal(maxSessions(normalizeProfile({ name: "A" }, "a")), 4);
  assert.throws(() => normalizeProfile({ name: "A", limits: { maxSessions: 10 } }, "a"), /1 到 9/);
  assert.throws(() => normalizeProfile({ name: "A", limits: { maxSessions: 0 } }, "a"), /1 到 9/);
  assert.equal(needsRestart(profile, { ...profile, limits: { ...profile.limits, maxSessions: 3 } }), false);
  assert.equal(needsRestart(profile, { ...profile, limits: { ...profile.limits, maxTurnsPerRun: 31 } }), true);
});

test("client messages: open_tab and close_tab are checked", () => {
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: "open_tab", requestId: "r", agentId: "dev" })), { type: "open_tab", requestId: "r", agentId: "dev" });
  assert.deepEqual(
    parseClientMessage(JSON.stringify({ type: "open_tab", requestId: "r", agentId: "dev", sessionId: uuid(1) })),
    { type: "open_tab", requestId: "r", agentId: "dev", sessionId: uuid(1) },
  );
  assert.equal(parseClientMessage(JSON.stringify({ type: "open_tab", requestId: "r", agentId: "dev", sessionId: "../x" })), null);
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: "close_tab", requestId: "r", instanceId: "c-1-dev" })), { type: "close_tab", requestId: "r", instanceId: "c-1-dev" });
  assert.equal(parseClientMessage(JSON.stringify({ type: "close_tab", requestId: "r", instanceId: "dev" })), null);
  // Commands may address a tab.
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: "abort", agentId: "c-1-dev" })), { type: "abort", agentId: "c-1-dev" });
});

test("tabs: open, list in the roster, record in tabs.json, keep to the limit, close", async (t) => {
  const { dir } = setup(t, { limits: { maxSessions: 3 } });
  const agents = registry(t, dir);
  const first = await ask(agents, { type: "open_tab", agentId: "dev" });
  assert.equal(first.instanceId, "c-1-dev");
  const second = await ask(agents, { type: "open_tab", agentId: "dev" });
  assert.equal(second.instanceId, "c-2-dev");
  await assert.rejects(ask(agents, { type: "open_tab", agentId: "dev" }), /最多同时打开 3 个会话/);

  const tab = internals(agents).bridges.get("c-1-dev")!;
  assert.equal(tab.isInstance, true);
  assert.equal(tab.isBackground, false);
  assert.equal(tab.baseAgentId, "dev");
  assert.equal(tab.displayName, "开发者 · 会话 2");
  assert.deepEqual(tab.summary().tab, { agentId: "dev", index: 1 });
  // A tab begins a new conversation.
  assert.deepEqual(internals(agents).chooseSession("c-1-dev"), { fresh: true });

  assert.deepEqual(readTabs(dir, "dev").map((record) => record.instance), ["dev", "c-1-dev", "c-2-dev"]);
  await ask(agents, { type: "close_tab", instanceId: "c-1-dev" });
  assert.equal(internals(agents).bridges.has("c-1-dev"), false);
  assert.deepEqual(readTabs(dir, "dev").map((record) => record.instance), ["dev", "c-2-dev"]);
  // The free index is used again.
  assert.equal((await ask(agents, { type: "open_tab", agentId: "dev" })).instanceId, "c-1-dev");
  await ask(agents, { type: "close_tab", instanceId: "c-1-dev" });
  await ask(agents, { type: "close_tab", instanceId: "c-2-dev" });
  // Only the agent's own tab left: no record.
  assert.equal(fs.existsSync(tabsFile(dir, "dev")), false);
  await assert.rejects(ask(agents, { type: "close_tab", instanceId: "c-2-dev" }), /已经关闭/);
  await assert.rejects(ask(agents, { type: "open_tab", agentId: "nobody" }), /不存在/);
});

test("session lock: a session opens in one tab only; a busy tab opens it in a new one", async (t) => {
  const { dir, sessions } = setup(t);
  const older = sessionFile(sessions, uuid(1), 30, "旧的会话");
  const newer = sessionFile(sessions, uuid(2), 5, "新的会话");
  const agents = registry(t, dir);
  const { bridges } = internals(agents);

  // In a new tab on the older session; asking again answers with the same tab.
  const opened = await ask(agents, { type: "open_tab", agentId: "dev", sessionId: uuid(1) });
  assert.equal(opened.instanceId, "c-1-dev");
  assert.equal(bridges.get("c-1-dev")!.currentSessionFile, older);
  assert.deepEqual(await ask(agents, { type: "open_tab", agentId: "dev", sessionId: uuid(1) }), { instanceId: "c-1-dev" });
  assert.deepEqual(await ask(agents, { type: "open_session", agentId: "dev", sessionId: uuid(1) }), { tab: "c-1-dev" });

  // The agent's own tab, starting with another tab open, takes the newest session no tab has.
  assert.deepEqual(internals(agents).chooseSession("dev"), { file: newer });
  bridges.get("dev")!.useSession(newer);
  // Recorded when a tab opens, and when a running tab's session changes.
  assert.deepEqual(readTabs(dir, "dev").map((record) => [record.instance, record.file]), [["dev", undefined], ["c-1-dev", older]]);
  const listed = await ask(agents, { type: "list_sessions", agentId: "c-1-dev" });
  assert.equal((listed.sessions as unknown[]).length, 2);
  assert.deepEqual(listed.open, { [uuid(1)]: "c-1-dev", [uuid(2)]: "dev" });

  // The open sessions can't be deleted from another tab.
  await assert.rejects(ask(agents, { type: "delete_session", agentId: "dev", sessionId: uuid(1) }), /会话 2/);

  // A working tab opens a conversation in a new tab rather than refusing.
  const third = sessionFile(sessions, uuid(3), 60, "第三个");
  Object.defineProperty(bridges.get("dev")!, "status", { get: () => "running", configurable: true });
  const moved = await ask(agents, { type: "open_session", agentId: "dev", sessionId: uuid(3) });
  assert.equal(moved.tab, "c-2-dev");
  assert.equal(bridges.get("c-2-dev")!.currentSessionFile, third);
  await assert.rejects(ask(agents, { type: "open_tab", agentId: "dev", sessionId: uuid(9) }), /不存在/);
});

test("tabs.json: after a restart each tab reopens its own session", async (t) => {
  const { dir, sessions } = setup(t);
  const a = sessionFile(sessions, uuid(1), 30);
  const b = sessionFile(sessions, uuid(2), 5);
  const first = new AgentRegistry({ stateDir: dir, limits: { total: 4 * GiB, maxRunningAgents: 5, maxDesktops: 0 }, idleStopMs: 0, browserGates: false });
  await ask(first, { type: "open_tab", agentId: "dev", sessionId: uuid(2) });
  internals(first).bridges.get("dev")!.useSession(a);
  await ask(first, { type: "open_tab", agentId: "dev" }); // a fresh tab: no session yet
  assert.deepEqual(readTabs(dir, "dev").map((record) => [record.instance, record.file]), [["dev", a], ["c-1-dev", b], ["c-2-dev", undefined]]);
  await first.shutdown();

  const again = registry(t, dir);
  const { bridges } = internals(again);
  assert.equal(bridges.get("dev")!.currentSessionFile, a);
  assert.equal(bridges.get("c-1-dev")!.currentSessionFile, b);
  assert.equal(bridges.get("c-2-dev")!.currentSessionFile, undefined);
  assert.deepEqual(internals(again).chooseSession("c-2-dev"), { fresh: true });

  // A record naming a file outside the agent's session directory is ignored.
  fs.writeFileSync(tabsFile(dir, "dev"), JSON.stringify({ tabs: [{ instance: "dev", file: "/etc/passwd.jsonl", openedAt: 0 }, { instance: "c-3-other", openedAt: 0 }] }));
  assert.deepEqual(readTabs(dir, "dev").map((record) => record.instance), ["dev"]);
});

test("newestFreeSession skips sessions other tabs have", (t) => {
  const dir = tempState(t);
  const a = sessionFile(dir, uuid(1), 30);
  const b = sessionFile(dir, uuid(2), 5);
  assert.equal(newestFreeSession(dir, new Set()), b);
  assert.equal(newestFreeSession(dir, new Set([b])), a);
  assert.equal(newestFreeSession(dir, new Set([a, b])), null);
  assert.equal(newestFreeSession(path.join(dir, "missing"), new Set()), null);
});

test("tabs follow the agent: profile changes, and deleting the agent closes them", async (t) => {
  const { dir } = setup(t);
  saveProfile(dir, { id: "dev", name: "开发者", desktop: { mode: "none" }, browser: undefined });
  const agents = registry(t, dir);
  await ask(agents, { type: "open_tab", agentId: "dev" });
  await agents.handle({ type: "update_agent", agentId: "dev", profile: { name: "写代码的", desktop: { mode: "none" } } });
  const tab = internals(agents).bridges.get("c-1-dev")!;
  assert.equal(tab.profile.name, "写代码的");
  assert.equal(tab.profile.id, "c-1-dev");
  await agents.handle({ type: "delete_agent", agentId: "dev" });
  assert.equal(internals(agents).bridges.has("c-1-dev"), false);
});

test("dedicated desktop: the agent and its tabs take turns; an agent alone never waits", async (t) => {
  const dir = tempState(t);
  saveProfile(dir, { id: "solo", name: "Solo", desktop: { mode: "dedicated" } });
  saveProfile(dir, { id: "other", name: "Other", desktop: { mode: "dedicated" } });
  const agents = registry(t, dir);
  await ask(agents, { type: "open_tab", agentId: "solo" });
  const { desktopRequest } = internals(agents);
  const request = (id: string, op: DesktopRequest["op"] = "acquire") => desktopRequest.call(agents, id, { op } as DesktopRequest);

  assert.deepEqual(await request("solo"), { ok: true });
  // Another agent's dedicated desktop is another lease.
  assert.deepEqual(await request("other"), { ok: true });
  // The tab waits for the agent's turn on their desktop...
  let granted: DesktopReply | null = null;
  const waiting = request("c-1-solo").then((reply) => { granted = reply; });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(granted, null);
  const roster = (agents as unknown as { roster(): Extract<ServerMessage, { type: "agents" }> }).roster();
  assert.deepEqual(roster.agents.find((agent) => agent.id === "c-1-solo")?.lease, { holding: false, waiting: 1 });
  // ...and after it, must look at the screen again: the agent acted since.
  internals(agents).bridges.get("solo")!; // still there
  (agents as unknown as { releaseDesktop(id: string): void }).releaseDesktop("solo");
  await waiting;
  assert.deepEqual(granted, { ok: true, stale: true, by: "Solo" });
  await request("c-1-solo", "saw");
  assert.deepEqual(await request("c-1-solo"), { ok: true });
});

test("sessions_context and session_send: a tab sees and leaves notes for the agent's other tabs only", async (t) => {
  const { dir } = setup(t);
  saveProfile(dir, { id: "other", name: "别的", desktop: { mode: "none" } });
  const agents = registry(t, dir);
  const { bridges } = internals(agents);
  const server = (id: string, request: Record<string, unknown>) =>
    (agents as unknown as { serverRequest(id: string, request: unknown): Promise<Record<string, unknown>> }).serverRequest(id, request);

  // Alone: no siblings, and nobody to write to.
  assert.deepEqual(await server("dev", { op: "sessions_context" }), { ok: true, self: { id: "dev", label: "会话 1" }, siblings: [] });
  assert.equal((await server("dev", { op: "session_send", to: "other", text: "hi" })).ok, false);

  await ask(agents, { type: "open_tab", agentId: "dev" });
  await ask(agents, { type: "open_tab", agentId: "other" });
  const context = await server("c-1-dev", { op: "sessions_context" });
  assert.deepEqual(context.self, { id: "c-1-dev", label: "会话 2" });
  const siblings = context.siblings as { id: string; label: string; status: string; files: string[] }[];
  assert.deepEqual(siblings.map((sibling) => [sibling.id, sibling.label, sibling.status, sibling.files]), [["dev", "会话 1", "stopped", []]]);

  // Another agent's tab is not a sibling.
  assert.match(String((await server("c-1-dev", { op: "session_send", to: "c-1-other", text: "hi" })).error), /No other session/);
  assert.match(String((await server("c-1-dev", { op: "session_send", to: "c-1-dev", text: "hi" })).error), /No other session/);
  assert.match(String((await server("c-1-dev", { op: "session_send", to: "dev", text: "  " })).error), /empty/);
  assert.match(String((await server("c-1-dev", { op: "session_send", to: "dev", text: "x".repeat(4001) })).error), /at most 4000/);

  // Not running: the note waits for its next start.
  assert.deepEqual(await server("c-1-dev", { op: "session_send", to: "dev", text: "我在改 a.ts" }), { ok: true, delivered: "queued" });
  const waiting = (bridges.get("dev") as unknown as { pendingNotes: { customType: string; content: string; details: unknown }[] }).pendingNotes;
  assert.deepEqual(waiting, [{ customType: "capydesk-session-note", content: "[来自「会话 2」的留言]\n我在改 a.ts", display: true, details: { from: "c-1-dev", label: "会话 2", title: null } }]);

  // Running: into its conversation as context at once.
  const sent: unknown[] = [];
  Object.assign(bridges.get("c-1-dev")!, { agentProcess: { alive: true, send: async (message: unknown) => { sent.push(message); return {}; } } });
  assert.deepEqual(await server("dev", { op: "session_send", to: "c-1-dev", text: "好的" }), { ok: true, delivered: "now" });
  assert.deepEqual(sent, [{
    type: "inject",
    messages: [{ customType: "capydesk-session-note", content: "[来自「会话 1」的留言]\n好的", display: true, details: { from: "dev", label: "会话 1", title: null } }],
    deliver: "context",
  }]);
  Object.assign(bridges.get("c-1-dev")!, { agentProcess: null });

  // Group members and tasks have no siblings.
  assert.deepEqual(await server("nobody", { op: "sessions_context" }), { ok: true, self: { id: "nobody", label: "" }, siblings: [] });
});

test("a running tab is told when the agent gets other tabs and when it has none left", async (t) => {
  const { dir } = setup(t);
  const agents = registry(t, dir);
  const { bridges } = internals(agents);
  const sent: unknown[] = [];
  Object.assign(bridges.get("dev")!, { agentProcess: { alive: true, send: async (message: unknown) => { sent.push(message); return {}; }, stop: async () => {} } });
  await ask(agents, { type: "open_tab", agentId: "dev" });
  await ask(agents, { type: "open_tab", agentId: "dev" });
  await ask(agents, { type: "close_tab", instanceId: "c-1-dev" });
  await ask(agents, { type: "close_tab", instanceId: "c-2-dev" });
  await tick();
  assert.deepEqual(sent, [
    { type: "configure", config: { parallelSessions: true } },
    { type: "configure", config: { parallelSessions: false } },
  ]);
  Object.assign(bridges.get("dev")!, { agentProcess: null });
});
