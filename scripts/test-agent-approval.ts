import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { AgentBridge } from "../lib/agent/bridge";
import type { AgentProcess } from "../lib/agent/agent-process";
import type { HostReply, HostRequestRecord } from "../lib/agent/capyspark-protocol";
import type { AgentMeta } from "../lib/agent/protocol";

interface Internals {
  agentProcess: AgentProcess | null;
  meta: AgentMeta;
  permissionOptions: Map<string, unknown>;
  startAgent(): Promise<AgentProcess>;
  onHostRequest(request: HostRequestRecord): void;
  onAgentEvent(event: Record<string, unknown>): void;
  onAgentExit(agent: AgentProcess, stderr: string, code: number | null): void;
}

function fakeProcess() {
  const replies: { id: string; reply: HostReply }[] = [];
  const commands: Record<string, unknown>[] = [];
  let stopped = false;
  const process = {
    get alive() { return !stopped; },
    respondHost(id: string, reply: HostReply) { replies.push({ id, reply }); },
    async send(command: Record<string, unknown>) { commands.push(command); return {}; },
    async stop() { stopped = true; },
  } as AgentProcess;
  return { process, replies, commands };
}

function permission(path: string, id = "h1"): HostRequestRecord {
  return {
    // StdioHost starts its counter at one in every new worker process.
    id,
    request: {
      kind: "permission",
      title: `Write ${path}`,
      toolCallId: `write-${path}`,
      toolName: "write",
      args: { path, content: "test" },
      reason: "approval",
      choices: ["allow", "deny"],
    },
  };
}

async function setup(t: TestContext) {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "anywhere-approval-"));
  const bridge = new AgentBridge({ stateDir, profile: { id: "test", name: "Test", desktop: { mode: "none" } } });
  const internal = bridge as unknown as Internals;
  t.after(async () => {
    await bridge.shutdown();
    await rm(stateDir, { recursive: true, force: true });
  });
  return { bridge, internal };
}

test("a delayed approval from before a worker restart cannot approve its new request", async (t) => {
  const { bridge, internal } = await setup(t);
  const oldWorker = fakeProcess();
  const newWorker = fakeProcess();
  internal.agentProcess = oldWorker.process;
  internal.meta = { ...internal.meta, status: "running" };
  internal.onHostRequest(permission("before-restart.txt"));
  const oldCard = bridge.snapshot().pendingRequests[0];
  assert.ok(oldCard);
  const delayedResponse = { type: "ui_response" as const, id: oldCard.id, value: "允许" };

  // Exercise the bridge's real restart/cancellation path, substituting only
  // process startup so this regression needs neither a model nor a desktop.
  internal.startAgent = async () => {
    internal.agentProcess = newWorker.process;
    internal.meta = { ...internal.meta, status: "idle" };
    return newWorker.process;
  };
  await bridge.handle({ type: "restart" });
  assert.equal(oldWorker.process.alive, false);
  assert.deepEqual(oldWorker.replies, [{ id: "h1", reply: { cancelled: true } }]);
  assert.deepEqual(bridge.snapshot().pendingRequests, []);

  internal.onHostRequest(permission("after-restart.txt"));
  const newCard = bridge.snapshot().pendingRequests[0];
  assert.equal(newCard.approval?.args.path, "after-restart.txt");
  await bridge.handle(delayedResponse);
  assert.deepEqual(newWorker.replies, [], "the old card must not answer the new worker's request");
  assert.equal(bridge.snapshot().pendingRequests[0]?.id, newCard.id, "the new card must remain pending");

  await bridge.handle({ type: "ui_response", id: newCard.id, value: "允许" });
  assert.deepEqual(newWorker.replies, [{ id: "h1", reply: { choice: "allow" } }]);
  assert.deepEqual(bridge.snapshot().pendingRequests, []);
});

test("a worker withdrawal removes its card, and the remaining card cancels the correct RPC request", async (t) => {
  const { bridge, internal } = await setup(t);
  const worker = fakeProcess();
  internal.agentProcess = worker.process;
  internal.onHostRequest(permission("withdrawn.txt", "h1"));
  internal.onHostRequest(permission("remaining.txt", "h2"));
  const [withdrawn, remaining] = bridge.snapshot().pendingRequests;

  internal.onAgentEvent({ type: "host_request_cancelled", id: "h1" });
  assert.deepEqual(bridge.snapshot().pendingRequests.map((request) => request.id), [remaining.id]);
  assert.equal(internal.permissionOptions.size, 1);
  await bridge.handle({ type: "ui_response", id: withdrawn.id, value: "允许" });
  assert.deepEqual(worker.replies, [], "a withdrawn card cannot send a reply");

  await bridge.handle({ type: "ui_response", id: remaining.id, cancelled: true });
  assert.deepEqual(worker.replies, [{ id: "h2", reply: { cancelled: true } }]);
  assert.deepEqual(bridge.snapshot().pendingRequests, []);
  assert.equal(internal.permissionOptions.size, 0);
});

test("abort cancels all pending cards using worker RPC ids", async (t) => {
  const { bridge, internal } = await setup(t);
  const worker = fakeProcess();
  internal.agentProcess = worker.process;
  internal.onHostRequest(permission("first.txt", "h1"));
  internal.onHostRequest(permission("second.txt", "h2"));
  const cards = bridge.snapshot().pendingRequests;

  await bridge.handle({ type: "abort" });
  assert.deepEqual(worker.replies, [
    { id: "h1", reply: { cancelled: true } },
    { id: "h2", reply: { cancelled: true } },
  ]);
  assert.deepEqual(worker.commands, [{ type: "abort" }]);
  assert.deepEqual(bridge.snapshot().pendingRequests, []);
  assert.equal(internal.permissionOptions.size, 0);
  for (const card of cards) await bridge.handle({ type: "ui_response", id: card.id, value: "允许" });
  assert.equal(worker.replies.length, 2, "late answers cannot revive cancelled cards");
});

test("an unexpected worker exit releases its cards and ignores their delayed replies", async (t) => {
  const { bridge, internal } = await setup(t);
  const oldWorker = fakeProcess();
  internal.agentProcess = oldWorker.process;
  internal.onHostRequest(permission("before-crash.txt"));
  const oldCard = bridge.snapshot().pendingRequests[0];

  internal.onAgentExit(oldWorker.process, "", 1);
  assert.deepEqual(bridge.snapshot().pendingRequests, []);
  assert.equal(internal.permissionOptions.size, 0, "no old process is retained by an approval mapping");

  const newWorker = fakeProcess();
  internal.agentProcess = newWorker.process;
  internal.onHostRequest(permission("after-crash.txt"));
  const newCard = bridge.snapshot().pendingRequests[0];
  await bridge.handle({ type: "ui_response", id: oldCard.id, value: "允许" });
  assert.deepEqual(newWorker.replies, []);
  assert.equal(bridge.snapshot().pendingRequests[0]?.id, newCard.id);
  await bridge.handle({ type: "ui_response", id: newCard.id, value: "允许" });
  assert.deepEqual(newWorker.replies, [{ id: "h1", reply: { choice: "allow" } }]);
});
