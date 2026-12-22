/**
 * Sub-sessions (docs/multi-session-memory-design.md, part 6): a chat hands a
 * task to a session of its own (session_spawn) and waits for its answer
 * (session_wait). Ids and paths, the profile setting, the server's books
 * (lib/agent/subsessions.ts: results, waiting, the shared run budget), the
 * line in the starting conversation's summary, the registry's refusals, and
 * a whole spawn and wait through CapySpark against scripts/mock-llm.mjs.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import {
  isSubIndex,
  needsRestart,
  normalizeProfile,
  parseTabInstanceId,
  subSessionLabel,
  tabInstanceId,
  type AgentProfile,
} from "../lib/agent/agent-config";
import type { ServerReply, ServerRequest, SessionsReply } from "../lib/agent/approval-shared";
import type { AgentBridge, AgentClient } from "../lib/agent/bridge";
import { agentDir, agentPaths, buildCapySparkConfig, subSessionDir, tabPaths, type CapySparkLaunch } from "../lib/agent/profile";
import { saveProfile } from "../lib/agent/profile-store";
import type { ServerMessage } from "../lib/agent/protocol";
import { AgentRegistry } from "../lib/agent/registry";
import { writeAgentSettings } from "../lib/agent/settings";
import { runOutcome, shortAnswer, SubSessions, type SubRun } from "../lib/agent/subsessions";
import { parseSummary, serializeSummary } from "../lib/memory/format";
import { summaryText } from "../lib/memory/prompt";
import { lightSummary, withSubSession } from "../lib/memory/recall";
import { MemoryStore } from "../lib/memory/store";

const GiB = 1024 ** 3;

function tempDir(t: TestContext, prefix = "capydesk-subsessions-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

type Internals = {
  bridges: Map<string, AgentBridge>;
  serverRequest(id: string, request: ServerRequest, signal?: AbortSignal): Promise<ServerReply>;
};
const internals = (registry: AgentRegistry) => registry as unknown as Internals;

const launch = (profile: AgentProfile, extra: Partial<CapySparkLaunch> = {}): CapySparkLaunch => ({
  profile,
  paths: agentPaths("/state", profile.id),
  stateDir: "/state",
  capySparkDir: "/state/capyspark",
  skillsDir: "/state/skills",
  cwd: "/work",
  workspaces: [],
  sandbox: false,
  newSession: true,
  gateway: { socket: "/s", token: "t" },
  terminalRunner: "/r",
  ...extra,
});

test("ids and paths: sub-sessions are tabs 9–39, their conversations in a folder of the agent's", () => {
  assert.equal(isSubIndex(8), false);
  assert.equal(isSubIndex(9), true);
  assert.equal(isSubIndex(39), true);
  assert.equal(isSubIndex(40), false);
  assert.deepEqual(parseTabInstanceId(tabInstanceId("dev", 39)), { agentId: "dev", index: 39 });
  assert.equal(subSessionLabel("查资料"), "子会话「查资料」");
  const sessions = agentPaths("/state", "dev").sessionDir!;
  assert.equal(subSessionDir(sessions), "/state/agents/dev/sessions/subsessions");
  const sub = tabPaths("/state", "dev", 9, sessions);
  assert.equal(sub.id, "c-9-dev");
  assert.equal(sub.sessionDir, "/state/agents/dev/sessions/subsessions");
  assert.equal(sub.settingsFile, agentPaths("/state", "dev").settingsFile);
  assert.equal(sub.terminalDir, "/state/agents/dev/tabs/9/agent-terminal");
  assert.throws(() => tabPaths("/state", "dev", 9), /session directory/i);
});

test("profiles: subSessions is a boolean, kept only when on, and restarts the agent", () => {
  assert.equal(normalizeProfile({ name: "A", subSessions: true }, "a").subSessions, true);
  assert.equal("subSessions" in normalizeProfile({ name: "A", subSessions: false }, "a"), false);
  assert.throws(() => normalizeProfile({ name: "A", subSessions: "yes" }, "a"), /子会话/);
  const off = normalizeProfile({ name: "A" }, "a");
  assert.equal(needsRestart(off, { ...off, subSessions: true }), true);
});

test("config: the tools for the agent's chats only; a sub-session gets its section and reads memory only", () => {
  const profile: AgentProfile = { id: "dev", name: "开发者", subSessions: true, memory: { enabled: true } };
  assert.equal(buildCapySparkConfig(launch(profile)).subSessions, true);
  assert.equal(buildCapySparkConfig(launch({ ...profile, subSessions: undefined })).subSessions, undefined);
  // Group members, tasks, tests and dreams never start sub-sessions.
  assert.equal(buildCapySparkConfig(launch(profile, { group: { id: "g", name: "G", members: [] } as never })).subSessions, undefined);
  assert.equal(buildCapySparkConfig(launch(profile, { selfTest: true })).subSessions, undefined);
  const sub = buildCapySparkConfig(launch(profile, { subSession: { parent: "dev", parentLabel: "主会话", title: "查资料" } }));
  assert.equal(sub.subSessions, undefined);
  assert.deepEqual(sub.subSession, { parent: "dev", parentLabel: "主会话", title: "查资料" });
  assert.equal(sub.memory?.writable, false);
});

const run = (extra: Partial<SubRun> = {}): SubRun => ({ at: Date.now(), aborted: false, text: "好了", usage: { tokens: 10, cost: 0.01 }, files: [], ...extra });

test("books: results, waiting with a timeout and an abort", async () => {
  const subs = new SubSessions();
  subs.add({ id: "c-9-dev", agentId: "dev", parent: "dev", title: "甲", openedAt: 1, pool: null });
  subs.add({ id: "c-10-dev", agentId: "dev", parent: "dev", title: "乙", openedAt: 2, pool: null });
  subs.add({ id: "c-11-dev", agentId: "dev", parent: "c-1-dev", title: "丙", openedAt: 3, pool: null });
  assert.deepEqual(subs.openOf("dev").map((record) => record.title), ["甲", "乙"]);
  subs.started("c-9-dev");
  subs.started("c-10-dev");
  // Nothing working: at once.
  await subs.wait(["c-11-dev"], 10_000);
  // The time limit.
  const started = Date.now();
  await subs.wait(["c-9-dev"], 50);
  assert.ok(Date.now() - started >= 40);
  // An abort.
  const controller = new AbortController();
  const aborted = subs.wait(["c-9-dev"], 10_000, controller.signal);
  controller.abort();
  await aborted;
  // Done when all are.
  let done = false;
  const both = subs.wait(["c-9-dev", "c-10-dev"], 10_000).then(() => { done = true; });
  subs.settled("c-9-dev", run());
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(done, false);
  subs.closed("c-10-dev");
  await both;
  assert.equal(subs.get("c-9-dev")?.runs, 1);
  assert.equal(subs.get("c-10-dev")?.closed, true);
  assert.deepEqual(subs.openOf("dev").map((record) => record.title), ["甲"]);
});

test("books: a run's sub-sessions share what it has left; used up, they stop", () => {
  const subs = new SubSessions();
  assert.equal(subs.poolFor("dev", null), null);
  assert.equal(SubSessions.share(null, null), undefined);
  const pool = subs.poolFor("dev", { maxTokens: 100, maxCost: 1 });
  assert.ok(pool);
  // The same run's next sub-session joins the same pool, and gets no more than the run has left now.
  assert.equal(subs.poolFor("dev", { maxTokens: 60 }), pool);
  subs.add({ id: "a", agentId: "dev", parent: "dev", title: "a", openedAt: 1, pool });
  subs.add({ id: "b", agentId: "dev", parent: "dev", title: "b", openedAt: 2, pool });
  subs.started("a");
  subs.started("b");
  assert.equal(subs.used("a", 30, 0.1), false);
  assert.deepEqual(SubSessions.share(pool, { maxTokens: 60 }), { maxTokens: 60, maxCost: 0.9 });
  assert.deepEqual(SubSessions.share(pool, { maxTokens: 90, maxCost: 1 }), { maxTokens: 70, maxCost: 0.9 });
  assert.equal(subs.used("b", 70, 0.1), true, "used up just now");
  assert.equal(subs.used("b", 1, 0), false, "only once");
  assert.equal(pool.exhausted, true);
  assert.deepEqual(subs.poolMates("a").map((record) => record.id), ["a", "b"]);
  // A new run of the chat: a new pool.
  subs.parentRunStarted("dev");
  assert.notEqual(subs.poolFor("dev", { maxTokens: 100 }), pool);
});

test("books: how a run reads in session_wait", () => {
  assert.deepEqual(runOutcome(run(), false), { status: "done" });
  assert.deepEqual(runOutcome(run({ aborted: true }), true), { status: "stopped", reason: "the run's budget was used up" });
  assert.deepEqual(runOutcome(run({ aborted: true }), false), { status: "stopped", reason: "it was stopped" });
  assert.equal(runOutcome(run({ stopReason: "max_turns" }), false).status, "stopped");
  assert.equal(runOutcome(run({ stopReason: "budget" }), false).status, "stopped");
  assert.deepEqual(runOutcome(run({ stopReason: "error", error: "429" }), false), { status: "error", reason: "429" });
  assert.equal(shortAnswer("  ", 10), null);
  assert.equal(shortAnswer("abc", 10), "abc");
  assert.match(shortAnswer("x".repeat(20), 10)!, /^x{10}\n…\(shortened/);
});

test("summaries: a sub-session's run is a line of the starting conversation's summary", () => {
  const facts = {
    session: "0190a6f0-0000-7000-8000-000000000001", title: "整理报告", started: "2026-01-01T00:00:00.000Z", now: "2026-01-01T01:00:00.000Z",
    workspaces: ["w1"], subTitle: "查资料", outcome: "done" as const, answer: "找到了三篇", files: ["工作区/a.md"],
  };
  const first = withSubSession(undefined, facts);
  assert.equal(first.session, "0190a6f0-0000-7000-8000-000000000001");
  assert.equal(first.title, "整理报告");
  assert.deepEqual(first.subSessions, ["「查资料」（完成）：找到了三篇"]);
  assert.deepEqual(first.files, ["工作区/a.md"]);
  // The same title again replaces its line; another adds one; a web read marks it.
  const second = withSubSession(first, { ...facts, answer: "找到了四篇", files: ["工作区/b.md"] });
  const third = withSubSession(second, { ...facts, subTitle: "写摘要", outcome: "stopped", answer: null, web: true });
  assert.deepEqual(third.subSessions, ["「查资料」（完成）：找到了四篇", "「写摘要」（停下了）"]);
  assert.deepEqual(third.files, ["工作区/a.md", "工作区/b.md"]);
  assert.equal(third.trust, "web");
  // Written and read back; the conversation's own summary keeps the lines; the prompt shows them.
  assert.deepEqual(parseSummary(serializeSummary(third)).subSessions, third.subSessions);
  const light = lightSummary(third, {
    session: facts.session, title: "整理报告", started: facts.started, now: facts.now, workspaces: ["w1"], files: [], outcome: "done",
  } as never);
  assert.deepEqual(light.subSessions, third.subSessions);
  assert.match(summaryText(third), /Sub-sessions: 「查资料」（完成）：找到了四篇; 「写摘要」（停下了）/);
});

test("registry: spawn is refused when off, for others than the agent's chats, and at once without a run slot", async (t) => {
  const dir = tempDir(t);
  saveProfile(dir, { id: "dev", name: "开发者", desktop: { mode: "none" }, subSessions: true });
  saveProfile(dir, { id: "plain", name: "普通", desktop: { mode: "none" } });
  const registry = new AgentRegistry({ stateDir: dir, limits: { total: 8 * GiB, maxRunningAgents: 2, maxDesktops: 0 }, idleStopMs: 0, browserGates: false });
  t.after(() => registry.shutdown());
  const spawnOp = (title = "查资料", task = "看看 README") => ({ op: "subsession_spawn", title, task, desktop: false }) as ServerRequest;
  const ask = (id: string, request: ServerRequest) => internals(registry).serverRequest(id, request) as Promise<SessionsReply>;

  assert.match(JSON.stringify(await ask("plain", spawnOp())), /off for you/);
  assert.match(JSON.stringify(await ask("dev", spawnOp("", "x"))), /title and a task/);
  assert.match(JSON.stringify(await ask("dev", spawnOp("t".repeat(61)))), /too long/);
  assert.match(JSON.stringify(await ask("dev", { op: "subsession_wait", ids: ["c-9-dev"], timeoutMs: 10 } as ServerRequest)), /Not sub-sessions you started/);

  // The chat works: with 2 slots, a sub-session may use only one (the last is kept for a private chat). No queueing.
  const parent = internals(registry).bridges.get("dev")!;
  Object.defineProperty(parent, "processAlive", { get: () => true });
  Object.defineProperty(parent, "status", { get: () => "running" });
  const started = Date.now();
  const reply = await ask("dev", spawnOp());
  assert.equal(reply.ok, false);
  assert.match(JSON.stringify(reply), /No run slot is free/);
  assert.ok(Date.now() - started < 5000, "fails at once");
  // Nothing is left of it.
  assert.equal([...internals(registry).bridges.keys()].some((id) => id.startsWith("c-")), false);
  assert.equal(fs.existsSync(path.join(agentDir(dir, "dev"), "tabs", "9")), false);
});

test("registry: leftover sub-session folders go when the agent comes back; they are not reopened", async (t) => {
  const dir = tempDir(t);
  saveProfile(dir, { id: "dev", name: "开发者", desktop: { mode: "none" }, subSessions: true });
  const leftover = path.join(agentDir(dir, "dev"), "tabs", "12", "tmp");
  fs.mkdirSync(leftover, { recursive: true });
  fs.writeFileSync(path.join(agentDir(dir, "dev"), "tabs.json"), JSON.stringify({ version: 1, tabs: [{ instance: "c-12-dev", openedAt: 1 }] }));
  const registry = new AgentRegistry({ stateDir: dir, limits: { total: 8 * GiB, maxRunningAgents: 4, maxDesktops: 0 }, idleStopMs: 0, browserGates: false });
  t.after(() => registry.shutdown());
  assert.equal(fs.existsSync(path.join(agentDir(dir, "dev"), "tabs", "12")), false);
  assert.equal(internals(registry).bridges.has("c-12-dev"), false);
});

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

test("registry: a chat starts a sub-session and waits for its answer, through CapySpark and the scripted model", { timeout: 120_000 }, async (t) => {
  const root = fs.realpathSync(tempDir(t, "capydesk-subsessions-run-"));
  const port = await freePort();
  const mock: ChildProcess = spawn(process.execPath, [path.join(import.meta.dirname, "mock-llm.mjs"), "--port", String(port), "--delay", "0"], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => mock.kill());
  await new Promise<void>((resolve) => mock.stdout!.on("data", (chunk) => String(chunk).includes("listening") && resolve()));
  const tmuxDir = path.join(root, "tmux");
  fs.mkdirSync(tmuxDir, { mode: 0o700 });
  const previousTmux = process.env.TMUX_TMPDIR;
  process.env.TMUX_TMPDIR = tmuxDir;
  t.after(() => {
    const sockets = path.join(tmuxDir, `tmux-${process.getuid?.() ?? 0}`);
    for (const socket of fs.existsSync(sockets) ? fs.readdirSync(sockets) : []) spawnSync("tmux", ["-L", socket, "kill-server"]);
    if (previousTmux === undefined) delete process.env.TMUX_TMPDIR;
    else process.env.TMUX_TMPDIR = previousTmux;
  });
  const capySparkDir = path.join(root, "capyspark");
  fs.mkdirSync(capySparkDir, { recursive: true });
  fs.writeFileSync(path.join(capySparkDir, "models.json"), JSON.stringify({
    providers: {
      mock: {
        baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "mock-key",
        models: [{ id: "mock-agent", name: "Mock", input: ["text"], contextWindow: 128000, maxTokens: 8000, cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }],
      },
    },
  }));
  saveProfile(root, { id: "dev", name: "开发者", desktop: { mode: "none" }, subSessions: true, memory: { enabled: true } });
  writeAgentSettings({ model: { provider: "mock", id: "mock-agent" }, approvalMode: "auto" }, path.join(agentDir(root, "dev"), "agent.json"));
  const registry = new AgentRegistry({
    stateDir: root, homePath: root, workspaceRoots: [root],
    limits: { total: 8 * GiB, maxRunningAgents: 4, maxDesktops: 0 }, idleStopMs: 0, browserGates: false, dreamTickMs: 0,
  });
  t.after(() => registry.shutdown());
  const messages: ServerMessage[] = [];
  const client: AgentClient = { send: (message) => { messages.push(message); } };
  registry.addClient(client);
  const ask = async <T>(message: Record<string, unknown>): Promise<T> => {
    const requestId = `r${Math.random()}`;
    await registry.handle({ ...message, requestId } as never, client);
    const reply = messages.find((m): m is Extract<ServerMessage, { type: "reply" }> => m.type === "reply" && m.requestId === requestId);
    assert.ok(reply, `no reply to ${String(message.type)}`);
    if (reply.error) throw new Error(reply.error);
    return reply.data as T;
  };

  // A workspace of its own: files changed there are recorded (the home workspace's aren't).
  const { id: workspaceId } = await registry.workspaces.create({ name: "报告" });
  await registry.handle({
    type: "update_agent", agentId: "dev",
    profile: { name: "开发者", desktop: { mode: "none" }, subSessions: true, memory: { enabled: true }, workspaces: { primary: workspaceId } },
  }, client);

  const childPlan = JSON.stringify([{ tool: "bash", args: { command: "echo found > found.txt" } }, { say: "子任务完成：找到了" }]);
  const plan = [
    { tool: "session_spawn", args: { title: "查资料", task: `把结果写进 found.txt。\nPLAN: ${childPlan}` } },
    { tool: "session_wait", args: { ids: ["c-9-dev"], timeout_seconds: 60 } },
    { say: "都做完了" },
  ];
  const parent = internals(registry).bridges.get("dev")!;
  const settled = parent.waitSettled();
  await registry.handle({ type: "prompt", agentId: "dev", text: `PLAN: ${JSON.stringify(plan)}` }, client);
  const result = await settled;
  assert.equal(result.aborted, false);
  assert.equal(result.text, "都做完了");

  // The parent's session has the spawn and the child's answer in session_wait's result.
  const sessions = parent.sessionDirectory();
  const parentFile = fs.readdirSync(sessions).filter((name) => name.endsWith(".jsonl")).map((name) => path.join(sessions, name))[0];
  const parentEntries = fs.readFileSync(parentFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const toolText = (name: string) => parentEntries
    .filter((entry) => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === name)
    .map((entry) => entry.message.content.map((part: { text?: string }) => part.text ?? "").join(""))
    .join("\n");
  assert.match(toolText("session_spawn"), /Started sub-session "c-9-dev"/);
  assert.match(toolText("session_wait"), /^All 1 done\.[\s\S]*子任务完成：找到了/);
  assert.match(toolText("session_wait"), /Files it changed: 报告\/found\.txt/);
  assert.equal(fs.readFileSync(path.join(registry.workspaces.root(workspaceId), "found.txt"), "utf8"), "found\n");

  // The child: a tab under the chat, its conversation in sessions/subsessions, its task a message from the chat, not the user.
  const child = internals(registry).bridges.get("c-9-dev")!;
  assert.ok(child, "the sub-session is open");
  assert.deepEqual(child.tab?.sub && { parent: child.tab.sub.parent, title: child.tab.sub.title }, { parent: "dev", title: "查资料" });
  assert.equal(child.displayName, "开发者 · 子会话「查资料」");
  assert.equal(child.profile.desktop?.mode, "none");
  await new Promise((resolve) => setTimeout(resolve, 300));
  const roster = messages.filter((m): m is Extract<ServerMessage, { type: "agents" }> => m.type === "agents").at(-1)!;
  assert.deepEqual(roster.agents.find((agent) => agent.id === "c-9-dev")?.tab, { agentId: "dev", index: 9, parent: "dev", title: "查资料" });
  const childDir = path.join(sessions, "subsessions");
  const childFiles = fs.readdirSync(childDir).filter((name) => name.endsWith(".jsonl"));
  assert.equal(childFiles.length, 1);
  const childEntries = fs.readFileSync(path.join(childDir, childFiles[0]), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const task = childEntries.find((entry) => entry.type === "custom_message");
  assert.equal(task?.customType, "capydesk-subsession-task");
  assert.match(String(task?.content), /^\[来自「会话 1」的子任务「查资料」\]\n把结果写进 found\.txt。/);
  assert.equal(task?.details?.from, "dev");
  assert.equal(childEntries.some((entry) => entry.type === "message" && entry.message.role === "user"), false, "no user message");
  // The agent's conversation list doesn't show it.
  const list = await ask<{ sessions: { id: string }[] }>({ type: "list_sessions", agentId: "dev" });
  assert.equal(list.sessions.length, 1);
  // Its own conversation can't be switched.
  await assert.rejects(registry.handle({ type: "new_session", agentId: "c-9-dev" }, client), /子会话/);
  await assert.rejects(ask({ type: "list_sessions", agentId: "c-9-dev" }), /子会话/);

  // Memory: the chat's summary has the sub-session's line; the sub-session has none of its own.
  const store = new MemoryStore();
  const memoryDir = path.join(agentDir(root, "dev"), "memory");
  const sessionId = parent.snapshot().sessionId!;
  let summary = store.summary(memoryDir, sessionId);
  for (let i = 0; i < 50 && !summary?.subSessions; i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    summary = store.summary(memoryDir, sessionId);
  }
  assert.deepEqual(summary?.subSessions, ["「查资料」（完成）：子任务完成：找到了"]);
  assert.ok(summary?.files.some((file) => file.endsWith("found.txt")), JSON.stringify(summary?.files));
  assert.equal(fs.readdirSync(path.join(memoryDir, "sessions")).length, 1);

  // Closing the tab: the sub-session is gone, its conversation stays.
  await ask({ type: "close_tab", instanceId: "c-9-dev" });
  assert.equal(internals(registry).bridges.has("c-9-dev"), false);
  assert.equal(fs.readdirSync(childDir).filter((name) => name.endsWith(".jsonl")).length, 1);
  assert.equal(fs.existsSync(path.join(agentDir(root, "dev"), "tabs", "9")), false);
  // Sub-sessions aren't recorded in tabs.json.
  assert.equal(fs.existsSync(path.join(agentDir(root, "dev"), "tabs.json")), false);
});
