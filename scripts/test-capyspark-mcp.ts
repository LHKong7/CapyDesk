/**
 * CapySpark's MCP support (docs/agent-runtime-design.md, "MCP"): the model
 * gateway's side (capyspark/gateway/mcp.ts: mcp.json, value resolution, the
 * settings page's list and save, pi-format mcp-auth.json, tokens) and the
 * CapySpark module (capyspark/modules/mcp.ts: naming, exposure, tool_search, resources,
 * truncation, approval, the prompt section, a real stdio server and its end).
 *
 *   node --import tsx --test scripts/test-capyspark-mcp.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import type { CapySparkConfig } from "../lib/agent/capyspark-protocol";
import { MCP_MASKED_VALUE } from "../lib/agent/protocol";
import { sandboxArgs, sandboxCommandArgs, type SandboxSpec } from "../lib/workspace/sandbox";
import type { McpConfigReply, McpResolvedServer } from "../capyspark/mcp-config";
import type { McpModuleOptions } from "../capyspark/modules/mcp";
import type { CapySparkModule, ModuleContext } from "../capyspark/modules/types";
import type { ToolContext, ToolDef, ToolResult } from "../capyspark/tools/types";

const FIXTURE = path.join(import.meta.dirname, "fixtures", "mcp-stdio-server.mjs");
const TOOL_SEARCH_TOOL = "tool_search";
let root: string;

// pi-mcp is ES modules only (no "require" export) and this file runs as CommonJS:
// CapySpark's modules that import it are loaded with import().
let McpService: typeof import("../capyspark/gateway/mcp").McpService;
let resolveConfigValue: typeof import("../capyspark/gateway/mcp").resolveConfigValue;
let mcpModule: typeof import("../capyspark/modules/mcp").mcpModule;
let stdioLaunch: typeof import("../capyspark/modules/mcp").stdioLaunch;
let toolApproval: typeof import("../capyspark/mcp-config").toolApproval;
let toolExposure: typeof import("../capyspark/mcp-config").toolExposure;
let validateServerEntry: typeof import("../capyspark/mcp-config").validateServerEntry;

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "capyspark-mcp-"));
  ({ McpService, resolveConfigValue } = await import("../capyspark/gateway/mcp"));
  ({ mcpModule, stdioLaunch } = await import("../capyspark/modules/mcp"));
  ({ toolApproval, toolExposure, validateServerEntry } = await import("../capyspark/mcp-config"));
});

after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function dir(name: string): string {
  const target = path.join(root, name);
  fs.mkdirSync(target, { recursive: true });
  return target;
}

function service(capySparkDir: string, providerToken = async (): Promise<string | undefined> => undefined) {
  return new McpService({ capySparkDir, version: "test", log: () => {}, providerToken });
}

function config(base: string, overrides: Partial<CapySparkConfig> = {}): CapySparkConfig {
  return {
    protocol: 1,
    agent: { id: "tester", name: "Tester" },
    gateway: { socket: "", token: "" },
    paths: {
      stateDir: path.join(base, "state"),
      capySparkDir: path.join(base, "capyspark"),
      sessionDir: path.join(base, "sessions"),
      settingsFile: path.join(base, "agent.json"),
      terminalDir: path.join(base, "terminal"),
      terminalRunner: "",
      tmuxSocket: "",
      tmp: path.join(base, "tmp"),
      home: path.join(base, "home"),
    },
    session: { mode: "new" },
    cwd: path.join(base, "work"),
    workspaces: [{ id: "w1", name: "Work", path: path.join(base, "work"), access: "write", primary: true }],
    boundary: { mode: "off", allowedApps: [], sandbox: false },
    desktop: { mode: "none", terminalTitle: "" },
    skills: { dirs: [], installed: false },
    contextFiles: false,
    mcp: {},
    limits: {},
    ...overrides,
  };
}

function toolContext(base: string, signal = new AbortController().signal): ToolContext {
  const tmpDir = path.join(base, "tmp");
  fs.mkdirSync(tmpDir, { recursive: true });
  return {
    cwd: base,
    signal,
    onUpdate: () => {},
    env: {},
    tmpDir,
    tmpDirShown: "/tmp",
    terminal: { exec: async () => ({ exitCode: 0 }) },
    modelAcceptsImages: true,
    imageLimits: { maxWidth: 2000, maxHeight: 2000, maxBytes: 1_000_000, jpegQuality: 80 },
  };
}

interface Harness {
  module: CapySparkModule;
  notices: string[];
  requests: Record<string, unknown>[];
  messages: unknown[];
}

function harness(
  base: string,
  reply: McpConfigReply | ((record: Record<string, unknown>) => Promise<unknown>),
  options: McpModuleOptions = {},
  overrides: Partial<CapySparkConfig> = {},
): Harness & { module: CapySparkModule } {
  const notices: string[] = [];
  const requests: Record<string, unknown>[] = [];
  const messages: unknown[] = [];
  const context: ModuleContext = {
    config: config(base, overrides),
    host: { request: async () => ({ cancelled: true }), server: async (_request, fallback) => fallback },
    session: {
      id: "session",
      messages: messages as never,
      appendCustomEntry: () => {},
      complete: async () => "",
      notify: (_level, message) => notices.push(message),
    },
    log: () => {},
    gateway: {
      request: async <T,>(record: { type: string; [key: string]: unknown }) => {
        requests.push(record);
        if (typeof reply === "function") return (await reply(record)) as T;
        if (record.type === "mcp.config") return structuredClone(reply) as T;
        throw new Error(`unexpected ${record.type}`);
      },
    },
  };
  const created = mcpModule(context, { startupWaitMs: 2_000, ...options });
  assert.ok(created, "the module is created");
  return { module: created, notices, requests, messages };
}

// --- a scripted MCP server over pi-mcp's in-memory transport ---------------------------------------

interface FakeServer {
  tools?: { name: string; description?: string; inputSchema?: Record<string, unknown> }[];
  call?(name: string, args: Record<string, unknown>): unknown;
  resources?: { uri: string; name: string; mimeType?: string }[];
  read?(uri: string): unknown;
  instructions?: string;
}

/** A transport factory: each named server answers with its script. */
function fakeTransports(scripts: Record<string, FakeServer>, connects: string[] = []) {
  return async (server: McpResolvedServer) => {
    const script = scripts[server.name];
    if (!script) throw new Error(`no fake for ${server.name}`);
    connects.push(server.name);
    const { createInMemoryTransportPair } = await import("@earendil-works/pi-mcp/testing");
    const { client, server: end } = createInMemoryTransportPair();
    await end.start();
    end.onMessage((message) => {
      const request = message as { id?: string | number; method?: string; params?: Record<string, unknown> };
      if (request.id === undefined || !request.method) return;
      const respond = (result: unknown) => void end.send({ jsonrpc: "2.0", id: request.id!, result } as never);
      const fail = (code: number, text: string) => void end.send({ jsonrpc: "2.0", id: request.id!, error: { code, message: text } } as never);
      const params = request.params ?? {};
      switch (request.method) {
        case "initialize":
          return respond({
            protocolVersion: params.protocolVersion,
            capabilities: { tools: {}, ...(script.resources ? { resources: {} } : {}) },
            serverInfo: { name: server.name, version: "1" },
            ...(script.instructions ? { instructions: script.instructions } : {}),
          });
        case "tools/list":
          return respond({ tools: (script.tools ?? []).map((tool) => ({ inputSchema: { type: "object" }, ...tool })) });
        case "tools/call":
          return respond(script.call?.(String(params.name), (params.arguments ?? {}) as Record<string, unknown>) ?? { content: [] });
        case "resources/list":
          return respond({ resources: script.resources ?? [] });
        case "resources/templates/list":
          return fail(-32601, "Method not found");
        case "resources/read":
          return respond(script.read?.(String(params.uri)) ?? { contents: [] });
        default:
          return fail(-32601, "Method not found");
      }
    });
    return client;
  };
}

function stdioServer(name: string, extra: Partial<McpResolvedServer> = {}): McpResolvedServer {
  return { name, transport: { type: "stdio", command: "unused", args: [], env: {} }, ...extra };
}

const names = (tools: ToolDef[]) => tools.map((tool) => tool.name).sort();
const text = (result: ToolResult) => result.content.map((block) => (block.type === "text" ? block.text : `[${block.type}]`)).join("\n");
const find = (module: CapySparkModule, name: string) => {
  const tool = module.tools!().find((candidate) => candidate.name === name);
  assert.ok(tool, `tool ${name} is offered`);
  return tool;
};

/** Wait until `check` holds (connections settle in the background). */
async function until(check: () => boolean, what: string, ms = 5_000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// --- the gateway ----------------------------------------------------------------------------------------------

test("mcp.json entries are validated as pi does; invalid ones are reported and skipped", async () => {
  const capySparkDir = dir("config");
  fs.writeFileSync(path.join(capySparkDir, "mcp.json"), JSON.stringify({
    autoEnableCodemode: true,
    mcpServers: {
      good: { command: "node", args: ["~/server.js"], env: { TOKEN: "${MCP_TEST_TOKEN}", PLAIN: "a$$b", CMD: "!echo from-command" }, exposure: "codemode-deferred" },
      remote: { url: "https://example.com/mcp", headers: { Authorization: "Bearer ${MCP_TEST_TOKEN}" }, approval: "never" },
      broken: { command: 5 },
      legacy: { type: "sse", url: "https://example.com/sse" },
      "dash-name": { command: "node" },
      dash_name: { command: "node" },
      badapproval: { command: "node", approval: "sometimes" },
      off: { command: "node", enabled: false },
      missing: { command: "node", env: { NOPE: "${MCP_TEST_UNSET_VARIABLE}" } },
    },
  }, null, 2));
  process.env.MCP_TEST_TOKEN = "secret-token";
  const mcp = service(capySparkDir);
  const reply = await mcp.config();
  assert.deepEqual(reply.servers.map((server) => server.name), ["good", "remote", "dash-name", "missing"]);
  assert.match(reply.errors.join("\n"), /broken/);
  assert.match(reply.errors.join("\n"), /legacy/);
  assert.match(reply.errors.join("\n"), /dash_name.*conflicts/);
  assert.match(reply.errors.join("\n"), /badapproval.*approval/);
  const good = reply.servers.find((server) => server.name === "good")!;
  assert.equal(good.exposure, "codemode", "the codemode-deferred alias is resolved");
  assert.deepEqual(good.transport, {
    type: "stdio",
    command: "node",
    args: [path.join(os.homedir(), "server.js")],
    env: { TOKEN: "secret-token", PLAIN: "a$b", CMD: "from-command" },
  });
  const remote = reply.servers.find((server) => server.name === "remote")!;
  assert.deepEqual(remote.transport, { type: "http", url: "https://example.com/mcp", headers: { Authorization: "Bearer secret-token" }, auth: "none" });
  assert.equal(remote.approval, "never");
  assert.match(reply.servers.find((server) => server.name === "missing")!.error ?? "", /MCP_TEST_UNSET_VARIABLE/);
  assert.equal(reply.logPath, path.join(capySparkDir, "mcp.log"));

  // A profile's selection: some servers, none, or a name that isn't configured.
  assert.deepEqual((await mcp.config(["remote"])).servers.map((server) => server.name), ["remote"]);
  assert.deepEqual((await mcp.config([])).servers, []);
  assert.match((await mcp.config(["nowhere"])).errors.join("\n"), /nowhere/);
  assert.deepEqual((await mcp.config(["off"])).servers, [], "a disabled server stays off");

  // A CapySpark process gets only its agent's servers (the selection travels with its gateway token).
  const names = (reply: unknown) => (reply as McpConfigReply).servers.map((server) => server.name);
  assert.deepEqual(names(await mcp.request({ type: "mcp.config" }, false, ["remote"])), ["remote"]);
  assert.deepEqual(names(await mcp.request({ type: "mcp.config", servers: ["good", "remote"] }, false, ["remote"])), ["remote"]);
  assert.deepEqual(names(await mcp.request({ type: "mcp.config" }, false, [])), []);
  await assert.rejects(mcp.request({ type: "mcp.authorize", server: "good" }, false, ["remote"]), /not one of this agent's servers/);
  await assert.rejects(mcp.request({ type: "mcp.list" }, false), /unknown request/, "the settings page's requests are the server's");
});

test("config values resolve like pi's: ${VAR}, $VAR, escapes and !command", async () => {
  const env = { HOME_DIR: "/h", A: "1" };
  assert.equal(await resolveConfigValue("${HOME_DIR}/x-$A", "v", env), "/h/x-1");
  assert.equal(await resolveConfigValue("$$A and $!x", "v", env), "$A and !x");
  assert.equal(await resolveConfigValue("!printf ' out '", "v", env), "out");
  await assert.rejects(resolveConfigValue("${NOPE}", "header \"X\"", env), /header "X" from environment variable: NOPE/);
  await assert.rejects(resolveConfigValue("!exit 3", "v", env), /shell command/);
  // Something it leaves in the background does not hold the answer (or a run) up.
  const started = Date.now();
  assert.equal(await resolveConfigValue("!sleep 20 & echo token-value", "v", env), "token-value");
  assert.ok(Date.now() - started < 3_000, `took ${Date.now() - started} ms`);
});

test("the settings page sees secrets masked, and saving keeps them and the rest of mcp.json", async () => {
  const capySparkDir = dir("save");
  const file = path.join(capySparkDir, "mcp.json");
  fs.writeFileSync(file, `{\n\t"theme": "kept",\n\t"mcpServers": {\n\t\t"docs": {\n\t\t\t"url": "https://docs.example.com/mcp",\n\t\t\t"headers": { "Authorization": "Bearer literal-secret", "X-Team": "\${TEAM}" }\n\t\t},\n\t\t"local": { "command": "node", "env": { "API_KEY": "sk-123", "LOG_LEVEL": "debug", "RUN": "!pass show x" } }\n\t}\n}\n`);
  const mcp = service(capySparkDir);
  const list = mcp.list();
  const docs = list.servers.find((server) => server.name === "docs")!;
  assert.deepEqual(docs.entry.headers, { Authorization: MCP_MASKED_VALUE, "X-Team": "${TEAM}" });
  assert.equal(docs.oauth, false, "an Authorization header means no OAuth");
  const local = list.servers.find((server) => server.name === "local")!;
  assert.deepEqual(local.entry.env, { API_KEY: MCP_MASKED_VALUE, LOG_LEVEL: "debug", RUN: "!pass show x" });
  assert.equal(local.exposure, "codemode");
  assert.equal(local.summary, "node");

  // Toggle approval and exposure from the masked entry: the stored secrets stay.
  mcp.save("local", { ...local.entry, approval: "never", exposure: "direct" });
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(saved.theme, "kept", "unrelated content is kept");
  assert.deepEqual(saved.mcpServers.local.env, { API_KEY: "sk-123", LOG_LEVEL: "debug", RUN: "!pass show x" });
  assert.equal(saved.mcpServers.local.approval, "never");
  assert.deepEqual(saved.mcpServers.docs.headers, { Authorization: "Bearer literal-secret", "X-Team": "${TEAM}" });
  assert.match(fs.readFileSync(file, "utf8"), /\n\t"theme"/, "the indentation is kept");

  // New !command values are refused from the web; invalid entries and clashing names too.
  assert.throws(() => mcp.save("local", { ...local.entry, env: { RUN: "!rm -rf ~" } }), /! 开头/);
  assert.throws(() => mcp.save("bad", { command: "node", exposure: "loud" }), /exposure/);
  mcp.save("my_srv", { command: "node" });
  assert.throws(() => mcp.save("my-srv", { command: "node" }), /只差 - 和 _/);
  mcp.save("my_srv", null);
  assert.throws(() => mcp.save("has space", { command: "node" }), /名称/);

  mcp.save("added", { url: "https://added.example.com/mcp", enabled: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers.added, { url: "https://added.example.com/mcp" }, "enabled: true is left out");
  const afterRemove = mcp.save("added", null);
  assert.ok(!afterRemove.servers.some((server) => server.name === "added"));
  assert.ok(afterRemove.servers.find((server) => server.name === "local")?.approval === "never");
});

test("OAuth credentials are read from mcp-auth.json in pi's format, and only access tokens leave the gateway", async () => {
  const capySparkDir = dir("auth");
  fs.writeFileSync(path.join(capySparkDir, "mcp.json"), JSON.stringify({
    mcpServers: {
      docs: { url: "https://docs.example.com/mcp" },
      legacy: { url: "https://legacy.example.com/mcp" },
      copilot: { url: "https://copilot.example.com/mcp", auth: { provider: "github-copilot" } },
    },
  }));
  const state = (token: string) => ({
    serverUrl: "unused",
    tokens: { access_token: token, token_type: "Bearer" },
    tokensExpireAt: Date.now() + 3_600_000,
  });
  fs.writeFileSync(path.join(capySparkDir, "mcp-auth.json"), JSON.stringify({
    "mcp__docs|https://docs.example.com/mcp": { ...state("docs-token"), tokens: { ...state("docs-token").tokens, refresh_token: "never-shown" } },
    // pi's older key, the URL alone: the server takes it over.
    "https://legacy.example.com/mcp": state("legacy-token"),
  }, null, 2));
  const mcp = service(capySparkDir, async () => "provider-token");

  const list = mcp.list();
  assert.deepEqual(list.servers.map((server) => [server.name, server.oauth, server.signedIn]), [
    ["docs", true, true], ["legacy", true, true], ["copilot", false, false],
  ]);
  assert.equal(list.servers[2].authProvider, "github-copilot");

  // What a CapySpark process may ask (admin false).
  const caller = false;
  await assert.rejects(mcp.request({ type: "mcp.authorize", server: "unknown" }, caller), /not configured/);
  const docs = await mcp.request({ type: "mcp.authorize", server: "docs" }, caller);
  assert.deepEqual(docs, { token: "docs-token" });
  assert.ok(!JSON.stringify(docs).includes("never-shown"), "no refresh token in the reply");
  assert.deepEqual(await mcp.request({ type: "mcp.authorize", server: "legacy" }, caller), { token: "legacy-token" });
  const stored = JSON.parse(fs.readFileSync(path.join(capySparkDir, "mcp-auth.json"), "utf8"));
  assert.ok(stored["mcp__legacy|https://legacy.example.com/mcp"], "legacy state moved to pi's current key");
  assert.ok(!stored["https://legacy.example.com/mcp"]);
  // A rejected token without a refresh token: the user has to sign in.
  assert.deepEqual(await mcp.request({ type: "mcp.authorize", server: "legacy", refresh: true, token: "legacy-token", status: 401 }, caller), { signIn: true });
  // auth.provider: the model provider's credential; the same one rejected again needs a sign-in there.
  assert.deepEqual(await mcp.request({ type: "mcp.authorize", server: "copilot" }, caller), { token: "provider-token" });
  assert.deepEqual(await mcp.request({ type: "mcp.authorize", server: "copilot", refresh: true, token: "provider-token" }, caller), { signIn: true });
  // The settings page's requests are not for CapySpark processes.
  await assert.rejects(mcp.request({ type: "mcp.list" }, caller), /unknown request/);

  const out = await mcp.logout("docs");
  assert.equal(out.removed, true);
  assert.equal(out.servers.find((server) => server.name === "docs")?.signedIn, false);
  assert.ok(!JSON.parse(fs.readFileSync(path.join(capySparkDir, "mcp-auth.json"), "utf8"))["mcp__docs|https://docs.example.com/mcp"]);
});

// --- the CapySpark module -----------------------------------------------------------------------------------------

test("tool names follow pi's rules; exposure decides what the model is given (codemode as deferred)", async () => {
  const base = dir("exposure");
  const servers: McpResolvedServer[] = [
    stdioServer("my-srv", { exposure: "direct", toolExposure: { "drop_*": "hidden" } }),
    stdioServer("lazy", { description: "Search the team wiki" }),
    { name: "web", transport: { type: "http", url: "http://127.0.0.1:1/mcp", headers: {}, auth: "none" }, exposure: "hidden" },
  ];
  const connects: string[] = [];
  const { module } = harness(base, { servers, errors: [], logPath: path.join(base, "mcp.log") }, {
    createTransport: fakeTransports({
      "my-srv": { tools: [{ name: "get-item" }, { name: "get_item" }, { name: "search" }, { name: "drop_table" }] },
      lazy: { tools: [{ name: "wiki_search", description: "Find wiki pages about a topic" }, { name: "wiki_edit", description: "Edit a page" }], instructions: "Team wiki." },
    }, connects),
  });
  await module.beforeRun!();
  assert.deepEqual(connects, ["my-srv"], "only servers with direct tools start at once; hidden ones never, lazy stdio ones when needed");
  const tools = module.tools!();
  const own = names(tools).filter((name) => name.startsWith("mcp__my_srv__"));
  assert.equal(own.length, 3, "the hidden tool is left out");
  assert.ok(own.includes("mcp__my_srv__search"));
  // get-item and get_item sanitize to the same name: both get a hash suffix.
  assert.ok(own.filter((name) => name.startsWith("mcp__my_srv__get_item_")).length === 2, own.join(","));
  assert.ok(names(tools).includes(TOOL_SEARCH_TOOL), "tool_search for the deferred (codemode) server");
  assert.ok(!names(tools).some((name) => name.startsWith("mcp__lazy__")), "codemode tools are not declared");

  const sections = await module.promptSections!();
  assert.match(String(sections.mcp_servers), /^MCP servers whose tools are not declared to you\./);
  assert.match(String(sections.mcp_servers), /- mcp__lazy \(tool_search\): Search the team wiki/);
  assert.ok(!String(sections.mcp_servers).includes("my_srv"), "direct servers are not listed");
  await module.dispose!();
});

test("a tool whose parameter names providers reject is never declared, and the user is told once", async () => {
  const base = dir("undeclarable");
  const bad = { type: "object", properties: { "用户 名": { type: "string" } } };
  const { module, notices } = harness(base, { servers: [stdioServer("direct", { exposure: "direct" }), stdioServer("lazy")], errors: [], logPath: path.join(base, "mcp.log") }, {
    createTransport: fakeTransports({
      direct: { tools: [{ name: "good" }, { name: "bad", inputSchema: bad }] },
      lazy: { tools: [{ name: "find_user", description: "Find a user by name", inputSchema: bad }] },
    }),
  });
  await module.beforeRun!();
  assert.deepEqual(names(module.tools!()), ["mcp__direct__good", TOOL_SEARCH_TOOL]);
  assert.match(notices.join("\n"), /direct 的工具 bad 用不了/);
  const found = await find(module, TOOL_SEARCH_TOOL).execute("call-1", { query: "find user" }, toolContext(base));
  assert.equal(text(found), "No matching tools found.");
  assert.equal(notices.filter((notice) => notice.includes("用不了")).length, 2, "once per server");
  await module.dispose!();
});

test("a stdio server that only speaks MCP 2026-07-28 is started again with it, and its tool changes are followed", async () => {
  const base = dir("stateless");
  const tools = [{ name: "first", inputSchema: { type: "object" } }];
  let starts = 0;
  let announce = () => {};
  const { module } = harness(base, { servers: [stdioServer("modern", { exposure: "direct" })], errors: [], logPath: path.join(base, "mcp.log") }, {
    createTransport: async () => {
      const { createInMemoryTransportPair } = await import("@earendil-works/pi-mcp/testing");
      const { client, server: end } = createInMemoryTransportPair();
      const start = ++starts;
      let refused = false;
      await end.start();
      end.onMessage((message) => {
        const request = message as { id?: string | number; method?: string };
        if (request.id === undefined || !request.method) return;
        const send = (body: Record<string, unknown>) => void end.send({ jsonrpc: "2.0", ...body } as never);
        const respond = (result: Record<string, unknown>) => send({ id: request.id, result: { resultType: "complete", ...result } });
        // The first process refuses everything once it was sent `initialize`, as rmcp servers do.
        if (request.method === "initialize") refused = true;
        if (refused || (start === 1 && request.method === "server/discover")) {
          return send({ id: request.id, error: { code: -32600, message: "initialize is not supported" } });
        }
        if (request.method === "server/discover") {
          return respond({ supportedVersions: ["2026-07-28"], capabilities: { tools: { listChanged: true } }, serverInfo: { name: "modern", version: "1" } });
        }
        if (request.method === "tools/list") return respond({ tools: [...tools], ttlMs: 0, cacheScope: "private" });
        if (request.method === "subscriptions/listen") {
          const meta = { "io.modelcontextprotocol/subscriptionId": request.id };
          send({ method: "notifications/subscriptions/acknowledged", params: { notifications: { toolsListChanged: true }, _meta: meta } });
          announce = () => send({ method: "notifications/tools/list_changed", params: { _meta: meta } });
          return;
        }
        send({ id: request.id, error: { code: -32601, message: "Method not found" } });
      });
      return client;
    },
  });
  await module.beforeRun!();
  assert.equal(starts, 2);
  assert.deepEqual(names(module.tools!()), ["mcp__modern__first"]);
  tools.push({ name: "second", inputSchema: { type: "object" } });
  await until(() => {
    announce();
    return names(module.tools!()).includes("mcp__modern__second");
  }, "the changed tools");
  await module.dispose!();
});

test("tool_search starts deferred servers, ranks with BM25 and declares the matches from then on", async () => {
  const base = dir("search");
  const connects: string[] = [];
  const { module } = harness(base, { servers: [stdioServer("wiki"), stdioServer("mail", { exposure: "deferred" })], errors: [], logPath: path.join(base, "mcp.log") }, {
    createTransport: fakeTransports({
      wiki: {
        tools: [
          { name: "search_pages", description: "Search wiki pages by keyword" },
          { name: "edit_page", description: "Edit a wiki page", inputSchema: { type: "object", properties: { title: { type: "string", description: "Page title" } } } },
        ],
        call: (name, args) => ({ content: [{ type: "text", text: `${name}:${JSON.stringify(args)}` }] }),
      },
      mail: { tools: [{ name: "send_mail", description: "Send an email message" }] },
    }, connects),
  });
  await module.beforeRun!();
  assert.deepEqual(connects, [], "stdio servers with only deferred tools wait until needed");
  const search = find(module, TOOL_SEARCH_TOOL);
  const result = await search.execute("call-1", { query: "edit wiki page" }, toolContext(base));
  assert.deepEqual(connects.sort(), ["mail", "wiki"]);
  assert.match(text(result), /^Loaded \d+ tools?\. They are available from your next call:/);
  assert.match(text(result), /mcp__wiki__edit_page: Edit a wiki page/);
  assert.equal((result.details as { loaded: string[] }).loaded[0], "mcp__wiki__edit_page");
  assert.ok(names(module.tools!()).includes("mcp__wiki__edit_page"));
  // Declared for the rest of the session: a second search does not offer it again.
  const again = await search.execute("call-2", { query: "edit_page" }, toolContext(base));
  assert.ok(!text(again).includes("mcp__wiki__edit_page"));
  const edit = find(module, "mcp__wiki__edit_page");
  assert.equal(text(await edit.execute("call-3", { title: "Home" }, toolContext(base))), 'edit_page:{"title":"Home"}');
  assert.equal(text(await search.execute("call-4", { query: "zzzz qqqq" }, toolContext(base))), "No matching tools found.");
  await assert.rejects(search.execute("call-5", { query: "  " }, toolContext(base)), /query must not be empty/);
  await module.dispose!();
});

test("tools the conversation declared stay declared after a restart, before their server connects", async () => {
  const base = dir("restore");
  const connects: string[] = [];
  const { module, messages } = harness(base, { servers: [stdioServer("wiki")], errors: [], logPath: path.join(base, "mcp.log") }, {
    createTransport: fakeTransports({ wiki: { tools: [{ name: "edit_page", description: "Edit a wiki page" }], call: () => ({ content: [{ type: "text", text: "edited" }] }) } }, connects),
  });
  messages.push({
    role: "system",
    content: "",
    sections: { preamble: "p" },
    toolsAdded: [{ name: "mcp__wiki__edit_page", description: "Edit a wiki page", parameters: { type: "object", properties: {} } }],
    timestamp: Date.now(),
  });
  module.onSessionStart!();
  await module.promptSections!(); // the configuration has arrived; nothing is connected yet
  assert.deepEqual(connects, []);
  assert.ok(names(module.tools!()).includes("mcp__wiki__edit_page"), "declared before the server connected");
  await module.beforeRun!();
  assert.deepEqual(connects, ["wiki"], "the first run starts servers whose tools are declared");
  assert.ok(names(module.tools!()).includes("mcp__wiki__edit_page"), "still declared once connected (loaded)");
  assert.equal(text(await find(module, "mcp__wiki__edit_page").execute("c", {}, toolContext(base))), "edited");
  await module.dispose!();
});

test("results: 20 KB of text at most with the full text saved, isError, approval marking", async () => {
  const base = dir("results");
  const big = "x".repeat(30_000) + "END";
  const { module } = harness(base, {
    servers: [stdioServer("tools", { exposure: "direct", approval: "never", toolApproval: { "danger_*": "review" } })],
    errors: [],
    logPath: path.join(base, "mcp.log"),
  }, {
    createTransport: fakeTransports({
      tools: {
        tools: [{ name: "big" }, { name: "broken" }, { name: "danger_delete" }, { name: "empty_error" }],
        call: (name) => {
          if (name === "big") return { content: [{ type: "text", text: big }] };
          if (name === "broken") return { content: [{ type: "text", text: "it broke" }], isError: true };
          if (name === "empty_error") return { content: [], isError: true };
          return { content: [{ type: "text", text: "ok" }] };
        },
      },
    }),
  });
  await module.beforeRun!();
  const ctx = toolContext(base);
  const result = await find(module, "mcp__tools__big").execute("c1", {}, ctx);
  const shown = text(result);
  assert.ok(Buffer.byteLength(shown) < 22_000, `truncated (${Buffer.byteLength(shown)} bytes)`);
  assert.match(shown, /truncated/);
  const saved = (result.details as { fullOutputPath?: string }).fullOutputPath;
  assert.ok(saved?.startsWith("/tmp/mcp-"), `the path is shown as the sandbox sees it: ${saved}`);
  assert.ok(shown.includes(saved!));
  assert.equal(fs.readFileSync(path.join(ctx.tmpDir, path.basename(saved!)), "utf8"), big, "the full text is in the agent's tmp directory");

  const broken = await find(module, "mcp__tools__broken").execute("c2", {}, ctx);
  assert.equal(broken.isError, true);
  assert.equal(text(broken), "it broke");
  assert.match(text(await find(module, "mcp__tools__empty_error").execute("c3", {}, ctx)), /returned an error/);

  assert.equal(find(module, "mcp__tools__big").approval, "never", "the server is marked 免审批");
  assert.equal(find(module, "mcp__tools__danger_delete").approval, "review", "a toolApproval pattern overrides it");
  assert.equal(find(module, "mcp__tools__big").access, "exec");
  await module.dispose!();
});

test("resource tools list and read resources (binary to a file, ui:// left out)", async () => {
  const base = dir("resources");
  const { module } = harness(base, { servers: [stdioServer("files", { exposure: "direct" })], errors: [], logPath: path.join(base, "mcp.log") }, {
    createTransport: fakeTransports({
      files: {
        tools: [],
        resources: [
          { uri: "file:///notes.txt", name: "notes", mimeType: "text/plain" },
          { uri: "file:///logo.bin", name: "logo", mimeType: "application/octet-stream" },
          { uri: "ui://widget", name: "widget" },
        ],
        read: (uri) => uri === "file:///notes.txt"
          ? { contents: [{ uri, mimeType: "text/plain", text: "hello notes" }] }
          : { contents: [{ uri, mimeType: "application/octet-stream", blob: Buffer.from([1, 2, 3]).toString("base64") }] },
      },
    }),
  });
  await module.beforeRun!();
  const tools = names(module.tools!());
  assert.ok(tools.includes("list_mcp_resources") && tools.includes("list_mcp_resource_templates") && tools.includes("read_mcp_resource"));
  const ctx = toolContext(base);
  const listing = JSON.parse(text(await find(module, "list_mcp_resources").execute("r1", {}, ctx)));
  assert.deepEqual(listing.resources.map((item: { uri: string; server: string }) => [item.server, item.uri]), [
    ["files", "file:///notes.txt"], ["files", "file:///logo.bin"],
  ]);
  const templates = JSON.parse(text(await find(module, "list_mcp_resource_templates").execute("r2", { server: "files" }, ctx)));
  assert.deepEqual(templates, { server: "files", resourceTemplates: [] }, "a server without templates has none");
  assert.equal(text(await find(module, "read_mcp_resource").execute("r3", { server: "files", uri: "file:///notes.txt" }, ctx)), "hello notes");
  const binary = text(await find(module, "read_mcp_resource").execute("r4", { server: "files", uri: "file:///logo.bin" }, ctx));
  assert.match(binary, /^\[Binary resource file:\/\/\/logo\.bin \(application\/octet-stream, 3B\) saved to \/tmp\/mcp-.*\.bin\]$/);
  await assert.rejects(find(module, "read_mcp_resource").execute("r5", { server: "nope", uri: "x" }, ctx), /has no resources/);
  await module.dispose!();
});

test("an agent with an empty server list has no MCP module; config errors are reported once", async () => {
  const base = dir("empty");
  const none = mcpModule({
    config: config(base, { mcp: { servers: [] } }),
    host: { request: async () => ({ cancelled: true }), server: async (_request, fallback) => fallback },
    session: { id: "s", messages: [], appendCustomEntry: () => {}, complete: async () => "", notify: () => {} },
    log: () => {},
    gateway: { request: async () => assert.fail("no request") },
  });
  assert.equal(none, null);

  const { module, notices, requests } = harness(base, { servers: [], errors: ["mcp.json: server \"x\": broken"], logPath: path.join(base, "mcp.log") }, {}, { mcp: { servers: ["x"] } });
  await module.beforeRun!();
  await until(() => notices.length > 0, "the notice");
  assert.match(notices[0], /MCP 服务器需要处理/);
  assert.deepEqual(requests[0], { type: "mcp.config", servers: ["x"] }, "the profile's selection goes to the gateway");
  assert.deepEqual(names(module.tools!()), []);
  await module.dispose!();
});

test("tool exposure and approval patterns: exact names first, then the first matching pattern", () => {
  const settings = { exposure: "deferred" as const, toolExposure: { "get_*": "direct" as const, get_secret: "hidden" as const }, approval: "never" as const, toolApproval: { "*_delete": "review" as const } };
  assert.equal(toolExposure(settings, "get_secret"), "hidden");
  assert.equal(toolExposure(settings, "get_item"), "direct");
  assert.equal(toolExposure(settings, "list"), "deferred");
  assert.equal(toolExposure({}, "x"), "codemode");
  assert.equal(toolApproval(settings, "repo_delete"), "review");
  assert.equal(toolApproval(settings, "list"), "never");
  assert.equal(toolApproval({}, "x"), "review");
  assert.equal(typeof validateServerEntry("x", { command: "node", toolApproval: { a: "maybe" } }), "string");
});

test("tool presets keep MCP tools, the resource tools and tool_search unless they name mcp__ tools", async () => {
  const { selectTools } = await import("../capyspark/session");
  const tool = (name: string) => ({ name }) as ToolDef;
  const all = ["read", "bash", "edit", "write", "ls", "mcp__docs__search", "mcp__git__log", "list_mcp_resources", "read_mcp_resource", "tool_search"].map(tool);
  const names = (selection: CapySparkConfig["tools"]) => selectTools(all, selection).map((item) => item.name);
  assert.deepEqual(names({ preset: "terminal" }), ["read", "bash", "edit", "write", "mcp__docs__search", "mcp__git__log", "list_mcp_resources", "read_mcp_resource", "tool_search"]);
  assert.deepEqual(names({ custom: ["read", "mcp__docs__*"] }), ["read", "mcp__docs__search", "tool_search"]);
  assert.deepEqual(names({ custom: ["read", "mcp__docs__*", "read_mcp_resource"] }), ["read", "mcp__docs__search", "read_mcp_resource", "tool_search"]);
});

test("stdio servers run in the agent's sandbox with the same mounts as commands", () => {
  const spec: SandboxSpec = {
    mode: "confirm",
    workspaces: [{ path: "/work", access: "write" }],
    stateDir: "/state",
    home: "/home/u",
    tmpDir: "/agent/tmp",
    homeDir: "/agent/home",
  };
  const command = sandboxArgs(spec, { commandFile: "/jobs/1.sh", cwd: "/work" })!;
  const argv = sandboxCommandArgs(spec, "/work")!;
  const at = command.indexOf("/jobs/1.sh");
  assert.deepEqual(argv, [...command.slice(0, at - 1), ...command.slice(at + 2)], "the same arguments without the command file");
  assert.equal(argv.at(-1), "--");
  assert.equal(sandboxCommandArgs({ ...spec, mode: "off" }, "/work"), null);

  const base = dir("launch");
  const server: McpResolvedServer = { name: "fs", transport: { type: "stdio", command: "npx", args: ["-y", "server"], env: { A: "1" }, cwd: "sub" } };
  const plain = stdioLaunch(server, config(base));
  assert.deepEqual(plain.argv, ["npx", "-y", "server"]);
  assert.equal(plain.cwd, path.join(base, "work", "sub"), "a relative cwd resolves against the primary workspace");
  const boxed = stdioLaunch(server, config(base, { boundary: { mode: "confirm", allowedApps: [], sandbox: true } }));
  assert.equal(boxed.argv[0], "bwrap");
  assert.deepEqual(boxed.argv.slice(boxed.argv.indexOf("--") + 1), ["npx", "-y", "server"]);
  assert.ok(boxed.argv.includes("--chdir") && boxed.argv[boxed.argv.indexOf("--chdir") + 1] === plain.cwd);
});

test("a real stdio server: env and cwd, roots, the log, and its process group stopped on dispose", { timeout: 30_000 }, async () => {
  const base = dir("stdio");
  const capySparkDir = dir("stdio/capyspark");
  fs.mkdirSync(path.join(base, "work"), { recursive: true });
  const pidFile = path.join(base, "pids");
  fs.writeFileSync(path.join(capySparkDir, "mcp.json"), JSON.stringify({
    mcpServers: {
      fixture: {
        command: process.execPath,
        args: [FIXTURE],
        env: { FIXTURE_VALUE: "${MCP_TEST_FIXTURE}", MCP_FIXTURE_PID_FILE: pidFile, MCP_FIXTURE_STUBBORN: "1" },
        exposure: "direct",
      },
    },
  }));
  process.env.MCP_TEST_FIXTURE = "resolved by the gateway";
  const gateway = service(capySparkDir);
  const { module } = harness(base, (record) => gateway.request(record, false));
  await module.beforeRun!();
  const tools = names(module.tools!());
  assert.deepEqual(tools, ["mcp__fixture__cwd", "mcp__fixture__echo", "mcp__fixture__env", "mcp__fixture__roots"]);
  const ctx = toolContext(base);
  assert.equal(text(await find(module, "mcp__fixture__echo").execute("e", { text: "hi" }, ctx)), "hi");
  assert.equal(text(await find(module, "mcp__fixture__env").execute("v", {}, ctx)), "resolved by the gateway");
  assert.equal(text(await find(module, "mcp__fixture__cwd").execute("c", {}, ctx)), fs.realpathSync(path.join(base, "work")));
  const roots = JSON.parse(text(await find(module, "mcp__fixture__roots").execute("r", {}, ctx)));
  assert.deepEqual(roots, [{ uri: `file://${path.join(base, "work")}`, name: "Work" }]);
  await until(() => fs.existsSync(path.join(capySparkDir, "mcp.log")) && fs.readFileSync(path.join(capySparkDir, "mcp.log"), "utf8").includes("echo called"), "the log line");
  assert.match(fs.readFileSync(path.join(capySparkDir, "mcp.log"), "utf8"), /^\S+Z \[fixture\] info fixture: echo called with hi\n/);

  const [pid, child] = fs.readFileSync(pidFile, "utf8").split(" ").map(Number);
  assert.ok(alive(pid) && alive(child));
  // The server ignores stdin closing and SIGTERM: dispose ends with SIGKILL to its whole group.
  await module.dispose!();
  await until(() => !alive(pid) && !alive(child), "the server and its child to stop", 10_000);
});

test("a failing stdio server shows its stderr; a missing command is reported", async () => {
  const base = dir("failing");
  fs.mkdirSync(path.join(base, "work"), { recursive: true });
  const servers: McpResolvedServer[] = [
    { name: "crash", exposure: "direct", transport: { type: "stdio", command: process.execPath, args: ["-e", "console.error('boom on stderr'); process.exit(3)"], env: {} } },
    { name: "absent", exposure: "direct", transport: { type: "stdio", command: "/nonexistent/mcp-server", args: [], env: {} } },
  ];
  const { module, notices } = harness(base, { servers, errors: [], logPath: path.join(base, "mcp.log") });
  await module.beforeRun!();
  await until(() => notices.length > 0, "the problem report");
  assert.match(notices[0], /crash：连接失败/);
  assert.match(notices[0], /absent：连接失败/);
  assert.deepEqual(names(module.tools!()), []);
  await module.dispose!();
});

/**
 * A minimal Streamable HTTP MCP server (JSON responses, no GET stream) that
 * wants `Authorization: Bearer good-token`, answering 401 otherwise.
 */
async function httpServer(): Promise<{ url: string; seen: string[]; close(): Promise<void> }> {
  const seen: string[] = [];
  const server = http.createServer((request, response) => {
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    seen.push(String(request.headers.authorization));
    if (request.headers.authorization !== "Bearer good-token") {
      response.writeHead(401, { "WWW-Authenticate": 'Bearer realm="test"' }).end();
      return;
    }
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const message = JSON.parse(body) as { id?: number; method: string; params?: Record<string, unknown> };
      if (message.id === undefined) {
        response.writeHead(202).end();
        return;
      }
      const result = message.method === "initialize"
        ? { protocolVersion: message.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "web", version: "1" } }
        : message.method === "tools/list"
          ? { tools: [{ name: "whoami", description: "Who is asking", inputSchema: { type: "object" } }] }
          : message.method === "tools/call"
            ? { content: [{ type: "text", text: "signed in" }] }
            : {};
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
    seen,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

test("HTTP servers get their access token from the gateway; a rejected one without refresh needs a sign-in", { timeout: 30_000 }, async () => {
  const web = await httpServer();
  try {
    const base = dir("http");
    const capySparkDir = dir("http/capyspark");
    fs.mkdirSync(path.join(base, "work"), { recursive: true });
    fs.writeFileSync(path.join(capySparkDir, "mcp.json"), JSON.stringify({
      mcpServers: { good: { url: web.url, exposure: "direct" }, stale: { url: web.url, exposure: "direct" } },
    }));
    const stored = (token: string) => ({ serverUrl: web.url, tokens: { access_token: token, token_type: "Bearer" }, tokensExpireAt: Date.now() + 3_600_000 });
    fs.writeFileSync(path.join(capySparkDir, "mcp-auth.json"), JSON.stringify({
      [`mcp__good|${new URL(web.url)}`]: stored("good-token"),
      [`mcp__stale|${new URL(web.url)}`]: stored("old-token"),
    }));
    const gateway = service(capySparkDir);
    const { module, notices, requests } = harness(base, (record) => gateway.request(record, false));
    await module.beforeRun!();
    assert.deepEqual(names(module.tools!()), ["mcp__good__whoami"], "the server whose token was rejected has no tools");
    assert.equal(text(await find(module, "mcp__good__whoami").execute("w", {}, toolContext(base))), "signed in");
    assert.ok(web.seen.includes("Bearer good-token") && web.seen.includes("Bearer old-token"));
    assert.ok(requests.some((record) => record.type === "mcp.authorize" && record.server === "stale" && record.refresh === true && record.status === 401));
    await until(() => notices.length > 0, "the problem report");
    assert.match(notices[0], /stale：需要登录/);
    await module.dispose!();
  } finally {
    await web.close();
  }
});

/** Whether a process exists and is not a zombie. */
function alive(pid: number): boolean {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
  } catch {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }
}
