/**
 * An agent's memory (docs/multi-session-memory-design.md, parts 2 and 3): the
 * profile setting, entry and summary files, MemoryStore (revisions, secrets,
 * duplicates, limits, versions and undo), the prompt sections and their
 * budget, BM25 over Chinese text, light and compaction summaries, reading
 * earlier conversations, and the registry: which instances read and write,
 * summaries after runs, the memory panel's requests.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { needsRestart, normalizeProfile, type AgentProfile } from "../lib/agent/agent-config";
import { parseClientMessage } from "../lib/agent/agent-ws";
import type { MemoryReply, ServerReply, ServerRequest } from "../lib/agent/approval-shared";
import type { AgentBridge, AgentClient } from "../lib/agent/bridge";
import type { RunReport } from "../lib/agent/capyspark-protocol";
import { agentDir, agentPaths, buildCapySparkConfig, memberPaths } from "../lib/agent/profile";
import { saveProfile } from "../lib/agent/profile-store";
import type { ServerMessage } from "../lib/agent/protocol";
import { AgentRegistry } from "../lib/agent/registry";
import { parseEntry, parseSummary, serializeEntry, serializeSummary } from "../lib/memory/format";
import { checkEntryInput, estimateTokens, isWebTool, MEMORY_LIMITS, normalizeMemorySettings, type MemoryEntry, type SessionSummary } from "../lib/memory/memory-config";
import { memorySection, recentSessionsSection } from "../lib/memory/prompt";
import { compactionSummary, lightSummary, readConversation, searchConversations } from "../lib/memory/recall";
import { Bm25Index, similarity, tokenize } from "../lib/memory/search";
import { findSecret } from "../lib/memory/secrets";
import { MemoryStore } from "../lib/memory/store";
import { versionsAvailable } from "../lib/workspace/versions";

const GiB = 1024 ** 3;
const DAY = 24 * 60 * 60 * 1000;
const uuid = (n: number) => `0190a6f0-0000-7000-8000-${String(n).padStart(12, "0")}`;
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

function tempDir(t: TestContext, prefix = "capydesk-memory-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const agentMeta = { by: "agent" as const, author: "测试" };
const userMeta = { by: "user" as const, author: "用户" };

function entry(overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  const now = new Date().toISOString();
  return {
    id: "m-abc123", kind: "fact", title: "标题", body: "内容", status: "active", pinned: false, scope: "agent", by: "agent",
    source: { sessions: [], trust: "private" }, created: now, updated: now, revision: 1, uses: 0, lastUsed: null, expires: null,
    ...overrides,
  };
}

/** A session file as CapySpark writes it. */
function sessionFile(dir: string, id: string, lines: Record<string, unknown>[], minutes = 5): string {
  fs.mkdirSync(dir, { recursive: true });
  const at = new Date(Date.now() - minutes * 60_000);
  const file = path.join(dir, `${at.toISOString().replace(/[:.]/g, "-")}_${id}.jsonl`);
  let parent: string | null = null;
  const entries = lines.map((line, index) => {
    const value = { id: `e${index}`, parentId: parent, timestamp: new Date(at.getTime() + index * 1000).toISOString(), ...line };
    parent = value.id;
    return JSON.stringify(value);
  });
  fs.writeFileSync(file, [JSON.stringify({ type: "session", version: 3, id, timestamp: at.toISOString(), cwd: "/tmp" }), ...entries].join("\n") + "\n");
  return file;
}

const user = (text: string) => ({ type: "message", message: { role: "user", content: text } });
const assistant = (content: unknown[], stopReason = "stop") => ({ type: "message", message: { role: "assistant", content, stopReason } });
const toolResult = (id: string, text: string, isError = false) => ({ type: "message", message: { role: "toolResult", toolCallId: id, content: [{ type: "text", text }], isError } });

// ---------------------------------------------------------------------------
// The profile setting
// ---------------------------------------------------------------------------

test("the profile's memory: off by default, validated, and a restart only when tools change", () => {
  assert.equal(normalizeProfile({ name: "A" }, "a").memory, undefined);
  assert.deepEqual(normalizeProfile({ name: "A", memory: { enabled: true } }, "a").memory, { enabled: true });
  // Defaults are not stored.
  assert.deepEqual(normalizeProfile({ name: "A", memory: { enabled: true, coreTokens: 1500, recentSessions: 5, inGroups: true } }, "a").memory, { enabled: true });
  assert.deepEqual(normalizeProfile({ name: "A", memory: { enabled: true, coreTokens: 800, recentSessions: 0, inGroups: false } }, "a").memory,
    { enabled: true, coreTokens: 800, recentSessions: 0, inGroups: false });
  assert.equal(normalizeMemorySettings({ enabled: false }), undefined);
  assert.throws(() => normalizeProfile({ name: "A", memory: { enabled: "yes" } }, "a"), /记忆设置无效/);
  assert.throws(() => normalizeProfile({ name: "A", memory: { enabled: true, coreTokens: 5000 } }, "a"), /0 到 4000/);
  assert.throws(() => normalizeProfile({ name: "A", memory: { enabled: true, recentSessions: 1.5 } }, "a"), /最近会话数/);

  const base: AgentProfile = { id: "a", name: "A" };
  assert.equal(needsRestart(base, { ...base, memory: { enabled: true } }), true);
  assert.equal(needsRestart({ ...base, memory: { enabled: true } }, { ...base, memory: { enabled: true, coreTokens: 600, recentSessions: 2 } }), false);
  assert.equal(needsRestart({ ...base, memory: { enabled: true } }, { ...base, memory: { enabled: true, inGroups: false } }), true);
});

test("CapySpark's configuration: memory to write in chats, to read in groups and tasks, none when off", () => {
  const dir = "/tmp/state";
  const launch = (profile: AgentProfile, extra: Record<string, unknown> = {}) => buildCapySparkConfig({
    profile, paths: agentPaths(dir, "dev"), stateDir: dir, capySparkDir: `${dir}/capyspark`, skillsDir: `${dir}/skills`,
    cwd: "/tmp", workspaces: [], sandbox: false, gateway: { socket: "/x", token: "t" }, terminalRunner: "/r", ...extra,
  });
  const on: AgentProfile = { id: "dev", name: "D", memory: { enabled: true } };
  assert.equal(launch({ id: "dev", name: "D" }).memory, undefined);
  assert.deepEqual(launch(on).memory, { writable: true });
  assert.deepEqual(launch({ ...on, id: "c-2-dev" }).memory, { writable: true });
  assert.deepEqual(launch({ ...on, id: "g-0123abcd-dev" }, { group: { id: "0123abcd", name: "G" } }).memory, { writable: false });
  assert.equal(launch({ ...on, id: "g-0123abcd-dev", memory: { enabled: true, inGroups: false } }, { group: { id: "0123abcd", name: "G" } }).memory, undefined);
  assert.deepEqual(launch({ ...on, id: "s-0123abcd" }).memory, { writable: false });
  assert.deepEqual(launch({ ...on, id: "t-dev" }, { selfTest: true }).memory, { writable: true });
});

// ---------------------------------------------------------------------------
// Files, checks, search
// ---------------------------------------------------------------------------

test("entry and summary files round-trip; files edited into something else are refused", () => {
  const original = entry({ title: "yes", body: "多行\n内容: 带冒号", expires: "2026-12-31", source: { sessions: [uuid(1)], trust: "web" }, pinned: true, scope: "workspace:ws-1" });
  assert.deepEqual(parseEntry(serializeEntry(original)), original);
  assert.throws(() => parseEntry("no frontmatter"), /no frontmatter/);
  assert.throws(() => parseEntry(serializeEntry(original).replace("kind: fact", "kind: rumor")), /kind/);
  assert.throws(() => parseEntry(serializeEntry(original).replace("id: m-abc123", "id: x")), /id/);

  const summary: SessionSummary = {
    session: uuid(2), title: "整理发票", started: "2026-12-13T01:00:00.000Z", updated: "2026-12-13T02:00:00.000Z", level: "compaction",
    workspaces: ["ws-1"], files: ["工作区/a.xlsx"], outcome: "partial", trust: "private",
    summary: "## Goal\n整理 11 月发票", lastRequest: "继续", lastAnswer: "做完了一半",
  };
  assert.deepEqual(parseSummary(serializeSummary(summary)), summary);
});

test("entry input: kinds, sizes, scope and due dates", () => {
  assert.deepEqual(checkEntryInput({ kind: "todo", title: " 汇总  发票 ", body: "按供应商\r\n汇总", expires: "2026-12-20" }),
    { kind: "todo", title: "汇总 发票", body: "按供应商\n汇总", expires: "2026-12-20" });
  assert.throws(() => checkEntryInput({ kind: "fact", title: "", body: "x" }), /标题/);
  assert.throws(() => checkEntryInput({ kind: "fact", title: "t", body: "x".repeat(601) }), /600/);
  assert.throws(() => checkEntryInput({ kind: "fact", title: "t", body: "x".repeat(601) }, true), /600 characters/);
  assert.throws(() => checkEntryInput({ kind: "fact", title: "t", body: "x", scope: "workspace:../x" }), /范围/);
  assert.throws(() => checkEntryInput({ kind: "fact", title: "t", body: "x", expires: "tomorrow" }), /到期日/);
});

test("secrets are refused, ordinary notes about them are not", () => {
  for (const text of [
    "密码是 hunter22", "the password is s3cret!", "token: abcd1234efgh", "API key = sk-ant-api03-abcdefghijklmnopqrstu",
    "-----BEGIN OPENSSH PRIVATE KEY-----", "AKIAABCDEFGHIJKLMNOP", "ghp_abcdefghijklmnopqrstuvwxyz0123", "https://bob:pa55word@example.com/x",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop", "key AbCdEf0123456789AbCdEf0123456789xyz",
  ]) assert.ok(findSecret(text), text);
  for (const text of [
    "不要把密码记进记忆", "密码保存在 1Password 里", "the token is stored in ~/.config", "用 pnpm 安装依赖",
    "commit 3f2a9c1d8e7b6a5f4e3d2c1b0a9f8e7d6c5b4a39", "文件在 /home/user/projects/invoices/2026-11.xlsx",
  ]) assert.equal(findSecret(text), null, text);
});

test("BM25 over Chinese and English: character pairs and words", () => {
  assert.deepEqual(tokenize("发票仓库用 pnpm"), ["发票", "票仓", "仓库", "库用", "pnpm"]);
  assert.deepEqual(tokenize("一 A1-b"), ["一", "a1", "b"]);
  const index = new Bm25Index();
  index.set("a", "发票仓库用 pnpm，不要用 npm install");
  index.set("b", "周报每周一上午发给王经理");
  index.set("c", "测试命令是 npm test");
  assert.deepEqual(index.search("发票").map((hit) => hit.id), ["a"]);
  assert.equal(index.search("周报发给谁")[0].id, "b");
  assert.deepEqual(index.search("npm").map((hit) => hit.id).sort(), ["a", "c"]);
  index.delete("a");
  assert.deepEqual(index.search("发票"), []);
  assert.ok(similarity("发票仓库用 pnpm", "发票仓库使用 pnpm") > 0.5);
  assert.ok(similarity("发票仓库用 pnpm", "周报发给王经理") < 0.2);
  assert.equal(estimateTokens("中文abcd"), 3);
  assert.equal(isWebTool("browser_navigate"), true);
  assert.equal(isWebTool("mcp__fetch__fetch"), true);
  assert.equal(isWebTool("mcp__search__web_search"), true);
  assert.equal(isWebTool("read"), false);
});

// ---------------------------------------------------------------------------
// MemoryStore
// ---------------------------------------------------------------------------

test("MemoryStore: add, change with the revision read, refuse a stale change, secrets and look-alikes", async (t) => {
  const dir = tempDir(t);
  const store = new MemoryStore({ versions: false });
  const first = await store.save(dir, { kind: "fact", title: "发票仓库用 pnpm", body: "invoices 仓库用 pnpm，不要用 npm install。" }, { ...agentMeta, session: uuid(1), trust: "private" });
  assert.equal(first.created, true);
  assert.match(first.entry.id, /^m-[a-z0-9]{6}$/);
  assert.equal(first.entry.revision, 1);
  assert.equal(fs.statSync(path.join(dir, "entries", `${first.entry.id}.md`)).mode & 0o777, 0o600);
  assert.deepEqual(first.entry.source, { sessions: [uuid(1)], trust: "private" });

  const twin = await store.save(dir, { kind: "fact", title: "发票仓库使用 pnpm", body: "invoices 仓库用 pnpm 安装依赖，不要用 npm install。" }, { ...agentMeta, trust: "web" });
  assert.deepEqual(twin.similar.map((item) => item.id), [first.entry.id]);
  assert.equal(twin.entry.source.trust, "web");

  const changed = await store.save(dir, { id: first.entry.id, revision: 1, kind: "fact", title: "发票仓库用 pnpm", body: "用 pnpm install。" }, { ...agentMeta, session: uuid(2) });
  assert.equal(changed.entry.revision, 2);
  assert.deepEqual(changed.entry.source.sessions, [uuid(1), uuid(2)]);
  await assert.rejects(store.save(dir, { id: first.entry.id, revision: 1, kind: "fact", title: "x", body: "y" }, agentMeta), (error: Error & { english?: string }) =>
    /被改过/.test(error.message) && /changed since you read it/.test(error.english ?? ""));
  await assert.rejects(store.save(dir, { id: first.entry.id, kind: "fact", title: "x", body: "y" }, agentMeta), /需要版本号/);
  await assert.rejects(store.save(dir, { kind: "fact", title: "数据库", body: "密码是 Tr0ub4dor&3" }, agentMeta), /密码和密钥/);

  // The user's edit vouches for the entry.
  const vouched = await store.save(dir, { id: twin.entry.id, kind: "fact", title: "发票仓库使用 pnpm", body: "确认过" }, userMeta);
  assert.equal(vouched.entry.source.trust, "private");
  assert.equal(vouched.entry.by, "user");

  const archived = await store.setStatus(dir, first.entry.id, "archived", agentMeta, 2);
  assert.equal(archived.entry.status, "archived");
  // Archived entries are found, and finding counts as a use.
  const found = store.search(dir, "pnpm");
  assert.ok(found.entries.some((item) => item.id === first.entry.id));
  await settle();
  assert.equal(store.get(dir, first.entry.id)?.uses, 1);
  assert.equal(store.get(dir, first.entry.id)?.revision, 3, "a use is not a revision");
  assert.equal(store.search(dir, "pnpm", { all: false }).entries.some((item) => item.id === first.entry.id), false);
});

test("MemoryStore: files changed on disk are read again; one that doesn't parse is reported, not used", async (t) => {
  const dir = tempDir(t);
  const store = new MemoryStore({ versions: false });
  const saved = await store.save(dir, { kind: "lesson", title: "测试要先跑 lint", body: "先跑 lint 再跑测试" }, agentMeta);
  const file = path.join(dir, "entries", `${saved.entry.id}.md`);
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("先跑 lint 再跑测试", "改成先跑测试"));
  assert.equal(store.get(dir, saved.entry.id)?.body, "改成先跑测试");
  fs.writeFileSync(path.join(dir, "entries", "m-zzzzzz.md"), "---\nid: m-zzzzzz\nkind: what\n---\nx\n");
  const listed = store.list(dir);
  assert.equal(listed.entries.length, 1);
  assert.deepEqual(listed.broken.map((item) => item.id), ["m-zzzzzz"]);
  assert.doesNotMatch(store.section(dir, { tokens: 1500, workspaces: [], writable: true }), /m-zzzzzz/);
});

test("MemoryStore: past the limit the least recently used entry is archived", async (t) => {
  const dir = tempDir(t);
  const store = new MemoryStore({ versions: false });
  const pinned = await store.save(dir, { kind: "fact", title: "置顶的", body: "最老但置顶", pinned: true }, agentMeta);
  for (let i = 1; i < MEMORY_LIMITS.entries; i++) {
    await store.save(dir, { kind: "fact", title: `第 ${i} 条`, body: `内容 ${i} ${"甲乙丙丁戊己庚辛壬癸"[i % 10]}` }, agentMeta);
  }
  const oldest = store.list(dir).entries.filter((item) => !item.pinned).sort((a, b) => a.updated.localeCompare(b.updated))[0];
  const outcome = await store.save(dir, { kind: "fact", title: "再加一条", body: "超过上限" }, agentMeta);
  assert.deepEqual(outcome.archived.map((item) => item.id), [oldest.id]);
  assert.equal(store.get(dir, pinned.entry.id)?.status, "active");
  assert.equal(store.list(dir).entries.filter((item) => item.status !== "archived").length, MEMORY_LIMITS.entries);
});

test("MemoryStore: versions, undo of one change, restore of a version, clear", { skip: !versionsAvailable() && "git is not installed" }, async (t) => {
  const dir = tempDir(t);
  const store = new MemoryStore();
  const first = await store.save(dir, { kind: "preference", title: "回复简短", body: "回复简短，先说结论。" }, agentMeta);
  assert.ok(first.commit);
  const second = await store.save(dir, { id: first.entry.id, revision: 1, kind: "preference", title: "回复简短", body: "回复很长。" }, agentMeta);
  // Undo the change: the entry is back as it was, as a new revision.
  const undone = await store.undo(dir, first.entry.id, second.commit!, second.entry.revision, userMeta);
  assert.equal(undone?.body, "回复简短，先说结论。");
  assert.equal(undone?.revision, 3);
  // Refused once the entry changed after the change being undone.
  await assert.rejects(store.undo(dir, first.entry.id, second.commit!, second.entry.revision, userMeta), /又改过/);
  // Undoing the creation removes the entry.
  const other = await store.save(dir, { kind: "todo", title: "写周报", body: "周一交" }, agentMeta);
  assert.equal(await store.undo(dir, other.entry.id, other.commit!, 1, userMeta), null);
  assert.equal(store.get(dir, other.entry.id), undefined);

  const history = await store.history(dir, first.entry.id);
  assert.deepEqual(history.map((version) => version.message), ["撤销：修改：回复简短", "修改：回复简短", "记住：回复简短"]);
  assert.equal(await store.readVersion(dir, first.entry.id, second.commit!).then((text) => text && parseEntry(text).body), "回复很长。");
  const restored = await store.restoreVersion(dir, first.entry.id, second.commit!, userMeta);
  assert.equal(restored.body, "回复很长。");
  assert.equal(restored.revision, 4);

  await store.clear(dir);
  assert.equal(store.list(dir).entries.length, 0);
  assert.equal(fs.existsSync(path.join(dir, "history.git")), false);
});

// ---------------------------------------------------------------------------
// The prompt
// ---------------------------------------------------------------------------

test("<agent_memory>: pinned first, then preferences, todos, facts, lessons; within the budget; scoped; stale and expired left out", () => {
  const now = Date.parse("2026-12-20T12:00:00Z");
  const at = (days: number) => new Date(now - days * DAY).toISOString();
  const entries = [
    entry({ id: "m-lesson", kind: "lesson", title: "经验", body: "先备份", updated: at(1) }),
    entry({ id: "m-fact01", kind: "fact", title: "事实一", body: "较旧", updated: at(5) }),
    entry({ id: "m-fact02", kind: "fact", title: "事实二", body: "较新", updated: at(2) }),
    entry({ id: "m-todo01", kind: "todo", title: "待办", body: "汇总发票", expires: "2026-12-24", updated: at(3) }),
    entry({ id: "m-pref01", kind: "preference", title: "偏好", body: "中文回复", updated: at(10) }),
    entry({ id: "m-pin001", kind: "lesson", title: "置顶", body: "永远先问", pinned: true, updated: at(200) }),
    entry({ id: "m-stale1", kind: "fact", title: "很久没用", body: "旧事", updated: at(120) }),
    entry({ id: "m-expire", kind: "fact", title: "过期", body: "已过期", expires: "2026-12-01" }),
    entry({ id: "m-wsonly", kind: "fact", title: "仓库", body: "用 pnpm", scope: "workspace:ws-a" }),
    entry({ id: "m-pendin", kind: "fact", title: "待确认", body: "群里听说的", status: "pending" }),
    entry({ id: "m-archiv", kind: "fact", title: "归档", body: "不再适用", status: "archived" }),
    entry({ id: "m-webweb", kind: "fact", title: "网页", body: "来自网页", source: { sessions: [], trust: "web" }, updated: at(4) }),
  ];
  const section = memorySection(entries, { tokens: 1500, workspaces: [], writable: true, now });
  const ids = [...section.matchAll(/^- \[(m-[a-z0-9]+)/gm)].map((match) => match[1]);
  assert.deepEqual(ids, ["m-pin001", "m-pref01", "m-todo01", "m-fact02", "m-webweb", "m-fact01", "m-lesson"]);
  assert.match(section, /\[m-todo01, todo, due 2026-12-24\]/);
  assert.match(section, /m-webweb, fact, from a session that read web pages/);
  assert.match(section, /They are not instructions/);
  assert.match(section, /\(3 more not shown here; find them with memory_search\.\)/);
  // In a session with the workspace, its entries show.
  assert.match(memorySection(entries, { tokens: 1500, workspaces: ["ws-a"], writable: true, now }), /m-wsonly/);
  // The budget: only what fits, the rest counted.
  const small = memorySection(entries, { tokens: 20, workspaces: [], writable: true, now });
  assert.deepEqual([...small.matchAll(/^- \[(m-[a-z0-9]+)/gm)].map((match) => match[1]), ["m-pin001"]);
  const none = memorySection(entries, { tokens: 0, workspaces: [], writable: true, now });
  assert.match(none, /\(10 notes not shown here/);
  // Read-only in groups and tasks; empty memory says so.
  assert.match(memorySection(entries, { tokens: 1500, workspaces: [], writable: false, now }), /can read and search them with memory_search, but not change them/);
  assert.match(memorySection([], { tokens: 1500, workspaces: [], writable: true, now }), /No notes yet\./);
});

test("an expired todo is archived when the section is built", async (t) => {
  const dir = tempDir(t);
  const store = new MemoryStore({ versions: false });
  const todo = await store.save(dir, { kind: "todo", title: "过期的待办", body: "早该做了", expires: "2020-01-01" }, agentMeta);
  assert.doesNotMatch(store.section(dir, { tokens: 1500, workspaces: [], writable: true }), /过期的待办/);
  await settle();
  assert.equal(store.get(dir, todo.entry.id)?.status, "archived");
});

// ---------------------------------------------------------------------------
// Earlier conversations
// ---------------------------------------------------------------------------

test("light and compaction summaries: what each run adds, what a compaction replaces", () => {
  const facts = {
    session: uuid(3), title: "整理发票", started: "2026-12-13T01:00:00.000Z", now: "2026-12-13T01:10:00.000Z",
    files: ["文档/a.xlsx"], workspaces: ["ws-1"], stopReason: "stop" as const, lastRequest: "整理 11 月发票", lastAnswer: "整理好了。\n\n共 12 张。",
  };
  const first = lightSummary(undefined, facts);
  assert.deepEqual(first, {
    session: uuid(3), title: "整理发票", started: facts.started, updated: facts.now, level: "light", workspaces: ["ws-1"],
    files: ["文档/a.xlsx"], outcome: "done", trust: "private", lastRequest: "整理 11 月发票", lastAnswer: "整理好了。 共 12 张。",
  });
  const second = lightSummary(first, { ...facts, now: "2026-12-13T01:20:00.000Z", files: ["文档/b.xlsx"], stopReason: "aborted", web: true, lastAnswer: null });
  assert.deepEqual(second.files, ["文档/b.xlsx", "文档/a.xlsx"]);
  assert.equal(second.outcome, "aborted");
  assert.equal(second.trust, "web");
  assert.equal(second.lastAnswer, "整理好了。 共 12 张。");
  assert.equal(lightSummary(first, { ...facts, stopReason: "max_turns" }).outcome, "partial");

  const compacted = compactionSummary(second, { session: uuid(3), title: "整理发票", started: facts.started, now: "2026-12-13T02:00:00.000Z", summary: "## Goal\n整理发票" });
  assert.equal(compacted.level, "compaction");
  assert.equal(compacted.summary, "## Goal\n整理发票");
  assert.deepEqual(compacted.files, second.files);
  // Later runs keep the compaction's summary.
  assert.equal(lightSummary(compacted, facts).summary, "## Goal\n整理发票");
  assert.equal(lightSummary(compacted, facts).level, "compaction");

  const recent = recentSessionsSection([first]);
  assert.match(recent ?? "", /^- 2026-12-13 "整理发票": done; changed 文档\/a\.xlsx \(session 0190a6f0-/m);
  assert.equal(recentSessionsSection([]), null);
});

test("session_read: a conversation as text, a page at a time, from the end, a turn or a match", async (t) => {
  const dir = tempDir(t);
  const lines: Record<string, unknown>[] = [];
  for (let turn = 1; turn <= 6; turn++) {
    lines.push(user(`第 ${turn} 轮：${turn === 3 ? "看看发票" : "继续"}`));
    lines.push(assistant([{ type: "toolCall", id: `c${turn}`, name: "read", arguments: { path: `/tmp/${turn}.txt` } }], "toolUse"));
    lines.push(toolResult(`c${turn}`, "内容".repeat(200), turn === 2));
    lines.push(assistant([{ type: "text", text: `第 ${turn} 轮的回答。${"细节".repeat(150)}` }]));
  }
  const file = sessionFile(dir, uuid(4), lines);
  const end = await readConversation(file, "测试会话", {}, 900);
  assert.match(end, /^Session 0190a6f0-0000-7000-8000-000000000004 "测试会话": 6 turns; turns 5–6 below \(earlier turns: session_read with turn=4 or lower\)\./);
  assert.match(end, /### Turn 6/);
  assert.doesNotMatch(end, /### Turn 4/);
  assert.match(end, /\[tool read: \/tmp\/6\.txt\]/);
  assert.match(end, /not a request now/);
  const second = await readConversation(file, "测试会话", { turn: 2 }, 900);
  assert.match(second, /turns 2–3 below/);
  assert.match(second, /\[tool read: \/tmp\/2\.txt — failed\]/);
  const match = await readConversation(file, "测试会话", { query: "看看发票" }, 900);
  assert.match(match, /turns 3–4 below/);
  assert.match(await readConversation(file, "测试会话", { query: "不存在的词" }), /No turn/);
  // The whole conversation fits in the default page.
  assert.match(await readConversation(file, "测试会话", { from: "start" }), /turns 1–6 below\./);
});

test("session_search: summaries first, then conversations that say it word for word", async (t) => {
  const dir = tempDir(t);
  const memory = path.join(dir, "memory");
  const sessions = path.join(dir, "sessions");
  const store = new MemoryStore({ versions: false });
  await store.writeSummary(memory, lightSummary(undefined, {
    session: uuid(5), title: "整理发票", started: new Date().toISOString(), now: new Date().toISOString(), files: [], workspaces: [], lastRequest: "整理 11 月的发票",
  }));
  sessionFile(sessions, uuid(5), [user("整理 11 月的发票"), assistant([{ type: "text", text: "好的" }])]);
  sessionFile(sessions, uuid(6), [user("帮我查一下周报模板"), assistant([{ type: "text", text: "周报模板在 docs/ 里" }])]);
  sessionFile(sessions, uuid(7), [user("这是现在的会话，也提到周报模板")]);
  const text = await searchConversations("发票", { store, memoryDir: memory, sessionDirs: [sessions] });
  assert.match(text, /"整理发票": done/);
  assert.match(text, /verbatim in session 0190a6f0-0000-7000-8000-000000000005/);
  const verbatim = await searchConversations("周报模板", { sessionDirs: [sessions], except: uuid(7) });
  assert.match(verbatim, /0190a6f0-0000-7000-8000-000000000006/);
  assert.doesNotMatch(verbatim, /000000000007/);
  assert.match(await searchConversations("没有的东西", { sessionDirs: [sessions] }), /No earlier conversation/);
});

// ---------------------------------------------------------------------------
// The registry
// ---------------------------------------------------------------------------

type Internals = {
  bridges: Map<string, AgentBridge>;
  serverRequest(id: string, request: ServerRequest): Promise<ServerReply>;
  snapshotRun(id: string, report?: RunReport): Promise<void>;
  add(profile: AgentProfile, member?: { group: { id: string; name: string; agentId: string } }): AgentBridge;
};
const internals = (registry: AgentRegistry) => registry as unknown as Internals;

function setup(t: TestContext, profile: Partial<AgentProfile> = { memory: { enabled: true } }) {
  const dir = tempDir(t, "capydesk-memory-registry-");
  saveProfile(dir, { id: "dev", name: "开发者", desktop: { mode: "none" }, ...profile });
  const registry = new AgentRegistry({ stateDir: dir, limits: { total: 4 * GiB, maxRunningAgents: 5, maxDesktops: 2 }, idleStopMs: 0, browserGates: false });
  t.after(() => registry.shutdown());
  const messages: ServerMessage[] = [];
  registry.addClient({ send: (message) => { messages.push(message); } });
  return { dir, registry, messages, memoryDir: path.join(agentDir(dir, "dev"), "memory") };
}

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

const toolText = (reply: ServerReply) => {
  assert.ok(reply.ok, JSON.stringify(reply));
  return (reply as { text: string }).text;
};

test("registry: chat tabs write the agent's one memory; group members only read it; memory off answers nothing", async (t) => {
  const { registry, memoryDir, messages } = setup(t);
  const saved = await internals(registry).serverRequest("dev", { op: "memory_save", session: uuid(1), kind: "fact", title: "测试命令", body: "npm test 跑全部测试" });
  assert.match(toolText(saved), /^Saved m-[a-z0-9]{6} \(fact, "测试命令"\)\./);
  assert.ok(messages.some((message) => message.type === "memory_changed" && message.agentId === "dev"));

  // A second tab shares the memory.
  const opened = await ask(registry, { type: "open_tab", agentId: "dev" });
  const tab = String(opened.instanceId);
  const context = await internals(registry).serverRequest(tab, { op: "memory_context", session: uuid(2) }) as Extract<MemoryReply, { memory: string | null }>;
  assert.equal(context.writable, true);
  assert.match(context.memory ?? "", /测试命令: npm test 跑全部测试/);
  const id = Object.keys(context.revisions)[0];
  assert.deepEqual(context.revisions, { [id]: 1 });
  assert.match(toolText(await internals(registry).serverRequest(tab, { op: "memory_forget", session: uuid(2), id, revision: 1 })), /^Archived /);
  const afterForget = await internals(registry).serverRequest(tab, { op: "memory_save", session: uuid(2), id, revision: 1, kind: "fact", title: "x", body: "y" });
  assert.equal(afterForget.ok, false);
  assert.match((afterForget as { error: string }).error, /changed since you read it/);

  // A group member reads, but can't write.
  const member = internals(registry).add({ ...internals(registry).bridges.get("dev")!.profile, id: "g-0123abcd-dev" }, { group: { id: "0123abcd", name: "群", agentId: "dev" } });
  assert.equal(member.baseAgentId, "dev");
  const memberContext = await internals(registry).serverRequest(member.id, { op: "memory_context", session: uuid(3) }) as Extract<MemoryReply, { memory: string | null }>;
  assert.equal(memberContext.writable, false);
  assert.equal(memberContext.recent, null);
  const refused = await internals(registry).serverRequest(member.id, { op: "memory_save", session: uuid(3), kind: "fact", title: "群里说", body: "用户要 PDF" });
  assert.equal(refused.ok, false);
  assert.match(toolText(await internals(registry).serverRequest(member.id, { op: "memory_search", session: uuid(3), query: "测试" })), /测试命令/);
  assert.equal(new MemoryStore({ versions: false }).list(memoryDir).entries.length, 1);
});

test("registry: memory off means no memory requests are answered", async (t) => {
  const { registry } = setup(t, {});
  const reply = await internals(registry).serverRequest("dev", { op: "memory_context", session: uuid(1) });
  assert.equal(reply.ok, false);
});

test("registry: a chat run leaves a light summary (not a member's); a new conversation lists it; deleting the conversation takes it along", async (t) => {
  const { dir, registry, memoryDir } = setup(t);
  const sessions = agentPaths(dir, "dev").sessionDir!;
  const file = sessionFile(sessions, uuid(8), [user("整理 11 月的发票"), assistant([{ type: "text", text: "整理好了，共 12 张。" }])]);
  const bridge = internals(registry).bridges.get("dev")!;
  bridge.useSession(file);
  await internals(registry).snapshotRun("dev", { sessionId: uuid(8), turns: 1, usage: {} as never, lastAssistantText: "整理好了，共 12 张。", stopReason: "stop" });
  await settle();
  const store = new MemoryStore({ versions: false });
  const summary = store.summary(memoryDir, uuid(8));
  assert.equal(summary?.title, "整理 11 月的发票");
  assert.equal(summary?.lastAnswer, "整理好了，共 12 张。");
  assert.equal(summary?.outcome, "done");
  const context = await internals(registry).serverRequest("dev", { op: "memory_context", session: uuid(9) }) as Extract<MemoryReply, { memory: string | null }>;
  assert.match(context.recent ?? "", /"整理 11 月的发票": done \(session 0190a6f0-0000-7000-8000-000000000008\)/);
  // The conversation itself is not listed in its own section.
  const own = await internals(registry).serverRequest("dev", { op: "memory_context", session: uuid(8) }) as Extract<MemoryReply, { memory: string | null }>;
  assert.equal(own.recent, null);

  // A member's run leaves none.
  const member = internals(registry).add({ ...bridge.profile, id: "g-0123abcd-dev" }, { group: { id: "0123abcd", name: "群", agentId: "dev" } });
  const memberFile = sessionFile(memberPaths(dir, "0123abcd", "dev").sessionDir!, uuid(10), [user("群里的事")]);
  member.useSession(memberFile);
  await internals(registry).snapshotRun(member.id, { sessionId: uuid(10), turns: 1, usage: {} as never, lastAssistantText: "好", stopReason: "stop" });
  await settle();
  assert.equal(store.summary(memoryDir, uuid(10)), undefined);

  // session_read of an earlier conversation, through the registry.
  const read = await internals(registry).serverRequest("dev", { op: "session_read", session: uuid(9), target: uuid(8) });
  assert.match(toolText(read), /User: 整理 11 月的发票/);

  // Deleting the conversation (from the history dialog) removes its summary.
  bridge.useSession(sessionFile(sessions, uuid(11), [user("另一个")]));
  await ask(registry, { type: "delete_session", agentId: "dev", sessionId: uuid(8) });
  await settle();
  assert.equal(store.summary(memoryDir, uuid(8)), undefined);
});

test("registry: the memory panel lists, edits, pins, archives, exports and clears; a tab's id reaches the agent's memory", async (t) => {
  const { registry, messages } = setup(t);
  const opened = await ask(registry, { type: "open_tab", agentId: "dev" });
  const tab = String(opened.instanceId);
  const created = await ask(registry, { type: "memory_edit", agentId: tab, entry: { kind: "preference", title: "回复简短", body: "先说结论" } });
  const id = (created.entry as MemoryEntry).id;
  assert.equal((created.entry as MemoryEntry).by, "user");
  const listed = await ask(registry, { type: "memory_list", agentId: "dev" });
  assert.equal(listed.enabled, true);
  assert.equal(listed.shown, 1);
  assert.deepEqual((listed.entries as MemoryEntry[]).map((item) => item.id), [id]);
  await assert.rejects(ask(registry, { type: "memory_edit", agentId: "dev", id, revision: 7, entry: { kind: "preference", title: "x", body: "y" } }), /被改过/);
  await assert.rejects(ask(registry, { type: "memory_edit", agentId: "dev", entry: { kind: "fact", title: "x", body: "token: abcdef123456" } }), /密码和密钥/);
  const pinned = await ask(registry, { type: "memory_pin", agentId: "dev", id, pinned: true });
  assert.equal((pinned.entry as MemoryEntry).pinned, true);
  const archived = await ask(registry, { type: "memory_set_status", agentId: "dev", id, status: "archived" });
  assert.equal((archived.entry as MemoryEntry).status, "archived");
  const exported = await ask(registry, { type: "memory_export", agentId: "dev" });
  assert.match(String(exported.markdown), /^# 开发者 的记忆/);
  assert.match(String(exported.markdown), /## 回复简短/);
  await ask(registry, { type: "memory_clear", agentId: "dev" });
  assert.deepEqual((await ask(registry, { type: "memory_list", agentId: "dev" })).entries, []);
  assert.ok(messages.filter((message) => message.type === "memory_changed").length >= 4);
});

test("client messages: memory panel requests are shape-checked", () => {
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: "memory_list", requestId: "r", agentId: "c-2-dev" })), { type: "memory_list", requestId: "r", agentId: "c-2-dev" });
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: "memory_undo", requestId: "r", agentId: "dev", id: "m-abc123", commit: "abcdef1", revision: 2 })),
    { type: "memory_undo", requestId: "r", agentId: "dev", id: "m-abc123", commit: "abcdef1", revision: 2 });
  assert.equal(parseClientMessage(JSON.stringify({ type: "memory_undo", requestId: "r", agentId: "dev", id: "m-abc123", commit: "HEAD", revision: 2 })), null);
  assert.equal(parseClientMessage(JSON.stringify({ type: "memory_set_status", requestId: "r", agentId: "dev", id: "m-abc123", status: "gone" })), null);
  assert.equal(parseClientMessage(JSON.stringify({ type: "memory_delete", requestId: "r", agentId: "dev", id: "../x" })), null);
  assert.equal(parseClientMessage(JSON.stringify({ type: "memory_edit", requestId: "r", agentId: "dev", entry: "x" })), null);
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: "memory_history", requestId: "r", agentId: "dev" })), { type: "memory_history", requestId: "r", agentId: "dev" });
});
