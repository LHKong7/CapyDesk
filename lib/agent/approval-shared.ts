/**
 * Constants shared by the pi extension (agent/approval.ts) and the bridge
 * (lib/agent/bridge.ts). Kept dependency-free so the extension can import it.
 */

/** Custom session entry the extension appends for every approval decision. */
export const REVIEW_ENTRY_TYPE = "anywhere-review";

/** Dialog titles starting with this marker carry a JSON approval request. */
export const APPROVAL_TITLE_PREFIX = "anywhere-approval:";
