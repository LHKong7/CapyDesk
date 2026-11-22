/**
 * Workspaces shared by the browser, the server and CapySpark: the
 * types, id rules and validation. Client-safe: no imports.
 *
 * A workspace is a named folder on the server where agents work. CapyDesk
 * either creates it (`managed`, under `<stateDir>/workspaces/<id>/files`) or
 * the user attaches an existing directory (`attached`, e.g. a git checkout).
 * See docs/agent-team-design.md ("工作区管理").
 */

/** The workspace agents without their own setting work in: CAPYDESK_AGENT_CWD or the home directory. */
export const HOME_WORKSPACE_ID = "home";

const WORKSPACE_ID = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

export const WORKSPACE_KINDS = ["managed", "attached"] as const;
export type WorkspaceKind = (typeof WORKSPACE_KINDS)[number];

export type WorkspaceAccess = "read" | "write";

/**
 * How strictly an agent is kept to its workspaces (docs: "边界"):
 * - `off`: no checks (agents from before workspaces, and the default agent);
 * - `confirm`: writes outside writable workspaces need the user's approval,
 *   CapyDesk's state directory is off limits, shell commands run in a sandbox;
 * - `strict`: only the workspaces can be read or written.
 */
export const BOUNDARY_MODES = ["off", "confirm", "strict"] as const;
export type BoundaryMode = (typeof BOUNDARY_MODES)[number];

/** One use of a workspace by an agent or a group, read-only or writable. */
export interface WorkspaceGrant {
  id: string;
  access: WorkspaceAccess;
}

/** Where an agent works: its primary workspace (working directory, writable) and extra ones. */
export interface AgentWorkspaces {
  primary: string;
  extra?: WorkspaceGrant[];
}

export interface WorkspaceInfo {
  id: string;
  name: string;
  description?: string;
  kind: WorkspaceKind;
  /** Real path on the server. */
  path: string;
  /** Record a version snapshot after each agent run (docs: "版本和撤销"). */
  snapshots: boolean;
  /** Versions older than this many days are dropped (the newest few always stay); 0 keeps them all. Default 30. */
  keepDays?: number;
  createdAt: number;
  /** The built-in home workspace: not stored, cannot be deleted or renamed. */
  builtin?: boolean;
  /** Created for one agent when the agent was created (deleting the agent may delete it too). */
  createdFor?: { kind: "agent"; id: string };
}

/** A workspace as the workspace page lists it. */
export interface WorkspaceSummary extends WorkspaceInfo {
  /** Bytes used, for managed workspaces (measured with a cap; null when unknown). */
  size: number | null;
  /** Bytes the version history takes (null: none). */
  historySize: number | null;
  /** Agents and groups that use it. */
  usedBy: { kind: "agent" | "group"; id: string; name: string; access: WorkspaceAccess }[];
}

/** A workspace as one agent sees it when its process starts (CapySparkConfig.workspaces). */
export interface LaunchWorkspace {
  id: string;
  name: string;
  path: string;
  access: WorkspaceAccess;
  primary?: boolean;
}

export const WORKSPACE_LIMITS = { name: 60, description: 300, extra: 16, upload: 25 * 1024 * 1024 };

/** How long versions are kept, in days (0: always); the newest `MIN_VERSIONS` stay regardless. */
export const KEEP_DAYS = { default: 30, choices: [7, 30, 90, 365, 0], max: 3650 };
export const MIN_VERSIONS = 20;

/** A retention setting from the browser or from disk, or undefined when invalid. */
export function keepDaysValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= KEEP_DAYS.max ? value : undefined;
}

export function isWorkspaceId(id: unknown): id is string {
  return typeof id === "string" && WORKSPACE_ID.test(id);
}

const hasControl = (text: string) => [...text].some((char) => {
  const code = char.charCodeAt(0);
  return code < 32 || code === 127;
});

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A one-line name or description; throws a message the UI can show. */
export function workspaceText(value: unknown, max: number, field: string, required = false): string | undefined {
  if (value === undefined || value === null || (typeof value === "string" && !value.trim())) {
    if (required) throw new Error(`请填写${field}。`);
    return undefined;
  }
  if (typeof value !== "string") throw new Error(`${field}无效。`);
  const text = value.trim();
  if ([...text].length > max || hasControl(text)) throw new Error(`${field}最多 ${max} 个字符，且不能换行。`);
  return text;
}

/** Validate an agent's (or group's) workspace grants; the primary one is always writable. */
export function normalizeWorkspaceGrants(value: unknown, field = "工作区"): WorkspaceGrant[] {
  if (!Array.isArray(value) || value.length > WORKSPACE_LIMITS.extra) throw new Error(`${field}设置无效。`);
  const seen = new Set<string>();
  const grants: WorkspaceGrant[] = [];
  for (const item of value) {
    if (!isObject(item) || !isWorkspaceId(item.id) || (item.access !== "read" && item.access !== "write")) {
      throw new Error(`${field}设置无效。`);
    }
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    grants.push({ id: item.id, access: item.access });
  }
  return grants;
}

export function normalizeAgentWorkspaces(value: unknown): AgentWorkspaces {
  if (!isObject(value) || !isWorkspaceId(value.primary)) throw new Error("工作区设置无效。");
  const extra = value.extra === undefined ? [] : normalizeWorkspaceGrants(value.extra, "附加工作区")
    .filter((grant) => grant.id !== value.primary);
  return { primary: value.primary, ...(extra.length ? { extra } : {}) };
}

/**
 * A path relative to a workspace root, as the file panel sends it: "" is the
 * root; segments are separated by "/". Returns the normalized segments, or
 * null for anything that could leave the root (absolute paths, "..", NUL).
 */
export function workspaceRelativePath(value: unknown): string[] | null {
  if (typeof value !== "string" || value.length > 4096 || value.includes("\0") || value.includes("\\")) return null;
  if (value.startsWith("/")) return null;
  const segments = value.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.some((segment) => segment === ".." || hasControl(segment) || segment.length > 255)) return null;
  return segments;
}

/** A file or folder name typed in the file panel (no separators). */
export function isEntryName(name: unknown): name is string {
  return typeof name === "string" && name.length > 0 && name.length <= 255 && name !== "." && name !== ".."
    && !name.includes("/") && !name.includes("\\") && !hasControl(name);
}

/** The pinned group notes file in a group workspace. */
export const NOTES_FILE = "NOTES.md";
