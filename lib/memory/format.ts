/**
 * The files of an agent's memory (docs/multi-session-memory-design.md):
 * entries (`memory/entries/<id>.md`), session summaries
 * (`memory/sessions/<session id>.md`) and wake reports
 * (`memory/dreams/<id>.md`), Markdown with YAML frontmatter so the
 * user can read and export them as they are. Parsing checks every field: a
 * file someone edited by hand into something else is reported, not used.
 * Pure: only the `yaml` package.
 */
import { parse, stringify } from "yaml";

import {
  DREAM_STATUS_TEXT,
  DREAM_STATUSES,
  KIND_TEXT,
  MEMORY_KINDS,
  MEMORY_LIMITS,
  MEMORY_STATUSES,
  MEMORY_TRUSTS,
  SUMMARY_LEVELS,
  isMemoryId,
  type DreamChange,
  type DreamReport,
  type DreamStatus,
  type DreamSuggestion,
  type MemoryAuthor,
  type MemoryEntry,
  type MemoryKind,
  type MemoryStatus,
  type MemoryTrust,
  type SessionOutcome,
  type SessionSummary,
  type SummaryLevel,
} from "./memory-config";

const YAML = { version: "1.2", schema: "core" } as const;
const OUTCOMES: SessionOutcome[] = ["done", "partial", "aborted", "error"];
const AUTHORS: MemoryAuthor[] = ["agent", "user", "dream"];

function split(text: string): { frontmatter: Record<string, unknown>; body: string } {
  const source = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(source);
  if (!match) throw new Error("no frontmatter");
  const value = parse(match[1], YAML) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("the frontmatter is not a mapping");
  return { frontmatter: value as Record<string, unknown>, body: source.slice(match[0].length).trim() };
}

function join(frontmatter: Record<string, unknown>, body: string): string {
  return `---\n${stringify(frontmatter, { ...YAML, lineWidth: 0 }).trimEnd()}\n---\n${body.trim()}\n`;
}

const text = (value: unknown, field: string): string => {
  if (typeof value !== "string") throw new Error(`${field} is missing`);
  return value;
};
const time = (value: unknown, field: string): string => {
  const result = text(value, field);
  if (Number.isNaN(Date.parse(result))) throw new Error(`${field} is not a time`);
  return result;
};
const strings = (value: unknown, field: string): string[] => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw new Error(`${field} is not a list`);
  return value as string[];
};

export function serializeEntry(entry: MemoryEntry): string {
  return join({
    id: entry.id,
    kind: entry.kind,
    title: entry.title,
    status: entry.status,
    pinned: entry.pinned,
    scope: entry.scope,
    by: entry.by,
    source: { sessions: entry.source.sessions, trust: entry.source.trust },
    created: entry.created,
    updated: entry.updated,
    revision: entry.revision,
    uses: entry.uses,
    last_used: entry.lastUsed,
    expires: entry.expires,
  }, entry.body);
}

/** Sub-sessions kept in one conversation's summary (the latest). */
export const SUB_SESSION_LINES = 10;

/** An entry file; throws with what is wrong. */
export function parseEntry(file: string): MemoryEntry {
  const { frontmatter: fm, body } = split(file);
  if (!isMemoryId(fm.id)) throw new Error("id is not a memory id");
  if (!MEMORY_KINDS.includes(fm.kind as MemoryKind)) throw new Error("kind is unknown");
  if (!MEMORY_STATUSES.includes(fm.status as MemoryStatus)) throw new Error("status is unknown");
  const title = text(fm.title, "title").trim();
  if (!title || [...title].length > MEMORY_LIMITS.title * 2) throw new Error("title is empty or too long");
  if (!body) throw new Error("the text is empty");
  if ([...body].length > MEMORY_LIMITS.body * 2) throw new Error("the text is too long");
  const scope = fm.scope === undefined ? "agent" : text(fm.scope, "scope");
  if (scope !== "agent" && !/^workspace:[a-z0-9][a-z0-9-]{0,63}$/.test(scope)) throw new Error("scope is unknown");
  const by = AUTHORS.includes(fm.by as MemoryAuthor) ? (fm.by as MemoryAuthor) : "user";
  const origin = fm.source && typeof fm.source === "object" && !Array.isArray(fm.source) ? (fm.source as Record<string, unknown>) : {};
  const trust = MEMORY_TRUSTS.includes(origin.trust as MemoryTrust) ? (origin.trust as MemoryTrust) : "private";
  const revision = fm.revision === undefined ? 1 : fm.revision;
  if (!Number.isInteger(revision) || (revision as number) < 1) throw new Error("revision is not a positive integer");
  const uses = Number.isInteger(fm.uses) && (fm.uses as number) >= 0 ? (fm.uses as number) : 0;
  const lastUsed = typeof fm.last_used === "string" && !Number.isNaN(Date.parse(fm.last_used)) ? fm.last_used : null;
  const expires = typeof fm.expires === "string" && /^\d{4}-\d{2}-\d{2}$/.test(fm.expires) ? fm.expires : null;
  return {
    id: fm.id as string,
    kind: fm.kind as MemoryKind,
    title,
    body,
    status: fm.status as MemoryStatus,
    pinned: fm.pinned === true,
    scope,
    by,
    source: { sessions: strings(origin.sessions, "source.sessions").slice(0, 20), trust },
    created: time(fm.created, "created"),
    updated: time(fm.updated, "updated"),
    revision: revision as number,
    uses,
    lastUsed,
    expires,
  };
}

export function serializeSummary(summary: SessionSummary): string {
  const body: string[] = [];
  if (summary.summary) body.push(summary.summary.trim());
  const latest: string[] = [];
  if (summary.lastRequest) latest.push(`最近的请求：${summary.lastRequest}`);
  if (summary.lastAnswer) latest.push(`最后的回答：${summary.lastAnswer}`);
  if (latest.length) body.push(`## 最近\n\n${latest.join("\n")}`);
  return join({
    session: summary.session,
    title: summary.title,
    started: summary.started,
    updated: summary.updated,
    level: summary.level,
    ...(summary.dreamedThrough ? { dreamed_through: summary.dreamedThrough } : {}),
    workspaces: summary.workspaces,
    files: summary.files,
    outcome: summary.outcome,
    trust: summary.trust,
    ...(summary.origin ? { origin: summary.origin } : {}),
    ...(summary.lastRequest ? { last_request: summary.lastRequest } : {}),
    ...(summary.lastAnswer ? { last_answer: summary.lastAnswer } : {}),
    ...(summary.subSessions?.length ? { sub_sessions: summary.subSessions } : {}),
  }, body.join("\n\n"));
}

/** A summary file; throws with what is wrong. */
export function parseSummary(source: string): SessionSummary {
  const { frontmatter: fm, body } = split(source);
  const session = text(fm.session, "session");
  if (!/^[0-9a-f-]{36}$/.test(session)) throw new Error("session is not a session id");
  const level = SUMMARY_LEVELS.includes(fm.level as SummaryLevel) ? (fm.level as SummaryLevel) : "light";
  const lastRequest = typeof fm.last_request === "string" ? fm.last_request : undefined;
  const lastAnswer = typeof fm.last_answer === "string" ? fm.last_answer : undefined;
  // The body is the summary, then the "最近" part written from last_request/last_answer.
  const summary = body.replace(/(?:^|\n\n)## 最近\n[\s\S]*$/, "").trim();
  return {
    session,
    title: text(fm.title, "title"),
    started: time(fm.started, "started"),
    updated: time(fm.updated, "updated"),
    level,
    ...(typeof fm.dreamed_through === "string" ? { dreamedThrough: fm.dreamed_through } : {}),
    workspaces: strings(fm.workspaces, "workspaces"),
    files: strings(fm.files, "files"),
    outcome: OUTCOMES.includes(fm.outcome as SessionOutcome) ? (fm.outcome as SessionOutcome) : "done",
    trust: MEMORY_TRUSTS.includes(fm.trust as MemoryTrust) ? (fm.trust as MemoryTrust) : "private",
    ...(typeof fm.origin === "string" && /^(group|task):[a-z0-9-]{1,64}$/.test(fm.origin) ? { origin: fm.origin } : {}),
    ...(summary ? { summary } : {}),
    ...(lastRequest ? { lastRequest } : {}),
    ...(lastAnswer ? { lastAnswer } : {}),
    ...(Array.isArray(fm.sub_sessions) && fm.sub_sessions.length
      ? { subSessions: fm.sub_sessions.filter((line): line is string => typeof line === "string").slice(0, SUB_SESSION_LINES) }
      : {}),
  };
}

// --- wake reports --------------------------------------------------------------

const CHANGE_VERB = { added: "新增", changed: "修改", archived: "归档" } as const;

function entryBrief(entry: MemoryEntry): string {
  return `${KIND_TEXT[entry.kind]}「${entry.title}」：${entry.body.replace(/\s+/g, " ")}`;
}

/**
 * A wake report: everything in the frontmatter (the entries before and
 * after, so a change can be undone without git), a readable account below.
 */
export function serializeDreamReport(report: DreamReport): string {
  const lines: string[] = [`# 梦境 ${report.id}`, ""];
  lines.push(`${report.started.slice(0, 16).replace("T", " ")} 开始，${DREAM_STATUS_TEXT[report.status]}${report.reason ? `：${report.reason}` : "。"}`);
  if (report.model) lines.push(`模型：${report.model}；用量：${report.usage.tokens} tokens，${report.usage.cost.toFixed(4)} 美元。`);
  if (report.sessions.length) {
    lines.push("", `## 回顾的会话（${report.sessions.length}）`, "");
    for (const item of report.sessions) lines.push(`- ${item.title}${item.label ? `（${item.label}）` : ""} · ${item.session}`);
    if (report.remaining) lines.push(`- 还有 ${report.remaining} 个留到下次。`);
  }
  if (report.changes.length) {
    lines.push("", "## 记忆的改动", "");
    for (const change of report.changes) {
      const state = change.undone ? "（已撤销）" : change.after.status === "pending" ? "（待确认）" : "";
      lines.push(`- ${CHANGE_VERB[change.action]}${state} ${entryBrief(change.after)}`);
      if (change.action === "changed" && change.before) lines.push(`  - 原来：${entryBrief(change.before)}`);
    }
  }
  if (report.proposals.length) {
    lines.push("", "## 向用户资料的提议", "");
    for (const item of report.proposals) lines.push(`- ${item.title}（${item.outcome}）`);
  }
  if (report.suggestions.length) {
    lines.push("", "## 建议", "");
    for (const item of report.suggestions) lines.push(`- ${item.kind === "task" ? "定时任务" : "技能"}「${item.title}」：${item.reason}`);
  }
  if (report.notes) lines.push("", "## 梦境的话", "", report.notes);
  return join({ ...report } as unknown as Record<string, unknown>, lines.join("\n"));
}

function isEntry(value: unknown): value is MemoryEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as MemoryEntry;
  return isMemoryId(entry.id) && MEMORY_KINDS.includes(entry.kind) && typeof entry.title === "string" && typeof entry.body === "string"
    && MEMORY_STATUSES.includes(entry.status) && Number.isInteger(entry.revision);
}

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** A wake report file; throws with what is wrong. */
export function parseDreamReport(source: string): DreamReport {
  const { frontmatter: fm } = split(source);
  const id = text(fm.id, "id");
  if (!/^\d{4}-\d{2}-\d{2}-\d{1,3}$/.test(id)) throw new Error("id is not a report id");
  if (!DREAM_STATUSES.includes(fm.status as DreamStatus)) throw new Error("status is unknown");
  const changes: DreamChange[] = list(fm.changes).flatMap((item) => {
    const change = (item ?? {}) as Partial<DreamChange>;
    if (!isEntry(change.after) || (change.before !== null && !isEntry(change.before))) return [];
    if (change.action !== "added" && change.action !== "changed" && change.action !== "archived") return [];
    return [{
      id: change.after.id,
      action: change.action,
      before: change.before ?? null,
      after: change.after,
      sessions: list(change.sessions).filter((session): session is string => typeof session === "string"),
      ...(change.undone === true ? { undone: true } : {}),
    }];
  });
  const usage = fm.usage && typeof fm.usage === "object" ? (fm.usage as Record<string, unknown>) : {};
  return {
    id,
    agentId: text(fm.agentId, "agentId"),
    trigger: fm.trigger === "manual" ? "manual" : "schedule",
    started: time(fm.started, "started"),
    finished: time(fm.finished, "finished"),
    status: fm.status as DreamStatus,
    ...(typeof fm.reason === "string" ? { reason: fm.reason } : {}),
    ...(typeof fm.model === "string" ? { model: fm.model } : {}),
    sessions: list(fm.sessions).flatMap((item) => {
      const value = (item ?? {}) as DreamReport["sessions"][number];
      if (typeof value.session !== "string" || typeof value.title !== "string") return [];
      return [{
        session: value.session,
        title: value.title,
        trust: MEMORY_TRUSTS.includes(value.trust) ? value.trust : "private",
        ...(typeof value.origin === "string" ? { origin: value.origin } : {}),
        ...(typeof value.label === "string" ? { label: value.label } : {}),
      }];
    }),
    remaining: Number.isInteger(fm.remaining) ? (fm.remaining as number) : 0,
    usage: { tokens: Number(usage.tokens) || 0, cost: Number(usage.cost) || 0 },
    changes,
    proposals: list(fm.proposals).flatMap((item) => {
      const value = (item ?? {}) as DreamReport["proposals"][number];
      return typeof value.title === "string" && typeof value.outcome === "string"
        ? [{ ...(typeof value.id === "string" ? { id: value.id } : {}), title: value.title, outcome: value.outcome }]
        : [];
    }),
    suggestions: list(fm.suggestions).flatMap((item) => {
      const value = (item ?? {}) as DreamSuggestion;
      if ((value.kind !== "task" && value.kind !== "skill") || typeof value.title !== "string" || typeof value.reason !== "string") return [];
      return [{
        kind: value.kind,
        title: value.title,
        reason: value.reason,
        ...(typeof value.prompt === "string" ? { prompt: value.prompt } : {}),
        ...(typeof value.schedule === "string" ? { schedule: value.schedule } : {}),
      }];
    }),
    ...(typeof fm.commit === "string" ? { commit: fm.commit } : {}),
    ...(typeof fm.notes === "string" ? { notes: fm.notes } : {}),
    ...(typeof fm.runSession === "string" ? { runSession: fm.runSession } : {}),
    ...(fm.seen === true ? { seen: true } : {}),
  };
}
