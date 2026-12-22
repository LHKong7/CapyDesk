/**
 * The user profile (docs/multi-session-memory-design.md, part 4): the agent
 * setting and CapySpark's configuration, the files, ProfileStore (basics,
 * entries, revisions, secrets, limits, versions), proposals (dedupe, merge,
 * declined ones suppressed, accept, merge into an entry, reject), the
 * `<user_profile>` section for each access, and the registry: what each
 * instance sees and proposes, the profile page's requests, moving a memory
 * entry, the memory tools' note about a profile entry.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { needsRestart, normalizeProfile, type AgentProfile } from "../lib/agent/agent-config";
import { parseClientMessage } from "../lib/agent/agent-ws";
import type { ProfileReply, ServerReply, ServerRequest } from "../lib/agent/approval-shared";
import type { AgentBridge, AgentClient } from "../lib/agent/bridge";
import { agentDir, agentPaths, buildCapySparkConfig } from "../lib/agent/profile";
import { saveProfile } from "../lib/agent/profile-store";
import type { ServerMessage } from "../lib/agent/protocol";
import { AgentRegistry } from "../lib/agent/registry";
import { MemoryStore } from "../lib/memory/store";
import { parseBasics, parseProfileEntry, parseProposal, serializeBasics, serializeProfileEntry, serializeProposal } from "../lib/profile/format";
import {
  checkBasics,
  checkProfileEntryInput,
  normalizeUserProfileAccess,
  type ProfileEntry,
  type ProfileProposal,
  type UserProfileOverview,
} from "../lib/profile/profile-config";
import { profileSection } from "../lib/profile/prompt";
import { ProfileError, ProfileStore } from "../lib/profile/store";
import { versionsAvailable } from "../lib/workspace/versions";

const GiB = 1024 ** 3;
const uuid = (n: number) => `0190a6f0-0000-7000-8000-${String(n).padStart(12, "0")}`;

function tempDir(t: TestContext, prefix = "capydesk-profile-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const evidence = (agentId = "dev", agentName = "开发者", session = uuid(1)) => ({
  agentId, agentName, session, quote: "以后报告都给我 Word 版", trust: "private" as const, at: new Date().toISOString(),
});

function entry(overrides: Partial<ProfileEntry> = {}): ProfileEntry {
  const now = new Date().toISOString();
  return { id: "p-abc123", kind: "preference", title: "报告格式", body: "报告默认交 Word（.docx）", visibility: "always", created: now, updated: now, revision: 1, ...overrides };
}

// ---------------------------------------------------------------------------
// The setting and the configuration
// ---------------------------------------------------------------------------

test("the agent's userProfile: full by default (not stored), validated, and a restart when the tools change", () => {
  assert.equal(normalizeProfile({ name: "A" }, "a").userProfile, undefined);
  assert.equal(normalizeProfile({ name: "A", userProfile: "full" }, "a").userProfile, undefined);
  assert.equal(normalizeProfile({ name: "A", userProfile: "basic" }, "a").userProfile, "basic");
  assert.equal(normalizeProfile({ name: "A", userProfile: "off" }, "a").userProfile, "off");
  assert.throws(() => normalizeProfile({ name: "A", userProfile: "all" as never }, "a"), /用户资料的权限无效/);
  assert.equal(normalizeUserProfileAccess(null), undefined);
  const base: AgentProfile = { id: "a", name: "A" };
  assert.equal(needsRestart(base, { ...base, userProfile: "full" }), false);
  assert.equal(needsRestart(base, { ...base, userProfile: "basic" }), true);
  assert.equal(needsRestart({ ...base, userProfile: "basic" }, { ...base, userProfile: "off" }), true);
});

test("CapySpark's configuration: the agent's access for it and its instances, basic for a test, nothing when off", () => {
  const dir = "/tmp/state";
  const launch = (profile: AgentProfile, extra: Record<string, unknown> = {}) => buildCapySparkConfig({
    profile, paths: agentPaths(dir, "dev"), stateDir: dir, capySparkDir: `${dir}/capyspark`, skillsDir: `${dir}/skills`,
    cwd: "/tmp", workspaces: [], sandbox: false, gateway: { socket: "/x", token: "t" }, terminalRunner: "/r", ...extra,
  });
  assert.equal(launch({ id: "dev", name: "D" }).userProfile, "full");
  assert.equal(launch({ id: "dev", name: "D", userProfile: "basic" }).userProfile, "basic");
  assert.equal(launch({ id: "dev", name: "D", userProfile: "off" }).userProfile, undefined);
  assert.equal(launch({ id: "c-2-dev", name: "D" }).userProfile, "full");
  assert.equal(launch({ id: "g-0123abcd-dev", name: "D", userProfile: "basic" }, { group: { id: "0123abcd", name: "G" } }).userProfile, "basic");
  assert.equal(launch({ id: "s-0123abcd", name: "D" }).userProfile, "full");
  assert.equal(launch({ id: "t-dev", name: "D" }, { selfTest: true }).userProfile, "basic");
  assert.equal(launch({ id: "t-dev", name: "D", userProfile: "off" }, { selfTest: true }).userProfile, undefined);
});

// ---------------------------------------------------------------------------
// Files and checks
// ---------------------------------------------------------------------------

test("files round-trip; an entry edited into something else is refused; a broken proposal line is skipped", () => {
  const item = entry({ source: { proposals: ["pp-abc123"], agents: ["开发者"] } });
  assert.deepEqual(parseProfileEntry(serializeProfileEntry(item)), item);
  assert.throws(() => parseProfileEntry(serializeProfileEntry(item).replace("visibility: always", "visibility: sometimes")), /visibility is unknown/);
  assert.throws(() => parseProfileEntry("no frontmatter"), /no frontmatter/);
  assert.deepEqual(parseBasics(serializeBasics({ name: "小孔", language: "中文" }, 3)), { basics: { name: "小孔", language: "中文" }, revision: 3 });
  const proposal: ProfileProposal = {
    id: "pp-abc123", kind: "preference", title: "报告格式", text: "报告默认交 Word", visibility: "always",
    evidence: [evidence()], status: "pending", created: new Date().toISOString(), updated: new Date().toISOString(),
  };
  assert.deepEqual(parseProposal(serializeProposal(proposal)), proposal);
  assert.equal(parseProposal("{not json"), null);
  assert.equal(parseProposal(JSON.stringify({ ...proposal, id: "x" })), null);
});

test("input checks: basics (200 characters, empty ones dropped) and entries (kinds, visibility, sizes)", () => {
  assert.deepEqual(checkBasics({ name: "  小孔 ", language: "", timezone: "Asia/Shanghai", extra: "x" }), { name: "小孔", timezone: "Asia/Shanghai" });
  assert.throws(() => checkBasics({ about: "长".repeat(201) }), /最多 200 个字/);
  assert.throws(() => checkBasics({ name: 3 }), /称呼/);
  assert.deepEqual(checkProfileEntryInput({ kind: "fact", title: " 手机号 ", body: "138 0000 0000", visibility: "on_request" }),
    { kind: "fact", title: "手机号", body: "138 0000 0000", visibility: "on_request" });
  assert.equal(checkProfileEntryInput({ kind: "fact", title: "t", body: "b" }).visibility, "always");
  assert.throws(() => checkProfileEntryInput({ kind: "lesson", title: "t", body: "b" }), /请选择类型/);
  assert.throws(() => checkProfileEntryInput({ kind: "fact", title: "t", body: "长".repeat(601) }), /最多 600 个字/);
  assert.throws(() => checkProfileEntryInput({ kind: "fact", title: "t", body: "b", visibility: "x" }, true), /always or on_request/);
});

// ---------------------------------------------------------------------------
// The section
// ---------------------------------------------------------------------------

test("<user_profile>: basics and always-entries for full, only four basics for basic, on-request entries by title, the budget", () => {
  const basics = { name: "小孔", language: "中文", timezone: "Asia/Shanghai", locale: "中国大陆", about: "产品经理", style: "简短，先说结论" };
  const entries = [
    entry({ id: "p-aaaaa1", title: "报告格式", body: "报告默认交 Word（.docx），标题用宋体", created: "2026-01-01T00:00:00Z" }),
    entry({ id: "p-aaaaa2", kind: "fact", title: "收件地址", body: "北京市海淀区…", visibility: "on_request", created: "2026-01-02T00:00:00Z" }),
    entry({ id: "p-aaaaa3", title: "长条目", body: "很长的内容".repeat(100), created: "2026-01-03T00:00:00Z" }),
  ];
  const full = profileSection(basics, entries, "full", 100);
  assert.ok(full.text);
  assert.match(full.text, /^About the user, written or confirmed by the user/);
  assert.match(full.text, /- Address the user as: 小孔\n- Reply in: 中文\n- Time zone: Asia\/Shanghai/);
  assert.match(full.text, /- About the user: 产品经理/);
  assert.match(full.text, /- \[p-aaaaa1\] 报告格式: 报告默认交 Word/);
  assert.doesNotMatch(full.text, /北京市/);
  assert.match(full.text, /Available on request \(user_profile_read; the user approves each read\): 收件地址 \(p-aaaaa2\)/);
  assert.match(full.text, /Not shown for lack of room \(read with user_profile_read\): 长条目 \(p-aaaaa3\)/);
  assert.deepEqual(full.shown, ["p-aaaaa1"]);

  const basic = profileSection(basics, entries, "basic");
  assert.ok(basic.text);
  assert.match(basic.text, /Address the user as: 小孔/);
  assert.match(basic.text, /Dates, numbers and units as in: 中国大陆/);
  assert.doesNotMatch(basic.text, /产品经理|简短|报告|收件地址/);
  assert.equal(profileSection(basics, entries, "off").text, null);
  // An empty profile has no section at all.
  assert.equal(profileSection({}, [], "full").text, null);
  assert.equal(profileSection({ about: "产品经理" }, entries, "basic").text, null);
});

// ---------------------------------------------------------------------------
// ProfileStore
// ---------------------------------------------------------------------------

test("ProfileStore: basics and entries with revisions; stale changes, secrets and the entry limit are refused", async (t) => {
  const store = new ProfileStore(tempDir(t), { versions: false });
  assert.deepEqual(store.basics(), { basics: {}, revision: 0 });
  const saved = await store.setBasics({ name: "小孔" }, 0);
  assert.equal(saved.revision, 1);
  await assert.rejects(store.setBasics({ name: "老孔" }, 0), /被改过/);
  await assert.rejects(store.setBasics({ about: "我的密码是 hunter22" }, 1), /密码和密钥/);
  assert.equal(fs.statSync(path.join(store.dir, "files", "profile.json")).mode & 0o777, 0o600);

  const { entry: created } = await store.saveEntry({ kind: "preference", title: "报告格式", body: "报告默认交 Word", visibility: "always" });
  assert.match(created.id, /^p-[a-z0-9]{6}$/);
  const changed = await store.saveEntry({ id: created.id, revision: 1, kind: "preference", title: "报告格式", body: "报告默认交 Word，标题用宋体", visibility: "always" });
  assert.equal(changed.entry.revision, 2);
  await assert.rejects(store.saveEntry({ id: created.id, revision: 1, kind: "preference", title: "x", body: "y", visibility: "always" }), /被改过/);
  await assert.rejects(store.saveEntry({ kind: "fact", title: "key", body: "sk-ant-abcdefghijklmnopqrstuvwx", visibility: "always" }), /密码和密钥/);
  assert.equal(store.find("报告格式")?.id, created.id);
  assert.equal(store.find(created.id)?.id, created.id);
  assert.equal(store.find("没有"), undefined);

  // A file edited by hand into something else is listed as broken.
  fs.writeFileSync(path.join(store.dir, "files", "entries", "p-zzzzzz.md"), "nonsense");
  assert.deepEqual(store.list().broken.map((item) => item.id), ["p-zzzzzz"]);
  await store.removeEntry("p-zzzzzz");
  assert.deepEqual(store.list().broken, []);

  for (let i = store.list().entries.length; i < 100; i++) {
    await store.saveEntry({ kind: "fact", title: `条目 ${i}`, body: `内容 ${i}`, visibility: "always" });
  }
  await assert.rejects(store.saveEntry({ kind: "fact", title: "第 101 条", body: "x", visibility: "always" }), /最多 100 条/);
  assert.deepEqual(store.summary(), { pending: 0, entries: 100, basics: true });
});

test("proposals: a repeat of an entry or a declined proposal isn't stored; one like a pending proposal adds its evidence", async (t) => {
  const store = new ProfileStore(tempDir(t), { versions: false });
  const { entry: existing } = await store.saveEntry({ kind: "preference", title: "回复风格", body: "回复简短，先说结论", visibility: "always" });

  const same = await store.propose({ kind: "preference", title: "回复风格", text: "回复简短，先说结论" }, evidence());
  assert.equal(same.outcome, "exists");
  const unchanged = await store.propose({ kind: "preference", title: "回复风格", text: "回复简短，先说结论", replaces: existing.id }, evidence());
  assert.equal(unchanged.outcome, "unchanged");
  // The agent reads the English text.
  const english = (pattern: RegExp) => (error: unknown) => error instanceof ProfileError && pattern.test(error.english);
  await assert.rejects(store.propose({ kind: "fact", text: "x", replaces: "p-nonone" }, evidence()), english(/no profile entry/));
  await assert.rejects(store.propose({ kind: "fact", text: "邮箱密码是 abc12345" }, evidence()), english(/password or token/));

  const first = await store.propose({ kind: "preference", title: "报告格式", text: "报告默认交 Word（.docx）" }, evidence());
  assert.equal(first.outcome, "new");
  const proposal = (first as { proposal: ProfileProposal }).proposal;
  assert.match(proposal.id, /^pp-[a-z0-9]{6}$/);
  assert.equal(proposal.evidence[0].quote, "以后报告都给我 Word 版");
  const again = await store.propose({ kind: "preference", title: "报告格式", text: "报告默认交 Word（.docx）文件" }, evidence("writer", "写手", uuid(2)));
  assert.equal(again.outcome, "merged");
  assert.deepEqual((again as { proposal: ProfileProposal }).proposal.evidence.map((item) => item.agentName), ["开发者", "写手"]);
  // The same agent and conversation again: no second piece of evidence.
  await store.propose({ kind: "preference", title: "报告格式", text: "报告默认交 Word（.docx）" }, evidence("writer", "写手", uuid(2)));
  assert.equal(store.proposal(proposal.id)?.evidence.length, 2);
  assert.equal(store.summary().pending, 1);

  await store.reject(proposal.id);
  assert.equal(store.proposal(proposal.id)?.status, "rejected");
  const declined = await store.propose({ kind: "preference", title: "报告格式", text: "报告默认交 Word（.docx）" }, evidence("third", "第三个", uuid(3)));
  assert.equal(declined.outcome, "declined");
  assert.equal(store.summary().pending, 0);
  await assert.rejects(store.reject(proposal.id), /已拒绝/);

  // A store reading the same directory sees the same proposals (the file's latest line wins).
  const other = new ProfileStore(store.dir, { versions: false });
  assert.equal(other.proposal(proposal.id)?.status, "rejected");
  assert.equal(other.proposals().length, 1);
});

test("proposals: accepted as edited (a new entry, or a change to the one it replaces), merged into an entry", async (t) => {
  const store = new ProfileStore(tempDir(t), { versions: false });
  const created = await store.propose({ kind: "fact", title: "职业", text: "用户是产品经理" }, evidence());
  assert.equal(created.outcome, "new");
  const accepted = await store.accept((created as { proposal: ProfileProposal }).proposal.id, { kind: "fact", title: "职业", body: "用户是 B 端产品经理", visibility: "always" });
  assert.equal(accepted.entry.body, "用户是 B 端产品经理");
  assert.deepEqual(accepted.entry.source, { proposals: [(created as { proposal: ProfileProposal }).proposal.id], agents: ["开发者"] });
  assert.equal(store.proposal((created as { proposal: ProfileProposal }).proposal.id)?.status, "accepted");
  assert.equal(store.proposal((created as { proposal: ProfileProposal }).proposal.id)?.entry, accepted.entry.id);

  const change = await store.propose({ kind: "fact", title: "职业", text: "用户现在是产品总监", replaces: accepted.entry.id }, evidence("writer", "写手"));
  assert.equal(change.outcome, "new");
  const changeId = (change as { proposal: ProfileProposal }).proposal.id;
  await assert.rejects(store.accept(changeId, { kind: "fact", title: "职业", body: "产品总监", visibility: "always" }, 9), /被改过/);
  const updated = await store.accept(changeId, { kind: "fact", title: "职业", body: "用户现在是产品总监", visibility: "always" }, 1);
  assert.equal(updated.entry.id, accepted.entry.id);
  assert.equal(updated.entry.revision, 2);
  assert.deepEqual(updated.entry.source?.agents, ["开发者", "写手"]);

  const extra = await store.propose({ kind: "preference", title: "文件命名", text: "文件名用日期开头" }, evidence());
  const merged = await store.mergeInto((extra as { proposal: ProfileProposal }).proposal.id, accepted.entry.id, { kind: "fact", title: "职业与习惯", body: "产品总监；文件名用日期开头", visibility: "always" }, 2);
  assert.equal(merged.entry.title, "职业与习惯");
  assert.equal(store.proposal((extra as { proposal: ProfileProposal }).proposal.id)?.status, "merged");
  assert.match(store.exportMarkdown(), /## 职业与习惯[\s\S]*产品总监；文件名用日期开头/);
});

test("ProfileStore: versions of the basics and entries, read and restored", { skip: !versionsAvailable() && "git is not installed" }, async (t) => {
  const store = new ProfileStore(tempDir(t), { versions: true });
  await store.setBasics({ name: "小孔" }, 0);
  const { entry: created } = await store.saveEntry({ kind: "preference", title: "报告格式", body: "交 Word", visibility: "always" });
  await store.saveEntry({ id: created.id, revision: 1, kind: "preference", title: "报告格式", body: "交 PDF", visibility: "always" });
  const proposed = await store.propose({ kind: "fact", title: "城市", text: "用户住在杭州" }, evidence());
  await store.accept((proposed as { proposal: ProfileProposal }).proposal.id, { kind: "fact", title: "城市", body: "用户住在杭州", visibility: "always" });

  const all = await store.history();
  assert.ok(all.some((version) => version.message === "修改基本信息"));
  assert.ok(all.some((version) => version.message === "接受提议：城市（来自 开发者）"));
  assert.ok(all.every((version) => version.author === "用户" || version.kind === "base"));
  // The proposals are not part of the history.
  assert.ok(all.every((version) => version.files.every((file) => file.path !== "proposals.jsonl")));
  const versions = await store.history(`entries/${created.id}.md`);
  assert.equal(versions.length, 2);
  const old = await store.readVersion(`entries/${created.id}.md`, versions[1].commit);
  assert.match(String(old), /交 Word/);
  await store.restoreVersion(`entries/${created.id}.md`, versions[1].commit);
  assert.equal(store.get(created.id)?.body, "交 Word");
  assert.equal(store.get(created.id)?.revision, 3);
  assert.equal(await store.readVersion("../secret", versions[1].commit), null);
  await assert.rejects(store.restoreVersion("proposals.jsonl", versions[1].commit), /不能恢复/);
});

// ---------------------------------------------------------------------------
// The registry
// ---------------------------------------------------------------------------

type Internals = {
  bridges: Map<string, AgentBridge>;
  serverRequest(id: string, request: ServerRequest): Promise<ServerReply>;
  add(profile: AgentProfile, member?: { group: { id: string; name: string; agentId: string } }): AgentBridge;
};
const internals = (registry: AgentRegistry) => registry as unknown as Internals;

function setup(t: TestContext, profile: Partial<AgentProfile> = {}) {
  const dir = tempDir(t, "capydesk-profile-registry-");
  saveProfile(dir, { id: "dev", name: "开发者", desktop: { mode: "none" }, ...profile });
  const registry = new AgentRegistry({ stateDir: dir, limits: { total: 4 * GiB, maxRunningAgents: 5, maxDesktops: 2 }, idleStopMs: 0, browserGates: false });
  t.after(() => registry.shutdown());
  const messages: ServerMessage[] = [];
  registry.addClient({ send: (message) => { messages.push(message); } });
  return { dir, registry, messages };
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
const section = (reply: ServerReply) => (reply as Extract<ProfileReply, { section: string | null }>).section;

test("registry: every tab gets the summary; the page edits basics and entries; agents see them as their access allows", async (t) => {
  const { registry, messages } = setup(t);
  assert.deepEqual(messages.find((message) => message.type === "user_profile"), { type: "user_profile", summary: { pending: 0, entries: 0, basics: false } });
  assert.equal(section(await internals(registry).serverRequest("dev", { op: "profile_context", session: uuid(1) })), null);

  const overview = await ask(registry, { type: "profile_get" }) as unknown as UserProfileOverview;
  await ask(registry, { type: "profile_set_basics", basics: { name: "小孔", language: "中文", about: "产品经理" }, revision: overview.basicsRevision });
  const phone = await ask(registry, { type: "profile_edit_entry", entry: { kind: "fact", title: "手机号", body: "138 0000 0000", visibility: "on_request" } });
  await ask(registry, { type: "profile_edit_entry", entry: { kind: "preference", title: "报告格式", body: "报告默认交 Word", visibility: "always" } });
  assert.deepEqual((messages.filter((message) => message.type === "user_profile").at(-1) as { summary: unknown }).summary, { pending: 0, entries: 2, basics: true });

  const full = section(await internals(registry).serverRequest("dev", { op: "profile_context", session: uuid(1) }));
  assert.match(String(full), /Address the user as: 小孔/);
  assert.match(String(full), /报告默认交 Word/);
  assert.match(String(full), /Available on request .*: 手机号/);
  assert.doesNotMatch(String(full), /138/);

  // An on-request entry comes back as a request for approval, then (approved) with its text.
  const phoneId = (phone.entry as ProfileEntry).id;
  const pending = await internals(registry).serverRequest("dev", { op: "profile_read", session: uuid(1), entry: "手机号" });
  assert.deepEqual(pending, { ok: true, approval: { id: phoneId, title: "手机号" } });
  assert.match(toolText(await internals(registry).serverRequest("dev", { op: "profile_read", session: uuid(1), entry: phoneId, approved: true })), /138 0000 0000/);
  assert.match(toolText(await internals(registry).serverRequest("dev", { op: "profile_read", session: uuid(1), entry: "报告格式" })), /报告默认交 Word/);
  const missing = await internals(registry).serverRequest("dev", { op: "profile_read", session: uuid(1), entry: "地址" });
  assert.equal(missing.ok, false);
  assert.match((missing as { error: string }).error, /Its entries: 手机号/);

  // A group member follows the agent's access; basic shows four fields and reads nothing.
  await registry.handle({ type: "update_agent", agentId: "dev", profile: { ...internals(registry).bridges.get("dev")!.profile, userProfile: "basic" } } as never, { send: () => {} });
  const member = internals(registry).add({ ...internals(registry).bridges.get("dev")!.profile, id: "g-0123abcd-dev" }, { group: { id: "0123abcd", name: "群", agentId: "dev" } });
  const basic = section(await internals(registry).serverRequest(member.id, { op: "profile_context", session: uuid(2) }));
  assert.match(String(basic), /Address the user as: 小孔/);
  assert.doesNotMatch(String(basic), /产品经理|报告|手机号/);
  assert.equal((await internals(registry).serverRequest(member.id, { op: "profile_read", session: uuid(2), entry: "报告格式" })).ok, false);

  await registry.handle({ type: "update_agent", agentId: "dev", profile: { ...internals(registry).bridges.get("dev")!.profile, userProfile: "off" } } as never, { send: () => {} });
  assert.equal((await internals(registry).serverRequest("dev", { op: "profile_context", session: uuid(1) })).ok, false);
});

test("registry: proposals carry where they came from; the page accepts, rejects and merges them", async (t) => {
  const { registry, messages } = setup(t);
  const proposed = await internals(registry).serverRequest("dev", {
    op: "profile_propose", session: uuid(1), kind: "preference", title: "报告格式", text: "报告默认交 Word", quote: "以后报告都给我 Word 版",
  });
  assert.match(toolText(proposed), /NOT saved yet/);
  assert.equal((messages.filter((message) => message.type === "user_profile").at(-1) as { summary: { pending: number } }).summary.pending, 1);

  // A member of a group proposes the same thing: one proposal, its evidence marked as from a group.
  const member = internals(registry).add({ ...internals(registry).bridges.get("dev")!.profile, id: "g-0123abcd-dev" }, { group: { id: "0123abcd", name: "群", agentId: "dev" } });
  const merged = await internals(registry).serverRequest(member.id, {
    op: "profile_propose", session: uuid(2), kind: "preference", title: "报告格式", text: "报告默认交 Word 文档", quote: "报告用 Word",
  });
  assert.match(toolText(merged), /already proposed .* by 开发者/);
  const listed = await ask(registry, { type: "profile_get" }) as unknown as UserProfileOverview;
  assert.equal(listed.proposals.length, 1);
  assert.deepEqual(listed.proposals[0].evidence.map((item) => [item.agentId, item.trust]), [["dev", "private"], ["dev", "group"]]);

  await assert.rejects(ask(registry, { type: "profile_accept", proposal: listed.proposals[0].id, entry: { kind: "preference", title: "", body: "x" } }), /请填写标题/);
  const accepted = await ask(registry, { type: "profile_accept", proposal: listed.proposals[0].id, entry: { kind: "preference", title: "报告格式", body: "报告默认交 Word（.docx）", visibility: "always" } });
  assert.equal((accepted.entry as ProfileEntry).body, "报告默认交 Word（.docx）");
  assert.match(String(section(await internals(registry).serverRequest("dev", { op: "profile_context", session: uuid(1) }))), /报告默认交 Word（\.docx）/);

  // Already in the profile: nothing new for the user.
  assert.match(toolText(await internals(registry).serverRequest("dev", {
    op: "profile_propose", session: uuid(3), kind: "preference", title: "报告格式", text: "报告默认交 Word（.docx）", quote: "Word",
  })), /already says this/);

  const other = await internals(registry).serverRequest("dev", { op: "profile_propose", session: uuid(3), kind: "fact", title: "城市", text: "用户住在杭州", quote: "我在杭州" });
  const otherId = String((other as unknown as { details: { id: string } }).details.id);
  await ask(registry, { type: "profile_reject", proposal: otherId });
  assert.match(toolText(await internals(registry).serverRequest("dev", {
    op: "profile_propose", session: uuid(4), kind: "fact", title: "城市", text: "用户住在杭州", quote: "杭州",
  })), /declined a proposal like this/);
  assert.equal((await ask(registry, { type: "profile_get" }) as unknown as UserProfileOverview).proposals.filter((item) => item.status === "pending").length, 0);
});

test("registry: a memory entry moved to the profile becomes the user's entry and is archived; memory_save points out a copy", async (t) => {
  const { dir, registry } = setup(t, { memory: { enabled: true } });
  const saved = await internals(registry).serverRequest("dev", { op: "memory_save", session: uuid(1), kind: "preference", title: "回复风格", body: "回复简短，先说结论" });
  const id = String((saved as unknown as { details: { id: string } }).details.id);
  const moved = await ask(registry, { type: "memory_to_profile", agentId: "dev", id, revision: 1, kind: "preference", visibility: "always" });
  assert.equal((moved.entry as ProfileEntry).body, "回复简短，先说结论");
  const memoryDir = path.join(agentDir(dir, "dev"), "memory");
  assert.equal(new MemoryStore({ versions: false }).get(memoryDir, id)?.status, "archived");
  await assert.rejects(ask(registry, { type: "memory_to_profile", agentId: "dev", id, revision: 1, kind: "preference", visibility: "always" }), /被改过/);

  const again = await internals(registry).serverRequest("dev", { op: "memory_save", session: uuid(2), kind: "preference", title: "回复风格", body: "回复简短，先说结论" });
  assert.match(toolText(again), /The user profile already says[\s\S]*回复简短，先说结论/);
});

test("client messages: profile page requests are shape-checked", () => {
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: "profile_get", requestId: "r" })), { type: "profile_get", requestId: "r" });
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: "profile_set_basics", requestId: "r", basics: { name: "x" }, revision: 0 })),
    { type: "profile_set_basics", requestId: "r", basics: { name: "x" }, revision: 0 });
  assert.equal(parseClientMessage(JSON.stringify({ type: "profile_set_basics", requestId: "r", basics: { name: "x" } })), null);
  assert.equal(parseClientMessage(JSON.stringify({ type: "profile_delete_entry", requestId: "r", id: "../x" })), null);
  assert.equal(parseClientMessage(JSON.stringify({ type: "profile_accept", requestId: "r", proposal: "p-abc123", entry: {} })), null);
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: "profile_read_version", requestId: "r", file: "entries/p-abc123.md", commit: "abcdef1" })),
    { type: "profile_read_version", requestId: "r", file: "entries/p-abc123.md", commit: "abcdef1" });
  assert.equal(parseClientMessage(JSON.stringify({ type: "profile_read_version", requestId: "r", file: "../profile.json", commit: "abcdef1" })), null);
  assert.equal(parseClientMessage(JSON.stringify({ type: "memory_to_profile", requestId: "r", agentId: "dev", id: "m-abc123", revision: 1, kind: "todo", visibility: "always" })), null);
});
