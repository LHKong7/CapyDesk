/**
 * The agent test (lib/agent/agent-test.ts, the 测试 dialog): the scripted test
 * model (capyspark/script-model.ts) on its own, then whole tests through a real
 * AgentRegistry, CapySpark process and model gateway, with scripts/mock-llm.mjs
 * as the agents' "real" model (it does the model test's task like a real one).
 * Agents without a desktop, so it runs on any machine; bash passes only where tmux
 * is installed (and the sandbox checks only where bubblewrap works), the browser
 * tools run (headless) only where a Chrome or Chromium is installed.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import type { Message } from "@earendil-works/pi-ai";

import { findPlan, nextScriptStep, scriptReply, ScriptedGateway, SCRIPT_MODEL } from "../capyspark/script-model";
import type { ModelGateway as LlmGateway } from "../capyspark/llm";
import type { AgentTestReport, TestCheck } from "../lib/agent/agent-test-shared";
import type { AgentClient } from "../lib/agent/bridge";
import { SELF_TEST_MODEL } from "../lib/agent/capyspark-protocol";
import { testPaths } from "../lib/agent/profile";
import { findBrowser } from "../lib/desktop/browser";
import type { ServerMessage } from "../lib/agent/protocol";
import { AgentRegistry } from "../lib/agent/registry";
import { sandboxAvailable } from "../lib/workspace/sandbox";

type Json = Record<string, unknown>;
const GiB = 1024 ** 3;
const hasTmux = spawnSync("tmux", ["-V"]).status === 0;
const browser = findBrowser();
const BROWSER_CHECKS = ["navigate", "snapshot", "click", "type", "press", "select", "scroll", "screenshot", "tabs"].map((name) => `tool:browser_${name}`);

// --- the scripted model ------------------------------------------------------------------------

const user = (text: string): Message => ({ role: "user", content: text, timestamp: 0 });
const toolResult = (id: string): Message => ({ role: "toolResult", toolCallId: id, toolName: "x", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 0 });

test("findPlan takes the last top-level plan and skips one quoted inside another", () => {
  assert.equal(findPlan("no plan here"), null);
  assert.equal(findPlan('PLAN: [{"say":"a"}] and PLAN: [{"say":"b"}]'), '[{"say":"b"}]');
  assert.equal(findPlan('PLAN: [{"say":"@x PLAN: [{\\"say\\":\\"inner\\"}]"}]'), '[{"say":"@x PLAN: [{\\"say\\":\\"inner\\"}]"}]');
  assert.equal(findPlan("PLAN: not an array"), null);
});

test("nextScriptStep walks a plan as tool results come back", () => {
  const prompt = user('PLAN: [{"tool":"read","args":{"path":"a"}},{"tools":[{"tool":"ls","args":{}},{"tool":"find","args":{}}]},{"say":"done"}]');
  assert.equal(nextScriptStep([prompt]).tool, "read");
  assert.equal(nextScriptStep([prompt, toolResult("1")]).tools?.length, 2);
  assert.equal(nextScriptStep([prompt, toolResult("1"), toolResult("2"), toolResult("3")]).say, "done");
  assert.match(nextScriptStep([user("PLAN: [nope")]).say ?? "", /not valid JSON/);
  assert.match(nextScriptStep([user("hello")]).say ?? "", /No PLAN/);
});

test("scriptReply: tool calls end the turn with toolUse, a say ends it with stop, nothing is billed", () => {
  const calls = scriptReply({ tools: [{ tool: "ls", args: { path: "." } }, { tool: "read" }], note: "looking" });
  assert.equal(calls.stopReason, "toolUse");
  assert.deepEqual(calls.content.map((block) => block.type), ["text", "toolCall", "toolCall"]);
  const ids = calls.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : []));
  assert.equal(new Set(ids).size, 2);
  const said = scriptReply({ say: "bye" });
  assert.equal(said.stopReason, "stop");
  assert.deepEqual(said.content, [{ type: "text", text: "bye" }]);
  assert.equal(said.usage.totalTokens, 0);
  assert.equal(said.provider, SELF_TEST_MODEL.provider);
});

test("ScriptedGateway adds the script model and passes every other model through", async () => {
  const calls: string[] = [];
  const inner = {
    getModel: async (provider: string, id: string) => {
      calls.push(`get ${provider}/${id}`);
      return { model: null, available: false };
    },
    listModels: async () => [{ provider: "mock", id: "m", input: ["text"] }],
    stream: () => {
      calls.push("stream");
      return null as never;
    },
    request: async () => "inner",
    close: () => calls.push("close"),
  } as unknown as LlmGateway;
  const gateway = new ScriptedGateway(inner);
  assert.equal((await gateway.getModel(SELF_TEST_MODEL.provider, SELF_TEST_MODEL.id)).available, true);
  await gateway.getModel("mock", "m");
  assert.deepEqual((await gateway.listModels(true)).map((model) => `${model.provider}/${model.id}`), ["mock/m", "capydesk-test/script"]);
  const stream = gateway.stream(SCRIPT_MODEL, { messages: [user('PLAN: [{"say":"hi"}]')] }, {}, new AbortController().signal);
  const events = [];
  for await (const event of stream) events.push(event.type);
  assert.deepEqual(events, ["start"]);
  assert.equal((await stream.result()).content[0].type, "text");
  gateway.stream({ ...SCRIPT_MODEL, provider: "mock", id: "m" }, { messages: [] }, {}, new AbortController().signal);
  assert.equal(await gateway.request({ type: "x" }), "inner");
  gateway.close();
  assert.deepEqual(calls, ["get mock/m", "stream", "close"]);
});

// --- whole tests through the registry ----------------------------------------------------------

let root: string;
let mock: ChildProcess;
let registry: AgentRegistry;
const messages: ServerMessage[] = [];
const client: AgentClient = { send: (message) => void messages.push(message) };
let next = 1;

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

async function request<T = Json>(message: Json): Promise<T> {
  const requestId = `r${next++}`;
  await registry.handle({ ...message, requestId } as never, client);
  const reply = messages.find((m) => m.type === "reply" && m.requestId === requestId) as { error?: string; data?: unknown } | undefined;
  if (!reply) throw new Error(`no reply to ${String(message.type)}`);
  if (reply.error) throw new Error(reply.error);
  return reply.data as T;
}

async function createAgent(profile: Json): Promise<string> {
  const requestId = `r${next++}`;
  await registry.handle({ type: "create_agent", requestId, profile } as never, client);
  const created = messages.find((m) => m.type === "agent_created" && m.requestId === requestId) as { agentId: string } | undefined;
  assert.ok(created, "the agent was created");
  // The agent's chosen model, as the chat's model menu saves it.
  fs.writeFileSync(path.join(root, "agents", created.agentId, "agent.json"), JSON.stringify({ model: { provider: "mock", id: "mock-agent" } }));
  return created.agentId;
}

const byId = (report: AgentTestReport) => Object.fromEntries(report.checks.map((check) => [check.id, check])) as Record<string, TestCheck>;
const statusOf = (report: AgentTestReport) => Object.fromEntries(report.checks.map((check) => [check.id, check.status]));

before(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "capydesk-agent-test-")));
  const port = await freePort();
  mock = spawn(process.execPath, [path.join(import.meta.dirname, "mock-llm.mjs"), "--port", String(port), "--delay", "0"], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise<void>((resolve) => mock.stdout!.on("data", (chunk) => String(chunk).includes("listening") && resolve()));
  // Own tmux servers: the default agent's socket name is shared with a server running on this machine.
  const tmuxDir = path.join(root, "tmux");
  fs.mkdirSync(tmuxDir, { mode: 0o700 });
  process.env.TMUX_TMPDIR = tmuxDir;
  process.env.CAPYDESK_STATE_DIR = root;
  const capySparkDir = path.join(root, "capyspark");
  fs.mkdirSync(capySparkDir, { recursive: true });
  fs.writeFileSync(path.join(capySparkDir, "models.json"), JSON.stringify({
    providers: {
      mock: {
        baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "mock-key",
        models: [{ id: "mock-agent", name: "Mock", input: ["text", "image"], contextWindow: 128000, maxTokens: 8000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      },
    },
  }));
  // An MCP server whose tools are declared directly (connected for the first run).
  const fixture = path.join(import.meta.dirname, "fixtures", "mcp-stdio-server.mjs");
  fs.writeFileSync(path.join(capySparkDir, "mcp.json"), JSON.stringify({ mcpServers: { fixture: { command: process.execPath, args: [fixture], exposure: "direct" } } }));
  fs.mkdirSync(path.join(root, "home"), { recursive: true });
  registry = new AgentRegistry({
    stateDir: root,
    homePath: path.join(root, "home"),
    workspaceRoots: [root],
    limits: { total: 8 * GiB, maxRunningAgents: 6, maxDesktops: 0 },
    idleStopMs: 0,
  });
  registry.addClient(client);
});

after(async () => {
  await registry?.shutdown();
  mock?.kill();
  const sockets = path.join(root, "tmux", `tmux-${process.getuid?.() ?? 0}`);
  for (const socket of fs.existsSync(sockets) ? fs.readdirSync(sockets) : []) spawnSync("tmux", ["-L", socket, "kill-server"]);
  fs.rmSync(root, { recursive: true, force: true });
});

test("a full test of an agent without a desktop: every tool, then its own model does a task", { timeout: 180_000 }, async () => {
  const id = await createAgent({ name: "Tester", desktop: { mode: "none" }, tools: { preset: "full" }, boundary: "confirm", memory: { enabled: true } });
  const report = await request<AgentTestReport>({ type: "test_agent", agentId: id, options: { model: true } });
  const checks = byId(report);
  const status = statusOf(report);
  assert.equal(report.state, "done", JSON.stringify(report, null, 1));
  assert.equal(report.model, "mock/mock-agent");
  for (const name of [
    "model", "workspaces", "mcp:fixture", "start", "capabilities", "tool:write", "tool:read", "tool:edit", "tool:ls", "tool:find", "tool:grep",
    "tool:create_document", "tool:read_document", "tool:edit_document", "tool:edit_spreadsheet", "tool:workspace", "boundary", "tool:mcp",
  ]) {
    assert.equal(status[name], "pass", `${name}: ${checks[name]?.detail}`);
  }
  assert.equal(status.desktop, "skip");
  assert.equal(status.skills, "skip");
  assert.equal(status.sandbox, sandboxAvailable() ? "pass" : "warn");
  if (hasTmux) {
    assert.equal(status["tool:bash"], "pass", checks["tool:bash"]?.detail);
    if (sandboxAvailable()) assert.equal(status["tool:sandbox"], "pass", checks["tool:sandbox"]?.detail);
  } else {
    assert.equal(status.terminal, "fail");
    assert.match(checks.terminal.detail ?? "", /tmux/);
    assert.equal(status["tool:bash"], "fail");
  }
  // The browser tools, against the test's own page, when a browser is installed.
  if (browser && !browser.snap) {
    assert.equal(status.browser, "pass", checks.browser?.detail);
    for (const name of BROWSER_CHECKS) assert.equal(status[name], "pass", `${name}: ${checks[name]?.detail}`);
  } else {
    assert.equal(status.browser, "warn");
    for (const name of BROWSER_CHECKS) assert.equal(status[name], undefined, name);
  }
  // The MCP server's tools, listed once it connected for the first run (and not called).
  assert.match(checks["tool:mcp"].detail ?? "", /^4 个可用（mcp__fixture__echo/);
  // Memory: saved, found, in a new conversation's prompt, and that conversation finds and reads the first;
  // all in the test's throwaway memory, never the agent's own.
  for (const name of ["tool:memory_save", "tool:memory_search", "tool:session_search", "memory:prompt", "tool:session_read"]) {
    assert.equal(status[name], "pass", `${name}: ${checks[name]?.detail}`);
  }
  assert.equal(fs.existsSync(path.join(root, "agents", id, "memory")), false);
  // No desktop: no desktop tools at all.
  assert.ok(!report.checks.some((check) => check.id === "tool:screenshot" || check.id === "tool:acting"));
  // The model test, done by the mock as a real model would.
  for (const name of ["model:switch", "model:reply", "model:tools", "model:task"]) {
    assert.equal(status[name], "pass", `${name}: ${checks[name]?.detail}`);
  }
  assert.ok(report.usage && report.usage.tokens > 0);

  // Progress reached every tab, ending with the final report.
  const updates = messages.filter((m): m is Extract<ServerMessage, { type: "agent_test" }> => m.type === "agent_test" && m.agentId === id);
  assert.ok(updates.length > 5);
  assert.equal(updates.at(-1)?.report?.state, "done");
  assert.ok(updates.some((m) => m.report?.checks.some((check) => check.status === "running")));
  // The instance and its files are gone; the agent's own conversation was never started.
  assert.equal(fs.existsSync(testPaths(root, id).root), false);
  assert.equal(fs.existsSync(path.join(root, "agents", id, "sessions")), false);
  assert.equal(registry.get(id)?.status, "stopped");
  // The report is kept, and a new tab gets it.
  const kept = JSON.parse(fs.readFileSync(path.join(root, "agents", id, "test-report.json"), "utf8")) as AgentTestReport;
  assert.equal(kept.state, "done");
  const seen: ServerMessage[] = [];
  registry.addClient({ send: (message) => void seen.push(message) })();
  assert.ok(seen.some((m) => m.type === "agent_test" && m.agentId === id));
});

test("a read-only agent: only read tools run, against files the test puts there", { timeout: 120_000 }, async () => {
  // A knowledge base mounted on it: the knowledge tools run in its real CapySpark process.
  await request({ type: "create_knowledge", name: "Handbook", description: "Team rules. Use it for process questions." });
  await request({ type: "set_knowledge_identity", identity: "human:tester" });
  await request({ type: "kb_save_concept", knowledgeId: "handbook", concept: { path: "rules/deploys.md", type: "Policy", title: "Deploys", body: "Deploy on weekdays." }, create: true });
  const id = await createAgent({ name: "Reader", desktop: { mode: "none" }, tools: { preset: "readonly" }, knowledge: [{ id: "handbook" }] });
  const report = await request<AgentTestReport>({ type: "test_agent", agentId: id });
  const status = statusOf(report);
  assert.equal(report.state, "done");
  for (const name of ["knowledge", "tool:knowledge_load", "tool:knowledge_search", "tool:knowledge_read"]) {
    assert.equal(status[name], "pass", `${name}: ${byId(report)[name]?.detail}`);
  }
  assert.match(byId(report).knowledge.detail ?? "", /「Handbook」1 个概念/);
  assert.equal(status["tool:read"], "pass");
  assert.equal(status["tool:read_document"], "pass", "the document the test put there is read");
  for (const name of ["tool:write", "tool:edit", "tool:bash", "tool:create_document", "tool:edit_document", "tool:edit_spreadsheet", "boundary", "model:reply"]) assert.equal(status[name], undefined, name);
  // Reading the web: pages opened, read, scrolled and seen; nothing clicked or typed.
  if (browser) {
    for (const name of ["tool:browser_navigate", "tool:browser_snapshot", "tool:browser_scroll", "tool:browser_screenshot", "tool:browser_tabs"]) assert.equal(status[name], "pass", name);
    for (const name of ["tool:browser_click", "tool:browser_type", "tool:browser_press", "tool:browser_select"]) assert.equal(status[name], undefined, name);
  }
  assert.ok(byId(report).capabilities.detail?.includes("read"));
});

test("an agent whose model is gone; test requests that are refused; a cancelled test", { timeout: 120_000 }, async () => {
  const id = await createAgent({ name: "Broken", desktop: { mode: "none" }, tools: { preset: "terminal" } });
  fs.writeFileSync(path.join(root, "agents", id, "agent.json"), JSON.stringify({ model: { provider: "mock", id: "no-such-model" } }));
  const report = await request<AgentTestReport>({ type: "test_agent", agentId: id, options: { model: true } });
  const status = statusOf(report);
  assert.equal(status.model, "fail");
  assert.match(byId(report).model.detail ?? "", /找不到模型/);
  // The tools are still tested; the model test is skipped.
  assert.equal(status["tool:write"], "pass");
  assert.equal(status["model:reply"], "skip");

  await assert.rejects(request({ type: "test_agent", agentId: "nobody" }), /不存在/);
  const running = request<AgentTestReport>({ type: "test_agent", agentId: id });
  await new Promise((resolve) => setTimeout(resolve, 50));
  await assert.rejects(request({ type: "test_agent", agentId: id }), /正在测试/);
  await registry.handle({ type: "cancel_agent_test", agentId: id } as never, client);
  const cancelled = await running;
  assert.equal(cancelled.state, "cancelled");
  assert.ok(cancelled.checks.every((check) => check.status !== "running" && check.status !== "pending"));
  assert.equal(fs.existsSync(testPaths(root, id).root), false);
});
