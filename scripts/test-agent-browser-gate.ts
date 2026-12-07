/**
 * Agents using browser-harness through the browser gate (docs/browser-gate-design.md,
 * "由 CapyDesk 管理"): the profile setting and what it changes.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { browserMode, needsRestart, normalizeProfile, type AgentProfile } from "../lib/agent/agent-config";
import { agentPaths, BROWSER_HARNESS_SKILL, buildCapySparkConfig, builtinSkillsDir } from "../lib/agent/profile";
import { AgentRegistry } from "../lib/agent/registry";
import type { GroupProfile } from "../lib/group/group-config";
import type { TaskProfile } from "../lib/tasks/task-config";

const GiB = 1024 ** 3;
const STATE = "/srv/capydesk/.capydesk";

function tempState(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "capydesk-gate-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function config(profile: AgentProfile) {
  return buildCapySparkConfig({
    profile,
    paths: agentPaths(STATE, profile.id),
    stateDir: STATE,
    capySparkDir: `${STATE}/capyspark`,
    skillsDir: `${STATE}/skills`,
    cwd: "/home/user",
    workspaces: [],
    sandbox: true,
    gateway: { socket: "/run/gateway.sock", token: "t" },
    terminalRunner: "/srv/capydesk/capyspark/terminal-runner.sh",
  });
}

test("browser-harness needs a workspace boundary and is not for the default agent", () => {
  assert.deepEqual(normalizeProfile({ name: "a", boundary: "confirm", browser: { mode: "harness" } }, "agent-a").browser, { mode: "harness" });
  assert.deepEqual(normalizeProfile({ name: "a", boundary: "strict", browser: { mode: "harness" } }, "agent-a").browser, { mode: "harness" });
  // The built-in tools are the default and not stored.
  assert.equal(normalizeProfile({ name: "a", browser: { mode: "tools" } }, "agent-a").browser, undefined);
  assert.equal(normalizeProfile({ name: "a", browser: null }, "agent-a").browser, undefined);
  assert.throws(() => normalizeProfile({ name: "a", browser: { mode: "harness" } }, "agent-a"), /先给 agent 打开工作区边界/);
  assert.throws(() => normalizeProfile({ name: "a", boundary: "off", browser: { mode: "harness" } }, "agent-a"), /先给 agent 打开工作区边界/);
  assert.throws(() => normalizeProfile({ name: "默认", boundary: "confirm", browser: { mode: "harness" } }, "main"), /默认 agent 不能使用 browser-harness/);
  for (const browser of [{ mode: "cdp" }, "harness", [], { mode: 1 }]) {
    assert.throws(() => normalizeProfile({ name: "a", boundary: "confirm", browser }, "agent-a"), /浏览器设置无效/, JSON.stringify(browser));
  }
  assert.equal(browserMode({ id: "a", name: "a" }), "tools");
});

test("switching the browser restarts the agent", () => {
  const base: AgentProfile = { id: "a", name: "a", boundary: "confirm" };
  assert.ok(needsRestart(base, { ...base, browser: { mode: "harness" } }));
  assert.ok(needsRestart({ ...base, browser: { mode: "harness" } }, base));
  assert.ok(!needsRestart({ ...base, browser: { mode: "harness" } }, { ...base, browser: { mode: "harness" }, name: "b" }));
});

test("with browser-harness CapySpark drops its browser tools and loads the built-in skill", () => {
  const plain = config({ id: "dev", name: "dev", boundary: "confirm", skills: ["pdf-tools"] });
  assert.equal(plain.browser, undefined);
  assert.deepEqual(plain.skills.dirs, [`${STATE}/skills/pdf-tools`]);

  const harness = config({ id: "dev", name: "dev", boundary: "confirm", skills: ["pdf-tools"], browser: { mode: "harness" } });
  assert.deepEqual(harness.browser, { mode: "harness" });
  const skill = path.join(builtinSkillsDir(), BROWSER_HARNESS_SKILL);
  assert.deepEqual(harness.skills.dirs, [`${STATE}/skills/pdf-tools`, skill]);
  // The skill ships with the code; its name is the directory's.
  const text = fs.readFileSync(path.join(skill, "SKILL.md"), "utf8");
  assert.match(text, /^---\nname: browser-harness\ndescription: .+\n---\n/);
  assert.match(text, /\bbh <<'PY'/);
});

test("group members and task runs use the browser tools: their instances drop the setting", (t) => {
  const dir = tempState(t);
  const registry = new AgentRegistry({ stateDir: dir, homePath: dir, workspaceRoots: [dir], limits: { total: 2 * GiB, maxRunningAgents: 3, maxDesktops: 0 } });
  t.after(() => registry.shutdown());
  const agent: AgentProfile = { id: "agent-a", name: "a", boundary: "confirm", browser: { mode: "harness" }, desktop: { mode: "none" } };
  const internals = registry as unknown as {
    instanceProfile(agent: AgentProfile, group: GroupProfile): AgentProfile;
    taskInstanceProfile(agent: AgentProfile, task: TaskProfile, board: boolean): AgentProfile;
  };
  const group = { id: "0a1b2c3d", name: "g", members: ["agent-a"], replyMode: "host", host: "agent-a", limits: { perRound: 6, depth: 4 } } as unknown as GroupProfile;
  const member = internals.instanceProfile(agent, group);
  assert.equal(member.browser, undefined);
  assert.equal(member.boundary, "confirm");
  const task = { id: "0123abcd", name: "t", agentId: "agent-a", prompt: "p", trigger: { kind: "manual" } } as unknown as TaskProfile;
  assert.equal(internals.taskInstanceProfile(agent, task, false).browser, undefined);
  assert.deepEqual(agent.browser, { mode: "harness" }, "the agent's own profile is unchanged");
});
