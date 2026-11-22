/**
 * The CapySpark directory (docs/agent-runtime-design.md, "CapySpark 目录"): where it
 * is, and the one-time move of an earlier version's `<stateDir>/igor/` (or
 * `<stateDir>/pi/`) to `<stateDir>/capyspark/`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import { capySparkDir, migrateCapySparkDir } from "../lib/agent/settings";

const DIR_VARIABLES = ["CAPYDESK_CAPYSPARK_DIR", "ANYWHERE_CAPYSPARK_DIR", "ANYWHERE_IGOR_DIR", "ANYWHERE_PI_AGENT_DIR"] as const;
let previous: Record<string, string | undefined> = {};
let stateDir: string;

beforeEach(() => {
  previous = Object.fromEntries(DIR_VARIABLES.map((name) => [name, process.env[name]]));
  for (const name of DIR_VARIABLES) delete process.env[name];
  stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "capydesk-capyspark-dir-")));
});

afterEach(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
  for (const name of DIR_VARIABLES) {
    if (previous[name] === undefined) delete process.env[name];
    else process.env[name] = previous[name];
  }
});

function fillOldDir(name: string): void {
  const sessions = path.join(stateDir, name, "sessions", "--home--");
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(stateDir, name, "auth.json"), "{}");
  fs.writeFileSync(path.join(sessions, "s.jsonl"), "{}\n");
}

function assertMoved(from: string): void {
  assert.ok(fs.lstatSync(path.join(stateDir, "capyspark")).isDirectory());
  assert.equal(fs.readFileSync(path.join(stateDir, "capyspark", "sessions", "--home--", "s.jsonl"), "utf8"), "{}\n");
  assert.ok(fs.lstatSync(path.join(stateDir, from)).isSymbolicLink());
  assert.equal(fs.readlinkSync(path.join(stateDir, from)), "capyspark");
  assert.equal(fs.readFileSync(path.join(stateDir, from, "auth.json"), "utf8"), "{}");
}

test("the CapySpark directory is capyspark/ in the state directory unless configured", () => {
  assert.equal(capySparkDir(stateDir), path.join(stateDir, "capyspark"));
  process.env.ANYWHERE_PI_AGENT_DIR = path.join(stateDir, "oldest");
  assert.equal(capySparkDir(stateDir), path.join(stateDir, "oldest"));
  process.env.ANYWHERE_IGOR_DIR = path.join(stateDir, "old");
  assert.equal(capySparkDir(stateDir), path.join(stateDir, "old"));
  process.env.ANYWHERE_CAPYSPARK_DIR = path.join(stateDir, "anywhere");
  assert.equal(capySparkDir(stateDir), path.join(stateDir, "anywhere"), "the variable's name from before the rename to CapyDesk");
  process.env.CAPYDESK_CAPYSPARK_DIR = path.join(stateDir, "new");
  assert.equal(capySparkDir(stateDir), path.join(stateDir, "new"));
});

test("igor/ moves to capyspark/ once, with its sessions; igor and an older pi link keep working", () => {
  fillOldDir("igor");
  fs.symlinkSync("igor", path.join(stateDir, "pi"), "dir"); // what the move from pi to Igor left

  assert.equal(migrateCapySparkDir(stateDir), "igor");
  assertMoved("igor");
  assert.equal(fs.readlinkSync(path.join(stateDir, "pi")), "igor", "the older link is left alone");
  assert.equal(fs.readFileSync(path.join(stateDir, "pi", "sessions", "--home--", "s.jsonl"), "utf8"), "{}\n");

  assert.equal(migrateCapySparkDir(stateDir), null, "a second start changes nothing");
});

test("pi/ from before Igor moves straight to capyspark/", () => {
  fillOldDir("pi");
  assert.equal(migrateCapySparkDir(stateDir), "pi");
  assertMoved("pi");
  assert.ok(!fs.existsSync(path.join(stateDir, "igor")));
  assert.equal(migrateCapySparkDir(stateDir), null);
});

test("nothing moves when capyspark/ exists, no old directory is there, or the directory is configured", () => {
  assert.equal(migrateCapySparkDir(stateDir), null);
  assert.ok(!fs.existsSync(path.join(stateDir, "capyspark")));

  fs.mkdirSync(path.join(stateDir, "igor"));
  for (const name of DIR_VARIABLES) {
    process.env[name] = path.join(stateDir, "igor");
    assert.equal(migrateCapySparkDir(stateDir), null, name);
    delete process.env[name];
  }

  fs.mkdirSync(path.join(stateDir, "capyspark"));
  assert.equal(migrateCapySparkDir(stateDir), null);
  assert.ok(fs.lstatSync(path.join(stateDir, "igor")).isDirectory(), "igor/ stays as it was");
});
