/**
 * Constants shared by the pi extension (agent/approval.ts) and the bridge
 * (lib/agent/bridge.ts). Kept dependency-free so the extension can import it.
 */

/** Custom session entry the extension appends for every approval decision. */
export const REVIEW_ENTRY_TYPE = "anywhere-review";

/** Dialog titles starting with this marker carry a JSON approval request. */
export const APPROVAL_TITLE_PREFIX = "anywhere-approval:";

/**
 * Dialog titles starting with this marker carry a request for the anywhere
 * server: about the shared desktop (lib/desktop/lease.ts) or the agent's group
 * (lib/group/manager.ts). The server answers them; the user never sees them.
 * The pi process that asks identifies the agent.
 */
export const SERVER_TITLE_PREFIX = "anywhere-server:";

/** What the extension asks the server about the shared desktop. */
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

/** What the extension reports about files (lib/workspace/activity.ts). Paths are absolute. */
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

export const GROUP_OPS = ["group_sync", "group_context"] as const;

/** Custom message type of group messages delivered into a member instance's session. */
export const GROUP_MESSAGE_TYPE = "anywhere-group";

/** The extension command (sent as an RPC prompt) that pulls pending group messages into the session. */
export const GROUP_SYNC_COMMAND = "anywhere-group-sync";
