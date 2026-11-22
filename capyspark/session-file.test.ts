/**
 * Session files under damage and growth (capyspark/session-file.ts): a partial
 * last line, lines longer than a read chunk, a session reopened before it
 * reached the disk; and two context rules (capyspark/prompt.ts, capyspark/skills.ts).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { loadContextFiles } from "./prompt";
import { SessionFile } from "./session-file";
import { expandSkillCommand } from "./skills";

function temp(t: TestContext) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "capyspark-session-file-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const user = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }], timestamp: Date.now() });
const texts = (file: SessionFile) => file.projection().messages.map((message) =>
  ((message as { content: { text?: string }[] }).content[0]?.text ?? ""));

test("a partial last line is left behind: later entries start on a line of their own and stay readable", (t) => {
  const dir = temp(t);
  const session = SessionFile.create(dir, dir);
  session.appendMessage(user("one"));
  session.appendMessage(user("two"));
  // A write cut short (killed, disk full): half a line, no newline.
  fs.appendFileSync(session.file, `{"type":"message","id":"zzzz","parentId":`);

  const reopened = SessionFile.open(session.file);
  assert.deepEqual(texts(reopened), ["one", "two"]);
  reopened.appendMessage(user("three"));
  reopened.appendMessage(user("four"));
  assert.deepEqual(texts(SessionFile.open(session.file)), ["one", "two", "three", "four"], "the conversation survives the next restart");
});

test("reopening reads back only the images still in the context, byte for byte", (t) => {
  const dir = temp(t);
  const session = SessionFile.create(dir, dir);
  const image = (n: number) => ({ type: "image" as const, data: `${"Q".repeat(1500 * 1024)}${n}`, mimeType: "image/png" });
  const content = (id: string, file: SessionFile) => (file.getEntry(id) as { message: { content: { type: string; data?: string; text?: string }[] } }).message.content;
  // Screenshots before a compaction (out of the context), multi-byte text around them, and a chunk-sized line.
  const old = [1, 2, 3].map((n) => session.appendMessage({ role: "user", content: [{ type: "text", text: `截图 ${n} é` }, image(n)], timestamp: n }));
  const kept = session.appendMessage({ role: "user", content: [{ type: "text", text: "还在上下文里 ✓" }, image(4)], timestamp: 4 });
  session.appendCompaction({ summary: "earlier work", firstKeptEntryId: kept, tokensBefore: 100 });
  const custom = session.appendCustomMessage("capydesk-group", [{ type: "text", text: "群消息 ü" }, image(5)], true);
  const after = session.appendMessage({ role: "user", content: [{ type: "text", text: "x".repeat(1024 * 1024 - 40) }, image(6)], timestamp: 6 });

  const reopened = SessionFile.open(session.file);
  for (const id of old) {
    assert.ok(!content(id, reopened).some((block) => block.type === "image"), "a compacted screenshot stays out of memory");
  }
  assert.deepEqual(content(kept, reopened)[1], image(4), "the kept message has its image back");
  assert.equal(content(kept, reopened)[0].text, "还在上下文里 ✓");
  assert.deepEqual((reopened.getEntry(custom) as { content: unknown[] }).content[1], image(5), "a custom message's image too");
  assert.deepEqual(content(after, reopened)[1], image(6));
  assert.equal(reopened.releaseImages(), 0, "nothing in memory that releaseImages would drop");
  assert.equal(JSON.stringify(reopened.projection().messages), JSON.stringify(session.projection().messages), "the same context as before the restart");
});

test("lines longer than a read chunk are read whole", (t) => {
  const dir = temp(t);
  const session = SessionFile.create(dir, dir);
  const long = "x".repeat(3 * 1024 * 1024 + 17) + "é";
  session.appendMessage(user("before"));
  session.appendMessage(user(long));
  session.appendMessage(user("after"));
  assert.deepEqual(texts(SessionFile.open(session.file)), ["before", long, "after"]);
});

test("a session reopened before it reached the disk begins at that path, with its id; an empty file too", (t) => {
  const dir = temp(t);
  const fresh = SessionFile.create(dir, dir);
  assert.ok(!fs.existsSync(fresh.file));
  const reopened = SessionFile.reopen(fresh.file, dir);
  assert.equal(reopened.file, fresh.file);
  assert.equal(reopened.id, fresh.id);
  reopened.appendMessage(user("hello"));
  assert.deepEqual(texts(SessionFile.open(fresh.file)), ["hello"]);

  // A crash between creating the file and writing its header leaves it empty.
  const empty = path.join(dir, "2026-01-01T00-00-00-000Z_0190a000-0000-7000-8000-000000000000.jsonl");
  fs.writeFileSync(empty, "");
  const started = SessionFile.reopen(empty, dir);
  assert.equal(started.id, "0190a000-0000-7000-8000-000000000000");
  started.appendMessage(user("again"));
  assert.deepEqual(texts(SessionFile.open(empty)), ["again"]);
});

test("continuing passes over files that aren't sessions", (t) => {
  const dir = temp(t);
  const session = SessionFile.create(dir, dir);
  session.appendMessage(user("keep me"));
  const other = path.join(dir, "zz-not-a-session.jsonl");
  fs.writeFileSync(other, "not json\n");
  fs.utimesSync(other, new Date(), new Date(Date.now() + 60_000));
  assert.deepEqual(texts(SessionFile.continueRecent(dir, dir)), ["keep me"]);
});

test("a managed workspace inside the state directory reads no context files from around the state directory", (t) => {
  const root = temp(t);
  const stateDir = path.join(root, "checkout", ".capydesk");
  const workspace = path.join(stateDir, "workspaces", "w1", "files");
  const capySparkDir = path.join(stateDir, "capyspark");
  for (const dir of [workspace, capySparkDir]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(root, "checkout", "AGENTS.md"), "CapyDesk's own notes");
  fs.writeFileSync(path.join(workspace, "AGENTS.md"), "the workspace's notes");
  fs.writeFileSync(path.join(capySparkDir, "AGENTS.md"), "the user's global notes");

  assert.deepEqual(loadContextFiles(capySparkDir, workspace, stateDir).map((file) => file.content), ["the user's global notes", "the workspace's notes"]);
  // An attached folder outside the state directory keeps pi's full walk.
  const attached = path.join(root, "checkout", "src");
  fs.mkdirSync(attached);
  assert.deepEqual(loadContextFiles(capySparkDir, attached, stateDir).map((file) => file.content), ["the user's global notes", "CapyDesk's own notes"]);
});

test("a skill whose file can't be read leaves the message as written, and says why", (t) => {
  const dir = temp(t);
  const skill = { name: "gone", description: "d", filePath: path.join(dir, "gone", "SKILL.md"), baseDir: path.join(dir, "gone"), disableModelInvocation: false };
  const errors: string[] = [];
  assert.equal(expandSkillCommand("/skill:gone now", [skill], (name, error) => errors.push(`${name}: ${error}`)), "/skill:gone now");
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^gone: ENOENT/);
});
