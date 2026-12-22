/**
 * What CapySpark and the server share about approvals and CapySpark's requests to the
 * server (HostRequest `server`: the shared desktop, file activity, the
 * group). Kept dependency-free so CapySpark can import it.
 */

/** Custom session entry CapySpark's permission module appends for every approval decision. */
export const REVIEW_ENTRY_TYPE = "capydesk-review";

/** What an agent asks the server about the shared desktop (lib/desktop/lease.ts answers). */
export type DesktopRequest =
  /** Wait for this agent's turn to act. `force`: the action doesn't depend on a screenshot (e.g. opening its terminal window). */
  | { op: "acquire"; tool: string; force?: boolean }
  /** The agent just took a screenshot: it has seen every action so far. */
  | { op: "saw" }
  /** The agent launched an application with this process id. */
  | { op: "opened"; pid: number };

export type DesktopReply =
  | { ok: true; stale?: false }
  /** Someone else acted since this agent's last screenshot; it must look again first. */
  | { ok: true; stale: true; by: string }
  | { ok: false; error: string };

/** What a member instance asks the server about its group. */
export type GroupRequest =
  /** The group messages waiting for this member, if any. */
  | { op: "group_sync" }
  /** The group section of this member's system prompt. */
  | { op: "group_context" };

export type GroupReply =
  /** Messages to put into the session; `trigger`: they ask this member to answer. */
  | { ok: true; content?: string; trigger?: boolean; details?: GroupDeliveryDetails }
  | { ok: true; prompt: string | null }
  | { ok: false; error: string };

export interface GroupDeliveryDetails {
  groupId: string;
  /** The group messages delivered (their seq numbers). */
  seqs: number[];
}

/** What the agent reports about files (lib/workspace/activity.ts). Paths are absolute. */
export type ActivityRequest =
  /** The agent read a file. */
  | { op: "file_read"; path: string }
  /** The agent changed files: with a file tool, or with a shell command ("bash"). */
  | { op: "files_changed"; paths: string[]; tool: string }
  /** May the agent overwrite this file, or did someone change it since the agent read it? */
  | { op: "check_write"; path: string };

export type ActivityReply =
  | { ok: true; stale?: { by: string; at: number } }
  | { ok: false; error: string };

/**
 * An agent's browser (capyspark/modules/browser.ts) and the machine's memory
 * (lib/system/memory.ts): it asks before a browser process starts and says
 * when it is gone.
 */
export type BrowserRequest =
  /** May a browser start now? Refused (with the reason) when the machine has no room for one. */
  | { op: "browser_start" }
  | { op: "browser_stopped" };

export type BrowserReply = { ok: true } | { ok: false; error: string };

/**
 * The knowledge tools (capyspark/modules/knowledge.ts): the server reads the
 * knowledge bases mounted on the agent (lib/knowledge/tools.ts answers).
 * `kb`: a knowledge base id; `concept`: a concept ID or bundle path.
 */
export type KnowledgeToolRequest =
  | { op: "kb_load"; kb: string }
  | { op: "kb_search"; kb?: string; query?: string; type?: string; tag?: string; dir?: string; filter?: string; offset?: number; limit?: number }
  | { op: "kb_read"; kb: string; concept: string; offset?: number; limit?: number }
  /** Run an Attested Computation with these parameter values; the server attests the run. */
  | { op: "kb_compute"; kb: string; concept: string; params?: Record<string, unknown> }
  /** The agent changed files of a knowledge base it maintains (bundle paths): index, log and version them. */
  | { op: "kb_changed"; kb: string; paths: string[] };

/** The text the model reads, and what the tool card shows. */
export type KnowledgeToolReply = { ok: true; text: string; details?: Record<string, unknown> } | { ok: false; error: string };

/**
 * An agent's other chat tabs working at the same time (capyspark/modules/sessions.ts,
 * docs/multi-session-memory-design.md, "同时进行的会话"); the registry answers
 * for the tabs of the asking instance's agent. Group members and tasks have none.
 */
export type SessionsRequest =
  /** This tab and its siblings, for the `<parallel_sessions>` section and `sessions_list`. */
  | { op: "sessions_context" }
  /** Leave a note in a sibling's conversation (`to`: its id as sessions_context gives it). */
  | { op: "session_send"; to: string; text: string }
  /**
   * Start a sub-session for a task (capyspark/modules/subsessions.ts).
   * `budget`: what the asking run has left, shared with its sub-sessions.
   */
  | { op: "subsession_spawn"; title: string; task: string; desktop: boolean; budget?: { maxTokens?: number; maxCost?: number } }
  /** Wait until these sub-sessions are done, at most `timeoutMs`. */
  | { op: "subsession_wait"; ids: string[]; timeoutMs: number };

/** How a sub-session stands, as session_wait reports it. */
export interface SubSessionResult {
  id: string;
  title: string;
  /**
   * `done`: its run ended with an answer; `stopped`: it was stopped (by the
   * user, a limit or its budget); `error`: it failed; `working`: still at it
   * when the wait ended; `closed`: its tab was closed before it answered.
   */
  status: "done" | "stopped" | "error" | "working" | "closed";
  /** Its last answer (shortened), when it has one. */
  answer?: string | null;
  /** Why it stopped (`max_turns`, `budget`, the error, …). */
  reason?: string;
  /** What it is doing, while it works. */
  step?: string;
  /** Files its latest run changed ("<workspace>/<path>"), at most 20. */
  files: string[];
  /** What its latest run used. */
  usage?: { tokens: number; cost: number } | null;
  /** How many runs it has finished: with `id`, which run the answer and usage are from. */
  run?: number;
}

export interface SiblingSession {
  /** The tab's instance id (the agent's own id for its first tab): what session_send takes. */
  id: string;
  /** How the user sees the tab, e.g. "会话 2". */
  label: string;
  /** The conversation's title, once it has one. */
  title: string | null;
  /** `waiting`: working, but waiting for the user to answer an approval. */
  status: "running" | "waiting" | "idle" | "stopped" | "error";
  /** What it is doing now, e.g. "终端命令: npm test". */
  step?: string;
  /** Files it changed in its current or latest run ("<workspace>/<path>"), at most 20. */
  files: string[];
  /** When it last worked (ms since the epoch). */
  activeAt?: number;
  /** A sub-session: the chat that started it (its id) and its task's title. */
  sub?: { parent: string; title: string };
}

export type SessionsReply =
  | { ok: true; self: { id: string; label: string }; siblings: SiblingSession[] }
  /** `queued`: the sibling isn't running; the note waits for its next start. */
  | { ok: true; delivered: "now" | "queued" }
  | { ok: true; spawned: { id: string; label: string; title: string } }
  | { ok: true; results: SubSessionResult[] }
  | { ok: false; error: string };

/** Custom message type of a note from another session of the same agent (session_send). */
export const SESSION_NOTE_TYPE = "capydesk-session-note";

export interface SessionNoteDetails {
  /** The sending tab's instance id and label. */
  from: string;
  label: string;
  title: string | null;
}

/** Custom message type of a sub-session's task, from the chat that started it (session_spawn). */
export const SUBSESSION_TASK_TYPE = "capydesk-subsession-task";

export interface SubSessionTaskDetails {
  /** The chat that started it: its instance id, label and conversation title. */
  from: string;
  label: string;
  conversation: string | null;
  /** The task's title. */
  title: string;
}

/**
 * The agent's memory and its earlier conversations (capyspark/modules/memory.ts,
 * docs/multi-session-memory-design.md, parts 2 and 3); the registry answers
 * from the agent's MemoryStore. `session`: the asking conversation's id.
 */
export type MemoryRequest =
  /** The `<agent_memory>` and `<recent_sessions>` sections for a run starting in `session`. */
  | { op: "memory_context"; session: string }
  /** Add an entry, or change one (`id` with the `revision` read); `web`: the conversation read web pages. */
  | {
      op: "memory_save"; session: string; id?: string; revision?: number; kind: string; title: string; body: string;
      pinned?: boolean; scope?: string; expires?: string | null; web?: boolean;
      /** A dream: the conversations it comes from. */
      sessions?: string[];
    }
  /** Archive an entry. */
  | { op: "memory_forget"; session: string; id: string; revision?: number; reason?: string }
  | { op: "memory_search"; session: string; query?: string; kinds?: string[]; limit?: number }
  | { op: "session_search"; session: string; query: string }
  /** Read an earlier conversation (`target`: its id), from a turn, a match or the start or end. */
  | { op: "session_read"; session: string; target: string; turn?: number; query?: string; from?: "start" | "end" };

export type MemoryReply =
  /** `revisions`: of the entries the section shows, so a change can name the revision the agent saw. */
  | { ok: true; memory: string | null; recent: string | null; writable: boolean; revisions: Record<string, number> }
  | KnowledgeToolReply;

/**
 * The user profile (capyspark/modules/profile.ts; docs/multi-session-memory-design.md,
 * part 4), answered from the registry's ProfileStore for the asking agent's access.
 */
export type ProfileRequest =
  /** The `<user_profile>` section for a run starting in `session`. */
  | { op: "profile_context"; session: string }
  /**
   * Read an entry (by id or title). An entry shown only on request comes
   * back as `approval` (its title, no text) until the module asks again with
   * `approved` after the user allowed it.
   */
  | { op: "profile_read"; session: string; entry: string; approved?: boolean }
  /** Propose an entry, or a change to one (`replaces`); `web`: the conversation read web pages. */
  | {
      op: "profile_propose"; session: string; kind: string; title?: string; text: string; replaces?: string;
      quote?: string; visibility?: string; web?: boolean;
    };

export type ProfileReply =
  | { ok: true; section: string | null; access: "full" | "basic" }
  | { ok: true; approval: { id: string; title: string } }
  | KnowledgeToolReply;

/**
 * A dream's suggestion for the wake report (capyspark/modules/dream.ts;
 * docs/multi-session-memory-design.md, part 5): a scheduled task or a skill
 * the user could set up. Nothing is set up.
 */
export type DreamToolRequest = {
  op: "dream_suggest"; session: string; kind: "task" | "skill"; title: string; reason: string; prompt?: string; schedule?: string;
};

export type ServerRequest = DesktopRequest | GroupRequest | ActivityRequest | BrowserRequest | KnowledgeToolRequest | SessionsRequest | MemoryRequest | ProfileRequest | DreamToolRequest;
export type ServerReply = DesktopReply | GroupReply | ActivityReply | BrowserReply | KnowledgeToolReply | SessionsReply | MemoryReply | ProfileReply;

/** Custom message type of group messages delivered into a member instance's session. */
export const GROUP_MESSAGE_TYPE = "capydesk-group";

