/**
 * Knowledge bases shared by the browser, the server and CapySpark
 * (docs/okf-knowledge-design.md): the types, id rules, limits and validation.
 * Client-safe: no imports.
 *
 * A knowledge base is an OKF bundle CapyDesk keeps in
 * `<stateDir>/knowledge/<id>/files/`. Its name and description are the
 * bundle-root index.md's `title` and `description`; `knowledge.json` keeps
 * only CapyDesk's settings for it.
 */

const KNOWLEDGE_ID = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

export const KNOWLEDGE_LIMITS = {
  name: 60,
  description: 500,
  /** Knowledge bases on one server. */
  bases: 200,
  /** Knowledge bases one agent (or group) mounts. */
  mounts: 16,
  /** One uploaded file (as for workspaces). */
  upload: 25 * 1024 * 1024,
  /** An uploaded bundle (.zip): its size, and what it unpacks to. */
  zipUpload: 25 * 1024 * 1024,
  zipBytes: 100 * 1024 * 1024,
  zipEntries: 5000,
  /** A concept's body as saved from the editor. */
  body: 1024 * 1024,
  /** A whole bundle as one download. */
  export: 50 * 1024 * 1024,
  tags: 32,
  sources: 64,
};

export type KnowledgeAccess = "read" | "write";

/** A knowledge base mounted on an agent or group: read-only, or one it may maintain. */
export interface KnowledgeGrant {
  id: string;
  access: KnowledgeAccess;
}

export interface KnowledgeSettings {
  /**
   * Whether `human:` verifications already in the files count as human
   * review (the specification's reading). Off: only those confirmed in
   * CapyDesk do (phase 2). Default off for new knowledge bases, chosen on import.
   */
  trustDeclared: boolean;
  /** Regenerate each folder's index.md after changes (the root's frontmatter is kept). */
  autoIndex: boolean;
  /** Record changes made in CapyDesk in the root log.md. */
  autoLog: boolean;
  /** Versions older than this many days are dropped (0 keeps them all); default 30. */
  keepDays?: number;
}

export interface KnowledgeInfo {
  id: string;
  /** The root index.md's `title` (or the name it was created with). */
  name: string;
  /** The root index.md's `description`: what it covers and when to use it, which agents read to choose. */
  description?: string;
  okfVersion?: string;
  license?: string;
  origin: "created" | "imported";
  settings: KnowledgeSettings;
  createdAt: number;
}

export interface KnowledgeCounts {
  concepts: number;
  files: number;
  unverified: number;
  stale: number;
  deprecated: number;
  draft: number;
  computations: number;
}

/** A knowledge base as the knowledge page lists it (sent to every tab). */
export interface KnowledgeSummary extends KnowledgeInfo {
  counts: KnowledgeCounts;
  /** Agents and groups that mount it. */
  usedBy: { kind: "agent" | "group"; id: string; name: string; access: KnowledgeAccess }[];
  /** Bytes the version history takes (null: none). */
  historySize: number | null;
}

/** What a knowledge base is mounted as when an agent's process starts (CapySparkConfig.knowledge). */
export interface LaunchKnowledge {
  id: string;
  name: string;
  /** Real path of the bundle root. */
  path: string;
  access: KnowledgeAccess;
}

/** The fields the concept form edits; everything else in the file is kept. */
export interface ConceptInput {
  /** Bundle path of the file, ending in .md. */
  path: string;
  type: string;
  title?: string;
  description?: string;
  resource?: string;
  tags?: string[];
  status?: "draft" | "stable" | "deprecated";
  supersededBy?: string;
  sources?: SourceInput[];
  /** For an Attested Computation: how it runs (the code itself is the body's Computation section). */
  computation?: ComputationInput;
  body: string;
}

export interface ComputationInput {
  runtime: string;
  /** `x-capydesk-database`: a file in the bundle (`/data/x.db`) or `source:<name>`. */
  database?: string;
  parameters: { name: string; type: string; required: boolean }[];
  /** "builtin": CapyDesk's attester (its file is added to the bundle); "keep": leave `attester` as it is. */
  attester: "builtin" | "keep";
}

export interface SourceInput {
  id?: string;
  resource: string;
  title?: string;
  author?: string;
  usageCount?: number;
  lastModified?: string;
}

/** Types the concept form offers first (after the ones the bundle already uses). */
export const COMMON_TYPES = ["Metric", "Table", "Dataset", "Playbook", "Policy", "Reference", "API Endpoint", "Glossary Term"];

export const DEFAULT_SETTINGS: Record<KnowledgeInfo["origin"], KnowledgeSettings> = {
  created: { trustDeclared: false, autoIndex: true, autoLog: true },
  imported: { trustDeclared: true, autoIndex: false, autoLog: false },
};

export function isKnowledgeId(id: unknown): id is string {
  return typeof id === "string" && KNOWLEDGE_ID.test(id);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate an agent's (or group's) mounted knowledge bases; throws a message the UI can show. */
export function normalizeKnowledgeGrants(value: unknown, field = "知识库"): KnowledgeGrant[] {
  if (!Array.isArray(value) || value.length > KNOWLEDGE_LIMITS.mounts) throw new Error(`${field}设置无效。`);
  const seen = new Set<string>();
  const grants: KnowledgeGrant[] = [];
  for (const item of value) {
    if (!isObject(item) || !isKnowledgeId(item.id) || (item.access !== undefined && item.access !== "read" && item.access !== "write")) {
      throw new Error(`${field}设置无效。`);
    }
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    grants.push({ id: item.id, access: item.access === "write" ? "write" : "read" });
  }
  return grants;
}

/** A knowledge base's settings from the browser or from disk; missing fields keep `base`'s. */
export function knowledgeSettings(value: unknown, base: KnowledgeSettings): KnowledgeSettings {
  const input = isObject(value) ? value : {};
  const keepDays = input.keepDays;
  return {
    trustDeclared: typeof input.trustDeclared === "boolean" ? input.trustDeclared : base.trustDeclared,
    autoIndex: typeof input.autoIndex === "boolean" ? input.autoIndex : base.autoIndex,
    autoLog: typeof input.autoLog === "boolean" ? input.autoLog : base.autoLog,
    ...(typeof keepDays === "number" && Number.isInteger(keepDays) && keepDays >= 0 && keepDays <= 3650
      ? { keepDays }
      : base.keepDays !== undefined ? { keepDays: base.keepDays } : {}),
  };
}

/**
 * Percent-encode a bundle path for a Markdown link: spaces and the
 * characters that would end or change a link target (§6), but not other text.
 */
export function linkPath(bundlePath: string): string {
  return bundlePath.replace(/[%\s#?()[\]<>"\\^`{|}]/g, (char) => (char.charCodeAt(0) < 128
    ? `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`
    : encodeURIComponent(char)));
}
