/**
 * Confirmations bound to content (docs/okf-knowledge-design.md, "确认"). An
 * OKF verification is one line of frontmatter that anyone can write; CapyDesk
 * also keeps a ledger of the confirmations made in it, each with a hash of the
 * concept's content at that moment. A `human:` verification is "confirmed
 * here" when the ledger has one with the same concept, actor, time and hash.
 *
 * The hash covers the frontmatter without `verified` and `stale_after` (the
 * confirmation and the review date are set in CapyDesk, not content), the body,
 * and for an Attested Computation the files its computation, executor and
 * attester point to: any change to what was confirmed breaks the match.
 *
 * Node-only and free of Next/React.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";

/** Fields left out of the hash: confirmations and the review date. */
const EXCLUDED = new Set(["verified", "stale_after"]);

/** JSON with object keys sorted, so equal values hash equally whatever the key order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

const sha256 = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

/** The hash of a concept's own content: frontmatter (without `verified` and `stale_after`) and body. */
export function conceptHash(frontmatter: Record<string, unknown>, body: string): string {
  const kept = Object.fromEntries(Object.entries(frontmatter).filter(([key]) => !EXCLUDED.has(key)));
  const text = body.replace(/\r\n/g, "\n").replace(/\s+$/, "");
  return sha256(`${canonicalJson(kept)}\n---\n${text}`);
}

/** The hash of a concept with the files it depends on (bundle path → file hash, or null when missing). */
export function combinedHash(base: string, files: { path: string; hash: string | null }[]): string {
  if (!files.length) return base;
  return sha256([base, ...files.map((file) => `${file.path}:${file.hash ?? "missing"}`)].join("\n"));
}

/** Hashes of files, kept while their size and modification time stay the same. */
export class FileHashes {
  private readonly cache = new Map<string, { size: number; mtime: number; hash: string }>();

  hash(file: string): string | null {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      return null;
    }
    if (!stat.isFile()) return null;
    const cached = this.cache.get(file);
    if (cached && cached.size === stat.size && cached.mtime === stat.mtimeMs) return cached.hash;
    try {
      const hash = sha256(fs.readFileSync(file));
      this.cache.set(file, { size: stat.size, mtime: stat.mtimeMs, hash });
      return hash;
    } catch {
      return null;
    }
  }
}

export interface LedgerEntry {
  /** Bundle path of the concept. */
  concept: string;
  /** The `human:` actor, as written in the verification. */
  by: string;
  /** The verification's `at`, as written. */
  at: string;
  /** The concept's content hash when it was confirmed. */
  hash: string;
  /** When the entry was written (ms). */
  recorded: number;
}

/** `ledger.jsonl` of one knowledge base: append-only; read again when the file changes. */
export class KnowledgeLedger {
  private cache: { size: number; mtime: number; keys: Set<string>; entries: LedgerEntry[] } | null = null;

  constructor(private readonly file: string) {}

  private static key(concept: string, by: string, at: string, hash: string) {
    return `${concept}\u0000${by}\u0000${at}\u0000${hash}`;
  }

  entries(): LedgerEntry[] {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(this.file);
    } catch {
      return [];
    }
    if (this.cache && this.cache.size === stat.size && this.cache.mtime === stat.mtimeMs) return this.cache.entries;
    const entries: LedgerEntry[] = [];
    for (const line of fs.readFileSync(this.file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as LedgerEntry;
        if (typeof entry.concept === "string" && typeof entry.by === "string" && typeof entry.at === "string" && typeof entry.hash === "string") entries.push(entry);
      } catch {
        /* a broken line is skipped */
      }
    }
    this.cache = { size: stat.size, mtime: stat.mtimeMs, entries, keys: new Set(entries.map((entry) => KnowledgeLedger.key(entry.concept, entry.by, entry.at, entry.hash))) };
    return entries;
  }

  has(concept: string, by: string, at: string, hash: string): boolean {
    this.entries();
    return this.cache?.keys.has(KnowledgeLedger.key(concept, by, at, hash)) ?? false;
  }

  append(entry: Omit<LedgerEntry, "recorded">, now = Date.now()) {
    fs.appendFileSync(this.file, `${JSON.stringify({ ...entry, recorded: now })}\n`, { mode: 0o600 });
  }
}
