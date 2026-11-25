/**
 * An agent's conversation list (lib/agent/session-list.ts): titles from the
 * first message or the user, sessions without messages left out, lookup by
 * id, and search over what was said.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { withAttachments } from "../lib/agent/attachments";
import { findSession, listSessions, searchSessions, setSessionTitle, titleOf } from "../lib/agent/session-list";

const ids = [
  "019a0000-0000-7000-8000-000000000001",
  "019a0000-0000-7000-8000-000000000002",
  "019a0000-0000-7000-8000-000000000003",
];

let counter = 0;
function entry(type: string, fields: Record<string, unknown>) {
  counter++;
  return { type, id: `e${counter}`, parentId: counter > 1 ? `e${counter - 1}` : null, timestamp: new Date(2026, 10, 25, 10, counter).toISOString(), ...fields };
}

function writeSession(dir: string, id: string, minute: number, lines: Record<string, unknown>[]) {
  const file = path.join(dir, `2026-11-25T10-${String(minute).padStart(2, "0")}-00-000Z_${id}.jsonl`);
  const header = { type: "session", version: 3, id, timestamp: new Date(2026, 10, 25, 10, minute).toISOString(), cwd: "/work" };
  fs.writeFileSync(file, [header, ...lines].map((line) => JSON.stringify(line)).join("\n") + "\n");
  const time = new Date(2026, 10, 25, 11, minute);
  fs.utimesSync(file, time, time);
  return file;
}

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "capydesk-sessions-"));
  const screenshot = "A".repeat(700 * 1024); // a large line, like a screenshot's data
  writeSession(dir, ids[0], 1, [
    entry("model_change", { provider: "faux", modelId: "m" }),
    entry("message", { message: { role: "user", content: [{ type: "text", text: "  整理一下 下载 文件夹\n里的   照片" }] } }),
    entry("message", { message: { role: "assistant", content: [{ type: "text", text: "好的，我把 Photos 按月份放进了子文件夹。" }] } }),
    entry("message", { message: { role: "toolResult", toolCallId: "t1", content: [{ type: "image", data: screenshot, mimeType: "image/png" }] } }),
  ]);
  writeSession(dir, ids[1], 2, [
    entry("message", { message: { role: "user", content: [{ type: "text", text: withAttachments("", ["uploads/report.docx"]) }] } }),
    entry("message", { message: { role: "assistant", content: [{ type: "text", text: "The report mentions photos twice." }] } }),
  ]);
  // A session that never got a message: not listed.
  writeSession(dir, ids[2], 3, [entry("model_change", { provider: "faux", modelId: "m" })]);
  // Not a session at all.
  fs.writeFileSync(path.join(dir, "notes.txt"), "photos");
  return dir;
}

test("titles: the first message, attachments and whitespace removed, shortened", () => {
  assert.equal(titleOf("  a\n b  "), "a b");
  assert.equal(titleOf(withAttachments("看看这个", ["uploads/x.pdf"])), "看看这个");
  assert.equal(titleOf(withAttachments("", ["uploads/x.pdf", "uploads/y.png"])), "x.pdf、y.png");
  assert.equal([...titleOf("字".repeat(100))].length, 61);
});

test("sessions are listed newest first with their first message as title", async () => {
  const dir = fixture();
  const sessions = await listSessions(dir);
  assert.deepEqual(sessions.map((session) => session.id), [ids[1], ids[0]]);
  assert.equal(sessions[1].title, "整理一下 下载 文件夹 里的 照片");
  assert.equal(sessions[0].title, "report.docx");
  assert.ok(sessions.every((session) => !session.named && session.size > 0));
  assert.equal(sessions[1].createdAt, new Date(2026, 10, 25, 10, 1).getTime());
});

test("the user's title wins, and clearing it brings the first message back", async () => {
  const dir = fixture();
  setSessionTitle(dir, ids[0], "  照片整理  ");
  let first = (await listSessions(dir)).find((session) => session.id === ids[0])!;
  assert.equal(first.title, "照片整理");
  assert.ok(first.named);
  setSessionTitle(dir, ids[0], "");
  first = (await listSessions(dir)).find((session) => session.id === ids[0])!;
  assert.equal(first.title, "整理一下 下载 文件夹 里的 照片");
  assert.ok(!first.named);
});

test("a session is found by its id", async () => {
  const dir = fixture();
  assert.match((await findSession(dir, ids[0]))!, new RegExp(`${ids[0]}\\.jsonl$`));
  assert.equal(await findSession(dir, "019a0000-0000-7000-8000-00000000ffff"), null);
  assert.equal(await findSession(dir, "../etc/passwd"), null);
  assert.deepEqual(await listSessions(path.join(dir, "missing")), []);
});

test("search finds what was said, ignoring case, with a snippet", async () => {
  const dir = fixture();
  const matches = await searchSessions(dir, "PHOTOS");
  assert.deepEqual(matches.map((match) => match.sessionId), [ids[1], ids[0]]);
  assert.equal(matches[0].hits[0].role, "assistant");
  assert.match(matches[0].hits[0].snippet, /photos twice/);
  assert.match(matches[1].hits[0].snippet, /Photos 按月份/);

  const chinese = await searchSessions(dir, "照片");
  assert.deepEqual(chinese.map((match) => match.sessionId), [ids[0]]);
  assert.equal(chinese[0].hits[0].role, "user");

  // Tool results and screenshot data are not searched.
  assert.deepEqual(await searchSessions(dir, "AAAA"), []);
  assert.deepEqual(await searchSessions(dir, "   "), []);
});
