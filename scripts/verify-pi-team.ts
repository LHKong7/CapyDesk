/**
 * Checks the pi behaviors the Agent Team design relies on (docs/agent-team-design.md,
 * "需要先验证的 pi 行为"), against the installed pi and a scripted model. Re-run after
 * upgrading pi:
 *
 *   node --import tsx scripts/verify-pi-team.ts
 *
 * Needs no API key, desktop or network: the model is an in-process
 * OpenAI-compatible server that answers from a script.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { SessionHistory } from "../lib/agent/history-store";
import { PiProcess } from "../lib/agent/pi-process";
import { VERIFY_TITLE_PREFIX } from "./fixtures/verify-pi-extension";

type Json = Record<string, unknown>;
type Reply = { text?: string; tool?: string; args?: Json; delay?: number };

const results: { name: string; ok: boolean; detail?: string }[] = [];
async function check(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (error) {
    results.push({ name, ok: false, detail: (error as Error).message });
  }
}

// --- scripted model ----------------------------------------------------------

const script: Reply[] = [];
const requests: Json[][] = [];

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.filter((c) => c?.type === "text").map((c) => c.text).join("") : "";
}

const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    const data = JSON.parse(body) as { messages: Json[] };
    requests.push(data.messages);
    const reply = script.shift() ?? { text: "(script exhausted)" };
    const chunk = (delta: Json, finish: string | null = null) => ({
      id: "v", object: "chat.completion.chunk", created: 0, model: "mock-agent",
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(finish ? { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } : {}),
    });
    const chunks = [chunk({ role: "assistant", content: "" })];
    if (reply.text) chunks.push(chunk({ content: reply.text }));
    if (reply.tool) {
      chunks.push(chunk({
        tool_calls: [{ index: 0, id: `call_${requests.length}`, type: "function", function: { name: reply.tool, arguments: JSON.stringify(reply.args ?? {}) } }],
      }));
    }
    chunks.push(chunk({}, reply.tool ? "tool_calls" : "stop"));
    setTimeout(() => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
      res.end("data: [DONE]\n\n");
    }, reply.delay ?? 10);
  });
});

// --- pi ---------------------------------------------------------------------

const deliveries: { content: string; options: Json }[] = [];
const events: Json[] = [];

function waitFor(predicate: (event: Json) => boolean, timeoutMs = 15_000, from = 0): Promise<Json> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const poll = () => {
      const found = events.slice(from).find(predicate);
      if (found) return resolve(found);
      if (Date.now() - started > timeoutMs) return reject(new Error("timed out waiting for an event"));
      setTimeout(poll, 20);
    };
    poll();
  });
}
const settled = (from: number) => waitFor((e) => e.type === "agent_settled", 15_000, from);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-verify-"));
  const agentDir = path.join(root, "pi");
  const cwd = path.join(root, "work");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(path.join(cwd, "sub"), { recursive: true });
  fs.writeFileSync(path.join(cwd, "notes.txt"), "hello\n");
  fs.writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({
    providers: {
      mock: {
        baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "mock-key",
        models: [{ id: "mock-agent", input: ["text"], contextWindow: 32000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      },
    },
  }));

  const pi = new PiProcess({
    cwd,
    args: [
      "-e", path.join(import.meta.dirname, "fixtures", "verify-pi-extension.ts"),
      "--no-approve", "--no-skills", "--no-context-files",
      "--tools", "read,bash,edit,write,grep,find,ls",
      "--session-dir", path.join(root, "sessions"),
    ],
    env: { ...process.env, NODE_ENV: undefined, PI_CODING_AGENT_DIR: agentDir },
  });
  pi.on("event", (event) => events.push(event));
  pi.on("host_request", ({ id, request }) => {
    if (request.kind === "dialog" && request.title.startsWith(VERIFY_TITLE_PREFIX)) {
      const next = deliveries.shift();
      pi.respondHost(id, { value: next ? JSON.stringify(next) : "" });
    }
  });
  await pi.start();
  try {
    await pi.send({ type: "set_model", provider: "mock", modelId: "mock-agent" }, 30_000);
    await run(pi);
    // Item 3: the delivered messages read back from the session file.
    const state = await pi.send<Json>({ type: "get_state" });
    await check("3. anywhere-group messages are read back from the session file as custom messages", async () => {
      const history = new SessionHistory(String(state.sessionFile), String(state.sessionId));
      const page = await history.page({});
      const custom = page.messages.filter((m) => m.role === "custom" && m.customType === "anywhere-group");
      assert.ok(custom.length >= 4, `expected 4 group messages, found ${custom.length}`);
      assert.ok(!page.messages.some((m) => m.role === "user" && textOf(m.content).includes("/verify-sync")), "the command left a user message");
    });
  } finally {
    await pi.stop();
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function run(pi: PiProcess) {
  // 1 + 2a: an extension command while idle, delivering a context-only message.
  await check("1. an extension command sent through RPC prompt is handled, without a user message or a run", async () => {
    deliveries.push({ content: "[group] A: context only", options: { deliverAs: "nextTurn" } });
    const from = events.length;
    const response = await pi.send<Json>({ type: "prompt", message: "/verify-sync" });
    assert.equal(response.disposition, "handled");
    await sleep(300);
    assert.ok(!events.slice(from).some((e) => e.type === "agent_start"), "the command started a run");
    assert.equal(requests.length, 0);
  });
  await check("2a. deliverAs nextTurn reaches the model with the next user prompt (after it)", async () => {
    script.push({ text: "R1" });
    const from = events.length;
    await pi.send({ type: "prompt", message: "hello" });
    await settled(from);
    const texts = requests[0].map((m) => textOf(m.content));
    const group = texts.findIndex((t) => t.includes("context only"));
    const user = texts.findIndex((t) => t === "hello");
    assert.ok(group >= 0 && user >= 0 && group > user, `context at ${group}, prompt at ${user}`);
  });
  await check("2a'. without triggerTurn an idle session stores the message at once: it precedes the next prompt", async () => {
    script.push({ text: "R1b" });
    deliveries.push({ content: "[group] A2: stored context", options: {} });
    let from = events.length;
    await pi.send({ type: "prompt", message: "/verify-sync" });
    await sleep(300);
    assert.ok(!events.slice(from).some((e) => e.type === "agent_start"), "the delivery started a run");
    from = events.length;
    await pi.send({ type: "prompt", message: "hello again" });
    await settled(from);
    const texts = requests.at(-1)!.map((m) => textOf(m.content));
    const group = texts.findIndex((t) => t.includes("stored context"));
    const user = texts.findIndex((t) => t === "hello again");
    assert.ok(group >= 0 && user > group, `context at ${group}, prompt at ${user}`);
  });

  // 2b: triggerTurn while idle starts a run with the custom message last.
  await check("2b. triggerTurn while idle starts a run on the delivered message", async () => {
    script.push({ text: "R2" });
    deliveries.push({ content: "[group] B: @you please answer", options: { triggerTurn: true, deliverAs: "followUp" } });
    const from = events.length;
    await pi.send({ type: "prompt", message: "/verify-sync" });
    await settled(from);
    const last = requests.at(-1)!;
    assert.match(textOf(last.at(-1)!.content), /please answer/);
    assert.ok(events.slice(from).some((e) => e.type === "message_start" && (e.message as Json).role === "custom"),
      "no message_start for the custom message");
  });

  // 4a: get_last_assistant_text after a plain answer.
  await check("4a. get_last_assistant_text returns the last answer", async () => {
    const { text } = await pi.send<{ text: string | null }>({ type: "get_last_assistant_text" });
    assert.equal(text, "R2");
  });

  // 1 + 2c: the command runs at once during a run; followUp waits for the run to end.
  await check("1/2c. a command during a run runs at once; followUp is handled after the run", async () => {
    script.push({ tool: "read", args: { path: "notes.txt" }, text: "reading", delay: 1200 }, { text: "R3" }, { text: "R4" });
    deliveries.push({ content: "[group] C: @you follow-up", options: { triggerTurn: true, deliverAs: "followUp" } });
    const from = events.length;
    await pi.send({ type: "prompt", message: "slow task" });
    await waitFor((e) => e.type === "agent_start", 5_000, from);
    const response = await pi.send<Json>({ type: "prompt", message: "/verify-sync" }, 2_000);
    assert.equal(response.disposition, "handled");
    assert.ok(!events.slice(from).some((e) => e.type === "agent_settled"), "the command waited for the run");
    await settled(from);
    await sleep(500);
    const after = requests.slice(-3).map((messages) => textOf(messages.at(-1)!.content));
    assert.match(after[2] ?? "", /follow-up/, `last requests ended with ${JSON.stringify(after)}`);
    const { text } = await pi.send<{ text: string | null }>({ type: "get_last_assistant_text" });
    assert.equal(text, "R4");
  });

  // 6: file tool paths reach the tool_call hook; a block becomes the tool result.
  await check("6. tool_call sees the path of read/write/edit/grep/find/ls; a block reason reaches the model", async () => {
    script.push(
      { tool: "ls", args: { path: "sub" } },
      { tool: "grep", args: { pattern: "x", path: "sub" } },
      { tool: "find", args: { pattern: "*.txt" } },
      { tool: "write", args: { path: "blocked.txt", content: "x" } },
      { text: "" },
    );
    const from = events.length;
    await pi.send({ type: "prompt", message: "tools" });
    await settled(from);
    const recorded = events.slice(from)
      .filter((e) => e.type === "entry_appended" && (e.entry as Json).customType === "verify-tool-call")
      .map((e) => (e.entry as Json).data as Json);
    assert.deepEqual(recorded.map((r) => [r.toolName, r.path]), [["ls", "sub"], ["grep", "sub"], ["find", null], ["write", "blocked.txt"]]);
    const blocked = events.slice(from).find((e) => e.type === "tool_execution_end" && e.toolName === "write") as Json;
    assert.equal(blocked.isError, true);
    assert.match(JSON.stringify(blocked.result), /writing here is not allowed/);
    assert.ok(!fs.existsSync(path.join(String((await pi.send<Json>({ type: "get_state" })).sessionFile), "..", "blocked.txt")));
  });

  // 4b: a run whose last message has no text.
  await check("4b. get_last_assistant_text has no text when the run ends without text", async () => {
    const data = await pi.send<{ text?: string | null }>({ type: "get_last_assistant_text" });
    assert.ok(data.text == null, `got ${JSON.stringify(data)}`);
  });
}

function sandboxCheck() {
  // 7. bubblewrap: the state directory is hidden, the workspace writable, the rest read-only.
  const bwrap = spawnSync("bwrap", ["--version"], { encoding: "utf8" });
  if (bwrap.error) {
    results.push({ name: "7. bubblewrap", ok: false, detail: "bwrap is not installed" });
    return;
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-bwrap-"));
  const state = path.join(root, "state");
  const work = path.join(root, "work");
  fs.mkdirSync(state);
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(state, "auth.json"), "secret");
  const started = process.hrtime.bigint();
  const result = spawnSync("bwrap", [
    "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc",
    "--tmpfs", state, "--bind", work, work, "--chdir", work,
    "bash", "-c", "echo ok > out.txt; cat " + JSON.stringify(path.join(state, "auth.json")) + " 2>/dev/null; touch /usr/anywhere-test 2>/dev/null; echo $?",
  ], { encoding: "utf8" });
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  try {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "1");
    assert.equal(fs.readFileSync(path.join(work, "out.txt"), "utf8"), "ok\n");
    results.push({ name: `7. bubblewrap ${bwrap.stdout.trim()} hides the state directory (${ms.toFixed(0)} ms per command)`, ok: true });
  } catch (error) {
    results.push({ name: "7. bubblewrap", ok: false, detail: `${(error as Error).message} ${result.stderr}` });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main()
  .catch((error) => results.push({ name: "pi run", ok: false, detail: (error as Error).stack }))
  .finally(() => {
    sandboxCheck();
    for (const result of results) {
      console.log(`${result.ok ? "ok  " : "FAIL"} ${result.name}${result.detail ? `\n     ${result.detail}` : ""}`);
    }
    process.exit(results.every((result) => result.ok) ? 0 : 1);
  });
