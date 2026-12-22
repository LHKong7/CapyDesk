import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { needsRestart, normalizeProfile } from "../lib/agent/agent-config";
import { parseClientMessage } from "../lib/agent/agent-ws";
import type { AgentClient } from "../lib/agent/bridge";
import { readProfile, saveProfile } from "../lib/agent/profile-store";
import type { ServerMessage } from "../lib/agent/protocol";
import { AgentRegistry } from "../lib/agent/registry";
import { onlyHome, workspaceGuide } from "../capyspark/workspace-guide";
import { splitAttachments, withAttachments } from "../lib/agent/attachments";
import { createDocx, createXlsx } from "../lib/document/index";
import { deletePath, downloadFile, listDir, makeDir, movePath, previewOf, readFile, uploadFile, type FileScope } from "../lib/workspace/files";
import { WorkspaceManager } from "../lib/workspace/manager";
import { isWithin, realpathDeep, resolveInside, resolveToolPath } from "../lib/workspace/paths";
import { workspaceRelativePath, type WorkspaceSummary } from "../lib/workspace/workspace-config";

const GiB = 1024 ** 3;

function temp(t: TestContext, prefix = "capydesk-ws-") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A state directory and a "home" next to it with a project folder. */
function setup(t: TestContext) {
  const base = temp(t);
  const stateDir = path.join(base, "home", "project", ".capydesk");
  const home = path.join(base, "home");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(path.join(home, "repo"), { recursive: true });
  fs.mkdirSync(path.join(base, "outside"), { recursive: true });
  return { base, stateDir, home };
}

test("relative paths from the browser cannot leave the workspace", () => {
  assert.deepEqual(workspaceRelativePath(""), []);
  assert.deepEqual(workspaceRelativePath("a/./b/"), ["a", "b"]);
  for (const bad of ["/etc", "../x", "a/../../b", "a\\b", "a\0b", 3, null]) assert.equal(workspaceRelativePath(bad), null, String(bad));
});

test("real paths: missing files, symlinks out of the root, dangling links", (t) => {
  const dir = temp(t);
  const root = path.join(dir, "root");
  fs.mkdirSync(path.join(root, "sub"), { recursive: true });
  fs.mkdirSync(path.join(dir, "secret"));
  fs.symlinkSync(path.join(dir, "secret"), path.join(root, "escape"));
  fs.symlinkSync(path.join(dir, "secret", "new.txt"), path.join(root, "dangling"));
  assert.equal(realpathDeep(path.join(root, "sub", "new", "file.txt")), path.join(root, "sub", "new", "file.txt"));
  assert.equal(realpathDeep(path.join(root, "escape", "x")), path.join(dir, "secret", "x"));
  assert.equal(realpathDeep(path.join(root, "dangling")), path.join(dir, "secret", "new.txt"));
  assert.equal(resolveInside(root, ["sub", "a.txt"]), path.join(root, "sub", "a.txt"));
  assert.throws(() => resolveInside(root, ["escape", "x"]), /不在这个工作区/);
  assert.throws(() => resolveInside(root, ["dangling"]), /不在这个工作区/);
  assert.ok(isWithin("/a/b", "/a/b") && isWithin("/a/b", "/a/b/c") && !isWithin("/a/b", "/a/bc"));
  assert.equal(resolveToolPath("~/x", "/w", "/home/me"), "/home/me/x");
  assert.equal(resolveToolPath("@src/a.ts", "/w"), "/w/@src/a.ts", "as written");
  assert.equal(resolveToolPath("file:///w/a%20b.txt", "/"), "/w/a b.txt");
  assert.equal(resolveToolPath("../b", "/w/a"), "/w/b");
});

test("workspace manager: managed, attached within the roots, the built-in home", (t) => {
  const { base, stateDir, home } = setup(t);
  const manager = new WorkspaceManager({ stateDir, roots: [home], homePath: home });
  assert.deepEqual(manager.list().map((w) => [w.id, w.name, w.path]), [["home", "主目录", home]]);

  const managed = manager.create({ name: "  报告 " });
  assert.equal(managed.kind, "managed");
  assert.equal(managed.name, "报告");
  assert.ok(fs.statSync(managed.path).isDirectory());
  assert.equal(managed.snapshots, true);

  const attached = manager.attach({ path: path.join(home, "repo") });
  assert.equal(attached.name, "repo");
  assert.equal(attached.snapshots, false);
  assert.throws(() => manager.attach({ path: path.join(home, "repo") }), /已经是工作区/);
  assert.throws(() => manager.attach({ path: path.join(base, "outside") }), /只能关联/);
  assert.throws(() => manager.attach({ path: stateDir }), /状态目录/);
  assert.throws(() => manager.attach({ path: "/" }), /根目录/);
  assert.throws(() => manager.attach({ path: "/etc" }), /系统目录/);
  assert.throws(() => manager.attach({ path: "relative" }), /绝对路径/);
  assert.throws(() => manager.attach({ path: path.join(home, "missing") }), /不存在/);
  assert.throws(() => manager.update("home", { name: "x" }), /不能修改/);
  assert.throws(() => manager.delete("home"), /不能删除/);

  // Reloaded from disk.
  const again = new WorkspaceManager({ stateDir, roots: [home], homePath: home });
  assert.deepEqual(again.list().map((w) => w.id), ["home", managed.id, attached.id]);
  assert.equal(again.update(attached.id, { name: "代码", snapshots: true }).name, "代码");

  // Browsing for a folder to attach stays under the roots and hides the state directory.
  assert.deepEqual(again.browse().entries.map((e) => e.path), [home]);
  assert.deepEqual(again.browse(home).entries.map((e) => e.name), ["project", "repo"]);
  assert.deepEqual(again.browse(path.join(home, "project")).entries, []);
  assert.throws(() => again.browse(path.join(base, "outside")), /不在允许/);

  // A managed workspace's files go to the trash; an attached directory is left alone.
  fs.writeFileSync(path.join(managed.path, "a.txt"), "x");
  const trashed = again.delete(managed.id)!;
  assert.ok(fs.existsSync(path.join(trashed, "files", "a.txt")));
  again.delete(attached.id);
  assert.ok(fs.existsSync(path.join(home, "repo")));
  assert.deepEqual(again.list().map((w) => w.id), ["home"]);

  // An agent's old working directory is adopted, even outside the roots.
  const adopted = again.adopt(path.join(base, "outside"), "outside")!;
  assert.equal(adopted.path, path.join(base, "outside"));
  assert.equal(again.adopt(path.join(base, "outside"), "again")!.id, adopted.id);
  assert.equal(again.adopt(home, "home")!.id, "home");
  assert.equal(again.adopt(path.join(base, "missing"), "x"), null);

  // What pi starts with: the primary workspace first, missing ones skipped.
  const launch = again.launch(adopted.id, [{ id: "home", access: "read" }, { id: "ws-00000000", access: "write" }]);
  assert.deepEqual(launch.map((w) => [w.id, w.access, w.primary ?? false]), [[adopted.id, "write", true], ["home", "read", false]]);
  assert.deepEqual(again.launch("ws-00000000").map((w) => w.id), ["home"]);
  assert.deepEqual(again.locate(path.join(base, "outside", "x", "y.txt")), { workspace: again.get(adopted.id), relative: "x/y.txt" });
});

test("file panel: list, read, upload, folders, rename, delete; never the state directory", (t) => {
  const { stateDir, home } = setup(t);
  fs.writeFileSync(path.join(stateDir, "agent.json"), "{}");
  const scope: FileScope = { root: home, stateDir, trashDir: path.join(stateDir, "workspaces", "home", "trash") };
  fs.writeFileSync(path.join(home, "b.txt"), "hello");
  fs.writeFileSync(path.join(home, "NOTES.md"), "# notes");
  fs.writeFileSync(path.join(home, "bin.dat"), Buffer.from([1, 0, 2]));
  fs.symlinkSync("/etc", path.join(home, "etc-link"));

  const root = listDir(scope, "");
  assert.deepEqual(root.entries.map((e) => [e.name, e.type]), [
    ["NOTES.md", "file"], ["project", "dir"], ["repo", "dir"], ["b.txt", "file"], ["bin.dat", "file"], ["etc-link", "link"],
  ]);
  // The state directory inside the project folder is not listed, and can't be opened.
  assert.deepEqual(listDir(scope, "project").entries, []);
  assert.throws(() => listDir(scope, "project/.capydesk"), /不能在文件面板/);
  assert.throws(() => readFile(scope, "project/.capydesk/agent.json"), /不能在文件面板/);
  assert.throws(() => readFile(scope, "etc-link/hostname"), /不在这个工作区/);
  assert.throws(() => readFile(scope, "../x"), /路径无效/);

  assert.deepEqual(readFile(scope, "b.txt"), { path: "b.txt", kind: "text", text: "hello", size: 5, truncated: false, mtime: fs.statSync(path.join(home, "b.txt")).mtimeMs });
  assert.equal(readFile(scope, "bin.dat").kind, "binary");

  const data = Buffer.from("uploaded").toString("base64");
  assert.equal(uploadFile(scope, "repo", "u.txt", data), "repo/u.txt");
  assert.equal(fs.readFileSync(path.join(home, "repo", "u.txt"), "utf8"), "uploaded");
  assert.throws(() => uploadFile(scope, "repo", "u.txt", data), /已有同名文件/);
  uploadFile(scope, "repo", "u.txt", Buffer.from("v2").toString("base64"), { overwrite: true });
  assert.equal(fs.readFileSync(path.join(home, "repo", "u.txt"), "utf8"), "v2");
  assert.throws(() => uploadFile(scope, "repo", "../x", data), /文件名无效/);
  assert.throws(() => uploadFile(scope, "repo", "x", "not base64!"), /内容无效/);

  assert.equal(makeDir(scope, "repo", "docs"), "repo/docs");
  assert.throws(() => makeDir(scope, "repo", "docs"), /已有同名/);
  assert.equal(movePath(scope, "repo/u.txt", "repo/docs/u.txt"), "repo/docs/u.txt");
  assert.throws(() => movePath(scope, "repo", "repo/docs/inner"), /自己里面/);
  assert.throws(() => movePath(scope, "b.txt", "NOTES.md"), /已有同名/);
  // Renaming a symlink renames the link, even though it points outside.
  assert.equal(movePath(scope, "etc-link", "etc2"), "etc2");
  assert.equal(fs.readlinkSync(path.join(home, "etc2")), "/etc");

  const trashed = deletePath(scope, "repo/docs");
  assert.ok(fs.existsSync(path.join(trashed, "u.txt")));
  assert.ok(!fs.existsSync(path.join(home, "repo", "docs")));
  deletePath(scope, "etc2");
  assert.ok(fs.existsSync("/etc/hostname") || fs.existsSync("/etc"));
  assert.throws(() => deletePath(scope, ""), /根目录/);
});

test("profiles: workspaces are validated and changing them restarts pi", () => {
  const profile = normalizeProfile({
    name: "a",
    cwd: "/old",
    workspaces: { primary: "ws-1", extra: [{ id: "home", access: "read" }, { id: "ws-1", access: "write" }, { id: "home", access: "write" }] },
  }, "a");
  assert.deepEqual(profile, { id: "a", name: "a", workspaces: { primary: "ws-1", extra: [{ id: "home", access: "read" }] } });
  for (const workspaces of [{ primary: "../x" }, { primary: "a", extra: [{ id: "b", access: "admin" }] }, "ws"]) {
    assert.throws(() => normalizeProfile({ name: "a", workspaces }, "a"));
  }
  assert.ok(needsRestart({ id: "a", name: "a" }, profile));
  assert.ok(!needsRestart(profile, { ...profile, name: "b" }));
});

test("client messages: workspace requests are shape-checked", () => {
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: "list_dir", requestId: "r", workspaceId: "ws-1", path: "" })), {
    type: "list_dir", requestId: "r", workspaceId: "ws-1", path: "",
  });
  assert.equal(parseClientMessage(JSON.stringify({ type: "list_dir", requestId: "r", workspaceId: "../x", path: "" })), null);
  assert.equal(parseClientMessage(JSON.stringify({ type: "upload_file", requestId: "r", workspaceId: "ws-1", path: "", name: "a" })), null);
  assert.ok(parseClientMessage(JSON.stringify({ type: "upload_file", requestId: "r", workspaceId: "ws-1", path: "uploads", name: "a", data: "", unique: true })));
  assert.equal(parseClientMessage(JSON.stringify({ type: "upload_file", requestId: "r", workspaceId: "ws-1", path: "", name: "a", data: "", unique: "yes" })), null);
  assert.ok(parseClientMessage(JSON.stringify({ type: "download_file", requestId: "r", workspaceId: "ws-1", path: "a.docx" })));
  assert.equal(parseClientMessage(JSON.stringify({ type: "download_file", requestId: "r", workspaceId: "ws-1" })), null);
  assert.equal(parseClientMessage(JSON.stringify({ type: "create_workspace", name: "x" })), null);
  assert.ok(parseClientMessage(JSON.stringify({ type: "browse_roots", requestId: "r" })));
});

test("the workspace prompt section is left out for the plain home setup", () => {
  assert.ok(onlyHome([{ id: "home", name: "主目录", path: "/home/me", access: "write", primary: true }]));
  assert.equal(workspaceGuide([{ id: "home", name: "主目录", path: "/home/me", access: "write", primary: true }]), null);
  const guide = workspaceGuide([
    { id: "ws-1", name: "报告", path: "/s/files", access: "write", primary: true },
    { id: "home", name: "主目录", path: "/home/me", access: "read" },
  ])!;
  assert.match(guide, /working directory is the workspace "报告" at \/s\/files/);
  assert.match(guide, /"主目录" at \/home\/me \(read-only/);
});

function collector() {
  const messages: ServerMessage[] = [];
  const client: AgentClient = { send: (message) => { messages.push(message); } };
  return { client, messages };
}

test("registry: new agents get a workspace; old working directories are adopted; files reach the agent", async (t) => {
  const { stateDir, home, base } = setup(t);
  saveProfile(stateDir, { id: "old", name: "旧", cwd: path.join(base, "outside"), createdAt: 1 });
  saveProfile(stateDir, { id: "gone", name: "Gone", cwd: path.join(base, "missing"), createdAt: 2 });
  const registry = new AgentRegistry({
    stateDir, workspaceRoots: [home], homePath: home, limits: { total: 2 * GiB, maxRunningAgents: 3, maxDesktops: 0 },
  });
  t.after(() => registry.shutdown());
  const launch = (id: string) => (registry as unknown as { launchWorkspaces(p: unknown): { id: string; path: string }[] })
    .launchWorkspaces(registry.get(id)!.profile);

  // The default agent keeps working in the home directory, without a stored workspace.
  assert.equal(readProfile(stateDir, "main")?.workspaces, undefined);
  assert.deepEqual(launch("main").map((w) => [w.id, w.path]), [["home", home]]);
  // An old working directory became an attached workspace; a missing one stays as it was.
  const old = readProfile(stateDir, "old")!;
  assert.equal(old.cwd, undefined);
  assert.equal(registry.workspaces.get(old.workspaces!.primary)?.path, path.join(base, "outside"));
  assert.equal(readProfile(stateDir, "gone")?.cwd, path.join(base, "missing"));
  assert.deepEqual(launch("gone"), []);

  const { client, messages } = collector();
  registry.addClient(client);
  const reply = (requestId: string) => messages.find((m) => m.type === "reply" && m.requestId === requestId) as Extract<ServerMessage, { type: "reply" }>;

  await registry.handle({ type: "create_agent", requestId: "c", profile: { name: "写手", desktop: { mode: "none" } } }, client);
  const created = messages.find((m) => m.type === "agent_created") as Extract<ServerMessage, { type: "agent_created" }>;
  const profile = registry.get(created.agentId)!.profile;
  const workspace = registry.workspaces.get(profile.workspaces!.primary)!;
  assert.equal(workspace.kind, "managed");
  assert.equal(workspace.name, "写手 的工作区");
  const listed = messages.filter((m) => m.type === "workspaces").at(-1) as { workspaces: WorkspaceSummary[] };
  assert.deepEqual(listed.workspaces.find((w) => w.id === workspace.id)?.usedBy.map((u) => [u.id, u.access]), [[created.agentId, "write"]]);

  // A file uploaded in the file panel lands in the agent's working directory.
  await registry.handle({
    type: "upload_file", requestId: "u", workspaceId: workspace.id, path: "", name: "brief.md", data: Buffer.from("# Brief").toString("base64"),
  }, client);
  assert.deepEqual(reply("u").data, { path: "brief.md" });
  const cwd = launch(created.agentId)[0].path;
  assert.equal(fs.readFileSync(path.join(cwd, "brief.md"), "utf8"), "# Brief");
  await registry.handle({ type: "list_dir", requestId: "l", workspaceId: workspace.id, path: "" }, client);
  assert.deepEqual((reply("l").data as { entries: { name: string }[] }).entries.map((e) => e.name), ["brief.md"]);
  await registry.handle({ type: "read_file", requestId: "bad", workspaceId: workspace.id, path: "../../agent.json" }, client);
  assert.equal(reply("bad").error, "路径无效。");

  // A workspace in use can't be deleted; the copy of an agent shares its workspace.
  await registry.handle({ type: "delete_workspace", requestId: "d", workspaceId: workspace.id }, client);
  assert.match(reply("d").error ?? "", /正被 写手 使用/);
  await registry.handle({ type: "duplicate_agent", requestId: "dup", agentId: created.agentId }, client);
  const copy = messages.filter((m) => m.type === "agent_created").at(-1) as Extract<ServerMessage, { type: "agent_created" }>;
  assert.equal(registry.get(copy.agentId)!.profile.workspaces?.primary, workspace.id);

  // Choosing a workspace that doesn't exist is refused.
  await assert.rejects(
    registry.handle({ type: "update_agent", agentId: created.agentId, profile: { name: "写手", workspaces: { primary: "ws-00000000" } } }, client),
    /已不存在/,
  );
});

test("file panel: credentials stay hidden; the home workspace hides its dotfiles", (t) => {
  const { stateDir, home } = setup(t);
  for (const dir of [".ssh", path.join("repo", ".aws"), ".config"]) fs.mkdirSync(path.join(home, dir), { recursive: true });
  fs.writeFileSync(path.join(home, ".ssh", "id_ed25519"), "PRIVATE");
  fs.writeFileSync(path.join(home, ".bashrc"), "rc");
  fs.writeFileSync(path.join(home, "repo", ".gitignore"), "node_modules");
  fs.writeFileSync(path.join(home, "repo", ".aws", "credentials"), "KEY");
  fs.symlinkSync(path.join(home, ".ssh"), path.join(home, "repo", "keys"));
  const trashDir = path.join(stateDir, "trash");
  const homeScope: FileScope = { root: home, stateDir, trashDir, hideDotfiles: true };
  const repoScope: FileScope = { root: path.join(home, "repo"), stateDir, trashDir };

  // Home: no dotfiles at all, and no way to create or open one.
  const listing = listDir(homeScope, "");
  assert.ok(!listing.entries.some((entry) => entry.name.startsWith(".")));
  assert.equal(listing.hidden, 3);
  for (const action of [
    () => readFile(homeScope, ".ssh/id_ed25519"),
    () => readFile(homeScope, ".bashrc"),
    () => makeDir(homeScope, "", ".ssh"),
    () => uploadFile(homeScope, ".ssh", "authorized_keys", Buffer.from("x").toString("base64")),
    () => readFile(homeScope, "repo/keys/id_ed25519"),
  ]) assert.throws(action, /不能在文件面板/);

  // Another workspace keeps its dotfiles, but never credential folders, also not through a symlink.
  assert.deepEqual(listDir(repoScope, "").entries.map((entry) => entry.name).sort(), [".gitignore", "keys"]);
  assert.equal(readFile(repoScope, ".gitignore").kind, "text");
  assert.throws(() => readFile(repoScope, ".aws/credentials"), /不能在文件面板/);
  assert.throws(() => listDir(repoScope, "keys"), /不能在文件面板|不在这个工作区/);
});

test("deleting an agent can take the workspace created for it, unless something else uses it", async (t) => {
  const { stateDir, home } = setup(t);
  const registry = new AgentRegistry({
    stateDir, workspaceRoots: [home], homePath: home, limits: { total: 2 * GiB, maxRunningAgents: 3, maxDesktops: 0 },
  });
  t.after(() => registry.shutdown());
  const { client, messages } = collector();
  const create = async (name: string) => {
    await registry.handle({ type: "create_agent", requestId: name, profile: { name, desktop: { mode: "none" } } }, client);
    const id = (messages.find((m) => m.type === "agent_created" && m.requestId === name) as { agentId: string }).agentId;
    return { id, workspace: registry.get(id)!.profile.workspaces!.primary };
  };
  const a = await create("甲");
  const b = await create("乙");
  assert.deepEqual(registry.workspaces.get(a.workspace)?.createdFor, { kind: "agent", id: a.id });
  // Reloaded from disk too.
  assert.deepEqual(new WorkspaceManager({ stateDir, roots: [home], homePath: home }).get(a.workspace)?.createdFor, { kind: "agent", id: a.id });

  // 甲's workspace goes with it.
  await registry.handle({ type: "delete_agent", agentId: a.id, deleteWorkspace: true }, client);
  assert.equal(registry.workspaces.get(a.workspace), undefined);
  // 乙's workspace is also used by another agent: it stays.
  await registry.handle({ type: "create_agent", requestId: "c", profile: { name: "丙", desktop: { mode: "none" }, workspaces: { primary: b.workspace } } }, client);
  await registry.handle({ type: "delete_agent", agentId: b.id, deleteWorkspace: true }, client);
  assert.ok(registry.workspaces.get(b.workspace));
  // Without the flag nothing but the agent is deleted.
  const d = await create("丁");
  await registry.handle({ type: "delete_agent", agentId: d.id }, client);
  assert.ok(registry.workspaces.get(d.workspace));
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: "delete_agent", agentId: "agent-1", deleteWorkspace: true })), { type: "delete_agent", agentId: "agent-1", deleteWorkspace: true });
  assert.equal(parseClientMessage(JSON.stringify({ type: "delete_agent", agentId: "agent-1", deleteWorkspace: "yes" })), null);
});

test("file panel: Office documents and PDFs are previewed, files can be downloaded, chat attachments get free names", (t) => {
  const { stateDir, home } = setup(t);
  const scope: FileScope = { root: home, stateDir, trashDir: path.join(stateDir, "workspaces", "home", "trash") };
  fs.writeFileSync(path.join(home, "报告.docx"), createDocx("# 年度报告\n\n第一段，**重点**。\n\n- 一\n- 二"));
  fs.writeFileSync(path.join(home, "表.xlsx"), createXlsx([{ name: "销售", rows: [["名称", "数量"], ["苹果", "3"]] }]));
  fs.writeFileSync(path.join(home, "a.pdf"), "%PDF-1.4 fake");
  fs.writeFileSync(path.join(home, "broken.docx"), "not a zip");

  const word = readFile(scope, "报告.docx");
  assert.equal(word.kind, "document");
  assert.equal(word.kind === "document" && word.markdown, "# 年度报告\n\n第一段，**重点**。\n\n- 一\n- 二");
  const sheet = readFile(scope, "表.xlsx");
  assert.match(sheet.kind === "document" ? sheet.markdown : "", /### 销售\n\n\| \| A \| B \|\n\|---\|---\|---\|\n\| 1 \| 名称 \| 数量 \|\n\| 2 \| 苹果 \| 3 \|/);
  const pdf = readFile(scope, "a.pdf");
  assert.equal(pdf.kind === "pdf" && Buffer.from(pdf.data, "base64").toString(), "%PDF-1.4 fake");
  const broken = readFile(scope, "broken.docx");
  assert.equal(broken.kind, "binary");
  assert.match(broken.kind === "binary" ? broken.note ?? "" : "", /无法读取这个文档/);
  // Old versions are previewed the same way.
  assert.equal(previewOf("old.docx", fs.readFileSync(path.join(home, "报告.docx")), fs.statSync(path.join(home, "报告.docx")).size, 0).kind, "document");
  assert.equal(previewOf("notes.txt", Buffer.from("hi"), 2, 0).kind, "text");
  // Too large to read whole: not shown as an empty text.
  const large = previewOf("big.docx", Buffer.alloc(0), 30 * 1024 * 1024, 0);
  assert.equal(large.kind === "binary" && large.note, "文件较大，不能预览。");

  const download = downloadFile(scope, "报告.docx");
  assert.equal(download.name, "报告.docx");
  assert.equal(download.mimeType, "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  assert.ok(Buffer.from(download.data, "base64").equals(fs.readFileSync(path.join(home, "报告.docx"))));
  assert.throws(() => downloadFile(scope, "repo"), /这不是文件/);
  assert.throws(() => downloadFile(scope, "project/.capydesk/x"), /不能在文件面板/);

  // Attachments: the folder is made, and an existing file is kept.
  const data = Buffer.from("v1").toString("base64");
  assert.equal(uploadFile(scope, "uploads", "报告.docx", data, { unique: true }), "uploads/报告.docx");
  assert.equal(uploadFile(scope, "uploads", "报告.docx", Buffer.from("v2").toString("base64"), { unique: true }), "uploads/报告 (2).docx");
  assert.equal(uploadFile(scope, "uploads", "README", data, { unique: true }), "uploads/README");
  assert.equal(uploadFile(scope, "uploads", "README", data, { unique: true }), "uploads/README (2)");
  assert.equal(fs.readFileSync(path.join(home, "uploads", "报告.docx"), "utf8"), "v1");
  assert.throws(() => uploadFile(scope, "missing", "x.txt", data), /目标文件夹不存在/);
  assert.throws(() => uploadFile(scope, "project/.capydesk", "x.txt", data, { unique: true }), /不能在文件面板/);
});

test("chat attachments are listed at the end of a message and read back", () => {
  const text = withAttachments("请修改这份报告", ["uploads/报告.docx", "uploads/数据 (2).xlsx"]);
  assert.equal(text, "请修改这份报告\n\n附件（已保存到工作目录）：\n- uploads/报告.docx\n- uploads/数据 (2).xlsx");
  assert.deepEqual(splitAttachments(text), { text: "请修改这份报告", voice: [], paths: ["uploads/报告.docx", "uploads/数据 (2).xlsx"], imagesLeftOut: 0 });
  assert.deepEqual(splitAttachments(withAttachments("", ["uploads/a.pdf"])).paths, ["uploads/a.pdf"]);
  assert.equal(withAttachments("hi", []), "hi");
  assert.deepEqual(splitAttachments("附件（已保存到工作目录）：in the middle\nof text"), { text: "附件（已保存到工作目录）：in the middle\nof text", voice: [], paths: [], imagesLeftOut: 0 });
});
