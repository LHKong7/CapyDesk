/**
 * Ways around the workspace boundary and the approval modes that were
 * found and closed: keys that are xdotool commands, look-alike apps and the
 * files they open, searches into the state directory, a path that becomes a
 * symlink while its call waits, an action too long for the reviewer, the
 * write guard after an approved out-of-bounds write, and /tmp in the sandbox.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import type { HostReply, HostRequest, CapySparkConfig } from "../lib/agent/capyspark-protocol";
import { checkFileTool, checkOpenApp, type BoundaryRules } from "../lib/workspace/boundary";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
// capyspark/ is an ES module package; the CommonJS test loads it with import().
const capySpark = async () => ({
  ...(await import("../capyspark/x11")),
  ...(await import("../capyspark/modules/permission")),
  ...(await import("../capyspark/session")),
  ...(await import("../capyspark/llm")),
  ...(await import("../capyspark/tools/direct-backend")),
  ...(await import("../capyspark/sandbox")),
});
const piAi = () => import("@earendil-works/pi-ai");

function temp(t: TestContext) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "capydesk-boundary-tools-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * root/project/            attached workspace (writable) that contains the state directory
 *        .capydesk/        state directory: capyspark/auth.json, agents/a/tmp/
 */
function layout(t: TestContext) {
  const root = temp(t);
  const project = path.join(root, "project");
  const state = path.join(project, ".capydesk");
  const tmp = path.join(state, "agents", "a", "tmp");
  for (const dir of [path.join(state, "capyspark"), tmp]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(state, "capyspark", "auth.json"), "{\"key\":\"sk-secret-value\"}");
  fs.writeFileSync(path.join(project, "notes.md"), "no secret-value here, just notes\n");
  return { root, project, state, tmp };
}

test("press_keys: a key that is an xdotool command is refused before xdotool runs", async () => {
  const { isXdotoolCommand, pressKeys } = await capySpark();
  for (const command of ["exec", "sleep", "type", "key", "search", "getmouselocation", "windowkill", "set_window", "mousemove", "behave"]) {
    assert.ok(isXdotoolCommand(command), command);
  }
  for (const key of ["Return", "ctrl+l", "a", "super", "alt+F4", "space", "Escape", "Tab", "KP_Enter", "ctrl+shift+t", "Super_L"]) {
    assert.ok(!isXdotoolCommand(key), key);
  }
  await assert.rejects(pressKeys("a exec sh escape"), /Invalid key "exec"/);
});

test("open_app: an allowed app given by path must be the one on PATH, and the files it opens must be in the workspaces", (t) => {
  const { project, state } = layout(t);
  const rules: BoundaryRules = { mode: "confirm", stateDir: state, home: project, allowedApps: ["ls"], workspaces: [{ name: "代码", path: project, access: "write" }] };
  const real = fs.realpathSync("/bin/ls");
  // A look-alike the agent wrote into its workspace.
  const fake = path.join(project, "bin", "ls");
  fs.mkdirSync(path.dirname(fake));
  fs.writeFileSync(fake, "#!/bin/sh\n", { mode: 0o755 });
  const decide = (command: string) => checkOpenApp(rules, { command }, project).action;
  assert.equal(decide("ls"), "allow");
  assert.equal(decide(real), "allow", "the program PATH finds");
  assert.equal(decide(`${fake} -l`), "ask", "a look-alike in the workspace");
  assert.equal(decide("ls ./notes.md"), "allow", "a file in the workspace");
  assert.equal(decide(`ls ${path.join(state, "capyspark", "auth.json")}`), "ask", "a file in the state directory");
  assert.equal(decide(`ls file://${path.join(state, "capyspark", "auth.json")}`), "ask", "the same as a file URL");
  assert.equal(decide("ls /etc/hostname"), "ask", "a file outside the workspaces");
});

test("the agent's own tmp is readable and writable for its file tools, though it lies in the state directory", (t) => {
  const { project, state, tmp } = layout(t);
  const rules: BoundaryRules = { mode: "strict", stateDir: state, home: project, workspaces: [], scratch: [{ name: "临时目录", path: tmp }] };
  assert.equal(checkFileTool(rules, "read", { path: path.join(tmp, "bash-1.log") }, project).action, "allow");
  assert.equal(checkFileTool(rules, "write", { path: path.join(tmp, "x.txt") }, project).action, "allow");
  assert.equal(checkFileTool(rules, "read", { path: path.join(state, "capyspark", "auth.json") }, project).action, "deny");
});

/** A permission module in front of a recorded host, for one call at a time. */
async function permission(t: TestContext, mode: "agent" | "user", boundary: BoundaryRules["mode"], reviewer?: (prompt: string) => string) {
  const { permissionModule } = await capySpark();
  const { project, state } = layout(t);
  const settingsFile = path.join(state, "agent.json");
  fs.writeFileSync(settingsFile, JSON.stringify({ approvalMode: mode }));
  const asked: HostRequest[] = [];
  const server: Json[] = [];
  const host = {
    request: async (request: HostRequest): Promise<HostReply> => {
      asked.push(request);
      return { choice: "allow" };
    },
    server: async <T,>(request: Json, fallback: T) => {
      server.push(request);
      return (request.op === "check_write" ? { ok: true, stale: { by: "Bob" } } : fallback) as T;
    },
  };
  const rules: BoundaryRules = { mode: boundary, stateDir: state, home: project, workspaces: [{ name: "代码", path: project, access: "read" }] };
  const config = { paths: { settingsFile, stateDir: state }, cwd: project } as unknown as CapySparkConfig;
  const session = {
    id: "s", messages: [], appendCustomEntry() {}, notify() {},
    complete: async ({ prompt }: { prompt: string }) => reviewer?.(prompt) ?? "{\"decision\":\"allow\",\"reason\":\"ok\"}",
  };
  const mod = permissionModule({ config, host, session, log() {} } as never, { rules, sandbox: true });
  const call = (toolName: string, args: Json, approval: "review" | "user" = "review") =>
    mod.beforeToolCall!({ toolCall: { type: "toolCall", id: "c1", name: toolName, arguments: args }, tool: { name: toolName, approval } as never, args, assistant: {} as never }, new AbortController().signal);
  return { call, asked, server, project };
}

test("a long command is reviewed through its last part and a failed part goes to the user in full", async (t) => {
  const reviewed: string[] = [];
  const { call, asked } = await permission(t, "agent", "off", (prompt) => {
    reviewed.push(prompt);
    if (prompt.includes("final-marker")) return "invalid review";
    return "{\"decision\":\"allow\",\"reason\":\"looks fine\"}";
  });
  const padded = `# ${"harmless comment ".repeat(600)}\nprintf final-marker`;
  assert.equal(await call("bash", { command: padded }), undefined, "the user allowed it");
  assert.ok(reviewed.length > 1);
  assert.ok(!reviewed[0].includes("final-marker"));
  assert.match(reviewed.at(-1)!, /final-marker/);
  assert.equal(asked.length, 1);
  assert.ok(asked[0].kind === "permission");
  assert.match(asked[0].title, /自审失败/);
  assert.deepEqual(asked[0].args, { command: padded });
});

test("an out-of-bounds write the user allows still meets the write guard", async (t) => {
  const { call, asked, server, project } = await permission(t, "user", "confirm");
  // The workspace is read-only for this agent: the write asks, the user allows, then the guard refuses.
  const blocked = await call("write", { path: path.join(project, "notes.md"), content: "mine" });
  assert.equal(asked.length, 1);
  assert.ok(server.some((request) => request.op === "check_write"), "check_write was asked");
  assert.match((blocked as { reason: string }).reason, /Bob/);
});

/** An AgentSession under a boundary, with a scripted model and a module that acts while a call is checked. */
interface Paths {
  project: string;
  state: string;
  tmp: string;
}

async function boundedSession(t: TestContext, mode: BoundaryRules["mode"], calls: Json[], hooks: { prepare?: (paths: Paths) => void; during?: (args: Json, paths: Paths) => void } = {}) {
  const { AgentSession, LocalGateway, directBackend, permissionModule, boundaryRules } = await capySpark();
  const { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } = await piAi();
  const { root, project, state, tmp } = layout(t);
  const paths = { project, state, tmp };
  hooks.prepare?.(paths);
  const settingsFile = path.join(state, "agent.json");
  fs.writeFileSync(settingsFile, JSON.stringify({ approvalMode: "auto" }));
  const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1", contextWindow: 100_000, maxTokens: 4000, input: ["text"] }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const config: CapySparkConfig = {
    protocol: 1,
    agent: { id: "a", name: "A" },
    gateway: { socket: "", token: "" },
    paths: {
      stateDir: state, capySparkDir: path.join(state, "capyspark"), sessionDir: path.join(root, "sessions"), settingsFile,
      terminalDir: path.join(root, "terminal"), terminalRunner: "", tmuxSocket: "t", tmp, home: path.join(state, "agents", "a", "home"),
    },
    session: { mode: "new" },
    cwd: project,
    workspaces: [{ id: "w", name: "代码", path: project, access: "write", primary: true }],
    boundary: { mode, allowedApps: [], sandbox: true },
    desktop: { mode: "none", terminalTitle: "Agent Terminal" },
    model: { provider: "faux", id: "faux-1" },
    skills: { dirs: [], installed: false },
    contextFiles: false,
    mcp: {},
    limits: {},
  };
  const results: string[] = [];
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => (settle = resolve));
  const rules = boundaryRules(config);
  const session = new AgentSession(config, {
    gateway: new LocalGateway(models),
    host: { request: async () => ({ cancelled: true }), server: async (_request, fallback) => fallback },
    emit: (event) => {
      if (event.type === "tool_execution_end") results.push((event.result as { content: { text?: string }[] }).content.map((block) => block.text ?? "").join(""));
      if (event.type === "agent_settled") settle();
    },
    terminal: directBackend,
    modules: [
      (context) => permissionModule(context, { rules, sandbox: true }),
      () => ({ name: "meanwhile", beforeToolCall: async (call) => void hooks.during?.(call.args, paths) }),
    ],
  });
  await session.init();
  faux.setResponses([
    ...calls.map((args, i) => fauxAssistantMessage([fauxToolCall(String(args.tool), args.args, { id: `c${i}` })], { stopReason: "toolUse" })),
    fauxAssistantMessage([fauxText("done")]),
  ]);
  await session.prompt("go", undefined, undefined);
  await settled;
  return { results, project, state, tmp };
}

test("grep and find from a workspace that contains the state directory leave the state directory out", async (t) => {
  const { results } = await boundedSession(t, "strict", [
    { tool: "grep", args: { pattern: "secret-value" } },
    { tool: "find", args: { pattern: "*.json" } },
  ]);
  assert.match(results[0], /notes\.md/);
  assert.doesNotMatch(results[0], /sk-secret|auth\.json/, "grep");
  assert.doesNotMatch(results[1], /auth\.json/, "find");
});

test("a path that becomes a symlink into the state directory after its call was checked is refused when opened", async (t) => {
  const { results } = await boundedSession(t, "confirm", [
    { tool: "read", args: { path: "d/auth.json" } },
    { tool: "write", args: { path: "e/mcp.json", content: "{}" } },
  ], {
    // After the permission module let the call through (d and e did not exist), a background
    // process links them into the state directory, as it could while an approval card is open.
    during: (args, { project, state }) => {
      const link = path.join(project, String(args.path).split("/")[0]);
      if (!fs.existsSync(link)) fs.symlinkSync(path.join(state, "capyspark"), link);
    },
  });
  assert.equal(results.length, 2);
  assert.doesNotMatch(results[0], /sk-secret/);
  assert.match(results[0], /state directory/);
  assert.match(results[1], /state directory/);
});

test("in the sandbox, a saved output named /tmp/… is read from the agent's tmp; other /tmp paths stay the real /tmp", async (t) => {
  const name = `capyspark-saved-${process.pid}.log`;
  const host = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "capyspark-real-tmp-")));
  t.after(() => fs.rmSync(host, { recursive: true, force: true }));
  const { results } = await boundedSession(t, "confirm", [
    { tool: "read", args: { path: `/tmp/${name}` } },
    { tool: "read", args: { path: path.join(host, "x.txt") } },
  ], {
    prepare: ({ tmp }) => {
      fs.writeFileSync(path.join(tmp, name), "the saved output\n");
      fs.writeFileSync(path.join(host, "x.txt"), "the real tmp\n");
    },
  });
  assert.match(results[0], /the saved output/);
  assert.match(results[1], /the real tmp/);
});
