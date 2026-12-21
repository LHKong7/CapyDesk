/**
 * The server's answers to CapySpark's memory module (capyspark/modules/memory.ts;
 * docs/multi-session-memory-design.md, parts 2 and 3): the prompt sections,
 * memory_save, memory_forget, memory_search, session_search and session_read,
 * for one memory and one asking instance. Server-only; the registry (and an
 * agent test, with its throwaway memory) says which memory and what it may do.
 */
import type { MemoryReply, MemoryRequest } from "../agent/approval-shared";
import { findSession, sessionTitle } from "../agent/session-list";
import { checkEntryInput, MEMORY_KINDS, MEMORY_LIMITS, type MemoryEntry, type MemoryKind, type MemorySettings } from "./memory-config";
import { entryLine, summaryText } from "./prompt";
import { readConversation, searchConversations } from "./recall";
import { MemoryError, type MemoryStore, type SaveOutcome } from "./store";

export interface MemoryToolContext {
  store: MemoryStore;
  /** The memory's directory (agents/<id>/memory). */
  dir: string;
  /** Not in a group or a scheduled task, which only read memory. */
  writable: boolean;
  settings: MemorySettings;
  /** The asking instance's workspaces (entries scoped to a workspace). */
  workspaces: string[];
  /** Where the asking instance's own conversations are. */
  sessionDir: string;
  /** Summaries are of the agent's own chats: a group member or a task doesn't see them. */
  summaries: boolean;
  /** The version author ("名称 · 会话 2"). */
  author: string;
  /** The asking conversation read web pages (as the server saw it). */
  web?: boolean;
  /** Memory changed: tell the browser. */
  changed?: () => void;
  /** User profile entries that say about the same (as the profile shows them), to point out a copy. */
  profileSimilar?: (text: string) => string[];
}

const SHOWN_ID = /^- \[(m-[a-z0-9]{6})[,\]]/gm;

function errorText(error: unknown): string {
  if (error instanceof MemoryError) return error.english;
  return error instanceof Error ? error.message : String(error);
}

const revisionsOf = (entries: MemoryEntry[]) => Object.fromEntries(entries.map((entry) => [entry.id, entry.revision]));
const day = (iso: string) => iso.slice(0, 10);

function saveText(outcome: SaveOutcome): string {
  const { entry } = outcome;
  const lines = [`${outcome.created ? "Saved" : "Changed"} ${entry.id} (${entry.kind}, ${JSON.stringify(entry.title)}).`];
  if (entry.status === "pending") lines.push("It waits for the user to confirm it before it is used.");
  if (entry.source.trust === "web") lines.push("It is marked as coming from a conversation that read web pages.");
  if (outcome.similar.length) {
    lines.push("Similar entries are already saved; if one is the same thing, change it instead (memory_save with its id) and archive this one:");
    lines.push(...outcome.similar.map((item) => entryLine(item, { status: true })));
  }
  if (outcome.archived.length) {
    lines.push(`Memory holds at most ${MEMORY_LIMITS.entries} entries; archived the least used to make room:`, ...outcome.archived.map((item) => entryLine(item)));
  }
  return lines.join("\n");
}

const details = (outcome: SaveOutcome) => ({
  id: outcome.entry.id,
  title: outcome.entry.title,
  kind: outcome.entry.kind,
  status: outcome.entry.status,
  revision: outcome.entry.revision,
  created: outcome.created,
  ...(outcome.commit ? { commit: outcome.commit } : {}),
  revisions: revisionsOf([outcome.entry, ...outcome.similar]),
});

export async function answerMemoryTool(ctx: MemoryToolContext, request: MemoryRequest): Promise<MemoryReply> {
  const { store, dir } = ctx;
  const meta = { by: "agent" as const, author: ctx.author, session: request.session };
  try {
    switch (request.op) {
      case "memory_context": {
        const memory = store.section(dir, {
          tokens: ctx.settings.coreTokens ?? MEMORY_LIMITS.coreTokens.default,
          workspaces: ctx.workspaces,
          writable: ctx.writable,
        });
        const recent = ctx.summaries ? store.recentSection(dir, ctx.settings.recentSessions ?? MEMORY_LIMITS.recentSessions.default, request.session) : null;
        const revisions: Record<string, number> = {};
        for (const match of memory.matchAll(SHOWN_ID)) {
          const entry = store.get(dir, match[1]);
          if (entry) revisions[entry.id] = entry.revision;
        }
        return { ok: true, memory, recent, writable: ctx.writable, revisions };
      }
      case "memory_save": {
        if (!ctx.writable) return { ok: false, error: "Here (in a group or a scheduled task) you can read your memory but not change it." };
        const input = checkEntryInput({ kind: request.kind, title: request.title, body: request.body, pinned: request.pinned, scope: request.scope, expires: request.expires }, true);
        if (input.scope && input.scope !== "agent" && !ctx.workspaces.includes(input.scope.slice("workspace:".length))) {
          return { ok: false, error: `${input.scope} is not one of your workspaces (${ctx.workspaces.map((id) => `workspace:${id}`).join(", ") || "none"}).` };
        }
        const outcome = await store.save(dir, { ...input, ...(request.id ? { id: request.id, revision: request.revision } : {}) }, {
          ...meta,
          trust: request.web || ctx.web ? "web" : "private",
        });
        ctx.changed?.();
        const profile = ctx.profileSimilar?.(`${input.title}\n${input.body}`) ?? [];
        const text = profile.length
          ? `${saveText(outcome)}\nThe user profile already says (it comes before your memory; keep a note only for what it adds):\n${profile.join("\n")}`
          : saveText(outcome);
        return { ok: true, text, details: details(outcome) };
      }
      case "memory_forget": {
        if (!ctx.writable) return { ok: false, error: "Here (in a group or a scheduled task) you can read your memory but not change it." };
        const outcome = await store.setStatus(dir, request.id, "archived", meta, request.revision);
        ctx.changed?.();
        return { ok: true, text: `Archived ${outcome.entry.id} (${JSON.stringify(outcome.entry.title)}); the user can restore it.`, details: details(outcome) };
      }
      case "memory_search": {
        const kinds = (request.kinds ?? []).filter((kind): kind is MemoryKind => MEMORY_KINDS.includes(kind as MemoryKind));
        const found = store.search(dir, request.query ?? "", { kinds, limit: request.limit, summaries: ctx.summaries });
        if (!found.entries.length && !found.summaries.length) {
          return { ok: true, text: request.query ? `Nothing in memory matches ${JSON.stringify(request.query)}.` : "Memory is empty.", details: { revisions: {} } };
        }
        const lines: string[] = [];
        if (found.entries.length) {
          lines.push(request.query ? `Entries matching ${JSON.stringify(request.query)}:` : "Most recently used entries:");
          for (const entry of found.entries) lines.push(`${entryLine(entry, { status: true })} (revision ${entry.revision}, changed ${day(entry.updated)})`);
        }
        if (found.summaries.length) {
          lines.push("", "Earlier conversations (read one with session_read):", ...found.summaries.map((summary) => summaryText(summary, 300)));
        }
        return { ok: true, text: lines.join("\n"), details: { revisions: revisionsOf(found.entries), entries: found.entries.length, sessions: found.summaries.length } };
      }
      case "session_search": {
        const text = await searchConversations(request.query, {
          ...(ctx.summaries ? { store, memoryDir: dir } : {}),
          sessionDir: ctx.sessionDir,
          except: request.session,
        });
        return { ok: true, text };
      }
      case "session_read": {
        if (request.target === request.session) return { ok: false, error: "That is this conversation; you have it already." };
        const file = await findSession(ctx.sessionDir, request.target);
        if (!file) return { ok: false, error: `There is no earlier conversation ${request.target}. Find one with session_search.` };
        const title = (await sessionTitle(file)) ?? "（无标题）";
        const text = await readConversation(file, title, { turn: request.turn, query: request.query, from: request.from });
        return { ok: true, text, details: { session: request.target, title } };
      }
      default:
        return { ok: false, error: "unknown request" };
    }
  } catch (error) {
    return { ok: false, error: errorText(error) };
  }
}
