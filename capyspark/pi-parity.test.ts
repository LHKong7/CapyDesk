/**
 * CapySpark against pi, live and in-process: each scenario runs on pi's own
 * AgentSession (pi-coding-agent, built with its SDK) and on CapySpark's
 * AgentSession, both against pi-ai's scripted faux provider, and the event
 * sequences and session entries must match.
 *
 * The scenarios cover the agent loop's two loops (tool calls and steering
 * inside, follow-ups outside) and its two queues in both modes, aborts at
 * every stage, retries, compaction and errors. Actions happen at fixed points
 * so both engines see them at the same moment: inside a tool (awaited by the
 * loop), inside a model request (a faux response factory), or in an event
 * listener.
 *
 * Unlike the recorded fixtures of scripts/test-capyspark-conformance.ts, this needs
 * pi-coding-agent installed, which stays a dependency for its ModelRuntime.
 *
 *   node --import tsx --test capyspark/pi-parity.test.ts
 *   PARITY_SHOW=1 node --import tsx --test capyspark/pi-parity.test.ts   # print both sequences
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall,
  type Context, type FauxResponseStep,
} from "@earendil-works/pi-ai";
import { createAgentSession, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";

import type { HostClient } from "./modules/types";
import type { CapySparkConfig } from "../lib/agent/capyspark-protocol";
import { LocalGateway } from "./llm";
import { AgentSession } from "./session";
import { directBackend } from "./tools/direct-backend";
import type { ToolDef } from "./tools/types";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

// --- scenarios -------------------------------------------------------------------------------

/** What a scenario can do while a run is going on. */
interface Driver {
  steer(text: string): Promise<void>;
  followUp(text: string): Promise<void>;
  /** Abort the run (synchronously; the engine settles on its own). */
  abort(): void;
}

interface ToolSpec {
  name: string;
  executionMode?: "sequential";
  run(args: Json, context: { signal: AbortSignal; update(text: string): void; driver: Driver }): Promise<{ text: string; isError?: boolean; terminate?: boolean }>;
}

interface Settings {
  steeringMode?: "all" | "one-at-a-time";
  followUpMode?: "all" | "one-at-a-time";
  retry?: { enabled?: boolean; maxRetries?: number; baseDelayMs?: number };
  compaction?: { enabled?: boolean; reserveTokens?: number; keepRecentTokens?: number };
}

interface Scenario {
  name: string;
  settings?: Settings;
  contextWindow?: number;
  tools?: ToolSpec[];
  /** The model's replies, in order; compaction's summary requests are answered separately. */
  replies(driver: Driver): FauxResponseStep[];
  prompt: string;
  /** Called on every event, synchronously. */
  onEvent?(event: Json, driver: Driver): void;
  /** Files in the agent directory (pi's agentDir, CapySpark's capySparkDir), e.g. prompts/x.md. */
  agentFiles?: Record<string, string>;
  /** Files in the working directory (a project's own .pi/ or .agents/skills), which both ignore, as CapyDesk ran pi (--no-approve). */
  projectFiles?: Record<string, string>;
  /** Hold compaction's summary requests until they are aborted. */
  holdSummary?: boolean;
  /** Once the first run has settled: more commands on the session; the lines it returns are compared too. */
  after?(session: SessionDriver): Promise<string[]>;
}

/** Commands on a session between runs (`after`). */
interface SessionDriver {
  prompt(text: string): Promise<void>;
  compact(): Promise<void>;
  abort(): Promise<void>;
  /** Resolves when the session is idle again. */
  idle(): Promise<void>;
  /** Resolves at the next event of this type. */
  next(type: string): Promise<void>;
}

/** What a promise did, as a line to compare. */
const outcome = (label: string, promise: Promise<unknown>) =>
  promise.then(() => `${label}: done`, (error: Error) => `${label}: failed "${error.message}"`);

function writeFiles(base: string, files: Record<string, string> | undefined) {
  for (const [name, content] of Object.entries(files ?? {})) {
    fs.mkdirSync(path.dirname(path.join(base, name)), { recursive: true });
    fs.writeFileSync(path.join(base, name), content);
  }
}

/** Each engine's own folders, named the same in both runs' events. */
function scrub(run: Run, folders: Record<string, string>): Run {
  let text = JSON.stringify(run);
  for (const [name, folder] of Object.entries(folders)) text = text.replaceAll(folder, `<${name}>`);
  return JSON.parse(text) as Run;
}

const PARAMETERS = { type: "object", properties: { label: { type: "string" } }, additionalProperties: false } as const;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const call = (name: string, label: string, id: string) => fauxToolCall(name, { label }, { id });
const reply = (text: string) => fauxAssistantMessage([fauxText(text)]);
const calls = (...blocks: ReturnType<typeof fauxToolCall>[]) => fauxAssistantMessage(blocks, { stopReason: "toolUse" });

/** A tool that answers after `ms`, saying its label. */
const echo = (name = "echo", ms = 0): ToolSpec => ({
  name,
  async run(args) {
    if (ms) await wait(ms);
    return { text: `${name}: ${args.label}` };
  },
});

/** A tool that does `action` while it runs (queue a message, abort). */
const acting = (name: string, action: (driver: Driver, args: Json) => Promise<void> | void, options: { waitForAbort?: boolean } = {}): ToolSpec => ({
  name,
  async run(args, { signal, driver }) {
    await action(driver, args);
    if (options.waitForAbort && !signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    return { text: `${name}: ${args.label}${signal.aborted ? " (aborted)" : ""}` };
  },
});

const overloaded = () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "529 Overloaded: the server is overloaded" });
const overflowError = () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "prompt is too long: 213462 tokens > 200000 maximum" });

/**
 * A tool whose result is ~15k tokens, so the context crosses the compaction
 * threshold at the same turn on both engines (their system prompts differ by
 * far less than one result).
 */
const big: ToolSpec = { name: "big", async run(args) { return { text: `big ${args.label}: ${"x".repeat(60_000)}` }; } };
/** contextWindow 60k, reserve 16384: compaction past ~43.6k tokens, i.e. after the third big result. */
const BIG_WINDOW = 60_000;

const SCENARIOS: Scenario[] = [
  {
    name: "a text answer",
    replies: () => [reply("Hello.")],
    prompt: "hi",
  },
  {
    name: "a tool call, then the answer",
    tools: [echo()],
    replies: () => [calls(call("echo", "one", "c1")), reply("Done.")],
    prompt: "use echo",
  },
  {
    name: "parallel calls finish out of order; results keep the model's order",
    tools: [echo("slow", 40), echo("fast", 0)],
    replies: () => [calls(call("slow", "a", "c1"), call("fast", "b", "c2")), reply("Both done.")],
    prompt: "both",
  },
  {
    name: "a sequential tool runs the batch one call at a time",
    tools: [{ ...echo("serial", 10), executionMode: "sequential" }, echo("fast", 0)],
    replies: () => [calls(call("serial", "a", "c1"), call("fast", "b", "c2")), reply("Done.")],
    prompt: "in order",
  },
  {
    name: "two steering messages queued during a tool: one per turn (one-at-a-time)",
    tools: [acting("queue", async (driver) => {
      await driver.steer("steer one");
      await driver.steer("steer two");
    })],
    replies: () => [calls(call("queue", "x", "c1")), reply("After one."), reply("After two.")],
    prompt: "go",
  },
  {
    name: "two steering messages in one turn (steeringMode all)",
    settings: { steeringMode: "all" },
    tools: [acting("queue", async (driver) => {
      await driver.steer("steer one");
      await driver.steer("steer two");
    })],
    replies: () => [calls(call("queue", "x", "c1")), reply("After both.")],
    prompt: "go",
  },
  {
    name: "follow-ups queued during a request wait until the agent would stop, one at a time",
    replies: (driver) => [
      async () => {
        await driver.followUp("follow one");
        await driver.followUp("follow two");
        return reply("First answer.");
      },
      reply("Second answer."),
      reply("Third answer."),
    ],
    prompt: "start",
  },
  {
    name: "follow-ups all at once (followUpMode all)",
    settings: { followUpMode: "all" },
    replies: (driver) => [
      async () => {
        await driver.followUp("follow one");
        await driver.followUp("follow two");
        return reply("First answer.");
      },
      reply("Second answer."),
    ],
    prompt: "start",
  },
  {
    name: "steering comes before follow-ups, which wait for the end",
    tools: [acting("queue", async (driver) => {
      await driver.followUp("follow");
      await driver.steer("steer");
    })],
    replies: () => [calls(call("queue", "x", "c1")), reply("After steering."), reply("After follow-up.")],
    prompt: "go",
  },
  {
    name: "steering queued during a request enters before the next one",
    tools: [echo()],
    replies: (driver) => [
      async () => {
        await driver.steer("steer during request");
        return calls(call("echo", "one", "c1"));
      },
      reply("Saw the steering."),
    ],
    prompt: "go",
  },
  {
    name: "terminate: a batch whose results all terminate ends the tool loop",
    tools: [{ name: "stop", async run() { return { text: "stopping", terminate: true }; } }],
    replies: () => [calls(call("stop", "x", "c1")), reply("never")],
    prompt: "stop",
  },
  {
    name: "a length stop fails its tool calls instead of running them",
    tools: [echo()],
    replies: () => [fauxAssistantMessage([call("echo", "cut", "c1")], { stopReason: "length" }), reply("Retried.")],
    prompt: "long",
  },
  {
    name: "unknown tools and invalid arguments become error results",
    tools: [echo()],
    replies: () => [
      calls(fauxToolCall("missing", {}, { id: "c1" }), fauxToolCall("echo", { label: 5 } as never, { id: "c2" }), call("echo", "fine", "c3")),
      reply("Handled."),
    ],
    prompt: "errors",
  },
  {
    name: "a tool that throws becomes an error result",
    tools: [{ name: "boom", async run() { throw new Error("exploded"); } }],
    replies: () => [calls(call("boom", "x", "c1")), reply("Saw it fail.")],
    prompt: "boom",
  },
  {
    name: "abort while the model streams",
    replies: (driver) => [
      async () => {
        driver.abort();
        return reply("This is cut off.");
      },
    ],
    prompt: "go",
  },
  {
    name: "abort during a tool: the run ends after the batch",
    tools: [acting("hang", (driver) => driver.abort(), { waitForAbort: true }), echo("fast")],
    replies: () => [calls(call("hang", "x", "c1"), call("fast", "y", "c2")), reply("never")],
    prompt: "go",
  },
  {
    name: "abort during a tool with a steering message queued",
    tools: [acting("hang", async (driver) => {
      await driver.steer("steer before abort");
      driver.abort();
    }, { waitForAbort: true })],
    replies: () => [calls(call("hang", "x", "c1")), reply("never")],
    prompt: "go",
  },
  {
    name: "abort during a sequential batch: the rest end as aborted",
    tools: [{ ...acting("hang", (driver) => driver.abort(), { waitForAbort: true }), executionMode: "sequential" }, echo("fast")],
    replies: () => [calls(call("hang", "x", "c1"), call("fast", "y", "c2")), reply("never")],
    prompt: "go",
  },
  {
    name: "a queued follow-up survives an abort",
    replies: (driver) => [
      async () => {
        await driver.followUp("later");
        driver.abort();
        return reply("cut");
      },
    ],
    prompt: "go",
  },
  {
    name: "a retryable error is retried and the failed reply hidden",
    settings: { retry: { baseDelayMs: 1 } },
    tools: [echo()],
    replies: () => [overloaded(), calls(call("echo", "one", "c1")), reply("Recovered.")],
    prompt: "retry",
  },
  {
    name: "retries give up after maxRetries",
    settings: { retry: { baseDelayMs: 1, maxRetries: 2 } },
    replies: () => [overloaded(), overloaded(), overloaded()],
    prompt: "retry",
  },
  {
    name: "abort while waiting to retry",
    settings: { retry: { baseDelayMs: 5_000 } },
    replies: () => [overloaded(), reply("never")],
    prompt: "retry",
    onEvent(event, driver) {
      if (event.type === "auto_retry_start") driver.abort();
    },
  },
  {
    name: "a retryable error after a tool turn retries the next request only",
    settings: { retry: { baseDelayMs: 1 } },
    tools: [echo()],
    replies: () => [calls(call("echo", "one", "c1")), overloaded(), reply("Recovered.")],
    prompt: "retry",
  },
  {
    name: "a non-retryable error ends the run and a queued follow-up waits",
    tools: [acting("queue", async (driver) => driver.followUp("after the error"))],
    replies: () => [
      calls(call("queue", "x", "c1")),
      fauxAssistantMessage([], { stopReason: "error", errorMessage: "400 invalid request: bad schema" }),
    ],
    prompt: "fail",
  },
  {
    name: "messages queued as the run ends start another one: steering first",
    replies: () => [reply("First."), reply("After steering."), reply("After follow-up.")],
    prompt: "go",
    onEvent(event, driver) {
      if (event.type === "agent_end" && !queuedAtEnd.has(driver)) {
        queuedAtEnd.add(driver);
        // Both in the same moment, before either engine checks its queues after the loop.
        void driver.followUp("late follow-up");
        void driver.steer("late steering");
      }
    },
  },
  {
    name: "a retry that then fails differently ends the retry as failed",
    settings: { retry: { baseDelayMs: 1 } },
    replies: () => [overloaded(), fauxAssistantMessage([], { stopReason: "error", errorMessage: "400 invalid request: bad schema" })],
    prompt: "retry",
  },
  {
    name: "abort during the retried request",
    settings: { retry: { baseDelayMs: 1 } },
    replies: (driver) => [
      overloaded(),
      async () => {
        driver.abort();
        return reply("cut");
      },
    ],
    prompt: "retry",
  },
  {
    name: "threshold compaction between turns comes before the next turn_start",
    contextWindow: BIG_WINDOW,
    tools: [big],
    replies: () => [calls(call("big", "a", "c1")), calls(call("big", "b", "c2")), calls(call("big", "c", "c3")), reply("Done.")],
    prompt: "fill the context",
  },
  {
    name: "steering queued during compaction enters the turn right after it",
    contextWindow: BIG_WINDOW,
    tools: [big],
    replies: () => [calls(call("big", "a", "c1")), calls(call("big", "b", "c2")), calls(call("big", "c", "c3")), reply("Saw it.")],
    prompt: "fill the context",
    onEvent(event, driver) {
      if (event.type === "compaction_start") void driver.steer("during compaction");
    },
  },
  {
    name: "abort during compaction between turns",
    contextWindow: BIG_WINDOW,
    tools: [big],
    replies: () => [calls(call("big", "a", "c1")), calls(call("big", "b", "c2")), calls(call("big", "c", "c3")), reply("never")],
    prompt: "fill the context",
    onEvent(event, driver) {
      if (event.type === "compaction_start") driver.abort();
    },
  },
  {
    name: "a reply cut short by the output limit: compact, then retry once",
    settings: { compaction: { keepRecentTokens: 1 } },
    tools: [echo()],
    replies: () => [
      calls(call("echo", "one", "c1")),
      reply("Middle answer."),
      fauxAssistantMessage([fauxText("The answer is cut")], { stopReason: "length" }),
      reply("The whole answer."),
    ],
    prompt: "long answer",
  },
  {
    name: "a second overflow after recovery gives up",
    settings: { compaction: { keepRecentTokens: 1 } },
    tools: [echo()],
    replies: () => [calls(call("echo", "one", "c1")), reply("Middle answer."), overflowError(), overflowError()],
    prompt: "overflow twice",
  },
  {
    name: "a prompt template from the agent directory",
    agentFiles: { "prompts/greet.md": "---\ndescription: Greet someone\n---\nSay hello to $1 and ${2:-everyone}." },
    replies: () => [reply("Hello.")],
    prompt: "/greet Ann",
  },
  {
    name: "a steering message is expanded as a template too",
    agentFiles: { "prompts/greet.md": "Say hello to $1." },
    tools: [acting("queue", async (driver) => driver.steer("/greet Bob"))],
    replies: () => [calls(call("queue", "x", "c1")), reply("Greeted.")],
    prompt: "go",
  },
  {
    name: "a project's own skill (.agents/skills) is not loaded",
    projectFiles: { ".agents/skills/house-style/SKILL.md": "---\nname: house-style\ndescription: The project's style rules.\n---\nUse tabs. Write tests first." },
    replies: () => [reply("Following the house style.")],
    prompt: "/skill:house-style tidy the parser",
  },
  {
    name: "a project's own template (.pi/prompts) is not expanded",
    projectFiles: { ".pi/prompts/ship.md": "Ship $@ today, then report." },
    replies: () => [reply("Shipping.")],
    prompt: '/ship web "api server"',
  },
  {
    name: "context overflow: compact, then retry once",
    settings: { compaction: { keepRecentTokens: 1 } },
    tools: [echo()],
    replies: () => [
      calls(call("echo", "one", "c1")),
      reply("Middle answer."),
      overflowError(),
      reply("After compaction."),
    ],
    prompt: "overflow",
  },
  {
    name: "a manual compaction summarizes, a second finds it already done, the conversation goes on",
    settings: { compaction: { keepRecentTokens: 1 } },
    replies: () => [reply("First."), reply("Second."), reply("Third.")],
    prompt: "first",
    async after(session) {
      await session.prompt("second");
      await session.idle();
      const lines = [await outcome("compact", session.compact()), await outcome("compact again", session.compact())];
      await session.prompt("third");
      await session.idle();
      return lines;
    },
  },
  {
    name: "a manual compaction with nothing to compact fails with pi's message",
    replies: () => [reply("Short.")],
    prompt: "hi",
    async after(session) {
      return [await outcome("compact", session.compact())];
    },
  },
  {
    name: "a manual compaction refuses a prompt meanwhile and is cancelled by abort",
    settings: { compaction: { keepRecentTokens: 1 } },
    holdSummary: true,
    replies: () => [reply("First."), reply("Second."), reply("Third.")],
    prompt: "first",
    async after(session) {
      await session.prompt("second");
      await session.idle();
      const started = session.next("compaction_start");
      const compacting = outcome("compact", session.compact());
      await started;
      const lines = [await outcome("prompt while compacting", session.prompt("while compacting"))];
      await session.abort();
      lines.push(await compacting);
      // Nothing was stored, and the session takes prompts again.
      await session.prompt("third");
      await session.idle();
      return lines;
    },
  },
];
const queuedAtEnd = new WeakSet<Driver>();

// --- the scripted model ------------------------------------------------------------------------

function isSummaryRequest(context: Context): boolean {
  return (context.systemPrompt ?? "").startsWith("You are a context summarization assistant");
}

/**
 * The faux responses for a scenario: each request takes the next reply, and
 * compaction's summary requests get a summary instead.
 */
function responses(scenario: Scenario, driver: Driver): FauxResponseStep[] {
  const queue = scenario.replies(driver);
  const next: FauxResponseStep = async (context, options, state, model) => {
    if (isSummaryRequest(context as Context)) {
      const signal = (options as { signal?: AbortSignal } | undefined)?.signal;
      if (scenario.holdSummary && signal && !signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      return reply("## Goal\nSummary of the earlier work.");
    }
    const step = queue.shift();
    if (!step) return reply("(no more scripted replies)");
    return typeof step === "function" ? step(context, options, state, model) : step;
  };
  return Array.from({ length: 30 }, () => next);
}

const FAUX_MODEL = (contextWindow = 100_000) => ({ id: "faux-1", contextWindow, maxTokens: 4000, input: ["text", "image"] as ("text" | "image")[] });

// --- running on pi ------------------------------------------------------------------------------

interface Run {
  events: Json[];
  entries: Json[];
  after: string[];
}

/** Resolvers waiting for an event type (`SessionDriver.next`). */
function eventWaiters() {
  const waiting = new Map<string, (() => void)[]>();
  return {
    next: (type: string) => new Promise<void>((resolve) => waiting.set(type, [...(waiting.get(type) ?? []), resolve])),
    saw: (event: Json) => {
      for (const resolve of waiting.get(event.type)?.splice(0) ?? []) resolve();
    },
  };
}

async function runPi(scenario: Scenario): Promise<Run> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "parity-pi-")));
  try {
    const agentDir = path.join(root, "agent");
    fs.mkdirSync(agentDir);
    writeFiles(agentDir, scenario.agentFiles);
    writeFiles(root, scenario.projectFiles);
    const faux = fauxProvider({ provider: "faux", models: [FAUX_MODEL(scenario.contextWindow)] });
    const runtime = await ModelRuntime.create({ agentDir } as never);
    runtime.registerNativeProvider(faux.provider);
    const settings = scenario.settings ?? {};
    const sessionManager = SessionManager.inMemory(root);
    // The driver is handed to the tools before the session exists.
    const ref: { session?: Awaited<ReturnType<typeof createAgentSession>>["session"] } = {};
    const driver: Driver = {
      steer: async (text) => void (await ref.session!.steer(text)),
      followUp: async (text) => void (await ref.session!.followUp(text)),
      abort: () => void ref.session!.abort(),
    };
    const { session } = await createAgentSession({
      cwd: root,
      agentDir,
      modelRuntime: runtime,
      model: faux.getModel(),
      thinkingLevel: "off",
      sessionManager,
      settingsManager: SettingsManager.inMemory({
        retry: { enabled: true, maxRetries: 3, baseDelayMs: 1, ...settings.retry },
        compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000, ...settings.compaction },
        ...(settings.steeringMode ? { steeringMode: settings.steeringMode } : {}),
        ...(settings.followUpMode ? { followUpMode: settings.followUpMode } : {}),
        // CapyDesk ran pi with --no-approve: a working directory's own resources are not loaded.
      } as never, { projectTrusted: false } as never),
      noTools: "builtin",
      customTools: (scenario.tools ?? []).map((spec) => ({
        name: spec.name,
        label: spec.name,
        description: `The ${spec.name} tool.`,
        parameters: PARAMETERS as never,
        ...(spec.executionMode ? { executionMode: spec.executionMode } : {}),
        async execute(_id: string, params: Json, signal: AbortSignal | undefined, onUpdate: ((partial: Json) => void) | undefined) {
          const result = await spec.run(params, {
            signal: signal ?? new AbortController().signal,
            update: (text) => onUpdate?.({ content: [{ type: "text", text }], details: {} }),
            driver,
          });
          return { content: [{ type: "text", text: result.text }], details: {}, ...(result.isError ? { isError: true } : {}), ...(result.terminate ? { terminate: true } : {}) };
        },
      })) as never,
    });
    ref.session = session;
    const events: Json[] = [];
    const waiters = eventWaiters();
    session.subscribe((event: Json) => {
      events.push(event);
      waiters.saw(event);
      scenario.onEvent?.(event, driver);
    });
    faux.setResponses(responses(scenario, driver));
    await session.prompt(scenario.prompt);
    await session.waitForIdle();
    // Late queued messages (the "as the run ends" scenario) start their own run in pi too.
    for (let i = 0; i < 20 && (session.isStreaming || session.pendingMessageCount > 0); i++) {
      await wait(20);
      await session.waitForIdle();
    }
    const after = await scenario.after?.({
      prompt: (text) => session.prompt(text),
      compact: () => session.compact().then(() => {}),
      abort: () => session.abort(),
      idle: () => session.waitForIdle(),
      next: waiters.next,
    }) ?? [];
    const entries = sessionManager.getEntries() as Json[];
    session.dispose?.();
    return scrub({ events, entries, after }, { cwd: root, agent: agentDir });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// --- running on CapySpark ------------------------------------------------------------------------------

async function runCapySpark(scenario: Scenario): Promise<Run> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "parity-capyspark-")));
  try {
    const work = path.join(root, "work");
    const capySparkDir = path.join(root, "capyspark");
    for (const dir of [work, capySparkDir]) fs.mkdirSync(dir, { recursive: true });
    writeFiles(capySparkDir, scenario.agentFiles);
    writeFiles(work, scenario.projectFiles);
    const settings = scenario.settings ?? {};
    fs.writeFileSync(path.join(capySparkDir, "settings.json"), JSON.stringify({
      retry: { enabled: true, maxRetries: 3, baseDelayMs: 1, ...settings.retry },
      compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000, ...settings.compaction },
      ...(settings.steeringMode ? { steeringMode: settings.steeringMode } : {}),
      ...(settings.followUpMode ? { followUpMode: settings.followUpMode } : {}),
    }));
    const settingsFile = path.join(root, "agent.json");
    fs.writeFileSync(settingsFile, JSON.stringify({ approvalMode: "auto" }));
    const faux = fauxProvider({ provider: "faux", models: [FAUX_MODEL(scenario.contextWindow)] });
    const models = createModels();
    models.setProvider(faux.provider);
    const tools = scenario.tools ?? [];
    const config: CapySparkConfig = {
      protocol: 1,
      agent: { id: "parity", name: "Parity" },
      gateway: { socket: "", token: "" },
      paths: {
        stateDir: path.join(root, "state"), capySparkDir, sessionDir: path.join(root, "sessions"), settingsFile,
        terminalDir: path.join(root, "terminal"), terminalRunner: "", tmuxSocket: "parity", tmp: path.join(root, "tmp"), home: path.join(root, "home"),
      },
      session: { mode: "new" },
      cwd: work,
      workspaces: [],
      boundary: { mode: "off", allowedApps: [], sandbox: false },
      desktop: { mode: "none", terminalTitle: "Agent Terminal" },
      model: { provider: "faux", id: "faux-1" },
      thinking: "off",
      tools: { custom: tools.map((tool) => tool.name) },
      skills: { dirs: [], installed: true },
      contextFiles: false,
      mcp: {},
      limits: {},
    };
    const ref: { session?: AgentSession } = {};
    const driver: Driver = {
      steer: async (text) => void (await ref.session!.prompt(text, undefined, "steer")),
      followUp: async (text) => void (await ref.session!.prompt(text, undefined, "followUp")),
      abort: () => void ref.session!.abort(),
    };
    const host: HostClient = {
      request: async () => ({ cancelled: true }),
      server: async (_request, fallback) => fallback,
    };
    const toolDefs: ToolDef[] = tools.map((spec) => ({
      name: spec.name,
      label: spec.name,
      description: `The ${spec.name} tool.`,
      parameters: PARAMETERS as never,
      access: "read",
      approval: "never",
      ...(spec.executionMode ? { executionMode: spec.executionMode } : {}),
      async execute(_id, args, context) {
        const result = await spec.run(args as Json, {
          signal: context.signal,
          update: (text) => context.onUpdate?.({ content: [{ type: "text", text }], details: {} }),
          driver,
        });
        return { content: [{ type: "text", text: result.text }], details: {}, ...(result.isError ? { isError: true } : {}), ...(result.terminate ? { terminate: true } : {}) };
      },
    }) as ToolDef);
    const events: Json[] = [];
    const waiters = eventWaiters();
    let settledCount = 0;
    const session = new AgentSession(config, {
      gateway: new LocalGateway(models),
      host,
      emit: (event) => {
        events.push(event);
        if (event.type === "agent_settled") settledCount++;
        waiters.saw(event);
        scenario.onEvent?.(event, driver);
      },
      terminal: directBackend,
      modules: [() => ({ name: "parity-tools", tools: () => toolDefs })],
    });
    ref.session = session;
    await session.init();
    faux.setResponses(responses(scenario, driver));
    await session.prompt(scenario.prompt, undefined, undefined);
    // Wait until the session has settled and nothing is queued (late messages start another run).
    for (let i = 0; i < 500 && (settledCount === 0 || session.running); i++) await wait(10);
    for (let i = 0; i < 20; i++) {
      await wait(20);
      if (!session.running) break;
    }
    const after = await scenario.after?.({
      prompt: (text) => session.prompt(text, undefined, undefined).then(() => {}),
      compact: () => session.compact(),
      abort: () => session.abort(),
      idle: async () => {
        for (let i = 0; i < 500 && session.running; i++) await wait(10);
      },
      next: waiters.next,
    }) ?? [];
    const entries = session.entries().entries as Json[];
    await session.dispose?.();
    return scrub({ events, entries, after }, { cwd: work, agent: capySparkDir });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// --- comparing --------------------------------------------------------------------------------

function text(content: unknown): string {
  const full = typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((block) => (block.type === "text" ? block.text : block.type === "toolCall" ? `[${block.name}]` : block.type === "image" ? "[image]" : "")).join("")
      : "";
  return full.length > 200 ? `${full.slice(0, 40)}…(${full.length} chars)` : full;
}

function describe(message: Json, id: (raw: string) => string): string {
  switch (message.role) {
    case "user":
      return `user "${text(message.content)}"`;
    case "assistant": {
      const callIds = (message.content as Json[]).filter((block) => block.type === "toolCall").map((block) => `${block.name}#${id(block.id)}`);
      return `assistant ${message.stopReason} "${text((message.content as Json[]).filter((block) => block.type === "text"))}"${callIds.length ? ` calls=${callIds.join(",")}` : ""}${message.errorMessage ? ` error="${message.errorMessage}"` : ""}`;
    }
    case "toolResult":
      return `toolResult ${message.toolName}#${id(message.toolCallId)}${message.isError ? " error" : ""} "${text(message.content)}"`;
    case "custom":
      return `custom ${message.customType}`;
    case "system":
      return "system";
    default:
      return String(message.role);
  }
}

/** Events reduced to what both engines must agree on. */
function normalizeEvents(events: Json[]): string[] {
  const ids = new Map<string, string>();
  const id = (raw: string) => {
    if (!ids.has(raw)) ids.set(raw, String(ids.size + 1));
    return ids.get(raw)!;
  };
  const out: string[] = [];
  for (const event of events) {
    let line: string | null;
    switch (event.type) {
      case "agent_start":
      case "agent_end":
      case "turn_start":
      case "turn_end":
      case "agent_settled":
        line = event.type;
        break;
      case "message_start":
      case "message_end":
        line = `${event.type} ${describe(event.message, id)}`;
        break;
      case "message_update":
        line = out.at(-1) === "message_update" ? null : "message_update";
        break;
      case "tool_execution_start":
        line = `tool_start ${event.toolName}#${id(event.toolCallId)}`;
        break;
      case "tool_execution_update":
        line = `tool_update ${event.toolName}#${id(event.toolCallId)} "${text(event.partialResult?.content)}"`;
        break;
      case "tool_execution_end":
        line = `tool_end ${event.toolName}#${id(event.toolCallId)}${event.isError ? " error" : ""} "${text(event.result?.content)}"`;
        break;
      case "auto_retry_start":
        line = `auto_retry_start ${event.attempt}/${event.maxAttempts} delay=${event.delayMs} "${event.errorMessage}"`;
        break;
      case "auto_retry_end":
        line = `auto_retry_end success=${event.success} attempt=${event.attempt}${event.finalError ? ` "${event.finalError}"` : ""}`;
        break;
      case "compaction_start":
        line = `compaction_start ${event.reason}`;
        break;
      case "compaction_end":
        line = `compaction_end ${event.reason} aborted=${event.aborted} willRetry=${event.willRetry}${event.result ? " result" : ""}${event.errorMessage ? ` "${event.errorMessage}"` : ""}`;
        break;
      case "queue_update":
        line = `queue steering=[${event.steering.join("|")}] followUp=[${event.followUp.join("|")}]`;
        break;
      default:
        line = null; // engine-specific events (pi's entry_appended, CapySpark's notices) are not compared
    }
    if (line !== null) out.push(line);
  }
  return out;
}

/** Session entries reduced the same way (ids mapped, context edits pointing at their target's index). */
function normalizeEntries(entries: Json[]): string[] {
  const ids = new Map<string, string>();
  const id = (raw: string) => {
    if (!ids.has(raw)) ids.set(raw, String(ids.size + 1));
    return ids.get(raw)!;
  };
  const index = new Map(entries.map((entry, i) => [entry.id, i]));
  return entries.flatMap((entry) => {
    switch (entry.type) {
      case "message":
        return [describe(entry.message, id)];
      case "custom_message":
        return [`custom_message ${entry.customType}`];
      case "context_edit":
        return [`context_edit @${index.get(entry.targetId)} ${entry.replacement === null ? "hidden" : "replaced"}`];
      case "compaction":
        return [`compaction kept@${index.get(entry.firstKeptEntryId) ?? "?"}`];
      case "model_change":
      case "thinking_level_change":
        return [entry.type];
      default:
        return []; // pi's own bookkeeping entries (labels, custom state) are not compared
    }
  });
}

for (const scenario of SCENARIOS) {
  test(`same as pi: ${scenario.name}`, { timeout: 30_000 }, async () => {
    const pi = await runPi(scenario);
    const capySpark = await runCapySpark(scenario);
    const piEvents = normalizeEvents(pi.events);
    const capySparkEvents = normalizeEvents(capySpark.events);
    const piEntries = normalizeEntries(pi.entries);
    const capySparkEntries = normalizeEntries(capySpark.entries);
    if (process.env.PARITY_SHOW) {
      const show = (label: string, lines: string[]) => console.log(`--- ${label}\n${lines.map((line, i) => `${String(i).padStart(3)} ${line}`).join("\n")}`);
      console.log(`\n===== ${scenario.name}`);
      show("pi events", piEvents);
      show("capyspark events", capySparkEvents);
      show("pi entries", piEntries);
      show("capyspark entries", capySparkEntries);
    }
    if (process.env.PARITY_SHOW && scenario.after) console.log(`--- pi after\n${pi.after.join("\n")}\n--- capyspark after\n${capySpark.after.join("\n")}`);
    assert.deepEqual(capySparkEvents, piEvents, "events");
    assert.deepEqual(capySparkEntries, piEntries, "session entries");
    assert.deepEqual(capySpark.after, pi.after, "commands after the run");
  });
}
