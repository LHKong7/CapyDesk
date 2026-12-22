import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { AgentBridge, type AgentClient } from "../lib/agent/bridge";
import { SessionHistory } from "../lib/agent/history-store";
import type { AgentProcess } from "../lib/agent/agent-process";
import type { AgentMeta, HistoryPage, ServerMessage, TranscriptState } from "../lib/agent/protocol";

type Json = Record<string, unknown>;
interface Internals {
  agentProcess: AgentProcess | null;
  starting: Promise<AgentProcess> | null;
  history: SessionHistory | null;
  clients: Set<AgentClient>;
  transcript: TranscriptState;
  meta: AgentMeta;
  ensureStarted(): Promise<AgentProcess>;
  latestHistoryPage(agent: AgentProcess, history: SessionHistory): Promise<HistoryPage>;
  refreshFromAgent(agent: AgentProcess): Promise<void>;
  refreshSettledHistory(): Promise<void>;
  onAgentEvent(event: Json): void;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function page(text: string): HistoryPage {
  return { messages: [{ id: text, role: "assistant", content: text }], reviews: {}, olderCursor: null };
}

function fakePi(send: (command: Json) => Promise<unknown>): AgentProcess {
  return { alive: true, send } as unknown as AgentProcess;
}

function client() {
  const messages: ServerMessage[] = [];
  return { messages, client: { send: (message: ServerMessage) => { messages.push(message); } } };
}

async function setup(t: TestContext, log?: (message: string) => void) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "capydesk-history-bridge-"));
  const previous = process.env.CAPYDESK_STATE_DIR;
  process.env.CAPYDESK_STATE_DIR = directory;
  t.after(async () => {
    if (previous === undefined) delete process.env.CAPYDESK_STATE_DIR;
    else process.env.CAPYDESK_STATE_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  });
  const bridge = new AgentBridge({ log });
  const internal = bridge as unknown as Internals;
  internal.meta = { ...internal.meta, status: "idle" };
  return { bridge, internal, directory };
}

async function sessionFile(directory: string, sessionId: string) {
  const file = path.join(directory, `${sessionId}.jsonl`);
  await writeFile(file, [
    { type: "session", version: 3, id: sessionId, timestamp: "2026-11-18T00:00:00Z", cwd: directory },
    { type: "message", id: `${sessionId}-tail`, parentId: null, message: { role: "user", content: sessionId } },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  return file;
}

test("latest history uses only a durable since cursor and the RPC's actual branch leaf", async (t) => {
  const { internal, directory } = await setup(t);
  const file = await sessionFile(directory, "current");
  const history = new SessionHistory(file, "current");
  const requests: Json[] = [];
  const agent = fakePi(async (command) => {
    requests.push(command);
    return { entries: [], leafId: null };
  });
  assert.deepEqual(await internal.latestHistoryPage(agent, history), { messages: [], reviews: {}, olderCursor: null });
  assert.deepEqual(requests, [{ type: "get_entries", since: "current-tail" }]);
});

test("new sessions with only in-memory setup metadata do not read a nonexistent file", async (t) => {
  const { internal, directory } = await setup(t);
  const history = new SessionHistory(path.join(directory, "not-created.jsonl"), "new");
  const agent = fakePi(async (command) => {
    assert.deepEqual(command, { type: "get_entries" });
    return { entries: [{ type: "model_change", id: "setup", parentId: null }], leafId: "setup" };
  });
  assert.deepEqual(await internal.latestHistoryPage(agent, history), { messages: [], reviews: {}, olderCursor: null });
});

test("settled refresh never overwrites newer live events", async (t) => {
  const { internal } = await setup(t);
  const result = deferred<HistoryPage>();
  internal.agentProcess = fakePi(async () => ({}));
  internal.history = { epoch: "one" } as unknown as SessionHistory;
  internal.latestHistoryPage = () => result.promise;
  const observer = client();
  internal.clients.add(observer.client);
  const pending = internal.refreshSettledHistory();
  internal.onAgentEvent({ type: "agent_start" });
  internal.onAgentEvent({ type: "message_start", message: { role: "assistant", content: "live" } });
  result.resolve(page("stale"));
  await pending;
  assert.equal(internal.transcript.messages[0].content, "live");
  assert.equal(observer.messages.some((message) => message.type === "snapshot"), false);
});

test("history requests are directed and limited per client, without changing the live transcript", async (t) => {
  const { bridge, internal } = await setup(t);
  const first = deferred<HistoryPage>();
  let reads = 0;
  internal.agentProcess = fakePi(async () => ({}));
  internal.history = { epoch: "one", page: () => ++reads === 1 ? first.promise : Promise.resolve(page("other")) } as unknown as SessionHistory;
  const a = client();
  const b = client();
  internal.clients.add(a.client);
  internal.clients.add(b.client);
  const originalTranscript = internal.transcript;
  const pendingA = bridge.handle({ type: "load_history", epoch: "one", requestId: "a", cursor: "cursor" }, a.client);
  await bridge.handle({ type: "load_history", epoch: "one", requestId: "a-duplicate", cursor: "cursor" }, a.client);
  await bridge.handle({ type: "load_history", epoch: "one", requestId: "b", cursor: "cursor" }, b.client);
  assert.equal(reads, 2);
  assert.deepEqual(a.messages.map((message) => message.type), ["history_error"]);
  assert.deepEqual(b.messages.map((message) => message.type), ["history_page"]);
  first.resolve(page("first"));
  await pendingA;
  assert.deepEqual(a.messages.map((message) => message.type), ["history_error", "history_page"]);
  assert.equal(internal.transcript, originalTranscript);
  await bridge.handle({ type: "load_history", epoch: "one", requestId: "a-again", cursor: "cursor" }, a.client);
  assert.equal(reads, 3);
});

test("a history request finishing after a session switch returns only a directed error", async (t) => {
  const { bridge, internal } = await setup(t);
  const result = deferred<HistoryPage>();
  internal.agentProcess = fakePi(async () => ({}));
  internal.history = { epoch: "one", page: () => result.promise } as unknown as SessionHistory;
  const a = client();
  const b = client();
  internal.clients.add(a.client);
  internal.clients.add(b.client);
  const pending = bridge.handle({ type: "load_history", epoch: "one", requestId: "a", cursor: "cursor" }, a.client);
  internal.history = { epoch: "two" } as unknown as SessionHistory;
  result.resolve(page("old-session"));
  await pending;
  assert.deepEqual(a.messages.map((message) => message.type), ["history_error"]);
  assert.equal(b.messages.length, 0);
});

test("history I/O failures keep absolute session paths out of browser responses", async (t) => {
  const logs: string[] = [];
  const { bridge, internal } = await setup(t, (message) => logs.push(message));
  const privatePath = "/private/test-session/user/session.jsonl";
  internal.agentProcess = fakePi(async () => ({}));
  internal.history = { epoch: "one", page: async () => {
    throw new Error(`EACCES: permission denied, open '${privatePath}'`);
  } } as unknown as SessionHistory;
  const requester = client();
  await bridge.handle({ type: "load_history", epoch: "one", requestId: "io-error", cursor: "cursor" }, requester.client);
  assert.equal(requester.messages.length, 1);
  const response = requester.messages[0];
  assert.equal(response.type, "history_error");
  if (response.type !== "history_error") return;
  assert.equal(response.message.includes(privatePath), false);
  assert.equal(response.message.includes("EACCES"), false);
  assert.match(response.message, /历史|读取|加载/);
  assert.ok(logs.some((message) => message.includes(privatePath)));
});

test("startup refresh cannot overwrite a prompt that starts while history is being read", async (t) => {
  const { internal, directory } = await setup(t);
  const file = await sessionFile(directory, "startup");
  const entered = deferred<void>();
  const entries = deferred<{ entries: Json[]; leafId: string }>();
  const agent = fakePi(async (command) => {
    if (command.type === "get_state") return { sessionFile: file, sessionId: "startup" };
    if (command.type === "get_available_models") return { models: [] };
    if (command.type === "get_entries") { entered.resolve(); return entries.promise; }
    throw new Error(`Unexpected ${command.type}`);
  });
  internal.agentProcess = agent;
  const pending = internal.refreshFromAgent(agent);
  await entered.promise;
  internal.onAgentEvent({ type: "agent_start" });
  internal.onAgentEvent({ type: "message_start", message: { role: "assistant", content: "new live answer" } });
  entries.resolve({ entries: [], leafId: "startup-tail" });
  await pending;
  assert.equal(internal.transcript.messages.at(-1)?.content, "new live answer");
  assert.notEqual(internal.transcript.openIndex, null);
});

test("a superseded agent refresh cannot install its old session under the new history epoch", async (t) => {
  const { internal, directory } = await setup(t);
  const oldFile = await sessionFile(directory, "old");
  const newFile = await sessionFile(directory, "new");
  const entered = deferred<void>();
  const oldEntries = deferred<{ entries: Json[]; leafId: string }>();
  const oldPi = fakePi(async (command) => {
    if (command.type === "get_state") return { sessionFile: oldFile, sessionId: "old" };
    if (command.type === "get_available_models") return { models: [] };
    entered.resolve();
    return oldEntries.promise;
  });
  internal.agentProcess = oldPi;
  const oldRefresh = internal.refreshFromAgent(oldPi);
  await entered.promise;
  const newPi = fakePi(async (command) => command.type === "get_state"
    ? { sessionFile: newFile, sessionId: "new" }
    : command.type === "get_available_models" ? { models: [] }
    : { entries: [], leafId: "new-tail" });
  internal.agentProcess = newPi;
  await internal.refreshFromAgent(newPi);
  const newEpoch = internal.meta.history?.epoch;
  oldEntries.resolve({ entries: [], leafId: "old-tail" });
  await oldRefresh;
  assert.equal(internal.meta.sessionId, "new");
  assert.equal(internal.meta.history?.epoch, newEpoch);
  assert.deepEqual(internal.transcript.messages.map((message) => message.content), ["new"]);
});

test("ensureStarted waits for in-flight initialization even after the child is alive", async (t) => {
  const { internal } = await setup(t);
  const startup = deferred<AgentProcess>();
  const agent = fakePi(async () => ({}));
  internal.agentProcess = agent;
  internal.starting = startup.promise;
  let resolved = false;
  const pending = internal.ensureStarted().then(() => { resolved = true; });
  await new Promise<void>((done) => setImmediate(done));
  assert.equal(resolved, false);
  startup.resolve(agent);
  await pending;
  assert.equal(resolved, true);
});

test("a model whose provider refuses a recording stops being offered recordings", async (t) => {
  const { internal, directory } = await setup(t);
  const file = await sessionFile(directory, "voice");
  const agent = fakePi(async (command) => {
    if (command.type === "get_state") return { sessionFile: file, sessionId: "voice", model: { provider: "p", id: "omni", input: ["text"], audio: true } };
    if (command.type === "get_available_models") return { models: [{ provider: "p", id: "omni", input: ["text"], audio: true }, { provider: "p", id: "other", input: ["text", "image"], audio: true }] };
    return { entries: [], leafId: "voice-tail" };
  });
  internal.agentProcess = agent;
  await internal.refreshFromAgent(agent);
  assert.deepEqual(internal.meta.models.map((model) => model.audio), [true, true]);
  internal.onAgentEvent({ type: "audio_refused", provider: "p", id: "omni" });
  assert.deepEqual(internal.meta.models.map((model) => model.audio), [false, true]);
  assert.equal(internal.meta.model?.audio, false);
});
