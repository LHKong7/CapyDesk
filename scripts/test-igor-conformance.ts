/**
 * Conformance of Igor with pi (docs/agent-runtime-design.md, "测试", 一致性):
 * the same scripted scenarios (`PLAN:` prompts for scripts/mock-llm.mjs) run
 * on both engines, and what the anywhere server gets from them must match:
 * the events after `toUiEvent` (plus the raw events the bridge reads itself),
 * the host requests in between, the session file's entries, the session read
 * back through lib/agent/history-store.ts, the last answer, and the files left
 * in the working directory. `Normalizer` takes out what legitimately varies:
 * entry ids, tool call ids (numbered in order of appearance), timestamps,
 * durations, temp paths and the system prompt's text.
 *
 * pi's results are recorded once into scripts/fixtures/igor-conformance/, so
 * the comparison keeps working after pi is removed. The test (`npm run
 * test:igor`) runs the scenarios on Igor only and compares them with those
 * fixtures, minus the intended differences in `WHITELIST`. To re-record (needs
 * pi: after changing a scenario, the mock or pi's version):
 *
 *   node --import tsx scripts/test-igor-conformance.ts --record
 *
 * `--record --engine igor --out <dir>` writes Igor's normalized results to
 * <dir> instead, to diff them with the fixtures by hand.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import type { AgentProcess } from "../lib/agent/agent-process";
import { SessionHistory } from "../lib/agent/history-store";
import { IgorProcess } from "../lib/agent/igor-process";
import type { HostRequest, HostRequestRecord, PermissionChoice } from "../lib/agent/igor-protocol";
import { ModelGateway } from "../lib/agent/model-gateway";
import { agentPaths, buildIgorConfig, skillsDir, type AgentProfile } from "../lib/agent/profile";
import { toUiEvent } from "../lib/agent/ui-event";

type Json = Record<string, unknown>;
type Engine = "pi" | "igor";
type PermissionRequest = Extract<HostRequest, { kind: "permission" }>;

const REPO = path.join(import.meta.dirname, "..");
const FIXTURES = path.join(import.meta.dirname, "fixtures", "igor-conformance");
const plan = (steps: Json[]) => `PLAN: ${JSON.stringify(steps)}`;

// --- scenarios -------------------------------------------------------------------

interface Scenario {
  name: string;
  approvalMode: "auto" | "user";
  /** Files in the working directory before the run. */
  files?: Record<string, string>;
  prompt: string;
  /** The user's answer to a permission request (approval mode `user`). */
  permit?(request: PermissionRequest): PermissionChoice;
  /** bash runs in the Agent Terminal, a tmux session. */
  needsTmux?: boolean;
}

const SCENARIOS: Scenario[] = [
  {
    name: "text-answer",
    approvalMode: "auto",
    prompt: plan([{ say: "Hello from the mock." }]),
  },
  {
    name: "write-then-read",
    approvalMode: "auto",
    prompt: plan([
      { tool: "write", args: { path: "dir/hello.txt", content: "first line\nsecond line\n" } },
      { tool: "read", args: { path: "dir/hello.txt" } },
      { say: "Read it back." },
    ]),
  },
  {
    name: "edit-with-diff",
    approvalMode: "auto",
    files: { "notes.txt": "alpha\nbeta\ngamma\n" },
    prompt: plan([
      { tool: "edit", args: { path: "notes.txt", edits: [{ oldText: "delta", newText: "DELTA" }] } },
      { tool: "edit", args: { path: "notes.txt", edits: [{ oldText: "beta", newText: "BETA" }] } },
      { say: "Edited." },
    ]),
  },
  {
    name: "bash-output",
    approvalMode: "auto",
    needsTmux: true,
    prompt: plan([
      { tool: "bash", args: { command: "printf 'one\\ntwo\\n'; echo done" } },
      { tool: "bash", args: { command: "echo oops >&2; exit 3" } },
      { say: "Ran them." },
    ]),
  },
  {
    name: "failing-tools",
    approvalMode: "auto",
    prompt: plan([
      { tool: "read", args: { path: "missing.txt" } },
      { tool: "read", args: {} },
      { tool: "no_such_tool", args: { x: 1 } },
      { say: "Those failed." },
    ]),
  },
  {
    name: "parallel-calls",
    approvalMode: "auto",
    files: { "one.txt": "1\n", "two.txt": "2\n" },
    prompt: plan([
      {
        note: "All at once.",
        tools: [
          { tool: "read", args: { path: "one.txt" } },
          { tool: "write", args: { path: "three.txt", content: "3\n" } },
          { tool: "read", args: { path: "two.txt" } },
        ],
      },
      { say: "All three done." },
    ]),
  },
  {
    name: "user-approval",
    approvalMode: "user",
    files: { "notes.txt": "kept\n" },
    prompt: plan([
      { tool: "read", args: { path: "notes.txt" } },
      { tool: "write", args: { path: "allowed.txt", content: "yes\n" } },
      { tool: "write", args: { path: "denied.txt", content: "no\n" } },
      { say: "One was denied." },
    ]),
    permit: (request) => (request.args.path === "allowed.txt" ? "allow" : "deny"),
  },
];

// --- what is compared --------------------------------------------------------------

interface Result {
  /** Events after `toUiEvent` and the bridge's raw events, with host requests where they came. */
  events: Json[];
  /** The session file: its header and entries, in order. */
  session: Json[];
  /** The session as history-store reads it. */
  history: { messages: Json[]; reviews: Json };
  lastAssistantText: string | null;
  /** The working directory after the run (relative path → content). */
  files: Record<string, string>;
}

/** `record` without `keys`. */
function omit(record: Json, ...keys: string[]): Json {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !keys.includes(key)));
}

/** Raw events the bridge reads although `toUiEvent` drops them (lib/agent/bridge.ts, onPiEvent). */
const BRIDGE_EVENTS = new Set(["agent_settled", "entry_appended", "notice", "auto_retry_start", "module_error", "extension_error", "host_request_cancelled"]);

/** Fields whose values vary between runs: only whether they are there is compared. */
const VOLATILE = new Set(["timestamp", "durationMs"]);
/** Tool call ids as scripts/mock-llm.mjs makes them. */
const CALL_ID = /^call_[0-9a-z]+$/;

class Normalizer {
  private calls = new Map<string, string>();

  /** `paths`: absolute paths and their placeholders, the longest (innermost) first. */
  constructor(private readonly paths: [string, string][]) {}

  value(value: unknown): unknown {
    if (typeof value === "string") return this.text(value);
    if (Array.isArray(value)) return value.map((item) => this.value(item));
    if (!value || typeof value !== "object") return value;
    const record = value as Json;
    if (record.role === "system") return this.system(record);
    const out: Json = {};
    for (const [key, item] of Object.entries(record)) {
      if (item === undefined) continue;
      out[key] = VOLATILE.has(key) ? `<${key}>` : this.value(item);
    }
    return out;
  }

  private text(value: string): string {
    if (CALL_ID.test(value)) {
      if (!this.calls.has(value)) this.calls.set(value, `call#${this.calls.size}`);
      return this.calls.get(value)!;
    }
    let text = value;
    for (const [from, to] of this.paths) text = text.split(from).join(to);
    return text;
  }

  /**
   * A system message without the prompt's text: the sections it sets (names
   * only) and the tools it declares (in full: what the model reads about them).
   */
  private system(message: Json): Json {
    return {
      role: "system",
      content: this.value(message.content),
      sections: Object.keys((message.sections ?? {}) as Json).sort(),
      toolsAdded: this.value(message.toolsAdded ?? []),
      toolsRemoved: this.value(message.toolsRemoved ?? []),
    };
  }
}

/** Events that never come while tools run: they delimit a batch's tool events. */
const PHASES = new Set(["agent_start", "agent_end", "turn_start", "turn_end", "message_start", "message_end", "agent_settled"]);
const callNumber = (event: Json) => Number(/^call#(\d+)$/.exec(String(event.toolCallId))?.[1] ?? -1);

/**
 * A parallel batch finishes its calls in completion order: each call's
 * `tool_execution_end`, with the requests its afterToolCall made just before
 * (file records), arrives when the call is done. Put those in call order.
 * Calls are prepared one at a time, so everything up to the batch's last
 * `tool_execution_start` keeps its order. (The last call of a parallel batch
 * must not ask anything while it is prepared, or its request would join the
 * first finished call's: a read in `auto` mode is fine.)
 */
function sortCompletions(events: Json[]): Json[] {
  const out: Json[] = [];
  let segment: Json[] = [];
  const flush = () => {
    const lastStart = segment.findLastIndex((event) => event.type === "tool_execution_start");
    const chunks: Json[][] = [];
    let chunk: Json[] = [];
    for (const event of segment.slice(lastStart + 1)) {
      chunk.push(event);
      if (event.type !== "tool_execution_end") continue;
      chunks.push(chunk);
      chunk = [];
    }
    chunks.sort((a, b) => callNumber(a.at(-1)!) - callNumber(b.at(-1)!));
    out.push(...segment.slice(0, lastStart + 1), ...chunks.flat(), ...chunk);
    segment = [];
  };
  for (const event of events) {
    if (!PHASES.has(String(event.type))) {
      segment.push(event);
      continue;
    }
    flush();
    out.push(event);
  }
  flush();
  return out;
}

/**
 * The bash tool streams its output as `tool_execution_update`s, how many
 * depends on timing: keep one per call (the last before the call ends).
 */
function collapseUpdates(events: Json[]): Json[] {
  const last = new Map<unknown, number>();
  events.forEach((event, index) => {
    if (event.type === "tool_execution_update") last.set(event.toolCallId, index);
  });
  return events.filter((event, index) => event.type !== "tool_execution_update" || last.get(event.toolCallId) === index);
}

function listFiles(dir: string, base = dir, out: Record<string, string> = {}): Record<string, string> {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) listFiles(file, base, out);
    else out[path.relative(base, file)] = fs.readFileSync(file, "utf8");
  }
  return out;
}

// --- intended differences ------------------------------------------------------------

/**
 * Differences between Igor and pi that are meant to be, applied to both sides
 * before they are compared. Everything else must match. (Where the events are
 * read, `bridgeEvent` also leaves out Igor's `agent_settled.report`, which pi
 * does not have; pi-only RPC events such as `thinking_level_changed` are
 * neither UI events nor read by the bridge, so they are not compared.)
 */
const WHITELIST = {
  /**
   * Igor's `full` tool set adds grep, find and ls to pi's default read, bash,
   * edit, write (docs/agent-runtime-design.md, "工具": "列进一致性测试的已知差异").
   */
  igorOnlyTools: ["grep", "find", "ls"],
  /**
   * System prompt sections pi has and Igor leaves out: `docs` points at pi's
   * own documentation, which is no help for anywhere's agents.
   */
  piOnlySections: ["docs"],
};

/**
 * pi's bash results carry `details` only when the output was cut
 * (`{ truncation, fullOutputPath }`; streamed ones `{}`). Igor's always say
 * `{ exit_code, truncated, full_output_path? }` (what pi returns as
 * `structuredContent`; pinned by scripts/test-igor-tools.ts). Neither the
 * model nor the chat reads them, so Igor's are compared as pi's would be when
 * the output was not cut.
 */
function piBashDetails(details: unknown, partial: boolean): unknown {
  if (!details || typeof details !== "object" || (details as Json).truncated !== false) return details;
  return partial ? {} : undefined;
}

/** A tool result with its `details` replaced by `map` (left out when it gives undefined). */
function withDetails(result: unknown, map: (details: unknown) => unknown): Json {
  const { details, ...rest } = result as Json;
  const mapped = map(details);
  return mapped === undefined ? rest : { ...rest, details: mapped };
}

function applyWhitelist(result: Result, engine: Engine): Result {
  const strip = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(strip);
    if (!value || typeof value !== "object") return value;
    const record = value as Json;
    if (record.role === "system") {
      const tools = (list: unknown) => (list as Json[]).filter((tool) => engine === "pi" || !WHITELIST.igorOnlyTools.includes(String(tool.name)));
      return {
        ...record,
        sections: (record.sections as string[]).filter((name) => engine === "igor" || !WHITELIST.piOnlySections.includes(name)),
        toolsAdded: tools(record.toolsAdded),
        toolsRemoved: tools(record.toolsRemoved),
      };
    }
    if (engine === "igor" && record.toolName === "bash") {
      if (record.type === "tool_execution_update") return { ...record, partialResult: withDetails(record.partialResult, (details) => piBashDetails(details, true)) };
      if (record.type === "tool_execution_end") return { ...record, result: withDetails(record.result, (details) => piBashDetails(details, false)) };
      if (record.role === "toolResult") return withDetails(record, (details) => piBashDetails(details, false));
    }
    return Object.fromEntries(Object.entries(record).map(([key, item]) => [key, strip(item)]));
  };
  return strip(result) as Result;
}

// --- running a scenario --------------------------------------------------------------

interface Setup {
  root: string;
  /** The pi agent directory, which is Igor's directory too (models.json, settings.json). */
  igorDir: string;
  gateway?: ModelGateway;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

async function startMock(): Promise<{ mock: ChildProcess; port: number }> {
  const port = await freePort();
  const mock = spawn(process.execPath, [path.join(import.meta.dirname, "mock-llm.mjs"), "--port", String(port), "--delay", "0"], { stdio: ["ignore", "pipe", "inherit"] });
  let timer: NodeJS.Timeout | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("mock-llm did not start")), 15_000);
      // Keeps reading: the mock logs every request.
      mock.stdout!.on("data", (chunk) => String(chunk).includes("listening") && resolve());
      mock.once("exit", () => reject(new Error("mock-llm exited")));
    });
  } catch (error) {
    mock.kill();
    throw error;
  } finally {
    clearTimeout(timer);
  }
  return { mock, port };
}

function writeModels(igorDir: string, port: number) {
  fs.mkdirSync(igorDir, { recursive: true });
  fs.writeFileSync(path.join(igorDir, "models.json"), JSON.stringify({
    providers: {
      mock: {
        baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "mock-key",
        models: [{ id: "mock-agent", input: ["text"], contextWindow: 32000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      },
    },
  }));
  // pi starts on the mock (as the bridge's saved model would select it); Igor gets it in its configuration.
  fs.writeFileSync(path.join(igorDir, "settings.json"), JSON.stringify({ defaultProvider: "mock", defaultModel: "mock-agent" }));
}

/** A UTF-8 locale for the Agent Terminal (tmux), as the bridge sets it; no desktop. */
function childEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env, NODE_ENV: undefined, DISPLAY: undefined, LANG: "C.UTF-8" };
  delete env.LC_ALL;
  delete env.LC_CTYPE;
  return env;
}

async function startEngine(engine: Engine, setup: Setup, profile: AgentProfile, stateDir: string, work: string): Promise<AgentProcess> {
  const paths = agentPaths(stateDir, profile.id);
  if (engine === "pi") {
    // Only recording needs pi; the test itself must keep working once pi is gone.
    const { PiProcess } = await import("../lib/agent/pi-process");
    const { agentEnv, buildPiArgs } = await import("../lib/agent/profile");
    return new PiProcess({
      cwd: work,
      args: buildPiArgs({ extensionPath: path.join(REPO, "agent", "extension.ts"), profile, paths, skillsDir: skillsDir(stateDir) }),
      env: {
        ...childEnv(),
        PI_CODING_AGENT_DIR: setup.igorDir,
        ANYWHERE_STATE_DIR: stateDir,
        ...agentEnv(profile, paths),
        ANYWHERE_AGENT_BOUNDARY: "off",
        ANYWHERE_AGENT_SANDBOX: "0",
      },
    });
  }
  const gateway = setup.gateway!;
  const config = buildIgorConfig({
    profile,
    paths,
    stateDir,
    igorDir: setup.igorDir,
    skillsDir: skillsDir(stateDir),
    cwd: work,
    workspaces: [],
    sandbox: false,
    gateway: { socket: gateway.socket, token: await gateway.issueToken(profile.id) },
    terminalRunner: path.join(REPO, "agent", "terminal-runner.sh"),
  });
  config.model = { provider: "mock", id: "mock-agent" };
  return new IgorProcess({ cwd: work, env: childEnv(), config });
}

async function runScenario(engine: Engine, scenario: Scenario, index: number, setup: Setup): Promise<Result> {
  const stateDir = path.join(setup.root, `${engine}-${scenario.name}`);
  const work = path.join(stateDir, "work");
  fs.mkdirSync(work, { recursive: true });
  for (const [file, content] of Object.entries(scenario.files ?? {})) fs.writeFileSync(path.join(work, file), content);
  // One agent (and so one Agent Terminal tmux server) per scenario.
  const profile: AgentProfile = { id: `conformance-${process.pid}-${index}`, name: "Conformance", desktop: { mode: "none" } };
  const paths = agentPaths(stateDir, profile.id);
  fs.mkdirSync(path.dirname(paths.settingsFile), { recursive: true });
  fs.writeFileSync(paths.settingsFile, JSON.stringify({ approvalMode: scenario.approvalMode }));

  const normalizer = new Normalizer([[work, "<work>"], [stateDir, "<state>"], [setup.root, "<root>"], [profile.id, "<agent>"]]);
  const raw: Json[] = [];
  const proc = await startEngine(engine, setup, profile, stateDir, work);
  try {
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    proc.on("event", (event) => {
      raw.push(event);
      if (event.type === "agent_settled") settle();
    });
    proc.on("host_request", ({ id, request }: HostRequestRecord) => {
      raw.push({ type: "host_request", request });
      if (request.kind === "server") proc.respondHost(id, { server: { ok: true } });
      else if (request.kind === "permission") proc.respondHost(id, { choice: scenario.permit?.(request) ?? "deny" });
      else proc.respondHost(id, { cancelled: true });
    });
    await proc.start();
    const response = await proc.send<Json>({ type: "prompt", message: scenario.prompt }, 30_000);
    assert.equal(response.disposition, "started");
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      settled,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${engine}: "${scenario.name}" did not settle`)), 30_000);
      }),
    ]).finally(() => clearTimeout(timer));

    const state = await proc.send<Json>({ type: "get_state" });
    const { text } = await proc.send<{ text: string | null }>({ type: "get_last_assistant_text" });
    const sessionFile = String(state.sessionFile);
    const lines = fs.readFileSync(sessionFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Json);
    const page = await new SessionHistory(sessionFile, String(state.sessionId)).page({});

    const events = raw.flatMap((event): Json[] => {
      if (event.type === "host_request") return [normalizer.value(event) as Json];
      const ui = toUiEvent(event);
      if (ui) return [normalizer.value(ui) as Json];
      return BRIDGE_EVENTS.has(String(event.type)) ? [normalizer.value(bridgeEvent(event)) as Json] : [];
    });
    return {
      events: sortCompletions(collapseUpdates(events)),
      session: sessionEntries(lines, normalizer),
      history: {
        messages: page.messages.map((message) => normalizer.value(omit(message as unknown as Json, "id")) as Json),
        reviews: normalizer.value(Object.values(page.reviews)) as Json,
      },
      lastAssistantText: text,
      files: listFiles(work),
    };
  } finally {
    await proc.stop();
    stopTerminal(paths.tmuxSocket);
  }
}

/** Stop the Agent Terminal's tmux server (file tools echo into it too) and remove its socket, which tmux leaves behind. */
function stopTerminal(socket: string) {
  spawnSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
  fs.rmSync(path.join(process.env.TMUX_TMPDIR || "/tmp", `tmux-${process.getuid?.() ?? 0}`, socket), { force: true });
}

/** The fields of a raw event the bridge reads. */
function bridgeEvent(event: Json): Json {
  switch (event.type) {
    case "agent_settled":
      // Igor's run report (`report`) is its own: see WHITELIST.
      return { type: event.type, aborted: event.aborted };
    case "entry_appended":
      return { type: event.type, entry: omit(event.entry as Json, "id", "parentId") };
    default:
      return event;
  }
}

/** Session entries without ids, after checking that each is a child of the one before (one branch). */
function sessionEntries(lines: Json[], normalizer: Normalizer): Json[] {
  const [header, ...entries] = lines;
  assert.equal(header.type, "session");
  let parent: unknown = null;
  for (const entry of entries) {
    assert.equal(entry.parentId, parent, `entry ${String(entry.id)} is not a child of the entry before it`);
    parent = entry.id;
  }
  return [
    { type: header.type, version: header.version, cwd: normalizer.value(header.cwd) },
    ...entries.map((entry) => normalizer.value(omit(entry, "id", "parentId")) as Json),
  ];
}

// --- record mode / test mode -------------------------------------------------------------

/** The mock model and a temp root; for Igor also the model gateway. `close` stops and removes them. */
async function createSetup(engine: Engine): Promise<Setup & { close(): Promise<void> }> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "igor-conformance-")));
  let mock: ChildProcess | undefined;
  let gateway: ModelGateway | undefined;
  const close = async () => {
    await gateway?.stop();
    mock?.kill();
    fs.rmSync(root, { recursive: true, force: true });
  };
  try {
    const started = await startMock();
    mock = started.mock;
    const igorDir = path.join(root, "igor");
    writeModels(igorDir, started.port);
    if (engine === "igor") gateway = new ModelGateway({ stateDir: root, igorDir });
    return { root, igorDir, gateway, close };
  } catch (error) {
    await close();
    throw error;
  }
}

function fixtureFile(name: string, dir = FIXTURES) {
  return path.join(dir, `${name}.json`);
}

async function record(engine: Engine, out: string) {
  fs.mkdirSync(out, { recursive: true });
  const setup = await createSetup(engine);
  try {
    for (const [index, scenario] of SCENARIOS.entries()) {
      const result = await runScenario(engine, scenario, index, setup);
      fs.writeFileSync(fixtureFile(scenario.name, out), `${JSON.stringify({ scenario: scenario.name, engine, prompt: scenario.prompt, ...result }, null, 2)}\n`);
      console.log(`recorded ${scenario.name} (${engine})`);
    }
  } finally {
    await setup.close();
  }
}

if (process.argv.includes("--record")) {
  const option = (name: string) => {
    const at = process.argv.indexOf(name);
    return at === -1 ? undefined : process.argv[at + 1];
  };
  const engine = (option("--engine") ?? "pi") as Engine;
  const out = option("--out") ?? (engine === "pi" ? FIXTURES : undefined);
  if ((engine !== "pi" && engine !== "igor") || !out) {
    console.error("usage: --record [--engine pi|igor] [--out <dir>] (Igor's results need --out: the fixtures are pi's)");
    process.exitCode = 2;
  } else {
    record(engine, path.resolve(out)).catch((error: Error) => {
      console.error(error);
      process.exitCode = 1;
    });
  }
} else {
  let setup: Awaited<ReturnType<typeof createSetup>> | undefined;
  before(async () => {
    setup = await createSetup("igor");
  });
  after(() => setup?.close());

  const tmux = spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;
  for (const [index, scenario] of SCENARIOS.entries()) {
    const skip = scenario.needsTmux && !tmux ? "tmux is not installed" : false;
    test(`Igor matches pi: ${scenario.name}`, { timeout: 60_000, skip }, async () => {
      const fixture = JSON.parse(fs.readFileSync(fixtureFile(scenario.name), "utf8")) as Result & { prompt: string };
      assert.equal(fixture.prompt, scenario.prompt, "the scenario changed since it was recorded: re-record the fixtures");
      const expected = applyWhitelist(fixture, "pi");
      const actual = applyWhitelist(await runScenario("igor", scenario, index, setup!), "igor");
      assert.deepEqual(actual.events.map((event) => event.type), expected.events.map((event) => event.type), "event sequence");
      assert.deepEqual(actual.events, expected.events, "events");
      assert.deepEqual(actual.session, expected.session, "session entries");
      assert.deepEqual(actual.history, expected.history, "history read back");
      assert.equal(actual.lastAssistantText, expected.lastAssistantText, "last assistant text");
      assert.deepEqual(actual.files, expected.files, "files");
    });
  }
}
