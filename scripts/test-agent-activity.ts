import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { AgentTerminal } from "../capyspark/terminal";
import type { AgentClient } from "../lib/agent/bridge";
import { saveProfile } from "../lib/agent/profile-store";
import type { ServerMessage } from "../lib/agent/protocol";
import { AgentRegistry } from "../lib/agent/registry";
import { memberInstanceId } from "../lib/group/group-config";
import { actorName, WorkspaceActivity } from "../lib/workspace/activity";
import type { DirListing } from "../lib/workspace/files";

const GiB = 1024 ** 3;

function temp(t: TestContext) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-activity-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const A = { kind: "agent" as const, id: "agent-a", name: "研究员" };
const B = { kind: "agent" as const, id: "agent-b", name: "开发者", group: "发布准备" };

test("activity: newest change per file, per folder, and back from disk", (t) => {
  const dir = temp(t);
  const activity = new WorkspaceActivity((id) => path.join(dir, id));
  activity.record("ws-1", ["a.md", "src/x.ts"], A, "write", 100);
  activity.record("ws-1", ["src/y.ts"], B, "bash", 200);
  activity.record("ws-1", ["a.md"], { kind: "user" }, "upload", 300);
  assert.equal(activity.last("ws-1", "a.md")?.by.kind, "user");
  const root = activity.inFolder("ws-1", "");
  assert.deepEqual([...root.entries()].map(([name, change]) => [name, change.at]).sort(), [["a.md", 300], ["src", 200]]);
  assert.deepEqual([...activity.inFolder("ws-1", "src").keys()].sort(), ["x.ts", "y.ts"]);
  const again = new WorkspaceActivity((id) => path.join(dir, id));
  assert.equal(again.last("ws-1", "src/y.ts")?.tool, "bash");
  assert.equal(actorName(B), "开发者（群「发布准备」）");
  assert.equal(actorName({ kind: "user" }), "用户");
});

test("read before write: overwriting what someone else changed since your read is refused", (t) => {
  const activity = new WorkspaceActivity((id) => path.join(temp(t), id));
  // Never read: fine (pi's edit already requires the exact old text).
  activity.record("ws", ["f.md"], B, "write", 100);
  assert.equal(activity.checkWrite("agent-a", A, "ws", "f.md"), null);
  // Read, then someone else changed it: refused.
  activity.noteRead("agent-a", "ws", "f.md");
  assert.equal(activity.checkWrite("agent-a", A, "ws", "f.md"), null);
  activity.record("ws", ["f.md"], B, "edit", 300);
  assert.equal(activity.checkWrite("agent-a", A, "ws", "f.md")?.by, B);
  // Reading again clears it; its own change never counts against it.
  activity.noteRead("agent-a", "ws", "f.md");
  assert.equal(activity.checkWrite("agent-a", A, "ws", "f.md"), null);
  activity.record("ws", ["f.md"], A, "write", 500);
  assert.equal(activity.checkWrite("agent-a", A, "ws", "f.md"), null);
  // The user's file panel counts as someone else.
  activity.record("ws", ["f.md"], { kind: "user" }, "upload", 600);
  assert.equal(activity.checkWrite("agent-a", A, "ws", "f.md")?.by.kind, "user");
});

test("activity forgets deleted readers and workspaces, and keeps the most recently read files", (t) => {
  const activity = new WorkspaceActivity((id) => path.join(temp(t), id));
  const state = activity as unknown as { reads: Map<string, Map<string, number>>; runs: Map<string, unknown>; latest: Map<string, unknown> };
  activity.noteRead("agent-a", "ws", "f.md");
  activity.noteRead("agent-b", "other", "g.md");
  activity.beginRun("agent-a");
  activity.forgetReader("agent-a");
  assert.ok(!state.reads.has("agent-a") && !state.runs.has("agent-a"), "a deleted agent's reads and run go");
  activity.record("other", ["g.md"], A, "write", 100);
  activity.forget("other");
  assert.ok(!state.latest.has("other") && !state.reads.has("agent-b"), "a deleted workspace's records go, and a reader left with nothing");

  // Reading a file again makes it the newest read: the oldest read is the one dropped at the limit.
  for (let i = 0; i < 20_000; i++) activity.noteRead("agent-c", "ws", `file-${i}`);
  activity.noteRead("agent-c", "ws", "file-0");
  activity.noteRead("agent-c", "ws", "one-more");
  const reads = state.reads.get("agent-c")!;
  assert.equal(reads.size, 20_000);
  assert.ok(reads.has("ws\0file-0") && !reads.has("ws\0file-1"));
});

test("registry: two agents write the same file; the later one must read again first", async (t) => {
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
  const group = registry.groups.get(groupId)!;
  const root = registry.workspaces.root(group.workspace!);
  const file = path.join(root, "plan.md");
  const ask = (agentId: string, request: unknown) =>
    (registry as unknown as { serverRequest(id: string, r: unknown): Promise<unknown> }).serverRequest(memberInstanceId(groupId, agentId), request);

  // A reads the plan; B rewrites it; A's overwrite is refused until it reads again.
  assert.deepEqual(await ask("agent-a", { op: "file_read", path: file }), { ok: true });
  assert.deepEqual(await ask("agent-b", { op: "files_changed", paths: [file, "/etc/passwd"], tool: "write" }), { ok: true });
  const stale = await ask("agent-a", { op: "check_write", path: file }) as { stale?: { by: string } };
  assert.equal(stale.stale?.by, "开发者（群「发布准备」）");
  assert.deepEqual(await ask("agent-b", { op: "check_write", path: file }), { ok: true });
  await ask("agent-a", { op: "file_read", path: file });
  assert.deepEqual(await ask("agent-a", { op: "check_write", path: file }), { ok: true });
  assert.ok(messages.some((m) => m.type === "files_changed" && m.workspaceId === group.workspace && m.paths.includes("plan.md")));

  // The file panel shows who changed what; the user's upload is recorded too.
  await registry.handle({ type: "upload_file", requestId: "u", workspaceId: group.workspace!, path: "", name: "brief.md", data: Buffer.from("x").toString("base64") }, client);
  await registry.handle({ type: "list_dir", requestId: "l", workspaceId: group.workspace!, path: "" }, client);
  const entries = (reply("l").data as DirListing).entries;
  assert.deepEqual(entries.find((entry) => entry.name === "brief.md")?.change?.by, { kind: "user" });
  // plan.md was reported changed without existing on disk: nothing to show for it.
  assert.equal(entries.some((entry) => entry.name === "plan.md"), false);
  fs.writeFileSync(file, "plan");
  await registry.handle({ type: "list_dir", requestId: "l2", workspaceId: group.workspace!, path: "" }, client);
  assert.deepEqual((reply("l2").data as DirListing).entries.find((entry) => entry.name === "plan.md")?.change?.by,
    { kind: "agent", id: "agent-b", name: "开发者", group: "发布准备" });
  // Paths outside every workspace are ignored.
  assert.equal(registry.activity.last(group.workspace!, "../../etc/passwd"), undefined);
});

const canRun = spawnSync("tmux", ["-V"]).status === 0;

test("the Agent Terminal reports the files a command changed in the watched folders", { skip: !canRun && "needs tmux" }, async (t) => {
  const dir = temp(t);
  const work = path.join(dir, "work");
  fs.mkdirSync(path.join(work, "node_modules"), { recursive: true });
  fs.writeFileSync(path.join(work, "old.txt"), "old");
  fs.writeFileSync(path.join(work, "doomed.txt"), "doomed");
  const socket = `anywhere-test-${process.pid}-w`;
  t.after(() => spawnSync("tmux", ["-L", socket, "kill-server"]));
  const changed: string[][] = [];
  const terminal = new AgentTerminal(path.join(dir, "jobs"), path.join(import.meta.dirname, "..", "capyspark", "terminal-runner.sh"), {
    socket, window: false, watch: [work], onChanged: (files) => changed.push(files),
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  await terminal.operations().exec("echo a > new.txt && mkdir -p src && echo b > src/b.ts && echo c > node_modules/c.js && rm doomed.txt", work, { onData: () => {}, timeout: 20 } as never);
  // Changed, created and deleted files; not node_modules, not the untouched one.
  assert.deepEqual(changed.flat().sort(), [path.join(work, "doomed.txt"), path.join(work, "new.txt"), path.join(work, "src", "b.ts")]);
});
