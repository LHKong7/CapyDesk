/**
 * JSONL framing (capyspark/jsonl.ts, lib/agent/line-splitter.ts): lines split
 * across chunks, long lines in linear time, and requests that time out.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { lineSplitter } from "../lib/agent/line-splitter";
import { JsonlRequester } from "./jsonl";

test("lines come out whole however the text is chunked, without their CR", () => {
  const lines: string[] = [];
  const feed = lineSplitter((line) => lines.push(line));
  for (const chunk of ["a", "b\nc", "d\r\n", "", "\n", "é", "\nlast"]) feed(chunk);
  assert.deepEqual(lines, ["ab", "cd", "", "é"]);
});

test("a long line costs linear time, not a rescan per chunk", () => {
  let length = 0;
  const feed = lineSplitter((line) => (length = line.length));
  const chunk = "x".repeat(64 * 1024);
  const started = performance.now();
  for (let i = 0; i < 50 * 16; i++) feed(chunk); // 50 MB
  feed("\n");
  assert.equal(length, 50 * 1024 * 1024);
  assert.ok(performance.now() - started < 2_000, `took ${Math.round(performance.now() - started)} ms`);
});

test("a request with a timeout fails when no answer comes, and a late answer is ignored", async () => {
  const sent: Record<string, unknown>[] = [];
  const requester = new JsonlRequester((record) => sent.push(record) > 0);
  await assert.rejects(requester.request({ type: "mcp.config" }, { timeoutMs: 50 }), /No answer to mcp\.config within/);
  assert.equal(requester.handle({ type: "response", id: sent[0].id, success: true, data: {} }), false);
});
