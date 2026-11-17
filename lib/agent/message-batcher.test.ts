import assert from "node:assert/strict";
import test from "node:test";

import { createAgentMessageBatcher } from "./message-batcher";
import type { AgentSnapshot, ServerMessage } from "./protocol";
import { messageText } from "./transcript";

function snapshot(text = "", sessionId = "first"): AgentSnapshot {
  return {
    status: "running",
    model: null,
    models: [],
    approvalMode: "user",
    queue: { steering: [], followUp: [] },
    pendingRequests: [],
    reviews: {},
    userControl: false,
    configuredProviders: [],
    customProviders: [],
    sessionId,
    transcript: {
      messages: [{ role: "assistant", content: [{ type: "text", text }] }],
      openIndex: 0,
      tools: {},
    },
  };
}

function delta(text: string): ServerMessage {
  return {
    type: "event",
    event: {
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text },
    },
  };
}

function fakeScheduler() {
  const frames = new Set<() => void>();
  const timers = new Set<() => void>();
  const schedule = (callbacks: Set<() => void>, callback: () => void) => {
    callbacks.add(callback);
    return () => { callbacks.delete(callback); };
  };
  return {
    frames,
    timers,
    frame: (callback: () => void) => schedule(frames, callback),
    fallback: (callback: () => void) => schedule(timers, callback),
  };
}

function next(callbacks: Set<() => void>) {
  const callback = callbacks.values().next().value;
  assert.ok(callback, "Expected a scheduled callback");
  return callback;
}

test("hidden tabs keep one pending render and preserve every streamed delta", () => {
  const scheduler = fakeScheduler();
  const published: (AgentSnapshot | null)[] = [];
  const batcher = createAgentMessageBatcher((state) => published.push(state), scheduler);
  batcher.push({ type: "snapshot", snapshot: snapshot() });

  const chunks = Array.from({ length: 10_000 }, (_, i) => `${i}:你好 `);
  for (const chunk of chunks) batcher.push(delta(chunk));

  // Simulate a hidden tab: no animation frames run during a long stream.
  assert.equal(published.length, 0);
  assert.equal(scheduler.frames.size, 1);
  assert.equal(scheduler.timers.size, 1);
  next(scheduler.timers)();

  assert.equal(published.length, 1);
  const result = published[0];
  assert.ok(result);
  assert.equal(messageText(result.transcript.messages[0]), chunks.join(""));
  assert.equal(result.transcript.openIndex, 0);
  assert.equal(scheduler.frames.size, 0);
  assert.equal(scheduler.timers.size, 0);
});

test("a normal animation frame cancels the fallback and later events form a new batch", () => {
  const scheduler = fakeScheduler();
  const published: (AgentSnapshot | null)[] = [];
  const batcher = createAgentMessageBatcher((state) => published.push(state), scheduler);
  batcher.push({ type: "snapshot", snapshot: snapshot("hello") });
  const staleFallback = next(scheduler.timers);
  next(scheduler.frames)();
  staleFallback();
  assert.equal(published.length, 1);
  assert.equal(scheduler.timers.size, 0);

  batcher.push(delta(" world"));
  batcher.push({ type: "meta", meta: { userControl: true } });
  next(scheduler.frames)();
  const result = published[1];
  assert.ok(result);
  assert.equal(messageText(result.transcript.messages[0]), "hello world");
  assert.equal(result.userControl, true);
  assert.equal(published.length, 2);
});

test("a reconnect snapshot replaces unrendered old-session events in arrival order", () => {
  const scheduler = fakeScheduler();
  const published: (AgentSnapshot | null)[] = [];
  const batcher = createAgentMessageBatcher((state) => published.push(state), scheduler);
  batcher.push({ type: "snapshot", snapshot: snapshot("old ") });
  batcher.push(delta("discarded by the next snapshot"));
  batcher.push({ type: "snapshot", snapshot: snapshot("new ", "second") });
  batcher.push(delta("session"));
  batcher.push({ type: "meta", meta: { status: "idle" } });
  next(scheduler.timers)();

  assert.equal(published.length, 1);
  const result = published[0];
  assert.ok(result);
  assert.equal(result.sessionId, "second");
  assert.equal(result.status, "idle");
  assert.equal(result.transcript.messages.length, 1);
  assert.equal(messageText(result.transcript.messages[0]), "new session");
});

test("effect cleanup cancels work and ignores late callbacks and messages", () => {
  const scheduler = fakeScheduler();
  const published: (AgentSnapshot | null)[] = [];
  const batcher = createAgentMessageBatcher((state) => published.push(state), scheduler);
  batcher.push({ type: "snapshot", snapshot: snapshot("before cleanup") });
  const lateFrame = next(scheduler.frames);
  const lateFallback = next(scheduler.timers);
  batcher.dispose();
  assert.equal(scheduler.frames.size, 0);
  assert.equal(scheduler.timers.size, 0);

  // A Strict Mode re-setup owns a separate batcher; callbacks from the old
  // effect must not publish over its snapshot or schedule more work.
  const replacement = createAgentMessageBatcher((state) => published.push(state), scheduler);
  replacement.push({ type: "snapshot", snapshot: snapshot("after setup", "replacement") });
  lateFrame();
  lateFallback();
  batcher.push(delta("late data"));
  assert.equal(published.length, 0);
  assert.equal(scheduler.frames.size, 1);
  assert.equal(scheduler.timers.size, 1);
  next(scheduler.frames)();
  assert.equal(published.length, 1);
  assert.equal(published[0]?.sessionId, "replacement");
});

test("history responses never replace or schedule a render of the live transcript", () => {
  const scheduler = fakeScheduler();
  const published: (AgentSnapshot | null)[] = [];
  const batcher = createAgentMessageBatcher((state) => published.push(state), scheduler);
  batcher.push({ type: "snapshot", snapshot: snapshot("live") });
  next(scheduler.frames)();
  batcher.push({
    type: "history_page",
    requestId: "old-page",
    epoch: "first",
    page: { messages: [{ id: "old", role: "user", content: "historical" }], reviews: {}, olderCursor: null },
  });
  batcher.push({ type: "history_error", requestId: "old-page", epoch: "first", message: "page unavailable" });
  assert.equal(scheduler.frames.size, 0);
  assert.equal(scheduler.timers.size, 0);
  assert.equal(published.length, 1);
  assert.equal(messageText(published[0]!.transcript.messages[0]), "live");
  batcher.dispose();
});
