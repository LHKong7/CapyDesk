/**
 * An agent's memory (docs/multi-session-memory-design.md, parts 2 and 3):
 * its notes (entries) and the summaries of its conversations. Client-safe
 * types, limits and the profile setting; the store is lib/memory/store.ts.
 */

import { isValidCron } from "../tasks/cron";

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

/** The summaries a chat lists and finds: of the agent's own chats (a group's or a task's are for its dreams). */
export const CHAT_TRUSTS: readonly MemoryTrust[] = ["private", "web"];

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
  /** Not one of the agent's chats: where a dream found it (`group:<id>`, `task:<id>`). */
  origin?: string;
  /** The compaction (or dream) summary, when there is one. */
  summary?: string;
  /** The latest request and the start of the latest answer. */
  lastRequest?: string;
  lastAnswer?: string;
  /** Sub-sessions the conversation started: 「title」 (outcome): the start of the answer (part 6). */
  subSessions?: string[];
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

/** Where a dream sends the changes it made: in effect at once (`auto`, undoable) or all waiting for the user (`review`). */
export const DREAM_APPLY = ["auto", "review"] as const;
export type DreamApply = (typeof DREAM_APPLY)[number];

/**
 * Dreaming (docs/multi-session-memory-design.md, part 5): while the agent is
 * idle (by default at night) it reviews its new conversations and tidies its
 * memory, then leaves a wake report.
 */
export interface DreamingSettings {
  enabled: boolean;
  /** Five-field cron, local time; default around 3:00, the minute staggered by agent (`defaultDreamSchedule`). */
  schedule?: string;
  /** All the agent's tabs idle this long before a dream starts (default 30). */
  idleMinutes?: number;
  /** Default `auto`: what private chats show is applied (the wake report can undo it); `review`: everything waits. */
  apply?: DreamApply;
  /** Default: the agent's own model. */
  model?: { provider: string; id: string };
  /** The most one dream may use (review and tidying together). */
  budget?: { tokens?: number; cost?: number };
  /** Also review the agent's group and scheduled task conversations (default both; what they show waits for the user). */
  sources?: { groups?: boolean; tasks?: boolean };
}

export const DREAM_LIMITS = {
  idleMinutes: { default: 30, max: 24 * 60 },
  /** After the scheduled time, look again this often while the agent is busy… */
  retryMinutes: 30,
  /** …until this long after it; then skip the night. */
  windowHours: 4,
  /** Conversations reviewed per dream at most (the rest wait for the next). */
  sessions: 20,
  /** A conversation's new part is summarized in pieces of about this many characters. */
  chunkChars: 24_000,
  /** The tidying run: turns, minutes, memory changes. */
  turns: 40,
  minutes: 15,
  changes: 40,
  /** On the first dream, conversations older than this are left out. */
  lookbackDays: 30,
  /** Wake reports kept (the oldest go). */
  reports: 60,
} as const;

/** The default schedule: daily around 3:00, at a minute of its own for each agent so dreams don't start together. */
export function defaultDreamSchedule(agentId: string): string {
  let hash = 0;
  for (const char of agentId) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return `${hash % 60} 3 * * *`;
}

export function dreamingEnabled(profile: { memory?: MemorySettings }): boolean {
  return profile.memory?.enabled === true && profile.memory.dreaming?.enabled === true;
}

// ---------------------------------------------------------------------------
// Wake reports (`memory/dreams/<YYYY-MM-DD>-<n>.md`)
// ---------------------------------------------------------------------------

export const DREAM_STATUSES = ["done", "partial", "skipped", "aborted", "error"] as const;
export type DreamStatus = (typeof DREAM_STATUSES)[number];

/** An entry a dream added, changed or archived: as it was before (null: added) and after. */
export interface DreamChange {
  id: string;
  action: "added" | "changed" | "archived";
  before: MemoryEntry | null;
  after: MemoryEntry;
  /** The conversations it cites. */
  sessions: string[];
  /** Undone from the wake report. */
  undone?: boolean;
}

/** Not done by the dream: offered to the user (a scheduled task or a skill). */
export interface DreamSuggestion {
  kind: "task" | "skill";
  title: string;
  reason: string;
  /** What the task would ask, or what the skill would say. */
  prompt?: string;
  /** For a task: five-field cron, local time. */
  schedule?: string;
}

export interface DreamReport {
  /** `YYYY-MM-DD-n`, local date. */
  id: string;
  agentId: string;
  trigger: "schedule" | "manual";
  started: string;
  finished: string;
  status: DreamStatus;
  /** Why it stopped early or did nothing (shown as it is). */
  reason?: string;
  /** `provider/id`. */
  model?: string;
  /** The conversations reviewed. */
  sessions: { session: string; title: string; trust: MemoryTrust; origin?: string; label?: string }[];
  /** New conversations left for the next dream. */
  remaining: number;
  usage: { tokens: number; cost: number };
  changes: DreamChange[];
  /** Proposals for the user profile (lib/profile/), as the store answered them. */
  proposals: { id?: string; title: string; outcome: string }[];
  suggestions: DreamSuggestion[];
  /** The version holding all the dream's changes. */
  commit?: string;
  /** The tidying run's last words. */
  notes?: string;
  /** The tidying run's conversation (its run report). */
  runSession?: string;
  /** The user opened it (the chat's banner goes away). */
  seen?: boolean;
}

/** A dream's counts, for the chat's banner and the agent list. */
export function dreamCounts(report: Pick<DreamReport, "changes">) {
  const live = report.changes.filter((change) => !change.undone);
  return {
    added: live.filter((change) => change.action === "added").length,
    changed: live.filter((change) => change.action === "changed").length,
    archived: live.filter((change) => change.action === "archived").length,
    pending: live.filter((change) => change.after.status === "pending").length,
  };
}

/** What the agent list says about an agent's dreams (`AgentSummary.dream`). */
export interface DreamState {
  /** A dream in progress. */
  running?: { phase: "review" | "tidy"; started: string; done: number; total: number };
  /** The next scheduled dream (ISO). */
  next?: string;
  /** Why the scheduled dream that is due hasn't started (it is looked at again at `next`). */
  waiting?: string;
  /** The latest report. */
  last?: { id: string; finished: string; status: DreamStatus; seen: boolean; sessions: number } & ReturnType<typeof dreamCounts>;
}

export const DREAM_STATUS_TEXT: Record<DreamStatus, string> = { done: "完成", partial: "未做完", skipped: "跳过", aborted: "已中止", error: "出错" };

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
  dreaming?: DreamingSettings;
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
  const dreaming = normalizeDreaming(input.dreaming);
  if (dreaming?.enabled && !settings.enabled) throw new Error("梦境需要先打开记忆。");
  if (dreaming) settings.dreaming = dreaming;
  return settings.enabled || Object.keys(settings).length > 1 ? settings : undefined;
}

const MODEL_PART = /^[^\s]{1,200}$/;

/** Validate `memory.dreaming`; undefined when it is off with no other setting. */
function normalizeDreaming(input: unknown): DreamingSettings | undefined {
  if (input === undefined || input === null) return undefined;
  if (!isObject(input) || typeof input.enabled !== "boolean") throw new Error("梦境设置无效。");
  const settings: DreamingSettings = { enabled: input.enabled };
  if (input.schedule !== undefined && input.schedule !== null && input.schedule !== "") {
    if (typeof input.schedule !== "string" || input.schedule.length > 100 || !isValidCron(input.schedule.trim())) {
      throw new Error("梦境的时间（cron 表达式）无效。");
    }
    settings.schedule = input.schedule.trim().replace(/\s+/g, " ");
  }
  if (input.idleMinutes !== undefined && input.idleMinutes !== null && input.idleMinutes !== "") {
    const value = input.idleMinutes;
    if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > DREAM_LIMITS.idleMinutes.max) {
      throw new Error(`空闲时间需为 0 到 ${DREAM_LIMITS.idleMinutes.max} 的整数（分钟）。`);
    }
    if (value !== DREAM_LIMITS.idleMinutes.default) settings.idleMinutes = value as number;
  }
  if (input.apply !== undefined && input.apply !== null) {
    if (!DREAM_APPLY.includes(input.apply as DreamApply)) throw new Error("梦境设置无效。");
    if (input.apply === "review") settings.apply = "review";
  }
  if (input.model !== undefined && input.model !== null) {
    const model = input.model;
    if (!isObject(model) || typeof model.provider !== "string" || typeof model.id !== "string"
      || !MODEL_PART.test(model.provider) || !MODEL_PART.test(model.id)) {
      throw new Error("梦境的模型无效。");
    }
    settings.model = { provider: model.provider, id: model.id };
  }
  if (input.budget !== undefined && input.budget !== null) {
    if (!isObject(input.budget)) throw new Error("梦境的上限无效。");
    const budget: NonNullable<DreamingSettings["budget"]> = {};
    const { tokens, cost } = input.budget;
    if (tokens !== undefined && tokens !== null && tokens !== "" && tokens !== 0) {
      if (!Number.isInteger(tokens) || (tokens as number) < 1000 || (tokens as number) > 100_000_000) throw new Error("梦境的 token 上限需为 1000 到 1 亿之间的整数。");
      budget.tokens = tokens as number;
    }
    if (cost !== undefined && cost !== null && cost !== "" && cost !== 0) {
      if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0 || cost > 1000) throw new Error("梦境的费用上限需为 0 到 1000 美元之间的数。");
      budget.cost = cost;
    }
    if (Object.keys(budget).length) settings.budget = budget;
  }
  if (input.sources !== undefined && input.sources !== null) {
    if (!isObject(input.sources)) throw new Error("梦境设置无效。");
    const sources: NonNullable<DreamingSettings["sources"]> = {};
    for (const key of ["groups", "tasks"] as const) {
      const value = input.sources[key];
      if (value === undefined || value === null) continue;
      if (typeof value !== "boolean") throw new Error("梦境设置无效。");
      if (!value) sources[key] = false;
    }
    if (Object.keys(sources).length) settings.sources = sources;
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
