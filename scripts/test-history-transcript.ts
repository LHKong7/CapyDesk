import assert from "node:assert/strict";
import test from "node:test";

import { applyEvent, boundTranscript, emptyTranscript, LIVE_MESSAGE_LIMIT, LIVE_TEXT_BUDGET, messageText } from "../lib/agent/transcript";
import { parseClientMessage } from "../lib/agent/agent-ws";
import type { ChatMessage } from "../lib/agent/protocol";

test("long live sessions release completed messages and tools while keeping call/result groups", () => {
  let state = emptyTranscript();
  for (let i = 0; i < 1000; i++) {
    const id = `tool-${i}`;
    const call: ChatMessage = { id: `message-${i}`, role: "assistant", content: [{ type: "toolCall", id, name: "screenshot", arguments: {} }] };
    state = applyEvent(state, { type: "message_start", message: call });
    state = applyEvent(state, { type: "message_end", message: call });
    state = applyEvent(state, { type: "tool_execution_start", toolCallId: id, toolName: "screenshot", args: {} });
    const result = { content: [{ type: "image" as const, mimeType: "image/jpeg", data: "", url: `/agent-images/${"a".repeat(64)}.jpeg` }] };
    state = applyEvent(state, { type: "tool_execution_end", toolCallId: id, toolName: "screenshot", result, isError: false });
    const message: ChatMessage = { id: `result-${i}`, role: "toolResult", toolCallId: id, ...result };
    state = applyEvent(state, { type: "message_start", message });
    state = applyEvent(state, { type: "message_end", message });
  }
  assert.ok(state.messages.length <= LIVE_MESSAGE_LIMIT);
  assert.ok(Object.keys(state.tools).length <= LIVE_MESSAGE_LIMIT / 2);
  assert.equal(state.messages[0].role, "assistant");
  for (let i = 0; i < state.messages.length; i += 2) {
    const call = state.messages[i];
    assert.ok(Array.isArray(call.content));
    const block = call.content[0];
    assert.equal(block.type, "toolCall");
    assert.equal(state.messages[i + 1].toolCallId, block.type === "toolCall" && block.id);
  }
  assert.ok(!JSON.stringify(state).includes('"tool-0"'));
});

test("trimming adjusts openIndex so subsequent stream deltas land on the same live message", () => {
  let state = emptyTranscript();
  for (let i = 0; i < 80; i++) {
    state = applyEvent(state, { type: "message_end", message: { id: `m-${i}`, role: "user", content: `message ${i}` } });
  }
  state = applyEvent(state, { type: "message_start", message: { id: "streaming", role: "assistant", content: [] } });
  state = applyEvent(state, { type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } });
  for (const delta of ["hello", " ", "你好"]) {
    state = applyEvent(state, { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta } });
  }
  assert.equal(state.openIndex, state.messages.length - 1);
  assert.equal(state.messages[state.openIndex!].id, "streaming");
  assert.equal(messageText(state.messages[state.openIndex!]), "hello 你好");
  state = applyEvent(state, { type: "message_end", message: { id: "streaming", role: "assistant", content: "hello 你好" } });
  assert.equal(state.openIndex, null);
  assert.equal(state.messages.filter((message) => message.id === "streaming").length, 1);
});

test("active approval/tool source stays pinned until its tool completes", () => {
  const call: ChatMessage = { id: "approval-source", role: "assistant", content: [{ type: "toolCall", id: "pending", name: "bash", arguments: { command: "echo ok" } }] };
  let state = applyEvent(emptyTranscript(), { type: "message_end", message: call });
  state = applyEvent(state, { type: "tool_execution_start", toolCallId: "pending", toolName: "bash", args: { command: "echo ok" } });
  for (let i = 0; i < 70; i++) state = applyEvent(state, { type: "message_end", message: { role: "user", content: String(i) } });
  assert.equal(state.messages[0].id, "approval-source");
  assert.equal(state.tools.pending.status, "running");
  state = applyEvent(state, { type: "tool_execution_end", toolCallId: "pending", toolName: "bash", result: { content: [] }, isError: false });
  assert.ok(state.messages.length <= LIVE_MESSAGE_LIMIT);
  assert.equal(state.tools.pending, undefined);
});

test("byte budget releases old large text but preserves a single oversized message intact", () => {
  const messages = Array.from({ length: 10 }, (_, i) => ({ role: "user", id: `large-${i}`, content: "x".repeat(100_000) }));
  const state = boundTranscript({ messages, openIndex: null, tools: {} });
  assert.ok(state.messages.length < 10);
  assert.ok(JSON.stringify(state).length * 2 < LIVE_TEXT_BUDGET + 1000);
  const huge = { role: "user", content: "汉".repeat(LIVE_TEXT_BUDGET) };
  const single = boundTranscript({ messages: [huge], openIndex: null, tools: {} });
  assert.strictEqual(single.messages[0], huge);
});

test("history request envelopes reject malformed and oversized cursors", () => {
  const valid = { type: "load_history", requestId: "req-1", epoch: "session-epoch" };
  assert.deepEqual(parseClientMessage(JSON.stringify(valid)), valid);
  for (const patch of [{ requestId: "" }, { epoch: 3 }, { cursor: {} }, { cursor: "x".repeat(4097) }]) {
    assert.equal(parseClientMessage(JSON.stringify({ ...valid, ...patch })), null);
  }
});
