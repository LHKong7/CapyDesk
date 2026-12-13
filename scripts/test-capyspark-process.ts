/**
 * CapySpark end to end: the model gateway and a CapySpark process (capyspark/worker.ts)
 * as real processes, a scripted model (scripts/mock-llm.mjs), and the
 * protocol as the bridge uses it: init, prompt, events, host requests for
 * permissions, get_state / get_entries, and a session read back by
 * lib/agent/history-store.ts. Also interruptions: the gateway dying in the
 * middle of a request, a CapySpark process restarted or killed during a tool
 * call, and an abort while a permission request waits.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { SessionHistory } from "../lib/agent/history-store";
import { CapySparkProcess } from "../lib/agent/capyspark-process";
import type { CapySparkCapabilities, HostRequestRecord } from "../lib/agent/capyspark-protocol";
import { ModelGateway } from "../lib/agent/model-gateway";
import { agentPaths, buildCapySparkConfig, defaultAgentProfile, type AgentProfile } from "../lib/agent/profile";
import { findBrowser } from "../lib/desktop/browser";

type Json = Record<string, unknown>;

let root: string;
let mock: ChildProcess;
let slowMock: ChildProcess;
let gateway: ModelGateway;

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

async function startMock(delayMs: number): Promise<{ child: ChildProcess; port: number }> {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(import.meta.dirname, "mock-llm.mjs"), "--port", String(port), "--delay", String(delayMs)], { stdio: "pipe" });
  await new Promise<void>((resolve) => child.stdout!.on("data", (chunk) => String(chunk).includes("listening") && resolve()));
  return { child, port };
}

const mockProvider = (port: number, id: string) => ({
  baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "mock-key",
  models: [{ id, input: ["text"], contextWindow: 32000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
});

before(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "capyspark-process-")));
  const fast = await startMock(0);
  // Replies after 1.5 s, so a request is still open when the test interrupts it.
  const slow = await startMock(1500);
  mock = fast.child;
  slowMock = slow.child;
  const capySparkDir = path.join(root, "pi");
  fs.mkdirSync(capySparkDir, { recursive: true });
  fs.writeFileSync(path.join(capySparkDir, "models.json"), JSON.stringify({
    providers: { mock: mockProvider(fast.port, "mock-agent"), slow: mockProvider(slow.port, "slow-agent") },
  }));
  // Retries 1, 2 and 4 s apart: long enough to outlast a gateway restart.
  fs.writeFileSync(path.join(capySparkDir, "settings.json"), JSON.stringify({ retry: { baseDelayMs: 1000 } }));
  gateway = new ModelGateway({ stateDir: root, capySparkDir });
});

after(async () => {
  await gateway?.stop();
  mock?.kill();
  slowMock?.kill();
  fs.rmSync(root, { recursive: true, force: true });
});

/** Stop a test's Agent Terminal (file tools echo into it) and remove its socket, which tmux leaves behind. */
function stopTerminal(socket: string) {
  spawnSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
  fs.rmSync(path.join(process.env.TMUX_TMPDIR || "/tmp", `tmux-${process.getuid?.() ?? 0}`, socket), { force: true });
}

let terminals = 0;

async function startCapySpark(approvalMode: "auto" | "user" | "agent", options: { work?: string; model?: { provider: string; id: string }; profile?: Partial<AgentProfile> } = {}) {
  const work = options.work ?? fs.mkdtempSync(path.join(root, "work-"));
  const profile = defaultAgentProfile();
  // Never main's tmux socket ("capydesk-agent"): a real server on this machine may be using it.
  const tmuxSocket = `capyspark-test-${process.pid}-${terminals++}`;
  const paths = { ...agentPaths(root, "main"), settingsFile: path.join(work, "agent.json"), tmuxSocket };
  fs.writeFileSync(paths.settingsFile, JSON.stringify({ approvalMode }));
  const token = await gateway.issueToken("main");
  const config = buildCapySparkConfig({
    profile: { ...profile, desktop: { mode: "none" }, ...options.profile },
    paths,
    stateDir: root,
    capySparkDir: path.join(root, "pi"),
    skillsDir: path.join(root, "skills"),
    cwd: work,
    workspaces: [],
    sandbox: false,
    gateway: { socket: gateway.socket, token },
    terminalRunner: path.join(process.cwd(), "capyspark", "terminal-runner.sh"),
  });
  config.model = options.model ?? { provider: "mock", id: "mock-agent" };
  const capySpark = new CapySparkProcess({ cwd: work, env: { ...process.env, NODE_ENV: undefined }, config });
  const stop = async () => {
    await capySpark.stop();
    stopTerminal(tmuxSocket);
  };
  const events: Json[] = [];
  const hostRequests: HostRequestRecord[] = [];
  capySpark.on("event", (event) => events.push(event));
  capySpark.on("host_request", (record) => {
    hostRequests.push(record);
    // The registry's answers to server requests (desktop lease, file activity): all fine here.
    if (record.request.kind === "server") capySpark.respondHost(record.id, { server: { ok: true } });
  });
  await capySpark.start();
  const nextEvent = (type: string) => new Promise<Json>((resolve) => {
    const listener = (event: Json) => {
      if (event.type !== type) return;
      capySpark.off("event", listener);
      resolve(event);
    };
    capySpark.on("event", listener);
  });
  const settled = () => new Promise<Json>((resolve) => {
    const listener = (event: Json) => {
      if (event.type !== "agent_settled") return;
      capySpark.off("event", listener);
      resolve(event);
    };
    capySpark.on("event", listener);
  });
  return { capySpark, stop, events, hostRequests, settled, nextEvent, work };
}

test("a prompt runs through the gateway and the session is readable by history-store", { timeout: 120_000 }, async (t) => {
  const { capySpark, stop, events, settled, work } = await startCapySpark("auto");
  t.after(stop);
  const state = await capySpark.send<Json>({ type: "get_state" });
  assert.equal((state.model as Json).id, "mock-agent");
  const done = settled();
  const plan = 'PLAN: [{"tool":"write","args":{"path":"hello.txt","content":"from capyspark"}},{"say":"done writing"}]';
  assert.deepEqual(await capySpark.send({ type: "prompt", message: plan }), { disposition: "started" });
  const settledEvent = await done;
  assert.equal((settledEvent.report as Json).lastAssistantText, "done writing");
  assert.equal(fs.readFileSync(path.join(work, "hello.txt"), "utf8"), "from capyspark");
  assert.ok(events.some((event) => event.type === "message_update"));
  assert.ok(events.some((event) => event.type === "tool_execution_end"));

  const after = await capySpark.send<Json>({ type: "get_state" });
  const { leafId } = await capySpark.send<{ entries: Json[]; leafId: string }>({ type: "get_entries" });
  const page = await new SessionHistory(String(after.sessionFile), String(after.sessionId)).page({ leafId });
  assert.deepEqual(page.messages.map((message) => message.role), ["user", "assistant", "toolResult", "assistant"]);
  assert.equal((await capySpark.send<{ text: string }>({ type: "get_last_assistant_text" })).text, "done writing");
  const stats = await capySpark.send<Json>({ type: "get_session_stats" });
  assert.ok((stats.tokens as Json).total as number > 0);
  const { models } = await capySpark.send<{ models: Json[] }>({ type: "get_available_models" });
  assert.ok(models.some((model) => model.id === "mock-agent"));
});

test("with browser-harness the agent has no browser tools and gets the browser-harness skill", { timeout: 120_000 }, async (t) => {
  const builtin = await startCapySpark("auto");
  t.after(builtin.stop);
  const tools = (await builtin.capySpark.send<CapySparkCapabilities>({ type: "get_capabilities" })).tools.map((tool) => tool.name);
  // The browser tools exist only where a Chrome or Chromium is installed.
  assert.equal(tools.includes("browser_navigate"), Boolean(findBrowser()));

  // Without the installed skills (~/.agents/skills on this machine), only the built-in one.
  const harness = await startCapySpark("auto", { profile: { browser: { mode: "harness" }, installedSkills: false } });
  t.after(harness.stop);
  const caps = await harness.capySpark.send<CapySparkCapabilities>({ type: "get_capabilities" });
  assert.deepEqual(caps.tools.filter((tool) => tool.name.startsWith("browser_")), []);
  assert.ok(caps.tools.some((tool) => tool.name === "bash"), "bh runs through bash");
  assert.deepEqual(caps.skills.map((skill) => skill.name), ["browser-harness"]);
  assert.deepEqual(caps.skillWarnings, []);
});

test("a permission request goes to the server and its answer decides", { timeout: 120_000 }, async (t) => {
  const { capySpark, stop, hostRequests, settled, work } = await startCapySpark("user");
  t.after(stop);
  capySpark.on("host_request", ({ id, request }) => {
    if (request.kind === "permission") capySpark.respondHost(id, { choice: "deny" });
  });
  const done = settled();
  await capySpark.send({ type: "prompt", message: 'PLAN: [{"tool":"write","args":{"path":"denied.txt","content":"x"}},{"say":"ok"}]' });
  await done;
  const permission = hostRequests.find((record) => record.request.kind === "permission");
  assert.ok(permission, "the write asked for permission");
  assert.equal((permission!.request as { toolName: string }).toolName, "write");
  assert.ok(!fs.existsSync(path.join(work, "denied.txt")));
});

test("the sudo tool asks once per command and records manual approval in every mode", { timeout: 120_000 }, async (t) => {
  const disabled = await startCapySpark("auto");
  t.after(disabled.stop);
  const disabledCaps = await disabled.capySpark.send<CapySparkCapabilities>({ type: "get_capabilities" });
  assert.ok(!disabledCaps.tools.some((tool) => tool.name === "sudo"));

  for (const mode of ["auto", "user", "agent"] as const) {
    const { capySpark, stop, hostRequests, events, settled } = await startCapySpark(mode, {
      profile: { sudo: true, tools: { custom: ["ba*"] }, boundary: "strict" },
    });
    t.after(stop);
    const caps = await capySpark.send<CapySparkCapabilities>({ type: "get_capabilities" });
    assert.ok(caps.tools.some((tool) => tool.name === "sudo"));
    const first = { command: "printf first", reason: "Check the first request" };
    const second = { command: "printf second", reason: "Check the second request" };
    const third = { command: "printf third", reason: "Check the third request" };
    const outcomes = [
      { approved: true, output: "first", exitCode: 0 },
      { approved: false, output: "request denied", exitCode: null },
      { approved: true, output: "command failed", exitCode: 23 },
    ];
    capySpark.on("host_request", ({ id, request }) => {
      if (request.kind === "sudo") capySpark.respondHost(id, { sudo: outcomes.shift()! });
      if (request.kind === "permission") capySpark.respondHost(id, { choice: "deny" });
    });
    const done = settled();
    const plan = [first, second, third].map((args) => ({ tool: "sudo", args }));
    await capySpark.send({ type: "prompt", message: `PLAN: ${JSON.stringify([...plan, { say: "done" }])}` });
    await done;

    const requests = hostRequests.map((record) => record.request).filter((request) => request.kind !== "server");
    assert.deepEqual(requests.map((request) => request.kind), ["sudo", "sudo", "sudo"], mode);
    assert.deepEqual(requests.map((request) => ({ ...request, toolCallId: undefined })), [first, second, third].map((args) => ({ kind: "sudo", toolCallId: undefined, ...args })), mode);
    const reviews = events.filter((event) => event.type === "entry_appended" && (event.entry as Json).customType === "capydesk-review");
    assert.deepEqual(reviews.map((event) => (event.entry as Json).data), ["allow", "deny", "allow"].map((decision, index) => ({
      toolCallId: requests[index].toolCallId,
      toolName: "sudo",
      mode: "user",
      decision,
      ...(decision === "deny" ? { reason: "request denied" } : {}),
    })), mode);
    const results = events.filter((event) => event.type === "tool_execution_end");
    assert.deepEqual(results.map((event) => [event.isError, ((event.result as Json).details as Json).exitCode]), [[false, 0], [true, null], [true, 23]], mode);
    assert.match(JSON.stringify(results[2].result), /command failed/);
  }
});

test("aborting a sudo request withdraws it and records a manual rejection", { timeout: 120_000 }, async (t) => {
  const { capySpark, stop, settled, nextEvent, events } = await startCapySpark("auto", { profile: { sudo: true } });
  t.after(stop);
  const pending = new Promise<string>((resolve) => {
    capySpark.on("host_request", ({ id, request }) => {
      if (request.kind === "sudo") resolve(id);
    });
  });
  const done = settled();
  await capySpark.send({ type: "prompt", message: 'PLAN: [{"tool":"sudo","args":{"command":"printf cancelled","reason":"Check cancellation"}},{"say":"done"}]' });
  const id = await pending;
  const withdrawn = nextEvent("host_request_cancelled");
  await capySpark.send({ type: "abort" });
  assert.equal((await withdrawn).id, id);
  assert.equal((await done).aborted, true);
  const review = events.find((event) => event.type === "entry_appended" && (event.entry as Json).customType === "capydesk-review")?.entry as Json;
  assert.deepEqual(review.data, {
    toolCallId: events.find((event) => event.type === "tool_execution_start")?.toolCallId,
    toolName: "sudo",
    mode: "user",
    decision: "deny",
    reason: "已取消",
  });
});

test("the gateway dies during a request: the run retries and reconnects once it is back", { timeout: 120_000 }, async (t) => {
  const { capySpark, stop, events, settled } = await startCapySpark("auto", { model: { provider: "slow", id: "slow-agent" } });
  t.after(stop);
  const done = settled();
  await capySpark.send({ type: "prompt", message: 'PLAN: [{"say":"answered after the gateway came back"}]' });
  // The request now waits at the slow model, through the gateway. Kill the gateway.
  await new Promise((resolve) => setTimeout(resolve, 400));
  const child = (gateway as unknown as { child: { child: ChildProcess } | null }).child;
  assert.ok(child?.child.pid, "the gateway is running");
  child.child.kill("SIGKILL");

  const report = (await done).report as Json;
  assert.equal(report.stopReason, "stop");
  assert.equal(report.lastAssistantText, "answered after the gateway came back");
  const retries = events.filter((event) => event.type === "auto_retry_start");
  assert.ok(retries.length >= 1, "the lost request was retried");
  assert.match(String(retries[0].errorMessage), /temporarily unavailable/);
  assert.deepEqual(events.filter((event) => event.type === "auto_retry_end").map((event) => event.success), [true]);
});

test("a restarted CapySpark process continues the same session", { timeout: 120_000 }, async (t) => {
  const first = await startCapySpark("auto");
  let done = first.settled();
  await first.capySpark.send({ type: "prompt", message: 'PLAN: [{"tool":"write","args":{"path":"a.txt","content":"one"}},{"say":"first run"}]' });
  await done;
  const before = await first.capySpark.send<Json>({ type: "get_state" });
  await first.stop();

  const second = await startCapySpark("auto", { work: first.work });
  t.after(second.stop);
  const after = await second.capySpark.send<Json>({ type: "get_state" });
  assert.equal(after.sessionFile, before.sessionFile, "the newest session of the working directory continues");
  done = second.settled();
  await second.capySpark.send({ type: "prompt", message: 'PLAN: [{"say":"second run"}]' });
  assert.equal(((await done).report as Json).lastAssistantText, "second run");
  const { leafId } = await second.capySpark.send<{ leafId: string }>({ type: "get_entries" });
  const page = await new SessionHistory(String(after.sessionFile), String(after.sessionId)).page({ leafId });
  assert.deepEqual(page.messages.map((message) => message.role), ["user", "assistant", "toolResult", "assistant", "user", "assistant"]);
});

test("a CapySpark process killed during a tool call: after a restart the session goes on", { timeout: 120_000 }, async (t) => {
  const first = await startCapySpark("auto");
  const started = first.nextEvent("tool_execution_start");
  await first.capySpark.send({ type: "prompt", message: 'PLAN: [{"tool":"bash","args":{"command":"sleep 30"}},{"say":"never"}]' });
  await started;
  const before = await first.capySpark.send<Json>({ type: "get_state" });
  (first.capySpark as unknown as { child: ChildProcess }).child.kill("SIGKILL");
  await first.stop();

  const second = await startCapySpark("auto", { work: first.work });
  t.after(second.stop);
  const after = await second.capySpark.send<Json>({ type: "get_state" });
  assert.equal(after.sessionFile, before.sessionFile);
  const done = second.settled();
  await second.capySpark.send({ type: "prompt", message: 'PLAN: [{"say":"carried on"}]' });
  const report = (await done).report as Json;
  assert.equal(report.stopReason, "stop");
  assert.equal(report.lastAssistantText, "carried on");
  // The call that never finished stays without a result in the file; pi-ai answers it with
  // "No result provided" for the provider, so the conversation stays valid.
  const { entries } = await second.capySpark.send<{ entries: Json[] }>({ type: "get_entries" });
  const messages = entries.filter((entry) => entry.type === "message").map((entry) => (entry.message as Json).role).filter((role) => role !== "system");
  assert.deepEqual(messages, ["user", "assistant", "user", "assistant"]);
});

test("abort while a permission request waits: the request is withdrawn and the run ends aborted", { timeout: 120_000 }, async (t) => {
  const { capySpark, stop, events, settled, work } = await startCapySpark("user");
  t.after(stop);
  const done = settled();
  await capySpark.send({ type: "prompt", message: 'PLAN: [{"tool":"write","args":{"path":"never.txt","content":"x"}},{"say":"never"}]' });
  const permission = await new Promise<HostRequestRecord>((resolve) => {
    const listener = (record: HostRequestRecord) => {
      if (record.request.kind !== "permission") return;
      capySpark.off("host_request", listener);
      resolve(record);
    };
    capySpark.on("host_request", listener);
  });
  await capySpark.send({ type: "abort" });
  const settledEvent = await done;
  assert.equal(settledEvent.aborted, true);
  assert.equal((settledEvent.report as Json).stopReason, "aborted");
  assert.ok(events.some((event) => event.type === "host_request_cancelled" && event.id === permission.id), "the card is withdrawn");
  assert.ok(!fs.existsSync(path.join(work, "never.txt")));
});


test("abort while the reply is on its way through the gateway: the next request still works", { timeout: 120_000 }, async (t) => {
  const { capySpark, stop, events, settled } = await startCapySpark("auto", { model: { provider: "slow", id: "slow-agent" } });
  t.after(stop);
  let done = settled();
  await capySpark.send({ type: "prompt", message: 'PLAN: [{"say":"too late"}]' });
  await new Promise((resolve) => setTimeout(resolve, 300));
  await capySpark.send({ type: "abort" });
  const aborted = await done;
  assert.equal(aborted.aborted, true);
  const reply = events.findLast((event) => event.type === "message_end" && (event.message as Json).role === "assistant")!.message as Json;
  assert.equal(reply.stopReason, "aborted");

  done = settled();
  await capySpark.send({ type: "prompt", message: 'PLAN: [{"say":"still here"}]' });
  assert.equal(((await done).report as Json).lastAssistantText, "still here");
});
