/**
 * Files attached in the chat (client-safe). The browser uploads them into
 * the agent's (or the group's) primary workspace, under `uploads/`, and the
 * message says where they are in a closing block the agent reads and the
 * chat shows as file chips.
 */

/** Where attachments go, relative to the workspace root (the agent's working directory). */
export const UPLOAD_FOLDER = "uploads";

/** Attachments per message. */
export const MAX_ATTACHMENTS = 10;

const HEADER = "附件（已保存到工作目录）：";

/** The message text with the attachments' paths appended. */
export function withAttachments(text: string, paths: string[]): string {
  if (!paths.length) return text;
  const list = paths.map((path) => `- ${path}`).join("\n");
  return `${text ? `${text}\n\n` : ""}${HEADER}\n${list}`;
}

/** The text and the attachments of a message written by `withAttachments`. */
export function splitAttachments(text: string): { text: string; paths: string[] } {
  const at = text.lastIndexOf(HEADER);
  if (at < 0 || (at > 0 && !text.slice(0, at).endsWith("\n\n"))) return { text, paths: [] };
  const lines = text.slice(at + HEADER.length).split("\n").filter(Boolean);
  if (!lines.length || !lines.every((line) => line.startsWith("- "))) return { text, paths: [] };
  return { text: text.slice(0, at).trimEnd(), paths: lines.map((line) => line.slice(2)) };
}
