/**
 * The Open Knowledge Format, v0.3 (docs/okf-knowledge-design.md; the
 * specification's sections are cited as §n): reading one Markdown file of a
 * bundle and the rules a consumer applies to it, as code so that the
 * knowledge base pages and the agents' tools agree.
 *
 * - Frontmatter (§4): a first line `---`, YAML 1.2 with the core schema up to
 *   the next `---` line, a mapping, no duplicate keys.
 * - Values (§11.2): null, "" and [] are absent; one item stands for a list.
 * - Timestamps (§5): an RFC 3339 date-time with an offset, or a date (the
 *   start of that day in UTC).
 * - Trust (§5.3): only verification events at or after `generated.at` count;
 *   a current `human:` event makes the concept human-reviewed.
 * - Lifecycle (§5.4, §5.5), links and path fields (§6), the body's links and
 *   footnotes, and where an Attested Computation keeps its computation (§10.3).
 *
 * Client-safe: no Node imports, only the `yaml` package.
 */
import { isScalar, LineCounter, parseDocument, visit } from "yaml";

export const OKF_VERSION = "0.3";

/** File names with a meaning at every level; never concepts (§3.1). */
export const RESERVED_NAMES = new Set(["index.md", "log.md"]);

export const STATUSES = ["draft", "stable", "deprecated"] as const;
export type KnownStatus = (typeof STATUSES)[number];

export const TRUST_TIERS = ["unverified", "machine-confirmed", "human-reviewed"] as const;
export type TrustTier = (typeof TRUST_TIERS)[number];

/** Keys this specification defines (others are extension keys, §4.1); `timestamp` is v0.1's. */
export const KNOWN_KEYS = new Set([
  "type", "title", "description", "resource", "tags", "sources", "usage_window",
  "generated", "verified", "status", "superseded_by", "stale_after", "runtime",
  "parameters", "computation", "executor", "attester", "timestamp",
]);

export const ATTESTED_COMPUTATION = "Attested Computation";

// ---- values (§11.2) ---------------------------------------------------------

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Null, an empty string and an empty list are the same as an absent key. */
export function isBlank(value: unknown): boolean {
  return value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
}

/** A list field: one item stands for a list with one item (a scalar `tags` is one tag, never split at commas). */
export function asList(value: unknown): unknown[] {
  if (isBlank(value)) return [];
  return Array.isArray(value) ? value : [value];
}

/** A scalar as text (numbers and booleans as written by YAML), or undefined when absent or not a scalar. */
export function asText(value: unknown): string | undefined {
  if (isBlank(value)) return undefined;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

// ---- frontmatter (§4) -------------------------------------------------------

export type FrontmatterState =
  /** Parsed into a mapping. */
  | "ok"
  /** The file doesn't start with a `---` line. */
  | "absent"
  /** The block isn't a YAML mapping, or no line closes it. */
  | "invalid"
  /** A mapping repeats a key (§4: producers must not; consumers may reject). */
  | "duplicate";

export interface ParsedMarkdown {
  state: FrontmatterState;
  /** The mapping when `state` is "ok" (also read, last key winning, when "duplicate"). */
  frontmatter: Record<string, unknown> | null;
  /** Why the block can't be read ("invalid", "duplicate"), and the line (1-based, in the file). */
  error?: { message: string; line: number };
  /** The text of the frontmatter block, without the `---` lines. */
  frontmatterText?: string;
  body: string;
  /** The file's line number (1-based) of the body's first line. */
  bodyLine: number;
}

const BOM = "﻿";
/** At most this many alias expansions when a block turns into values (YAML "billion laughs"). */
const MAX_ALIASES = 100;

function lineEnd(text: string, from: number): number {
  const end = text.indexOf("\n", from);
  return end < 0 ? text.length : end;
}

function lineText(text: string, start: number, end: number) {
  return text.slice(start, end).replace(/\r$/, "");
}

/** Read a Markdown file of a bundle: its frontmatter block and its body. */
export function parseMarkdown(source: string): ParsedMarkdown {
  const text = source.startsWith(BOM) ? source.slice(1) : source;
  const firstEnd = lineEnd(text, 0);
  if (lineText(text, 0, firstEnd) !== "---" || text.length === 0) return { state: "absent", frontmatter: null, body: text, bodyLine: 1 };
  let start = firstEnd + 1;
  let line = 2;
  while (start <= text.length) {
    const end = lineEnd(text, start);
    if (lineText(text, start, end) === "---") {
      const block = text.slice(firstEnd + 1, start).replace(/\r?\n$/, "");
      const body = end >= text.length ? "" : text.slice(end + 1);
      return { ...readBlock(block), frontmatterText: block, body, bodyLine: line + 1 };
    }
    if (end >= text.length) break;
    start = end + 1;
    line += 1;
  }
  return { state: "invalid", frontmatter: null, error: { message: "the closing --- line is missing", line: 1 }, body: "", bodyLine: line + 1 };
}

/** Parse a frontmatter block (without its `---` lines); lines in errors count from the file's first line. */
function readBlock(block: string): Pick<ParsedMarkdown, "state" | "frontmatter" | "error"> {
  const counter = new LineCounter();
  const doc = parseDocument(block, { version: "1.2", schema: "core", uniqueKeys: false, lineCounter: counter, prettyErrors: false });
  if (doc.errors.length) {
    const first = doc.errors[0];
    const line = (first.linePos?.[0]?.line ?? 1) + 1;
    return { state: "invalid", frontmatter: null, error: { message: `invalid YAML (${first.message.split("\n")[0]})`, line } };
  }
  let data: unknown;
  try {
    data = doc.toJS({ maxAliasCount: MAX_ALIASES });
  } catch (error) {
    return { state: "invalid", frontmatter: null, error: { message: `invalid YAML (${(error as Error).message})`, line: 2 } };
  }
  if (data === null || data === undefined) data = {};
  if (!isRecord(data) || data instanceof Date) {
    return { state: "invalid", frontmatter: null, error: { message: "frontmatter is not a YAML mapping", line: 2 } };
  }
  let duplicate: { key: string; line: number } | undefined;
  visit(doc, {
    Map(_, node) {
      const seen = new Set<string>();
      for (const pair of node.items) {
        const key = isScalar(pair.key) ? String(pair.key.value) : JSON.stringify(pair.key);
        if (seen.has(key)) {
          const range = (pair.key as { range?: [number, number, number] } | null)?.range;
          duplicate = { key, line: counter.linePos(range ? range[0] : 0).line + 1 };
          return visit.BREAK;
        }
        seen.add(key);
      }
    },
  });
  if (duplicate) {
    return {
      state: "duplicate",
      frontmatter: data,
      error: { message: `frontmatter repeats the key ${JSON.stringify(duplicate.key)}; keys must be unique`, line: duplicate.line },
    };
  }
  return { state: "ok", frontmatter: data };
}

// ---- timestamps (§5) --------------------------------------------------------

const DATETIME = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(\.\d+)?(?:([Zz])|([+-])(\d{2}):(\d{2}))$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function validDay(year: number, month: number, day: number) {
  if (month < 1 || month > 12 || day < 1) return false;
  return day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** A timestamp as milliseconds since the epoch, or null when it has neither allowed form. */
export function parseTimestamp(value: unknown): number | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.getTime();
  if (typeof value !== "string") return null;
  const date = DATE.exec(value);
  if (date) {
    const [year, month, day] = date.slice(1, 4).map(Number);
    return validDay(year, month, day) ? Date.UTC(year, month - 1, day) : null;
  }
  const match = DATETIME.exec(value);
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  if (!validDay(year, month, day) || hour > 23 || minute > 59 || second > 59) return null;
  const millis = match[7] ? Math.floor(Number(`0${match[7]}`) * 1000) : 0;
  let offset = 0;
  if (!match[8]) {
    const hours = Number(match[10]);
    const minutes = Number(match[11]);
    if (hours > 23 || minutes > 59) return null;
    offset = (hours * 60 + minutes) * (match[9] === "-" ? -1 : 1);
  }
  return Date.UTC(year, month - 1, day, hour, minute, second, millis) - offset * 60_000;
}

/** The date-only form (`2026-06-30`), which consumers read as the start of that day in UTC. */
export function isDateOnly(value: unknown): boolean {
  return typeof value === "string" && DATE.test(value);
}

// ---- actors (§7) ------------------------------------------------------------

const ACTOR = /^([^\s/:]+\/\S+|[A-Za-z][A-Za-z0-9+.-]*:\S+)$/;

/** `<producer>/<version>` (agents and tools) or `<scheme>:<id>` (`human:`, `team:`, `process:`, …). */
export function isActor(value: unknown): value is string {
  return typeof value === "string" && ACTOR.test(value);
}

/** Only the `human:` scheme gives the human-reviewed tier (a `team:` names no one person). */
export function isHumanActor(value: unknown): boolean {
  return typeof value === "string" && value.startsWith("human:") && value.length > "human:".length;
}

// ---- trust (§5.2, §5.3) -----------------------------------------------------

export interface VerificationEvent {
  by: string;
  /** The event's `at`, or null when it doesn't parse. */
  at: number | null;
  atText: string;
  /** A `human:` actor. */
  declaredHuman: boolean;
  /** It counts as a human review (a `human:` actor the reader accepts, see TrustOptions). */
  human: boolean;
  /** At or after `generated.at` (or no `generated`): it counts for the tier. */
  current: boolean;
  /** Confirmed in CapyDesk for exactly this content (set by lib/knowledge/bundle.ts's applyTrustPolicy). */
  confirmed?: boolean;
}

export interface TrustOptions {
  /** Bundles of v0.2 or earlier: v0.1's `timestamp` stands in for an absent `generated`. */
  legacy?: boolean;
  /**
   * Whether a `human:` verification counts as a human review. Default: every
   * one (the specification's reading). CapyDesk can count only those confirmed
   * in CapyDesk (docs/okf-knowledge-design.md, "确认"); the others then count
   * as machine confirmations.
   */
  humanCounts?: (event: { by: string; atText: string }) => boolean;
}

export interface TrustInfo {
  tier: TrustTier;
  generatedBy?: string;
  /** `generated.at`; undefined when absent, null when it doesn't parse. */
  generatedAt?: number | null;
  /** The well-formed events (with `by` and `at`), current or not, in file order. */
  events: VerificationEvent[];
  /** Entries that lack `by` or `at`, which consumers ignore. */
  ignored: number;
}

/**
 * The concept's trust tier. An event is current when its `at` is at or after
 * `generated.at`, or when `generated` has no `at`; when either time doesn't
 * parse, the event is not current (as OKF's reference implementation reads it).
 * `legacy` (bundles of v0.2 or earlier): v0.1's `timestamp` stands in for an absent `generated`.
 */
export function trustOf(frontmatter: Record<string, unknown>, options: TrustOptions = {}): TrustInfo {
  const generated = frontmatter.generated;
  let generatedBy: string | undefined;
  let generatedAtValue: unknown;
  if (isRecord(generated)) {
    generatedBy = asText(generated.by);
    generatedAtValue = generated.at;
  } else if (isBlank(generated) && options.legacy && !isBlank(frontmatter.timestamp)) {
    generatedAtValue = frontmatter.timestamp;
  }
  const generatedAt = isBlank(generatedAtValue) ? undefined : parseTimestamp(generatedAtValue);
  const events: VerificationEvent[] = [];
  let ignored = 0;
  for (const entry of asList(frontmatter.verified)) {
    const by = isRecord(entry) ? asText(entry.by) : undefined;
    const atText = isRecord(entry) ? asText(entry.at) ?? (entry.at instanceof Date ? entry.at.toISOString() : undefined) : undefined;
    if (!by || !atText || !isRecord(entry)) {
      ignored += 1;
      continue;
    }
    const at = parseTimestamp(entry.at);
    const current = generatedAt === undefined ? true : generatedAt !== null && at !== null && at >= generatedAt;
    const declaredHuman = isHumanActor(by);
    events.push({ by, at, atText, declaredHuman, human: declaredHuman && (options.humanCounts?.({ by, atText }) ?? true), current });
  }
  const current = events.filter((event) => event.current);
  const tier: TrustTier = current.length === 0 ? "unverified" : current.some((event) => event.human) ? "human-reviewed" : "machine-confirmed";
  return { tier, generatedBy, generatedAt, events, ignored };
}

// ---- lifecycle (§5.4, §5.5) -------------------------------------------------

export interface StatusInfo {
  /** The raw value, or "stable" when absent. */
  value: string;
  declared: boolean;
  /** One of draft, stable, deprecated. */
  known: boolean;
  /** Stable or draft: what filters to current knowledge keep. */
  current: boolean;
  /** `superseded_by` (a path field), meaningful only with `deprecated`. */
  supersededBy?: string;
}

export function statusOf(frontmatter: Record<string, unknown>): StatusInfo {
  const raw = frontmatter.status;
  const declared = !isBlank(raw);
  const value = declared ? asText(raw) ?? JSON.stringify(raw) : "stable";
  const known = (STATUSES as readonly string[]).includes(value);
  const supersededBy = asText(frontmatter.superseded_by);
  return {
    value,
    declared,
    known,
    current: value === "stable" || value === "draft",
    ...(supersededBy && value === "deprecated" ? { supersededBy } : {}),
  };
}

export interface Freshness {
  /** `stale_after`, or null when absent or malformed. */
  staleAfter: number | null;
  /** The value as written, when present. */
  raw?: string;
  /** Present but not a valid timestamp: never fresh. */
  malformed: boolean;
  stale: boolean;
}

/** Stale at or after `stale_after` (an absolute instant); a value that doesn't parse is never fresh. */
export function freshnessOf(frontmatter: Record<string, unknown>, now: number): Freshness {
  const value = frontmatter.stale_after;
  if (isBlank(value)) return { staleAfter: null, malformed: false, stale: false };
  const raw = asText(value) ?? (value instanceof Date ? value.toISOString() : JSON.stringify(value));
  const staleAfter = parseTimestamp(value);
  if (staleAfter === null) return { staleAfter: null, raw, malformed: true, stale: true };
  return { staleAfter, raw, malformed: false, stale: now >= staleAfter };
}

// ---- paths (§6) -------------------------------------------------------------

export type ResolvedTarget =
  /** An absolute URL (a value with a URI scheme, or `//host`). */
  | { kind: "url"; url: string }
  /** A location in the bundle: a POSIX path from the bundle root, percent-decoded; "" is the root. */
  | { kind: "bundle"; path: string; fragment?: string }
  /** Resolves outside the bundle root: external, never read from the file system. */
  | { kind: "outside" }
  /** Not a usable reference (bad percent-encoding, NUL). */
  | { kind: "invalid" };

const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

export function dirnameOf(bundlePath: string): string {
  const index = bundlePath.lastIndexOf("/");
  return index < 0 ? "" : bundlePath.slice(0, index);
}

export function basenameOf(bundlePath: string): string {
  return bundlePath.slice(bundlePath.lastIndexOf("/") + 1);
}

/** Join and normalize POSIX segments from the bundle root; null when ".." climbs above it. */
export function normalizeBundlePath(parts: string[]): string | null {
  const out: string[] = [];
  for (const part of parts.join("/").split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (!out.length) return null;
      out.pop();
      continue;
    }
    out.push(part);
  }
  return out.join("/");
}

/**
 * Resolve a link target or a path field value found in the file at `from`
 * (a bundle path): a scheme makes it a URL, a leading "/" starts at the bundle
 * root, anything else starts at the file's directory. The query and fragment
 * are dropped (the fragment is returned); an empty path is the file itself.
 */
export function resolveTarget(value: string, from: string): ResolvedTarget {
  const target = value.trim();
  if (SCHEME.test(target) || target.startsWith("//")) return { kind: "url", url: target };
  const hash = target.indexOf("#");
  const fragment = hash >= 0 ? target.slice(hash + 1) : undefined;
  let pathPart = hash >= 0 ? target.slice(0, hash) : target;
  const query = pathPart.indexOf("?");
  if (query >= 0) pathPart = pathPart.slice(0, query);
  if (pathPart.startsWith("<") && pathPart.endsWith(">")) pathPart = pathPart.slice(1, -1);
  if (!pathPart) return { kind: "bundle", path: from, ...(fragment ? { fragment } : {}) };
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    return { kind: "invalid" };
  }
  if (decoded.includes("\0")) return { kind: "invalid" };
  const resolved = decoded.startsWith("/") ? normalizeBundlePath([decoded]) : normalizeBundlePath([dirnameOf(from), decoded]);
  if (resolved === null) return { kind: "outside" };
  return { kind: "bundle", path: resolved, ...(fragment ? { fragment } : {}) };
}

/** A `sources[].resource` with whitespace is a scope descriptor ("all queries in project X"), not a path. */
export function isScopeDescriptor(value: string): boolean {
  return /\s/.test(value);
}

// ---- bundle metadata (§8.1, §12) --------------------------------------------

export interface BundleMeta {
  /** `okf_version` as written (a number is shown as text). */
  okfVersion?: string;
  title?: string;
  description?: string;
  license?: string;
  /** Declares 0.2 or earlier, or no version: the older fallbacks apply (§12.1). */
  legacy: boolean;
}

function versionParts(value: string): number[] | null {
  const parts = value.split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : NaN));
  return parts.some(Number.isNaN) ? null : parts;
}

/** Whether a declared version (or none) is 0.2 or earlier. */
export function isLegacyVersion(version: string | undefined): boolean {
  if (version === undefined) return true;
  const parts = versionParts(version);
  if (!parts) return true;
  const [major = 0, minor = 0] = parts;
  return major === 0 && minor <= 2;
}

/** The bundle metadata in the bundle-root `index.md` (its frontmatter, when it has one). */
export function bundleMetaOf(rootIndex: ParsedMarkdown | null): BundleMeta {
  const fm = rootIndex?.state === "ok" ? rootIndex.frontmatter ?? {} : {};
  const okfVersion = asText(fm.okf_version);
  return {
    ...(okfVersion ? { okfVersion } : {}),
    ...(asText(fm.title) ? { title: asText(fm.title) } : {}),
    ...(asText(fm.description) ? { description: asText(fm.description) } : {}),
    ...(asText(fm.license) ? { license: asText(fm.license) } : {}),
    legacy: isLegacyVersion(okfVersion),
  };
}

// ---- concepts (§3.2) --------------------------------------------------------

/** The concept ID: the file's bundle path without `.md`. */
export function conceptId(bundlePath: string): string {
  return bundlePath.replace(/\.md$/i, "");
}

/** Hidden files and folders (a segment starting with ".") are not part of the bundle. */
export function isHiddenPath(bundlePath: string): boolean {
  return bundlePath.split("/").some((part) => part.startsWith("."));
}

export function isMarkdownPath(bundlePath: string): boolean {
  return bundlePath.toLowerCase().endsWith(".md");
}

export function isReservedPath(bundlePath: string): boolean {
  return RESERVED_NAMES.has(basenameOf(bundlePath));
}

/** The concept's type: a non-empty string `type` makes a Markdown file a concept. */
export function conceptType(parsed: ParsedMarkdown): string | undefined {
  if (parsed.state !== "ok" || !parsed.frontmatter) return undefined;
  const type = parsed.frontmatter.type;
  return typeof type === "string" && type.trim() ? type.trim() : undefined;
}

/** A title made from the file name when the concept has none. */
export function titleFromPath(bundlePath: string): string {
  return basenameOf(conceptId(bundlePath));
}

/** `tags` as strings (a scalar is one tag). */
export function tagsOf(frontmatter: Record<string, unknown>): string[] {
  return asList(frontmatter.tags).map(asText).filter((tag): tag is string => !!tag);
}

// ---- sources (§5.1) ---------------------------------------------------------

export interface UsageWindow {
  from: string;
  to: string;
}

export interface SourceEntry {
  id?: string;
  resource: string;
  title?: string;
  author?: string;
  usageCount?: number;
  /** The entry's own window, else the concept's `usage_window`. */
  usageWindow?: UsageWindow;
  lastModified?: string;
  /** A scope descriptor, not a path or URL. */
  scope: boolean;
}

function windowOf(value: unknown): UsageWindow | undefined {
  if (!isRecord(value)) return undefined;
  const from = asText(value.from) ?? (value.from instanceof Date ? value.from.toISOString() : undefined);
  const to = asText(value.to) ?? (value.to instanceof Date ? value.to.toISOString() : undefined);
  return from && to ? { from, to } : undefined;
}

/** The `sources` entries consumers use: those with a `resource` (others are ignored). */
export function sourcesOf(frontmatter: Record<string, unknown>): { entries: SourceEntry[]; ignored: number } {
  const shared = windowOf(frontmatter.usage_window);
  const entries: SourceEntry[] = [];
  let ignored = 0;
  for (const entry of asList(frontmatter.sources)) {
    const resource = isRecord(entry) ? asText(entry.resource) : undefined;
    if (!isRecord(entry) || !resource) {
      ignored += 1;
      continue;
    }
    const count = typeof entry.usage_count === "number" ? entry.usage_count : Number(asText(entry.usage_count));
    const window = windowOf(entry.usage_window) ?? shared;
    const lastModified = asText(entry.last_modified) ?? (entry.last_modified instanceof Date ? entry.last_modified.toISOString() : undefined);
    entries.push({
      ...(asText(entry.id) ? { id: asText(entry.id) } : {}),
      resource,
      ...(asText(entry.title) ? { title: asText(entry.title) } : {}),
      ...(asText(entry.author) ? { author: asText(entry.author) } : {}),
      ...(Number.isFinite(count) && !isBlank(entry.usage_count) ? { usageCount: count } : {}),
      ...(window ? { usageWindow: window } : {}),
      ...(lastModified ? { lastModified } : {}),
      scope: isScopeDescriptor(resource),
    });
  }
  return { entries, ignored };
}

// ---- body (§4.2, §6.1) ------------------------------------------------------

export interface BodyHeading {
  level: number;
  text: string;
  /** 0-based line in the body. */
  line: number;
}

export interface BodyFence {
  info: string;
  code: string;
  line: number;
  /** The heading the block is under (index into `headings`), if any. */
  heading?: number;
}

export interface BodyLink {
  text: string;
  target: string;
  line: number;
  /** An image (`![alt](src)`): an embed, not a link between concepts. */
  image: boolean;
}

export interface BodyScan {
  headings: BodyHeading[];
  fences: BodyFence[];
  links: BodyLink[];
  /** Footnote references in prose, `[^label]` (definitions not included). */
  footnotes: { label: string; line: number }[];
  /** Footnote definitions, `[^label]: text`. */
  footnoteDefinitions: { label: string; text: string; line: number }[];
}

const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const FENCE_OPEN = /^(`{3,}|~{3,})(.*)$/;
const INLINE_CODE = /`[^`]*`/g;
const INLINE_LINK = /(!?)\[([^\]]*)\]\(\s*(<[^>]*>|[^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;
const REFERENCE_LINK = /(!?)\[([^\]]+)\]\[([^\]]*)\]/g;
const REFERENCE_DEFINITION = /^ {0,3}\[([^\]^][^\]]*)\]:\s*(<[^>]*>|\S+)/;
const FOOTNOTE = /\[\^([^\]\s]+)\]/g;
const FOOTNOTE_DEFINITION = /^\[\^([^\]\s]+)\]:\s*(.*)$/;

const normalizeLabel = (label: string) => label.trim().replace(/\s+/g, " ").toLowerCase();

/**
 * Scan a body line by line: ATX headings, fenced code blocks, links (inline
 * and reference-style; not inside code), footnote references and definitions.
 * Indented lines (4 spaces or a tab) are read as code for links and footnotes,
 * as OKF's validator does.
 */
export function scanBody(body: string): BodyScan {
  const lines = body.split(/\r?\n/);
  const scan: BodyScan = { headings: [], fences: [], links: [], footnotes: [], footnoteDefinitions: [] };
  const definitions = new Map<string, string>();
  const prose: { line: number; text: string }[] = [];
  let fence: { close: RegExp; info: string; start: number; code: string[] } | null = null;
  const endFence = (open: { info: string; start: number; code: string[] }) => {
    scan.fences.push({
      info: open.info,
      code: open.code.join("\n"),
      line: open.start,
      ...(scan.headings.length ? { heading: scan.headings.length - 1 } : {}),
    });
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const stripped = line.trimStart();
    if (fence) {
      if (fence.close.test(stripped)) {
        endFence(fence);
        fence = null;
      } else {
        fence.code.push(line);
      }
      continue;
    }
    const open = FENCE_OPEN.exec(stripped);
    if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
      // Closed by a run of the same character at least as long, with nothing after it.
      const close = new RegExp(`^${open[1][0] === "`" ? "`" : "~"}{${open[1].length},}\\s*$`);
      fence = { close, info: open[2].trim(), start: index, code: [] };
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) scan.headings.push({ level: heading[1].length, text: heading[2], line: index });
    if (line.startsWith("    ") || line.startsWith("\t")) continue;
    const definition = REFERENCE_DEFINITION.exec(line);
    if (definition) {
      definitions.set(normalizeLabel(definition[1]), definition[2].replace(/^<|>$/g, ""));
      continue;
    }
    const footnoteDefinition = FOOTNOTE_DEFINITION.exec(line);
    if (footnoteDefinition) {
      scan.footnoteDefinitions.push({ label: footnoteDefinition[1], text: footnoteDefinition[2].trim(), line: index });
    }
    prose.push({ line: index, text: line.replace(INLINE_CODE, "") });
  }
  // An unclosed fence runs to the end of the body (CommonMark).
  if (fence) endFence(fence);
  for (const { line, text } of prose) {
    for (const match of text.matchAll(INLINE_LINK)) {
      if (match[2].startsWith("^")) continue;
      scan.links.push({ text: match[2], target: match[3].replace(/^<|>$/g, ""), line, image: match[1] === "!" });
    }
    for (const match of text.matchAll(REFERENCE_LINK)) {
      const label = normalizeLabel(match[3] || match[2]);
      const target = definitions.get(label);
      if (target) scan.links.push({ text: match[2], target, line, image: match[1] === "!" });
    }
    const definition = FOOTNOTE_DEFINITION.exec(text);
    for (const match of text.matchAll(FOOTNOTE)) {
      if (definition && match.index === 0) continue;
      scan.footnotes.push({ label: match[1], line });
    }
  }
  return scan;
}

// ---- attested computations (§10) --------------------------------------------

export type ComputationLocation =
  /** `computation` names a file (a path field, resolved by the caller). */
  | { kind: "file"; target: string; fences: number }
  /** The first fenced block in the section headed Computation. */
  | { kind: "inline"; code: string; info: string; line: number; fences: number }
  /** Neither: the concept is not attestable. */
  | { kind: "missing"; fences: number };

/**
 * Where the computation is (§10.3): the file `computation` names; otherwise
 * the first fenced block in the section with the heading "Computation" (any
 * ATX level, any case), which ends at the next heading of the same or a higher level.
 */
export function locateComputation(frontmatter: Record<string, unknown>, scan: BodyScan): ComputationLocation {
  const sectionStart = scan.headings.findIndex((heading) => heading.text.trim().toLowerCase() === "computation");
  let inSection: BodyFence[] = [];
  if (sectionStart >= 0) {
    const level = scan.headings[sectionStart].level;
    let sectionEnd = scan.headings.length;
    for (let index = sectionStart + 1; index < scan.headings.length; index += 1) {
      if (scan.headings[index].level <= level) {
        sectionEnd = index;
        break;
      }
    }
    inSection = scan.fences.filter((fence) => fence.heading !== undefined && fence.heading >= sectionStart && fence.heading < sectionEnd);
  }
  const target = asText(frontmatter.computation);
  if (target) return { kind: "file", target, fences: inSection.length };
  const first = inSection[0];
  if (!first) return { kind: "missing", fences: 0 };
  return { kind: "inline", code: first.code, info: first.info, line: first.line, fences: inSection.length };
}

export interface ComputationParameter {
  name: string;
  type: string;
  required: boolean;
}

/** The declared parameters that have `name` and `type` (§10.2); `required` defaults to false. */
export function parametersOf(frontmatter: Record<string, unknown>): ComputationParameter[] {
  const out: ComputationParameter[] = [];
  for (const entry of asList(frontmatter.parameters)) {
    if (!isRecord(entry)) continue;
    const name = asText(entry.name);
    const type = asText(entry.type);
    if (name && type) out.push({ name, type, required: entry.required === true });
  }
  return out;
}
