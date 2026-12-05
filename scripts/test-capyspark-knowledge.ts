import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { guardMarkdown, knowledgeGuide, knowledgeModule } from "../capyspark/modules/knowledge";
import { boundaryRules, sandboxSpec } from "../capyspark/sandbox";
import type { CapySparkConfig } from "../lib/agent/capyspark-protocol";
import { parseMarkdown } from "../lib/knowledge/okf";
import { checkFileTool } from "../lib/workspace/boundary";
import { sandboxArgs } from "../lib/workspace/sandbox";
import type { ModuleContext } from "../capyspark/modules/types";
import { selectTools } from "../capyspark/tools/select";
import type { ToolDef } from "../capyspark/tools/types";
import type { KnowledgeToolRequest } from "../lib/agent/approval-shared";
import { describeTool } from "../lib/agent/tool-meta";
import type { LaunchKnowledge } from "../lib/knowledge/knowledge-config";

function base(t: TestContext, index: string): LaunchKnowledge {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "capyspark-kb-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "index.md"), index);
  return { id: "finance", name: "Finance (stored name)", path: dir, access: "read" };
}

function context(knowledge: LaunchKnowledge[], tools?: ModuleContext["config"]["tools"], answer?: (request: KnowledgeToolRequest) => unknown) {
  const requests: KnowledgeToolRequest[] = [];
  const host = {
    request: async () => ({}),
    server: async (request: KnowledgeToolRequest, fallback: unknown) => {
      requests.push(request);
      return answer ? answer(request) : fallback;
    },
  };
  return { requests, context: { config: { knowledge, tools }, host } as unknown as ModuleContext };
}

const run = (tool: ToolDef, args: Record<string, unknown>) =>
  tool.execute("call-1", args, { signal: new AbortController().signal } as never);

test("the prompt lists mounted knowledge bases by their root index.md's title and description, like skills", (t) => {
  const finance = base(t, "---\nokf_version: \"0.3\"\ntitle: Acme <finance>\ndescription: |\n  Revenue and margin.\n  Use it for finance questions.\n---\n");
  const guide = knowledgeGuide([finance, { id: "ops", name: "Ops", path: "/nonexistent", access: "read" }])!;
  assert.match(guide, /load it with knowledge_load/);
  assert.match(guide, /<available_knowledge>\n {2}<knowledge id="finance" access="read">\n {4}<title>Acme &lt;finance&gt;<\/title>\n {4}<description>Revenue and margin\. Use it for finance questions\.<\/description>/);
  assert.match(guide, /<knowledge id="ops" access="read">\n {4}<title>Ops<\/title>\n {2}<\/knowledge>/, "a base without a readable index.md uses its stored name");
  assert.equal(knowledgeGuide([]), null);
});

test("the module: no knowledge bases, no tools; tools only for agents whose selection has them", async (t) => {
  assert.equal(knowledgeModule(context([]).context), null);
  const finance = base(t, "---\ntitle: Finance\n---\n");
  const full = knowledgeModule(context([finance]).context)!;
  assert.deepEqual(full.tools!().map((tool) => tool.name), ["knowledge_load", "knowledge_search", "knowledge_read", "knowledge_compute"]);
  assert.ok(full.tools!().every((tool) => tool.access === "read"));
  assert.deepEqual(full.tools!().map((tool) => tool.approval), ["never", "never", "never", "review"], "running a computation is reviewed");
  assert.match(String((await full.promptSections!())["capydesk_knowledge"]), /<title>Finance<\/title>/);

  for (const preset of ["readonly", "terminal"] as const) {
    assert.deepEqual(selectTools(full.tools!(), { preset }).map((tool) => tool.name), ["knowledge_load", "knowledge_search", "knowledge_read", "knowledge_compute"], preset);
  }
  const without = knowledgeModule(context([finance], { custom: ["read", "bash"] }).context)!;
  assert.equal((await without.promptSections!())["capydesk_knowledge"], null, "not listed for an agent that can't load them");
  const kbParameter = (full.tools!()[0].parameters as { properties: { kb: { enum: string[] } } }).properties.kb;
  assert.deepEqual(kbParameter.enum, ["finance"]);
});

test("the tools ask the server and return its text; errors fail the call", async (t) => {
  const finance = base(t, "---\ntitle: Finance\n---\n");
  const { requests, context: ctx } = context([finance], undefined, (request) => (request.op === "kb_read" && request.concept === "missing"
    ? { ok: false, error: "No concept \"missing\" in this knowledge base." }
    : { ok: true, text: `answer to ${request.op}`, details: { kb: "finance" } }));
  const [load, search, read, compute] = knowledgeModule(ctx)!.tools!();
  assert.deepEqual(await run(load, { kb: "finance" }), { content: [{ type: "text", text: "answer to kb_load" }], details: { kb: "finance" } });
  await run(search, { kb: "finance", query: "revenue", dir: "" });
  await run(read, { kb: "finance", concept: "metrics/revenue", offset: 10 });
  await assert.rejects(run(read, { kb: "finance", concept: "missing" }), /No concept "missing"/);
  await run(compute, { kb: "finance", concept: "computations/revenue", params: { year: 2025 } });
  assert.deepEqual(requests.slice(0, 3), [
    { op: "kb_load", kb: "finance" },
    { op: "kb_search", kb: "finance", query: "revenue" },
    { op: "kb_read", kb: "finance", concept: "metrics/revenue", offset: 10 },
  ]);
  assert.deepEqual(requests.at(-1), { op: "kb_compute", kb: "finance", concept: "computations/revenue", params: { year: 2025 } });

  const { context: silent } = context([finance]);
  await assert.rejects(run(knowledgeModule(silent)!.tools!()[0], { kb: "finance" }), /did not answer/);
});

test("tool cards: Chinese labels and summaries", () => {
  assert.deepEqual(describeTool("knowledge_load", { kb: "finance" }), { label: "加载知识库", summary: "finance" });
  assert.deepEqual(describeTool("knowledge_search", { kb: "finance", query: "revenue", filter: "stale" }), { label: "搜索知识库", summary: "finance：“revenue”，stale" });
  assert.deepEqual(describeTool("knowledge_search", { kb: "finance", dir: "metrics" }), { label: "浏览知识库", summary: "finance / metrics" });
  assert.deepEqual(describeTool("knowledge_read", { kb: "finance", concept: "metrics/revenue" }), { label: "阅读知识", summary: "finance / metrics/revenue" });
  assert.deepEqual(describeTool("knowledge_compute", { kb: "finance", concept: "computations/revenue", params: { year: 2025 } }), { label: "运行计算", summary: "finance / computations/revenue（year=2025）" });
});

// ---- the write guard --------------------------------------------------------

test("the guard's rules for Markdown in a knowledge base", () => {
  const concept = (extra: string[] = [], body = "Text.") => ["---", "type: Metric", "title: Revenue", ...extra, "---", "", body, ""].join("\n");
  const verified = "verified: { by: \"human:jsmith\", at: \"2026-06-01T00:00:00Z\" }";
  assert.equal(guardMarkdown("metrics/revenue.md", concept(), concept([], "More text.")), null, "changing the text is fine");
  assert.equal(guardMarkdown("metrics/new.md", null, concept()), null, "a new concept is fine");
  assert.match(guardMarkdown("metrics/revenue.md", concept(), concept([verified])) ?? "", /Verifications \(verified\) are made by people/);
  assert.match(guardMarkdown("metrics/revenue.md", concept([verified]), concept()) ?? "", /don't add, change or remove them/);
  assert.equal(guardMarkdown("metrics/revenue.md", concept([verified]), concept([verified], "Edited.")), null, "keeping the history is fine");
  assert.match(guardMarkdown("metrics/revenue.md", concept(), concept(["generated: { by: \"human:me\", at: \"2026-12-01T00:00:00Z\" }"])) ?? "", /can't name a person/);
  assert.match(guardMarkdown("metrics/revenue.md", concept(), concept(["stale_after: \"2030-01-01\""])) ?? "", /Review dates/);
  assert.equal(guardMarkdown("metrics/new.md", null, concept(["stale_after: \"2030-01-01\""])), null, "a new concept may say when to review it");
  const computation = (extra: string[] = [], code = "SELECT 1") => ["---", "type: Attested Computation", "runtime: sqlite", ...extra, "---", "", "# Computation", "", "```sql", code, "```", "", "Notes."].join("\n");
  assert.match(guardMarkdown("c.md", null, computation()) ?? "", /Attested Computations are written by people/);
  assert.match(guardMarkdown("c.md", concept(), computation()) ?? "", /written by people/);
  assert.match(guardMarkdown("c.md", computation(), computation([], "SELECT 2")) ?? "", /code \(its Computation section\) is set by people/);
  assert.match(guardMarkdown("c.md", computation(), computation(["x-capydesk-database: /other.db"])) ?? "", /x-capydesk-database is set by people/);
  assert.match(guardMarkdown("c.md", computation(), concept()) ?? "", /Don't change an Attested Computation's type/);
  assert.equal(guardMarkdown("c.md", computation(), computation().replace("Notes.", "Better notes.")), null, "its text may change");
  assert.match(guardMarkdown("metrics/index.md", null, "---\na: 1\n---\n") ?? "", /no frontmatter/);
  assert.match(guardMarkdown("log.md", "# Log\n", "---\na: 1\n---\n# Log\n") ?? "", /no frontmatter/);
  assert.match(guardMarkdown("index.md", "---\ntitle: A\n---\n# x\n", "---\ntitle: B\n---\n# x\n") ?? "", /root index\.md's frontmatter/);
  assert.equal(guardMarkdown("index.md", "---\ntitle: A\n---\n# x\n", "---\ntitle: A\n---\n# y\n"), null, "its body may change");
  assert.match(guardMarkdown("m.md", concept(), "---\ntype: [\n---\n") ?? "", /would not parse/);
  assert.match(guardMarkdown("m.md", concept(), "No frontmatter.\n") ?? "", /Keep the concept's frontmatter/);
});

function maintained(t: TestContext) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "capyspark-kb-write-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files: Record<string, string> = {
    "index.md": "---\nokf_version: \"0.3\"\ntitle: Finance\n---\n",
    "metrics/revenue.md": "---\ntype: Metric\ntitle: Revenue\ngenerated: { by: \"human:jsmith\", at: \"2026-06-01T00:00:00Z\" }\nverified: { by: \"human:jsmith\", at: \"2026-06-02T00:00:00Z\" }\n---\n\nSum.\n",
    "computations/revenue.md": "---\ntype: Attested Computation\nruntime: sqlite\nattester: { resource: /references/check.py }\n---\n\n# Computation\n\n```sql\nSELECT 1\n```\n",
    "references/check.py": "def attest(**kw):\n    return {'ok': True}\n",
  };
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  const server: KnowledgeToolRequest[] = [];
  const mod = knowledgeModule({
    config: { knowledge: [{ id: "finance", name: "Finance", path: dir, access: "write" }], cwd: dir, model: { provider: "p", id: "model-x" }, agent: { id: "a", name: "研究员" } },
    host: { request: async () => ({}), server: async (request: KnowledgeToolRequest, fallback: unknown) => { server.push(request); return fallback; } },
  } as unknown as ModuleContext)!;
  let id = 0;
  const call = async (name: string, args: Record<string, unknown>, run?: () => void) => {
    const info = { toolCall: { type: "toolCall", id: `c${id++}`, name, arguments: args }, tool: { name } as never, args, assistant: {} as never } as never;
    const blocked = await mod.beforeToolCall!(info, new AbortController().signal);
    if (blocked) return { blocked: blocked.reason };
    run?.();
    const after = await mod.afterToolCall!(info, { content: [{ type: "text", text: "ok" }], details: name === "knowledge_read" ? args : undefined }, false);
    return { text: (after?.content ?? []).map((block) => ("text" in block ? block.text : "")).join("\n") };
  };
  return { dir, server, call };
}

test("the write guard: what lands is stamped, checked and reported; what only people do is refused", async (t) => {
  const { dir, server, call } = maintained(t);
  const file = (name: string) => path.join(dir, name);

  // Overwriting needs a read first.
  const content = "---\ntype: Metric\ntitle: Revenue\nverified: { by: \"human:jsmith\", at: \"2026-06-02T00:00:00Z\" }\n---\n\nSum of recognized revenue.\n";
  assert.match((await call("write", { path: "metrics/revenue.md", content })).blocked ?? "", /Read metrics\/revenue\.md first .*you haven't read it/);
  await call("read", { path: "metrics/revenue.md" });
  const written = await call("write", { path: "metrics/revenue.md", content }, () => fs.writeFileSync(file("metrics/revenue.md"), content));
  assert.match(written.text ?? "", /recorded you as the author/);
  const stamped = parseMarkdown(fs.readFileSync(file("metrics/revenue.md"), "utf8")).frontmatter!;
  assert.equal((stamped.generated as { by: string }).by, "capydesk/model-x");
  assert.equal(stamped["x-capydesk-agent"], "研究员");
  assert.deepEqual(stamped.verified, { by: "human:jsmith", at: "2026-06-02T00:00:00Z" }, "the history stays (it no longer counts)");
  assert.deepEqual(server.at(-1), { op: "kb_changed", kb: "finance", paths: ["metrics/revenue.md"] });

  // Edits: the guard sees the result of the replacements.
  const forged = await call("edit", { path: "metrics/revenue.md", edits: [{ oldText: "verified: { by: \"human:jsmith\", at: \"2026-06-02T00:00:00Z\" }", newText: "verified: { by: \"human:me\", at: \"2030-01-01T00:00:00Z\" }" }] });
  assert.match(forged.blocked ?? "", /Verifications/);
  // A new concept with a broken footnote: written, stamped and the check reported.
  const note = "---\ntype: Metric\ntitle: Margin\n---\n\nText.[^nope]\n";
  const created = await call("write", { path: "metrics/margin.md", content: note }, () => fs.writeFileSync(file("metrics/margin.md"), note));
  assert.match(created.text ?? "", /OKF check of metrics\/margin\.md:\n- warning W108/);

  // What only people do.
  assert.match((await call("write", { path: "references/check.py", content: "x" })).blocked ?? "", /part of the Attested Computation computations\/revenue/);
  await call("knowledge_read", { kb: "finance", concept: "computations/revenue" });
  const code = await call("edit", { path: "computations/revenue.md", edits: [{ oldText: "SELECT 1", newText: "SELECT 2" }] });
  assert.match(code.blocked ?? "", /code \(its Computation section\) is set by people/);
  assert.match((await call("write", { path: "computations/new.md", content: "---\ntype: Attested Computation\nruntime: sqlite\n---\n" })).blocked ?? "", /written by people/);

  // Elsewhere: not the guard's business; and a non-Markdown file is just reported.
  assert.equal((await call("write", { path: "/tmp/elsewhere.md", content: "x" })).blocked, undefined);
  const asset = await call("write", { path: "data/notes.txt", content: "x" }, () => {
    fs.mkdirSync(file("data"), { recursive: true });
    fs.writeFileSync(file("data/notes.txt"), "x");
  });
  assert.equal(asset.text, "");
  assert.deepEqual(server.at(-1), { op: "kb_changed", kb: "finance", paths: ["data/notes.txt"] });
});

test("knowledge bases the agent maintains: writable for its file tools, read-only for commands", (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "capyspark-kb-sandbox-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const kb = path.join(dir, "knowledge", "finance", "files");
  const ro = path.join(dir, "knowledge", "ops", "files");
  const work = path.join(dir, "work");
  for (const folder of [kb, ro, work]) fs.mkdirSync(folder, { recursive: true });
  const config = {
    boundary: { mode: "confirm", allowedApps: [], sandbox: true },
    workspaces: [{ id: "w", name: "工作区", path: work, access: "write", primary: true }],
    knowledge: [{ id: "finance", name: "Finance", path: kb, access: "write" }, { id: "ops", name: "Ops", path: ro, access: "read" }],
    paths: { stateDir: dir, capySparkDir: path.join(dir, "capyspark"), tmp: path.join(dir, "agents", "a", "tmp"), home: path.join(dir, "agents", "a", "home") },
    skills: { dirs: [], installed: false },
  } as unknown as CapySparkConfig;
  const rules = boundaryRules(config);
  assert.equal(checkFileTool(rules, "write", { path: path.join(kb, "a.md"), content: "x" }, work).action, "allow");
  assert.notEqual(checkFileTool(rules, "write", { path: path.join(ro, "a.md"), content: "x" }, work).action, "allow");
  const spec = sandboxSpec(config, rules)!;
  assert.ok(spec.readOnly?.includes(kb) && spec.readOnly.includes(ro), "both read-only for commands");
  const args = sandboxArgs(spec, { commandFile: path.join(dir, "cmd.sh"), cwd: work })!;
  const mounts = args.map((arg, index) => [arg, args[index + 1]]).filter(([arg, target]) => (arg === "--bind" || arg === "--ro-bind") && target === kb).map(([arg]) => arg);
  assert.deepEqual(mounts, ["--bind", "--ro-bind"], "the read-only mount comes last, so it wins");
});
