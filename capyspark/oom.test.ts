import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { AGENT_OOM_SCORE_ADJ, preferOomKill } from "./oom";

test("a CapySpark process raises its OOM score adjustment, never lowers it; only on Linux", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "capyspark-oom-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "oom_score_adj");
  fs.writeFileSync(file, "0\n");
  assert.equal(preferOomKill(AGENT_OOM_SCORE_ADJ, file, "darwin"), false);
  assert.equal(fs.readFileSync(file, "utf8"), "0\n", "other systems have no such file");
  assert.equal(preferOomKill(AGENT_OOM_SCORE_ADJ, file, "linux"), true);
  assert.equal(fs.readFileSync(file, "utf8"), String(AGENT_OOM_SCORE_ADJ));
  fs.writeFileSync(file, "900\n");
  assert.equal(preferOomKill(AGENT_OOM_SCORE_ADJ, file, "linux"), true);
  assert.equal(fs.readFileSync(file, "utf8"), "900\n", "a higher value set by the parent stays");
  assert.equal(preferOomKill(AGENT_OOM_SCORE_ADJ, path.join(dir, "missing", "file"), "linux"), false);
});

test("the real file: a process ends at least at the agents' value", { skip: process.platform !== "linux" && "Linux only" }, () => {
  // In a child, so the test runner keeps its own adjustment.
  const script = `import(${JSON.stringify(new URL("./oom.ts", import.meta.url).href)}).then(({ preferOomKill }) => { preferOomKill(); process.stdout.write(require("node:fs").readFileSync("/proc/self/oom_score_adj", "utf8")); })`;
  const out = execFileSync(process.execPath, ["--import", "tsx", "-e", script], { encoding: "utf8" });
  assert.ok(Number(out.trim()) >= AGENT_OOM_SCORE_ADJ, out);
});
