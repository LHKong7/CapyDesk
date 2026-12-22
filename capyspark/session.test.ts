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

import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type AssistantMessage, type FauxResponseFactory } from "@earendil-works/pi-ai";

import { SessionHistory } from "../lib/agent/history-store";
import type { HostReply, HostRequest, CapySparkConfig } from "../lib/agent/capyspark-protocol";
import { LocalGateway } from "./llm";
import { permissionModule, reviewPartChars, reviewPrompts, splitAction } from "./modules/permission";
import type { HostClient, ModuleFactory } from "./modules/types";
import { boundaryRules } from "./sandbox";
import { AgentSession } from "./session";
import { SessionFile } from "./session-file";
import { directBackend } from "./tools/direct-backend";

type Json = Record<string, unknown>;

function setup(t: TestContext, options: { approval?: "auto" | "user" | "agent"; maxTurns?: number; answer?: (request: HostRequest) => HostReply; modules?: ModuleFactory[] } = {}) {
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

test("the last reply text skips replies without text that did not end normally, within the run", async (t) => {
  const { session, faux, events, nextSettle } = setup(t);
  await session.init();
  const run = async (...replies: AssistantMessage[]) => {
    faux.setResponses(replies);
    const settled = nextSettle();
    await session.prompt("go", undefined, undefined);
    await settled;
    return report(events);
  };
  assert.equal((await run(fauxAssistantMessage([fauxText("First answer.")]))).lastAssistantText, "First answer.");

  // Text, then tools, then a failure without text: the text said before it counts (pi #12119).
  const failed = await run(
    fauxAssistantMessage([fauxText("Checking."), fauxToolCall("ls", {})], { stopReason: "toolUse" }),
    fauxAssistantMessage([], { stopReason: "error", errorMessage: "400 invalid request" }),
  );
  assert.equal(failed.stopReason, "error");
  assert.equal(failed.lastAssistantText, "Checking.");
  assert.equal(session.lastAssistantText(), "Checking.");

  // A run that fails before saying anything has no text: an earlier run's answer is not reused.
  const silent = await run(fauxAssistantMessage([], { stopReason: "error", errorMessage: "400 invalid request" }));
  assert.equal(silent.lastAssistantText, null);
  assert.equal(session.lastAssistantText(), null);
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

/**
 * The faux model as agent and as reviewer: the agent's replies in order; the
 * reviewer allows, denies an action that shows "DENY", and answers nonsense
 * to one that shows "GARBLE". Each review's prompt is kept in `reviews`.
 */
function agentAndReviewer(replies: AssistantMessage[], reviews: string[]): FauxResponseFactory {
  return (context) => {
    const last = context.messages.at(-1);
    const prompt = last?.role === "user" && typeof last.content === "string" ? last.content : "";
    if (prompt.startsWith("The user's recent requests:")) {
      reviews.push(prompt);
      const action = prompt.slice(prompt.indexOf("Proposed action:"));
      if (action.includes("GARBLE")) return fauxAssistantMessage("I am not sure.");
      const deny = action.includes("DENY");
      return fauxAssistantMessage(JSON.stringify({ decision: deny ? "deny" : "allow", reason: deny ? "包含 DENY" : "与任务相关" }));
    }
    const reply = replies.shift();
    assert.ok(reply, "the agent has a reply left");
    return reply;
  };
}

/** A file's text of about `chars` characters, with `marker` on a line in its middle. */
function longText(chars: number, marker = "") {
  const lines: string[] = [];
  for (let length = 0, i = 0; length < chars; i++) {
    const line = i === 600 && marker ? marker : `line ${i}: the quick brown fox jumps over the lazy dog`;
    lines.push(line);
    length += line.length + 1;
  }
  return `${lines.join("\n")}\n`;
}

test("an action longer than one review reads is split into overlapping parts that hold all of it", () => {
  const action = JSON.stringify({ path: "big.txt", content: `${longText(70_000)}末尾的表情😀😀😀` }, null, 2);
  for (const size of [4000, 9999, 30_000]) {
    const parts = splitAction(action, size);
    assert.ok(parts.length > 1);
    assert.equal(parts[0].start, 0);
    assert.equal(parts.at(-1)!.end, action.length);
    for (const [index, part] of parts.entries()) {
      assert.equal(part.text, action.slice(part.start, part.end));
      assert.ok(part.text.length <= size, "a part fits one review");
      assert.ok(!/^[\udc00-\udfff]|[\ud800-\udbff]$/.test(part.text), "no surrogate pair is split");
      if (index > 0) assert.ok(part.start < parts[index - 1].end && part.start > parts[index - 1].start, "parts overlap and move on");
    }
  }
  assert.deepEqual(splitAction("short", 4000), [{ text: "short", start: 0, end: 5 }]);

  // Short actions are reviewed whole, as before.
  const input = { command: "ls -la" };
  assert.deepEqual(reviewPrompts("- list files", "bash", input, 100_000), [
    `The user's recent requests:\n- list files\n\nProposed action:\ntool: bash\narguments: ${JSON.stringify(input, null, 2)}`,
  ]);
  // Long ones in parts, each with the path in the outline and the whole of its part.
  const big = { path: "big.txt", content: longText(100_000) };
  const prompts = reviewPrompts("- write it", "write", big, 100_000);
  const parts = splitAction(JSON.stringify(big, null, 2), reviewPartChars(100_000));
  assert.equal(prompts.length, parts.length);
  for (const [index, prompt] of prompts.entries()) {
    assert.match(prompt, /"path": "big\.txt"/);
    assert.match(prompt, /"content": "<text of \d+ characters>"/);
    assert.ok(prompt.includes(`Part ${index + 1} of ${parts.length}`));
    assert.ok(prompt.includes(parts[index].text));
  }
  assert.equal(reviewPartChars(undefined), 8000);
  assert.equal(reviewPartChars(8000), 4000);
  assert.equal(reviewPartChars(1_000_000), 60_000);
});

test("in agent approval mode a long write is reviewed in parts by the model, not handed to the user", async (t) => {
  const { session, faux, events, nextSettle, requests, work } = setup(t, { approval: "agent" });
  await session.init();
  const content = longText(100_000);
  const reviews: string[] = [];
  faux.setResponses(Array(20).fill(agentAndReviewer([
    fauxAssistantMessage([fauxToolCall("write", { path: "big.txt", content })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("Written.")]),
  ], reviews)));
  const settled = nextSettle();
  await session.prompt("write a long file", undefined, undefined);
  await settled;
  assert.deepEqual(requests.filter((request) => request.kind === "permission"), [], "no approval card");
  assert.equal(fs.readFileSync(path.join(work, "big.txt"), "utf8"), content);
  assert.ok(reviews.length > 1, "reviewed in parts");
  for (const review of reviews) assert.ok(review.length < reviewPartChars(100_000) + 6000, "each review fits the model");
  const review = events.find((event) => event.type === "entry_appended")?.entry as Json;
  assert.equal((review.data as Json).mode, "agent");
  assert.equal((review.data as Json).decision, "allow");
});

test("in agent approval mode one denied part denies a long action, and a failed part asks the user", async (t) => {
  const { session, faux, events, nextSettle, requests, work } = setup(t, {
    approval: "agent",
    answer: (request) => (request.kind === "permission" ? { choice: "deny" } : { cancelled: true }),
  });
  await session.init();
  const reviews: string[] = [];
  faux.setResponses(Array(40).fill(agentAndReviewer([
    fauxAssistantMessage([fauxToolCall("write", { path: "denied.txt", content: longText(100_000, "DENY this line") })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("write", { path: "garbled.txt", content: longText(100_000, "GARBLE this line") })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("Stopped.")]),
  ], reviews)));
  const settled = nextSettle();
  await session.prompt("write two long files", undefined, undefined);
  await settled;
  assert.ok(!fs.existsSync(path.join(work, "denied.txt")));
  assert.ok(!fs.existsSync(path.join(work, "garbled.txt")));
  const decisions = events.filter((event) => event.type === "entry_appended").map((event) => (event.entry as { data: Json }).data);
  assert.deepEqual(decisions.map((data) => [data.mode, data.decision]), [["agent", "deny"], ["user", "deny"]]);
  assert.equal(decisions[0].reason, "包含 DENY");
  const cards = requests.filter((request) => request.kind === "permission") as { toolName: string; title: string }[];
  assert.equal(cards.length, 1, "only the failed review asks");
  assert.equal(cards[0].toolName, "write");
  assert.match(cards[0].title, /^自审失败（审查结果无法解析）/);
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

test("what sub-sessions used counts toward the run's budget (runBudget, addRunUsage)", async (t) => {
  // A tool that adds usage as session_wait does for a finished sub-session.
  let seen: ReturnType<AgentSession["runBudget"]> = null;
  const { session, faux, events, nextSettle } = setup(t, {
    modules: [(context) => ({
      name: "fake-sub",
      tools: () => [{
        name: "fake_wait", label: "fake_wait", description: "", parameters: { type: "object", properties: {} }, approval: "never", access: "observe",
        async execute() {
          seen = context.session.runBudget!();
          context.session.addRunUsage!(5000, 0.5);
          return { content: [{ type: "text", text: "done" }], details: {} };
        },
      }],
    })],
  });
  await session.init();
  assert.equal(session.runBudget(), null, "no run");
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("fake_wait", {})], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("never reached")]),
  ]);
  const settled = nextSettle();
  await session.prompt("work", undefined, undefined, { maxTokens: 4000 });
  await settled;
  assert.deepEqual(seen!.budget, { maxTokens: 4000 });
  assert.ok(seen!.used.tokens > 0 && seen!.used.tokens < 4000, "the run's own usage so far");
  assert.equal(report(events).stopReason, "budget");
  assert.equal(faux.getPendingResponseCount(), 1);

  // The next run starts from nothing again.
  await new Promise((resolve) => setImmediate(resolve));
  faux.setResponses([fauxAssistantMessage([fauxText("ok")])]);
  const again = nextSettle();
  await session.prompt("more", undefined, undefined, { maxTokens: 4000 });
  await again;
  assert.equal(report(events).stopReason, "stop");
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

test("switching sessions continues an earlier conversation from its own file", async (t) => {
  const { session, faux, nextSettle, root } = setup(t);
  await session.init();
  faux.setResponses([fauxAssistantMessage([fauxText("first answer")])]);
  let settled = nextSettle();
  await session.prompt("the first conversation", undefined, undefined);
  await settled;
  const first = session.state();

  await session.newSession();
  faux.setResponses([fauxAssistantMessage([fauxText("second answer")])]);
  settled = nextSettle();
  await session.prompt("the second conversation", undefined, undefined);
  await settled;
  const second = session.state();
  assert.notEqual(second.sessionFile, first.sessionFile);

  await session.switchSession(String(first.sessionFile));
  assert.equal(session.state().sessionId, first.sessionId);
  const texts = session.messages.filter((message) => message.role === "user").map((message) => JSON.stringify(message.content));
  assert.equal(texts.length, 1);
  assert.match(texts[0], /the first conversation/);

  // A reply continues the first file.
  faux.setResponses([fauxAssistantMessage([fauxText("back again")])]);
  settled = nextSettle();
  await session.prompt("continue", undefined, undefined);
  await settled;
  assert.match(fs.readFileSync(String(first.sessionFile), "utf8"), /back again/);
  assert.doesNotMatch(fs.readFileSync(String(second.sessionFile), "utf8"), /back again/);

  // Only files of this agent's session directory.
  const outside = path.join(root, "elsewhere.jsonl");
  fs.copyFileSync(String(first.sessionFile), outside);
  await assert.rejects(session.switchSession(outside), /Not a session of this agent/);
});
