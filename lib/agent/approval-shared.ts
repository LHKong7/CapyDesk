/**
 * Constants shared by the pi extension (agent/approval.ts) and the bridge
 * (lib/agent/bridge.ts). Kept dependency-free so the extension can import it.
 */

/** Custom session entry the extension appends for every approval decision. */
export const REVIEW_ENTRY_TYPE = "anywhere-review";

/** Dialog titles starting with this marker carry a JSON approval request. */
export const APPROVAL_TITLE_PREFIX = "anywhere-approval:";

/**
 * Dialog titles starting with this marker carry a request about the shared
 * desktop (lib/desktop/lease.ts). The server answers them; the user never sees them.
 */
export const DESKTOP_TITLE_PREFIX = "anywhere-desktop:";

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
