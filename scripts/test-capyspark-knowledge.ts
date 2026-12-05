import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { knowledgeGuide, knowledgeModule } from "../capyspark/modules/knowledge";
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
