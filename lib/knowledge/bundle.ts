/**
 * An OKF bundle on disk (docs/okf-knowledge-design.md): its files, the
 * concepts in it with the signals consumers compute (trust tier, status,
 * freshness), search, directory listings and one concept in detail.
 *
 * Node-only and free of Next/React: the server's knowledge service uses it
 * for both the knowledge pages and the agents' tools. A `BundleIndexer`
 * re-walks the directory on every call (cheap) and re-reads only the files
 * whose size or modification time changed.
 */
import fs from "node:fs";
import path from "node:path";

import { isWithin } from "../workspace/paths";
import { combinedHash, conceptHash, FileHashes } from "./confirm";
import {
  ATTESTED_COMPUTATION,
  asText,
  basenameOf,
  bundleMetaOf,
  conceptId,
  conceptType,
  dirnameOf,
  freshnessOf,
  isHiddenPath,
  isMarkdownPath,
  isReservedPath,
  isScopeDescriptor,
  locateComputation,
  parametersOf,
  parseMarkdown,
  resolveTarget,
  scanBody,
  sourcesOf,
  statusOf,
  tagsOf,
  titleFromPath,
  trustOf,
  type BundleMeta,
  type ComputationParameter,
  type Freshness,
  type ParsedMarkdown,
  type SourceEntry,
  type StatusInfo,
  type TrustInfo,
  type TrustTier,
} from "./okf";

export const BUNDLE_LIMITS = {
  /** Files and folders walked in one bundle. */
  entries: 20_000,
  depth: 32,
  /** Markdown files larger than this are not read as concepts. */
  conceptBytes: 4 * 1024 * 1024,
  /** The part of a body search looks at. */
  searchBody: 32 * 1024,
};

// ---- walking ----------------------------------------------------------------

export interface BundleFiles {
  /** Bundle paths (POSIX, from the root) of the files, sorted. */
  files: string[];
  /** Bundle paths of the folders below the root, sorted. */
  dirs: string[];
  /** The walk stopped at the entry limit. */
  truncated: boolean;
}

const comparePaths = (a: string, b: string) => {
  const left = a.split("/");
  const right = b.split("/");
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
  }
  return left.length - right.length;
};

/**
 * The files and folders of the bundle at `root` (a real path). Names starting
 * with "." are not part of a bundle (§3.2); a symbolic link counts only when it
 * points to a file inside the root, and folders reached through links are not walked.
 */
export function walkBundle(root: string, limits = BUNDLE_LIMITS): BundleFiles {
  const files: string[] = [];
  const dirs: string[] = [];
  let count = 0;
  let truncated = false;
  const visit = (dir: string, prefix: string, depth: number) => {
    if (depth > limits.depth || truncated) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (++count > limits.entries) {
        truncated = true;
        return;
      }
      const full = path.join(dir, entry.name);
      const bundlePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        dirs.push(bundlePath);
        visit(full, bundlePath, depth + 1);
      } else if (entry.isFile()) {
        files.push(bundlePath);
      } else if (entry.isSymbolicLink()) {
        try {
          const real = fs.realpathSync(full);
          if (isWithin(root, real) && fs.statSync(real).isFile()) files.push(bundlePath);
        } catch {
          /* dangling */
        }
      }
    }
  };
  visit(root, "", 0);
  files.sort(comparePaths);
  dirs.sort(comparePaths);
  return { files, dirs, truncated };
}

/** The absolute path of a bundle path (already normalized, so it cannot leave the root). */
export function bundleFile(root: string, bundlePath: string): string {
  return bundlePath ? path.join(root, ...bundlePath.split("/")) : root;
}

// ---- concepts ---------------------------------------------------------------

export interface ConceptSummary {
  id: string;
  path: string;
  type: string;
  title: string;
  description?: string;
  resource?: string;
  tags: string[];
  status: StatusInfo;
  /** The trust tier under the bundle's trust policy (see TrustPolicy). */
  tier: TrustTier;
  /** The tier the specification reads from the file alone (every `human:` verification counts). */
  declaredTier: TrustTier;
  /** A current `human:` verification was confirmed in CapyDesk for exactly this content. */
  confirmedHere: boolean;
  /** The content hash confirmations are bound to (lib/knowledge/confirm.ts). */
  hash: string;
  generatedBy?: string;
  generatedAt?: number | null;
  /** `stale_after` (freshness depends on the time of asking: `isStale`). */
  staleAfter: number | null;
  staleAfterMalformed: boolean;
  /** An Attested Computation. */
  computation: boolean;
  /** For an Attested Computation: the files its computation, executor and attester point to (bundle paths). */
  depends: string[];
  size: number;
  mtime: number;
}

/** What decides which `human:` verifications count (docs/okf-knowledge-design.md, "确认"). */
export interface TrustPolicy {
  /** Verifications written in the files count (the specification's reading); off: only those confirmed in CapyDesk. */
  trustDeclared: boolean;
  /** The ledger has this confirmation: concept, actor, time as written, content hash. */
  confirmed(concept: string, by: string, at: string, hash: string): boolean;
}

/** Without a ledger: the specification's reading. */
export const DECLARED_TRUST: TrustPolicy = { trustDeclared: true, confirmed: () => false };

type StaticSummary = Omit<ConceptSummary, "tier" | "declaredTier" | "confirmedHere" | "hash" | "depends">;

interface CachedFile {
  size: number;
  mtime: number;
  legacy: boolean;
  parsed: { state: ParsedMarkdown["state"]; error?: ParsedMarkdown["error"] };
  concept?: {
    summary: StaticSummary;
    /** The verifications as the file states them. */
    trust: TrustInfo;
    /** The hash of the file's own content. */
    hash: string;
    /** Bundle paths the computation, executor and attester point to (Attested Computations). */
    depends: string[];
    /** Bundle paths its links and path fields lead to. */
    links: string[];
  };
  /** Lowercased text for search: id, title, description, tags, body (the start of it). */
  haystack?: { head: string; tags: string; description: string; body: string };
}

export interface BundleIndex {
  root: string;
  meta: BundleMeta;
  concepts: ConceptSummary[];
  byPath: Map<string, ConceptSummary>;
  files: Set<string>;
  dirs: Set<string>;
  /** Markdown files that are not concepts (no frontmatter, no type, unreadable), other than index.md and log.md. */
  notConcepts: { path: string; reason: "no-frontmatter" | "no-type" | "invalid" | "too-large"; message?: string }[];
  truncated: boolean;
  /** The trust policy the tiers were computed with. */
  policy: TrustPolicy;
  /** Concept path → the bundle paths its links and path fields lead to (the bundle graph, §6.4). */
  links: Map<string, string[]>;
}

export function isStale(concept: Pick<ConceptSummary, "staleAfter" | "staleAfterMalformed">, now: number): boolean {
  return concept.staleAfterMalformed || (concept.staleAfter !== null && now >= concept.staleAfter);
}

/**
 * A concept's verifications under a trust policy: each `human:` one is marked
 * `confirmed` (in the ledger for this content) and counts as human only when the
 * policy trusts the files or it is confirmed; the tier follows (§5.3).
 */
export function applyTrustPolicy(trust: TrustInfo, conceptPath: string, hash: string, policy: TrustPolicy): TrustInfo & { declaredTier: TrustTier; confirmedHere: boolean } {
  const events = trust.events.map((event) => {
    const confirmed = event.declaredHuman && policy.confirmed(conceptPath, event.by, event.atText, hash);
    return { ...event, confirmed, human: event.declaredHuman && (policy.trustDeclared || confirmed) };
  });
  const current = events.filter((event) => event.current);
  const tier: TrustTier = current.length === 0 ? "unverified" : current.some((event) => event.human) ? "human-reviewed" : "machine-confirmed";
  return { ...trust, events, tier, declaredTier: trust.tier, confirmedHere: current.some((event) => event.confirmed) };
}

function summarize(bundlePath: string, parsed: ParsedMarkdown, legacy: boolean, size: number, mtime: number): CachedFile["concept"] {
  const type = conceptType(parsed);
  if (!type || !parsed.frontmatter) return undefined;
  const fm = parsed.frontmatter;
  const trust = trustOf(fm, { legacy });
  const freshness = freshnessOf(fm, 0);
  const summary: StaticSummary = {
    id: conceptId(bundlePath),
    path: bundlePath,
    type,
    title: asText(fm.title)?.trim() || titleFromPath(bundlePath),
    ...(asText(fm.description) ? { description: asText(fm.description)!.trim() } : {}),
    ...(asText(fm.resource) ? { resource: asText(fm.resource) } : {}),
    tags: tagsOf(fm),
    status: statusOf(fm),
    ...(trust.generatedBy ? { generatedBy: trust.generatedBy } : {}),
    ...(trust.generatedAt !== undefined ? { generatedAt: trust.generatedAt } : {}),
    staleAfter: freshness.staleAfter,
    staleAfterMalformed: freshness.malformed,
    computation: type === ATTESTED_COMPUTATION,
    size,
    mtime,
  };
  // The files a computation depends on, and the places the concept points to.
  const target = (value: unknown) => {
    const text = asText(value);
    if (!text || isScopeDescriptor(text)) return null;
    const resolved = resolveTarget(text, bundlePath);
    return resolved.kind === "bundle" ? resolved.path : null;
  };
  const resourceOf = (value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>).resource : undefined);
  const depends = summary.computation
    ? [target(fm.computation), target(resourceOf(fm.executor)), target(resourceOf(fm.attester))].filter((item): item is string => !!item)
    : [];
  const scan = scanBody(parsed.body);
  const links = new Set<string>();
  for (const link of scan.links) {
    if (link.image || link.target.startsWith("#")) continue;
    const resolved = target(link.target);
    if (resolved !== null && resolved !== bundlePath) links.add(resolved);
  }
  for (const value of [fm.superseded_by, fm.resource, fm.computation, resourceOf(fm.executor), resourceOf(fm.attester), ...sourcesOf(fm).entries.map((entry) => entry.resource)]) {
    const resolved = target(value);
    if (resolved !== null && resolved !== bundlePath) links.add(resolved);
  }
  return { summary, trust, hash: conceptHash(fm, parsed.body), depends: [...new Set(depends)], links: [...links] };
}

/** Reads bundles, keeping what it parsed until a file changes. One per server. */
export class BundleIndexer {
  private readonly cache = new Map<string, Map<string, CachedFile>>();
  private readonly fileHashes = new FileHashes();

  /** Forget a bundle (deleted). */
  forget(root: string) {
    this.cache.delete(root);
  }

  /** The bundle at `root` (a real path) as it is on disk now; tiers under `policy`. */
  index(root: string, policy: TrustPolicy = DECLARED_TRUST): BundleIndex {
    const walk = walkBundle(root);
    const files = new Set(walk.files);
    const dirs = new Set(walk.dirs);
    const previous = this.cache.get(root) ?? new Map<string, CachedFile>();
    const next = new Map<string, CachedFile>();
    const rootIndex = files.has("index.md") ? this.read(root, "index.md") : null;
    const meta = bundleMetaOf(rootIndex);
    const concepts: ConceptSummary[] = [];
    const links = new Map<string, string[]>();
    const notConcepts: BundleIndex["notConcepts"] = [];
    for (const bundlePath of walk.files) {
      if (!isMarkdownPath(bundlePath) || isReservedPath(bundlePath)) continue;
      let stat: fs.Stats;
      try {
        stat = fs.statSync(bundleFile(root, bundlePath));
      } catch {
        continue;
      }
      let cached = previous.get(bundlePath);
      if (!cached || cached.size !== stat.size || cached.mtime !== stat.mtimeMs || cached.legacy !== meta.legacy) {
        cached = this.load(root, bundlePath, stat, meta.legacy);
      }
      next.set(bundlePath, cached);
      if (cached.concept) {
        const { summary, trust, depends } = cached.concept;
        const hash = combinedHash(cached.concept.hash, depends.map((file) => ({
          path: file,
          hash: files.has(file) ? this.fileHashes.hash(bundleFile(root, file)) : null,
        })));
        const applied = applyTrustPolicy(trust, bundlePath, hash, policy);
        concepts.push({ ...summary, tier: applied.tier, declaredTier: applied.declaredTier, confirmedHere: applied.confirmedHere, hash, depends });
        links.set(bundlePath, cached.concept.links);
      }
      else if (stat.size > BUNDLE_LIMITS.conceptBytes) notConcepts.push({ path: bundlePath, reason: "too-large" });
      else if (cached.parsed.state === "absent") notConcepts.push({ path: bundlePath, reason: "no-frontmatter" });
      else if (cached.parsed.state === "ok") notConcepts.push({ path: bundlePath, reason: "no-type" });
      else notConcepts.push({ path: bundlePath, reason: "invalid", message: cached.parsed.error?.message });
    }
    this.cache.set(root, next);
    return {
      root, meta, concepts, byPath: new Map(concepts.map((concept) => [concept.path, concept])), files, dirs, notConcepts,
      truncated: walk.truncated, policy, links,
    };
  }

  private read(root: string, bundlePath: string): ParsedMarkdown | null {
    try {
      const file = bundleFile(root, bundlePath);
      if (fs.statSync(file).size > BUNDLE_LIMITS.conceptBytes) return null;
      return parseMarkdown(fs.readFileSync(file, "utf8"));
    } catch {
      return null;
    }
  }

  private load(root: string, bundlePath: string, stat: fs.Stats, legacy: boolean): CachedFile {
    const base = { size: stat.size, mtime: stat.mtimeMs, legacy };
    if (stat.size > BUNDLE_LIMITS.conceptBytes) return { ...base, parsed: { state: "invalid", error: { message: "file too large", line: 1 } } };
    const parsed = this.read(root, bundlePath);
    if (!parsed) return { ...base, parsed: { state: "invalid", error: { message: "unreadable", line: 1 } } };
    const concept = summarize(bundlePath, parsed, legacy, stat.size, stat.mtimeMs);
    const lower = (text: string | undefined) => (text ?? "").toLowerCase();
    return {
      ...base,
      parsed: { state: parsed.state, ...(parsed.error ? { error: parsed.error } : {}) },
      ...(concept ? {
        concept,
        haystack: {
          head: `${lower(concept.summary.id)}\n${lower(concept.summary.title)}`,
          tags: lower(concept.summary.tags.join("\n")),
          description: lower(concept.summary.description),
          body: lower(parsed.body.slice(0, BUNDLE_LIMITS.searchBody)),
        },
      } : {}),
    };
  }

  /** The search text of a concept (from the last `index`). */
  haystack(root: string, bundlePath: string): CachedFile["haystack"] {
    return this.cache.get(root)?.get(bundlePath)?.haystack;
  }
}

/** The concepts whose links or path fields lead to `bundlePath`. */
export function backlinksOf(index: BundleIndex, bundlePath: string): ConceptSummary[] {
  const out: ConceptSummary[] = [];
  for (const [from, targets] of index.links) {
    if (targets.includes(bundlePath)) {
      const concept = index.byPath.get(from);
      if (concept) out.push(concept);
    }
  }
  return out;
}

// ---- search -----------------------------------------------------------------

export const SEARCH_FILTERS = ["current", "draft", "deprecated", "stale", "unverified", "computations"] as const;
export type SearchFilter = (typeof SEARCH_FILTERS)[number];

export interface SearchOptions {
  query?: string;
  type?: string;
  tag?: string;
  /** Only concepts in this folder (a bundle path), at any depth. */
  dir?: string;
  filter?: SearchFilter;
  limit?: number;
  offset?: number;
  now: number;
}

export interface SearchResult {
  total: number;
  results: ConceptSummary[];
}

function matchesFilter(concept: ConceptSummary, filter: SearchFilter | undefined, now: number): boolean {
  switch (filter) {
    case undefined: return true;
    case "current": return concept.status.current;
    case "draft": return concept.status.value === "draft";
    case "deprecated": return concept.status.value === "deprecated";
    case "stale": return isStale(concept, now);
    case "unverified": return concept.tier === "unverified";
    case "computations": return concept.computation;
  }
}

/**
 * Concepts that match every word of `query` (in the ID, title, tags,
 * description or the start of the body), best first; without a query, in path order.
 */
export function searchBundle(indexer: BundleIndexer, index: BundleIndex, options: SearchOptions): SearchResult {
  const words = (options.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const dir = options.dir?.replace(/^\/+|\/+$/g, "");
  const type = options.type?.toLowerCase();
  const tag = options.tag?.toLowerCase();
  const scored: { concept: ConceptSummary; score: number }[] = [];
  for (const concept of index.concepts) {
    if (dir && !concept.path.startsWith(`${dir}/`)) continue;
    if (type && concept.type.toLowerCase() !== type) continue;
    if (tag && !concept.tags.some((item) => item.toLowerCase() === tag)) continue;
    if (!matchesFilter(concept, options.filter, options.now)) continue;
    let score = 0;
    if (words.length) {
      const hay = indexer.haystack(index.root, concept.path);
      if (!hay) continue;
      let all = true;
      for (const word of words) {
        const points = (hay.head.includes(word) ? 8 : 0) + (hay.tags.includes(word) ? 4 : 0)
          + (hay.description.includes(word) ? 3 : 0) + (hay.body.includes(word) ? 1 : 0);
        if (!points) {
          all = false;
          break;
        }
        score += points;
      }
      if (!all) continue;
      if (concept.title.toLowerCase() === words.join(" ")) score += 10;
      if (concept.status.current) score += 1;
    }
    scored.push({ concept, score });
  }
  if (words.length) scored.sort((a, b) => b.score - a.score || comparePaths(a.concept.path, b.concept.path));
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.max(1, Math.min(options.limit ?? 20, 100));
  return { total: scored.length, results: scored.slice(offset, offset + limit).map((item) => item.concept) };
}

// ---- directory listings -----------------------------------------------------

export type DirectoryEntry =
  | { kind: "dir"; path: string; name: string; concepts: number }
  | { kind: "concept"; concept: ConceptSummary }
  | { kind: "file"; path: string; name: string };

export interface DirectoryListing {
  dir: string;
  /** The folder's index.md, when it has one (its body; a root index's frontmatter is left out). */
  index?: string;
  entries: DirectoryEntry[];
}

/** One folder of the bundle ("" is the root): its index.md and what it holds. */
export function listBundleDir(index: BundleIndex, dir: string): DirectoryListing | null {
  const folder = dir.replace(/^\/+|\/+$/g, "");
  if (folder && !index.dirs.has(folder)) return null;
  const inFolder = (bundlePath: string) => dirnameOf(bundlePath) === folder;
  const entries: DirectoryEntry[] = [];
  for (const sub of index.dirs) {
    if (!inFolder(sub)) continue;
    const concepts = index.concepts.filter((concept) => concept.path.startsWith(`${sub}/`)).length;
    entries.push({ kind: "dir", path: sub, name: basenameOf(sub), concepts });
  }
  for (const file of index.files) {
    if (!inFolder(file)) continue;
    const concept = index.byPath.get(file);
    if (concept) entries.push({ kind: "concept", concept });
    else if (!isReservedPath(file)) entries.push({ kind: "file", path: file, name: basenameOf(file) });
  }
  const indexPath = folder ? `${folder}/index.md` : "index.md";
  let body: string | undefined;
  if (index.files.has(indexPath)) {
    try {
      body = parseMarkdown(fs.readFileSync(bundleFile(index.root, indexPath), "utf8")).body.trim();
    } catch {
      /* unreadable */
    }
  }
  return { dir: folder, ...(body ? { index: body } : {}), entries };
}

// ---- one concept ------------------------------------------------------------

export type ResolvedRef =
  | { kind: "url"; url: string }
  | { kind: "concept"; path: string; title: string; status: StatusInfo; tier: TrustTier; fallback?: boolean }
  | { kind: "file"; path: string; fallback?: boolean }
  | { kind: "dir"; path: string }
  | { kind: "missing"; path: string }
  | { kind: "outside" }
  | { kind: "scope" }
  | { kind: "invalid" };

/**
 * Resolve a link target or path field from `from` (§6). `field`: a path field
 * in a bundle of v0.2 or earlier may fall back to the bundle root (§6.2).
 */
export function resolveRef(index: BundleIndex, value: string, from: string, field = false): ResolvedRef {
  const target = resolveTarget(value, from);
  if (target.kind === "url") return { kind: "url", url: target.url };
  if (target.kind === "outside" || target.kind === "invalid") return { kind: target.kind };
  const found = (bundlePath: string, fallback?: boolean): ResolvedRef | null => {
    const concept = index.byPath.get(bundlePath);
    if (concept) return { kind: "concept", path: bundlePath, title: concept.title, status: concept.status, tier: concept.tier, ...(fallback ? { fallback } : {}) };
    if (index.files.has(bundlePath)) return { kind: "file", path: bundlePath, ...(fallback ? { fallback } : {}) };
    if (bundlePath === "" || index.dirs.has(bundlePath)) return fallback ? null : { kind: "dir", path: bundlePath };
    return null;
  };
  const direct = found(target.path);
  if (direct) return direct;
  if (field && index.meta.legacy && !value.trim().startsWith("/")) {
    const fromRoot = resolveTarget(`/${value.trim()}`, from);
    if (fromRoot.kind === "bundle") {
      const fallback = found(fromRoot.path, true);
      if (fallback) return fallback;
    }
  }
  return { kind: "missing", path: target.path };
}

export interface ConceptDetail {
  summary: ConceptSummary;
  frontmatter: Record<string, unknown>;
  body: string;
  bodyLine: number;
  /** Under the bundle's trust policy; `human:` events say whether they were confirmed in CapyDesk. */
  trust: TrustInfo & { declaredTier: TrustTier; confirmedHere: boolean };
  /** The bundle counts `human:` verifications written in the files (otherwise only those confirmed in CapyDesk). */
  trustDeclared: boolean;
  /** Concepts that link here or name this one in a path field. */
  backlinks: { path: string; title: string; type: string }[];
  freshness: Freshness;
  sources: (SourceEntry & { ref?: ResolvedRef })[];
  /** Footnote labels used in the body, with the source each one names (none: no such id). */
  footnotes: { label: string; source?: string }[];
  /** Links in the body (not images), resolved, in order, each target once. */
  links: { text: string; target: string; ref: ResolvedRef }[];
  supersededBy?: ResolvedRef;
  /** For Attested Computations. */
  computation?: {
    runtime?: string;
    parameters: ComputationParameter[];
    location: "file" | "inline" | "missing";
    file?: ResolvedRef;
    code?: string;
    executor?: ResolvedRef;
    receipt?: string[];
    attester?: ResolvedRef;
  };
}

/** One concept with everything a reader needs: its signals, sources, links and computation. */
export function readConceptDetail(index: BundleIndex, bundlePath: string, now: number): ConceptDetail | null {
  const summary = index.byPath.get(bundlePath);
  if (!summary) return null;
  let parsed: ParsedMarkdown;
  try {
    parsed = parseMarkdown(fs.readFileSync(bundleFile(index.root, bundlePath), "utf8"));
  } catch {
    return null;
  }
  if (parsed.state !== "ok" || !parsed.frontmatter) return null;
  const fm = parsed.frontmatter;
  const scan = scanBody(parsed.body);
  const { entries } = sourcesOf(fm);
  const sources = entries.map((entry) => (entry.scope || isScopeDescriptor(entry.resource)
    ? { ...entry, ref: { kind: "scope" } as ResolvedRef }
    : { ...entry, ref: resolveRef(index, entry.resource, bundlePath, true) }));
  const ids = new Set(entries.map((entry) => entry.id).filter(Boolean));
  const labels = [...new Set(scan.footnotes.map((note) => note.label))];
  const seen = new Set<string>();
  const links: ConceptDetail["links"] = [];
  for (const link of scan.links) {
    if (link.image || link.target.startsWith("#") || seen.has(link.target)) continue;
    seen.add(link.target);
    links.push({ text: link.text, target: link.target, ref: resolveRef(index, link.target, bundlePath) });
  }
  const status = summary.status;
  const detail: ConceptDetail = {
    summary,
    frontmatter: fm,
    body: parsed.body,
    bodyLine: parsed.bodyLine,
    trust: applyTrustPolicy(trustOf(fm, { legacy: index.meta.legacy }), bundlePath, summary.hash, index.policy),
    trustDeclared: index.policy.trustDeclared,
    backlinks: backlinksOf(index, bundlePath).map((concept) => ({ path: concept.path, title: concept.title, type: concept.type })),
    freshness: freshnessOf(fm, now),
    sources,
    footnotes: labels.map((label) => ({ label, ...(ids.has(label) ? { source: label } : {}) })),
    links,
    ...(status.supersededBy ? { supersededBy: resolveRef(index, status.supersededBy, bundlePath, true) } : {}),
  };
  if (summary.computation) {
    const location = locateComputation(fm, scan);
    const field = (value: unknown) => {
      const record = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
      const resource = asText(record?.resource);
      return resource ? resolveRef(index, resource, bundlePath, true) : undefined;
    };
    const executor = fm.executor && typeof fm.executor === "object" ? fm.executor as Record<string, unknown> : undefined;
    detail.computation = {
      ...(asText(fm.runtime) ? { runtime: asText(fm.runtime) } : {}),
      parameters: parametersOf(fm),
      location: location.kind,
      ...(location.kind === "file" ? { file: resolveRef(index, location.target, bundlePath, true) } : {}),
      ...(location.kind === "inline" ? { code: location.code } : {}),
      ...(field(fm.executor) ? { executor: field(fm.executor) } : {}),
      ...(Array.isArray(executor?.receipt) ? { receipt: executor.receipt.map(String) } : {}),
      ...(field(fm.attester) ? { attester: field(fm.attester) } : {}),
    };
  }
  return detail;
}

/** Counts for a bundle's overview: concepts, and how many are unverified, stale, deprecated, drafts. */
export function bundleCounts(index: BundleIndex, now: number) {
  let unverified = 0;
  let stale = 0;
  let deprecated = 0;
  let draft = 0;
  let computations = 0;
  for (const concept of index.concepts) {
    if (concept.tier === "unverified") unverified += 1;
    if (isStale(concept, now)) stale += 1;
    if (concept.status.value === "deprecated") deprecated += 1;
    if (concept.status.value === "draft") draft += 1;
    if (concept.computation) computations += 1;
  }
  return { concepts: index.concepts.length, files: index.files.size, unverified, stale, deprecated, draft, computations };
}

/** Whether a bundle path names something hidden (not part of the bundle) or reserved. */
export function isConceptCandidate(bundlePath: string): boolean {
  return isMarkdownPath(bundlePath) && !isReservedPath(bundlePath) && !isHiddenPath(bundlePath);
}
