/**
 * Dreams (docs/multi-session-memory-design.md, part 5): the settings, the
 * schedule (cron, idle, retry, skip, giving way), the review (incremental,
 * resumed after a stop, web conversations), the dream's write rules (trust,
 * `apply`, entries the user wrote), the wake report with its undo, the
 * budget, and the registry: the dream instance's tools and a whole dream
 * through the model gateway against scripts/mock-llm.mjs.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { DREAM_RUN_TOOLS, dreamInstanceId, normalizeProfile, type AgentProfile } from "../lib/agent/agent-config";
import { parseClientMessage } from "../lib/agent/agent-ws";
import type { MemoryRequest } from "../lib/agent/approval-shared";
import type { AgentClient } from "../lib/agent/bridge";
import type { CompletedMessage } from "../lib/agent/model-gateway";
import { agentDir, buildCapySparkConfig, dreamPaths } from "../lib/agent/profile";
import { saveProfile } from "../lib/agent/profile-store";
import { writeAgentSettings } from "../lib/agent/settings";
import type { DreamOverview, ServerMessage } from "../lib/agent/protocol";
import { AgentRegistry } from "../lib/agent/registry";
import { DreamManager, type DreamHost, type TidyResult } from "../lib/memory/dream";
import { dreamFirstMessage, dreamSummaryPrompt } from "../lib/memory/dream-prompt";
import { parseDreamReport, serializeDreamReport } from "../lib/memory/format";
import { defaultDreamSchedule, dreamCounts, dreamingEnabled, normalizeMemorySettings, type DreamingSettings, type DreamReport } from "../lib/memory/memory-config";
import { MemoryStore } from "../lib/memory/store";
import { answerMemoryTool, type MemoryToolContext } from "../lib/memory/tools";
import { isValidCron } from "../lib/tasks/cron";
import { localDay } from "../lib/usage/usage-config";
import { versionsAvailable } from "../lib/workspace/versions";

const GiB = 1024 ** 3;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const uuid = (n: number) => `0190a6f0-0000-7000-8000-${String(n).padStart(12, "0")}`;

function tempDir(t: TestContext, prefix = "capydesk-dream-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const user = (text: string) => ({ type: "message", message: { role: "user", content: text } });
const assistant = (text: string) => ({ type: "message", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } });
const toolCall = (name: string, args: Record<string, unknown>) =>
  ({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: `c-${name}`, name, arguments: args }], stopReason: "toolUse" } });

/** A session file as CapySpark writes it; `append` adds entries to an existing one. */
function sessionFile(dir: string, id: string, lines: Record<string, unknown>[]): string {
  fs.mkdirSync(dir, { recursive: true });
  const at = new Date(Date.now() - 5 * MINUTE);
  const file = path.join(dir, `${at.toISOString().replace(/[:.]/g, "-")}_${id}.jsonl`);
  fs.writeFileSync(file, JSON.stringify({ type: "session", version: 3, id, timestamp: at.toISOString(), cwd: "/tmp" }) + "\n");
  append(file, lines);
  return file;
}

function append(file: string, lines: Record<string, unknown>[]) {
  const existing = fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { id?: string; type: string });
  let parent = existing.filter((entry) => entry.type !== "session").at(-1)?.id ?? null;
  let n = existing.length;
  const out = lines.map((line) => {
    const value = { id: `e${n++}`, parentId: parent, timestamp: new Date().toISOString(), ...line };
    parent = value.id;
    return JSON.stringify(value) + "\n";
  });
  fs.appendFileSync(file, out.join(""));
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

test("settings: dreaming needs memory; schedule, idle time, apply, model, budget and sources are checked", () => {
  assert.deepEqual(normalizeMemorySettings({ enabled: true, dreaming: { enabled: true } }), { enabled: true, dreaming: { enabled: true } });
  assert.throws(() => normalizeMemorySettings({ enabled: false, dreaming: { enabled: true } }), /梦境需要先打开记忆/);
  // Off without memory is kept (the settings remember the choices).
  assert.equal(normalizeMemorySettings({ enabled: false, dreaming: { enabled: false, schedule: "0 4 * * *" } })?.dreaming?.schedule, "0 4 * * *");
  const full = normalizeMemorySettings({
    enabled: true,
    dreaming: {
      enabled: true, schedule: "30 2 * * 1-5", idleMinutes: 0, apply: "review", model: { provider: "mock", id: "m" },
      budget: { tokens: 200_000, cost: 0.5 }, sources: { groups: false, tasks: true },
    },
  });
  assert.deepEqual(full?.dreaming, {
    enabled: true, schedule: "30 2 * * 1-5", idleMinutes: 0, apply: "review", model: { provider: "mock", id: "m" },
    budget: { tokens: 200_000, cost: 0.5 }, sources: { groups: false },
  });
  for (const [dreaming, message] of [
    [{ enabled: true, schedule: "every night" }, /cron/],
    [{ enabled: true, idleMinutes: 2000 }, /空闲时间/],
    [{ enabled: true, idleMinutes: 1.5 }, /空闲时间/],
    [{ enabled: true, apply: "always" }, /梦境设置无效/],
    [{ enabled: true, model: { provider: "mock" } }, /模型/],
    [{ enabled: true, budget: { tokens: 10 } }, /token 上限/],
    [{ enabled: true, budget: { cost: -1 } }, /费用上限/],
    [{ enabled: true, sources: { groups: "yes" } }, /梦境设置无效/],
    [{ enabled: "yes" }, /梦境设置无效/],
  ] as const) {
    assert.throws(() => normalizeMemorySettings({ enabled: true, dreaming }), message, JSON.stringify(dreaming));
  }
  // Through a whole profile, and the default schedule: around 3:00, its own minute per agent, the same every time.
  const profile = normalizeProfile({ name: "开发者", memory: { enabled: true, dreaming: { enabled: true } } }, "dev");
  assert.equal(dreamingEnabled(profile), true);
  assert.equal(dreamingEnabled({ memory: { enabled: true } }), false);
  assert.match(defaultDreamSchedule("dev"), /^\d{1,2} 3 \* \* \*$/);
  assert.equal(defaultDreamSchedule("dev"), defaultDreamSchedule("dev"));
  assert.ok(isValidCron(defaultDreamSchedule("agent-0123abcd")));
  assert.notEqual(defaultDreamSchedule("agent-0123abcd"), defaultDreamSchedule("agent-0123abce"));
  // The dream instance's id can't be an agent's.
  assert.equal(dreamInstanceId("dev"), "d-dev");
});

test("the panel's requests are shape-checked", () => {
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: "dream_list", requestId: "r", agentId: "dev" })), { type: "dream_list", requestId: "r", agentId: "dev" });
  assert.ok(parseClientMessage(JSON.stringify({ type: "dream_undo", requestId: "r", agentId: "dev", reportId: "2026-12-21-1", ids: ["m-abc123"] })));
  assert.ok(parseClientMessage(JSON.stringify({ type: "dream_seen", requestId: "r", agentId: "dev", reportId: "2026-12-21-2" })));
  for (const bad of [
    { type: "dream_undo", requestId: "r", agentId: "dev", reportId: "../x" },
    { type: "dream_undo", requestId: "r", agentId: "dev", reportId: "2026-12-21-1", ids: ["../../x"] },
    { type: "dream_now", requestId: "r" },
  ]) {
    assert.equal(parseClientMessage(JSON.stringify(bad)), null, JSON.stringify(bad));
  }
});

// ---------------------------------------------------------------------------
// DreamManager with a scripted host
// ---------------------------------------------------------------------------

interface Harness {
  dir: string;
  sessions: string;
  groupSessions: string;
  store: MemoryStore;
  manager: DreamManager;
  clock: { now: number };
  /** The review calls' user messages. */
  reviews: string[];
  /** The tidying runs' first messages. */
  tidies: string[];
  usage: { agent: string; tokens: number }[];
  host: {
    idle: number | null;
    room: boolean;
    budget: string | null;
    settings: DreamingSettings;
    /** Tokens each review call uses. */
    tokens: number;
    /** A review call's answer, or a throw. */
    summary: (prompt: string) => string;
    tidy: (input: { prompt: string; signal: AbortSignal }) => Promise<TidyResult>;
  };
}

function harness(t: TestContext, settings: DreamingSettings = { enabled: true, idleMinutes: 0 }): Harness {
  const root = tempDir(t);
  const dir = path.join(root, "memory");
  const sessions = path.join(root, "sessions");
  const groupSessions = path.join(root, "group-sessions");
  fs.mkdirSync(sessions, { recursive: true });
  const store = new MemoryStore();
  const h = {
    dir, sessions, groupSessions, store, clock: { now: Date.now() }, reviews: [] as string[], tidies: [] as string[], usage: [] as { agent: string; tokens: number }[],
    host: {
      idle: 0 as number | null, room: true, budget: null as string | null, settings, tokens: 100,
      summary: (prompt: string) => `## Goal\n- ${/User: (.*)/.exec(prompt)?.[1] ?? "?"}\n\n## Outcome\n- done`,
      tidy: async () => ({ text: "整理好了。", aborted: false }) as TidyResult,
    },
  } as unknown as Harness;
  const host: DreamHost = {
    store,
    log: () => {},
    memoryDir: () => dir,
    agents: () => (h.host.settings.enabled ? [{ id: "dev", name: "开发者", settings: h.host.settings }] : []),
    idleSince: () => h.host.idle,
    sources: (_agent, settings) => [
      { dir: sessions, trust: "private" },
      ...(settings.sources?.groups !== false ? [{ dir: groupSessions, trust: "group" as const, origin: "group:0123abcd", label: "设计组" }] : []),
    ],
    model: () => ({ provider: "mock", id: "m" }),
    complete: async (request) => {
      const prompt = String((request.context.messages[0].content as { text: string }[])[0].text);
      h.reviews.push(prompt);
      const text = h.host.summary(prompt);
      const message: CompletedMessage = {
        role: "assistant", content: [{ type: "text", text }], stopReason: "stop",
        usage: { input: h.host.tokens - 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: h.host.tokens, cost: { total: 0.001 } },
      };
      return { message, provider: "mock", model: "m" };
    },
    recordUsage: (agent, usage) => h.usage.push({ agent, tokens: usage.amount.tokens }),
    budgetExceeded: () => h.host.budget,
    hasRoom: () => h.host.room,
    tidy: async (_agent, input) => {
      h.tidies.push(input.prompt);
      return h.host.tidy(input);
    },
    memoryChanged: () => {},
    stateChanged: () => {},
    now: () => h.clock.now,
  };
  h.manager = new DreamManager(host, { tickMs: 0 });
  t.after(() => h.manager.dispose());
  return h;
}

/** The tidying run's tools, as the registry answers the dream instance. */
function dreamTools(h: Harness, extra: Partial<MemoryToolContext> = {}) {
  const run = h.manager.active("dev");
  assert.ok(run, "a dream is in progress");
  const ctx: MemoryToolContext = {
    store: h.store, dir: h.dir, writable: true, settings: { enabled: true }, workspaces: [], sessionDir: h.sessions, sessionDirs: [h.groupSessions],
    summaries: true, author: "梦境",
    dream: { apply: run.apply, trustOf: (session) => run.trustOf(session), record: (change) => run.record(change) },
    ...extra,
  };
  return (request: Record<string, unknown>) => answerMemoryTool(ctx, { session: uuid(99), ...request } as MemoryRequest);
}

async function dream(h: Harness): Promise<DreamReport> {
  const { done } = await h.manager.dreamNow("dev");
  const report = await done;
  assert.ok(report, "the dream wrote a report");
  return report;
}

test("schedule: the next slot from now, never made up; waits while the agent works, retries, skips the night after four hours", async (t) => {
  const h = harness(t, { enabled: true, schedule: "0 3 * * *", idleMinutes: 30 });
  sessionFile(h.sessions, uuid(1), [user("整理一下发票"), assistant("好的")]);
  const first = Date.parse(h.manager.state("dev")!.next!);
  assert.equal(new Date(first).getHours(), 3);
  assert.ok(first > h.clock.now && first - h.clock.now <= 24 * HOUR);

  await h.manager.tick();
  assert.equal(h.reviews.length, 0, "not before the time");

  // Due, but the agent works: look again in 30 minutes, and say why.
  h.clock.now = first;
  h.host.idle = null;
  await h.manager.tick();
  assert.equal(h.reviews.length, 0);
  assert.equal(Date.parse(h.manager.state("dev")!.next!), first + 30 * MINUTE);
  assert.match(h.manager.state("dev")!.waiting!, /忙/);
  h.clock.now = first + 10 * MINUTE;
  h.host.idle = first - HOUR;
  await h.manager.tick();
  assert.equal(h.reviews.length, 0, "not before the retry");

  // Idle long enough but just used: still waits.
  h.clock.now = first + 30 * MINUTE;
  h.host.idle = first + 20 * MINUTE;
  await h.manager.tick();
  assert.equal(h.reviews.length, 0);
  // No room on the machine: waits too.
  h.clock.now = first + 60 * MINUTE;
  h.host.room = false;
  await h.manager.tick();
  assert.equal(h.reviews.length, 0);
  assert.match(h.manager.state("dev")!.waiting!, /运行名额/);

  // Idle for 30 minutes and room: it runs, and the next is tomorrow.
  h.clock.now = first + 90 * MINUTE;
  h.host.room = true;
  await h.manager.tick();
  assert.equal(h.reviews.length, 1);
  assert.equal(h.tidies.length, 1);
  const second = Date.parse(h.manager.state("dev")!.next!);
  assert.ok(second > first + 20 * HOUR && second <= first + 25 * HOUR, new Date(second).toString());
  assert.equal(h.manager.state("dev")!.last?.status, "done");

  // Busy the whole night: after four hours the night is skipped, nothing is made up.
  append(fs.readdirSync(h.sessions).map((name) => path.join(h.sessions, name))[0], [user("再看一下"), assistant("好")]);
  h.clock.now = second;
  h.host.idle = null;
  await h.manager.tick();
  h.clock.now = second + 5 * HOUR;
  h.host.idle = 0;
  await h.manager.tick();
  assert.equal(h.reviews.length, 1, "the night was skipped");
  const third = Date.parse(h.manager.state("dev")!.next!);
  assert.ok(third > second + 20 * HOUR, new Date(third).toString());

  // A budget used up waits like a busy agent.
  h.clock.now = third;
  h.host.budget = "这个 agent 今天的费用上限已用完";
  await h.manager.tick();
  assert.equal(h.reviews.length, 1);
  assert.match(h.manager.state("dev")!.waiting!, /费用上限/);
});

test("review: each conversation once; what is new is summarized onto the earlier summary; a web conversation is marked", async (t) => {
  const h = harness(t);
  const chat = sessionFile(h.sessions, uuid(1), [user("记住：报告一律用 Word 交"), assistant("好的，记下了。")]);
  sessionFile(h.sessions, uuid(2), [user("查一下天气"), toolCall("browser_navigate", { url: "https://example.com" }), assistant("晴天")]);
  sessionFile(h.groupSessions, uuid(3), [{ type: "custom_message", customType: "capydesk-group", content: "@开发者 改一下首页", display: true }, assistant("改好了")]);
  // An empty session (no conversation yet) is left out.
  fs.writeFileSync(path.join(h.sessions, `2026-12-01T00-00-00-000Z_${uuid(4)}.jsonl`), "");

  const report = await dream(h);
  assert.equal(report.status, "done");
  assert.deepEqual(report.sessions.map((item) => [item.session, item.trust]).sort(), [[uuid(1), "private"], [uuid(2), "web"], [uuid(3), "group"]]);
  assert.equal(report.sessions.find((item) => item.session === uuid(3))?.label, "设计组");
  assert.equal(h.reviews.length, 3);
  const first = h.reviews.find((prompt) => prompt.includes("报告一律用 Word"))!;
  assert.match(first, /a private chat with the user/);
  assert.match(first, /Summarize the conversation below/);
  assert.match(h.reviews.find((prompt) => prompt.includes("天气"))!, /read web pages/);
  assert.match(h.reviews.find((prompt) => prompt.includes("首页"))!, /in the group "设计组"/);
  const summary = h.store.summary(h.dir, uuid(1))!;
  assert.equal(summary.level, "dream");
  assert.equal(summary.trust, "private");
  assert.ok(summary.dreamedThrough);
  assert.match(summary.summary!, /报告一律用 Word/);
  assert.equal(h.store.summary(h.dir, uuid(3))!.origin, "group:0123abcd");
  // The tidying run got all three, with their sources, and the memory.
  assert.match(h.tidies[0], /^Dream of \d{4}-\d{2}-\d{2}\. Review these conversations/);
  assert.match(h.tidies[0], new RegExp(`session ${uuid(3)}, in the group "设计组"`));
  assert.match(h.tidies[0], /## The memory now/);
  // Usage is counted as the agent's.
  assert.equal(report.usage.tokens, 300);
  assert.deepEqual(h.usage.map((item) => item.agent), ["dev", "dev", "dev"]);

  // Nothing new: a manual dream says so; a scheduled one writes no report.
  await assert.rejects(h.manager.dreamNow("dev"), /没有新的会话/);

  // The conversation went on: only the new part is read, onto the earlier summary.
  append(chat, [user("以后周报发到群里"), assistant("好")]);
  await dream(h);
  const again = h.reviews.at(-1)!;
  assert.match(again, /<previous-summary>/);
  assert.match(again, /以后周报发到群里/);
  assert.doesNotMatch(again.slice(again.indexOf("<conversation>")), /报告一律用 Word/);
  assert.equal(h.reviews.length, 4);
  // A web conversation stays web.
  assert.equal(h.store.summary(h.dir, uuid(2))!.trust, "web");

  // Groups left out of the settings: not reviewed.
  h.host.settings = { enabled: true, idleMinutes: 0, sources: { groups: false } };
  sessionFile(h.groupSessions, uuid(5), [{ type: "custom_message", customType: "capydesk-group", content: "新的群消息", display: true }]);
  await assert.rejects(h.manager.dreamNow("dev"), /没有新的会话/);
});

test("stopped or giving way: progress is kept per conversation and the next dream goes on", async (t) => {
  const h = harness(t);
  for (let n = 1; n <= 3; n++) sessionFile(h.sessions, uuid(n), [user(`第 ${n} 个任务`), assistant("好")]);
  // Stopped during the second review.
  h.host.summary = (prompt) => {
    if (prompt.includes("第 2 个")) h.manager.yieldAll();
    return "## Goal\n- x";
  };
  const report = await dream(h);
  assert.equal(report.status, "partial");
  assert.match(report.reason!, /让路/);
  assert.equal(report.sessions.length, 1, "only the first was finished");
  assert.equal(report.remaining, 2);
  assert.equal(h.tidies.length, 0, "no tidying after giving way");

  // The next dream reviews the other two and tidies all three (the first was left untidied).
  h.host.summary = () => "## Goal\n- y";
  const next = await dream(h);
  assert.equal(next.status, "done");
  assert.deepEqual(next.sessions.map((item) => item.session).sort(), [uuid(2), uuid(3)]);
  assert.equal(h.tidies.length, 1);
  for (let n = 1; n <= 3; n++) assert.ok(h.tidies[0].includes(`session ${uuid(n)}`), `tidies ${n}`);

  // Stopped while tidying: aborted, and what was reviewed stays to be tidied.
  sessionFile(h.sessions, uuid(6), [user("第 6 个任务")]);
  h.host.tidy = async ({ signal }) => {
    h.manager.stop("dev");
    assert.ok(signal.aborted);
    return { text: null, aborted: true };
  };
  const stopped = await dream(h);
  assert.equal(stopped.status, "aborted");
  assert.match(stopped.reason!, /中止/);
  h.host.tidy = async () => ({ text: "好了", aborted: false });
  // Nothing new, but something untidied: it still dreams.
  const resumed = await dream(h);
  assert.equal(resumed.sessions.length, 0);
  assert.ok(h.tidies.at(-1)!.includes(`session ${uuid(6)}`));
  await assert.rejects(h.manager.dreamNow("dev"), /没有新的会话/);

  // A review failure: the rest wait, what was reviewed is tidied.
  sessionFile(h.sessions, uuid(7), [user("第 7 个任务")]);
  sessionFile(h.sessions, uuid(8), [user("第 8 个任务")]);
  h.host.summary = (prompt) => {
    if (prompt.includes("第 8 个")) throw new Error("model down");
    return "## Goal\n- z";
  };
  const failed = await dream(h);
  assert.equal(failed.status, "partial");
  assert.match(failed.reason!, /model down/);
  assert.equal(failed.remaining, 1);
  assert.ok(h.tidies.at(-1)!.includes(`session ${uuid(7)}`));
});

test("write rules: cite reviewed conversations; group, web and review mode wait; the user's entries are left alone", async (t) => {
  const h = harness(t);
  sessionFile(h.sessions, uuid(1), [user("记住：报告用 Word")]);
  sessionFile(h.sessions, uuid(2), [user("看看这个网页"), toolCall("browser_navigate", { url: "https://example.com" })]);
  sessionFile(h.groupSessions, uuid(3), [{ type: "custom_message", customType: "capydesk-group", content: "群里说的", display: true }]);
  const mine = (await h.store.save(h.dir, { kind: "preference", title: "称呼", body: "叫我小孔" }, { by: "user", author: "用户" })).entry;
  const old = (await h.store.save(h.dir, { kind: "fact", title: "测试命令", body: "npm test" }, { by: "agent", author: "开发者" })).entry;
  const replies: Record<string, { ok: boolean; text?: string; error?: string }> = {};
  h.host.tidy = async () => {
    const call = dreamTools(h);
    replies.uncited = await call({ op: "memory_save", kind: "preference", title: "报告格式", body: "Word", revision: undefined });
    replies.unknown = await call({ op: "memory_save", kind: "preference", title: "报告格式", body: "Word", sessions: [uuid(42)] });
    replies.private = await call({ op: "memory_save", kind: "preference", title: "报告格式", body: "报告一律用 Word", pinned: true, sessions: [uuid(1)] });
    replies.web = await call({ op: "memory_save", kind: "fact", title: "网页上说的", body: "某个事实", sessions: [uuid(1), uuid(2)] });
    replies.group = await call({ op: "memory_save", kind: "fact", title: "群里的约定", body: "周五发版", sessions: [uuid(3)] });
    replies.user = await call({ op: "memory_save", id: mine.id, revision: mine.revision, kind: "preference", title: "称呼", body: "叫我老孔", sessions: [uuid(1)] });
    replies.forgetUser = await call({ op: "memory_forget", id: mine.id, revision: mine.revision, reason: "重复" });
    replies.change = await call({ op: "memory_save", id: old.id, revision: old.revision, kind: "fact", title: "测试命令", body: "npm run test", sessions: [uuid(1)] });
    replies.forget = await call({ op: "memory_forget", id: old.id, revision: old.revision + 1, reason: "过时" });
    return { text: "整理了几条。", aborted: false };
  };
  const report = await dream(h);
  assert.equal(replies.uncited.ok, false);
  assert.match(replies.uncited.error!, /Cite the conversations/);
  assert.match(replies.unknown.error!, /not one you reviewed/);
  assert.equal(replies.private.ok, true, JSON.stringify(replies.private));
  assert.doesNotMatch(replies.private.text!, /Why/);
  assert.match(replies.web.text!, /Why: it comes from a conversation that read web pages/);
  assert.match(replies.group.text!, /Why: it comes from a group/);
  assert.equal(replies.user.ok, false);
  assert.match(replies.user.error!, /by the user: it is not yours/);
  assert.equal(replies.forgetUser.ok, false);
  assert.equal(replies.change.ok, true, JSON.stringify(replies.change));
  assert.equal(replies.forget.ok, true, JSON.stringify(replies.forget));

  const byTitle = Object.fromEntries(h.store.list(h.dir).entries.map((entry) => [entry.title, entry]));
  assert.equal(byTitle["报告格式"].status, "active");
  assert.equal(byTitle["报告格式"].pinned, false, "a dream doesn't pin");
  assert.equal(byTitle["报告格式"].by, "dream");
  assert.deepEqual(byTitle["报告格式"].source.sessions, [uuid(1)]);
  assert.equal(byTitle["网页上说的"].status, "pending");
  assert.equal(byTitle["网页上说的"].source.trust, "web");
  assert.equal(byTitle["群里的约定"].status, "pending");
  assert.equal(byTitle["群里的约定"].source.trust, "group");
  assert.equal(byTitle["称呼"].body, "叫我小孔");
  assert.equal(byTitle["测试命令"].status, "archived");

  // The report: one change per entry (changed then archived reads as archived, from how it was before).
  assert.equal(report.notes, "整理了几条。");
  assert.deepEqual(dreamCounts(report), { added: 3, changed: 0, archived: 1, pending: 2 });
  const archived = report.changes.find((change) => change.id === old.id)!;
  assert.equal(archived.action, "archived");
  assert.equal(archived.before?.body, "npm test");
  assert.equal(archived.after.status, "archived");
  if (versionsAvailable()) {
    // All of it is one version, by 梦境.
    assert.ok(report.commit);
    const history = await h.store.history(h.dir);
    assert.equal(history.filter((version) => version.author === "梦境").length, 1);
    assert.match(history[0].message, /梦境/);
  }

  // apply: review — even a private chat's note waits.
  h.host.settings = { ...h.host.settings, apply: "review" };
  sessionFile(h.sessions, uuid(9), [user("记住：用 pnpm")]);
  h.host.tidy = async () => {
    const reply = await dreamTools(h)({ op: "memory_save", kind: "preference", title: "包管理器", body: "用 pnpm", sessions: [uuid(9)] });
    assert.match(JSON.stringify(reply), /Why: the user confirms what dreams change/);
    return { text: null, aborted: false };
  };
  await dream(h);
  assert.equal(h.store.list(h.dir).entries.find((entry) => entry.title === "包管理器")?.status, "pending");
  // The first message says so.
  assert.match(h.tidies.at(-1)!, /The user confirms every change/);
});

test("the wake report: kept as a file; undo it whole or one change; a change made since is a conflict", async (t) => {
  const h = harness(t);
  sessionFile(h.sessions, uuid(1), [user("记住：报告用 Word")]);
  const old = (await h.store.save(h.dir, { kind: "fact", title: "测试命令", body: "npm test" }, { by: "agent", author: "开发者" })).entry;
  h.host.tidy = async () => {
    const call = dreamTools(h);
    await call({ op: "memory_save", kind: "preference", title: "报告格式", body: "Word", sessions: [uuid(1)] });
    await call({ op: "memory_save", kind: "lesson", title: "发版前跑测试", body: "先跑 npm test", sessions: [uuid(1)] });
    await call({ op: "memory_save", id: old.id, revision: old.revision, kind: "fact", title: "测试命令", body: "npm run test", sessions: [uuid(1)] });
    return { text: "加了两条，改了一条。", aborted: false };
  };
  const report = await dream(h);
  assert.deepEqual(dreamCounts(report), { added: 2, changed: 1, archived: 0, pending: 0 });

  // Read back from its file, and round-trips.
  const stored = h.store.dreamReport(h.dir, report.id)!;
  assert.deepEqual(stored, report);
  assert.deepEqual(parseDreamReport(serializeDreamReport(report)), report);
  assert.match(serializeDreamReport(report), /新增 偏好「报告格式」/);
  assert.equal(h.store.dreamReports(h.dir)[0].id, report.id);
  const state = h.manager.state("dev")!;
  assert.equal(state.last?.id, report.id);
  assert.equal(state.last?.seen, false);
  assert.equal(state.last?.added, 2);
  await h.store.markDreamSeen(h.dir, report.id);
  h.manager.refresh("dev");
  assert.equal(h.manager.state("dev")!.last?.seen, true);

  // One change undone.
  const lesson = report.changes.find((change) => change.after.title === "发版前跑测试")!;
  const one = await h.store.undoDream(h.dir, report.id, [lesson.id], { by: "user", author: "用户" });
  assert.equal(one.undone, 1);
  assert.equal(h.store.get(h.dir, lesson.id), undefined);
  // The user edits another since: undoing the rest skips it.
  const word = h.store.list(h.dir).entries.find((entry) => entry.title === "报告格式")!;
  await h.store.save(h.dir, { kind: "preference", title: "报告格式", body: "Word，A4", id: word.id, revision: word.revision }, { by: "user", author: "用户" });
  const rest = await h.store.undoDream(h.dir, report.id, null, { by: "user", author: "用户" });
  assert.equal(rest.undone, 1);
  assert.deepEqual(rest.conflicts, ["报告格式"]);
  assert.equal(h.store.get(h.dir, old.id)?.body, "npm test", "the changed entry is as before");
  assert.ok(h.store.get(h.dir, old.id)!.revision > old.revision, "an undo is a new revision");
  assert.equal(h.store.get(h.dir, word.id)?.body, "Word，A4");
  const after = h.store.dreamReport(h.dir, report.id)!;
  assert.deepEqual(after.changes.filter((change) => change.undone).map((change) => change.id).sort(), [lesson.id, old.id].sort());

  // The next dream is told what the user undid.
  sessionFile(h.sessions, uuid(2), [user("另一件事")]);
  h.host.tidy = async () => ({ text: null, aborted: false });
  await dream(h);
  assert.match(h.tidies.at(-1)!, /The user undid these of its changes/);
  assert.match(h.tidies.at(-1)!, /发版前跑测试/);
});

test("budget: the dream's own limit ends the review; the rest wait for the next dream", async (t) => {
  const h = harness(t, { enabled: true, idleMinutes: 0, budget: { tokens: 1000 } });
  for (let n = 1; n <= 4; n++) sessionFile(h.sessions, uuid(n), [user(`任务 ${n}`)]);
  h.host.tokens = 600;
  let budget: unknown;
  h.host.tidy = async () => {
    budget = h.manager.active("dev")!.remainder();
    return { text: null, aborted: false };
  };
  const report = await dream(h);
  assert.equal(report.status, "partial");
  assert.match(report.reason!, /用量上限/);
  assert.equal(report.sessions.length, 2);
  assert.equal(report.remaining, 2);
  assert.equal(report.usage.tokens, 1200);
  assert.equal(h.tidies.length, 0, "no tidying over the limit");
  assert.equal(budget, undefined);
  // The next dream goes on.
  h.host.tokens = 100;
  const next = await dream(h);
  assert.equal(next.status, "done");
  assert.equal(next.sessions.length, 2);
  assert.deepEqual(budget, { maxTokens: 800 });
  // The agent's own budget used up: no dream now.
  h.host.budget = "这个 agent 本月的 token 上限已用完";
  await assert.rejects(h.manager.dreamNow("dev"), /token 上限已用完/);
});

test("the first message lists the memory, what waits and the last dream; the summary prompt quotes the earlier summary", () => {
  const now = new Date().toISOString();
  const entry = (title: string, status: "active" | "pending", by: "user" | "agent" = "agent") => ({
    id: `m-${title.length.toString().padStart(6, "0")}`, kind: "preference" as const, title, body: "x", status, pinned: false, scope: "agent", by,
    source: { sessions: [], trust: "private" as const }, created: now, updated: now, revision: 1, uses: 0, lastUsed: null, expires: null,
  });
  const text = dreamFirstMessage({
    date: "2026-12-21",
    reviewed: [{ summary: { session: uuid(1), title: "发票", started: now, updated: now, workspaces: [], files: [], outcome: "done", level: "dream", trust: "private", summary: "## Goal\n- 发票" }, source: "a private chat with the user" }],
    entries: [entry("用户写的", "active", "user"), entry("等确认", "pending")],
    apply: "auto",
  });
  assert.match(text, /### "发票": session .*, a private chat with the user/);
  assert.match(text, /用户写的.*\(written by the user\)/);
  assert.match(text, /### Waiting for the user\n.*等确认/);
  assert.match(text, /takes effect at once/);
  const prompt = dreamSummaryPrompt({ title: "发票", source: "a private chat with the user", previous: "## Goal\n- 旧", text: "User: 新", part: { index: 2, total: 3 } });
  assert.match(prompt, /part 2 of 3/);
  assert.match(prompt, /<previous-summary>\n## Goal\n- 旧\n<\/previous-summary>/);
  assert.match(prompt, /<conversation>\nUser: 新\n<\/conversation>/);
});

test("the dream instance's runs are pruned to the latest", (t) => {
  const dir = tempDir(t);
  for (let n = 0; n < 35; n++) {
    const file = path.join(dir, `${n}_${uuid(n)}.jsonl`);
    fs.writeFileSync(file, "{}\n");
    fs.utimesSync(file, new Date(Date.now() - (35 - n) * MINUTE), new Date(Date.now() - (35 - n) * MINUTE));
  }
  DreamManager.pruneRuns(dir);
  const left = fs.readdirSync(dir);
  assert.equal(left.length, 30);
  assert.ok(!left.some((name) => name.startsWith("0_") || name.startsWith("4_")));
  assert.ok(left.includes(`34_${uuid(34)}.jsonl`));
});

// ---------------------------------------------------------------------------
// The registry
// ---------------------------------------------------------------------------

type Internals = { dreamProfile(agent: AgentProfile, work: string): AgentProfile };

test("registry: the dream instance has only the memory tools, no desktop, files, skills or MCP", (t) => {
  const dir = tempDir(t);
  saveProfile(dir, { id: "dev", name: "开发者", desktop: { mode: "shared" }, skills: ["x"], memory: { enabled: true, dreaming: { enabled: true } } });
  const registry = new AgentRegistry({ stateDir: dir, limits: { total: 4 * GiB, maxRunningAgents: 5, maxDesktops: 2 }, idleStopMs: 0, browserGates: false, dreamTickMs: 0 });
  t.after(() => registry.shutdown());
  const paths = dreamPaths(dir, "dev");
  assert.equal(paths.root, path.join(agentDir(dir, "dev"), "dream"));
  const profile = (registry as unknown as Internals).dreamProfile(normalizeProfile({ name: "开发者", desktop: { mode: "shared" }, memory: { enabled: true, dreaming: { enabled: true } } }, "dev"), paths.work);
  assert.equal(profile.id, "d-dev");
  assert.deepEqual(profile.tools, { custom: [...DREAM_RUN_TOOLS] });
  assert.equal(profile.desktop?.mode, "none");
  assert.equal(profile.boundary, "strict");
  assert.equal(profile.instructions?.mode, "replace");
  assert.match(profile.instructions!.text, /You are the memory of "开发者"/);
  const config = buildCapySparkConfig({
    profile, paths, stateDir: dir, capySparkDir: path.join(dir, "capyspark"), skillsDir: path.join(dir, "skills"), cwd: paths.work,
    workspaces: [], sandbox: false, gateway: { socket: "/x", token: "t" }, terminalRunner: "/x", dream: { changes: 40 },
  });
  assert.deepEqual(config.memory, { writable: true, dream: { changes: 40 } });
  assert.equal(config.desktop.mode, "none");
  assert.equal(config.instructions?.mode, "replace");
  assert.deepEqual(config.skills, { dirs: [], installed: false });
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

test("registry: a whole dream through the gateway and the dream instance, with the scripted model", { timeout: 120_000 }, async (t) => {
  const root = fs.realpathSync(tempDir(t, "capydesk-dream-registry-"));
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
  saveProfile(root, { id: "dev", name: "开发者", desktop: { mode: "none" }, memory: { enabled: true, dreaming: { enabled: true, idleMinutes: 0 } } });
  // The agent's chosen model, as the chat's model menu saves it.
  writeAgentSettings({ model: { provider: "mock", id: "mock-agent" } }, path.join(agentDir(root, "dev"), "agent.json"));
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

  // A real conversation with the agent: the user says what to remember.
  const sessions = (registry as unknown as { bridges: Map<string, { sessionDirectory(): string }> }).bridges.get("dev")!.sessionDirectory();
  sessionFile(sessions, uuid(1), [user("记住：报告一律用 Word 交"), assistant("好的。"), user("帮我看看 README"), assistant("看完了。")]);

  assert.equal((await ask<DreamOverview>({ type: "dream_list", agentId: "dev" })).enabled, true);
  await ask({ type: "dream_now", agentId: "dev" });
  let overview: DreamOverview;
  const deadline = Date.now() + 90_000;
  do {
    await new Promise((resolve) => setTimeout(resolve, 200));
    overview = await ask<DreamOverview>({ type: "dream_list", agentId: "dev" });
  } while (!overview.reports.length && Date.now() < deadline);
  const report = overview.reports[0];
  assert.ok(report, "a report");
  assert.equal(report.status, "done", JSON.stringify(report));
  assert.equal(report.model, "mock/mock-agent");
  assert.deepEqual(report.sessions.map((item) => item.session), [uuid(1)]);
  assert.match(report.notes ?? "", /mock 梦境/);
  const added = report.changes.find((change) => change.action === "added");
  assert.ok(added, JSON.stringify(report.changes));
  assert.equal(added.after.title, "报告一律用 Word 交");
  assert.equal(added.after.status, "active");
  assert.deepEqual(added.after.source.sessions, [uuid(1)]);
  assert.ok(report.usage.tokens > 0);
  // The instance's run is kept apart; nothing of it is left running.
  assert.equal(fs.readdirSync(dreamPaths(root, "dev").sessionDir!).filter((name) => name.endsWith(".jsonl")).length, 1);
  assert.equal(overview.state?.running, undefined);
  // The agent list has the latest dream for the chat's banner.
  await new Promise((resolve) => setTimeout(resolve, 200));
  const roster = messages.filter((m): m is Extract<ServerMessage, { type: "agents" }> => m.type === "agents").at(-1)!;
  assert.equal(roster.agents.find((agent) => agent.id === "dev")?.dream?.last?.added, 1);
  // Usage is the agent's, as dream.
  registry.usage.flush?.();
  const usage = await ask<Record<string, unknown>>({ type: "usage_report", from: localDay(Date.now() - 86_400_000), to: localDay(Date.now() + 86_400_000) });
  assert.match(JSON.stringify(usage), /"dream"/);

  // Undo the whole dream from the panel.
  const undone = await ask<{ undone: number; conflicts: string[] }>({ type: "dream_undo", agentId: "dev", reportId: report.id });
  assert.equal(undone.undone, 1);
  const memory = await ask<{ entries: { title: string }[] }>({ type: "memory_list", agentId: "dev" });
  assert.ok(!memory.entries.some((entry) => entry.title === "报告一律用 Word 交"));
  await ask({ type: "dream_seen", agentId: "dev", reportId: report.id });
  assert.equal((await ask<DreamOverview>({ type: "dream_list", agentId: "dev" })).reports[0].seen, true);
  // Nothing new since: the panel says so.
  await assert.rejects(ask({ type: "dream_now", agentId: "dev" }), /没有新的会话/);
});
