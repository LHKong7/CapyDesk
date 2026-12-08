import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { AGENT_TEMPLATES, needsRestart, normalizeProfile, type AgentProfile } from "../lib/agent/agent-config";
import { parseClientMessage } from "../lib/agent/agent-ws";
import type { AgentBridge, AgentClient } from "../lib/agent/bridge";
import { listProfiles, readProfile, saveProfile } from "../lib/agent/profile-store";
import type { ServerMessage } from "../lib/agent/protocol";
import { AgentRegistry } from "../lib/agent/registry";
import { readAgentSettings, writeAgentSettings } from "../lib/agent/settings";
import { memoryLimits, memoryLow, memoryPlentiful } from "../lib/system/memory";

const GiB = 1024 ** 3;

function tempState(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "capydesk-registry-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function collector() {
  const messages: ServerMessage[] = [];
  const client: AgentClient = { send: (message) => { messages.push(message); } };
  return { client, messages };
}

const roster = (messages: ServerMessage[]) =>
  messages.filter((m): m is Extract<ServerMessage, { type: "agents" }> => m.type === "agents").at(-1);
const tick = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

test("client messages: agent commands carry a valid agentId; agent management is checked", () => {
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: "abort", agentId: "agent-1" })), { type: "abort", agentId: "agent-1" });
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: "abort" })), { type: "abort" });
  assert.equal(parseClientMessage(JSON.stringify({ type: "abort", agentId: "../x" })), null);
  assert.equal(parseClientMessage(JSON.stringify({ type: "abort", agentId: 3 })), null);
  assert.deepEqual(
    parseClientMessage(JSON.stringify({ type: "ui_response", id: "r1", confirmed: true, agentId: "main" })),
    { type: "ui_response", id: "r1", confirmed: true, agentId: "main" },
  );
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: "subscribe", agentIds: ["main", "agent-1"] })), {
    type: "subscribe", agentIds: ["main", "agent-1"],
  });
  assert.equal(parseClientMessage(JSON.stringify({ type: "subscribe", agentIds: ["A"] })), null);
  assert.equal(parseClientMessage(JSON.stringify({ type: "subscribe", agentIds: Array(9).fill("main") })), null);
  assert.equal(parseClientMessage(JSON.stringify({ type: "create_agent", profile: { name: "x" } })), null);
  assert.equal(parseClientMessage(JSON.stringify({ type: "create_agent", requestId: "r", profile: [] })), null);
  assert.equal(parseClientMessage(JSON.stringify({ type: "delete_agent" })), null);
  // Desktop take-over is not addressed to one agent.
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: "take_over", agentId: "agent-1" })), { type: "take_over" });
  assert.equal(parseClientMessage("[]"), null);
});

test("profiles: validation keeps known fields and rejects bad input", () => {
  const profile = normalizeProfile({
    name: "  研究员 ",
    avatar: { emoji: "🔍", color: "#a78bfa" },
    instructions: { mode: "replace", text: "  You are X.\r\n" },
    tools: { preset: "terminal" },
    desktop: { mode: "none" },
    cwd: "/home/me/project",
    unknown: "dropped",
  }, "agent-1");
  assert.deepEqual(profile, {
    id: "agent-1",
    name: "研究员",
    avatar: { emoji: "🔍", color: "#a78bfa" },
    instructions: { mode: "replace", text: "You are X." },
    tools: { preset: "terminal" },
    desktop: { mode: "none" },
    cwd: "/home/me/project",
  });
  assert.deepEqual(normalizeProfile({ name: "a", instructions: { mode: "append", text: "   " } }, "a"), { id: "a", name: "a" });
  const bad: unknown[] = [
    {},
    { name: "" },
    { name: "a\nb" },
    { name: "x".repeat(41) },
    { name: "a", avatar: { color: "red" } },
    { name: "a", instructions: { mode: "prepend", text: "x" } },
    { name: "a", tools: { preset: "everything" } },
    { name: "a", tools: { custom: [] } },
    { name: "a", tools: { custom: ["read,write"] } },
    { name: "a", tools: { preset: "full", custom: ["read"] } },
    { name: "a", skills: ["Bad Name"] },
    { name: "a", cwd: "relative/path" },
    { name: "a", desktop: { mode: "remote" } },
    { name: "a", thinking: "extreme" },
  ];
  for (const input of bad) assert.throws(() => normalizeProfile(input, "a"), JSON.stringify(input));
  assert.throws(() => normalizeProfile({ name: "a" }, "../a"));
  for (const template of AGENT_TEMPLATES) normalizeProfile(template.profile, "t");
});

test("profiles: only launch settings need a restart", () => {
  const base: AgentProfile = { id: "a", name: "a" };
  assert.ok(!needsRestart(base, { ...base, name: "b", description: "d", avatar: { color: "#38bdf8" } }));
  assert.ok(!needsRestart(base, { ...base, desktop: { mode: "shared" }, contextFiles: true }));
  assert.ok(needsRestart(base, { ...base, instructions: { mode: "append", text: "x" } }));
  assert.ok(needsRestart(base, { ...base, tools: { preset: "readonly" } }));
  assert.ok(needsRestart(base, { ...base, desktop: { mode: "none" } }));
});

test("memory limits scale from a 2 GiB machine and can be overridden", () => {
  // The start check's margin stays out of the limits: a 2 GiB machine gets no dedicated desktop.
  assert.deepEqual(memoryLimits(2 * GiB, {}), { total: 2 * GiB, maxRunningAgents: 4, maxDesktops: 0, maxBrowsers: 1 });
  assert.equal(memoryLimits(1.9 * GiB, {}).maxRunningAgents, 3, "a \"2 GB\" server that reports 1.9 GiB");
  assert.deepEqual(memoryLimits(4 * GiB, {}), { total: 4 * GiB, maxRunningAgents: 16, maxDesktops: 4, maxBrowsers: 6 });
  assert.deepEqual(memoryLimits(8 * GiB, {}), { total: 8 * GiB, maxRunningAgents: 42, maxDesktops: 12, maxBrowsers: 16 });
  assert.deepEqual(memoryLimits(32 * GiB, {}), { total: 32 * GiB, maxRunningAgents: 64, maxDesktops: 32, maxBrowsers: 32 }, "large machines reach the ceilings");
  assert.equal(memoryLimits(1 * GiB, {}).maxBrowsers, 1, "one browser is always allowed");
  assert.equal(memoryLimits(2 * GiB, { CAPYDESK_MAX_BROWSERS: "3" }).maxBrowsers, 3);
  assert.equal(memoryLimits(0.5 * GiB, {}).maxRunningAgents, 1);
  assert.equal(memoryLimits(2 * GiB, { CAPYDESK_MAX_RUNNING_AGENTS: "5" }).maxRunningAgents, 5);
  assert.equal(memoryLimits(2 * GiB, { CAPYDESK_MAX_RUNNING_AGENTS: "0" }).maxRunningAgents, 1);
  assert.equal(memoryLimits(2 * GiB, { CAPYDESK_MAX_DESKTOPS: "2" }).maxDesktops, 2);
  assert.equal(memoryLimits(4 * GiB, { CAPYDESK_MAX_DESKTOPS: "lots" }).maxDesktops, 4, "an invalid value keeps the computed limit");
});

test("memory is plentiful with a quarter of the machine free and room for an agent, a desktop and a browser", () => {
  assert.equal(memoryPlentiful(16 * GiB, 4 * GiB), true);
  assert.equal(memoryPlentiful(16 * GiB, 3 * GiB), false, "less than a quarter free");
  assert.equal(memoryPlentiful(2 * GiB, 1 * GiB), false, "half free, but not room for an agent, a desktop and a browser");
  assert.equal(memoryPlentiful(2 * GiB, 1.5 * GiB), true);
  assert.equal(memoryPlentiful(16 * GiB, null), false, "unmeasurable memory is never plentiful");
});

test("memory is low with less than twice the margin available", () => {
  assert.equal(memoryLow(511 * 1024 ** 2), true);
  assert.equal(memoryLow(512 * 1024 ** 2), false);
  assert.equal(memoryLow(null), false, "unmeasurable memory is never low");
});

test("registry: agents that exist when it starts get the model gateway too", async (t) => {
  const dir = tempState(t);
  saveProfile(dir, { id: "early", name: "Early", desktop: { mode: "none" }, createdAt: 1 });
  const registry = new AgentRegistry({ stateDir: dir, limits: { total: 2 * GiB, maxRunningAgents: 3, maxDesktops: 0 } });
  t.after(() => registry.shutdown());
  for (const id of ["main", "early"]) {
    const bridge = registry.get(id) as unknown as { gateway?: unknown };
    assert.equal(bridge.gateway, registry.gateway, `${id} has the gateway`);
  }
});

test("registry: agents' browsers count against the machine's browser limit", async (t) => {
  const dir = tempState(t);
  saveProfile(dir, { id: "early", name: "Early", desktop: { mode: "none" }, createdAt: 1 });
  const registry = new AgentRegistry({ stateDir: dir, limits: { total: 2 * GiB, maxRunningAgents: 3, maxDesktops: 0, maxBrowsers: 1 } });
  t.after(() => registry.shutdown());
  // Pretend both processes run (an agent's browser ends with its process); neither is idle, so none can be stopped.
  const alive = new Map([["main", true], ["early", true]]);
  for (const id of alive.keys()) {
    Object.defineProperty(registry.get(id)!, "processAlive", { get: () => alive.get(id) });
  }
  const ask = (id: string, op: "browser_start" | "browser_stopped") =>
    (registry as unknown as { serverRequest(id: string, request: { op: string }): Promise<{ ok: boolean; error?: string }> }).serverRequest(id, { op });
  const resources = () => {
    const sent: ServerMessage[] = [];
    const remove = registry.addClient({ send: (message) => sent.push(message) });
    remove();
    const roster = sent.find((message) => message.type === "agents");
    return roster?.type === "agents" ? roster.resources : null;
  };

  assert.deepEqual(await ask("main", "browser_start"), { ok: true });
  assert.deepEqual(await ask("main", "browser_start"), { ok: true }, "asking again for a running browser is fine");
  assert.equal(resources()?.runningBrowsers, 1);
  assert.equal(resources()?.maxBrowsers, 1);
  const refused = await ask("early", "browser_start");
  assert.equal(refused.ok, false);
  assert.match(refused.error!, /at most 1 agent browser/);

  await ask("main", "browser_stopped");
  assert.deepEqual(await ask("early", "browser_start"), { ok: true }, "room again once the other browser stopped");

  // A browser whose agent process is gone no longer counts.
  alive.set("early", false);
  assert.deepEqual(await ask("main", "browser_start"), { ok: true });
  assert.equal(resources()?.runningBrowsers, 1);
});

test("profile store: main always exists; profiles share the settings file", (t) => {
  const dir = tempState(t);
  assert.deepEqual(listProfiles(dir).map((p) => p.id), ["main"]);
  writeAgentSettings({ approvalMode: "auto" }, path.join(dir, "agent.json"));
  saveProfile(dir, { id: "main", name: "主力" });
  assert.equal(readAgentSettings(path.join(dir, "agent.json")).approvalMode, "auto");
  assert.equal(readProfile(dir, "main")?.name, "主力");
  saveProfile(dir, { id: "b-agent", name: "B", createdAt: 2 }, { approvalMode: "agent" });
  saveProfile(dir, { id: "a-agent", name: "A", createdAt: 1 });
  fs.mkdirSync(path.join(dir, "agents", "broken"), { recursive: true });
  fs.writeFileSync(path.join(dir, "agents", "broken", "agent.json"), JSON.stringify({ profile: { name: "" } }));
  assert.deepEqual(listProfiles(dir).map((p) => p.id), ["main", "a-agent", "b-agent"]);
  assert.equal(readAgentSettings(path.join(dir, "agents", "b-agent", "agent.json")).approvalMode, "agent");
});

test("registry: create, update, duplicate and delete agents", async (t) => {
  const dir = tempState(t);
  writeAgentSettings({ model: { provider: "mock", id: "mock-agent" } }, path.join(dir, "agent.json"));
  const registry = new AgentRegistry({ stateDir: dir, limits: { total: 2 * GiB, maxRunningAgents: 3, maxDesktops: 0 } });
  t.after(() => registry.shutdown());
  const { client, messages } = collector();
  const remove = registry.addClient(client);
  t.after(remove);
  assert.equal(roster(messages)?.agents.length, 1);

  await registry.handle({ type: "create_agent", requestId: "r1", profile: { name: "开发者", desktop: { mode: "none" } } }, client);
  const created = messages.find((m) => m.type === "agent_created");
  assert.ok(created && created.type === "agent_created" && created.requestId === "r1");
  const id = created.agentId;
  assert.match(id, /^agent-[0-9a-f]{8}$/);
  // A new agent starts on the default agent's model.
  assert.deepEqual(readAgentSettings(path.join(dir, "agents", id, "agent.json")).model, { provider: "mock", id: "mock-agent" });
  await tick();
  assert.deepEqual(roster(messages)?.agents.map((a) => a.name), ["默认", "开发者"]);
  assert.equal(roster(messages)?.agents[1].desktop.mode, "none");

  await registry.handle({ type: "update_agent", agentId: id, profile: { name: "后端开发" } }, client);
  assert.equal(registry.get(id)?.profile.name, "后端开发");
  assert.equal(readProfile(dir, id)?.name, "后端开发");
  await assert.rejects(registry.handle({ type: "update_agent", agentId: id, profile: { name: "" } }, client));

  await registry.handle({ type: "duplicate_agent", requestId: "r2", agentId: id }, client);
  const copy = messages.filter((m) => m.type === "agent_created").at(-1);
  assert.ok(copy && copy.type === "agent_created" && copy.agentId !== id);
  assert.equal(registry.get(copy.agentId)?.profile.name, "后端开发 副本");

  await registry.handle({ type: "delete_agent", agentId: id }, client);
  assert.equal(registry.get(id), undefined);
  assert.ok(!fs.existsSync(path.join(dir, "agents", id)));
  assert.equal(fs.readdirSync(path.join(dir, "trash")).length, 1);
  await assert.rejects(registry.handle({ type: "delete_agent", agentId: "main" }, client));
  await assert.rejects(registry.handle({ type: "abort", agentId: id }, client), /不存在/);
});

test("registry: subscriptions tag messages with the agent id and follow the chosen agents", async (t) => {
  const dir = tempState(t);
  saveProfile(dir, { id: "other", name: "Other" });
  const registry = new AgentRegistry({ stateDir: dir, limits: { total: 2 * GiB, maxRunningAgents: 3, maxDesktops: 0 } });
  t.after(() => registry.shutdown());
  const active = new Set<string>();
  for (const id of ["main", "other"]) {
    const bridge = registry.get(id)!;
    // Stand-in for a running pi: send a snapshot, track the subscription.
    bridge.addClient = (client: AgentClient) => {
      active.add(id);
      client.send({ type: "meta", meta: { status: "idle" } });
      return () => active.delete(id);
    };
  }
  const { client, messages } = collector();
  registry.addClient(client);
  await registry.handle({ type: "subscribe", agentIds: ["main", "missing"] }, client);
  assert.deepEqual([...active], ["main"]);
  assert.deepEqual(messages.filter((m) => m.type === "meta"), [{ type: "meta", meta: { status: "idle" }, agentId: "main" }]);
  await registry.handle({ type: "subscribe", agentIds: ["other"] }, client);
  assert.deepEqual([...active], ["other"]);
  assert.equal(messages.filter((m) => m.type === "meta").at(-1)?.agentId, "other");
});

test("registry: starting an agent at the limit stops the least recently active idle one", async (t) => {
  const dir = tempState(t);
  saveProfile(dir, { id: "a", name: "A" });
  saveProfile(dir, { id: "b", name: "B" });
  const registry = new AgentRegistry({ stateDir: dir, limits: { total: 2 * GiB, maxRunningAgents: 2, maxDesktops: 0 } });
  t.after(() => registry.shutdown());
  const fake = (id: string, status: string, lastActiveAt: number) => {
    const bridge = registry.get(id)! as AgentBridge & { stopped?: boolean };
    let alive = true;
    Object.defineProperty(bridge, "processAlive", { get: () => alive, configurable: true });
    Object.defineProperty(bridge, "status", { get: () => status, configurable: true });
    bridge.lastActiveAt = lastActiveAt;
    bridge.stopIfIdle = async () => {
      if (status !== "idle") return false;
      alive = false;
      bridge.stopped = true;
      return true;
    };
    return bridge;
  };
  const admit = (id: string) => (registry as unknown as { admit(id: string): Promise<void> }).admit(id);

  const main = fake("main", "idle", 200);
  const a = fake("a", "idle", 100);
  await admit("b"); // two running, limit two: the older idle one (a) makes room
  assert.equal((a as { stopped?: boolean }).stopped, true);
  assert.notEqual((main as { stopped?: boolean }).stopped, true);

  fake("a", "running", 300);
  fake("main", "running", 400);
  await assert.rejects(admit("b"), /最多同时运行 2 个/);
});

test("agent summaries shorten long approval arguments and mark them", async (t) => {
  const dir = tempState(t);
  const registry = new AgentRegistry({ stateDir: dir, limits: { total: 2 * GiB, maxRunningAgents: 3, maxDesktops: 0 } });
  t.after(() => registry.shutdown());
  const bridge = registry.get("main")! as unknown as { meta: Record<string, unknown>; summary: AgentBridge["summary"] };
  const request = (args: Record<string, unknown>) => ({
    id: "r", method: "select" as const, title: "允许吗？", approval: { toolCallId: "t", toolName: "write", args },
  });
  bridge.meta = { ...bridge.meta, pendingRequests: [request({ path: "a.txt", content: "short" })] };
  assert.equal(bridge.summary().requests[0].approval?.truncated, undefined);
  bridge.meta = { ...bridge.meta, pendingRequests: [request({ path: "a.txt", content: "x".repeat(10_000) })] };
  const [shortened] = bridge.summary().requests;
  assert.equal(shortened.approval?.truncated, true);
  assert.equal(shortened.approval?.args.path, "a.txt");
  assert.ok(String(shortened.approval?.args.content).length <= 4001);
});
