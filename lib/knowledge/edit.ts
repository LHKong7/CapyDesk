/**
 * Writing OKF files (docs/okf-knowledge-design.md): a concept from the
 * concept form, the bundle metadata in the root index.md, generated
 * index.md listings and log.md entries.
 *
 * Existing files keep what CapyDesk doesn't change (§4: don't re-serialize
 * values you didn't change; keep unknown keys and the verification history):
 * frontmatter is edited as a YAML document, so key order, comments and the
 * form of untouched values stay. Values that look like numbers, booleans or
 * timestamps, and actors, are written quoted.
 *
 * Client-safe: no Node imports, only the `yaml` package.
 */
import { Document, isMap, parseDocument, Scalar, YAMLMap, YAMLSeq } from "yaml";

import type { ConceptInput, SourceInput } from "./knowledge-config";
import { asList, asText, isRecord, OKF_VERSION, parseMarkdown, type ParsedMarkdown } from "./okf";

const PARSE_OPTIONS = { version: "1.2", schema: "core" } as const;
/** Where the concept form puts CapyDesk's attester (lib/knowledge/compute.ts BUILTIN_ATTESTER_PATH). */
const BUILTIN_ATTESTER = "references/attesters/capydesk-sql.py";
const STRINGIFY_OPTIONS = { lineWidth: 0, minContentWidth: 0 } as const;

function quoted(value: string): Scalar {
  const node = new Scalar(value);
  node.type = Scalar.QUOTE_DOUBLE;
  return node;
}

/** A plain string unless YAML would read it as something else (number, bool, null) or it holds a timestamp. */
function textNode(doc: Document, value: string): Scalar {
  const node = doc.createNode(value) as Scalar;
  if (/^\d{4}-\d{2}-\d{2}/.test(value)) node.type = Scalar.QUOTE_DOUBLE;
  return node;
}

function flowSeq(doc: Document, items: string[]): YAMLSeq {
  const seq = new YAMLSeq();
  for (const item of items) seq.add(textNode(doc, item));
  seq.flow = true;
  return seq;
}

/** `generated: { by: "<actor>", at: "<time>" }`. */
function generatedNode(by: string, at: Date): YAMLMap {
  const map = new YAMLMap();
  map.set("by", quoted(by));
  map.set("at", quoted(at.toISOString().replace(/\.\d{3}Z$/, "Z")));
  map.flow = true;
  return map;
}

function sourceNode(doc: Document, source: SourceInput): YAMLMap {
  const map = new YAMLMap();
  if (source.id) map.set("id", textNode(doc, source.id));
  map.set("resource", textNode(doc, source.resource));
  if (source.title) map.set("title", textNode(doc, source.title));
  if (source.author) map.set("author", quoted(source.author));
  if (source.usageCount !== undefined) map.set("usage_count", source.usageCount);
  if (source.lastModified) map.set("last_modified", quoted(source.lastModified));
  return map;
}

/** A frontmatter block as a YAML document to edit (empty when the file has none). */
function frontmatterDoc(parsed: ParsedMarkdown | null): Document {
  const doc = parsed?.frontmatterText !== undefined && parsed.state === "ok"
    ? parseDocument(parsed.frontmatterText, PARSE_OPTIONS)
    : new Document({}, PARSE_OPTIONS);
  if (!isMap(doc.contents)) doc.contents = doc.createNode({}) as YAMLMap;
  return doc;
}

function setOrDelete(doc: Document, key: string, node: unknown) {
  if (node === undefined) doc.delete(key);
  else doc.set(key, node);
}

const clean = (value: string | undefined) => {
  const text = value?.trim();
  return text ? text : undefined;
};

/** The form's values in a comparable shape, from the form or from a file's frontmatter. */
function formValues(input: {
  type?: unknown; title?: unknown; description?: unknown; resource?: unknown; tags?: unknown;
  status?: unknown; supersededBy?: unknown; sources?: unknown; body: string; computation?: unknown;
}) {
  return JSON.stringify({
    type: asText(input.type)?.trim() ?? "",
    title: asText(input.title)?.trim() ?? "",
    description: asText(input.description)?.trim() ?? "",
    resource: asText(input.resource)?.trim() ?? "",
    tags: asList(input.tags).map((tag) => asText(tag)?.trim()).filter(Boolean),
    status: asText(input.status) ?? "stable",
    supersededBy: asText(input.supersededBy) ?? "",
    sources: asList(input.sources).filter(isRecord).map((source) => [
      asText(source.id) ?? "", asText(source.resource) ?? "", asText(source.title) ?? "", asText(source.author) ?? "",
      asText(source.usage_count ?? source.usageCount) ?? "", asText(source.last_modified ?? source.lastModified) ?? "",
    ]),
    body: input.body.replace(/\s+$/g, "").replace(/^\n+/, ""),
    computation: input.computation ?? null,
  });
}

export interface ConceptWrite {
  text: string;
  /** The content changed in meaning (so `generated` was set); false for a save that changed nothing. */
  changed: boolean;
}

/**
 * The file for a concept form: a new file in the usual key order, or the
 * existing file with the form's fields replaced and everything else kept.
 * `generated` is set to the author and time when anything the form holds
 * changed (§5.2: the last meaningful change).
 */
export function writeConcept(input: ConceptInput, existing: string | null, generated: { by: string; at: Date }): ConceptWrite {
  const parsed = existing === null ? null : parseMarkdown(existing);
  if (parsed && parsed.state !== "ok" && parsed.state !== "absent") {
    throw new Error(`现有文件的 frontmatter 有错误（${parsed.error?.message ?? ""}），请在源文件里修改。`);
  }
  const before = parsed?.frontmatter ?? null;
  const status = input.status ?? "stable";
  const computationOf = (fm: Record<string, unknown> | null, form?: ConceptInput["computation"]) => {
    if (form) {
      return {
        runtime: form.runtime.trim(),
        database: form.database?.trim() || "",
        parameters: form.parameters.filter((parameter) => parameter.name.trim()).map((parameter) => [parameter.name.trim(), parameter.type.trim(), parameter.required]),
        attester: form.attester === "builtin" ? `/${BUILTIN_ATTESTER}` : asText(isRecord(fm?.attester) ? fm?.attester.resource : undefined) ?? "",
      };
    }
    if (!fm || fm.runtime === undefined) return null;
    return {
      runtime: asText(fm.runtime) ?? "",
      database: asText(fm["x-capydesk-database"]) ?? "",
      parameters: asList(fm.parameters).filter(isRecord).map((parameter) => [asText(parameter.name) ?? "", asText(parameter.type) ?? "", parameter.required === true]),
      attester: asText(isRecord(fm.attester) ? fm.attester.resource : undefined) ?? "",
    };
  };
  const after = {
    type: input.type, title: input.title, description: input.description, resource: input.resource, tags: input.tags,
    status, supersededBy: status === "deprecated" ? input.supersededBy : undefined, sources: input.sources?.map((source) => ({ ...source })), body: input.body,
    computation: input.computation ? computationOf(before, input.computation) : computationOf(before),
  };
  const previous = before ? {
    ...before,
    supersededBy: before.status === "deprecated" ? before.superseded_by : undefined,
    body: parsed!.body,
    computation: computationOf(before),
  } : null;
  const changed = previous === null || formValues(after) !== formValues(previous);

  const doc = frontmatterDoc(parsed);
  const order = !before || Object.keys(before).length === 0;
  const type = clean(input.type);
  if (!type) throw new Error("请填写类型（type）。");
  doc.set("type", textNode(doc, type));
  setOrDelete(doc, "title", clean(input.title) && textNode(doc, clean(input.title)!));
  setOrDelete(doc, "description", clean(input.description) && textNode(doc, clean(input.description)!.replace(/\s+/g, " ")));
  setOrDelete(doc, "resource", clean(input.resource) && textNode(doc, clean(input.resource)!));
  const tags = (input.tags ?? []).map((tag) => tag.trim()).filter(Boolean);
  setOrDelete(doc, "tags", tags.length ? flowSeq(doc, [...new Set(tags)]) : undefined);
  // An absent status already means stable: don't add one, but keep one the file states.
  if (status !== "stable" || before?.status !== undefined) doc.set("status", status);
  else doc.delete("status");
  setOrDelete(doc, "superseded_by", status === "deprecated" && clean(input.supersededBy) ? textNode(doc, clean(input.supersededBy)!) : undefined);
  if (changed) doc.set("generated", generatedNode(generated.by, generated.at));
  const sources = (input.sources ?? []).filter((source) => source.resource.trim());
  if (input.sources !== undefined) {
    if (sources.length) {
      const seq = new YAMLSeq();
      for (const source of sources) seq.add(sourceNode(doc, source));
      doc.set("sources", seq);
    } else {
      doc.delete("sources");
    }
  }
  if (input.computation) {
    const computation = input.computation;
    doc.set("runtime", textNode(doc, computation.runtime.trim()));
    const parameters = computation.parameters.filter((parameter) => parameter.name.trim());
    if (parameters.length) {
      const seq = new YAMLSeq();
      for (const parameter of parameters) {
        const map = new YAMLMap();
        map.set("name", textNode(doc, parameter.name.trim()));
        map.set("type", textNode(doc, parameter.type.trim()));
        map.set("required", parameter.required);
        map.flow = true;
        seq.add(map);
      }
      doc.set("parameters", seq);
    } else {
      doc.delete("parameters");
    }
    setOrDelete(doc, "x-capydesk-database", clean(computation.database) && textNode(doc, clean(computation.database)!));
    if (computation.attester === "builtin") {
      const map = new YAMLMap();
      map.set("resource", `/${BUILTIN_ATTESTER}`);
      map.flow = true;
      doc.set("attester", map);
    }
  }
  if (order) {
    // A new file: the usual order.
    const map = doc.contents as YAMLMap;
    const rank = (key: unknown) => {
      const index = [
        "type", "title", "description", "resource", "tags", "status", "superseded_by", "runtime", "parameters", "x-capydesk-database", "attester",
        "generated", "verified", "stale_after", "sources",
      ].indexOf(String((key as Scalar)?.value ?? key));
      return index < 0 ? 99 : index;
    };
    map.items.sort((a, b) => rank(a.key) - rank(b.key));
  }
  const body = input.body.replace(/^\n+/, "").replace(/\s+$/, "");
  const text = `---\n${doc.toString(STRINGIFY_OPTIONS)}---\n${body ? `\n${body}\n` : ""}`;
  if (!parseMarkdown(text).frontmatter) throw new Error("生成的文件无法读取。");
  return { text, changed };
}

/**
 * The bundle-root index.md with its metadata set (§8.1); the body is kept, a
 * missing frontmatter added. `okfVersion`: declare this version (otherwise a
 * bundle that declares none keeps declaring none, so its older fallbacks still apply).
 */
export function writeBundleMeta(existing: string | null, meta: { title?: string; description?: string; license?: string | null; okfVersion?: boolean }): string {
  const parsed = existing === null ? null : parseMarkdown(existing);
  if (parsed && parsed.state !== "ok" && parsed.state !== "absent") {
    throw new Error(`根目录 index.md 的 frontmatter 有错误（${parsed.error?.message ?? ""}），请先修正。`);
  }
  const doc = frontmatterDoc(parsed);
  if (meta.okfVersion) doc.set("okf_version", quoted(OKF_VERSION));
  if (meta.title !== undefined) setOrDelete(doc, "title", clean(meta.title) && textNode(doc, clean(meta.title)!));
  if (meta.description !== undefined) setOrDelete(doc, "description", clean(meta.description) && textNode(doc, clean(meta.description)!.replace(/\s+/g, " ")));
  if (meta.license !== undefined) setOrDelete(doc, "license", clean(meta.license ?? undefined) && textNode(doc, clean(meta.license ?? undefined)!));
  const body = parsed?.body ?? "";
  return `---\n${doc.toString(STRINGIFY_OPTIONS)}---\n${body}`;
}

/** A root index.md with its body replaced (frontmatter kept as it was written). */
export function replaceIndexBody(existing: string | null, body: string): string {
  const parsed = existing === null ? null : parseMarkdown(existing);
  if (parsed?.frontmatterText !== undefined && parsed.state === "ok") return `---\n${parsed.frontmatterText}${parsed.frontmatterText ? "\n" : ""}---\n\n${body}`;
  return body;
}

export interface IndexEntry {
  kind: "dir" | "concept";
  /** Link target relative to the folder (already encoded). */
  href: string;
  title: string;
  description?: string;
  /** For concepts: the heading they're grouped under (their type). */
  group?: string;
}

/** A folder's index.md body (§8): subfolders first, then concepts grouped by type. */
export function renderIndex(entries: IndexEntry[]): string {
  const sections: string[] = [];
  const line = (entry: IndexEntry) => `* [${entry.title.replace(/([[\]])/g, "\\$1")}](${entry.href})${entry.description ? ` - ${entry.description.replace(/\s+/g, " ")}` : ""}`;
  const dirs = entries.filter((entry) => entry.kind === "dir");
  if (dirs.length) sections.push(["# Subdirectories", "", ...dirs.map(line)].join("\n"));
  const groups = new Map<string, IndexEntry[]>();
  for (const entry of entries.filter((item) => item.kind === "concept")) {
    const group = entry.group ?? "Concepts";
    groups.set(group, [...(groups.get(group) ?? []), entry]);
  }
  for (const [group, items] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    sections.push([`# ${group}`, "", ...items.map(line)].join("\n"));
  }
  return sections.length ? `${sections.join("\n\n")}\n` : "";
}

/**
 * A log.md with an entry added under `date` (YYYY-MM-DD, §9): newest date
 * first; a new log starts with a title. Entries are prose; the bold word
 * (`**Creation**`, `**Update**`, …) is the usual convention.
 */
export function appendLog(existing: string | null, date: string, entries: string[]): string {
  const items = entries.map((entry) => `* ${entry}`);
  if (existing === null || !existing.trim()) return `# 更新记录\n\n## ${date}\n\n${items.join("\n")}\n`;
  const lines = existing.replace(/\s+$/, "").split(/\r?\n/);
  const first = lines.findIndex((line) => /^## \d{4}-\d{2}-\d{2}\s*$/.test(line));
  if (first >= 0 && lines[first].trim() === `## ${date}`) {
    let end = lines.findIndex((line, index) => index > first && line.startsWith("## "));
    if (end < 0) end = lines.length;
    while (end > first + 1 && !lines[end - 1].trim()) end -= 1;
    lines.splice(end, 0, ...items);
  } else if (first >= 0) {
    lines.splice(first, 0, `## ${date}`, "", ...items, "");
  } else {
    lines.push("", `## ${date}`, "", ...items);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Change a file's frontmatter in place: `change` edits the YAML document;
 * the body keeps its bytes. Throws when the file has no readable frontmatter.
 */
export function editFrontmatter(text: string, change: (doc: Document) => void): string {
  const parsed = parseMarkdown(text);
  if (parsed.state !== "ok" || parsed.frontmatterText === undefined) {
    throw new Error(parsed.state === "absent" ? "这个文件没有 frontmatter。" : `frontmatter 有错误：${parsed.error?.message ?? ""}`);
  }
  const doc = frontmatterDoc(parsed);
  change(doc);
  return `---\n${doc.toString(STRINGIFY_OPTIONS)}---\n${parsed.body}`;
}

/** Add a verification event `{ by, at }` (§5.2), keeping the earlier ones; a single mapping becomes a list. */
export function addVerification(text: string, by: string, at: Date): { text: string; at: string } {
  const when = at.toISOString().replace(/\.\d{3}Z$/, "Z");
  const next = editFrontmatter(text, (doc) => {
    const event = new YAMLMap();
    event.set("by", quoted(by));
    event.set("at", quoted(when));
    event.flow = true;
    const existing = doc.get("verified", true);
    const seq = new YAMLSeq();
    if (existing instanceof YAMLSeq) {
      existing.add(event);
      return;
    }
    if (existing instanceof YAMLMap) seq.add(existing);
    seq.add(event);
    doc.set("verified", seq);
  });
  return { text: next, at: when };
}

/** Set `stale_after` (an RFC 3339 date or date-time, written quoted), or remove it with null. */
export function setStaleAfter(text: string, value: string | null): string {
  return editFrontmatter(text, (doc) => {
    if (value === null) doc.delete("stale_after");
    else doc.set("stale_after", quoted(value));
  });
}

/** Set `generated` to an author and time (and other keys, e.g. an extension key naming the agent). */
export function setGenerated(text: string, by: string, at: Date, extra: Record<string, string> = {}): string {
  return editFrontmatter(text, (doc) => {
    doc.set("generated", generatedNode(by, at));
    for (const [key, value] of Object.entries(extra)) doc.set(key, textNode(doc, value));
  });
}
