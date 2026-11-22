/**
 * CapySpark's session layer and loop against pi-ai's scripted faux provider:
 * events, persistence (read back by lib/agent/history-store.ts), tools,
 * queues, retries, the turn limit, permissions and injected messages.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";

import { SessionHistory } from "../lib/agent/history-store";
import type { HostReply, HostRequest, CapySparkConfig } from "../lib/agent/capyspark-protocol";
import { LocalGateway } from "./llm";
import { permissionModule } from "./modules/permission";
import type { HostClient, ModuleFactory } from "./modules/types";
import { boundaryRules } from "./sandbox";
import { AgentSession } from "./session";
import { SessionFile } from "./session-file";
import { directBackend } from "./tools/direct-backend";

type Json = Record<string, unknown>;

function setup(t: TestContext, options: { approval?: "auto" | "user"; maxTurns?: number; answer?: (request: HostRequest) => HostReply; modules?: ModuleFactory[] } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "capyspark-session-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  const settingsFile = path.join(root, "agent.json");
  fs.writeFileSync(settingsFile, JSON.stringify({ approvalMode: options.approval ?? "auto" }));

  const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1", contextWindow: 100_000, maxTokens: 4000, input: ["text", "image"] }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const config: CapySparkConfig = {
    protocol: 1,
    agent: { id: "tester", name: "Tester" },
    gateway: { socket: "", token: "" },
    paths: {
      stateDir: path.join(root, "state"),
      capySparkDir: path.join(root, "capyspark"),
      sessionDir: path.join(root, "sessions"),
      settingsFile,
      terminalDir: path.join(root, "terminal"),
      terminalRunner: "",
      tmuxSocket: "test",
      tmp: path.join(root, "tmp"),
      home: path.join(root, "home"),
    },
    session: { mode: "continue" },
    cwd: work,
    workspaces: [],
    boundary: { mode: "off", allowedApps: [], sandbox: false },
    desktop: { mode: "none", terminalTitle: "Agent Terminal" },
    model: { provider: "faux", id: "faux-1" },
    skills: { dirs: [], installed: false },
    contextFiles: false,
    mcp: {},
    limits: options.maxTurns ? { maxTurnsPerRun: options.maxTurns } : {},
  };
  const events: Json[] = [];
  const requests: HostRequest[] = [];
  const host: HostClient = {
    async request(request) {
      requests.push(request);
      return options.answer?.(request) ?? { cancelled: true };
    },
    async server(request, fallback) {
      void request;
      return fallback;
    },
  };
  let settled: (() => void) | null = null;
  const session = new AgentSession(config, {
    gateway: new LocalGateway(models),
    host,
    emit: (event) => {
      events.push(event);
      if (event.type === "agent_settled") settled?.();
    },
    terminal: directBackend,
    modules: options.modules ?? [(context) => permissionModule(context, { rules: boundaryRules(context.config), sandbox: false })],
    sleep: async () => {},
  });
  const nextSettle = () => new Promise<void>((resolve) => {
    settled = resolve;
  });
  return { root, work, faux, config, session, events, requests, nextSettle };
}

const types = (events: Json[]) => events.map((event) => event.type);
const report = (events: Json[]) => events.findLast((event) => event.type === "agent_settled")?.report as Json;

test("a prompt runs, streams pi-shaped events, and is persisted in pi's session format", async (t) => {
  const { session, faux, events, nextSettle, config } = setup(t);
  await session.init();
  faux.setResponses([fauxAssistantMessage([fauxText("Hello there.")])]);
  const settled = nextSettle();
  assert.equal(await session.prompt("hi", undefined, undefined), "started");
  await settled;

  const seen = types(events);
  assert.deepEqual(seen.slice(0, 2), ["agent_start", "turn_start"]);
  assert.ok(seen.includes("message_update"), "text streams as updates");
  assert.equal(seen.at(-1), "agent_settled");
  assert.equal(report(events).lastAssistantText, "Hello there.");
  assert.equal(report(events).stopReason, "stop");

  const state = session.state();
  const history = new SessionHistory(String(state.sessionFile), String(state.sessionId));
  const page = await history.page({ leafId: session.entries().leafId });
  assert.deepEqual(page.messages.map((message) => message.role), ["user", "assistant"]);
  const file = SessionFile.open(String(state.sessionFile));
  assert.equal(file.projection().messages[0].role, "system", "the system prompt is the first context message");
  assert.match(String((file.projection().messages[0] as { sections?: Json }).sections?.preamble), /You are CapySpark/);
  assert.ok(String(state.sessionFile).startsWith(config.paths.sessionDir));
});

test("tool calls run, their results follow, and the run continues to the answer", async (t) => {
  const { session, faux, events, nextSettle, work } = setup(t);
  await session.init();
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("write", { path: "note.txt", content: "abc" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("Written.")]),
  ]);
  const settled = nextSettle();
  await session.prompt("write a note", undefined, undefined);
  await settled;
  assert.equal(fs.readFileSync(path.join(work, "note.txt"), "utf8"), "abc");
  const end = events.find((event) => event.type === "tool_execution_end") as Json;
  assert.equal(end.isError, false);
  assert.ok(typeof end.durationMs === "number");
  assert.equal(report(events).turns, 2);
  const roles = session.messages.map((message) => message.role);
  assert.deepEqual(roles.slice(-4), ["user", "assistant", "toolResult", "assistant"]);
});

test("a message sent while running is queued as steering and delivered", async (t) => {
  const { session, faux, events, nextSettle } = setup(t);
  await session.init();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  faux.setResponses([
    async () => {
      await gate;
      return fauxAssistantMessage([fauxToolCall("ls", {})], { stopReason: "toolUse" });
    },
    fauxAssistantMessage([fauxText("ok")]),
  ]);
  const settled = nextSettle();
  await session.prompt("first", undefined, undefined);
  assert.equal(await session.prompt("also this", undefined, "steer"), "queued");
  assert.deepEqual(events.findLast((event) => event.type === "queue_update")?.steering, ["also this"]);
  release();
  await settled;
  const users = session.messages.filter((message) => message.role === "user");
  assert.equal(users.length, 2, "the steering message reached the conversation");
  assert.deepEqual(events.findLast((event) => event.type === "queue_update")?.steering, []);
});

test("a retryable error is retried after the failed reply is hidden", async (t) => {
  const { session, faux, events, nextSettle } = setup(t);
  await session.init();
  faux.setResponses([
    fauxAssistantMessage([], { stopReason: "error", errorMessage: "529 overloaded" }),
    fauxAssistantMessage([fauxText("Recovered.")]),
  ]);
  const settled = nextSettle();
  await session.prompt("hi", undefined, undefined);
  await settled;
  assert.ok(types(events).includes("auto_retry_start"));
  assert.equal(events.find((event) => event.type === "auto_retry_end")?.success, true);
  assert.equal(report(events).lastAssistantText, "Recovered.");
  assert.ok(!session.messages.some((message) => message.role === "assistant" && message.stopReason === "error"), "the failed reply left the context");
  assert.ok(session.entries().entries.some((entry) => entry.type === "context_edit"), "and is hidden with a context edit");
});

test("the turn limit ends a run after that many turns", async (t) => {
  const { session, faux, events, nextSettle } = setup(t, { maxTurns: 1 });
  await session.init();
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("ls", {})], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("never reached")]),
  ]);
  const settled = nextSettle();
  await session.prompt("loop", undefined, undefined);
  await settled;
  assert.equal(report(events).stopReason, "max_turns");
  assert.equal(faux.getPendingResponseCount(), 1);
});

test("in user approval mode a denied call is blocked and recorded", async (t) => {
  const { session, faux, events, nextSettle, requests, work } = setup(t, {
    approval: "user",
    answer: (request) => (request.kind === "permission" ? { choice: "deny" } : { cancelled: true }),
  });
  await session.init();
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("bash", { command: "touch blocked" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("Understood.")]),
  ]);
  const settled = nextSettle();
  await session.prompt("run it", undefined, undefined);
  await settled;
  assert.equal(requests[0]?.kind, "permission");
  assert.deepEqual((requests[0] as { choices: string[] }).choices, ["allow", "allow_session", "deny"]);
  assert.ok(!fs.existsSync(path.join(work, "blocked")));
  const end = events.find((event) => event.type === "tool_execution_end") as Json;
  assert.equal(end.isError, true);
  const review = events.find((event) => event.type === "entry_appended")?.entry as Json;
  assert.equal(review.customType, "capydesk-review");
  assert.equal((review.data as Json).decision, "deny");
});

test("injected messages: context is stored at once, followUp starts a run", async (t) => {
  const { session, faux, events, nextSettle } = setup(t);
  await session.init();
  session.inject([{ customType: "capydesk-group", content: "group says hi", display: true }], "context");
  assert.equal(session.messages.at(-1)?.role, "custom");
  assert.ok(!types(events).includes("agent_start"), "no run");
  faux.setResponses([fauxAssistantMessage([fauxText("Answering the group.")])]);
  const settled = nextSettle();
  session.inject([{ customType: "capydesk-group", content: "@Tester answer", display: true }], "followUp");
  await settled;
  assert.equal(report(events).lastAssistantText, "Answering the group.");
  assert.ok(session.entries().entries.filter((entry) => entry.type === "custom_message").length === 2);
});

test("a new process continues the latest session", async (t) => {
  const first = setup(t);
  await first.session.init();
  first.faux.setResponses([fauxAssistantMessage([fauxText("one")])]);
  const settled = first.nextSettle();
  await first.session.prompt("remember this", undefined, undefined);
  await settled;
  const file = first.session.state().sessionFile;

  const again = new AgentSession({ ...first.config }, {
    gateway: new LocalGateway((() => {
      const models = createModels();
      models.setProvider(first.faux.provider);
      return models;
    })()),
    host: { request: async () => ({ cancelled: true }), server: async (_request, fallback) => fallback },
    emit: () => {},
    terminal: directBackend,
  });
  await again.init();
  assert.equal(again.state().sessionFile, file);
  assert.ok(again.messages.some((message) => message.role === "user"));
});

test("a restart reopens a new session that has no message yet, not the conversation before it", async (t) => {
  const first = setup(t);
  await first.session.init();
  first.faux.setResponses([fauxAssistantMessage([fauxText("one")])]);
  const settled = first.nextSettle();
  await first.session.prompt("the old conversation", undefined, undefined);
  await settled;
  await first.session.newSession();
  const fresh = first.session.state();
  assert.ok(!fs.existsSync(String(fresh.sessionFile)), "a new session reaches the disk with its first message");

  // The bridge restarts CapySpark on the session it last saw (idle stop, profile change).
  const again = new AgentSession({ ...first.config, session: { mode: "open", file: String(fresh.sessionFile) } }, {
    gateway: new LocalGateway((() => {
      const models = createModels();
      models.setProvider(first.faux.provider);
      return models;
    })()),
    host: { request: async () => ({ cancelled: true }), server: async (_request, fallback) => fallback },
    emit: () => {},
    terminal: directBackend,
  });
  await again.init();
  assert.equal(again.state().sessionFile, fresh.sessionFile);
  assert.equal(again.state().sessionId, fresh.sessionId);
  assert.ok(!again.messages.some((message) => message.role === "user"), "the old conversation is not reopened");
});

test("a run budget ends the run after the turn that reaches it", async (t) => {
  const { session, faux, events, nextSettle } = setup(t);
  await session.init();
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("ls", {})], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("never reached")]),
  ]);
  const settled = nextSettle();
  await session.prompt("work", undefined, undefined, { maxTokens: 1 });
  await settled;
  assert.equal(report(events).stopReason, "budget");
  assert.equal(faux.getPendingResponseCount(), 1);
});

test("screenshots beyond the newest few are replaced by a note in what the model sees", async () => {
  const { pruneScreenshots, PRUNED_SCREENSHOT } = await import("./pruning");
  const shot = (i: number) => ({
    role: "toolResult" as const, toolCallId: `c${i}`, toolName: "screenshot", isError: false, timestamp: i,
    content: [{ type: "text" as const, text: `shot ${i}` }, { type: "image" as const, data: "AAAA", mimeType: "image/png" }],
  });
  const five = Array.from({ length: 5 }, (_, i) => shot(i));
  assert.equal(pruneScreenshots(five), five, "below twice the kept number nothing changes");
  const seven = pruneScreenshots(Array.from({ length: 7 }, (_, i) => shot(i)));
  const images = seven.map((message) => (message as ReturnType<typeof shot>).content.filter((block) => block.type === "image").length);
  assert.deepEqual(images, [0, 0, 0, 1, 1, 1, 1]);
  assert.equal((seven[0] as ReturnType<typeof shot>).content[1].type === "text" && ((seven[0] as ReturnType<typeof shot>).content[1] as { text: string }).text, PRUNED_SCREENSHOT);
});

test("pruning in place releases the same screenshots, batch by batch, as pruning a copy", async () => {
  const { pruneScreenshots, releasePrunedScreenshots } = await import("./pruning");
  const shot = (i: number) => ({
    role: "toolResult" as const, toolCallId: `c${i}`, toolName: "screenshot", isError: false, timestamp: i,
    content: [{ type: "text" as const, text: `shot ${i}` }, { type: "image" as const, data: "AAAA", mimeType: "image/png" }] as ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[],
  });
  const hasImage = (message: unknown) => (message as ReturnType<typeof shot>).content.some((block) => block.type === "image");
  const live: ReturnType<typeof shot>[] = [];
  for (let n = 1; n <= 20; n++) {
    live.push(shot(n));
    // What the model is sent each request, with images released along the way…
    const sent = releasePrunedScreenshots(live as never);
    assert.ok((sent as unknown) === live, "the same array, changed in place");
    // …is what pruning the full, untouched history would send.
    const expected = pruneScreenshots(Array.from({ length: n }, (_, i) => shot(i + 1)) as never);
    assert.deepEqual(sent.map(hasImage), expected.map(hasImage), `after ${n} screenshots`);
  }
});

test("images the model will not see again leave memory; the session file keeps them", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "capyspark-release-"));
  try {
    const file = SessionFile.create(dir, dir);
    const image = { type: "image" as const, data: "SCREENSHOTDATA", mimeType: "image/png" };
    file.appendMessage({ role: "user", content: [{ type: "text", text: "look" }], timestamp: 1 });
    file.appendMessage({
      role: "assistant", content: [{ type: "toolCall", id: "c1", name: "screenshot", arguments: {} }], api: "x", provider: "faux", model: "faux-1",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "toolUse", timestamp: 2,
    } as never);
    const old = file.appendMessage({ role: "toolResult", toolCallId: "c1", toolName: "screenshot", isError: false, content: [image], timestamp: 3 });
    const kept = file.appendMessage({ role: "user", content: [{ type: "text", text: "again" }, image], timestamp: 4 });
    assert.equal(file.releaseImages(), 0, "everything is still in the context");

    file.appendCompaction({ summary: "earlier work", firstKeptEntryId: kept, tokensBefore: 100 });
    assert.equal(file.releaseImages(), 1);
    const content = (id: string) => (file.getEntry(id) as { message: { content: { type: string }[] } }).message.content;
    assert.ok(!content(old).some((block) => block.type === "image"), "the compacted screenshot left memory");
    assert.ok(content(kept).some((block) => block.type === "image"), "the kept message still has its image");
    assert.ok(fs.readFileSync(file.file, "utf8").includes('"data":"SCREENSHOTDATA"'), "the file still has it");
    const reopened = SessionFile.open(file.file);
    assert.ok(reopened.projection().messages.some((message) => JSON.stringify(message).includes("SCREENSHOTDATA")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
