/**
 * Knowledge bases (docs/okf-knowledge-design.md): the OKF bundles mounted on
 * the agent, used the way skills are. The system prompt lists each one by
 * name and description (`<available_knowledge>`); when a task matches, the
 * agent loads it with knowledge_load (its contents and the rules for using
 * it), then finds and reads concepts with knowledge_search and knowledge_read.
 *
 * The server answers the tools (`server` requests, lib/knowledge/tools.ts):
 * trust tiers, status and freshness are computed there, by code, and it only
 * reads the knowledge bases mounted on this agent. They are read-only here:
 * the boundary and the sandbox treat them as read-only folders.
 */
import fs from "node:fs";
import path from "node:path";

import type { KnowledgeToolReply, KnowledgeToolRequest } from "../../lib/agent/approval-shared";
import type { LaunchKnowledge } from "../../lib/knowledge/knowledge-config";
import { parseMarkdown } from "../../lib/knowledge/okf";
import { selectTools } from "../tools/select";
import type { ToolDef, ToolResult } from "../tools/types";
import type { CapySparkModule, ModuleContext } from "./types";

const escapeXml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The root index.md's title and description (what agents choose a knowledge base by, §8.1). */
export function mountedMeta(base: LaunchKnowledge): { title: string; description?: string } {
  try {
    const parsed = parseMarkdown(fs.readFileSync(path.join(base.path, "index.md"), "utf8"));
    const fm = parsed.state === "ok" ? parsed.frontmatter ?? {} : {};
    const title = typeof fm.title === "string" && fm.title.trim() ? fm.title.trim() : base.name;
    const description = typeof fm.description === "string" && fm.description.trim() ? fm.description.trim().replace(/\s+/g, " ") : undefined;
    return { title, ...(description ? { description } : {}) };
  } catch {
    return { title: base.name };
  }
}

/** The system prompt section: the mounted knowledge bases, like `<available_skills>`. */
export function knowledgeGuide(bases: LaunchKnowledge[]): string | null {
  if (!bases.length) return null;
  const lines = [
    "Knowledge bases (OKF bundles: Markdown concepts with provenance, trust and freshness) are mounted for you.",
    "When a task matches one's description, load it with knowledge_load before answering from it, and follow the rules it returns.",
    "<available_knowledge>",
  ];
  for (const base of bases) {
    const meta = mountedMeta(base);
    lines.push(`  <knowledge id="${escapeXml(base.id)}" access="read">`);
    lines.push(`    <title>${escapeXml(meta.title)}</title>`);
    if (meta.description) lines.push(`    <description>${escapeXml(meta.description)}</description>`);
    lines.push("  </knowledge>");
  }
  lines.push("</available_knowledge>");
  return lines.join("\n");
}

const clean = <T extends Record<string, unknown>>(record: T): T =>
  Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined && value !== "")) as T;

export function knowledgeModule(context: ModuleContext): CapySparkModule | null {
  const bases = context.config.knowledge ?? [];
  if (!bases.length) return null;
  const ids = bases.map((base) => base.id);

  async function ask(request: KnowledgeToolRequest, signal: AbortSignal): Promise<ToolResult> {
    const reply = await context.host.server<KnowledgeToolReply>(request, { ok: false, error: "The CapyDesk server did not answer." }, signal);
    if (!reply.ok) throw new Error(reply.error);
    return { content: [{ type: "text", text: reply.text }], details: reply.details };
  }

  const kbParameter = { type: "string", enum: ids, description: "The knowledge base's id (from <available_knowledge>)" };

  const loadTool: ToolDef<{ kb: string }> = {
    name: "knowledge_load",
    label: "knowledge_load",
    description:
      "Load a mounted knowledge base before using it, as you would load a skill: what it covers, how many concepts it has "
      + "(and how many are unverified, stale or deprecated), its table of contents (the root index.md), and the rules for answering from it.",
    promptSnippet: "Load a mounted knowledge base (OKF): its contents and how to use it",
    parameters: { type: "object", required: ["kb"], properties: { kb: kbParameter } },
    access: "read",
    approval: "never",
    execute: (_id, args, ctx) => ask({ op: "kb_load", kb: args.kb }, ctx.signal),
  };

  const searchTool: ToolDef<{ kb?: string; query?: string; type?: string; tag?: string; dir?: string; filter?: string; offset?: number; limit?: number }> = {
    name: "knowledge_search",
    label: "knowledge_search",
    description:
      "Find concepts in the mounted knowledge bases. Every word of `query` must match the concept's ID, title, tags, description or text; "
      + "narrow with type, tag, dir (a folder) and filter (current, draft, deprecated, stale, unverified, computations). "
      + "Each result shows its ID, type, title, description, trust tier, status and freshness. "
      + "Without query, type, tag or filter it lists the folder `dir` of knowledge base `kb` (its index.md, subfolders and concepts).",
    promptSnippet: "Search a knowledge base's concepts, or list one of its folders",
    parameters: {
      type: "object",
      properties: {
        kb: { ...kbParameter, description: "Knowledge base id; omit to search all mounted ones" },
        query: { type: "string", description: "Words to find (all must match)" },
        type: { type: "string", description: "Only concepts of this type, e.g. Metric" },
        tag: { type: "string", description: "Only concepts with this tag" },
        dir: { type: "string", description: "Only this folder (and below); without a query, the folder to list" },
        filter: { type: "string", enum: ["current", "draft", "deprecated", "stale", "unverified", "computations"] },
        offset: { type: "integer", description: "Skip this many results" },
        limit: { type: "integer", description: "Results to show (default 20, at most 50)" },
      },
    },
    access: "read",
    approval: "never",
    execute: (_id, args, ctx) => ask(clean({ op: "kb_search" as const, ...args }), ctx.signal),
  };

  const readTool: ToolDef<{ kb: string; concept: string; offset?: number; limit?: number }> = {
    name: "knowledge_read",
    label: "knowledge_read",
    description:
      "Read one concept of a knowledge base: its trust tier with who verified it and when, status (and replacement, if deprecated), "
      + "freshness, sources with their credibility signals, where its links lead, an Attested Computation's runtime and parameters, "
      + "then its text. Long texts come in parts: offset/limit count lines.",
    promptSnippet: "Read a concept of a knowledge base, with its trust, status, freshness and sources",
    parameters: {
      type: "object",
      required: ["kb", "concept"],
      properties: {
        kb: kbParameter,
        concept: { type: "string", description: "The concept's ID (e.g. metrics/revenue) or path, as knowledge_search shows it" },
        offset: { type: "integer", description: "First line of the text to show (1-based)" },
        limit: { type: "integer", description: "Lines of the text to show" },
      },
    },
    access: "read",
    approval: "never",
    execute: (_id, args, ctx) => ask(clean({ op: "kb_read" as const, ...args }), ctx.signal),
  };

  const computeTool: ToolDef<{ kb: string; concept: string; params?: Record<string, unknown> }> = {
    name: "knowledge_compute",
    label: "knowledge_compute",
    description:
      "Get a value defined by an Attested Computation of a knowledge base: the server runs the sanctioned computation with your parameter "
      + "values and has its attester check the run. You give only parameter values (see the concept's parameters with knowledge_read); you "
      + "can't change the computation. The result says whether the value is attested; when the attestation fails, no value is given.",
    promptSnippet: "Run a knowledge base's Attested Computation with parameter values; the server attests the result",
    parameters: {
      type: "object",
      required: ["kb", "concept"],
      properties: {
        kb: kbParameter,
        concept: { type: "string", description: "The Attested Computation's ID, e.g. computations/revenue" },
        params: { type: "object", description: "Parameter values by name, e.g. {\"year\": 2025}", additionalProperties: true },
      },
    },
    access: "read",
    approval: "review",
    execute: (_id, args, ctx) => ask(clean({ op: "kb_compute" as const, kb: args.kb, concept: args.concept, params: args.params }), ctx.signal),
  };

  const tools = [loadTool, searchTool, readTool, computeTool];
  return {
    name: "knowledge",
    tools: () => tools,
    // Listed only for an agent that has the tool to load them.
    promptSections: () => ({
      capydesk_knowledge: selectTools(tools, context.config.tools).some((tool) => tool.name === "knowledge_load") ? knowledgeGuide(bases) : null,
    }),
  };
}
