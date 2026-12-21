/**
 * The files of an agent's memory (docs/multi-session-memory-design.md):
 * entries (`memory/entries/<id>.md`) and session summaries
 * (`memory/sessions/<session id>.md`), Markdown with YAML frontmatter so the
 * user can read and export them as they are. Parsing checks every field: a
 * file someone edited by hand into something else is reported, not used.
 * Pure: only the `yaml` package.
 */
import { parse, stringify } from "yaml";

import {
  MEMORY_KINDS,
  MEMORY_LIMITS,
  MEMORY_STATUSES,
  MEMORY_TRUSTS,
  SUMMARY_LEVELS,
  isMemoryId,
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
    ...(summary.lastRequest ? { last_request: summary.lastRequest } : {}),
    ...(summary.lastAnswer ? { last_answer: summary.lastAnswer } : {}),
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
    ...(summary ? { summary } : {}),
    ...(lastRequest ? { lastRequest } : {}),
    ...(lastAnswer ? { lastAnswer } : {}),
  };
}
