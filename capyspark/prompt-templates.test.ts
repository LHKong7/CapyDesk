/**
 * Prompt templates against pi's own code: pi does not export it, so its
 * compiled file is imported by path and the same inputs go through both.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import { expandPromptTemplate, loadPromptTemplates, parseCommandArgs, substituteArgs } from "./prompt-templates";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const piTemplates = async (): Promise<Json> => import(pathToFileURL(path.join(
  import.meta.dirname, "..", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "core", "prompt-templates.js",
)).href);

function temp(t: TestContext) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "capyspark-templates-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const ARGS = [
  "", "a b c", "  spaced   out  ", `"quoted arg" plain`, `'single quoted' "double"`, `say \\"hi\\"`, `"say \\"hi\\""`,
  `don't stop`, `"unclosed quote here`, `''`, `"" x`, `a "b c" 'd e' f`, "tabs\tand\nnewlines", `"a"b`,
];
const TEMPLATES = [
  "Hello $1 and $2", "All: $@ | $ARGUMENTS", "${1:-nobody} ${2:-}", "${@:-empty}", "${ARGUMENTS:-none}",
  "${@:2}", "${@:2:1}", "${@:0}", "$10 $1$2", "no placeholders", "$@$@", "${3:-third} $3",
];

test("arguments are split and put in exactly as pi does it", async () => {
  const pi = await piTemplates();
  for (const input of ARGS) {
    const args = parseCommandArgs(input);
    assert.deepEqual(args, pi.parseCommandArgs(input), `parse ${JSON.stringify(input)}`);
    for (const template of TEMPLATES) assert.equal(substituteArgs(template, args), pi.substituteArgs(template, args), `${template} with ${JSON.stringify(input)}`);
  }
});

test("templates load from <capySparkDir>/prompts and expand as pi's do; a project's .pi/prompts are not read", async (t) => {
  const pi = await piTemplates();
  const dir = temp(t);
  const capySparkDir = path.join(dir, "capyspark");
  const project = path.join(dir, "project");
  fs.mkdirSync(path.join(capySparkDir, "prompts"), { recursive: true });
  fs.mkdirSync(path.join(project, ".pi", "prompts"), { recursive: true });
  fs.writeFileSync(path.join(capySparkDir, "prompts", "review.md"), "---\ndescription: Review a file\nargument-hint: <file>\n---\nReview $1 carefully. Notes: ${@:2}");
  fs.writeFileSync(path.join(capySparkDir, "prompts", "plain.md"), "Just say hello to ${1:-everyone}.\n");
  fs.writeFileSync(path.join(capySparkDir, "prompts", "skip.txt"), "not a template");
  fs.writeFileSync(path.join(project, ".pi", "prompts", "deploy.md"), "Deploy $@ now.");

  const templates = loadPromptTemplates(capySparkDir);
  assert.deepEqual(templates.map((template) => template.name).sort(), ["plain", "review"]);
  assert.equal(templates.find((template) => template.name === "review")?.description, "Review a file");
  assert.equal(templates.find((template) => template.name === "review")?.argumentHint, "<file>");

  // pi as CapyDesk ran it: the user's templates, not the project's (--no-approve).
  const piLoaded = pi.loadPromptTemplates({ cwd: project, agentDir: capySparkDir, promptPaths: [], includeDefaults: true }).templates
    .filter((template: Json) => !String(template.filePath).startsWith(project));
  for (const text of ["/review a.ts be strict", "/plain", "/plain Ann", "/deploy web api", "/unknown x", "not a command", "/review"]) {
    assert.equal(expandPromptTemplate(text, templates), pi.expandPromptTemplate(text, piLoaded), text);
  }
});
