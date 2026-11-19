/**
 * The Igor directory (docs/agent-runtime-design.md, "Igor 目录"): where it
 * is, and the one-time move of `<stateDir>/pi/` to `<stateDir>/igor/`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import { igorDir, migrateIgorDir, piAgentDir } from "../lib/agent/settings";

const DIR_VARIABLES = ["ANYWHERE_IGOR_DIR", "ANYWHERE_PI_AGENT_DIR"] as const;
let previous: Record<string, string | undefined> = {};
let stateDir: string;

beforeEach(() => {
  previous = Object.fromEntries(DIR_VARIABLES.map((name) => [name, process.env[name]]));
  for (const name of DIR_VARIABLES) delete process.env[name];
  stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-igor-dir-")));
});

afterEach(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
  for (const name of DIR_VARIABLES) {
    if (previous[name] === undefined) delete process.env[name];
    else process.env[name] = previous[name];
  }
});

test("the Igor directory is igor/ in the state directory unless configured", () => {
  assert.equal(igorDir(stateDir), path.join(stateDir, "igor"));
  assert.equal(piAgentDir(stateDir), igorDir(stateDir));
  process.env.ANYWHERE_PI_AGENT_DIR = path.join(stateDir, "old");
  assert.equal(igorDir(stateDir), path.join(stateDir, "old"));
  process.env.ANYWHERE_IGOR_DIR = path.join(stateDir, "new");
  assert.equal(igorDir(stateDir), path.join(stateDir, "new"));
});

test("pi/ moves to igor/ once, with its sessions, and leaves a link", () => {
  const sessions = path.join(stateDir, "pi", "sessions", "--home--");
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(stateDir, "pi", "auth.json"), "{}");
  fs.writeFileSync(path.join(sessions, "s.jsonl"), "{}\n");

  assert.equal(migrateIgorDir(stateDir), true);
  assert.ok(fs.lstatSync(path.join(stateDir, "igor")).isDirectory());
  assert.equal(fs.readFileSync(path.join(stateDir, "igor", "sessions", "--home--", "s.jsonl"), "utf8"), "{}\n");
  assert.ok(fs.lstatSync(path.join(stateDir, "pi")).isSymbolicLink());
  assert.equal(fs.readlinkSync(path.join(stateDir, "pi")), "igor");
  assert.equal(fs.readFileSync(path.join(stateDir, "pi", "auth.json"), "utf8"), "{}");

  assert.equal(migrateIgorDir(stateDir), false, "a second start changes nothing");
});

test("nothing moves when igor/ exists, pi/ is missing, or the directory is configured", () => {
  assert.equal(migrateIgorDir(stateDir), false);
  assert.ok(!fs.existsSync(path.join(stateDir, "igor")));

  fs.mkdirSync(path.join(stateDir, "pi"));
  process.env.ANYWHERE_PI_AGENT_DIR = path.join(stateDir, "pi");
  assert.equal(migrateIgorDir(stateDir), false);
  delete process.env.ANYWHERE_PI_AGENT_DIR;

  fs.mkdirSync(path.join(stateDir, "igor"));
  assert.equal(migrateIgorDir(stateDir), false);
  assert.ok(fs.lstatSync(path.join(stateDir, "pi")).isDirectory(), "pi/ stays as it was");
});
