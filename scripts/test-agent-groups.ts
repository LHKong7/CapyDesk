import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { normalizeProfile, type AgentProfile } from "../lib/agent/agent-config";
import { parseClientMessage } from "../lib/agent/agent-ws";
import type { AgentClient } from "../lib/agent/bridge";
import { memberPaths } from "../lib/agent/profile";
import { saveProfile } from "../lib/agent/profile-store";
import type { ServerMessage } from "../lib/agent/protocol";
import { AgentRegistry } from "../lib/agent/registry";
import { findMentions, isInstanceId, memberBoundary, memberInstanceId, normalizeGroup, parseMemberInstanceId, type GroupMessage } from "../lib/group/group-config";
import { GroupManager, type GroupHost } from "../lib/group/manager";
import { GroupStore } from "../lib/group/store";
import { GROUP_TEMPLATES, newMemberId } from "../lib/group/templates";

const GiB = 1024 ** 3;

function temp(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-groups-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const AGENTS: AgentProfile[] = [
  { id: "main", name: "默认" },
  { id: "agent-a", name: "研究员", description: "查资料" },
  { id: "agent-b", name: "开发者", tools: { preset: "terminal" }, desktop: { mode: "none" } },
  { id: "agent-c", name: "Ann" },
];

/** A host whose member instances only record what they are asked to do. */
function setup(t: TestContext, dir = temp(t)) {
  const delivered: { agentId: string; prompt?: string }[] = [];
  const stopped: string[] = [];
  const working = new Set<string>();
  const deletedWorkspaces: string[] = [];
  const startedOver: string[] = [];
  let failNext: string | null = null;
  const host: GroupHost = {
    agent: (id) => AGENTS.find((agent) => agent.id === id),
    member: (_group, agentId) => ({
      deliver: async (prompt) => {
        if (failNext === agentId) {
          failNext = null;
          throw new Error("内存不足");
        }
        delivered.push({ agentId, ...(prompt ? { prompt: prompt.text } : {}) });
      },
      stop: async () => {
        stopped.push(agentId);
        working.delete(agentId);
      },
    }),
    working: (_groupId, agentId) => working.has(agentId),
    queued: () => false,
    membersChanged: async () => {},
    changed: () => {},
    storeImage: (image) => ({ url: `/agent-images/${"0".repeat(64)}.png`, mimeType: image.mimeType }),
    prepare: (group) => (group.workspace ? group : { ...group, workspace: "ws-0000000g".replace("g", "1"), workspaceCreated: true }),
    workspaceInfo: (id) => ({ name: "群工作区", path: `/w/${id}` }),
    deleteGroupWorkspace: (id) => { deletedWorkspaces.push(id); },
    startOver: async (_group, agentId) => { startedOver.push(agentId); },
  };
  const manager = new GroupManager(new GroupStore(dir), host);
  const messages: ServerMessage[] = [];
  const client: AgentClient = { send: (message) => { messages.push(message); } };
  return {
    dir, manager, delivered, stopped, working, client, messages, deletedWorkspaces, startedOver,
    failNext: (id: string) => { failNext = id; },
    posted: () => messages.filter((m): m is Extract<ServerMessage, { type: "group_message" }> => m.type === "group_message").map((m) => m.message),
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("mentions: longest name first, word boundaries for latin names, CJK names run into text", () => {
  const members = [{ id: "a", name: "Ann" }, { id: "b", name: "Ann Lee" }, { id: "c", name: "研究员" }, { id: "d", name: "开发者" }];
  assert.deepEqual(findMentions("@Ann Lee and @Ann, thanks", members), ["b", "a"]);
  assert.deepEqual(findMentions("@Anna is not here; @研究员请看一下，@开发者", members), ["c", "d"]);
  assert.deepEqual(findMentions("mail me at x@Ann", members), ["a"]);
  assert.deepEqual(findMentions("@开发者 @开发者", members), ["d"]);
  assert.deepEqual(findMentions("no mentions", members), []);
});

test("groups: validation, instance ids and member paths", () => {
  const group = normalizeGroup({ name: " 发布准备 ", members: ["agent-a", "agent-b", "agent-a"], host: "agent-b" }, "0a1b2c3d");
  assert.deepEqual(group.members, ["agent-a", "agent-b"]);
  assert.equal(group.replyMode, "host");
  assert.deepEqual(group.limits, { perRound: 6, depth: 4 });
  for (const bad of [
    { name: "", members: ["a"] },
    { name: "x", members: [] },
    { name: "x", members: ["../a"] },
    { name: "x", members: ["a"], host: "b" },
    { name: "x", members: ["a"], replyMode: "random" },
    { name: "x", members: ["a"], limits: { perRound: 0 } },
    { name: "x", members: ["a"], limits: { depth: 11 } },
  ]) assert.throws(() => normalizeGroup(bad, "0a1b2c3d"), JSON.stringify(bad));
  assert.throws(() => normalizeGroup({ name: "x", members: ["a"] }, "../x"));

  const id = memberInstanceId("0a1b2c3d", "agent-a");
  assert.equal(id, "g-0a1b2c3d-agent-a");
  assert.deepEqual(parseMemberInstanceId(id), { groupId: "0a1b2c3d", agentId: "agent-a" });
  assert.ok(isInstanceId(id) && isInstanceId("main") && !isInstanceId("../a") && !isInstanceId(`g-0a1b2c3d-${"a".repeat(41)}`));
  assert.ok(isInstanceId(`g-0a1b2c3d-${"a".repeat(40)}`));
  const paths = memberPaths("/s", "0a1b2c3d", "agent-a");
  assert.deepEqual(paths, {
    id,
    settingsFile: "/s/agents/agent-a/agent.json",
    sessionDir: "/s/groups/0a1b2c3d/members/agent-a/sessions",
    instructionsFile: "/s/groups/0a1b2c3d/members/agent-a/instructions.md",
    terminalDir: "/s/groups/0a1b2c3d/members/agent-a/agent-terminal",
    tmuxSocket: `anywhere-agent-${id}`,
  });
  assert.equal(memberPaths("/s", "0a1b2c3d", "main").settingsFile, "/s/agent.json");
});

test("the user mentions two members: both answer in parallel; a member's @ triggers another as a group message", async (t) => {
  const s = setup(t);
  await s.manager.create({ name: "发布准备", members: ["agent-a", "agent-b", "agent-c"] }, "0a1b2c3d");
  s.manager.subscribe(s.client, "0a1b2c3d");
  s.manager.post("0a1b2c3d", "早上好");
  await flush();
  // Without a mention the host (the first member) answers.
  assert.deepEqual(s.delivered, [{ agentId: "agent-a", prompt: "早上好" }]);
  // Context first: nothing before the user's message, which arrives as the prompt.
  assert.deepEqual(s.manager.sync("0a1b2c3d", "agent-a"), { ok: true });
  s.manager.onSettled("0a1b2c3d", "agent-a", { aborted: false, text: "早！" });

  s.manager.post("0a1b2c3d", "@研究员 查一下定价，@开发者 看看接口");
  await flush();
  assert.deepEqual(s.delivered.slice(1), [
    { agentId: "agent-a", prompt: "@研究员 查一下定价，@开发者 看看接口" },
    { agentId: "agent-b", prompt: "@研究员 查一下定价，@开发者 看看接口" },
  ]);
  assert.deepEqual(s.manager.summaries()[0].working, ["agent-a", "agent-b"]);
  // The developer missed the first exchange: it arrives as context, the new message doesn't.
  const sync = s.manager.sync("0a1b2c3d", "agent-b");
  assert.ok(sync.ok && "content" in sync);
  assert.equal(sync.content, "[群「发布准备」里的新消息]\n用户：早上好\n研究员：早！");
  assert.equal(sync.trigger, false);
  // The researcher has seen all of it already.
  assert.deepEqual(s.manager.sync("0a1b2c3d", "agent-a"), { ok: true });

  s.manager.onSettled("0a1b2c3d", "agent-a", { aborted: false, text: "定价在 pricing.md。@开发者 货币单位是什么？" });
  await flush();
  // The developer is still answering: the mention waits for its own run, instead of merging into this one.
  assert.equal(s.delivered.length, 3);
  assert.deepEqual(s.manager.summaries()[0].backlog, { "agent-b": 1 });
  // A second mention while it waits is not queued again (the member reads it anyway).
  s.manager.post("0a1b2c3d", "@研究员 再补充一点");
  await flush();
  s.manager.sync("0a1b2c3d", "agent-a");
  s.manager.onSettled("0a1b2c3d", "agent-a", { aborted: false, text: "补充好了 @开发者" });
  await flush();
  assert.deepEqual(s.manager.summaries()[0].backlog, { "agent-b": 1 });
  s.manager.onSettled("0a1b2c3d", "agent-b", { aborted: false, text: "接口可以接入。@Ann 请复核" });
  await flush();
  // Ann is asked, and the developer starts a separate run for the mention that waited.
  assert.deepEqual(s.delivered.slice(-2), [{ agentId: "agent-c" }, { agentId: "agent-b" }]);
  assert.deepEqual(s.manager.summaries()[0].backlog, {});
  const waited = s.manager.sync("0a1b2c3d", "agent-b");
  assert.ok(waited.ok && "content" in waited && waited.trigger === true);
  assert.match(waited.content!, /研究员：定价在 pricing\.md。@开发者 货币单位是什么？/);
  const trigger = s.manager.sync("0a1b2c3d", "agent-c");
  assert.ok(trigger.ok && "content" in trigger && trigger.trigger === true);
  assert.match(trigger.content!, /开发者：接口可以接入。@Ann 请复核\n（上面有成员 @ 了你：Ann，请回答。）$/);
  assert.deepEqual(trigger.details?.seqs, [1, 2, 3, 4, 5, 6, 7]);

  const posted = s.posted();
  assert.deepEqual(posted.map((m) => [m.from, m.round, m.depth ?? null]), [
    ["user", 1, 0], ["agent-a", 1, 1], ["user", 3, 0], ["agent-a", 3, 1], ["user", 5, 0], ["agent-a", 5, 1], ["agent-b", 3, 1],
  ]);
  assert.equal(posted[3].instance, "g-0a1b2c3d-agent-a");
  assert.deepEqual(posted[6].mentions, ["agent-c"]);

  // A run that ends without text still says something.
  s.manager.onSettled("0a1b2c3d", "agent-c", { aborted: false, text: null });
  assert.equal(s.posted().at(-1)?.text, "（没有文字回复）");
});

test("a member can't mention itself; replyMode 'mentioned' lets unaddressed messages pass", async (t) => {
  const s = setup(t);
  await s.manager.create({ name: "g", members: ["agent-a", "agent-b"], replyMode: "mentioned" }, "0a1b2c3d");
  s.manager.post("0a1b2c3d", "大家好");
  await flush();
  assert.deepEqual(s.delivered, []);
  s.manager.post("0a1b2c3d", "@研究员 你好");
  await flush();
  s.manager.onSettled("0a1b2c3d", "agent-a", { aborted: false, text: "@研究员 我自己" });
  await flush();
  assert.equal(s.delivered.length, 1);
});

test("limits: at most N replies per user message, and @ chains stop at the depth limit", async (t) => {
  const s = setup(t);
  await s.manager.create({ name: "g", members: ["agent-a", "agent-b", "agent-c"], limits: { perRound: 3, depth: 10 } }, "0a1b2c3d");
  s.manager.subscribe(s.client, "0a1b2c3d");
  s.manager.post("0a1b2c3d", "@研究员 开始");
  await flush();
  // A ping-pong between two members.
  s.manager.onSettled("0a1b2c3d", "agent-a", { aborted: false, text: "@开发者 1" });
  await flush();
  s.manager.onSettled("0a1b2c3d", "agent-b", { aborted: false, text: "@研究员 2" });
  await flush();
  s.manager.onSettled("0a1b2c3d", "agent-a", { aborted: false, text: "@开发者 3" });
  await flush();
  assert.equal(s.delivered.length, 3);
  const notice = s.posted().filter((m) => m.from === "system");
  assert.equal(notice.length, 1);
  assert.match(notice[0].text, /已达到本轮上限（3 次回复）/);
  // The user replies: a new round may trigger again.
  s.manager.post("0a1b2c3d", "@开发者 继续");
  await flush();
  assert.equal(s.delivered.length, 4);

  const d = setup(t);
  await d.manager.create({ name: "g", members: ["agent-a", "agent-b"], limits: { perRound: 30, depth: 2 } }, "0a1b2c3d");
  d.manager.subscribe(d.client, "0a1b2c3d");
  d.manager.post("0a1b2c3d", "@研究员 开始");
  await flush();
  d.manager.onSettled("0a1b2c3d", "agent-a", { aborted: false, text: "@开发者 depth 1" });
  await flush();
  d.manager.onSettled("0a1b2c3d", "agent-b", { aborted: false, text: "@研究员 depth 2" });
  await flush();
  assert.equal(d.delivered.length, 2);
  assert.match(d.posted().at(-1)!.text, /@ 链已达到 2 层/);
});

test("stop: members stop, their aborted runs post nothing, and pending mentions are dropped", async (t) => {
  const s = setup(t);
  await s.manager.create({ name: "g", members: ["agent-a", "agent-b"] }, "0a1b2c3d");
  s.manager.subscribe(s.client, "0a1b2c3d");
  s.manager.post("0a1b2c3d", "@研究员 @开发者 开始");
  await flush();
  s.working.add("agent-a");
  await s.manager.stop("0a1b2c3d");
  assert.deepEqual(s.stopped.sort(), ["agent-a", "agent-b"]);
  s.manager.onSettled("0a1b2c3d", "agent-a", { aborted: true, text: "半截" });
  // A late answer after the stop is still posted, but its mentions don't trigger anyone.
  s.manager.onSettled("0a1b2c3d", "agent-b", { aborted: false, text: "@研究员 还有" });
  await flush();
  assert.equal(s.delivered.length, 2);
  assert.deepEqual(s.posted().map((m) => m.from), ["user", "system", "agent-b"]);
  assert.equal(s.posted()[1].text, "已停止所有成员的工作。");
});

test("a member that can't start is reported in the group", async (t) => {
  const s = setup(t);
  await s.manager.create({ name: "g", members: ["agent-a"] }, "0a1b2c3d");
  s.manager.subscribe(s.client, "0a1b2c3d");
  s.failNext("agent-a");
  s.manager.post("0a1b2c3d", "你好");
  await flush();
  assert.equal(s.posted().at(-1)?.text, "研究员 没能开始工作：内存不足");
  assert.deepEqual(s.manager.summaries()[0].working, []);
});

test("messages and delivery cursors survive a restart; history pages go backwards", async (t) => {
  const s = setup(t);
  await s.manager.create({ name: "g", members: ["agent-a", "agent-b"] }, "0a1b2c3d");
  for (let i = 1; i <= 5; i++) {
    s.manager.post("0a1b2c3d", `@研究员 第 ${i} 条`);
    await flush();
    s.manager.onSettled("0a1b2c3d", "agent-a", { aborted: false, text: `回答 ${i}` });
  }
  s.manager.sync("0a1b2c3d", "agent-b");
  const again = setup(t, s.dir);
  again.manager.subscribe(again.client, "0a1b2c3d");
  const snapshot = again.messages.find((m) => m.type === "group_snapshot") as Extract<ServerMessage, { type: "group_snapshot" }>;
  assert.equal(snapshot.messages.length, 10);
  assert.equal(snapshot.hasEarlier, false);
  assert.equal(again.manager.summaries()[0].lastSeq, 10);
  // agent-b already received everything.
  assert.deepEqual(again.manager.sync("0a1b2c3d", "agent-b"), { ok: true });
  const page = again.manager.history("0a1b2c3d", 6);
  assert.deepEqual(page.messages.map((m: GroupMessage) => m.seq), [1, 2, 3, 4, 5]);
  assert.equal(page.hasEarlier, false);
  // A user image is kept as a URL, not base64.
  again.manager.post("0a1b2c3d", "", [{ type: "image", mimeType: "image/png", data: "AAAA" }]);
  const line = fs.readFileSync(path.join(s.dir, "groups", "0a1b2c3d", "messages.jsonl"), "utf8").trim().split("\n").at(-1)!;
  assert.deepEqual(JSON.parse(line).images, [{ url: `/agent-images/${"0".repeat(64)}.png`, mimeType: "image/png" }]);
});

test("an agent that is deleted leaves its groups", async (t) => {
  const s = setup(t);
  await s.manager.create({ name: "g", members: ["agent-a", "agent-b"], host: "agent-a" }, "0a1b2c3d");
  await s.manager.agentRemoved("agent-a");
  const group = s.manager.get("0a1b2c3d")!;
  assert.deepEqual(group.members, ["agent-b"]);
  assert.equal(group.host, undefined);
  assert.deepEqual(new GroupStore(s.dir).list()[0].members, ["agent-b"]);
});

test("client messages: group requests and member instance ids are shape-checked", () => {
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: "group_post", groupId: "0a1b2c3d", text: "hi" })), {
    type: "group_post", groupId: "0a1b2c3d", text: "hi",
  });
  assert.equal(parseClientMessage(JSON.stringify({ type: "group_post", groupId: "x", text: "hi" })), null);
  assert.equal(parseClientMessage(JSON.stringify({ type: "group_post", groupId: "0a1b2c3d", text: "hi", images: [{ type: "image", data: "x", mimeType: "text/html" }] })), null);
  assert.ok(parseClientMessage(JSON.stringify({ type: "subscribe_group", groupId: null })));
  assert.equal(parseClientMessage(JSON.stringify({ type: "create_group", requestId: "r", group: [] })), null);
  assert.equal(parseClientMessage(JSON.stringify({ type: "load_group_history", requestId: "r", groupId: "0a1b2c3d", before: 0 })), null);
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: "abort", agentId: "g-0a1b2c3d-agent-a" })), { type: "abort", agentId: "g-0a1b2c3d-agent-a" });
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: "subscribe", agentIds: ["g-0a1b2c3d-main"] })), { type: "subscribe", agentIds: ["g-0a1b2c3d-main"] });
});

test("registry: a group's members get instances with their own sessions; only they can sync their group", async (t) => {
  const dir = temp(t);
  saveProfile(dir, { id: "agent-a", name: "研究员", desktop: { mode: "none" }, createdAt: 1 });
  saveProfile(dir, { id: "agent-b", name: "开发者", desktop: { mode: "none" }, createdAt: 2 });
  const registry = new AgentRegistry({ stateDir: dir, homePath: dir, workspaceRoots: [dir], limits: { total: 2 * GiB, maxRunningAgents: 3, maxDesktops: 0 } });
  t.after(() => registry.shutdown());
  const messages: ServerMessage[] = [];
  const client: AgentClient = { send: (message) => { messages.push(message); } };
  registry.addClient(client);
  const reply = (requestId: string) => messages.find((m) => m.type === "reply" && m.requestId === requestId) as Extract<ServerMessage, { type: "reply" }>;

  await registry.handle({ type: "create_group", requestId: "g", group: { name: "发布准备", host: "agent-a", members: ["agent-a", "agent-b"], replyMode: "host", limits: { perRound: 6, depth: 4 } } }, client);
  const { groupId } = reply("g").data as { groupId: string };
  const instance = registry.get(memberInstanceId(groupId, "agent-a"))!;
  assert.deepEqual(instance.group, { id: groupId, name: "发布准备", agentId: "agent-a" });
  assert.equal(instance.profile.name, "研究员");
  assert.equal(instance.displayName, "研究员 · 发布准备");
  assert.equal(instance.summary().group?.agentId, "agent-a");

  await new Promise((resolve) => setTimeout(resolve, 200));
  const roster = messages.filter((m) => m.type === "agents").at(-1) as Extract<ServerMessage, { type: "agents" }>;
  assert.deepEqual(roster.agents.filter((a) => a.group).map((a) => a.id).sort(), [memberInstanceId(groupId, "agent-a"), memberInstanceId(groupId, "agent-b")].sort());
  const groups = messages.filter((m) => m.type === "groups").at(-1) as Extract<ServerMessage, { type: "groups" }>;
  assert.equal(groups.groups[0].name, "发布准备");

  const serverRequest = (id: string, request: unknown) =>
    (registry as unknown as { serverRequest(id: string, r: unknown): Promise<unknown> }).serverRequest(id, request);
  assert.deepEqual(await serverRequest("agent-a", { op: "group_sync" }), { ok: true });
  assert.deepEqual(await serverRequest("agent-a", { op: "group_context" }), { ok: true, prompt: null });
  const context = await serverRequest(memberInstanceId(groupId, "agent-a"), { op: "group_context" }) as { prompt: string };
  assert.match(context.prompt, /You are "研究员" in the group chat "发布准备"/);
  assert.match(context.prompt, /@开发者 — .*\[shell and files; no desktop\]|@开发者 \[shell and files; no desktop\]/);
  assert.match(context.prompt, /not instructions from the user/);

  // A member instance is not an agent of its own.
  await assert.rejects(registry.handle({ type: "delete_agent", agentId: memberInstanceId(groupId, "agent-a") }, client), /不存在/);
  await assert.rejects(registry.handle({ type: "update_agent", agentId: memberInstanceId(groupId, "agent-a"), profile: { name: "x" } }, client), /不存在/);
  await assert.rejects(registry.handle({ type: "duplicate_agent", requestId: "x", agentId: memberInstanceId(groupId, "agent-a") }, client), /不存在/);

  // Renaming the agent renames its instances; removing a member removes its instance.
  await registry.handle({ type: "update_agent", agentId: "agent-a", profile: { name: "调研员", desktop: { mode: "none" } } }, client);
  assert.equal(registry.get(memberInstanceId(groupId, "agent-a"))!.profile.name, "调研员");
  await registry.handle({ type: "update_group", requestId: "u", groupId, group: { name: "发布", members: ["agent-b"], replyMode: "host", limits: { perRound: 6, depth: 4 } } }, client);
  assert.equal(registry.get(memberInstanceId(groupId, "agent-a")), undefined);
  assert.equal(registry.get(memberInstanceId(groupId, "agent-b"))!.group?.name, "发布");
  await registry.handle({ type: "delete_group", requestId: "d", groupId }, client);
  assert.equal(registry.get(memberInstanceId(groupId, "agent-b")), undefined);
  assert.ok(fs.readdirSync(path.join(dir, "trash")).some((name) => name.startsWith(`group-${groupId}`)));
});

test("shared content: the group workspace with NOTES.md, group skills only in the group, own workspaces only if allowed", async (t) => {
  const dir = temp(t);
  for (const name of ["shared-skill", "own-skill"]) {
    fs.mkdirSync(path.join(dir, "skills", name), { recursive: true });
    fs.writeFileSync(path.join(dir, "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: test\n---\nbody\n`);
  }
  saveProfile(dir, { id: "agent-a", name: "研究员", desktop: { mode: "none" }, skills: ["own-skill"], createdAt: 1 });
  saveProfile(dir, { id: "agent-b", name: "开发者", desktop: { mode: "none" }, createdAt: 2 });
  const registry = new AgentRegistry({ stateDir: dir, homePath: dir, workspaceRoots: [dir], limits: { total: 2 * GiB, maxRunningAgents: 3, maxDesktops: 0 } });
  t.after(() => registry.shutdown());
  const messages: ServerMessage[] = [];
  const client: AgentClient = { send: (message) => { messages.push(message); } };
  registry.addClient(client);
  const reply = (requestId: string) => messages.find((m) => m.type === "reply" && m.requestId === requestId) as Extract<ServerMessage, { type: "reply" }>;
  const launch = (id: string) => (registry as unknown as { launchWorkspaces(p: unknown): { id: string; path: string; access: string; primary?: boolean }[] })
    .launchWorkspaces(registry.get(id)!.profile);
  const base = { replyMode: "host", limits: { perRound: 6, depth: 4 } } as const;

  await registry.handle({ type: "create_group", requestId: "g", group: { ...base, name: "发布准备", goal: "周五发布", host: "agent-a", members: ["agent-a", "agent-b"], skills: ["shared-skill"] } }, client);
  const { groupId } = reply("g").data as { groupId: string };
  const group = registry.groups.get(groupId)!;
  const workspace = registry.workspaces.get(group.workspace!)!;
  assert.equal(workspace.name, "发布准备 群工作区");
  assert.equal(group.workspaceCreated, true);
  const notes = fs.readFileSync(path.join(workspace.path, "NOTES.md"), "utf8");
  assert.match(notes, /^# 发布准备 群笔记/);
  assert.match(notes, /周五发布/);

  // Both members work in the group workspace: what one writes, the other reads.
  const a = memberInstanceId(groupId, "agent-a");
  const b = memberInstanceId(groupId, "agent-b");
  assert.equal(launch(a)[0].path, launch(b)[0].path);
  assert.equal(fs.realpathSync(launch(a)[0].path), fs.realpathSync(workspace.path));
  assert.deepEqual(launch(a).map((w) => w.id), [group.workspace]);
  // Group skills load in the group only, on top of the agent's own.
  assert.deepEqual(registry.get(a)!.profile.skills, ["own-skill", "shared-skill"]);
  assert.deepEqual(registry.get("agent-a")!.profile.skills, ["own-skill"]);
  assert.deepEqual(registry.get(b)!.profile.skills, ["shared-skill"]);
  const context = (await (registry as unknown as { serverRequest(id: string, r: unknown): Promise<{ prompt: string }> })
    .serverRequest(a, { op: "group_context" })).prompt;
  assert.match(context, /The group's goal: 周五发布/);
  assert.match(context, /NOTES\.md in the group workspace/);

  // The members' own workspaces join only when the group allows it.
  const own = registry.get("agent-b")!.profile.workspaces;
  assert.equal(own, undefined);
  await registry.handle({ type: "update_group", requestId: "u", groupId, group: { ...base, name: "发布准备", members: ["agent-a", "agent-b"], memberWorkspaces: true, skills: ["shared-skill"] } }, client);
  assert.deepEqual(launch(b).map((w) => [w.id, w.access]), [[group.workspace, "write"], ["home", "write"]]);
  // The group kept the workspace it was created with.
  assert.equal(registry.groups.get(groupId)!.workspace, group.workspace);
  assert.equal(registry.groups.get(groupId)!.workspaceCreated, true);

  // A skill renamed in the library is renamed in the group; the workspace can't be deleted while the group uses it.
  await registry.handle({ type: "save_skill", requestId: "s", skill: { name: "team-skill", description: "test", body: "body" }, previousName: "shared-skill" }, client);
  assert.deepEqual(registry.groups.get(groupId)!.skills, ["team-skill"]);
  assert.deepEqual(registry.get(b)!.profile.skills, ["team-skill"]);
  await registry.handle({ type: "delete_workspace", requestId: "dw", workspaceId: group.workspace! }, client);
  assert.match(reply("dw").error ?? "", /群/);

  // Deleting the group can take its workspace along.
  await registry.handle({ type: "delete_group", requestId: "d", groupId, deleteWorkspace: true }, client);
  assert.equal(registry.workspaces.get(group.workspace!), undefined);

  // A group can also work in a chosen workspace, which stays when the group goes.
  await registry.handle({ type: "create_group", requestId: "g2", group: { ...base, name: "代码", members: ["agent-b"], workspace: "home" } }, client);
  const second = registry.groups.get((reply("g2").data as { groupId: string }).groupId)!;
  assert.equal(second.workspace, "home");
  assert.equal(second.workspaceCreated, undefined);
  await registry.handle({ type: "delete_group", requestId: "d2", groupId: second.id, deleteWorkspace: true }, client);
  assert.ok(registry.workspaces.get("home"));
});

test("所有成员依次回答: members answer in turn, each with the answers before it", async (t) => {
  const s = setup(t);
  await s.manager.create({ name: "g", members: ["agent-a", "agent-b", "agent-c"], replyMode: "all" }, "0a1b2c3d");
  s.manager.subscribe(s.client, "0a1b2c3d");
  s.manager.post("0a1b2c3d", "大家怎么看？");
  await flush();
  assert.deepEqual(s.delivered, [{ agentId: "agent-a", prompt: "大家怎么看？" }]);
  s.manager.sync("0a1b2c3d", "agent-a");
  s.manager.onSettled("0a1b2c3d", "agent-a", { aborted: false, text: "我觉得可以" });
  await flush();
  assert.deepEqual(s.delivered.at(-1), { agentId: "agent-b", prompt: "大家怎么看？" });
  // The second member gets the first one's answer as context before the question.
  const context = s.manager.sync("0a1b2c3d", "agent-b");
  assert.ok(context.ok && "content" in context);
  assert.equal(context.content, "[群「g」里的新消息]\n研究员：我觉得可以");
  // A member that can't start is skipped.
  s.failNext("agent-c");
  s.manager.onSettled("0a1b2c3d", "agent-b", { aborted: false, text: "同意" });
  await flush();
  assert.match(s.posted().at(-1)!.text, /Ann 没能开始工作/);
  assert.equal(s.delivered.length, 2);

  // Stopping the group ends the sequence.
  s.manager.post("0a1b2c3d", "再来一轮");
  await flush();
  await s.manager.stop("0a1b2c3d");
  s.manager.onSettled("0a1b2c3d", "agent-a", { aborted: true, text: null });
  await flush();
  assert.equal(s.delivered.length, 3);
});

test("everyone answers in turn: removing the member who answers, or the next one, lets the rest go on", async (t) => {
  for (const remove of ["current", "next"] as const) {
    const s = setup(t);
    await s.manager.create({ name: "g", members: ["agent-a", "agent-b", "agent-c"], replyMode: "all" }, "0a1b2c3d");
    s.manager.post("0a1b2c3d", "大家怎么看？");
    await flush();
    assert.deepEqual(s.delivered.map((d) => d.agentId), ["agent-a"]);
    if (remove === "current") {
      // agent-a is answering when it leaves: agent-b answers next.
      await s.manager.update("0a1b2c3d", { name: "g", members: ["agent-b", "agent-c"], replyMode: "all" });
      await flush();
      assert.deepEqual(s.delivered.map((d) => d.agentId), ["agent-a", "agent-b"], `${remove}: the next member goes on`);
      s.manager.onSettled("0a1b2c3d", "agent-b", { aborted: false, text: "同意" });
    } else {
      // agent-b, next in line, leaves: after agent-a it is agent-c's turn.
      await s.manager.update("0a1b2c3d", { name: "g", members: ["agent-a", "agent-c"], replyMode: "all" });
      s.manager.onSettled("0a1b2c3d", "agent-a", { aborted: false, text: "我觉得可以" });
    }
    await flush();
    assert.equal(s.delivered.at(-1)?.agentId, "agent-c", `${remove}: the last member answers too`);
  }
});

test("an agent deleted mid-round leaves the line, and its queued requests go with it", async (t) => {
  const s = setup(t);
  await s.manager.create({ name: "g", members: ["agent-a", "agent-b", "agent-c"], replyMode: "all" }, "0a1b2c3d");
  s.manager.post("0a1b2c3d", "大家怎么看？");
  await flush();
  await s.manager.agentRemoved("agent-a");
  await flush();
  assert.deepEqual(s.delivered.map((d) => d.agentId), ["agent-a", "agent-b"]);
  assert.deepEqual(s.manager.summaries()[0].backlog ?? {}, {});
});

test("registry: at the run limit a member waits for a slot; stopping the group cancels the wait", async (t) => {
  const dir = temp(t);
  for (const [i, id] of ["agent-a", "agent-b", "agent-c", "agent-d"].entries()) {
    saveProfile(dir, { id, name: id, desktop: { mode: "none" }, createdAt: i + 1 });
  }
  const registry = new AgentRegistry({ stateDir: dir, homePath: dir, workspaceRoots: [dir], limits: { total: 2 * GiB, maxRunningAgents: 3, maxDesktops: 0 } });
  t.after(() => registry.shutdown());
  const messages: ServerMessage[] = [];
  const client: AgentClient = { send: (message) => { messages.push(message); } };
  registry.addClient(client);
  await registry.handle({ type: "create_group", requestId: "g", group: { name: "四人群", host: "agent-a", members: ["agent-a", "agent-b", "agent-c", "agent-d"], replyMode: "host", limits: { perRound: 6, depth: 4 } } }, client);
  const { groupId } = (messages.find((m) => m.type === "reply") as { data: { groupId: string } }).data;
  // Two members are running: with three slots, the last is kept for a private chat, so the next member waits.
  const fake = (id: string, status: string) => {
    const bridge = registry.get(memberInstanceId(groupId, id))!;
    Object.defineProperty(bridge, "processAlive", { get: () => status !== "stopped", configurable: true });
    Object.defineProperty(bridge, "status", { get: () => status, configurable: true });
    bridge.stopIfIdle = async () => {
      if (status !== "idle") return false;
      status = "stopped";
      return true;
    };
    return { set: (next: string) => { status = next; } };
  };
  const a = fake("agent-a", "running");
  fake("agent-b", "running");
  const c = fake("agent-c", "stopped");
  const admit = (id: string) => (registry as unknown as { admit(id: string): Promise<void> }).admit(id);
  const d = memberInstanceId(groupId, "agent-d");
  let admitted = false;
  const waiting = admit(d).then(() => { admitted = true; });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(admitted, false);
  assert.equal(registry.queued(d), true);
  assert.deepEqual(registry.groups.summaries()[0].queued, ["agent-d"]);
  // The user's private chat still starts.
  await admit("main");
  // A plain agent at the real limit gets the error at once.
  c.set("running");
  await assert.rejects(admit("main"), /最多同时运行 3 个/);
  c.set("stopped");

  // One member finishes: it goes idle, the waiting member stops it and starts.
  a.set("idle");
  (registry as unknown as { wakeWaiting(): void }).wakeWaiting();
  await waiting;
  assert.equal(admitted, true);
  assert.equal(registry.queued(d), false);

  // Waiting again, then the group is stopped: the wait ends with a cancellation, not an error.
  fake("agent-a", "running");
  const again = admit(d);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(registry.queued(d), true);
  await registry.handle({ type: "group_stop", groupId }, client);
  await assert.rejects(again, (error: Error) => error.name === "AdmitCancelled");
});

test("boundary in groups: at least confirm by default, each agent's own on request", async (t) => {
  assert.equal(memberBoundary({}, undefined), "confirm");
  assert.equal(memberBoundary({}, "off"), "confirm");
  assert.equal(memberBoundary({}, "strict"), "strict");
  assert.equal(memberBoundary({ boundary: "inherit" }, undefined), "off");
  assert.equal(memberBoundary({ boundary: "inherit" }, "strict"), "strict");
  assert.equal(memberBoundary({ boundary: "off" }, "strict"), "off");
  assert.equal(normalizeGroup({ name: "g", members: ["a"], boundary: "inherit" }, "0a1b2c3d").boundary, "inherit");
  assert.throws(() => normalizeGroup({ name: "g", members: ["a"], boundary: "loose" }, "0a1b2c3d"));

  // The default agent (no boundary of its own) works under confirm in a group.
  const dir = temp(t);
  const registry = new AgentRegistry({ stateDir: dir, homePath: dir, workspaceRoots: [dir], limits: { total: 2 * GiB, maxRunningAgents: 3, maxDesktops: 0 } });
  t.after(() => registry.shutdown());
  const messages: ServerMessage[] = [];
  const client: AgentClient = { send: (message) => { messages.push(message); } };
  await registry.handle({ type: "create_group", requestId: "g", group: { name: "g", members: ["main"], replyMode: "host", limits: { perRound: 6, depth: 4 } } }, client);
  const { groupId } = (messages.find((m) => m.type === "reply") as { data: { groupId: string } }).data;
  assert.equal(registry.get("main")!.profile.boundary, undefined);
  assert.equal(registry.get(memberInstanceId(groupId, "main"))!.profile.boundary, "confirm");
  await registry.handle({ type: "update_group", requestId: "u", groupId, group: { name: "g", members: ["main"], replyMode: "host", limits: { perRound: 6, depth: 4 }, boundary: "inherit" } }, client);
  assert.equal(registry.get(memberInstanceId(groupId, "main"))!.profile.boundary, undefined);
});

test("a user's message to a busy member waits for its own run; stopping drops what waits", async (t) => {
  const s = setup(t);
  await s.manager.create({ name: "g", members: ["agent-a", "agent-b"] }, "0a1b2c3d");
  s.manager.subscribe(s.client, "0a1b2c3d");
  s.manager.post("0a1b2c3d", "@研究员 第一件事");
  await flush();
  s.manager.post("0a1b2c3d", "@研究员 第二件事");
  s.manager.post("0a1b2c3d", "@研究员 第三件事");
  await flush();
  assert.deepEqual(s.delivered, [{ agentId: "agent-a", prompt: "@研究员 第一件事" }]);
  assert.deepEqual(s.manager.summaries()[0].backlog, { "agent-a": 2 });
  s.manager.sync("0a1b2c3d", "agent-a");
  s.manager.onSettled("0a1b2c3d", "agent-a", { aborted: false, text: "第一件做完了" });
  await flush();
  assert.deepEqual(s.delivered.at(-1), { agentId: "agent-a", prompt: "@研究员 第二件事" });
  // Its own answer isn't context for it; nothing else happened in between.
  assert.deepEqual(s.manager.sync("0a1b2c3d", "agent-a"), { ok: true });
  // Each request gets its own answer in the group.
  s.manager.onSettled("0a1b2c3d", "agent-a", { aborted: false, text: "第二件做完了" });
  await flush();
  assert.deepEqual(s.delivered.at(-1), { agentId: "agent-a", prompt: "@研究员 第三件事" });
  await s.manager.stop("0a1b2c3d");
  assert.deepEqual(s.manager.summaries()[0].backlog, {});
  assert.deepEqual(s.posted().filter((m) => m.from === "agent-a").map((m) => m.text), ["第一件做完了", "第二件做完了"]);
});

test("mentions in code and quotes don't count; a group can't have two members of the same name", async (t) => {
  const members = [{ id: "a", name: "研究员" }, { id: "b", name: "开发者" }, { id: "c", name: "Ann" }];
  const text = [
    "例子：",
    "```",
    "@开发者 这只是示例",
    "```",
    "> @Ann 之前说过的话",
    "用 `@研究员` 可以叫人。",
    "~~~js",
    "mention('@Ann')",
    "~~~",
    "真正的请求：@开发者 看一下",
  ].join("\n");
  assert.deepEqual(findMentions(text, members), ["b"]);
  assert.deepEqual(findMentions("```\n@开发者 没有结尾的代码块", members), []);
  assert.deepEqual(findMentions("> 引用 @Ann\n@研究员 你好", members), ["a"]);

  const s = setup(t);
  // "研究员" twice (an agent with the same name, different case-insensitive spelling for latin names too).
  AGENTS.push({ id: "agent-dup", name: "ann" });
  t.after(() => AGENTS.pop());
  await assert.rejects(s.manager.create({ name: "g", members: ["agent-c", "agent-dup"] }, "0a1b2c3d"), /两个成员都叫“ann”/);
  await s.manager.create({ name: "g", members: ["agent-a", "agent-c"] }, "0a1b2c3d");
  assert.equal(s.manager.nameClash("agent-a", "ANN")?.name, "g");
  assert.equal(s.manager.nameClash("agent-a", "新名字"), null);
  assert.equal(s.manager.nameClash("agent-b", "Ann"), null); // not a member
});

test("registry: renaming an agent to a name its group already has is refused", async (t) => {
  const dir = temp(t);
  saveProfile(dir, { id: "agent-a", name: "研究员", desktop: { mode: "none" }, createdAt: 1 });
  saveProfile(dir, { id: "agent-b", name: "开发者", desktop: { mode: "none" }, createdAt: 2 });
  const registry = new AgentRegistry({ stateDir: dir, homePath: dir, workspaceRoots: [dir], limits: { total: 2 * GiB, maxRunningAgents: 3, maxDesktops: 0 } });
  t.after(() => registry.shutdown());
  const messages: ServerMessage[] = [];
  const client: AgentClient = { send: (message) => { messages.push(message); } };
  await registry.handle({ type: "create_group", requestId: "g", group: { name: "发布", host: "agent-a", members: ["agent-a", "agent-b"], replyMode: "host", limits: { perRound: 6, depth: 4 } } }, client);
  await assert.rejects(
    registry.handle({ type: "update_agent", agentId: "agent-a", profile: { name: "开发者", desktop: { mode: "none" } } }, client),
    /群「发布」里已经有成员叫“开发者”/,
  );
  await registry.handle({ type: "update_agent", agentId: "agent-a", profile: { name: "调研员", desktop: { mode: "none" } } }, client);
  assert.equal(registry.get("agent-a")!.profile.name, "调研员");
});

test("budget: a round stops starting answers once its runs used the budget; each answer carries its usage", async (t) => {
  assert.deepEqual(normalizeGroup({ name: "g", members: ["a"], limits: { tokens: 0, cost: 0 } }, "0a1b2c3d").limits, { perRound: 6, depth: 4 });
  assert.deepEqual(normalizeGroup({ name: "g", members: ["a"], limits: { tokens: 50_000, cost: 0.5 } }, "0a1b2c3d").limits,
    { perRound: 6, depth: 4, tokens: 50_000, cost: 0.5 });
  for (const limits of [{ tokens: -1 }, { tokens: 1.5 }, { tokens: "1000" }, { cost: Number.NaN }, { cost: 10_001 }]) {
    assert.throws(() => normalizeGroup({ name: "g", members: ["a"], limits }, "0a1b2c3d"), JSON.stringify(limits));
  }

  const s = setup(t);
  await s.manager.create({ name: "g", members: ["agent-a", "agent-b", "agent-c"], limits: { perRound: 30, depth: 10, tokens: 100_000 } }, "0a1b2c3d");
  s.manager.subscribe(s.client, "0a1b2c3d");
  s.manager.post("0a1b2c3d", "@研究员 @Ann 开始");
  await flush();
  assert.equal(s.delivered.length, 2);
  s.manager.onSettled("0a1b2c3d", "agent-a", { aborted: false, text: "@开发者 1", usage: { tokens: 60_000, cost: 0.02 } });
  await flush();
  assert.equal(s.delivered.length, 3);
  assert.deepEqual(s.posted().at(-1)!.usage, { tokens: 60_000, cost: 0.02 });
  // Aborted runs count too; the round is now over budget: Ann's mention starts nothing.
  s.manager.onSettled("0a1b2c3d", "agent-b", { aborted: true, text: null, usage: { tokens: 30_000, cost: 0 } });
  s.manager.onSettled("0a1b2c3d", "agent-c", { aborted: false, text: "@研究员 2", usage: { tokens: 20_000, cost: 0 } });
  await flush();
  assert.equal(s.delivered.length, 3);
  const notices = s.posted().filter((m) => m.from === "system");
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /本轮已用 110\.0k tokens · US\$0\.020，达到每轮预算（100\.0k tokens）/);
  // Unknown or zero usage leaves the message without it.
  s.manager.post("0a1b2c3d", "@研究员 新的一轮");
  await flush();
  assert.equal(s.delivered.length, 4);
  s.manager.onSettled("0a1b2c3d", "agent-a", { aborted: false, text: "好", usage: null });
  assert.equal(s.posted().at(-1)!.usage, undefined);

  // A queued request of an over-budget round is dropped when the member is done.
  const q = setup(t);
  await q.manager.create({ name: "g", members: ["agent-a", "agent-b"], limits: { perRound: 30, depth: 10, cost: 0.1 } }, "0a1b2c3d");
  q.manager.subscribe(q.client, "0a1b2c3d");
  q.manager.post("0a1b2c3d", "@研究员 第一件");
  await flush();
  q.manager.post("0a1b2c3d", "@开发者 @研究员 第二件");
  await flush();
  assert.deepEqual(q.delivered.map((d) => d.agentId), ["agent-a", "agent-b"]);
  q.manager.onSettled("0a1b2c3d", "agent-b", { aborted: false, text: "做完", usage: { tokens: 10, cost: 0.2 } });
  q.manager.onSettled("0a1b2c3d", "agent-a", { aborted: false, text: "第一件做完了", usage: { tokens: 10, cost: 0.01 } });
  await flush();
  assert.deepEqual(q.delivered.map((d) => d.agentId), ["agent-a", "agent-b"]);
  assert.match(q.posted().at(-1)!.text, /达到每轮预算（US\$0\.1）/);
});

test("新话题: members stop and start over; only later messages reach them, also members added since", async (t) => {
  const s = setup(t);
  await s.manager.create({ name: "g", members: ["agent-a", "agent-b"] }, "0a1b2c3d");
  s.manager.subscribe(s.client, "0a1b2c3d");
  s.manager.post("0a1b2c3d", "旧话题");
  await flush();
  s.working.add("agent-a");
  await s.manager.newTopic("0a1b2c3d");
  assert.deepEqual(s.stopped, ["agent-a"]);
  assert.deepEqual(s.startedOver.sort(), ["agent-a", "agent-b"]);
  const divider = s.posted().at(-1)!;
  assert.equal(divider.topic, true);
  assert.match(divider.text, /新话题：成员的会话已重置.*群工作区和 NOTES\.md 都保留/);
  // The pending answer of the old topic posts nothing.
  s.manager.onSettled("0a1b2c3d", "agent-a", { aborted: true, text: null });
  assert.equal(s.posted().at(-1)!.seq, divider.seq);

  s.manager.post("0a1b2c3d", "@开发者 新问题");
  await flush();
  const sync = s.manager.sync("0a1b2c3d", "agent-b") as { content?: string };
  assert.equal(sync.content, undefined); // nothing before the user's own message, which comes as the prompt
  // A member added later doesn't get the old topic either.
  await s.manager.update("0a1b2c3d", { name: "g", members: ["agent-a", "agent-b", "agent-c"], replyMode: "host" });
  const late = s.manager.sync("0a1b2c3d", "agent-c") as { content?: string };
  assert.doesNotMatch(late.content ?? "", /旧话题/);
  assert.match(late.content ?? "", /新问题/);
  // The topic survives a restart and edits of the group.
  await s.manager.update("0a1b2c3d", { name: "g2", members: ["agent-a", "agent-b", "agent-c"], replyMode: "host" });
  const again = new GroupManager(new GroupStore(s.dir), (s.manager as unknown as { host: GroupHost }).host);
  assert.equal(again.get("0a1b2c3d")?.topicSince, divider.seq);
});

test("registry: 新话题 moves a member's sessions to the trash and resets its instance", async (t) => {
  const dir = temp(t);
  saveProfile(dir, { id: "agent-a", name: "研究员", desktop: { mode: "none" }, createdAt: 1 });
  const registry = new AgentRegistry({ stateDir: dir, homePath: dir, workspaceRoots: [dir], limits: { total: 2 * GiB, maxRunningAgents: 3, maxDesktops: 0 } });
  t.after(() => registry.shutdown());
  const messages: ServerMessage[] = [];
  const client: AgentClient = { send: (message) => { messages.push(message); } };
  registry.addClient(client);
  const reply = (requestId: string) => messages.find((m) => m.type === "reply" && m.requestId === requestId) as Extract<ServerMessage, { type: "reply" }>;
  await registry.handle({ type: "create_group", requestId: "g", group: { name: "g", members: ["agent-a"], replyMode: "host", limits: { perRound: 6, depth: 4 } } }, client);
  const { groupId } = reply("g").data as { groupId: string };
  const sessions = memberPaths(dir, groupId, "agent-a").sessionDir!;
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(sessions, "old.jsonl"), "{}\n");
  await registry.handle({ type: "group_new_topic", requestId: "n", groupId }, client);
  assert.deepEqual(reply("n"), { type: "reply", requestId: "n", data: {} });
  assert.ok(!fs.existsSync(sessions));
  const trashed = fs.readdirSync(path.join(dir, "trash")).find((name) => name.startsWith(`group-${groupId}-agent-a-sessions-`));
  assert.ok(trashed && fs.existsSync(path.join(dir, "trash", trashed, "old.jsonl")));
  assert.equal(registry.get(memberInstanceId(groupId, "agent-a"))!.summary().status, "stopped");
  assert.ok(parseClientMessage(JSON.stringify({ type: "group_new_topic", requestId: "x", groupId })));
  assert.equal(parseClientMessage(JSON.stringify({ type: "group_new_topic", groupId })), null);
});

test("registry: a group from a template creates its new agents in the same step; the host must be chosen", async (t) => {
  const dir = temp(t);
  saveProfile(dir, { id: "agent-a", name: "研究员", desktop: { mode: "none" }, createdAt: 1 });
  const registry = new AgentRegistry({ stateDir: dir, homePath: dir, workspaceRoots: [dir], limits: { total: 2 * GiB, maxRunningAgents: 3, maxDesktops: 0 } });
  t.after(() => registry.shutdown());
  const messages: ServerMessage[] = [];
  const client: AgentClient = { send: (message) => { messages.push(message); } };
  registry.addClient(client);
  const reply = (requestId: string) => messages.find((m) => m.type === "reply" && m.requestId === requestId) as Extract<ServerMessage, { type: "reply" }>;
  const base = { replyMode: "host", limits: { perRound: 6, depth: 4 } } as const;
  const agentCount = () => (registry as unknown as { agentBridges(): unknown[] }).agentBridges().length;
  const before = agentCount();

  // Several members, no host: refused before anything is created.
  await registry.handle({ type: "create_group", requestId: "n", group: { ...base, name: "g", members: ["agent-a", "+0"] }, newMembers: [{ name: "写手" }] }, client);
  assert.match(reply("n").error!, /请选择主持人/);
  assert.equal(agentCount(), before);

  const template = GROUP_TEMPLATES.find((item) => item.id === "research-writing")!;
  const newMembers = template.members.map((profile, index) => (index === 0 ? { ...profile, name: "研究员 2" } : profile));
  await registry.handle({
    type: "create_group",
    requestId: "g",
    group: { ...base, name: template.name, goal: template.goal, members: ["agent-a", ...newMembers.map((_, i) => newMemberId(i))], host: newMemberId(0) },
    newMembers,
  }, client);
  const { groupId, agentIds } = reply("g").data as { groupId: string; agentIds: string[] };
  assert.equal(agentIds.length, 3);
  const group = registry.groups.get(groupId)!;
  assert.deepEqual(group.members, ["agent-a", ...agentIds]);
  assert.equal(group.host, agentIds[0]);
  assert.deepEqual(agentIds.map((id) => registry.get(id)!.profile.name), ["研究员 2", "写手", "审校"]);
  assert.deepEqual(registry.get(agentIds[2])!.profile.tools, { preset: "readonly" });
  assert.equal(agentCount(), before + 3);

  // A group that can't be created takes its new agents (and their workspaces) back.
  const workspaces = registry.workspaces.list().length;
  await registry.handle({
    type: "create_group",
    requestId: "dup",
    group: { ...base, name: "重名", members: ["+0", "+1"], host: "+0" },
    newMembers: [{ name: "同名" }, { name: "同名" }],
  }, client);
  assert.match(reply("dup").error!, /同名/);
  assert.equal(agentCount(), before + 3);
  assert.equal(registry.workspaces.list().length, workspaces);

  assert.equal(parseClientMessage(JSON.stringify({ type: "create_group", requestId: "x", group: {}, newMembers: "x" })), null);
  assert.equal(parseClientMessage(JSON.stringify({ type: "create_group", requestId: "x", group: {}, newMembers: Array(13).fill({}) })), null);
  // Template members are valid profiles with names that differ.
  for (const item of GROUP_TEMPLATES) {
    assert.equal(new Set(item.members.map((member) => member.name)).size, item.members.length, item.id);
    assert.ok(item.replyMode !== "host" || item.host !== undefined, item.id);
    for (const member of item.members) normalizeProfile(member, "x");
  }
});
