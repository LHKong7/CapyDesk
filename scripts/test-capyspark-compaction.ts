/**
 * Context compaction (capyspark/compaction.ts): pi's threshold, token counts, cut
 * points, split turns, summary updates, file lists, failures and the
 * serialized conversation, on real session files with a fake model.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import type { AssistantMessage, ToolCall, ToolResultMessage, Usage, UserMessage } from "@earendil-works/pi-ai";

import {
  compact,
  contextTokens,
  DEFAULT_COMPACTION,
  estimateContextTokens,
  estimateTokens,
  prepareCompaction,
  projectedContextTokens,
  serializeConversation,
  shouldCompact,
  SUMMARIZATION_PROMPT,
  SUMMARIZATION_SYSTEM_PROMPT,
  TURN_PREFIX_SUMMARIZATION_PROMPT,
  UPDATE_SUMMARIZATION_PROMPT,
  type CompleteFn,
  type SummaryRequest,
} from "../capyspark/compaction";
import { COMPACTION_SUMMARY_PREFIX, convertToLlm, type AgentMessage } from "../capyspark/messages";
import { SessionFile } from "../capyspark/session-file";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "capyspark-compaction-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const newSession = () => SessionFile.create(root, "/work");

/** Text that estimates at `tokens` tokens. */
const sized = (tokens: number, fill = "x") => fill.repeat(tokens * 4);

function usage(totalTokens: number, parts: Partial<Omit<Usage, "cost">> = {}): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    ...parts,
  };
}

function user(text: string): UserMessage {
  return { role: "user", content: text, timestamp: Date.now() };
}

function assistant(content: string | AssistantMessage["content"], extra: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    content: typeof content === "string" ? [{ type: "text", text: content }] : content,
    api: "openai-completions",
    provider: "mock",
    model: "mock",
    usage: usage(0),
    stopReason: "stop",
    timestamp: Date.now(),
    ...extra,
  };
}

function call(id: string, name: string, args: ToolCall["arguments"]): ToolCall {
  return { type: "toolCall", id, name, arguments: args };
}

function result(toolCallId: string, toolName: string, text: string): ToolResultMessage {
  return { role: "toolResult", toolCallId, toolName, content: [{ type: "text", text }], isError: false, timestamp: Date.now() };
}

/** A model that answers with `replies` in turn and records the requests. */
function fakeModel(...replies: AssistantMessage[]) {
  const requests: SummaryRequest[] = [];
  const complete: CompleteFn = async (request) => {
    requests.push(request);
    const reply = replies.shift();
    if (!reply) throw new Error("unexpected summarization call");
    return reply;
  };
  return { complete, requests };
}

function promptOf(request: SummaryRequest): string {
  assert.equal(request.systemPrompt, SUMMARIZATION_SYSTEM_PROMPT);
  assert.equal(request.messages.length, 1);
  const [message] = request.messages;
  assert.equal(message.role, "user");
  assert.ok(message.role === "user" && Array.isArray(message.content) && message.content.length === 1);
  const [block] = message.content;
  assert.ok(block.type === "text");
  return block.text;
}

/** The estimated tokens of the projected context from the entry `id` on. */
function keptTokens(session: SessionFile, id: string): number {
  const entries = session.projection().entries;
  const index = entries.findIndex((item) => item.entry.id === id);
  assert.ok(index >= 0);
  return entries.slice(index).flatMap((item) => item.messages).reduce((sum, message) => sum + estimateTokens(message), 0);
}

function roleOf(session: SessionFile, id: string): string {
  const entry = session.getEntry(id);
  assert.ok(entry);
  return entry.type === "message" ? entry.message.role : entry.type;
}

test("compacts above contextWindow - reserveTokens", () => {
  assert.deepEqual(DEFAULT_COMPACTION, { reserveTokens: 16384, keepRecentTokens: 20000 });
  const settings = { reserveTokens: DEFAULT_COMPACTION.reserveTokens };
  assert.equal(shouldCompact(200_000 - 16_384, 200_000, settings), false);
  assert.equal(shouldCompact(200_000 - 16_384 + 1, 200_000, settings), true);
  assert.equal(shouldCompact(10_000_000, 0, settings), false, "an unknown window never triggers");
});

test("estimates tokens as characters / 4, an image as 4800 characters", () => {
  assert.equal(estimateTokens(user("abcde")), 2);
  assert.equal(estimateTokens({
    role: "user",
    content: [{ type: "text", text: "abcd" }, { type: "image", data: "AAAA", mimeType: "image/png" }],
    timestamp: 0,
  }), 1201);
  // Thinking counts; a tool call counts its name and JSON arguments.
  assert.equal(estimateTokens(assistant([
    { type: "thinking", thinking: "12345678" },
    { type: "text", text: "1234" },
    call("1", "read", { path: "a" }),
  ])), Math.ceil((8 + 4 + 4 + JSON.stringify({ path: "a" }).length) / 4));
  assert.equal(estimateTokens({ ...result("1", "screenshot", ""), content: [{ type: "image", data: "AAAA", mimeType: "image/png" }] }), 1200);
  // Ten seconds of a voice message: 32 tokens a second, not its base64.
  const recording = { type: "audio", mimeType: "audio/wav", data: "A".repeat(((44 + 320_000) / 3) * 4) };
  assert.equal(estimateTokens({ role: "user", content: [recording], timestamp: 1 } as unknown as Parameters<typeof estimateTokens>[0]), 320);
  assert.equal(estimateTokens({ role: "custom", customType: "note", content: sized(7), display: true, timestamp: 0 }), 7);
  assert.equal(estimateTokens({ role: "compactionSummary", summary: "x".repeat(10), tokensBefore: 0, timestamp: 0 }), 3);
});

test("context tokens come from the last reply's usage plus estimates of later messages", () => {
  const conversation: AgentMessage[] = [user(sized(100)), assistant("ok", { usage: usage(5000) }), result("1", "read", sized(300))];
  assert.equal(contextTokens(conversation), 5000 + 300);
  // Without totalTokens, the sum of the parts.
  assert.equal(contextTokens([user("x"), assistant("ok", { usage: usage(0, { input: 100, output: 20, cacheRead: 3000, cacheWrite: 7 }) })]), 3127);
  // An errored or zero-usage reply doesn't count: the earlier usage plus estimates of everything after it.
  assert.equal(contextTokens([
    ...conversation,
    user(sized(50)),
    assistant(sized(3), { usage: usage(0) }),
    assistant("", { stopReason: "error", errorMessage: "529", usage: usage(9999) }),
  ]), 5000 + 300 + 50 + 3);
  // No usable usage at all: everything estimated.
  assert.equal(contextTokens([user(sized(10)), assistant(sized(5), { stopReason: "aborted", usage: usage(800) })]), 15);
  // A reply kept from before the latest compaction measured the old context: estimated instead.
  const compacted: AgentMessage[] = [
    { role: "compactionSummary", summary: sized(10), tokensBefore: 90_000, timestamp: 2000 },
    user(sized(20)),
    assistant(sized(10), { usage: usage(90_000), timestamp: 1000 }),
  ];
  assert.equal(estimateContextTokens(compacted).tokens, 90_000, "pi's estimate trusts it");
  assert.equal(contextTokens(compacted), 10 + 20 + 10);
  assert.equal(contextTokens([...compacted, assistant("ok", { usage: usage(500), timestamp: 3000 })]), 500);
});

test("a context edit or compaction after the last usage makes the projection estimated", () => {
  const session = newSession();
  const big = session.appendMessage(user(sized(1000)));
  session.appendMessage(assistant(sized(10), { usage: usage(50_000) }));
  session.appendMessage(user(sized(20)));
  assert.equal(projectedContextTokens(session.projection().entries), 50_000 + 20);
  session.appendContextEdit(big, { content: "short" });
  assert.equal(projectedContextTokens(session.projection().entries), 2 + 10 + 20);

  const compacted = newSession();
  compacted.appendMessage(user(sized(1000)));
  compacted.appendMessage(assistant(sized(10), { usage: usage(50_000) }));
  const kept = compacted.appendMessage(user(sized(20)));
  compacted.appendMessage(assistant(sized(10), { usage: usage(60_000) }));
  compacted.appendCompaction({ summary: sized(10, "s"), firstKeptEntryId: kept, tokensBefore: 60_000 });
  // The kept reply's usage measured the context before the compaction.
  assert.equal(projectedContextTokens(compacted.projection().entries), 10 + 20 + 10);
  compacted.appendMessage(user(sized(5)));
  assert.equal(projectedContextTokens(compacted.projection().entries), 10 + 20 + 10 + 5);
  compacted.appendMessage(assistant("ok", { usage: usage(777) }));
  assert.equal(projectedContextTokens(compacted.projection().entries), 777);
});

test("the cut keeps at least keepRecentTokens from a turn start", () => {
  const session = newSession();
  session.appendMessage(user(sized(5000)));
  session.appendMessage(assistant(sized(5000)));
  const second = session.appendMessage(user(sized(5000)));
  session.appendMessage(assistant(sized(5000), { usage: usage(20_000) }));

  const preparation = prepareCompaction(session.projection().entries, { keepRecentTokens: 8000 });
  assert.ok(preparation);
  assert.equal(preparation.firstKeptEntryId, second);
  assert.ok(keptTokens(session, preparation.firstKeptEntryId) >= 8000);
  assert.equal(preparation.isSplitTurn, false);
  assert.deepEqual(preparation.messagesToSummarize.map((message) => message.role), ["user", "assistant"]);
  assert.deepEqual(preparation.turnPrefixMessages, []);
  assert.equal(preparation.tokensBefore, 20_000);
  assert.equal(preparation.previousSummary, undefined);

  // Everything fits: nothing to summarise.
  assert.equal(prepareCompaction(session.projection().entries, { keepRecentTokens: 100_000 }), null);
  assert.equal(prepareCompaction([], DEFAULT_COMPACTION), null);
});

test("metadata entries just before the cut are kept with it", () => {
  const session = newSession();
  session.appendMessage(user(sized(5000)));
  session.appendMessage(assistant(sized(5000)));
  const metadata = session.appendThinkingLevelChange("high");
  session.appendMessage(user(sized(5000)));
  session.appendMessage(assistant(sized(5000)));

  const preparation = prepareCompaction(session.projection().entries, { keepRecentTokens: 8000 });
  assert.ok(preparation);
  assert.equal(preparation.firstKeptEntryId, metadata);
  // As in pi, the turn start is then looked for from the metadata entry, so the
  // turn before it is summarised as a split turn's first part.
  assert.equal(preparation.isSplitTurn, true);
  assert.deepEqual(preparation.messagesToSummarize, []);
  assert.deepEqual(preparation.turnPrefixMessages.map((message) => message.role), ["user", "assistant"]);
});

test("the cut never lands on a tool result", () => {
  // The budget runs out inside a tool result: the cut moves to the next reply.
  const forward = newSession();
  forward.appendMessage(user(sized(100)));
  forward.appendMessage(assistant([call("c1", "read", { path: "/big.txt" })], { stopReason: "toolUse" }));
  forward.appendMessage(result("c1", "read", sized(10_000)));
  const reply = forward.appendMessage(assistant(sized(100)));
  const moved = prepareCompaction(forward.projection().entries, { keepRecentTokens: 5000 });
  assert.ok(moved);
  assert.equal(moved.firstKeptEntryId, reply);
  assert.equal(moved.isSplitTurn, true);
  assert.deepEqual(moved.messagesToSummarize, []);
  assert.deepEqual(moved.turnPrefixMessages.map((message) => message.role), ["user", "assistant", "toolResult"]);

  // Only tool results follow: their call stays with them.
  const back = newSession();
  back.appendMessage(user(sized(100)));
  const toolCall = back.appendMessage(assistant([call("c1", "read", { path: "/big.txt" })], { stopReason: "toolUse" }));
  back.appendMessage(result("c1", "read", sized(10_000)));
  const kept = prepareCompaction(back.projection().entries, { keepRecentTokens: 5000 });
  assert.ok(kept);
  assert.equal(kept.firstKeptEntryId, toolCall);
  assert.deepEqual(kept.turnPrefixMessages.map((message) => message.role), ["user"]);

  // Any budget over a longer session.
  const long = newSession();
  for (let turn = 0; turn < 6; turn++) {
    long.appendMessage(user(sized(300 + turn * 50)));
    for (let step = 0; step < 3; step++) {
      const id = `t${turn}s${step}`;
      long.appendMessage(assistant([{ type: "text", text: sized(40) }, call(id, "bash", { command: "ls" })], { stopReason: "toolUse" }));
      long.appendMessage(result(id, "bash", sized(700 * (step + 1))));
    }
    long.appendMessage(assistant(sized(200)));
  }
  for (let keep = 250; keep <= 30_000; keep += 250) {
    const preparation = prepareCompaction(long.projection().entries, { keepRecentTokens: keep });
    if (!preparation) continue;
    assert.notEqual(roleOf(long, preparation.firstKeptEntryId), "toolResult", `keepRecentTokens ${keep}`);
  }
});

test("a split turn is summarised in two calls, joined, with the file lists after", async () => {
  const session = newSession();
  session.appendMessage(user(sized(1000)));
  session.appendMessage(assistant([call("w", "write", { path: "/src/new.ts", content: "export {}" })], { stopReason: "toolUse" }));
  session.appendMessage(result("w", "write", "ok"));
  session.appendMessage(assistant(sized(2000)));
  session.appendMessage(user("fix the bug"));
  session.appendMessage(assistant([
    { type: "text", text: "looking" },
    call("r1", "read", { path: "/src/a.ts" }),
    call("r2", "read", { path: "/src/new.ts" }),
  ], { stopReason: "toolUse" }));
  session.appendMessage(result("r1", "read", sized(3000)));
  session.appendMessage(result("r2", "read", "short"));
  const edit = session.appendMessage(assistant([call("e", "edit", { path: "/src/b.ts", oldText: "a", newText: "b" })], { stopReason: "toolUse" }));
  session.appendMessage(result("e", "edit", sized(3000)));
  session.appendMessage(assistant("done"));

  const preparation = prepareCompaction(session.projection().entries, { keepRecentTokens: 5000 });
  assert.ok(preparation);
  assert.equal(preparation.firstKeptEntryId, edit);
  assert.equal(preparation.isSplitTurn, true);
  assert.deepEqual(preparation.messagesToSummarize.map((message) => message.role), ["user", "assistant", "toolResult", "assistant"]);
  assert.deepEqual(preparation.turnPrefixMessages.map((message) => message.role), ["user", "assistant", "toolResult", "toolResult"]);

  const model = fakeModel(
    assistant("HISTORY", { usage: usage(100, { input: 60, output: 40 }) }),
    assistant("PREFIX", { usage: usage(50, { input: 30, output: 20 }) }),
  );
  const controller = new AbortController();
  const compaction = await compact(preparation, model.complete, { customInstructions: "keep the paths", maxTokens: 4096, signal: controller.signal });

  assert.equal(model.requests.length, 2);
  const [history, prefix] = model.requests.map(promptOf);
  assert.equal(history, `<conversation>\n${serializeConversation(convertToLlm(preparation.messagesToSummarize))}\n</conversation>\n\n${SUMMARIZATION_PROMPT}\n\nAdditional focus: keep the paths`);
  assert.ok(!history.includes("fix the bug"));
  assert.equal(prefix, `# Conversation\n${serializeConversation(convertToLlm(preparation.turnPrefixMessages))}\n\n# Instructions\n${TURN_PREFIX_SUMMARIZATION_PROMPT}\n\nAdditional focus: keep the paths`);
  assert.ok(prefix.startsWith("# Conversation\n[User]: fix the bug\n\n[Assistant]: looking\n\n[Assistant tool calls]: read(path=\"/src/a.ts\"); read(path=\"/src/new.ts\")"));
  for (const request of model.requests) {
    assert.equal(request.maxTokens, 4096);
    assert.equal(request.signal, controller.signal);
  }

  // /src/new.ts was read and written: only listed as modified. /src/b.ts is in the kept part.
  assert.equal(compaction.summary, [
    "HISTORY",
    "---",
    "**Turn Context (split turn):**",
    "PREFIX",
    "<read-files>\n/src/a.ts\n</read-files>",
    "<modified-files>\n/src/new.ts\n</modified-files>",
  ].join("\n\n"));
  assert.deepEqual(compaction.details, { readFiles: ["/src/a.ts"], modifiedFiles: ["/src/new.ts"] });
  assert.equal(compaction.firstKeptEntryId, edit);
  assert.equal(compaction.tokensBefore, preparation.tokensBefore);
  assert.equal(compaction.usage?.totalTokens, 150);
  assert.equal(compaction.usage?.input, 90);
  assert.equal(compaction.usage?.output, 60);
});

test("a split turn without earlier history makes one call", async () => {
  const session = newSession();
  session.appendMessage(user(sized(100)));
  session.appendMessage(assistant([call("c1", "read", { path: "/big.txt" })], { stopReason: "toolUse" }));
  session.appendMessage(result("c1", "read", sized(10_000)));
  session.appendMessage(assistant(sized(100)));
  const preparation = prepareCompaction(session.projection().entries, { keepRecentTokens: 5000 });
  assert.ok(preparation);
  const model = fakeModel(assistant("PREFIX"));
  const compaction = await compact(preparation, model.complete);
  assert.equal(model.requests.length, 1);
  assert.ok(promptOf(model.requests[0]).startsWith("# Conversation\n"));
  assert.equal(compaction.summary, "No prior history.\n\n---\n\n**Turn Context (split turn):**\n\nPREFIX\n\n<read-files>\n/big.txt\n</read-files>");
});

test("a second compaction updates the previous summary and carries its file lists", async () => {
  const session = newSession();
  session.appendMessage(user(sized(5000)));
  session.appendMessage(assistant([call("r", "read", { path: "/a" }), call("e", "edit", { path: "/m", oldText: "1", newText: "2" })], { stopReason: "toolUse" }));
  session.appendMessage(result("r", "read", "contents"));
  session.appendMessage(result("e", "edit", "edited"));
  session.appendMessage(assistant(sized(5000)));
  session.appendMessage(user(sized(5000)));
  session.appendMessage(assistant(sized(5000)));

  const first = prepareCompaction(session.projection().entries, { keepRecentTokens: 8000 });
  assert.ok(first);
  const firstModel = fakeModel(assistant("FIRST"));
  const firstResult = await compact(first, firstModel.complete);
  assert.equal(promptOf(firstModel.requests[0]), `<conversation>\n${serializeConversation(convertToLlm(first.messagesToSummarize))}\n</conversation>\n\n${SUMMARIZATION_PROMPT}`);
  assert.equal(firstResult.summary, "FIRST\n\n<read-files>\n/a\n</read-files>\n\n<modified-files>\n/m\n</modified-files>");
  session.appendCompaction(firstResult);
  // The branch ends with the compaction: nothing to do.
  assert.equal(prepareCompaction(session.projection().entries, { keepRecentTokens: 1 }), null);

  session.appendMessage(user(sized(5000)));
  session.appendMessage(assistant([call("w", "write", { path: "/b", content: "x" }), call("r2", "read", { path: "/m" })], { stopReason: "toolUse" }));
  session.appendMessage(result("w", "write", "ok"));
  session.appendMessage(result("r2", "read", "ok"));
  session.appendMessage(assistant(sized(5000)));
  session.appendMessage(user(sized(5000)));
  session.appendMessage(assistant(sized(5000)));

  const second = prepareCompaction(session.projection().entries, { keepRecentTokens: 8000 });
  assert.ok(second);
  assert.equal(second.previousSummary, firstResult.summary);
  // The previous summary is not part of the conversation to summarise.
  assert.ok(second.messagesToSummarize.every((message) => message.role !== "compactionSummary"));
  const secondModel = fakeModel(assistant("SECOND"));
  const secondResult = await compact(second, secondModel.complete);
  const prompt = promptOf(secondModel.requests[0]);
  assert.equal(prompt, [
    `<conversation>\n${serializeConversation(convertToLlm(second.messagesToSummarize))}\n</conversation>`,
    `<previous-summary>\n${firstResult.summary}\n</previous-summary>`,
    UPDATE_SUMMARIZATION_PROMPT,
  ].join("\n\n"));
  assert.ok(!prompt.includes(COMPACTION_SUMMARY_PREFIX));
  assert.deepEqual(secondResult.details, { readFiles: ["/a"], modifiedFiles: ["/b", "/m"] });
  assert.equal(secondResult.summary, "SECOND\n\n<read-files>\n/a\n</read-files>\n\n<modified-files>\n/b\n/m\n</modified-files>");
});

test("errors, length stops and tool calls fail the compaction with pi's messages", async () => {
  const session = newSession();
  session.appendMessage(user(sized(5000)));
  session.appendMessage(assistant(sized(5000)));
  session.appendMessage(user(sized(5000)));
  session.appendMessage(assistant(sized(5000)));
  const preparation = prepareCompaction(session.projection().entries, { keepRecentTokens: 8000 });
  assert.ok(preparation);
  const run = (...replies: AssistantMessage[]) => compact(preparation, fakeModel(...replies).complete);

  await assert.rejects(run(assistant("", { stopReason: "error", errorMessage: "boom" })), { message: "Summarization failed: boom" });
  await assert.rejects(run(assistant("", { stopReason: "error" })), { message: "Summarization failed: Unknown error" });
  await assert.rejects(run(assistant("partial", { stopReason: "length" })), {
    message: "Summarization failed: generation hit the token cap and the summary is incomplete",
  });
  await assert.rejects(run(assistant([call("x", "read", { path: "/a" })], { stopReason: "toolUse" })), {
    message: "Summarization attempted to call a tool",
  });

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    compact(preparation, fakeModel(assistant("partial", { stopReason: "aborted" })).complete, { signal: controller.signal }),
    { name: "AbortError" },
  );

  // The split turn's second call has its own label.
  const split = newSession();
  split.appendMessage(user(sized(3000)));
  split.appendMessage(assistant(sized(3000)));
  split.appendMessage(user("go"));
  split.appendMessage(assistant([call("c", "bash", { command: "make" })], { stopReason: "toolUse" }));
  split.appendMessage(result("c", "bash", sized(6000)));
  split.appendMessage(assistant(sized(10)));
  const splitPreparation = prepareCompaction(split.projection().entries, { keepRecentTokens: 5000 });
  assert.ok(splitPreparation?.isSplitTurn && splitPreparation.messagesToSummarize.length > 0);
  await assert.rejects(
    compact(splitPreparation, fakeModel(assistant("ok"), assistant("", { stopReason: "error", errorMessage: "overloaded" })).complete),
    { message: "Turn prefix summarization failed: overloaded" },
  );
});

test("the conversation is serialized as [User] / [Assistant] / [Assistant tool calls] / [Tool result], without thinking", () => {
  const messages = convertToLlm([
    user("hello"),
    {
      role: "user",
      content: [{ type: "text", text: "a" }, { type: "image", data: "AAAA", mimeType: "image/png" }, { type: "text", text: "b" }],
      timestamp: 0,
    },
    assistant([
      { type: "thinking", thinking: "secret reasoning" },
      { type: "text", text: "first" },
      call("1", "read", { path: "/x" }),
      { type: "text", text: "second" },
      call("2", "bash", { command: "ls", timeout: 5 }),
    ], { stopReason: "toolUse" }),
    result("1", "read", "y".repeat(2500)),
    result("2", "bash", ""),
    assistant([call("3", "ls", {})], { stopReason: "toolUse" }),
    { role: "custom", customType: "capydesk-group", content: "from the group", display: true, timestamp: 0 },
  ]);
  const text = serializeConversation(messages);
  assert.equal(text, [
    "[User]: hello",
    "[User]: ab",
    "[Assistant]: first\nsecond",
    "[Assistant tool calls]: read(path=\"/x\"); bash(command=\"ls\", timeout=5)",
    `[Tool result]: ${"y".repeat(2000)}\n\n[... 500 more characters truncated]`,
    "[Assistant tool calls]: ls()",
    "[User]: from the group",
  ].join("\n\n"));
  assert.ok(!text.includes("secret reasoning"));
});
