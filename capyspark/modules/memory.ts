/**
 * The agent's memory (docs/multi-session-memory-design.md, parts 2 and 3),
 * when its profile turns memory on (`config.memory`):
 *
 * - `<agent_memory>`: its notes, as many as the budget holds, asked from the
 *   server as each run starts (a change is sent as a section patch);
 * - `<recent_sessions>`: its latest earlier conversations, asked once per
 *   conversation (kept as the conversation first got it, so it never churns);
 * - memory_save, memory_forget (not in a group or a scheduled task, which only
 *   read memory) and memory_search; session_search and session_read for
 *   earlier conversations (a member or task only finds its own).
 *
 * In a dream's tidying run (`config.memory.dream`, lib/memory/dream.ts)
 * memory_save cites the conversations a note comes from (`sessions`) and
 * the run may make more changes; the server applies the dream's write rules.
 *
 * The server's MemoryStore is the only writer (lib/memory/store.ts); this
 * module never reads the memory files, so agents with a workspace boundary
 * use it as well. A change names the revision the agent saw: the module
 * remembers the revisions the section and searches showed, so the model
 * only gives an entry's id.
 */
import type { MemoryReply } from "../../lib/agent/approval-shared";
import { isWebTool, MEMORY_KINDS } from "../../lib/memory/memory-config";
import { currentSections } from "../prompt";
import type { ToolDef, ToolResult } from "../tools/types";
import type { CapySparkModule, ModuleContext } from "./types";

/** Saves and archives one run may make. */
export const CHANGES_PER_RUN = 10;

type ContextReply = Extract<MemoryReply, { memory: string | null }>;

/** A section's text as the conversation has it, without its tags. */
function sectionText(wrapped: string | undefined, name: string): string | null {
  if (!wrapped) return null;
  const open = `<${name}>\n`;
  const close = `\n</${name}>`;
  return wrapped.startsWith(open) && wrapped.endsWith(close) ? wrapped.slice(open.length, -close.length) : wrapped;
}

export function memoryModule(context: ModuleContext): CapySparkModule | null {
  const settings = context.config.memory;
  if (!settings) return null;
  const { writable } = settings;
  const dream = settings.dream;
  const limit = dream?.changes ?? CHANGES_PER_RUN;
  /** Revisions the agent has seen, by entry id. */
  const seen = new Map<string, number>();
  let changes = 0;

  const ask = async (request: Parameters<typeof context.host.server>[0], signal?: AbortSignal): Promise<ToolResult> => {
    const reply = await context.host.server<MemoryReply>(request, { ok: false, error: "The CapyDesk server did not answer." }, signal);
    if (!reply.ok) throw new Error(reply.error);
    if (!("text" in reply)) throw new Error("Unexpected reply.");
    const revisions = (reply.details as { revisions?: Record<string, number> } | undefined)?.revisions;
    for (const [id, revision] of Object.entries(revisions ?? {})) seen.set(id, revision);
    return { content: [{ type: "text", text: reply.text }], ...(reply.details ? { details: reply.details } : {}) };
  };

  /** The conversation read web pages (its content is less trusted). */
  const readWeb = () => context.session.messages.some((message) => message.role === "assistant"
    && Array.isArray(message.content) && message.content.some((block) => block.type === "toolCall" && isWebTool(block.name)));

  const counted = () => {
    if (changes >= limit) throw new Error(`You already changed memory ${limit} times in this run; keep the rest for later.`);
    changes++;
  };

  const saveProperties: Record<string, unknown> = {
    id: { type: "string", description: "The entry to change (m-…); omit to add a new one" },
    kind: { type: "string", enum: [...MEMORY_KINDS], description: "preference, fact, lesson or todo" },
    title: { type: "string", description: "A few words naming it (at most 80 characters)" },
    text: { type: "string", description: "The note itself (at most 600 characters)" },
    ...(dream
      ? { sessions: { type: "array", items: { type: "string" }, description: "The conversations it comes from: their session ids" } }
      : { pinned: { type: "boolean", description: "Always show it first (only for what matters in nearly every conversation)" } }),
    scope: { type: "string", description: "\"agent\" (default) or \"workspace:<id>\": only in conversations with that workspace" },
    expires: { type: "string", description: "YYYY-MM-DD: a todo's due date, or when a fact stops being true" },
  };

  const saveTool: ToolDef<{ id?: string; kind: string; title: string; text: string; pinned?: boolean; scope?: string; expires?: string | null; sessions?: string[] }> = {
    name: "memory_save",
    label: "memory_save",
    description: dream
      ? "Add a memory entry, or change one (give its id). One point per entry, short. Cite the conversations it comes from (sessions). "
        + "What comes from a group, a scheduled task or a conversation that read web pages waits for the user to confirm it."
      : "Save a note in your memory: it lasts across conversations and later ones start with it (the user can see, edit and undo it). "
        + "One point per entry, short: a fact about this machine or the user's projects, how the user wants you to work (preference), "
        + "a lesson (what worked, a pitfall to avoid), or a todo you promised. Not for what only this conversation needs, and never passwords, keys or tokens. "
        + "Save it when the user asks you to remember something. To change an entry, give its id (from agent_memory or memory_search).",
    promptSnippet: "Save a lasting note in your memory (or change one by id)",
    parameters: {
      type: "object",
      required: dream ? ["kind", "title", "text", "sessions"] : ["kind", "title", "text"],
      properties: saveProperties,
    },
    access: "observe",
    approval: "never",
    async execute(_id, args, ctx) {
      if (!args || typeof args.title !== "string" || typeof args.text !== "string") throw new Error("Give kind, title and text.");
      const id = typeof args.id === "string" && args.id.trim() ? args.id.trim() : undefined;
      if (id && !seen.has(id)) throw new Error(`Read entry ${id} first (memory_search with its words), then change it.`);
      counted();
      return ask({
        op: "memory_save",
        session: context.session.id,
        ...(id ? { id, revision: seen.get(id) } : {}),
        kind: String(args.kind),
        title: args.title,
        body: args.text,
        ...(typeof args.pinned === "boolean" ? { pinned: args.pinned } : {}),
        ...(typeof args.scope === "string" && args.scope ? { scope: args.scope } : {}),
        ...(args.expires !== undefined ? { expires: args.expires || null } : {}),
        ...(dream && Array.isArray(args.sessions) ? { sessions: args.sessions.filter((item): item is string => typeof item === "string").slice(0, 20) } : {}),
        ...(readWeb() ? { web: true } : {}),
      }, ctx.signal);
    },
  };

  const forgetTool: ToolDef<{ id: string; reason?: string }> = {
    name: "memory_forget",
    label: "memory_forget",
    description:
      "Archive a memory entry that is wrong, out of date or done (a finished todo). It leaves later conversations' prompts; "
      + "memory_search still finds it and the user can restore it.",
    promptSnippet: "Archive a memory entry that is wrong or done",
    parameters: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "The entry's id (m-…)" },
        reason: { type: "string", description: "Why, in a few words" },
      },
    },
    access: "observe",
    approval: "never",
    async execute(_id, args, ctx) {
      if (!args || typeof args.id !== "string") throw new Error("Give the entry's id.");
      if (!seen.has(args.id)) throw new Error(`Read entry ${args.id} first (memory_search), then archive it.`);
      counted();
      return ask({ op: "memory_forget", session: context.session.id, id: args.id, revision: seen.get(args.id), ...(args.reason ? { reason: String(args.reason) } : {}) }, ctx.signal);
    },
  };

  const searchTool: ToolDef<{ query?: string; kind?: string; limit?: number }> = {
    name: "memory_search",
    label: "memory_search",
    description:
      "Search your memory: all entries (also archived ones and those waiting for the user to confirm) and the summaries of earlier conversations. "
      + "Without a query it lists the most recently used entries.",
    promptSnippet: "Search your memory and earlier conversations' summaries",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words to look for" },
        kind: { type: "string", enum: [...MEMORY_KINDS], description: "Only this kind" },
        limit: { type: "integer", description: "At most this many entries (default 10)" },
      },
    },
    access: "observe",
    approval: "never",
    execute: (_id, args, ctx) => ask({
      op: "memory_search",
      session: context.session.id,
      ...(typeof args?.query === "string" && args.query.trim() ? { query: args.query } : {}),
      ...(typeof args?.kind === "string" ? { kinds: [args.kind] } : {}),
      ...(typeof args?.limit === "number" ? { limit: args.limit } : {}),
    }, ctx.signal),
  };

  const sessionSearchTool: ToolDef<{ query: string }> = {
    name: "session_search",
    label: "session_search",
    description:
      "Find earlier conversations with the user: by their summaries, and by what was said in them word for word. "
      + "Returns each one's id, title, date and the matching part; read one with session_read.",
    promptSnippet: "Find earlier conversations with the user",
    parameters: { type: "object", required: ["query"], properties: { query: { type: "string", description: "Words to look for" } } },
    access: "observe",
    approval: "never",
    execute: async (_id, args, ctx) => {
      if (typeof args?.query !== "string" || !args.query.trim()) throw new Error("Give words to search for.");
      return ask({ op: "session_search", session: context.session.id, query: args.query }, ctx.signal);
    },
  };

  const sessionReadTool: ToolDef<{ session: string; turn?: number; query?: string; from?: "start" | "end" }> = {
    name: "session_read",
    label: "session_read",
    description:
      "Read an earlier conversation (an id from recent_sessions or session_search): what the user and you said and one line per tool step, "
      + "without screenshots, about 8000 characters at a time. By default its end; or from its start, from a turn, or from the first turn mentioning `query`.",
    promptSnippet: "Read part of an earlier conversation",
    parameters: {
      type: "object",
      required: ["session"],
      properties: {
        session: { type: "string", description: "The conversation's id" },
        turn: { type: "integer", description: "Start at this turn (1 is the first)" },
        query: { type: "string", description: "Start at the first turn that mentions this" },
        from: { type: "string", enum: ["start", "end"], description: "Without turn or query: read from its start or (default) its end" },
      },
    },
    access: "observe",
    approval: "never",
    execute: async (_id, args, ctx) => {
      if (typeof args?.session !== "string" || !args.session.trim()) throw new Error("Give the conversation's id.");
      return ask({
        op: "session_read",
        session: context.session.id,
        target: args.session.trim(),
        ...(typeof args.turn === "number" ? { turn: args.turn } : {}),
        ...(typeof args.query === "string" && args.query.trim() ? { query: args.query } : {}),
        ...(args.from === "start" || args.from === "end" ? { from: args.from } : {}),
      }, ctx.signal);
    },
  };

  const tools = writable ? [saveTool, forgetTool, searchTool, sessionSearchTool, sessionReadTool] : [searchTool, sessionSearchTool, sessionReadTool];

  return {
    name: "memory",
    tools: () => tools,
    beforeRun() {
      changes = 0;
    },
    async promptSections(): Promise<Record<string, string | null>> {
      const had = currentSections(context.session.messages as never);
      const fallback: ContextReply = { ok: true, memory: null, recent: null, writable, revisions: {} };
      const reply = await context.host.server<MemoryReply>({ op: "memory_context", session: context.session.id }, fallback).catch(() => null);
      // Without an answer, the conversation keeps what it has.
      if (!reply || !reply.ok || !("memory" in reply)) {
        return { agent_memory: sectionText(had.agent_memory, "agent_memory"), recent_sessions: sectionText(had.recent_sessions, "recent_sessions") };
      }
      for (const [id, revision] of Object.entries(reply.revisions)) seen.set(id, revision);
      // Earlier conversations as the conversation first got them: the list stays put while it goes on.
      return {
        agent_memory: reply.memory,
        // A dream gets the conversations to review in its first message.
        recent_sessions: dream ? null : had.recent_sessions ? sectionText(had.recent_sessions, "recent_sessions") : reply.recent,
      };
    },
  };
}
