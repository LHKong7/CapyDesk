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

export type ServerRequest = DesktopRequest | GroupRequest | ActivityRequest | BrowserRequest | KnowledgeToolRequest;
export type ServerReply = DesktopReply | GroupReply | ActivityReply | BrowserReply | KnowledgeToolReply;

/** Custom message type of group messages delivered into a member instance's session. */
export const GROUP_MESSAGE_TYPE = "capydesk-group";

