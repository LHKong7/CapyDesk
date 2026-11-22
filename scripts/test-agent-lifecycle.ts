/**
 * Agent processes over their lifetime, through a real AgentRegistry with a
 * stand-in for CapySpark (scripts/fixtures/fake-capyspark-worker.mjs, run as
 * ANYWHERE_CAPYSPARK_ENTRY): what happens when an agent is deleted, stopped,
 * crashes or is asked twice while it starts.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import type { AgentClient } from "../lib/agent/bridge";
import type { ServerMessage } from "../lib/agent/protocol";
import { AgentRegistry } from "../lib/agent/registry";

const GiB = 1024 ** 3;
const FAKE_WORKER = path.join(import.meta.dirname, "fixtures", "fake-capyspark-worker.mjs");
const FAKE_VARIABLES = ["FAKE_LOG", "FAKE_READY_DELAY", "FAKE_START_DELAY", "FAKE_RUN_MS", "FAKE_CRASH_ON", "ANYWHERE_CAPYSPARK_ENTRY"];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition: () => boolean, what: string, timeoutMs = 5_000) {
  const end = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

interface Logged {
  pid: number;
  event: "spawned" | "command";
  agentId?: string;
  type?: string;
  message?: string;
  behavior?: string;
  inject?: unknown;
}

function setup(t: TestContext, { maxRunningAgents = 8 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-lifecycle-"));
  const logFile = path.join(dir, "fake.log");
  const saved = Object.fromEntries(FAKE_VARIABLES.map((name) => [name, process.env[name]]));
  process.env.ANYWHERE_CAPYSPARK_ENTRY = FAKE_WORKER;
  process.env.FAKE_LOG = logFile;
  const registry = new AgentRegistry({
    stateDir: dir,
    limits: { total: 8 * GiB, maxRunningAgents, maxDesktops: 0 },
    idleStopMs: 0,
    homePath: dir,
  });
  // No model gateway process: tokens are only handed to the fake worker.
  Object.assign(registry.gateway as unknown as Record<string, unknown>, {
    issueToken: async () => "token",
    revokeToken: () => {},
    stop: async () => {},
    credentialsChanged: async () => {},
  });
  const messages: ServerMessage[] = [];
  const client: AgentClient = { send: (message) => void messages.push(message) };
  registry.addClient(client);
  const log = (): Logged[] => (fs.existsSync(logFile)
    ? fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
    : []);
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const pids = () => [...new Set(log().filter((entry) => entry.event === "spawned").map((entry) => entry.pid))];
  t.after(async () => {
    await registry.shutdown().catch(() => {});
    for (const pid of pids()) if (alive(pid)) process.kill(pid, "SIGKILL");
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const send = (message: Record<string, unknown>) => registry.handle(message as never, client);
  const request = async (message: Record<string, unknown>) => {
    const requestId = `r${Math.random()}`;
    await send({ ...message, requestId });
    const found = messages.find((m) => (m as { requestId?: string }).requestId === requestId) as { error?: string; agentId?: string; data?: unknown } | undefined;
    if (found?.error) throw new Error(found.error);
    return found;
  };
  const createAgent = async (name: string) => (await request({ type: "create_agent", profile: { name, desktop: { mode: "none" } } }))!.agentId as string;
  const createGroup = async (members: string[]) => {
    const created = await request({ type: "create_group", group: { name: "G", members, host: members[0] } });
    const groupId = (created!.data as { groupId: string }).groupId;
    await send({ type: "subscribe_group", groupId });
    return groupId;
  };
  const commands = (agentId: string, type?: string) =>
    log().filter((entry) => entry.event === "command" && entry.agentId === agentId && (!type || entry.type === type));
  const posted = () => messages
    .filter((m): m is Extract<ServerMessage, { type: "group_message" }> => m.type === "group_message")
    .map((m) => `${m.message.from === "user" || m.message.from === "system" ? m.message.from : "member"}: ${m.message.text}`);
  return { registry, messages, send, request, createAgent, createGroup, commands, posted, pids, alive };
}

test("a group member deleted while it waits for a run slot never starts", async (t) => {
  const h = setup(t, { maxRunningAgents: 2 });
  const busy = await h.createAgent("Busy");
  const alpha = await h.createAgent("Alpha");
  const groupId = await h.createGroup([alpha]);
  const instance = `g-${groupId}-${alpha}`;
  process.env.FAKE_RUN_MS = "1500";
  await h.send({ type: "prompt", agentId: busy, text: "long task" });
  await until(() => h.registry.get(busy)?.status === "running", "the busy agent to run");
  process.env.FAKE_RUN_MS = "30";
  await h.send({ type: "group_post", groupId, text: "hello" });
  await until(() => h.registry.queued(instance), "the member to wait for a slot");

  await h.send({ type: "delete_agent", agentId: alpha });
  assert.equal(h.registry.queued(instance), false, "it stops waiting");
  await until(() => h.registry.get(busy)?.status === "idle", "the busy agent to finish", 5_000);
  await sleep(600);
  assert.deepEqual(h.commands(instance), [], "the deleted member's process never started");
});

test("an agent deleted while its process starts leaves no process behind", async (t) => {
  const h = setup(t);
  const alpha = await h.createAgent("Alpha");
  process.env.FAKE_READY_DELAY = "500";
  // The prompt fails once the agent is gone.
  const prompt = h.send({ type: "prompt", agentId: alpha, text: "do something" }).then(() => "sent", (error: Error) => error.message);
  await until(() => h.pids().length === 1, "the process to spawn");
  await h.send({ type: "delete_agent", agentId: alpha });
  assert.equal(await prompt, "这个 agent 已不存在。");
  await sleep(800);
  assert.deepEqual(h.commands(alpha, "prompt"), [], "no prompt reached it");
  assert.deepEqual(h.pids().filter(h.alive), [], "its process was stopped");
});

test("stopping the group while a member starts: nothing is delivered and no answer is posted", async (t) => {
  const h = setup(t);
  const alpha = await h.createAgent("Alpha");
  const groupId = await h.createGroup([alpha]);
  const instance = `g-${groupId}-${alpha}`;
  process.env.FAKE_READY_DELAY = "600";
  await h.send({ type: "group_post", groupId, text: "please write the report" });
  await until(() => h.pids().length === 1, "the member's process to spawn");
  await h.send({ type: "group_stop", groupId });
  await until(() => h.registry.get(instance)?.status === "idle", "the member to be up");
  await sleep(300);
  assert.deepEqual(h.commands(instance, "inject"), [], "no group messages injected");
  assert.deepEqual(h.commands(instance, "prompt"), [], "no prompt sent");
  assert.ok(!h.posted().some((line) => line.startsWith("member:")), "no answer posted after the stop");
});

test("a member whose process dies mid-run: the group says so, and the next request runs", async (t) => {
  const h = setup(t);
  const alpha = await h.createAgent("Alpha");
  const groupId = await h.createGroup([alpha]);
  const instance = `g-${groupId}-${alpha}`;
  process.env.FAKE_CRASH_ON = instance;
  await h.send({ type: "group_post", groupId, text: "first" });
  await until(() => h.posted().some((line) => line.includes("没有完成回答")), "the notice");
  process.env.FAKE_CRASH_ON = "";
  await h.send({ type: "group_post", groupId, text: "second" });
  await until(() => h.posted().some((line) => line === "member: answer from " + instance + " to: second"), "the answer to the second message");
  const summary = h.registry.groups.summaries().find((group) => group.id === groupId)!;
  assert.deepEqual(summary.working ?? [], [], "nobody is left working");
});

test("saving a key while a member waits for a slot returns at once and doesn't restart it", async (t) => {
  const h = setup(t, { maxRunningAgents: 2 });
  const busy = await h.createAgent("Busy");
  const alpha = await h.createAgent("Alpha");
  const groupId = await h.createGroup([alpha]);
  const instance = `g-${groupId}-${alpha}`;
  process.env.FAKE_RUN_MS = "1500";
  await h.send({ type: "prompt", agentId: busy, text: "long task" });
  await until(() => h.registry.get(busy)?.status === "running", "the busy agent to run");
  process.env.FAKE_RUN_MS = "30";
  await h.send({ type: "group_post", groupId, text: "hello" });
  await until(() => h.registry.queued(instance), "the member to wait for a slot");

  const started = Date.now();
  await h.send({ type: "set_api_key", agentId: "main", provider: "openai", key: "sk-test" });
  assert.ok(Date.now() - started < 500, `set_api_key took ${Date.now() - started} ms`);
  await until(() => h.posted().some((line) => line.startsWith("member:")), "the member's answer", 6_000);
  assert.equal(new Set(h.commands(instance, "get_state").map((entry) => entry.pid)).size, 1, "the member started once");
});

test("a second message right after the first queues behind the run CapySpark already started", async (t) => {
  const h = setup(t);
  const alpha = await h.createAgent("Alpha");
  // agent_start comes late (compaction, MCP setup); long enough that a busy machine doesn't read
  // the answer, agent_start and agent_settled at once (then the run is rightly over already).
  process.env.FAKE_START_DELAY = "1500";
  process.env.FAKE_RUN_MS = "1000";
  await h.send({ type: "prompt", agentId: alpha, text: "first" });
  assert.equal(h.registry.get(alpha)?.status, "running", "working as soon as CapySpark took the prompt");
  await h.send({ type: "prompt", agentId: alpha, text: "second" });
  const prompts = h.commands(alpha, "prompt");
  assert.deepEqual(prompts.map((entry) => [entry.message, entry.behavior]), [["first", "steer"], ["second", "steer"]]);
  assert.ok(!h.messages.some((m) => m.type === "error" || JSON.stringify(m).includes("Agent is busy")), "nothing was refused");
});

test("an idle stop and a new start at the same time: the new process keeps its token and its status", async (t) => {
  const h = setup(t);
  const issued: string[] = [];
  const revoked: string[] = [];
  Object.assign(h.registry.gateway as unknown as Record<string, unknown>, {
    issueToken: async () => {
      issued.push(`token-${issued.length + 1}`);
      return issued.at(-1);
    },
    revokeToken: (token: string) => void revoked.push(token),
  });
  const alpha = await h.createAgent("Alpha");
  process.env.FAKE_RUN_MS = "30";
  await h.send({ type: "prompt", agentId: alpha, text: "first" });
  const bridge = h.registry.get(alpha)!;
  await until(() => bridge.status === "idle", "the first run to settle");
  // The old process takes a while to stop (it gets 3 s before SIGKILL).
  const old = (bridge as unknown as { agentProcess: { stop(): Promise<void> } }).agentProcess;
  const stop = old.stop.bind(old);
  old.stop = async () => {
    await sleep(400);
    await stop();
  };

  const stopping = bridge.stopIfIdle();
  await sleep(50);
  await h.send({ type: "prompt", agentId: alpha, text: "second" });
  assert.equal(await stopping, true);
  assert.deepEqual(issued, ["token-1", "token-2"]);
  assert.deepEqual(revoked, ["token-1"], "only the stopped process's token was revoked");
  assert.notEqual(bridge.status, "stopped", "the new process's status stands");
  await until(() => bridge.status === "idle", "the second run to settle");
  assert.equal(h.pids().filter(h.alive).length, 1, "one process, the new one");
  assert.deepEqual(h.commands(alpha, "prompt").map((entry) => entry.message), ["first", "second"]);
});
