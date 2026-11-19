/**
 * Vendor-request parity (docs/agent-runtime-design.md, "测试", "厂商请求一致"):
 * Igor (a real model gateway and Igor processes) must send model vendors the
 * same HTTP requests as pi did, except for the client identity.
 *
 * One short conversation runs once per API against scripts/capture-llm.mjs:
 * a user message with text and a PNG (resized by the model's image limits),
 * thinking level "medium", a scripted `ls` call with its result, and a final
 * text reply. models.json defines one provider per API pointing at the capture
 * server (fake keys, a reasoning model that takes images), plus one
 * Chat Completions provider whose URL looks like OpenRouter's, the kind of
 * target pi adds its attribution headers for.
 *
 * pi's requests are recorded once and kept as fixtures in
 * scripts/fixtures/igor-requests/ (pi still runs with ANYWHERE_ENGINE=pi and
 * will be removed). Re-record them after upgrading pi or changing a provider
 * entry below:
 *
 *   node --import tsx scripts/test-igor-requests.ts --record
 *
 * To look at a difference, IGOR_REQUESTS_OUT=<dir> writes Igor's requests in
 * the fixtures' format, for a diff with them.
 *
 * Both agents get the same tools (read, bash, edit, write, ls). Both sides are
 * normalized the same way before the comparison: the session id becomes
 * "<session>"; the system prompt's text and every description in the tool
 * declarations are masked (Igor's prompt and tool texts are its own, while the
 * declarations' names, order, schema shapes and strict flags are compared);
 * headers that describe the machine or the connection are masked or dropped.
 * Everything else — model, token limits, stream options, reasoning parameters,
 * cache-control placement, prompt-cache and session-affinity keys, system
 * message layout, image encoding and resizing, tool calls and results, message
 * order, headers — must match, except the differences in KNOWN_DIFFERENCES.
 * User-Agent and attribution headers are checked separately: Igor's
 * User-Agent is its own (in pi-ai's format), and it sends no attribution.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { after, before, test } from "node:test";

import type { AgentProfile } from "../lib/agent/agent-config";
import type { AgentProcess } from "../lib/agent/agent-process";
import { IgorProcess } from "../lib/agent/igor-process";
import type { HostRequestRecord } from "../lib/agent/igor-protocol";
import { ModelGateway } from "../lib/agent/model-gateway";
import { PiProcess } from "../lib/agent/pi-process";
import { agentEnv, agentPaths, buildIgorConfig, buildPiArgs } from "../lib/agent/profile";

type Json = Record<string, unknown>;

interface Captured {
  api: string | null;
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}

interface CaptureServer {
  port: number;
  url: string;
  requests: Captured[];
  close(): Promise<void>;
}

/** One provider per API (and an OpenRouter-looking one), all pointing at the capture server. */
const PROVIDERS = [
  { id: "capture-completions", api: "openai-completions", base: "/completions/v1" },
  { id: "capture-responses", api: "openai-responses", base: "/responses/v1" },
  { id: "capture-anthropic", api: "anthropic-messages", base: "/anthropic" },
  { id: "capture-google", api: "google-generative-ai", base: "/google/v1beta" },
  // pi-ai treats a URL containing "openrouter.ai" as OpenRouter: its compat, its
  // session-affinity header, and (for pi) its attribution headers.
  { id: "capture-openrouter", api: "openai-completions", base: "/openrouter.ai/api/v1" },
] as const;
type Provider = (typeof PROVIDERS)[number];

const MODEL_ID = "capture-model";
const PROMPT = "What is in this folder? The picture shows what I expect.";
const FIXTURES = path.join(import.meta.dirname, "fixtures", "igor-requests");

/** Headers pi-ai adds for attribution (identity.js, getAttributionHeaders). */
const ATTRIBUTION_HEADERS = ["http-referer", "x-openrouter-title", "x-openrouter-categories", "x-billing-invoke-origin", "x-opencode-client"];

/** models.json: compat flags that make pi-ai send its cache and session-affinity fields to a custom URL. */
function modelsJson(url: string) {
  const model = (compat: Json = {}) => ({
    id: MODEL_ID,
    name: "Capture Model",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 200_000,
    maxTokens: 16_384,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    // Small enough that the test image is resized (and pi adds its dimension note).
    inputLimits: { images: { resize: { maxWidth: 32, maxHeight: 32 } } },
    ...(Object.keys(compat).length ? { compat } : {}),
  });
  // Beyond each API's defaults: session-affinity headers and prompt-cache keys, cache-control
  // markers, strict tool schemas (pi's read, bash, edit and write prefer them), and system
  // messages and tool changes kept in place instead of folded into the first system message.
  const compat: Record<string, Json> = {
    "capture-completions": {
      sendSessionAffinityHeaders: true,
      promptCacheKeyMode: "enabled",
      cacheControlFormat: "anthropic",
      supportsStrictMode: true,
      supportsMidConvoSystemMessages: true,
    },
    "capture-responses": { supportsStrictMode: true },
    "capture-anthropic": {
      sendSessionAffinityHeaders: true,
      supportsStrictTools: true,
      supportsMidConvoSystemMessages: true,
      supportsMidConvoToolChanges: true,
    },
  };
  return {
    providers: Object.fromEntries(PROVIDERS.map((provider) => [provider.id, {
      baseUrl: `${url}${provider.base}`,
      api: provider.api,
      apiKey: `fake-key-${provider.id}`,
      models: [model(compat[provider.id])],
    }])),
  };
}

// --- the conversation's inputs ---------------------------------------------------------

/** A 48×24 RGB PNG (a gradient), built here so the fixture needs no binary file. */
function testPng(): string {
  const width = 48;
  const height = 24;
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 3);
    for (let x = 0; x < width; x++) row.set([x * 5, y * 10, (x + y) * 3], 1 + x * 3);
    rows.push(row);
  }
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

/** The agent: no desktop, thinking "medium", the same tools for pi and Igor. */
function profileFor(provider: Provider): AgentProfile {
  return {
    id: provider.id.replace("capture-", "req-"),
    name: "Capture",
    desktop: { mode: "none" },
    thinking: "medium",
    tools: { custom: ["read", "bash", "edit", "write", "ls"] },
    installedSkills: false,
    contextFiles: false,
  };
}

/** A working folder with one file for `ls` to list, and the agent's settings (no approvals for ls anyway). */
function prepareAgent(root: string, provider: Provider) {
  const profile = profileFor(provider);
  const paths = agentPaths(root, profile.id);
  const work = path.join(root, "work", provider.id);
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(work, "notes.txt"), "hello\n");
  fs.mkdirSync(path.dirname(paths.settingsFile), { recursive: true });
  fs.writeFileSync(paths.settingsFile, JSON.stringify({ approvalMode: "auto" }));
  return { profile, paths, work };
}

/** Answer what an agent asks the server: server requests are fine, permissions allowed, dialogs cancelled. */
function answerHost(agent: AgentProcess, { id, request }: HostRequestRecord) {
  if (request.kind === "server") agent.respondHost(id, { server: { ok: true } });
  else if (request.kind === "permission") agent.respondHost(id, { choice: "allow" });
  else agent.respondHost(id, { cancelled: true });
}

/** Run the conversation in a started agent; resolves with its session id once the run settled. */
async function converse(agent: AgentProcess): Promise<string> {
  const settled = new Promise<Json>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${agent.engine} did not settle in time.\n${agent.getStderr()}`)), 60_000);
    agent.on("event", (event) => {
      if (event.type !== "agent_settled") return;
      clearTimeout(timer);
      resolve(event);
    });
  });
  await agent.send({ type: "prompt", message: PROMPT, images: [{ type: "image", data: testPng(), mimeType: "image/png" }] });
  await settled;
  const state = await agent.send<Json>({ type: "get_state" });
  return String(state.sessionId);
}

// --- normalization ---------------------------------------------------------------------

const MASK = "<masked>";

/** Replace `value` everywhere in strings (the session id is in headers, cache keys, …). */
function replaceDeep(value: unknown, from: string, to: string): unknown {
  if (typeof value === "string") return value.split(from).join(to);
  if (Array.isArray(value)) return value.map((item) => replaceDeep(item, from, to));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, replaceDeep(item, from, to)]));
  return value;
}

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/** A tool's schema: its shape stays (types, properties, required), its descriptions go. */
function maskSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(maskSchema);
  if (!isObject(schema)) return schema;
  return Object.fromEntries(Object.entries(schema).map(([key, value]) => [key, key === "description" ? MASK : maskSchema(value)]));
}

/** A system prompt's text: string content or text parts. */
function maskText(content: unknown): unknown {
  if (typeof content === "string") return MASK;
  if (Array.isArray(content)) return content.map((part) => (isObject(part) && typeof part.text === "string" ? { ...part, text: MASK } : part));
  return content;
}

/**
 * Mask what legitimately differs between pi and Igor in a request body: the
 * system prompt's text and the tools' descriptions. Where the prompt and the
 * tools sit, how they are split and marked for caching stays as it is.
 */
function maskBody(api: string | null, body: unknown): unknown {
  if (!isObject(body)) return body;
  const masked: Json = structuredClone(body);
  const tool = (declaration: unknown) => {
    if (!isObject(declaration)) return declaration;
    const fn = isObject(declaration.function) ? declaration.function : null;
    if (fn) return { ...declaration, function: maskSchema(fn) };
    return maskSchema(declaration);
  };
  switch (api) {
    case "openai-completions":
      masked.messages = (masked.messages as Json[]).map((message) =>
        message.role === "system" || message.role === "developer" ? { ...message, content: maskText(message.content) } : message);
      if (Array.isArray(masked.tools)) masked.tools = masked.tools.map(tool);
      break;
    case "openai-responses":
      masked.input = (masked.input as Json[]).map((item) =>
        item.role === "system" || item.role === "developer" ? { ...item, content: maskText(item.content) } : item);
      if (typeof masked.instructions === "string") masked.instructions = MASK;
      if (Array.isArray(masked.tools)) masked.tools = masked.tools.map(tool);
      break;
    case "anthropic-messages":
      if (masked.system !== undefined) masked.system = maskText(masked.system);
      if (Array.isArray(masked.tools)) masked.tools = masked.tools.map(tool);
      break;
    case "google-generative-ai": {
      const instruction = masked.systemInstruction;
      if (isObject(instruction)) masked.systemInstruction = { ...instruction, parts: maskText(instruction.parts) };
      if (Array.isArray(masked.tools)) {
        masked.tools = masked.tools.map((entry) =>
          isObject(entry) && Array.isArray(entry.functionDeclarations) ? { ...entry, functionDeclarations: entry.functionDeclarations.map(tool) } : entry);
      }
      break;
    }
  }
  return masked;
}

/** Headers that describe the connection or the machine, not the request: dropped or masked. */
const CONNECTION_HEADERS = ["host", "content-length"];
const MACHINE_HEADERS = ["x-stainless-os", "x-stainless-arch", "x-stainless-runtime-version"];

/** The client identity, compared separately: User-Agent and attribution. */
const IDENTITY_HEADERS = ["user-agent", ...ATTRIBUTION_HEADERS];

interface Normalized {
  api: string | null;
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

function normalize(record: Captured, sessionId: string): Normalized {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(record.headers)) {
    const key = name.toLowerCase();
    if (value === undefined || CONNECTION_HEADERS.includes(key) || IDENTITY_HEADERS.includes(key)) continue;
    let text = Array.isArray(value) ? value.join(", ") : value;
    if (MACHINE_HEADERS.includes(key)) text = MASK;
    // google-genai-sdk/<version> gl-node/<node version>
    if (key === "x-goog-api-client") text = text.replace(/gl-node\/\S+/, `gl-node/${MASK}`);
    headers[key] = text;
  }
  const result: Normalized = { api: record.api, method: record.method, path: record.path, headers, body: maskBody(record.api, record.body) };
  return replaceDeep(result, sessionId, "<session>") as Normalized;
}

/** The platform part of a detailed User-Agent ("pi/1.5.2 (linux; node/v22.1.0; x64)"), which depends on the machine. */
const PLATFORM = /\([^;()]+; node\/v[\d.]+; [^;()]+\)$/;

/** A request's client identity, as the fixture keeps it. */
function identity(record: Captured): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(record.headers)) {
    if (typeof value === "string" && IDENTITY_HEADERS.includes(name.toLowerCase())) result[name.toLowerCase()] = value;
  }
  if (result["user-agent"]) result["user-agent"] = result["user-agent"].replace(PLATFORM, "(<platform>)");
  return result;
}

/**
 * Intended differences between pi's and Igor's requests: the value at `path`
 * in a normalized request (of `provider`, or of every provider) is left out on
 * both sides. Add one only with the reason it is right for Igor to differ;
 * anything else that differs fails the test. None at the moment.
 */
const KNOWN_DIFFERENCES: { provider?: Provider["id"]; path: (string | number)[]; reason: string }[] = [];

function withoutKnownDifferences(provider: Provider, requests: Normalized[]): Normalized[] {
  const result = structuredClone(requests);
  for (const difference of KNOWN_DIFFERENCES) {
    if (difference.provider && difference.provider !== provider.id) continue;
    for (const request of result) {
      let parent: unknown = request;
      for (const key of difference.path.slice(0, -1)) parent = isObject(parent) || Array.isArray(parent) ? (parent as Record<string | number, unknown>)[key] : undefined;
      if (isObject(parent) || Array.isArray(parent)) delete (parent as Record<string | number, unknown>)[difference.path[difference.path.length - 1]];
    }
  }
  return result;
}

/** A provider's recorded requests (scripts/fixtures/igor-requests/<provider>.json). */
interface Fixture {
  provider: string;
  api: string;
  /** pi's User-Agent and attribution headers, per request. */
  identity: Record<string, string>[];
  requests: Normalized[];
}

function readFixture(provider: Provider): Fixture {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES, `${provider.id}.json`), "utf8")) as Fixture;
}

// --- running the conversation -------------------------------------------------------------

async function startCapture(): Promise<CaptureServer> {
  // An ES module; this test runs as CommonJS under tsx.
  const { startCaptureServer } = (await import("./capture-llm.mjs")) as { startCaptureServer: (options?: Json) => Promise<CaptureServer> };
  return startCaptureServer();
}

function writeModels(root: string, url: string): string {
  const igorDir = path.join(root, "pi");
  fs.mkdirSync(igorDir, { recursive: true });
  fs.writeFileSync(path.join(igorDir, "models.json"), JSON.stringify(modelsJson(url), null, 2));
  return igorDir;
}

/** Requests of one provider, in the order they arrived. */
function requestsOf(capture: CaptureServer, provider: Provider): Captured[] {
  return capture.requests.filter((record) => record.path.startsWith(`${provider.base}/`));
}

/**
 * Variables of the user's shell that would change the requests (pi-ai reads
 * PI_CACHE_RETENTION, pi PI_TELEMETRY) or send them through a proxy: unset for
 * pi, the model gateway and Igor.
 */
const UNSET_ENV = ["PI_CACHE_RETENTION", "PI_TELEMETRY", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"];

function cleanEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env, NODE_ENV: undefined, DISPLAY: undefined };
  for (const name of UNSET_ENV) delete env[name];
  return env;
}

async function runPi(root: string, igorDir: string, provider: Provider): Promise<string> {
  const { profile, paths, work } = prepareAgent(root, provider);
  const sandboxBase = path.dirname(paths.instructionsFile);
  // As lib/agent/bridge.ts starts pi for an agent without a desktop.
  const pi = new PiProcess({
    cwd: work,
    args: buildPiArgs({ extensionPath: path.join(process.cwd(), "agent", "extension.ts"), profile, paths, skillsDir: path.join(root, "skills") }),
    env: {
      ...cleanEnv(),
      PI_OFFLINE: "1",
      PI_CODING_AGENT_DIR: igorDir,
      ANYWHERE_STATE_DIR: root,
      ...agentEnv(profile, paths),
      ANYWHERE_AGENT_BOUNDARY: "off",
      ANYWHERE_AGENT_ALLOWED_APPS: "",
      ANYWHERE_AGENT_SANDBOX: "0",
      ANYWHERE_AGENT_TMP: path.join(sandboxBase, "tmp"),
      ANYWHERE_AGENT_HOME: path.join(sandboxBase, "home"),
      ANYWHERE_AGENT_READONLY: "[]",
    },
  });
  pi.on("host_request", (record) => answerHost(pi, record));
  await pi.start();
  try {
    await pi.send({ type: "get_state" }, 60_000);
    // As the bridge applies the agent's saved model.
    await pi.send({ type: "set_model", provider: provider.id, modelId: MODEL_ID }, 30_000);
    return await converse(pi);
  } finally {
    await pi.stop();
  }
}

async function runIgor(root: string, igorDir: string, gateway: ModelGateway, provider: Provider): Promise<string> {
  const { profile, paths, work } = prepareAgent(root, provider);
  const token = await gateway.issueToken(profile.id);
  // As lib/agent/bridge.ts starts Igor for an agent without a desktop.
  const config = buildIgorConfig({
    profile,
    paths,
    stateDir: root,
    igorDir,
    skillsDir: path.join(root, "skills"),
    cwd: work,
    workspaces: [],
    sandbox: false,
    gateway: { socket: gateway.socket, token },
    terminalRunner: path.join(process.cwd(), "agent", "terminal-runner.sh"),
  });
  config.model = { provider: provider.id, id: MODEL_ID };
  const igor = new IgorProcess({ cwd: work, env: cleanEnv(), config });
  igor.on("host_request", (record) => answerHost(igor, record));
  await igor.start();
  try {
    return await converse(igor);
  } finally {
    await igor.stop();
  }
}

/** Record pi's requests as the fixtures. */
async function record() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "igor-requests-pi-")));
  const capture = await startCapture();
  try {
    const igorDir = writeModels(root, capture.url);
    fs.mkdirSync(FIXTURES, { recursive: true });
    for (const provider of PROVIDERS) {
      const sessionId = await runPi(root, igorDir, provider);
      const captured = requestsOf(capture, provider);
      const fixture: Fixture = {
        provider: provider.id,
        api: provider.api,
        identity: captured.map(identity),
        requests: captured.map((request) => normalize(request, sessionId)),
      };
      fs.writeFileSync(path.join(FIXTURES, `${provider.id}.json`), `${JSON.stringify(fixture, null, 2)}\n`);
      console.log(`recorded ${captured.length} requests for ${provider.id}`);
    }
  } finally {
    await capture.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// --- the test --------------------------------------------------------------------------------

if (process.argv.includes("--record")) {
  record().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
} else {
  let root: string;
  let capture: CaptureServer;
  let gateway: ModelGateway;
  const sessions = new Map<string, string>();

  before(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "igor-requests-")));
    capture = await startCapture();
    const igorDir = writeModels(root, capture.url);
    // The gateway inherits this process's environment.
    for (const name of UNSET_ENV) delete process.env[name];
    process.env.IGOR_OFFLINE = "1";
    gateway = new ModelGateway({ stateDir: root, igorDir, version: "0.1.0" });
    // The conversations run side by side: one Igor process per provider.
    await Promise.all(PROVIDERS.map(async (provider) => {
      sessions.set(provider.id, await runIgor(root, igorDir, gateway, provider));
    }));
  });

  after(async () => {
    await gateway?.stop();
    await capture?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  for (const provider of PROVIDERS) {
    test(`${provider.id} (${provider.api}): Igor's requests match pi's`, () => {
      const fixture = readFixture(provider);
      const sessionId = sessions.get(provider.id);
      assert.ok(sessionId, "the conversation ran");
      const captured = requestsOf(capture, provider);
      const actual = captured.map((request) => normalize(request, sessionId));
      if (process.env.IGOR_REQUESTS_OUT) {
        // For a closer look: Igor's requests in the fixture's format, to diff with it.
        fs.mkdirSync(process.env.IGOR_REQUESTS_OUT, { recursive: true });
        const out: Fixture = { provider: provider.id, api: provider.api, identity: captured.map(identity), requests: actual };
        fs.writeFileSync(path.join(process.env.IGOR_REQUESTS_OUT, `${provider.id}.json`), `${JSON.stringify(out, null, 2)}\n`);
      }
      assert.deepEqual(withoutKnownDifferences(provider, actual), withoutKnownDifferences(provider, fixture.requests));
    });
  }

  test("Igor identifies itself: its own User-Agent in pi's format, and no attribution headers", () => {
    const userAgent = `Igor/0.1.0 (${process.platform}; node/${process.version}; ${process.arch})`;
    for (const provider of PROVIDERS) {
      const fixture = readFixture(provider);
      // pi's identity in the fixture: a detailed User-Agent of the same shape.
      for (const recorded of fixture.identity) assert.match(recorded["user-agent"] ?? "", /^pi\/[\w.-]+ \(<platform>\)$/);
      const attribution = new Set([...ATTRIBUTION_HEADERS, ...fixture.identity.flatMap(Object.keys)]);
      attribution.delete("user-agent");
      for (const request of requestsOf(capture, provider)) {
        assert.ok(String(request.headers["user-agent"]).startsWith("Igor/"), `${provider.id}: User-Agent ${request.headers["user-agent"]}`);
        // pi-ai's "detailed" format, with Igor's name and the version the server passes the gateway.
        assert.equal(request.headers["user-agent"], userAgent, `${provider.id}: User-Agent`);
        for (const name of attribution) assert.equal(request.headers[name], undefined, `${provider.id}: ${name}`);
      }
    }
    // The check covers something: pi sent its attribution to the OpenRouter-like provider.
    const openRouter = readFixture(PROVIDERS.find((provider) => provider.id === "capture-openrouter")!);
    for (const recorded of openRouter.identity) {
      assert.deepEqual(Object.keys(recorded).filter((name) => name !== "user-agent").sort(), ["http-referer", "x-openrouter-categories", "x-openrouter-title"]);
    }
  });

  test("every request went to a provider's scripted endpoint", () => {
    const stray = capture.requests.filter((request) => request.api === null || !PROVIDERS.some((provider) => request.path.startsWith(`${provider.base}/`)));
    assert.deepEqual(stray.map((request) => `${request.method} ${request.path}`), []);
  });
}
