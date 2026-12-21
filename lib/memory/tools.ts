/**
 * The server's answers to CapySpark's memory module (capyspark/modules/memory.ts;
 * docs/multi-session-memory-design.md, parts 2 and 3): the prompt sections,
 * memory_save, memory_forget, memory_search, session_search and session_read,
 * for one memory and one asking instance. Server-only; the registry (and an
 * agent test, with its throwaway memory) says which memory and what it may do.
 */
import type { MemoryReply, MemoryRequest } from "../agent/approval-shared";
import { findSession, sessionTitle } from "../agent/session-list";
import {
  CHAT_TRUSTS,
  checkEntryInput,
  MEMORY_KINDS,
  MEMORY_LIMITS,
  type DreamApply,
  type DreamChange,
  type MemoryEntry,
  type MemoryKind,
  type MemorySettings,
  type MemoryTrust,
} from "./memory-config";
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
  /** More directories of conversations it may search and read (a dream: the agent's groups and tasks). */
  sessionDirs?: string[];
  /** A dream's tidying run (docs/multi-session-memory-design.md, part 5). */
  dream?: DreamToolContext;
}

/**
 * How a dream writes: every change cites the conversations it comes from;
 * one from anything but a private chat, or with `apply: review`, waits for
 * the user. Entries the user wrote are not the dream's to change.
 */
export interface DreamToolContext {
  apply: DreamApply;
  /** A conversation's source, from its summary (undefined: the dream doesn't know it). */
  trustOf: (session: string) => MemoryTrust | undefined;
  /** A change made: for the wake report. */
  record: (change: Omit<DreamChange, "id">) => void;
}

/** The least trusted of the sources (a private chat only counts when all are). */
function leastTrusted(trusts: MemoryTrust[]): MemoryTrust {
  return (["task", "group", "web"] as const).find((trust) => trusts.includes(trust)) ?? "private";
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
        // A dream is given the whole memory in its first message: it may change any of it.
        if (ctx.dream) Object.assign(revisions, revisionsOf(store.list(dir).entries.filter((entry) => entry.status !== "archived")));
        return { ok: true, memory, recent, writable: ctx.writable, revisions };
      }
      case "memory_save": {
        if (!ctx.writable) return { ok: false, error: "Here (in a group or a scheduled task) you can read your memory but not change it." };
        const input = checkEntryInput({ kind: request.kind, title: request.title, body: request.body, pinned: request.pinned, scope: request.scope, expires: request.expires }, true);
        if (input.scope && input.scope !== "agent" && !ctx.workspaces.includes(input.scope.slice("workspace:".length))) {
          return { ok: false, error: `${input.scope} is not one of your workspaces (${ctx.workspaces.map((id) => `workspace:${id}`).join(", ") || "none"}).` };
        }
        if (ctx.dream) return await dreamSave(ctx, ctx.dream, request, input);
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
        const before = store.get(dir, request.id);
        if (ctx.dream && before?.by === "user") return { ok: false, error: userEntry(before) };
        const outcome = await store.setStatus(dir, request.id, "archived", ctx.dream ? { by: "dream", author: ctx.author } : meta, request.revision);
        if (ctx.dream && before && before.status !== "archived") ctx.dream.record({ action: "archived", before, after: outcome.entry, sessions: [] });
        ctx.changed?.();
        return { ok: true, text: `Archived ${outcome.entry.id} (${JSON.stringify(outcome.entry.title)}); the user can restore it.`, details: details(outcome) };
      }
      case "memory_search": {
        const kinds = (request.kinds ?? []).filter((kind): kind is MemoryKind => MEMORY_KINDS.includes(kind as MemoryKind));
        const found = store.search(dir, request.query ?? "", {
          kinds,
          limit: request.limit,
          // A chat finds its own conversations' summaries; a dream all it reviewed.
          summaries: ctx.dream ? true : ctx.summaries ? CHAT_TRUSTS : false,
          ...(ctx.dream ? { markUsed: false } : {}),
        });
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
          ...(ctx.summaries ? { store, memoryDir: dir, ...(ctx.dream ? {} : { trusts: CHAT_TRUSTS }) } : {}),
          sessionDirs: [ctx.sessionDir, ...(ctx.sessionDirs ?? [])],
          except: request.session,
        });
        return { ok: true, text };
      }
      case "session_read": {
        if (request.target === request.session) return { ok: false, error: "That is this conversation; you have it already." };
        let file: string | null = null;
        for (const sessionDir of [ctx.sessionDir, ...(ctx.sessionDirs ?? [])]) {
          file = await findSession(sessionDir, request.target);
          if (file) break;
        }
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

function userEntry(entry: MemoryEntry): string {
  return `Entry ${entry.id} was written or edited by the user: it is not yours to change or archive. If it looks out of date, save a new entry that says what changed (it waits for the user to confirm).`;
}

/** memory_save in a dream: cited conversations decide the entry's trust and whether it waits for the user. */
async function dreamSave(
  ctx: MemoryToolContext,
  dream: DreamToolContext,
  request: Extract<MemoryRequest, { op: "memory_save" }>,
  input: ReturnType<typeof checkEntryInput>,
): Promise<MemoryReply> {
  const { store, dir } = ctx;
  const cited = [...new Set((request.sessions ?? []).map((session) => session.trim()).filter(Boolean))];
  if (!cited.length) return { ok: false, error: "Cite the conversations this comes from: sessions, their ids (from the review or session_search)." };
  const trusts: MemoryTrust[] = [];
  for (const session of cited) {
    const trust = dream.trustOf(session);
    if (!trust) return { ok: false, error: `Conversation ${session} is not one you reviewed or found; cite the ids the review lists or session_search finds.` };
    trusts.push(trust);
  }
  const before = request.id ? store.get(dir, request.id) : undefined;
  if (before?.by === "user") return { ok: false, error: userEntry(before) };
  const trust = leastTrusted(trusts);
  // What a private chat shows is applied (unless the user wants to confirm everything); a pending entry stays pending.
  const waits = trust !== "private" || dream.apply === "review" || before?.status === "pending";
  // A dream doesn't pin: that is the user's call.
  const outcome = await store.save(dir, {
    kind: input.kind,
    title: input.title,
    body: input.body,
    ...(input.scope ? { scope: input.scope } : {}),
    ...(input.expires !== undefined ? { expires: input.expires } : {}),
    status: waits ? "pending" : "active",
    ...(request.id ? { id: request.id, revision: request.revision } : {}),
  }, { by: "dream", author: ctx.author, sessions: cited, trust });
  dream.record({ action: before ? "changed" : "added", before: before ?? null, after: outcome.entry, sessions: cited });
  for (const victim of outcome.archived) {
    const after = store.get(dir, victim.id);
    if (after) dream.record({ action: "archived", before: victim, after, sessions: [] });
  }
  ctx.changed?.();
  const why = trust === "web" ? "it comes from a conversation that read web pages"
    : trust === "group" ? "it comes from a group" : trust === "task" ? "it comes from a scheduled task"
    : before?.status === "pending" ? "the entry was already waiting" : "the user confirms what dreams change";
  const text = waits ? `${saveText(outcome)} (Why: ${why}.)` : saveText(outcome);
  return { ok: true, text, details: details(outcome) };
}
