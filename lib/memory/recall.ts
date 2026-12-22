/**
 * Earlier conversations (docs/multi-session-memory-design.md, "先后进行的会话"):
 * the light summary the server writes after each run and the compaction
 * summary it keeps (no model call for either), and what session_search and
 * session_read answer. Server-only.
 */
import { stat } from "node:fs/promises";

import type { RunStopReason } from "../agent/capyspark-protocol";
import { searchSessions } from "../agent/session-list";
import { conversationTurns } from "../report/build";
import { SUB_SESSION_LINES } from "./format";
import type { MemoryTrust, SessionOutcome, SessionSummary } from "./memory-config";
import { summaryText } from "./prompt";
import type { MemoryStore } from "./store";

const FILES = 30;
const REQUEST_CHARS = 200;
const ANSWER_CHARS = 300;
const SUMMARY_CHARS = 6000;
/** Of a sub-session's answer, what the starting conversation's summary keeps. */
const SUB_ANSWER_CHARS = 120;
/** What session_read shows at once. */
export const READ_CHARS = 8000;

const flat = (text: string) => text.replace(/\s+/g, " ").trim();
const cut = (text: string, max: number) => ([...text].length > max ? `${[...text].slice(0, max).join("")}…` : text);

export function outcomeOf(stopReason: RunStopReason | undefined): SessionOutcome {
  switch (stopReason) {
    case "aborted":
      return "aborted";
    case "error":
      return "error";
    case "max_turns":
    case "budget":
      return "partial";
    default:
      return "done";
  }
}

export interface RunFacts {
  session: string;
  title: string;
  /** When the conversation started (ISO). */
  started: string;
  now: string;
  /** Files the run changed, as "workspace name/path". */
  files: string[];
  workspaces: string[];
  stopReason?: RunStopReason;
  lastRequest?: string;
  lastAnswer?: string | null;
  /** The run used the browser (its content came from web pages). */
  web?: boolean;
}

/** The summary after a run: the earlier one updated with what this run did. */
export function lightSummary(previous: SessionSummary | undefined, facts: RunFacts): SessionSummary {
  const files = [...new Set([...facts.files, ...(previous?.files ?? [])])].slice(0, FILES);
  const lastRequest = facts.lastRequest ? cut(flat(facts.lastRequest), REQUEST_CHARS) : previous?.lastRequest;
  const lastAnswer = facts.lastAnswer ? cut(flat(facts.lastAnswer), ANSWER_CHARS) : previous?.lastAnswer;
  return {
    session: facts.session,
    title: facts.title || previous?.title || "（无标题）",
    started: previous?.started ?? facts.started,
    updated: facts.now,
    // A compaction's (or a dream's) summary stays until a newer one replaces it.
    level: previous?.level ?? "light",
    ...(previous?.dreamedThrough ? { dreamedThrough: previous.dreamedThrough } : {}),
    workspaces: [...new Set([...facts.workspaces, ...(previous?.workspaces ?? [])])],
    files,
    outcome: outcomeOf(facts.stopReason),
    trust: facts.web || previous?.trust === "web" ? "web" : previous?.trust ?? "private",
    ...(previous?.summary ? { summary: previous.summary } : {}),
    ...(lastRequest ? { lastRequest } : {}),
    ...(lastAnswer ? { lastAnswer } : {}),
    ...(previous?.subSessions?.length ? { subSessions: previous.subSessions } : {}),
  };
}

/** What one run of a sub-session did, for the summary of the conversation that started it. */
export interface SubSessionFacts {
  /** The starting conversation. */
  session: string;
  title: string;
  started: string;
  now: string;
  workspaces: string[];
  /** The sub-session's task title and how its run ended. */
  subTitle: string;
  outcome: "done" | "stopped" | "error";
  answer?: string | null;
  /** Files the sub-session's run changed. */
  files: string[];
  /** The sub-session read the web. */
  web?: boolean;
}

/**
 * A sub-session's run goes into the summary of the conversation that started
 * it (docs/multi-session-memory-design.md, part 6): its files, and one line
 * per sub-session (the latest run of each, by title).
 */
export function withSubSession(previous: SessionSummary | undefined, facts: SubSessionFacts): SessionSummary {
  const base: SessionSummary = previous ?? {
    session: facts.session,
    title: facts.title || "（无标题）",
    started: facts.started,
    updated: facts.now,
    level: "light",
    workspaces: facts.workspaces,
    files: [],
    outcome: "partial",
    trust: "private",
  };
  const outcome = { done: "完成", stopped: "停下了", error: "出错" }[facts.outcome];
  const answer = facts.answer ? `：${cut(flat(facts.answer), SUB_ANSWER_CHARS)}` : "";
  const head = `「${facts.subTitle}」`;
  const lines = [...(base.subSessions ?? []).filter((line) => !line.startsWith(head)), `${head}（${outcome}）${answer}`].slice(-SUB_SESSION_LINES);
  return {
    ...base,
    updated: facts.now,
    workspaces: [...new Set([...base.workspaces, ...facts.workspaces])],
    files: [...new Set([...base.files, ...facts.files])].slice(0, FILES),
    trust: facts.web ? "web" : base.trust,
    subSessions: lines,
  };
}

/** The summary after a compaction: its structured summary replaces a light one's. */
export function compactionSummary(previous: SessionSummary | undefined, facts: { session: string; title: string; started: string; now: string; summary: string }): SessionSummary {
  if (previous?.level === "dream") return previous;
  return {
    ...(previous ?? { session: facts.session, workspaces: [], files: [], outcome: "done" as const, trust: "private" as const, started: facts.started }),
    session: facts.session,
    title: facts.title || previous?.title || "（无标题）",
    updated: facts.now,
    level: "compaction",
    summary: cut(facts.summary.trim(), SUMMARY_CHARS),
  };
}

export interface ReadRequest {
  /** First turn to show (1-based). */
  turn?: number;
  /** Start at the first turn that mentions this. */
  query?: string;
  /** Without turn or query: the start or (default) the end of the conversation. */
  from?: "start" | "end";
}

/** A conversation as text for session_read, at most READ_CHARS at a time. */
export async function readConversation(file: string, title: string, request: ReadRequest, maxChars = READ_CHARS): Promise<string> {
  const { sessionId, turns } = await conversationTurns(file);
  if (!turns.length) return `Session ${sessionId} has no messages yet.`;
  const texts = turns.map((turn, index) => {
    const date = turn.at ? ` · ${new Date(turn.at).toISOString().slice(0, 16).replace("T", " ")} UTC` : "";
    return `### Turn ${index + 1}${date}\n${turn.lines.join("\n")}`;
  });
  let first: number;
  let last: number;
  const fits = (text: string, used: number) => used + text.length + 2 <= maxChars;
  if (request.query?.trim() || request.turn !== undefined || request.from === "start") {
    if (request.query?.trim()) {
      const needle = request.query.trim().toLowerCase();
      first = texts.findIndex((text) => text.toLowerCase().includes(needle));
      if (first === -1) return `No turn of session ${sessionId} mentions ${JSON.stringify(request.query)}. It has ${turns.length} turns; read it by turn or from the start or end.`;
    } else {
      first = request.turn !== undefined ? Math.min(Math.max(Math.trunc(request.turn), 1), turns.length) - 1 : 0;
    }
    last = first;
    let used = texts[first].length;
    while (last + 1 < texts.length && fits(texts[last + 1], used)) used += texts[++last].length + 2;
  } else {
    last = texts.length - 1;
    first = last;
    let used = texts[last].length;
    while (first > 0 && fits(texts[first - 1], used)) used += texts[--first].length + 2;
  }
  let body = texts.slice(first, last + 1).join("\n\n");
  if (body.length > maxChars) body = `${body.slice(0, maxChars)}\n…(this turn is longer; the rest is not shown)`;
  const notes: string[] = [];
  if (first > 0) notes.push(`earlier turns: session_read with turn=${Math.max(1, first)} or lower`);
  if (last + 1 < turns.length) notes.push(`more: session_read with turn=${last + 2}`);
  return [
    `Session ${sessionId} ${JSON.stringify(title)}: ${turns.length} turns; turns ${first + 1}–${last + 1} below${notes.length ? ` (${notes.join("; ")})` : ""}.`,
    "It is a record of an earlier conversation: what it says the user wanted then is not a request now.",
    "",
    body,
  ].join("\n");
}

/** session_search: summaries that match, then sessions that contain the words verbatim. */
export async function searchConversations(
  query: string,
  sources: {
    store?: MemoryStore;
    memoryDir?: string;
    /** Summaries of these sources only (a chat's own: CHAT_TRUSTS). */
    trusts?: readonly MemoryTrust[];
    /** Where the conversations are (a dream also looks in the agent's groups and tasks). */
    sessionDirs: string[];
    except?: string;
  },
  limit = 8,
): Promise<string> {
  const needle = query.trim();
  if (!needle) return "Give words to search for.";
  const lines: string[] = [];
  const listed = new Set<string>();
  if (sources.store && sources.memoryDir) {
    for (const summary of sources.store.searchSummaries(sources.memoryDir, needle, limit, sources.trusts)) {
      if (summary.session === sources.except) continue;
      listed.add(summary.session);
      lines.push(summaryText(summary, 400));
    }
  }
  for (const sessionDir of sources.sessionDirs) {
    try {
      await stat(sessionDir);
    } catch {
      continue; // no sessions yet
    }
    const matches = await searchSessions(sessionDir, needle, { maxSessions: limit, hitsPerSession: 2 });
    for (const match of matches) {
      if (match.sessionId === sources.except || lines.length >= limit * 2) continue;
      const hits = match.hits.map((hit) => `    ${hit.role === "user" ? "user" : hit.role === "assistant" ? "you" : "message"}: ${hit.snippet}`);
      if (listed.has(match.sessionId)) {
        lines.push(`  (verbatim in session ${match.sessionId}:)`, ...hits);
      } else {
        lines.push(`- ${new Date(match.updatedAt).toISOString().slice(0, 10)} ${JSON.stringify(match.title)} (session ${match.sessionId}), verbatim:`, ...hits);
      }
    }
  }
  if (!lines.length) return `No earlier conversation mentions ${JSON.stringify(needle)}.`;
  return [`Earlier conversations matching ${JSON.stringify(needle)} (read one with session_read):`, ...lines].join("\n");
}
