/**
 * The project was called anywhere before it became CapyDesk: what an
 * existing installation keeps (lib/system/env.ts, migrateStateDir in
 * lib/desktop/config.ts, lib/system/legacy-terminals.ts and the old names
 * still read in approval-shared.ts).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { isReviewEntryType, REVIEW_ENTRY_TYPE } from "../lib/agent/approval-shared";
import { migrateStateDir, resolveStateDir } from "../lib/desktop/config";
import { deleteEnvSetting, envSetting } from "../lib/system/env";
import { stopLegacyTerminals } from "../lib/system/legacy-terminals";

function temp(t: TestContext): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "capydesk-rename-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Run with no state directory configured, in `cwd`. */
function inDirectory(t: TestContext, cwd: string) {
  const saved = { CAPYDESK_STATE_DIR: process.env.CAPYDESK_STATE_DIR, ANYWHERE_STATE_DIR: process.env.ANYWHERE_STATE_DIR };
  const previous = process.cwd();
  deleteEnvSetting("STATE_DIR");
  process.chdir(cwd);
  t.after(() => {
    process.chdir(previous);
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

test("CAPYDESK_ variables, and the ANYWHERE_ ones from before", () => {
  assert.equal(envSetting("DISPLAY", {}), undefined);
  assert.equal(envSetting("DISPLAY", { ANYWHERE_DISPLAY: ":5" }), ":5");
  assert.equal(envSetting("DISPLAY", { CAPYDESK_DISPLAY: ":7", ANYWHERE_DISPLAY: ":5" }), ":7", "the new name wins");
  assert.equal(envSetting("DISPLAY", { CAPYDESK_DISPLAY: "", ANYWHERE_DISPLAY: ":5" }), "", "set to empty counts as set");
  const env: Record<string, string | undefined> = { CAPYDESK_SANDBOX: "off", ANYWHERE_SANDBOX: "off", OTHER: "1" };
  deleteEnvSetting("SANDBOX", env);
  assert.deepEqual(env, { OTHER: "1" });
});

test(".anywhere/ moves to .capydesk/ once, and a link with the old name stays", (t) => {
  const cwd = temp(t);
  inDirectory(t, cwd);
  assert.equal(resolveStateDir(), path.join(cwd, ".capydesk"), "a new installation");
  assert.equal(migrateStateDir(cwd), null, "nothing to move");

  fs.mkdirSync(path.join(cwd, ".anywhere", "capyspark"), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".anywhere", "capyspark", "auth.json"), "{}");
  assert.equal(resolveStateDir(), path.join(cwd, ".anywhere"), "not moved yet: the old directory is still used");

  assert.equal(migrateStateDir(cwd), path.join(cwd, ".anywhere"));
  assert.ok(fs.lstatSync(path.join(cwd, ".capydesk")).isDirectory());
  assert.ok(fs.lstatSync(path.join(cwd, ".anywhere")).isSymbolicLink());
  assert.equal(fs.readlinkSync(path.join(cwd, ".anywhere")), ".capydesk");
  assert.equal(fs.readFileSync(path.join(cwd, ".anywhere", "capyspark", "auth.json"), "utf8"), "{}", "old paths still resolve");
  assert.equal(resolveStateDir(), path.join(cwd, ".capydesk"));
  assert.equal(migrateStateDir(cwd), null, "only once");
});

test("a configured state directory is never moved", (t) => {
  const cwd = temp(t);
  inDirectory(t, cwd);
  fs.mkdirSync(path.join(cwd, ".anywhere"));
  process.env.ANYWHERE_STATE_DIR = path.join(cwd, ".anywhere");
  assert.equal(resolveStateDir(), path.join(cwd, ".anywhere"));
  assert.equal(migrateStateDir(cwd), null);
  assert.ok(fs.lstatSync(path.join(cwd, ".anywhere")).isDirectory());
});

test("the old Agent Terminals' tmux servers are found by their socket names", (t) => {
  const dir = temp(t);
  const sockets = path.join(dir, `tmux-${process.getuid?.()}`);
  fs.mkdirSync(sockets);
  for (const name of ["anywhere-agent", "anywhere-agent-researcher", "anywhere-agent-g-team-a", "capydesk-agent", "default", "anywhere-agents"]) {
    fs.writeFileSync(path.join(sockets, name), "");
  }
  const saved = process.env.TMUX_TMPDIR;
  process.env.TMUX_TMPDIR = dir;
  t.after(() => {
    if (saved === undefined) delete process.env.TMUX_TMPDIR;
    else process.env.TMUX_TMPDIR = saved;
  });
  assert.deepEqual(stopLegacyTerminals().sort(), ["anywhere-agent", "anywhere-agent-g-team-a", "anywhere-agent-researcher"]);
});

test("approval decisions recorded before the rename still count as reviews", () => {
  assert.ok(isReviewEntryType(REVIEW_ENTRY_TYPE));
  assert.ok(isReviewEntryType("anywhere-review"));
  assert.ok(!isReviewEntryType("anywhere-group"));
});
