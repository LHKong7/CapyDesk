/**
 * An agent's memory (docs/multi-session-memory-design.md, parts 2 and 3):
 * its notes (entries) and the summaries of its conversations. Client-safe
 * types, limits and the profile setting; the store is lib/memory/store.ts.
 */

export const MEMORY_KINDS = ["preference", "fact", "lesson", "todo"] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

/** `pending`: waiting for the user to confirm (never in the prompt); `archived`: forgotten, still searchable. */
export const MEMORY_STATUSES = ["active", "pending", "archived"] as const;
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

export type MemoryAuthor = "agent" | "user" | "dream";

/**
 * How far what an entry or summary came from can be trusted: a private chat,
 * a group, a scheduled task, or a chat that read web pages.
 */
export const MEMORY_TRUSTS = ["private", "group", "task", "web"] as const;
export type MemoryTrust = (typeof MEMORY_TRUSTS)[number];

export interface MemoryEntry {
  /** `m-` and six lowercase letters or digits. */
  id: string;
  kind: MemoryKind;
  title: string;
  body: string;
  status: MemoryStatus;
  pinned: boolean;
  /** `agent`, or `workspace:<id>`: only in sessions that have that workspace. */
  scope: string;
  by: MemoryAuthor;
  source: { sessions: string[]; trust: MemoryTrust };
  /** ISO times. */
  created: string;
  updated: string;
  /** Counts the entry's changes; a change must name the revision it read. */
  revision: number;
  uses: number;
  lastUsed: string | null;
  /** A date (YYYY-MM-DD) after which a todo is archived and a fact no longer shown. */
  expires: string | null;
}

/** An entry file that didn't parse: shown in the memory panel, never in the prompt. */
export interface BrokenEntry {
  id: string;
  file: string;
  error: string;
}

export const SUMMARY_LEVELS = ["light", "compaction", "dream"] as const;
export type SummaryLevel = (typeof SUMMARY_LEVELS)[number];
export type SessionOutcome = "done" | "partial" | "aborted" | "error";

/** What one conversation did (`memory/sessions/<session id>.md`). */
export interface SessionSummary {
  session: string;
  title: string;
  started: string;
  updated: string;
  level: SummaryLevel;
  /** The latest entry a dream reviewed (part 5). */
  dreamedThrough?: string;
  workspaces: string[];
  /** Files its runs changed, as "workspace name/path". */
  files: string[];
  outcome: SessionOutcome;
  trust: MemoryTrust;
  /** The compaction (or dream) summary, when there is one. */
  summary?: string;
  /** The latest request and the start of the latest answer. */
  lastRequest?: string;
  lastAnswer?: string;
}

export const MEMORY_LIMITS = {
  title: 80,
  body: 600,
  /** Active and pending entries; past this the least recently used go to the archive. */
  entries: 500,
  coreTokens: { default: 1500, max: 4000 },
  recentSessions: { default: 5, max: 20 },
  /** Entries not used or changed for this long leave the prompt (pinned ones stay). */
  staleDays: 90,
} as const;

/** The profile's `memory` setting. */
export interface MemorySettings {
  /** Memory tools, the `<agent_memory>` section, summaries, recent sessions and recall tools. */
  enabled: boolean;
  /** Tokens for the entries in the system prompt (default 1500, 0–4000). */
  coreTokens?: number;
  /** Earlier conversations listed in a new one (default 5, 0: none). */
  recentSessions?: number;
  /** Whether the agent reads its memory as a group member (default true). */
  inGroups?: boolean;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate a profile's `memory`; undefined when it is off with no other setting. */
export function normalizeMemorySettings(input: unknown): MemorySettings | undefined {
  if (input === undefined || input === null) return undefined;
  if (!isObject(input) || typeof input.enabled !== "boolean") throw new Error("记忆设置无效。");
  const settings: MemorySettings = { enabled: input.enabled };
  const integer = (value: unknown, max: number, message: string) => {
    if (value === undefined || value === null || value === "") return undefined;
    if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > max) throw new Error(message);
    return value as number;
  };
  const core = integer(input.coreTokens, MEMORY_LIMITS.coreTokens.max, `常驻记忆的预算需为 0 到 ${MEMORY_LIMITS.coreTokens.max} 的整数。`);
  if (core !== undefined && core !== MEMORY_LIMITS.coreTokens.default) settings.coreTokens = core;
  const recent = integer(input.recentSessions, MEMORY_LIMITS.recentSessions.max, `最近会话数需为 0 到 ${MEMORY_LIMITS.recentSessions.max} 的整数。`);
  if (recent !== undefined && recent !== MEMORY_LIMITS.recentSessions.default) settings.recentSessions = recent;
  if (input.inGroups !== undefined && input.inGroups !== null) {
    if (typeof input.inGroups !== "boolean") throw new Error("记忆设置无效。");
    if (!input.inGroups) settings.inGroups = false;
  }
  return settings.enabled || Object.keys(settings).length > 1 ? settings : undefined;
}

export function memoryEnabled(profile: { memory?: MemorySettings }): boolean {
  return profile.memory?.enabled === true;
}

export const KIND_TEXT: Record<MemoryKind, string> = { preference: "偏好", fact: "事实", lesson: "经验", todo: "待办" };
export const STATUS_TEXT: Record<MemoryStatus, string> = { active: "有效", pending: "待确认", archived: "已归档" };
export const TRUST_TEXT: Record<MemoryTrust, string> = { private: "私聊", group: "群组", task: "定时任务", web: "含网页内容的会话" };
export const AUTHOR_TEXT: Record<MemoryAuthor, string> = { agent: "agent", user: "用户", dream: "梦境" };
export const OUTCOME_TEXT: Record<SessionOutcome, string> = { done: "完成", partial: "未做完", aborted: "已停止", error: "出错" };

/** What the user changes in the memory panel. */
export interface MemoryEntryInput {
  kind: MemoryKind;
  title: string;
  body: string;
  pinned?: boolean;
  scope?: string;
  expires?: string | null;
}

const ID = /^m-[a-z0-9]{6}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const SCOPE = /^(agent|workspace:[a-z0-9][a-z0-9-]{0,63})$/;

export function isMemoryId(id: unknown): id is string {
  return typeof id === "string" && ID.test(id);
}

const hasControl = (text: string) => [...text].some((char) => {
  const code = char.charCodeAt(0);
  return (code < 32 && char !== "\n" && char !== "\t") || code === 127;
});

/**
 * Check an entry's fields (from a tool call or the memory panel); returns
 * them cleaned up, or throws an error the caller can show (in English for
 * the agent: `english`).
 */
export function checkEntryInput(input: unknown, english = false): MemoryEntryInput {
  const say = (zh: string, en: string) => new Error(english ? en : zh);
  if (!isObject(input)) throw say("记忆条目无效。", "Invalid memory entry.");
  if (!MEMORY_KINDS.includes(input.kind as MemoryKind)) throw say("请选择类型。", `kind must be one of ${MEMORY_KINDS.join(", ")}.`);
  const title = typeof input.title === "string" ? input.title.replace(/\s+/g, " ").trim() : "";
  if (!title) throw say("请填写标题。", "Give the entry a short title.");
  if ([...title].length > MEMORY_LIMITS.title) throw say(`标题最多 ${MEMORY_LIMITS.title} 个字。`, `The title is at most ${MEMORY_LIMITS.title} characters.`);
  const body = typeof input.body === "string" ? input.body.replace(/\r\n/g, "\n").trim() : "";
  if (!body) throw say("请填写内容。", "Give the entry a text.");
  if ([...body].length > MEMORY_LIMITS.body) {
    throw say(`内容最多 ${MEMORY_LIMITS.body} 个字。`, `The text is at most ${MEMORY_LIMITS.body} characters: keep one point per entry, short.`);
  }
  if (hasControl(title) || hasControl(body)) throw say("内容里有无效字符。", "The entry contains control characters.");
  const result: MemoryEntryInput = { kind: input.kind as MemoryKind, title, body };
  if (input.pinned !== undefined) {
    if (typeof input.pinned !== "boolean") throw say("置顶设置无效。", "pinned must be true or false.");
    result.pinned = input.pinned;
  }
  if (input.scope !== undefined && input.scope !== null && input.scope !== "") {
    if (typeof input.scope !== "string" || !SCOPE.test(input.scope)) throw say("范围无效。", "scope must be \"agent\" or \"workspace:<id>\".");
    result.scope = input.scope;
  }
  if (input.expires !== undefined) {
    if (input.expires === null || input.expires === "") result.expires = null;
    else if (typeof input.expires !== "string" || !DATE.test(input.expires) || Number.isNaN(Date.parse(input.expires))) {
      throw say("到期日无效。", "expires must be a date, YYYY-MM-DD.");
    } else result.expires = input.expires;
  }
  return result;
}

/** A rough token count: CJK characters count one each, other text one per four characters. */
export function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const char of text) {
    if (/[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/.test(char)) cjk++;
    else other++;
  }
  return cjk + Math.ceil(other / 4);
}

/** Tools whose results come from web pages: a conversation that used one is `web` (less trusted). */
export function isWebTool(name: string): boolean {
  if (name.startsWith("browser_")) return true;
  // An MCP tool (mcp__<server>__<tool>) that fetches or searches the web.
  const tool = name.includes("__") ? name.slice(name.lastIndexOf("__") + 2) : name;
  return /(^|_)(fetch|web|browse|http|scrape|crawl)(_|$)/i.test(tool);
}
