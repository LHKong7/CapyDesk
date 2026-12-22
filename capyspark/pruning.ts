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

import { isAudio } from "../lib/agent/audio";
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

export const PRUNED_RECORDING = "[Recording removed to save context; its transcript is above.]";

/** Recordings are pruned past these, down to `KEEP_RECORDINGS` (in a batch, like screenshots; 10 MB is about 4 minutes). */
export const MAX_RECORDINGS = 6;
const MAX_RECORDING_BASE64 = 10 * 1024 * 1024;
export const KEEP_RECORDINGS = { count: 3, base64: 5 * 1024 * 1024 } as const;

/**
 * Older recordings of voice messages leave the context (and memory): every
 * request sends them again, and what was said is in the text. The newest
 * message with recordings always keeps them.
 */
export function releaseOldRecordings(messages: AgentMessage[]): AgentMessage[] {
  const recordings = messages.map((message) =>
    message.role === "user" && Array.isArray(message.content) ? (message.content as unknown[]).filter(isAudio).map((audio) => audio.data.length) : []);
  const total = (sizes: number[][]) => sizes.reduce((sum, own) => ({ count: sum.count + own.length, base64: sum.base64 + own.reduce((a, b) => a + b, 0) }), { count: 0, base64: 0 });
  const all = total(recordings);
  if (all.count <= MAX_RECORDINGS && all.base64 <= MAX_RECORDING_BASE64) return messages;
  let kept = { count: 0, base64: 0 };
  for (let index = messages.length - 1; index >= 0; index--) {
    if (!recordings[index].length) continue;
    const next = total([recordings[index]]);
    const sum = { count: kept.count + next.count, base64: kept.base64 + next.base64 };
    if (kept.count === 0 || (sum.count <= KEEP_RECORDINGS.count && sum.base64 <= KEEP_RECORDINGS.base64)) {
      kept = sum;
      continue;
    }
    kept = { count: Infinity, base64: Infinity }; // everything older goes
    const message = messages[index] as { content: unknown[] };
    message.content = message.content.map((block) => isAudio(block) ? { type: "text", text: PRUNED_RECORDING } : block);
  }
  return messages;
}
