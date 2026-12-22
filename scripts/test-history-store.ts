import assert from "node:assert/strict";
import { appendFile, mkdtemp, open, readFile, rename, rm, stat, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { REVIEW_ENTRY_TYPE } from "../lib/agent/approval-shared";
import { MAX_HISTORY_RECORD_BYTES, SessionHistory, type HistoryPage } from "../lib/agent/history-store";

const sessionId = "history-test";
const header = { type: "session", version: 3, id: sessionId, timestamp: "2026-11-18T00:00:00Z", cwd: "/tmp" };
type Entry = Record<string, unknown> & { id: string };

function message(id: string, parentId: string | null, role = "user", content: unknown = id): Entry {
  return { type: "message", id, parentId, timestamp: "2026-11-18T00:00:00Z", message: { role, content } };
}

async function fixture(t: TestContext, entries: Entry[] = []) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "capydesk-history-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "session.jsonl");
  await writeFile(file, [header, ...entries].map((value) => JSON.stringify(value)).join("\n") + "\n");
  return { dir, file, history: new SessionHistory(file, sessionId) };
}

function ids(page: HistoryPage): string[] {
  return page.messages.map((value) => (value as typeof value & { id: string }).id);
}

function sequence(count: number): Entry[] {
  return Array.from({ length: count }, (_, i) => message(`m${i}`, i ? `m${i - 1}` : null, i % 2 ? "assistant" : "user"));
}

test("new sessions with no file have empty history", async (t) => {
  const { dir } = await fixture(t);
  const history = new SessionHistory(path.join(dir, "not-created.jsonl"), sessionId);
  assert.equal(await history.lastEntryId(), undefined);
  assert.deepEqual(await history.page({ leafId: null }), { messages: [], reviews: {}, olderCursor: null });
  await assert.rejects(history.page({ leafId: "missing" }), /历史/);
});

test("pages follow the selected branch, including when the leaf is not the last append", async (t) => {
  const { history } = await fixture(t, [
    message("root", null), message("old1", "root", "assistant"), message("old2", "old1"),
    message("new1", "root", "assistant"), message("new2", "new1"),
  ]);
  assert.equal(await history.lastEntryId(), "new2");
  assert.deepEqual(ids(await history.page({ leafId: "old2" })), ["root", "old1", "old2"]);
  assert.deepEqual(ids(await history.page({ leafId: "new2" })), ["root", "new1", "new2"]);
  assert.deepEqual(ids(await history.page({ leafId: null })), []);
  await assert.rejects(history.page({ leafId: "absent" }), /找不到记录/);
});

test("raw history retains compacted and context-edited messages with visible summary markers", async (t) => {
  const { history } = await fixture(t, [
    message("system", null, "system", "private prompt"), message("user", "system"),
    message("assistant", "user", "assistant", "original answer"),
    { type: "compaction", id: "compact", parentId: "assistant", summary: "older summary", firstKeptEntryId: "assistant" },
    { type: "context_edit", id: "edit", parentId: "compact", targetId: "assistant", replacement: null },
    { type: "custom_message", id: "hidden", parentId: "edit", content: "hidden", display: false },
    { type: "custom_message", id: "visible", parentId: "hidden", content: "notice", display: true, customType: "notice" },
    { type: "branch_summary", id: "branch", parentId: "visible", summary: "left branch summary", fromId: "other" },
  ]);
  const page = await history.page({ leafId: "branch" });
  assert.deepEqual(ids(page), ["user", "assistant", "compact", "visible", "branch"]);
  assert.equal(page.messages[1].content, "original answer");
  assert.equal(page.messages[2].role, "compactionSummary");
  assert.equal(page.messages[2].content, "older summary");
  assert.equal(page.messages[4].role, "branchSummary");
  assert.equal(page.messages[4].content, "left branch summary");
});

test("complete UTF-8 records survive chunk boundaries; incomplete and malformed tails are ignored without writes", async (t) => {
  const text = "截图😀".repeat(18_000);
  const { file, history } = await fixture(t, [message("long", null, "user", text)]);
  await appendFile(file, "{broken json}\n" + JSON.stringify(message("partial", "long")));
  const before = await readFile(file);
  assert.equal(await history.lastEntryId(), "long");
  const page = await history.page({ leafId: "long" });
  assert.equal(page.messages[0].content, text);
  assert.deepEqual(await readFile(file), before);
  await appendFile(file, "\n");
  assert.equal(await history.lastEntryId(), "partial");
  assert.deepEqual(ids(await history.page({ leafId: "partial" })), ["long", "partial"]);
});

test("signed cursors paginate without duplicates, survive append, and take precedence over leafId", async (t) => {
  const { file, history } = await fixture(t, sequence(105));
  const first = await history.page({ leafId: "m104" });
  assert.equal(first.messages.length, 40);
  assert.ok(first.olderCursor);
  await appendFile(file, JSON.stringify(message("new", "m104")) + "\n");
  const second = await history.page({ cursor: first.olderCursor, leafId: "wrong-branch" });
  assert.equal(second.messages.length, 40);
  assert.ok(second.olderCursor);
  const third = await history.page({ cursor: second.olderCursor });
  assert.equal(third.messages.length, 25);
  assert.equal(third.olderCursor, null);
  assert.deepEqual([...ids(third), ...ids(second), ...ids(first)], sequence(105).map((entry) => entry.id));
});

test("cursor tampering and cursors from another history instance are rejected", async (t) => {
  const { file, history } = await fixture(t, sequence(80));
  const { olderCursor } = await history.page({ leafId: "m79" });
  assert.ok(olderCursor);
  const [payload, signature] = olderCursor.split(".");
  const changed = JSON.parse(Buffer.from(payload, "base64url").toString());
  changed.before = 1;
  await assert.rejects(history.page({ cursor: `${Buffer.from(JSON.stringify(changed)).toString("base64url")}.${signature}` }), /游标/);
  await assert.rejects(history.page({ cursor: `${payload}.${signature.slice(0, -1)}!` }), /游标/);
  // Base64 decoders ignore low padding bits; noncanonical spellings must not bypass tamper checks.
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const alternate = alphabet[alphabet.indexOf(signature.at(-1)!) ^ 1];
  await assert.rejects(history.page({ cursor: `${payload}.${signature.slice(0, -1)}${alternate}` }), /游标/);
  const reopened = new SessionHistory(file, sessionId);
  assert.notEqual(reopened.epoch, history.epoch);
  await assert.rejects(reopened.page({ cursor: olderCursor }), /游标/);
  await assert.rejects(new SessionHistory(file, "another-session").page({ leafId: "m79" }), /不匹配/);
});

test("cursors reject truncation, file replacement, and missing ancestors", async (t) => {
  const a = await fixture(t, sequence(80));
  const first = await a.history.page({ leafId: "m79" });
  await truncate(a.file, (await stat(a.file)).size - 1);
  await assert.rejects(a.history.page({ cursor: first.olderCursor! }), /已变化/);
  const b = await fixture(t, sequence(80));
  const bFirst = await b.history.page({ leafId: "m79" });
  const replacement = path.join(b.dir, "replacement");
  await writeFile(replacement, await readFile(b.file));
  await rename(replacement, b.file);
  await assert.rejects(b.history.page({ cursor: bFirst.olderCursor! }), /已变化/);
  const c = await fixture(t, [message("orphan", "missing")]);
  await assert.rejects(c.history.page({ leafId: "orphan" }), /找不到记录 missing/);
});

test("a tool group stays together beyond both page budgets, and only its reviews are returned", async (t) => {
  const calls = Array.from({ length: 41 }, (_, i) => ({ type: "toolCall", id: `call${i}`, name: "screenshot", arguments: {} }));
  const entries: Entry[] = [message("user", null), message("calls", "user", "assistant", calls)];
  let parent = "calls";
  for (let i = 0; i < calls.length; i++) {
    const reviewId = `review${i}`;
    entries.push({ type: "custom", id: reviewId, parentId: parent, customType: REVIEW_ENTRY_TYPE,
      data: { toolCallId: calls[i].id, toolName: "screenshot", mode: "user", decision: "allow" } });
    const result = message(`result${i}`, reviewId, "toolResult", [{ type: "image", mimeType: "image/png", data: "A".repeat(30_000) }]);
    Object.assign(result.message as object, { toolCallId: calls[i].id, toolName: "screenshot" });
    entries.push(result);
    parent = result.id;
  }
  entries.push({ type: "custom", id: "unrelated-review", parentId: parent, customType: REVIEW_ENTRY_TYPE,
    data: { toolCallId: "outside-page", toolName: "bash", mode: "user", decision: "deny" } });
  entries.push(message("answer", "unrelated-review", "assistant", "done"));
  const { history } = await fixture(t, entries);
  const page = await history.page({ leafId: "answer" });
  assert.equal(page.messages.length, 43);
  assert.equal(ids(page)[0], "calls");
  assert.ok(Buffer.byteLength(JSON.stringify(page.messages)) > 1024 * 1024);
  assert.equal(Object.keys(page.reviews).length, 41);
  assert.equal(page.reviews["outside-page"], undefined);
  const older = await history.page({ cursor: page.olderCursor! });
  assert.deepEqual(ids(older), ["user"]);
  assert.deepEqual(older.reviews, {});
  assert.equal(older.olderCursor, null);
});

test("long screenshot history reads a bounded suffix and returns a bounded page", async (t) => {
  const { file, history } = await fixture(t);
  const writer = await open(file, "a");
  const image = "A".repeat(180_000);
  let parent: string | null = null;
  try {
    for (let i = 0; i < 160; i++) {
      const user = message(`u${i}`, parent);
      const call = message(`a${i}`, user.id, "assistant", [{ type: "toolCall", id: `t${i}`, name: "screenshot", arguments: {} }]);
      const result = message(`r${i}`, call.id, "toolResult", [{ type: "image", mimeType: "image/png", data: image }]);
      Object.assign(result.message as object, { toolCallId: `t${i}`, toolName: "screenshot" });
      for (const entry of [user, call, result]) await writer.write(JSON.stringify(entry) + "\n");
      parent = result.id;
    }
  } finally {
    await writer.close();
  }
  const probe = await open(file, "r");
  const prototype = Object.getPrototypeOf(probe);
  const originalRead = prototype.read;
  let requested = 0;
  let largestRead = 0;
  const readMock = t.mock.method(prototype, "read", function (this: typeof probe, ...args: unknown[]) {
    const length = args[2] as number;
    requested += length;
    largestRead = Math.max(largestRead, length);
    return originalRead.apply(this, args);
  });
  try {
    assert.equal(await history.lastEntryId(), "r159");
    const page = await history.page({ leafId: "r159" });
    assert.ok((await stat(file)).size > 25 * 1024 * 1024);
    assert.ok(requested < 3 * 1024 * 1024, `read ${requested} bytes for the latest page, reviews, and tail cursor`);
    assert.ok(largestRead <= 64 * 1024);
    assert.ok(page.messages.length < 40);
    assert.ok(Buffer.byteLength(JSON.stringify(page.messages)) < 1.2 * 1024 * 1024);
    assert.ok(page.olderCursor);
    assert.equal(page.messages[0].role, "assistant");
    const toolCalls = new Set(page.messages.flatMap((entry) => Array.isArray(entry.content)
      ? entry.content.filter((block) => block.type === "toolCall").map((block) => block.id) : []));
    for (const result of page.messages.filter((entry) => entry.role === "toolResult")) assert.ok(toolCalls.has(result.toolCallId!));
  } finally {
    readMock.mock.restore();
    await probe.close();
  }
});

test("a photo or a long voice message doesn't push the messages before it off the page", async (t) => {
  const entries: Entry[] = [];
  let parent: string | null = null;
  for (let i = 0; i < 6; i++) {
    const attached = i === 5 ? { type: "audio", mimeType: "audio/wav", data: "A".repeat(3_000_000) } : i === 3 ? { type: "image", mimeType: "image/jpeg", data: "A".repeat(2_000_000) } : null;
    entries.push(message(`u${i}`, parent, "user", [{ type: "text", text: "看" }, ...(attached ? [attached] : [])]), message(`a${i}`, `u${i}`, "assistant", "好"));
    parent = `a${i}`;
  }
  const { history } = await fixture(t, entries);
  const page = await history.page({ leafId: "a5" });
  assert.equal(page.messages.length, 12);
  assert.equal((page.messages[10].content as { data?: string }[])[1].data?.length, 3_000_000, "with their data, which HistoryMedia takes out");

  // Still bounded: many of them are several pages.
  const many = await fixture(t, Array.from({ length: 12 }, (_, i) => message(`m${i}`, i ? `m${i - 1}` : null, "user", [{ type: "image", mimeType: "image/jpeg", data: "A".repeat(2_000_000) }])));
  const last = await many.history.page({ leafId: "m11" });
  assert.ok(last.messages.length >= 4 && last.messages.length <= 6, `${last.messages.length} messages`);
  assert.ok(last.olderCursor);
});

test("reviews without tool results are preserved, while unrelated metadata is not retained", async (t) => {
  const { file, history } = await fixture(t, [message("user", null), message("calls", "user", "assistant", [
    { type: "toolCall", id: "pending-call", name: "bash", arguments: {} },
  ])]);
  const writer = await open(file, "a");
  let parent = "calls";
  try {
    for (let i = 0; i < 1200; i++) {
      const id = `review-${i}`;
      await writer.write(JSON.stringify({ type: "custom", id, parentId: parent, customType: REVIEW_ENTRY_TYPE,
        data: { toolCallId: i === 0 ? "pending-call" : `unrelated-${i}`, toolName: "bash", mode: "user",
          decision: "allow", reason: "x".repeat(4096) } }) + "\n");
      parent = id;
    }
  } finally {
    await writer.close();
  }
  const page = await history.page({ leafId: parent });
  assert.deepEqual(ids(page), ["calls"]);
  assert.deepEqual(Object.keys(page.reviews), ["pending-call"]);
});

test("a 25 MiB image record is allowed, while an abnormally long record fails explicitly", async (t) => {
  const allowed = await fixture(t);
  const writer = await open(allowed.file, "a");
  try {
    await writer.write('{"type":"message","id":"large","parentId":null,"message":{"role":"user","content":[{"type":"image","mimeType":"image/png","data":"');
    const chunk = "A".repeat(1024 * 1024);
    for (let i = 0; i < 25; i++) await writer.write(chunk);
    await writer.write('"}]}}\n');
  } finally {
    await writer.close();
  }
  const page = await allowed.history.page({ leafId: "large" });
  assert.deepEqual(ids(page), ["large"]);
  const content = page.messages[0].content;
  assert.ok(Array.isArray(content) && content[0].type === "image");
  assert.equal(content[0].data.length, 25 * 1024 * 1024);
  const oversized = await fixture(t);
  const handle = await open(oversized.file, "r+");
  try {
    const offset = (await handle.stat()).size + MAX_HISTORY_RECORD_BYTES + 1;
    // A sparse malformed record exercises the size guard without allocating its text.
    await handle.write(Buffer.from("\n"), 0, 1, offset);
  } finally {
    await handle.close();
  }
  await assert.rejects(oversized.history.lastEntryId(), /超过 32 MiB/);
});
