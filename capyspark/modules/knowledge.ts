/**
 * Knowledge bases (docs/okf-knowledge-design.md): the OKF bundles mounted on
 * the agent, used the way skills are. The system prompt lists each one by
 * name and description (`<available_knowledge>`); when a task matches, the
 * agent loads it with knowledge_load (its contents and the rules for using
 * it), then finds and reads concepts with knowledge_search and knowledge_read.
 *
 * The server answers the tools (`server` requests, lib/knowledge/tools.ts):
 * trust tiers, status and freshness are computed there, by code, and it only
 * reads the knowledge bases mounted on this agent.
 *
 * A base mounted `write` is writable for the file tools (shell commands still
 * see it read-only), through the write guard here (docs/okf-knowledge-design.md,
 * "agent 写入"): before a write or edit lands in it, the change is refused when
 * it adds, changes or removes verifications, names a human as the author,
 * changes an existing concept's review date, writes or changes an Attested
 * Computation or a file one depends on, puts frontmatter in index.md (below
 * the root) or log.md, or changes the root index.md's frontmatter; a file must
 * have been read before it is overwritten. After it lands, a change of content
 * makes the agent the author (`generated`), the file is checked (OKF's codes),
 * and the server indexes, logs and versions it (`kb_changed`).
 */
import fs from "node:fs";
import path from "node:path";

import type { KnowledgeToolReply, KnowledgeToolRequest } from "../../lib/agent/approval-shared";
import { BundleIndexer } from "../../lib/knowledge/bundle";
import { canonicalJson, conceptHash } from "../../lib/knowledge/confirm";
import { setGenerated } from "../../lib/knowledge/edit";
import type { LaunchKnowledge } from "../../lib/knowledge/knowledge-config";
import {
  ATTESTED_COMPUTATION,
  asText,
  basenameOf,
  conceptType,
  dirnameOf,
  isHumanActor,
  isRecord,
  locateComputation,
  parseMarkdown,
  scanBody,
  type ParsedMarkdown,
} from "../../lib/knowledge/okf";
import { validateBundle } from "../../lib/knowledge/validate";
import { isWithin, realpathDeep, toolTarget } from "../../lib/workspace/paths";
import { applyEditsToNormalizedContent, normalizeToLF, splitBom, type EditInput } from "../tools/edit-diff";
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
    lines.push(`  <knowledge id="${escapeXml(base.id)}" access="${base.access === "write" ? "write" : "read"}">`);
    lines.push(`    <title>${escapeXml(meta.title)}</title>`);
    if (meta.description) lines.push(`    <description>${escapeXml(meta.description)}</description>`);
    lines.push("  </knowledge>");
  }
  lines.push("</available_knowledge>");
  return lines.join("\n");
}

const clean = <T extends Record<string, unknown>>(record: T): T =>
  Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined && value !== "")) as T;

/** Tools that write files; the guard looks at those landing in a knowledge base. */
const WRITING_TOOLS = new Set(["write", "edit", "create_document", "edit_document", "edit_spreadsheet"]);
/** The parts of an Attested Computation only people set (besides its code). */
const COMPUTATION_FIELDS = ["runtime", "parameters", "computation", "executor", "attester", "x-capydesk-database"];

const same = (a: unknown, b: unknown) => canonicalJson(a ?? null) === canonicalJson(b ?? null);

/** The content a concept's authorship follows: everything but `generated` and who it names. */
function contentOf(parsed: ParsedMarkdown): string {
  const fm = { ...(parsed.frontmatter ?? {}) };
  delete fm.generated;
  delete fm["x-capydesk-agent"];
  return conceptHash(fm, parsed.body);
}

function computationCode(parsed: ParsedMarkdown): string | null {
  const location = locateComputation(parsed.frontmatter ?? {}, scanBody(parsed.body));
  return location.kind === "inline" ? location.code : null;
}

/**
 * Why an agent may not make this change to a Markdown file of a knowledge
 * base (`before` null: a new file), or null when it may.
 */
export function guardMarkdown(bundlePath: string, before: string | null, after: string): string | null {
  const name = basenameOf(bundlePath).toLowerCase();
  const parsedBefore = before === null ? null : parseMarkdown(before);
  const parsed = parseMarkdown(after);
  if (name === "log.md" || (name === "index.md" && dirnameOf(bundlePath) !== "")) {
    return parsed.state === "absent" ? null : `${bundlePath} has no frontmatter in OKF (§8, §9); write it without one.`;
  }
  if (name === "index.md") {
    if (parsedBefore?.state === "ok" && (parsed.state !== "ok" || !same(parsedBefore.frontmatter, parsed.frontmatter))) {
      return "Don't change the root index.md's frontmatter: the knowledge base's name, description and version are set in CapyDesk.";
    }
    return null;
  }
  if (parsed.state === "invalid" || parsed.state === "duplicate") return `The frontmatter would not parse (${parsed.error?.message}); fix it before writing.`;
  const after_ = parsed.state === "ok" ? parsed.frontmatter : null;
  const before_ = parsedBefore?.state === "ok" ? parsedBefore.frontmatter : null;
  if (!after_) return before_ && conceptType(parsedBefore!) ? "Keep the concept's frontmatter; don't remove it." : null;
  if (!same(before_?.verified, after_.verified)) {
    return "Verifications (verified) are made by people in CapyDesk (确认无误); don't add, change or remove them.";
  }
  const author = asText(isRecord(after_.generated) ? after_.generated.by : undefined);
  if (author && isHumanActor(author) && !same(before_?.generated, after_.generated)) {
    return "generated.by can't name a person (human:): CapyDesk records you as the author.";
  }
  if (before_ && parsedBefore && conceptType(parsedBefore) && !same(before_.stale_after, after_.stale_after)) {
    return "Review dates (stale_after) of existing concepts are set by people; leave it as it is.";
  }
  const was = before_?.type === ATTESTED_COMPUTATION;
  const is = after_.type === ATTESTED_COMPUTATION;
  if (is && !was) {
    return "Attested Computations are written by people: the computation must come from a sanctioned source. Describe the metric without one, and tell the user.";
  }
  if (was && !is) return "Don't change an Attested Computation's type.";
  if (was) {
    for (const key of COMPUTATION_FIELDS) {
      if (!same(before_?.[key], after_[key])) return `An Attested Computation's ${key} is set by people; you may change its description and text, not how it is computed.`;
    }
    if (computationCode(parsedBefore!) !== computationCode(parsed)) {
      return "An Attested Computation's code (its Computation section) is set by people; you may change its description and text, not how it is computed.";
    }
  }
  return null;
}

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

  // ---- the write guard -----------------------------------------------------
  const mounts = bases.map((base) => {
    let root = base.path;
    try {
      root = fs.realpathSync(base.path);
    } catch {
      /* not there: nothing lands in it */
    }
    return { base, root };
  });
  const indexer = new BundleIndexer();
  /** Files of knowledge bases this agent read, with their modification time then. */
  const reads = new Map<string, number>();
  /** Writes let through, waiting for their result: the file's text before. */
  const pending = new Map<string, { mount: (typeof mounts)[number]; file: string; bundlePath: string; before: string | null }>();

  const locate = (file: string) => {
    for (const mount of mounts) {
      if (isWithin(mount.root, file)) return { mount, bundlePath: path.relative(mount.root, file).split(path.sep).join("/") };
    }
    return null;
  };
  const target = (tool: string, value: unknown) => (typeof value === "string" && value ? realpathDeep(toolTarget(tool, value, context.config.cwd)) : null);
  const mtime = (file: string) => {
    try {
      return fs.statSync(file).mtimeMs;
    } catch {
      return null;
    }
  };

  function check(tool: string, args: Record<string, unknown>, mount: (typeof mounts)[number], file: string, bundlePath: string): { reason: string } | { before: string | null } | null {
    // Files an Attested Computation depends on are its computation: people set them.
    const index = indexer.index(mount.root);
    const owner = index.concepts.find((concept) => concept.depends.includes(bundlePath));
    if (owner) return { reason: `${bundlePath} is part of the Attested Computation ${owner.id}; only people change it.` };
    const exists = fs.existsSync(file);
    const before = exists && bundlePath.toLowerCase().endsWith(".md") ? fs.readFileSync(file, "utf8") : null;
    if (tool === "write" && exists && reads.get(file) !== mtime(file)) {
      return { reason: `Read ${bundlePath} first (read or knowledge_read): ${reads.has(file) ? "it changed since you read it" : "you haven't read it"}, and writing would overwrite it whole.` };
    }
    if (!bundlePath.toLowerCase().endsWith(".md")) return { before: null };
    let after: string;
    if (tool === "write") {
      if (typeof args.content !== "string") return null;
      after = args.content;
    } else if (tool === "edit") {
      if (before === null || !Array.isArray(args.edits)) return null;
      try {
        after = applyEditsToNormalizedContent(normalizeToLF(splitBom(before).text), args.edits as EditInput[], bundlePath).newContent;
      } catch {
        return null; // the edit tool reports why it doesn't apply
      }
    } else {
      return { before };
    }
    const reason = guardMarkdown(bundlePath, before, after);
    return reason ? { reason } : { before };
  }

  async function landed(entry: NonNullable<ReturnType<typeof pending.get>>): Promise<string[]> {
    const notes: string[] = [];
    const { mount, file, bundlePath } = entry;
    if (bundlePath.toLowerCase().endsWith(".md") && fs.existsSync(file)) {
      let text = fs.readFileSync(file, "utf8");
      const parsed = parseMarkdown(text);
      const previous = entry.before === null ? null : parseMarkdown(entry.before);
      if (conceptType(parsed) && (!previous || previous.state !== "ok" || contentOf(previous) !== contentOf(parsed))) {
        text = setGenerated(text, `capydesk/${context.config.model?.id ?? "agent"}`, new Date(), { "x-capydesk-agent": context.config.agent.name });
        fs.writeFileSync(file, text);
        notes.push("CapyDesk recorded you as the author of this change (generated); earlier verifications no longer count until a person confirms it again.");
      }
      const findings = validateBundle(mount.root, Date.now(), { only: new Set([bundlePath]) }).findings.filter((finding) => finding.level !== "info");
      if (findings.length) notes.push(`OKF check of ${bundlePath}:\n${findings.map((finding) => `- ${finding.level} ${finding.code}${finding.line ? ` (line ${finding.line})` : ""}: ${finding.message}`).join("\n")}`);
    }
    const now = mtime(file);
    if (now !== null) reads.set(file, now);
    await context.host.server({ op: "kb_changed", kb: mount.base.id, paths: [bundlePath] }, { ok: true, text: "" }).catch(() => {});
    return notes;
  }

  return {
    name: "knowledge",
    onSessionStart() {
      pending.clear();
    },
    async beforeToolCall(call) {
      if (!WRITING_TOOLS.has(call.tool.name)) return undefined;
      const file = target(call.tool.name, call.args.path);
      const found = file ? locate(file) : null;
      // Not a knowledge base, or one it only reads (the boundary refuses the write).
      if (!file || !found || found.mount.base.access !== "write") return undefined;
      const verdict = check(call.tool.name, call.args, found.mount, file, found.bundlePath);
      if (verdict && "reason" in verdict) return { block: true, reason: verdict.reason };
      pending.set(call.toolCall.id, { mount: found.mount, file, bundlePath: found.bundlePath, before: verdict?.before ?? null });
      return undefined;
    },
    async afterToolCall(call, result, isError) {
      // Reads of knowledge base files: what "read it first" checks.
      if (!isError && (call.tool.name === "read" || call.tool.name === "knowledge_read")) {
        let file: string | null = null;
        if (call.tool.name === "read") file = target(call.tool.name, call.args.path);
        else {
          const details = result.details as { kb?: string; concept?: string } | undefined;
          const mount = mounts.find((item) => item.base.id === details?.kb);
          if (mount && details?.concept) file = path.join(mount.root, ...`${details.concept}.md`.split("/"));
        }
        const time = file && locate(file) ? mtime(file) : null;
        if (file && time !== null) reads.set(file, time);
        return undefined;
      }
      const entry = pending.get(call.toolCall.id);
      if (!entry) return undefined;
      pending.delete(call.toolCall.id);
      if (isError) return undefined;
      const notes = await landed(entry);
      return notes.length ? { content: [...result.content, { type: "text" as const, text: notes.join("\n\n") }] } : undefined;
    },
    tools: () => tools,
    // Listed only for an agent that has the tool to load them.
    promptSections: () => ({
      capydesk_knowledge: selectTools(tools, context.config.tools).some((tool) => tool.name === "knowledge_load") ? knowledgeGuide(bases) : null,
    }),
  };
}
