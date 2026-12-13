import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { needsRestart, normalizeProfile } from "../lib/agent/agent-config";
import {
  agentPaths,
  buildCapySparkConfig,
  defaultAgentProfile,
  isAgentId,
  terminalTitle,
  type AgentProfile,
  type CapySparkLaunch,
} from "../lib/agent/profile";
import { agentSettingsPath, readAgentSettings, writeAgentSettings } from "../lib/agent/settings";
import { desktopStateDir } from "../lib/desktop/config";
import { isKnownDesktopId } from "../lib/desktop/pool";
import { requestedDesktop } from "../lib/desktop/vnc-proxy";

const STATE = "/srv/capydesk/.capydesk";
const CAPYSPARK = `${STATE}/capyspark`;
const SKILLS = `${STATE}/skills`;
const CWD = "/home/user";

/** The configuration CapySpark gets for this profile, as the bridge builds it. */
function config(profile: AgentProfile, sessionFile?: string, options: Pick<CapySparkLaunch, "group" | "selfTest"> = {}) {
  return buildCapySparkConfig({
    profile,
    paths: agentPaths(STATE, profile.id),
    stateDir: STATE,
    capySparkDir: CAPYSPARK,
    skillsDir: SKILLS,
    cwd: CWD,
    workspaces: [],
    sandbox: true,
    sessionFile,
    gateway: { socket: "/run/gateway.sock", token: "t" },
    terminalRunner: "/srv/capydesk/capyspark/terminal-runner.sh",
    ...options,
  });
}

test("the default agent keeps every pre-existing location", () => {
  assert.deepEqual(agentPaths(STATE), {
    id: "main",
    settingsFile: `${STATE}/agent.json`,
    sessionDir: undefined,
    instructionsFile: `${STATE}/agents/main/instructions.md`,
    terminalDir: `${STATE}/agent-terminal`,
    tmuxSocket: "capydesk-agent",
  });
  assert.equal(agentSettingsPath(STATE), `${STATE}/agent.json`);
  assert.equal(terminalTitle("main", "anything"), "Agent Terminal");
});

test("the default agent continues its sessions where pi kept them, with every default", () => {
  const main = config(defaultAgentProfile());
  // pi's layout: <capySparkDir>/sessions/--<cwd>--, so the conversations pi wrote continue.
  assert.equal(main.paths.sessionDir, `${CAPYSPARK}/sessions/--home-user--`);
  assert.deepEqual(main.session, { mode: "continue" });
  assert.deepEqual(config(defaultAgentProfile(), "/s/1.jsonl").session, { mode: "open", file: "/s/1.jsonl" });
  assert.equal(main.paths.settingsFile, `${STATE}/agent.json`);
  assert.equal(main.paths.terminalDir, `${STATE}/agent-terminal`);
  assert.equal(main.paths.tmuxSocket, "capydesk-agent");
  assert.equal(main.desktop.terminalTitle, "Agent Terminal");
  assert.equal(main.desktop.mode, "shared");
  assert.deepEqual(main.boundary, { mode: "off", allowedApps: [], sandbox: false });
  assert.deepEqual(main.skills, { dirs: [], installed: true });
  assert.equal(main.contextFiles, true);
  for (const key of ["instructions", "tools", "thinking"] as const) assert.equal(main[key], undefined, key);
  assert.deepEqual(main.mcp, {});
  assert.deepEqual(main.limits, {});
});

test("other agents get their own settings, sessions, terminal and tmux socket", () => {
  const paths = agentPaths(STATE, "researcher");
  assert.deepEqual(paths, {
    id: "researcher",
    settingsFile: `${STATE}/agents/researcher/agent.json`,
    sessionDir: `${STATE}/agents/researcher/sessions`,
    instructionsFile: `${STATE}/agents/researcher/instructions.md`,
    terminalDir: `${STATE}/agents/researcher/agent-terminal`,
    tmuxSocket: "capydesk-agent-researcher",
  });
  const researcher = config({ id: "researcher", name: "研究员", boundary: "confirm" });
  assert.equal(researcher.paths.sessionDir, paths.sessionDir);
  assert.equal(researcher.paths.tmp, `${STATE}/agents/researcher/tmp`);
  assert.equal(researcher.paths.home, `${STATE}/agents/researcher/home`);
  assert.deepEqual(researcher.boundary, { mode: "confirm", allowedApps: [], sandbox: true });
  assert.equal(terminalTitle("researcher", "研究员"), "Agent Terminal · 研究员");
  assert.equal(terminalTitle("researcher", "\x1b]0;evil\x07"), "Agent Terminal · ]0;evil");
  assert.equal(terminalTitle("researcher", ""), "Agent Terminal · researcher");
});

test("agent ids are safe directory and socket names", () => {
  for (const id of ["main", "a", "web-researcher", "agent2", "a".repeat(40)]) assert.ok(isAgentId(id), id);
  for (const id of ["", "-a", "a-", "A", "a_b", "../x", "a/b", "a.b", "a".repeat(41)]) {
    assert.ok(!isAgentId(id), id);
    assert.throws(() => agentPaths(STATE, id));
  }
});

test("instructions are appended to or replace the base prompt; blank ones are none", () => {
  assert.deepEqual(config({ id: "dev", name: "dev", instructions: { mode: "append", text: " Be brief. " } }).instructions, { mode: "append", text: "Be brief." });
  assert.deepEqual(config({ id: "dev", name: "dev", instructions: { mode: "replace", text: "You are X." } }).instructions, { mode: "replace", text: "You are X." });
  assert.equal(config({ id: "dev", name: "dev", instructions: { mode: "replace", text: "  \n" } }).instructions, undefined);
});

test("tool presets: what CapySpark gives the model for each (pi's --tools rules)", async () => {
  const { selectTools } = await import("../capyspark/session");
  const all = ["read", "bash", "edit", "write", "grep", "find", "ls", "screenshot", "click", "mcp__docs__search"].map((name) => ({ name }) as never);
  const names = (profile: Partial<AgentProfile>) => selectTools(all, config({ id: "dev", name: "dev", ...profile }).tools).map((tool) => (tool as { name: string }).name);
  assert.equal(names({ tools: { preset: "full" } }).length, all.length);
  assert.deepEqual(names({ tools: { preset: "terminal" } }), ["read", "bash", "edit", "write", "mcp__docs__search"]);
  assert.deepEqual(names({ tools: { preset: "readonly" } }), ["read", "grep", "find", "ls", "screenshot", "mcp__docs__search"]);
  assert.deepEqual(names({ tools: { custom: ["read", "mcp__docs__*"] } }), ["read", "mcp__docs__search"]);
});

test("sudo is opt-in, needs bash, and is omitted for task, group and test instances", async () => {
  const { selectTools } = await import("../capyspark/session");
  const name = "dev";
  const main = defaultAgentProfile();
  const disabled = normalizeProfile({ name, sudo: false }, "dev");
  assert.equal(disabled.sudo, undefined);
  assert.equal(config(main).sudo, undefined);
  assert.throws(() => normalizeProfile({ name, sudo: "true" }, "dev"), /sudo/);
  assert.throws(() => normalizeProfile({ name, sudo: true, tools: { preset: "readonly" } }, "dev"), /bash/);
  assert.throws(() => normalizeProfile({ name, sudo: true, tools: { custom: ["read", "sudo"] } }, "dev"), /bash/);

  const enabled = normalizeProfile({ name, sudo: true, tools: { custom: ["ba*"] } }, "dev");
  assert.equal(enabled.sudo, true);
  assert.equal(config(enabled).sudo, true);
  assert.equal(config({ ...main, sudo: true }).sudo, true);
  assert.equal(config({ ...enabled, tools: { preset: "readonly" } }).sudo, undefined);
  assert.equal(config({ ...enabled, id: "s-0123abcd" }).sudo, undefined);
  assert.equal(config(enabled, undefined, { group: { id: "group", name: "group" } }).sudo, undefined);
  assert.equal(config(enabled, undefined, { selfTest: true }).sudo, undefined);
  assert.equal(needsRestart(enabled, { ...enabled, sudo: false }), true);
  assert.equal(needsRestart(disabled, { ...disabled, sudo: false }), false);

  const available = ["read", "bash", "sudo"].map((name) => ({ name }) as never);
  const names = (tools: AgentProfile["tools"]) => selectTools(available, tools).map((tool) => tool.name);
  assert.deepEqual(names(enabled.tools), ["bash", "sudo"]);
  assert.deepEqual(names({ preset: "terminal" }), ["read", "bash", "sudo"]);
  assert.deepEqual(names({ preset: "readonly" }), ["read"]);
  assert.deepEqual(names({ custom: ["sudo"] }), []);
});

test("skills load from the library; installed ones only when not excluded", () => {
  const selected = config({ id: "dev", name: "dev", skills: ["pdf-tools", "web-search", "pdf-tools"], installedSkills: false });
  assert.deepEqual(selected.skills, { dirs: [`${SKILLS}/pdf-tools`, `${SKILLS}/web-search`], installed: false });
  assert.deepEqual(config({ id: "dev", name: "dev", skills: ["pdf-tools"] }).skills, { dirs: [`${SKILLS}/pdf-tools`], installed: true });
  for (const name of ["../x", "PDF", "a--b", "-a", "a".repeat(65)]) {
    assert.throws(() => config({ id: "dev", name: "dev", skills: [name] }), name);
  }
});

test("thinking level, context files, MCP servers and the turn limit", () => {
  const dev = config({ id: "dev", name: "dev", thinking: "high", contextFiles: false, mcp: { servers: ["docs"] }, limits: { maxTurnsPerRun: 30 } });
  assert.equal(dev.thinking, "high");
  assert.equal(dev.contextFiles, false);
  assert.deepEqual(dev.mcp, { servers: ["docs"] });
  assert.deepEqual(dev.limits, { maxTurnsPerRun: 30 });
  assert.throws(() => config({ id: "dev", name: "dev", thinking: "extreme" as never }));
});

test("settings are per file and keep fields they don't manage", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "capydesk-agent-settings-"));
  try {
    const file = path.join(dir, "agents", "dev", "agent.json");
    assert.deepEqual(readAgentSettings(file), { approvalMode: "user" });
    writeAgentSettings({ approvalMode: "auto" }, file);
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), name: "dev", skills: ["x"] }));
    writeAgentSettings({ model: { provider: "anthropic", id: "m" } }, file);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {
      approvalMode: "auto",
      name: "dev",
      skills: ["x"],
      model: { provider: "anthropic", id: "m" },
    });
    // Another agent's file is unaffected.
    assert.deepEqual(readAgentSettings(path.join(dir, "agent.json")), { approvalMode: "user" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("desktop ids: main keeps the state directory; dedicated desktops belong to agents", () => {
  assert.equal(desktopStateDir("main", STATE), STATE);
  assert.equal(desktopStateDir("d2", STATE), `${STATE}/desktops/d2`);
  assert.throws(() => desktopStateDir("../x", STATE));
  assert.ok(isKnownDesktopId("main", STATE));
  assert.ok(!isKnownDesktopId("d2", STATE)); // no such agent
  assert.ok(!isKnownDesktopId("../x", STATE));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "capydesk-desktop-ids-"));
  try {
    fs.mkdirSync(path.join(dir, "agents", "solo"), { recursive: true });
    fs.writeFileSync(path.join(dir, "agents", "solo", "agent.json"), JSON.stringify({ profile: { name: "Solo", desktop: { mode: "dedicated" } } }));
    fs.mkdirSync(path.join(dir, "agents", "shared"), { recursive: true });
    fs.writeFileSync(path.join(dir, "agents", "shared", "agent.json"), JSON.stringify({ profile: { name: "Shared" } }));
    assert.ok(isKnownDesktopId("solo", dir));
    assert.ok(!isKnownDesktopId("shared", dir));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(requestedDesktop("/websockify"), "main");
  assert.equal(requestedDesktop(undefined), "main");
  assert.equal(requestedDesktop("/websockify?desktop=main"), "main");
  assert.equal(requestedDesktop("/websockify?desktop=d2"), "d2");
  assert.equal(requestedDesktop("/websockify?desktop=..%2Fx"), null);
});
