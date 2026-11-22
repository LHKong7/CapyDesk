/**
 * What CapySpark and the server share about approvals and CapySpark's requests to the
 * server (HostRequest `server`: the shared desktop, file activity, the
 * group). Kept dependency-free so CapySpark can import it.
 */

/** Custom session entry CapySpark's permission module appends for every approval decision. */
export const REVIEW_ENTRY_TYPE = "capydesk-review";
/** Its name in sessions from when the project was called anywhere (read, never written). */
const LEGACY_REVIEW_ENTRY_TYPE = "anywhere-review";

/** Whether a custom entry's type is an approval decision's (REVIEW_ENTRY_TYPE, or its older name). */
export function isReviewEntryType(customType: unknown): boolean {
  return customType === REVIEW_ENTRY_TYPE || customType === LEGACY_REVIEW_ENTRY_TYPE;
}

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

export type ServerRequest = DesktopRequest | GroupRequest | ActivityRequest;
export type ServerReply = DesktopReply | GroupReply | ActivityReply;

/** Custom message type of group messages delivered into a member instance's session (older sessions have `anywhere-group`). */
export const GROUP_MESSAGE_TYPE = "capydesk-group";

