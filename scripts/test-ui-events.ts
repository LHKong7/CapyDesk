import assert from "node:assert/strict";
import { test } from "node:test";

import type { AgentEvent, AssistantStreamEvent, ChatMessage, TranscriptState } from "../lib/agent/protocol";
import { applyEvent, emptyTranscript } from "../lib/agent/transcript";
import { toUiEvent } from "../lib/agent/ui-event";

test("stream deltas omit cumulative SDK snapshots and unused RPC usage", () => {
  const cumulative = { role: "assistant", content: [{ type: "text", text: "prior text ".repeat(10000) }] };
  const raw = {
    type: "message_update",
    message: cumulative,
    usage: { input: 120, output: 50 },
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "new text", partial: cumulative },
  };
  const projected = toUiEvent(raw);
  assert.deepEqual(projected, {
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "new text" },
  });
  assert.ok(JSON.stringify(projected).length < JSON.stringify(raw).length / 1000);
});

test("all browser-supported stream variants keep their content and tool-call identity", () => {
  const variants: AssistantStreamEvent[] = [
    { type: "text_start", contentIndex: 0 },
    { type: "text_delta", contentIndex: 0, delta: "hello" },
    { type: "text_end", contentIndex: 0, content: "hello" },
    { type: "thinking_start", contentIndex: 1 },
    { type: "thinking_delta", contentIndex: 1, delta: "considering" },
    { type: "thinking_end", contentIndex: 1, content: "considering" },
    { type: "toolcall_start", contentIndex: 2, id: "call-1", toolName: "screenshot" },
    { type: "toolcall_delta", contentIndex: 2, delta: "{}" },
    { type: "toolcall_end", contentIndex: 2, toolCall: { type: "toolCall", id: "call-1", name: "screenshot", arguments: {} } },
  ];
  for (const event of variants) {
    const projected = toUiEvent({ type: "message_update", assistantMessageEvent: { ...event, partial: { content: [] } } });
    assert.deepEqual(projected, { type: "message_update", assistantMessageEvent: event });
  }
});

function stableTranscript(state: TranscriptState) {
  return {
    ...state,
    tools: Object.fromEntries(Object.entries(state.tools).map(([id, tool]) => {
      const { startedAt: _clock, ...rest } = tool;
      void _clock;
      return [id, rest];
    })),
  };
}

test("real RPC turn/run shapes retain the same full transcript without repeated screenshot batches", () => {
  const assistant: ChatMessage = {
    role: "assistant",
    content: [{ type: "toolCall", id: "shot-1", name: "screenshot", arguments: {} }],
  };
  const content = [{ type: "image" as const, mimeType: "image/jpeg", data: "A".repeat(256 * 1024) }];
  const details = { screenshot: { width: 1280, height: 800, desktopWidth: 1600, desktopHeight: 1000 } };
  const result: ChatMessage = { role: "toolResult", toolCallId: "shot-1", toolName: "screenshot", content, details, durationMs: 123 };
  const raw = [
    { type: "agent_start" },
    { type: "turn_start" },
    { type: "message_start", message: { role: "assistant", content: [] } },
    { type: "message_end", message: assistant },
    { type: "tool_execution_start", toolCallId: "shot-1", toolName: "screenshot", args: {} },
    { type: "tool_execution_end", toolCallId: "shot-1", toolName: "screenshot", result: { content, details }, isError: false, durationMs: 123 },
    { type: "message_start", message: result },
    { type: "message_end", message: result },
    { type: "turn_end", message: assistant, toolResults: [result] },
    { type: "agent_end", messages: [assistant, result], willRetry: false },
    { type: "agent_settled", aborted: false },
  ];
  const projected = raw.map(toUiEvent).filter((event): event is AgentEvent => event !== null);
  const before = raw.reduce((state, event) => applyEvent(state, event as AgentEvent), emptyTranscript());
  const after = projected.reduce(applyEvent, emptyTranscript());
  assert.deepEqual(stableTranscript(after), stableTranscript(before));
  assert.strictEqual(after.messages[1], result);
  assert.strictEqual((toUiEvent({ type: "message_end", message: result }) as { message: ChatMessage }).message, result);
  assert.deepEqual(projected[8], { type: "turn_end" });
  assert.deepEqual(projected[9], { type: "agent_end" });
  const rawBytes = Buffer.byteLength(JSON.stringify(raw));
  const projectedBytes = Buffer.byteLength(JSON.stringify(projected));
  assert.ok(projectedBytes < rawBytes * 0.61);
  console.log(`RPC screenshot fixture: ${rawBytes} → ${projectedBytes} bytes (${Math.round((1 - projectedBytes / rawBytes) * 100)}% less), full message images retained`);
});

test("tool updates retain output, geometry and timing while dropping non-protocol fields", () => {
  const content = [{ type: "text" as const, text: "still running" }];
  const details = { point: { x: 20, y: 30 } };
  const update = toUiEvent({
    type: "tool_execution_update", toolCallId: "1", toolName: "bash", args: { command: "echo test" },
    partialResult: { content, details, unusedSnapshot: "extra" }, internal: "unused",
  });
  assert.deepEqual(update, {
    type: "tool_execution_update", toolCallId: "1", toolName: "bash", args: { command: "echo test" },
    partialResult: { content, details },
  });
  const finished = toUiEvent({
    type: "tool_execution_end", toolCallId: "1", toolName: "bash",
    result: { content, details }, isError: true, durationMs: 45, internal: "unused",
  });
  assert.deepEqual(finished, {
    type: "tool_execution_end", toolCallId: "1", toolName: "bash",
    result: { content, details }, isError: true, durationMs: 45,
  });
});

test("bridge-only events are not forwarded, and queue/settlement signals remain intact", () => {
  for (const type of ["entry_appended", "extension_error", "auto_retry_start", "compaction_end", "session_info_changed", "future_event"]) {
    assert.equal(toUiEvent({ type, entry: { data: "internal" } }), null);
  }
  assert.deepEqual(toUiEvent({ type: "queue_update", steering: ["now"], followUp: ["later"] }), {
    type: "queue_update", steering: ["now"], followUp: ["later"],
  });
  assert.deepEqual(toUiEvent({ type: "agent_settled", aborted: true, ignored: "unused" }), { type: "agent_settled", aborted: true });
});
