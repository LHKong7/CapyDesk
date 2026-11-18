import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  agentPaths,
  buildPiArgs,
  defaultAgentProfile,
  isAgentId,
  terminalTitle,
  type AgentProfile,
} from "../lib/agent/profile";
import { agentSettingsPath, readAgentSettings, writeAgentSettings } from "../lib/agent/settings";
import { desktopStateDir } from "../lib/desktop/config";
import { isKnownDesktopId } from "../lib/desktop/pool";
import { requestedDesktop } from "../lib/desktop/vnc-proxy";

const STATE = "/srv/anywhere/.anywhere";
const EXT = "/srv/anywhere/agent/extension.ts";
const SKILLS = `${STATE}/skills`;

function args(profile: AgentProfile, sessionFile?: string) {
  return buildPiArgs({ extensionPath: EXT, profile, paths: agentPaths(STATE, profile.id), skillsDir: SKILLS, sessionFile });
}

test("the default agent keeps every pre-existing location", () => {
  assert.deepEqual(agentPaths(STATE), {
    id: "main",
    settingsFile: `${STATE}/agent.json`,
    sessionDir: undefined,
    instructionsFile: `${STATE}/agents/main/instructions.md`,
    terminalDir: `${STATE}/agent-terminal`,
    tmuxSocket: "anywhere-agent",
  });
  assert.equal(agentSettingsPath(STATE), `${STATE}/agent.json`);
  assert.equal(terminalTitle("main", "anything"), "Agent Terminal");
});

test("the default agent starts pi with exactly the arguments used before profiles", () => {
  const profile = defaultAgentProfile();
  assert.deepEqual(args(profile), ["-e", EXT, "--no-approve", "--continue"]);
  assert.deepEqual(args(profile, "/s/1.jsonl"), ["-e", EXT, "--no-approve", "--session", "/s/1.jsonl"]);
});

test("other agents get their own settings, sessions, terminal and tmux socket", () => {
  const paths = agentPaths(STATE, "researcher");
  assert.deepEqual(paths, {
    id: "researcher",
    settingsFile: `${STATE}/agents/researcher/agent.json`,
    sessionDir: `${STATE}/agents/researcher/sessions`,
    instructionsFile: `${STATE}/agents/researcher/instructions.md`,
    terminalDir: `${STATE}/agents/researcher/agent-terminal`,
    tmuxSocket: "anywhere-agent-researcher",
  });
  assert.deepEqual(args({ id: "researcher", name: "研究员" }), [
    "-e", EXT, "--no-approve", "--session-dir", paths.sessionDir, "--continue",
  ]);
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

test("instructions are appended or replace pi's base prompt, read from the instructions file", () => {
  const file = agentPaths(STATE, "dev").instructionsFile;
  const append = args({ id: "dev", name: "dev", instructions: { mode: "append", text: "Be brief." } });
  assert.deepEqual(append.slice(3, 5), ["--append-system-prompt", file]);
  const replace = args({ id: "dev", name: "dev", instructions: { mode: "replace", text: "You are X." } });
  assert.deepEqual(replace.slice(3, 5), ["--system-prompt", file]);
  const blank = args({ id: "dev", name: "dev", instructions: { mode: "replace", text: "  \n" } });
  assert.ok(!blank.includes("--system-prompt") && !blank.includes("--append-system-prompt"));
});

test("tool presets map to --tools; full keeps pi's default selection", () => {
  const tools = (profile: Partial<AgentProfile>) => {
    const list = args({ id: "dev", name: "dev", ...profile });
    const index = list.indexOf("--tools");
    return index === -1 ? null : list[index + 1];
  };
  assert.equal(tools({ tools: { preset: "full" } }), null);
  assert.equal(tools({ tools: { preset: "terminal" } }), "read,bash,edit,write");
  assert.equal(tools({ tools: { preset: "readonly" } }), "read,grep,find,ls,screenshot");
  assert.equal(tools({ tools: { custom: ["read", " bash ", "read", "mcp__docs__*"] } }), "read,bash,mcp__docs__*");
  assert.throws(() => tools({ tools: { custom: [] } }));
  assert.throws(() => tools({ tools: { custom: ["+write"] } }));
  assert.throws(() => tools({ tools: { custom: ["read,write"] } }));
});

test("skills load from the library; discovery is off only when installed skills are excluded", () => {
  const selected = args({ id: "dev", name: "dev", skills: ["pdf-tools", "web-search", "pdf-tools"], installedSkills: false });
  assert.deepEqual(selected.slice(3, 8), [
    "--no-skills", "--skill", `${SKILLS}/pdf-tools`, "--skill", `${SKILLS}/web-search`,
  ]);
  const withInstalled = args({ id: "dev", name: "dev", skills: ["pdf-tools"] });
  assert.ok(!withInstalled.includes("--no-skills"));
  assert.ok(withInstalled.includes(`${SKILLS}/pdf-tools`));
  for (const name of ["../x", "PDF", "a--b", "-a", "a".repeat(65)]) {
    assert.throws(() => args({ id: "dev", name: "dev", skills: [name] }), name);
  }
});

test("thinking level and context files", () => {
  const list = args({ id: "dev", name: "dev", thinking: "high", contextFiles: false });
  assert.deepEqual(list.slice(3, 6), ["--thinking", "high", "--no-context-files"]);
  assert.throws(() => args({ id: "dev", name: "dev", thinking: "extreme" as never }));
});

test("settings are per file and keep fields they don't manage", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-agent-settings-"));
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-desktop-ids-"));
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
