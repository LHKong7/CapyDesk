import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import type { AgentClient } from "../lib/agent/bridge";
import { saveProfile } from "../lib/agent/profile-store";
import type { AgentMeta, LaterChange, ServerMessage } from "../lib/agent/protocol";
import { AgentRegistry } from "../lib/agent/registry";
import { versionsAvailable, WorkspaceVersions, type VersionInfo } from "../lib/workspace/versions";

const GiB = 1024 ** 3;
const skip = !versionsAvailable() && "needs git";

function temp(t: TestContext) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-versions-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const read = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null);

test("versions: a run's files, history, restore, and undo (which can itself be undone)", { skip }, async (t) => {
  const dir = temp(t);
  const root = path.join(dir, "ws");
  fs.mkdirSync(path.join(root, "node_modules"), { recursive: true });
  fs.writeFileSync(path.join(root, "a.md"), "a1");
  fs.writeFileSync(path.join(root, "gone.md"), "keep me");
  fs.writeFileSync(path.join(root, ".gitignore"), "*.log\n");
  fs.writeFileSync(path.join(root, "x.log"), "log");
  fs.writeFileSync(path.join(root, "node_modules", "m.js"), "m");
  // The user's own repository stays untouched.
  spawnSync("git", ["init", "-q", root]);
  const versions = new WorkspaceVersions((id) => path.join(dir, "records", id));
  const scope = { id: "ws-1", root };

  // Before a run: the history starts with the current files.
  await versions.ensure(scope);
  fs.writeFileSync(path.join(root, "a.md"), "a2");
  fs.writeFileSync(path.join(root, "new.md"), "new");
  fs.rmSync(path.join(root, "gone.md"));
  const run = (await versions.snapshot(scope, ["a.md", "new.md", "gone.md"], { author: "研究员", message: "写报告", kind: "run" }))!;
  assert.deepEqual(run.files.map((file) => `${file.status} ${file.path}`).sort(), ["A new.md", "D gone.md", "M a.md"]);
  assert.equal(run.author, "研究员");
  assert.equal(run.kind, "run");
  const all = await versions.list(scope);
  assert.deepEqual(all.map((version) => version.kind), ["run", "base"]);
  // .gitignore, node_modules and the user's .git stay out.
  assert.deepEqual(all[1].files.map((file) => file.path).sort(), [".gitignore", "a.md", "gone.md"]);
  assert.ok(fs.existsSync(path.join(root, ".git", "HEAD")));
  assert.equal(spawnSync("git", ["-C", root, "log", "--oneline"], { encoding: "utf8" }).stdout.trim(), "");

  // Nothing changed: no version.
  assert.equal(await versions.snapshot(scope, ["a.md"], { author: "x", message: "x", kind: "run" }), null);

  // A file's history and its content in an old version.
  assert.deepEqual((await versions.list(scope, { path: "a.md" })).map((version) => version.kind), ["run", "base"]);
  assert.equal((await versions.read(scope, "a.md", all[1].commit))?.toString(), "a1");
  assert.equal(await versions.read(scope, "new.md", all[1].commit), null);

  // Someone changes a.md later; undoing the run restores all three files as before it.
  fs.writeFileSync(path.join(root, "a.md"), "a3");
  const undo = (await versions.undo(scope, run.commit, "用户"))!;
  assert.equal(undo.kind, "undo");
  assert.equal(undo.message, "撤销：写报告");
  assert.equal(read(path.join(root, "a.md")), "a1");
  assert.equal(read(path.join(root, "new.md")), null);
  assert.equal(read(path.join(root, "gone.md")), "keep me");
  // The state before the undo was kept, so the undo can be undone.
  const history = await versions.list(scope);
  assert.deepEqual(history.map((version) => version.kind).slice(0, 2), ["undo", "user"]);
  await versions.undo(scope, undo.commit, "用户");
  assert.equal(read(path.join(root, "a.md")), "a3");
  assert.equal(read(path.join(root, "new.md")), "new");
  assert.equal(read(path.join(root, "gone.md")), null);

  // Restore one file to an old version.
  const restored = (await versions.restoreFile(scope, "a.md", all[1].commit, "用户"))!;
  assert.equal(restored.kind, "restore");
  assert.equal(read(path.join(root, "a.md")), "a1");
  await assert.rejects(versions.undo(scope, history.at(-1)!.commit, "用户"), /初始版本/);
  await assert.rejects(versions.read(scope, "a.md", "not-a-commit"), /版本无效/);
});

test("versions: files over 10 MiB are left out", { skip }, async (t) => {
  const dir = temp(t);
  const root = path.join(dir, "ws");
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "small.txt"), "s");
  const versions = new WorkspaceVersions((id) => path.join(dir, "records", id));
  const scope = { id: "ws-1", root };
  await versions.snapshot(scope, "all", { author: "x", message: "x", kind: "user" });
  fs.writeFileSync(path.join(root, "big.bin"), Buffer.alloc(11 * 1024 * 1024));
  fs.writeFileSync(path.join(root, "small.txt"), "s2");
  const version = (await versions.snapshot(scope, ["big.bin", "small.txt"], { author: "x", message: "y", kind: "run" }))!;
  assert.deepEqual(version.files.map((file) => file.path), ["small.txt"]);
});

test("registry: an agent's run becomes a version it can undo from the chat; panel changes are versions too", { skip }, async (t) => {
  const dir = temp(t);
  saveProfile(dir, { id: "agent-a", name: "研究员", desktop: { mode: "none" }, createdAt: 1 });
  const registry = new AgentRegistry({ stateDir: dir, homePath: dir, workspaceRoots: [dir], limits: { total: 2 * GiB, maxRunningAgents: 3, maxDesktops: 0 } });
  t.after(() => registry.shutdown());
  const messages: ServerMessage[] = [];
  const client: AgentClient = { send: (message) => { messages.push(message); } };
  registry.addClient(client);
  const reply = (requestId: string) => messages.find((m) => m.type === "reply" && m.requestId === requestId) as Extract<ServerMessage, { type: "reply" }>;
  const listed = messages.find((m) => m.type === "workspaces") as Extract<ServerMessage, { type: "workspaces" }>;
  assert.equal(listed.versions, true);

  const { id: workspaceId } = await registry.workspaces.create({ name: "报告" });
  const root = registry.workspaces.root(workspaceId);
  await registry.handle({ type: "update_agent", agentId: "agent-a", profile: { name: "研究员", desktop: { mode: "none" }, workspaces: { primary: workspaceId } } }, client);
  await registry.handle({ type: "upload_file", requestId: "u", workspaceId, path: "", name: "brief.md", data: Buffer.from("v1").toString("base64") }, client);

  // A run: the agent's extension reports what it changed; the run's end records a version.
  const internals = registry as unknown as {
    activity: { beginRun(id: string): void };
    serverRequest(id: string, r: unknown): Promise<unknown>;
    snapshotRun(id: string): Promise<void>;
  };
  internals.activity.beginRun("agent-a");
  fs.writeFileSync(path.join(root, "brief.md"), "v2 by agent");
  fs.writeFileSync(path.join(root, "notes.md"), "notes");
  await internals.serverRequest("agent-a", { op: "files_changed", paths: [path.join(root, "brief.md"), path.join(root, "notes.md")], tool: "write" });
  await internals.snapshotRun("agent-a");
  const lastRun = (registry.get("agent-a") as unknown as { meta: AgentMeta }).meta.lastRun!;
  assert.deepEqual(lastRun.changes.map((change) => [change.workspaceId, change.files.sort()]), [[workspaceId, ["brief.md", "notes.md"]]]);

  await registry.handle({ type: "file_history", requestId: "h", workspaceId }, client);
  const versions = (reply("h").data as { versions: VersionInfo[] }).versions;
  assert.deepEqual(versions.map((version) => [version.kind, version.author]), [["run", "研究员"], ["user", "用户"], ["base", "anywhere"]]);
  await registry.handle({ type: "read_version", requestId: "r", workspaceId, path: "brief.md", commit: versions[1].commit }, client);
  assert.equal((reply("r").data as { text: string }).text, "v1");

  // Nothing changed since the run: undoing needs no confirmation.
  await registry.handle({ type: "undo_check", requestId: "c0", workspaceId, commit: lastRun.changes[0].commit }, client);
  assert.deepEqual(reply("c0").data, { later: [] });
  // The user edits notes.md in the file panel (a version of its own) and brief.md is changed outside any record.
  await registry.handle({ type: "upload_file", requestId: "u2", workspaceId, path: "", name: "notes.md", data: Buffer.from("user notes").toString("base64"), overwrite: true }, client);
  assert.equal(reply("u2").error, undefined);
  fs.writeFileSync(path.join(root, "brief.md"), "v3 by someone");
  await registry.handle({ type: "undo_check", requestId: "c1", workspaceId, commit: lastRun.changes[0].commit }, client);
  const later = (reply("c1").data as { later: LaterChange[] }).later;
  assert.deepEqual(later.map((item) => [item.path, item.by]).sort(), [["brief.md", ["未记录的修改"]], ["notes.md", ["你"]]]);
  fs.writeFileSync(path.join(root, "brief.md"), "v2 by agent");

  // "撤销这一轮的修改"
  await registry.handle({ type: "undo_run", requestId: "x", workspaceId, commit: lastRun.changes[0].commit }, client);
  assert.equal(reply("x").error, undefined);
  assert.equal(read(path.join(root, "brief.md")), "v1");
  assert.equal(read(path.join(root, "notes.md")), null);
  await registry.handle({ type: "restore_file", requestId: "rf", workspaceId, path: "../x", commit: versions[1].commit }, client);
  assert.equal(reply("rf").error, "路径无效。");
});

test("versions: old versions are dropped after the retention, commit ids stay, the newest few always stay", { skip }, async (t) => {
  const dir = temp(t);
  const root = path.join(dir, "ws");
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "a.md"), "v0");
  let now = Date.now();
  const versions = new WorkspaceVersions((id) => path.join(dir, "records", id), () => {}, { now: () => now, minVersions: 2 });
  const scope = { id: "ws-1", root, keepDays: 30 };
  await versions.ensure(scope);
  const made: VersionInfo[] = [];
  for (let i = 1; i <= 5; i++) {
    fs.writeFileSync(path.join(root, "a.md"), `v${i}${"x".repeat(200_000)}`);
    made.push((await versions.snapshot(scope, ["a.md"], { author: "研究员", message: `第 ${i} 轮`, kind: "run" }))!);
  }
  assert.equal((await versions.list(scope)).length, 6);
  const before = versions.size("ws-1")!;
  assert.ok(before > 0);
  assert.equal(versions.size("nope"), null);

  // Within the retention nothing goes; 31 days later all but the newest two (and the base they undo to) do.
  assert.equal(await versions.prune(scope, { force: true }), 0);
  now += 31 * 24 * 60 * 60 * 1000;
  assert.equal(await versions.prune({ ...scope, keepDays: 0 }, { force: true }), 0);
  assert.equal(await versions.prune(scope, { force: true }), 3);
  const kept = await versions.list(scope);
  assert.deepEqual(kept.map((version) => version.commit), [made[4].commit, made[3].commit, made[2].commit]);
  assert.ok(versions.size("ws-1")! < before);
  // Commit ids are unchanged: the newest run can still be undone; the boundary can't.
  assert.equal((await versions.read(scope, "a.md", made[2].commit))?.toString().slice(0, 2), "v3");
  await versions.undo(scope, made[4].commit, "用户");
  assert.equal(fs.readFileSync(path.join(root, "a.md"), "utf8").slice(0, 2), "v4");
  await assert.rejects(versions.undo(scope, made[2].commit, "用户"), /按保留期限清理/);
  // Later snapshots keep working; pruning again right away is a no-op (once a day).
  fs.writeFileSync(path.join(root, "b.md"), "b");
  assert.ok(await versions.snapshot(scope, ["b.md"], { author: "研究员", message: "再一轮", kind: "run" }));
  assert.equal(await versions.prune(scope), 0);
});
