/**
 * Igor end to end: the model gateway and an Igor process (igor/worker.ts)
 * as real processes, a scripted model (scripts/mock-llm.mjs), and the
 * protocol as the bridge uses it: init, prompt, events, host requests for
 * permissions, get_state / get_entries, and a session read back by
 * lib/agent/history-store.ts.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { SessionHistory } from "../lib/agent/history-store";
import { IgorProcess } from "../lib/agent/igor-process";
import type { HostRequestRecord } from "../lib/agent/igor-protocol";
import { ModelGateway } from "../lib/agent/model-gateway";
import { agentPaths, buildIgorConfig, defaultAgentProfile } from "../lib/agent/profile";

type Json = Record<string, unknown>;

let root: string;
let mock: ChildProcess;
let gateway: ModelGateway;

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

before(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "igor-process-")));
  const port = await freePort();
  mock = spawn(process.execPath, [path.join(import.meta.dirname, "mock-llm.mjs"), "--port", String(port), "--delay", "0"], { stdio: "pipe" });
  await new Promise<void>((resolve) => mock.stdout!.on("data", (chunk) => String(chunk).includes("listening") && resolve()));
  const igorDir = path.join(root, "pi");
  fs.mkdirSync(igorDir, { recursive: true });
  fs.writeFileSync(path.join(igorDir, "models.json"), JSON.stringify({
    providers: {
      mock: {
        baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "mock-key",
        models: [{ id: "mock-agent", input: ["text"], contextWindow: 32000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      },
    },
  }));
  gateway = new ModelGateway({ stateDir: root, igorDir });
});

after(async () => {
  await gateway?.stop();
  mock?.kill();
  fs.rmSync(root, { recursive: true, force: true });
});

/** Stop a test's Agent Terminal (file tools echo into it) and remove its socket, which tmux leaves behind. */
function stopTerminal(socket: string) {
  spawnSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
  fs.rmSync(path.join(process.env.TMUX_TMPDIR || "/tmp", `tmux-${process.getuid?.() ?? 0}`, socket), { force: true });
}

let terminals = 0;

async function startIgor(approvalMode: "auto" | "user") {
  const work = fs.mkdtempSync(path.join(root, "work-"));
  const profile = defaultAgentProfile();
  // Never main's tmux socket ("anywhere-agent"): a real server on this machine may be using it.
  const tmuxSocket = `igor-test-${process.pid}-${terminals++}`;
  const paths = { ...agentPaths(root, "main"), settingsFile: path.join(work, "agent.json"), tmuxSocket };
  fs.writeFileSync(paths.settingsFile, JSON.stringify({ approvalMode }));
  const token = await gateway.issueToken("main");
  const config = buildIgorConfig({
    profile: { ...profile, desktop: { mode: "none" } },
    paths,
    stateDir: root,
    igorDir: path.join(root, "pi"),
    skillsDir: path.join(root, "skills"),
    cwd: work,
    workspaces: [],
    sandbox: false,
    gateway: { socket: gateway.socket, token },
    terminalRunner: path.join(process.cwd(), "agent", "terminal-runner.sh"),
  });
  config.model = { provider: "mock", id: "mock-agent" };
  const igor = new IgorProcess({ cwd: work, env: { ...process.env, NODE_ENV: undefined }, config });
  const stop = async () => {
    await igor.stop();
    stopTerminal(tmuxSocket);
  };
  const events: Json[] = [];
  const hostRequests: HostRequestRecord[] = [];
  igor.on("event", (event) => events.push(event));
  igor.on("host_request", (record) => {
    hostRequests.push(record);
    // The registry's answers to server requests (desktop lease, file activity): all fine here.
    if (record.request.kind === "server") igor.respondHost(record.id, { server: { ok: true } });
  });
  await igor.start();
  const settled = () => new Promise<Json>((resolve) => {
    const listener = (event: Json) => {
      if (event.type !== "agent_settled") return;
      igor.off("event", listener);
      resolve(event);
    };
    igor.on("event", listener);
  });
  return { igor, stop, events, hostRequests, settled, work };
}

test("a prompt runs through the gateway and the session is readable by history-store", { timeout: 120_000 }, async (t) => {
  const { igor, stop, events, settled, work } = await startIgor("auto");
  t.after(stop);
  const state = await igor.send<Json>({ type: "get_state" });
  assert.equal((state.model as Json).id, "mock-agent");
  const done = settled();
  const plan = 'PLAN: [{"tool":"write","args":{"path":"hello.txt","content":"from igor"}},{"say":"done writing"}]';
  assert.deepEqual(await igor.send({ type: "prompt", message: plan }), { disposition: "started" });
  const settledEvent = await done;
  assert.equal((settledEvent.report as Json).lastAssistantText, "done writing");
  assert.equal(fs.readFileSync(path.join(work, "hello.txt"), "utf8"), "from igor");
  assert.ok(events.some((event) => event.type === "message_update"));
  assert.ok(events.some((event) => event.type === "tool_execution_end"));

  const after = await igor.send<Json>({ type: "get_state" });
  const { leafId } = await igor.send<{ entries: Json[]; leafId: string }>({ type: "get_entries" });
  const page = await new SessionHistory(String(after.sessionFile), String(after.sessionId)).page({ leafId });
  assert.deepEqual(page.messages.map((message) => message.role), ["user", "assistant", "toolResult", "assistant"]);
  assert.equal((await igor.send<{ text: string }>({ type: "get_last_assistant_text" })).text, "done writing");
  const stats = await igor.send<Json>({ type: "get_session_stats" });
  assert.ok((stats.tokens as Json).total as number > 0);
  const { models } = await igor.send<{ models: Json[] }>({ type: "get_available_models" });
  assert.ok(models.some((model) => model.id === "mock-agent"));
});

test("a permission request goes to the server and its answer decides", { timeout: 120_000 }, async (t) => {
  const { igor, stop, hostRequests, settled, work } = await startIgor("user");
  t.after(stop);
  igor.on("host_request", ({ id, request }) => {
    if (request.kind === "permission") igor.respondHost(id, { choice: "deny" });
  });
  const done = settled();
  await igor.send({ type: "prompt", message: 'PLAN: [{"tool":"write","args":{"path":"denied.txt","content":"x"}},{"say":"ok"}]' });
  await done;
  const permission = hostRequests.find((record) => record.request.kind === "permission");
  assert.ok(permission, "the write asked for permission");
  assert.equal((permission!.request as { toolName: string }).toolName, "write");
  assert.ok(!fs.existsSync(path.join(work, "denied.txt")));
});
