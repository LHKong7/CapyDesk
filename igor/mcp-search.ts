/**
 * Tool discovery for `tool_search` (docs/agent-runtime-design.md, "MCP" →
 * "工具怎样到达模型"): a BM25 ranker over tool names, descriptions, the
 * schema's descriptions and property names, and the server's namespace,
 * description and instructions. Adapted from pi-coding-agent (MIT):
 * dist/extensions/tool-search/tool.js.
 */

const wordSegmenter = new Intl.Segmenter(undefined, { granularity: "word" });
const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "in", "is", "it", "of", "on", "or", "that", "the", "this", "to", "with",
]);

/** Naive singular form, so `issues` matches `issue` and `searches` matches `search`. */
function stem(term: string): string {
  if (term.length > 4 && term.endsWith("ies")) return `${term.slice(0, -3)}y`;
  if (term.length > 4 && /(ches|shes|sses|xes|zes)$/.test(term)) return term.slice(0, -2);
  if (term.length > 3 && term.endsWith("s") && !term.endsWith("ss")) return term.slice(0, -1);
  return term;
}

/** Unicode word segmentation with identifier boundaries and English stop words and singular forms. */
export function tokenize(text: string): string[] {
  const normalized = text
    .normalize("NFC")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ");
  // Plain ASCII splits into the same words at spaces; other text (Chinese without spaces) goes through the segmenter.
  const words = /^[a-z0-9 ]*$/.test(normalized)
    ? normalized.split(" ")
    : Array.from(wordSegmenter.segment(normalized), (segment) => (segment.isWordLike ? segment.segment : ""));
  return words.filter((word) => word.length > 0 && !STOP_WORDS.has(word)).map((word) => (/^[a-z0-9]+$/.test(word) ? stem(word) : word));
}

type Schema = Record<string, unknown>;
const isObject = (value: unknown): value is Schema => typeof value === "object" && value !== null && !Array.isArray(value);

/** A local `$ref` (`#`, `#/$defs/Item`) inside `root`. */
function resolveRef(ref: string, root: unknown): unknown {
  if (ref === "#") return root;
  if (!ref.startsWith("#/")) return undefined;
  let target: unknown = root;
  for (const raw of ref.slice(2).split("/")) {
    const key = decodeURIComponent(raw).replace(/~1/g, "/").replace(/~0/g, "~");
    if (!isObject(target) && !Array.isArray(target)) return undefined;
    target = (target as Record<string, unknown>)[key];
  }
  return target;
}

/** Schema descriptions and property names, following local references once each. */
function schemaText(schema: unknown, root: unknown, parts: string[], seen: Set<unknown>) {
  if (!isObject(schema)) return;
  if (typeof schema.$ref === "string") {
    const target = resolveRef(schema.$ref, root);
    if (isObject(target) && !seen.has(target)) {
      seen.add(target);
      schemaText(target, root, parts, seen);
    }
  }
  if (typeof schema.description === "string") parts.push(schema.description);
  if (isObject(schema.properties)) {
    for (const [name, property] of Object.entries(schema.properties)) {
      parts.push(name);
      schemaText(property, root, parts, seen);
    }
  }
  schemaText(schema.items, root, parts, seen);
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    const variants = schema[key];
    if (Array.isArray(variants)) for (const variant of variants) schemaText(variant, root, parts, seen);
  }
}

export interface SearchDocument {
  name: string;
  text: string;
  namespaceText: string;
}

export interface SearchNamespace {
  name: string;
  description?: string;
  instructions?: string;
}

/** The searchable text of a tool: its description and schema, and separately its server's namespace. */
export function searchDocument(tool: { name: string; description: string; parameters: Schema }, namespace?: SearchNamespace): SearchDocument {
  const parts = [tool.description];
  schemaText(tool.parameters, tool.parameters, parts, new Set([tool.parameters]));
  const namespaceText = namespace ? [namespace.name, namespace.description ?? "", namespace.instructions ?? ""].join(" ") : "";
  return { name: tool.name, text: parts.filter((part) => part.trim()).join(" "), namespaceText };
}

/** Lowercase with characters invalid in identifiers as `_`, so `dev-radius` matches `dev_radius`. */
const normalizeName = (name: string) => name.trim().toLowerCase().replace(/[^a-z0-9_$]/g, "_");

/** The whole query is the tool's name, or its part after a `__`. */
function isExactNameQuery(query: string, name: string): boolean {
  const normalized = normalizeName(name);
  return normalized === query || normalized.endsWith(`__${query}`);
}

function indexDocument(document: SearchDocument) {
  const textCounts = new Map<string, number>();
  for (const term of tokenize(document.text)) textCounts.set(term, (textCounts.get(term) ?? 0) + 1);
  const segments = document.name.split("__");
  return {
    name: document.name,
    nameTerms: new Set(tokenize(document.name)),
    localNameTerms: [...new Set(tokenize(segments[segments.length - 1]))],
    textCounts,
    textLength: [...textCounts.values()].reduce((sum, count) => sum + count, 0),
    namespaceTerms: new Set(tokenize(document.namespaceText)),
  };
}

/** A query term in the name counts this many times its IDF, more than any number of mentions in the description. */
const NAME_WEIGHT = 3;
/** A query term in the namespace counts this many times its IDF: it finds the server, not the tool in it. */
const NAMESPACE_WEIGHT = 0.5;

/**
 * Okapi BM25 over the description, with the name and the namespace as
 * separate fields. Tools matching more query terms rank first; a query that
 * is a tool's name ranks that tool first. Ties keep document order.
 */
export function rankTools(query: string, documents: SearchDocument[], limit: number, k1 = 1.2, b = 0.75): { name: string; score: number }[] {
  const queryTerms = new Set(tokenize(query));
  if (queryTerms.size === 0 || documents.length === 0 || limit <= 0) return [];
  const indexed = documents.map(indexDocument);
  const averageLength = indexed.reduce((sum, document) => sum + document.textLength, 0) / indexed.length || 1;
  const idf = new Map([...queryTerms].map((term) => {
    const frequency = indexed.filter((document) => document.nameTerms.has(term) || document.textCounts.has(term) || document.namespaceTerms.has(term)).length;
    return [term, Math.log(1 + (indexed.length - frequency + 0.5) / (frequency + 0.5))];
  }));
  const fullNameBonus = [...idf.values()].reduce((sum, value) => sum + value, 0);
  const exactQuery = normalizeName(query);
  const matches: { name: string; score: number; covered: number; exact: boolean }[] = [];
  for (const document of indexed) {
    const norm = k1 * (1 - b + (b * document.textLength) / averageLength);
    let score = 0;
    let covered = 0;
    for (const term of queryTerms) {
      const count = document.textCounts.get(term) ?? 0;
      const weight = (document.nameTerms.has(term) ? NAME_WEIGHT : 0)
        + (document.namespaceTerms.has(term) ? NAMESPACE_WEIGHT : 0)
        + (count * (k1 + 1)) / (count + norm);
      if (weight > 0) covered++;
      score += (idf.get(term) ?? 0) * weight;
    }
    if (score === 0) continue;
    const local = document.localNameTerms;
    if (local.length > 0 && local.every((term) => queryTerms.has(term))) score += fullNameBonus;
    matches.push({ name: document.name, score, covered, exact: isExactNameQuery(exactQuery, document.name) });
  }
  return matches
    .sort((x, y) => Number(y.exact) - Number(x.exact) || y.covered - x.covered || y.score - x.score)
    .slice(0, limit)
    .map(({ name, score }) => ({ name, score }));
}
