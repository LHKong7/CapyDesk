/**
 * Screenshot pruning (docs/agent-runtime-design.md, "截图裁剪"): only the
 * newest tool-result images go to the model; older ones become a line of
 * text. It changes what is sent, never the session file.
 *
 * Pruning happens in batches so the request's prefix (and the provider's
 * prompt cache) changes only every few screenshots: with K = 3, nothing is
 * pruned below 2K tool results with images; from then on the oldest
 * multiples of K are, leaving between K and 2K − 1.
 *
 * CapySpark prunes the context's own messages (`releasePrunedScreenshots`), so a
 * pruned screenshot's base64 leaves memory; the session file keeps it.
 */
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";

import type { AgentMessage } from "./messages";

export const KEEP_SCREENSHOTS = 3;
export const PRUNED_SCREENSHOT = "[Earlier screenshot removed to save context. Take a new screenshot if you need to see the screen.]";

export function pruneScreenshots(messages: AgentMessage[], keep = KEEP_SCREENSHOTS): AgentMessage[] {
  const withImages: number[] = [];
  messages.forEach((message, index) => {
    if (message.role === "toolResult" && message.content.some((block) => block.type === "image")) withImages.push(index);
  });
  const count = withImages.length;
  if (count < 2 * keep) return messages;
  const pruned = new Set(withImages.slice(0, Math.floor((count - keep) / keep) * keep));
  return messages.map((message, index) => {
    if (!pruned.has(index) || message.role !== "toolResult") return message;
    const content: (TextContent | ImageContent)[] = message.content.map((block) =>
      block.type === "image" ? { type: "text", text: PRUNED_SCREENSHOT } : block);
    return { ...message, content };
  });
}

/**
 * `pruneScreenshots` applied to the messages themselves (the session's
 * context, whose objects the session file shares). The batches come out the
 * same: a pruned result has no image left, so it no longer counts, and the
 * remaining count again reaches 2K exactly when the next K are due.
 */
export function releasePrunedScreenshots(messages: AgentMessage[], keep = KEEP_SCREENSHOTS): AgentMessage[] {
  const pruned = pruneScreenshots(messages, keep);
  if (pruned === messages) return messages;
  pruned.forEach((message, index) => {
    const original = messages[index];
    if (message !== original && message.role === "toolResult" && original.role === "toolResult") original.content = message.content;
  });
  return messages;
}
