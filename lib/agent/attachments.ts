/**
 * Files and recordings attached in the chat (client-safe). The browser
 * uploads files into the agent's (or the group's) primary workspace, under
 * `uploads/`, and the message says where they are in a closing block the
 * agent reads and the chat shows as file chips. Voice messages
 * (lib/agent/audio.ts) get a block of the same kind with what was said.
 */

/** Where attachments go, relative to the workspace root (the agent's working directory). */
export const UPLOAD_FOLDER = "uploads";

/** Attachments per message. */
export const MAX_ATTACHMENTS = 10;

const HEADER = "附件（已保存到工作目录）：";
const VOICE_HEADER = "语音消息（文字由录音自动转写）：";
const NO_TRANSCRIPT = "（没有转写出文字）";

/** A recording as the message's text describes it; without a transcript, `transcript` is empty. */
export interface VoiceNote {
  seconds: number;
  transcript: string;
}

export interface MessageParts {
  /** What the user typed. */
  text: string;
  voice: VoiceNote[];
  /** Attached files, relative to the workspace root. */
  paths: string[];
  /** Images CapySpark couldn't fit for the model and left out. */
  imagesLeftOut: number;
}

/** 75 → "1:15". */
export function clock(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

function withBlock(text: string, header: string, lines: string[]): string {
  if (!lines.length) return text;
  return `${text ? `${text}\n\n` : ""}${header}\n${lines.map((line) => `- ${line}`).join("\n")}`;
}

/** The text before a closing block and the block's lines; null without one. */
function splitBlock(text: string, header: string): { before: string; lines: string[] } | null {
  const at = text.lastIndexOf(header);
  if (at < 0 || (at > 0 && !text.slice(0, at).endsWith("\n\n"))) return null;
  const lines = text.slice(at + header.length).split("\n").filter(Boolean);
  if (!lines.length || !lines.every((line) => line.startsWith("- "))) return null;
  return { before: text.slice(0, at).trimEnd(), lines: lines.map((line) => line.slice(2)) };
}

/** The message text with what was said in its recordings appended (before the attachments). */
export function withVoice(text: string, voice: VoiceNote[]): string {
  return withBlock(text, VOICE_HEADER, voice.map(({ seconds, transcript }) =>
    `${clock(Math.max(1, seconds))} ${transcript.replace(/\s+/g, " ").trim() || NO_TRANSCRIPT}`));
}

/** The message text with the attachments' paths appended. */
export function withAttachments(text: string, paths: string[]): string {
  return withBlock(text, HEADER, paths);
}

/** The notes CapySpark adds for the model about a message's images (resized, converted, left out): not for the user to read. */
const IMAGE_NOTES = /\n\n((?:\[Image(?: omitted| converted from|: original)[^\n]*\]\n?)+)$/;

/** The parts of a message written by `withVoice` and `withAttachments`. */
export function splitAttachments(message: string): MessageParts {
  const notes = IMAGE_NOTES.exec(message);
  const imagesLeftOut = notes ? notes[1].split("[Image omitted").length - 1 : 0;
  const said = notes ? message.slice(0, notes.index) : message;
  const files = splitBlock(said, HEADER);
  const rest = files ? files.before : said;
  const block = splitBlock(rest, VOICE_HEADER);
  const voice = block?.lines.map((line) => {
    const match = /^(\d+):(\d\d) (.*)$/.exec(line);
    if (!match) return null;
    return { seconds: Number(match[1]) * 60 + Number(match[2]), transcript: match[3] === NO_TRANSCRIPT ? "" : match[3] };
  });
  const paths = files?.lines ?? [];
  return voice && voice.every((note) => note !== null) ? { text: block!.before, voice, paths, imagesLeftOut } : { text: rest, voice: [], paths, imagesLeftOut };
}

/** What the user said in a message, typed and spoken, for titles, queues and records: without the blocks around it. */
export function saidText(message: string): string {
  const { text, voice } = splitAttachments(message);
  return [text, ...voice.map((note) => note.transcript || `语音 ${clock(note.seconds)}`)].filter(Boolean).join("\n");
}
