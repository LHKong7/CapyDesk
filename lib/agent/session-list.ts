/**
 * An agent's conversations: the session files in its session directory
 * (pi's v3 JSONL, written by CapySpark), listed with a title, and searched
 * for text. Read-only except for the titles the user gives
 * (`<sessionDir>/.titles.json`, beside the session files; CapySpark only
 * reads `*.jsonl` there).
 */
import fs from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";

import { SESSION_NOTE_TYPE } from "./approval-shared";
import { splitAttachments } from "./attachments";
import type { SessionInfo, SessionMatch } from "./protocol";

export type { SessionInfo, SessionMatch };

const TITLES_FILE = ".titles.json";
const TITLE_CHARS = 60;
/** How far into a file the first user message is looked for. */
const FIRST_MESSAGE_BYTES = 16 * 1024 * 1024;
const CHUNK = 256 * 1024;
const MAX_SESSIONS = 500;
/** A line longer than this is only searched when it holds the query exactly (screenshot data). */
const SEARCH_LINE_BYTES = 512 * 1024;
const SNIPPET_CHARS = 48;

type Json = Record<string, unknown>;

/** First-message titles, by file, while the file has the same identity (a title never changes once written). */
const titleCache = new Map<string, { ino: number; birth: number; title: string | null; createdAt: number; id: string | null }>();

export function sessionIdFromName(name: string): string | null {
  return /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/.exec(name)?.[1] ?? null;
}

/** Each complete line of a file, in order, read in chunks; stop by returning false. */
async function forEachLine(file: string, onLine: (line: string, bytes: number) => boolean | void, maxBytes = Infinity): Promise<void> {
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(CHUNK);
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    let position = 0;
    while (position < maxBytes) {
      const { bytesRead } = await handle.read(buffer, 0, CHUNK, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      const view = buffer.subarray(0, bytesRead);
      let start = 0;
      for (let newline = view.indexOf(10); newline !== -1; newline = view.indexOf(10, start)) {
        const part = view.subarray(start, newline);
        const line = pending.length ? Buffer.concat([...pending, part], pendingBytes + part.length) : part;
        pending = [];
        pendingBytes = 0;
        start = newline + 1;
        if (onLine(line.toString("utf8"), line.length) === false) return;
      }
      if (start < bytesRead) {
        // The buffer is reused: keep a copy of the unfinished line.
        const rest = Buffer.from(view.subarray(start));
        pending.push(rest);
        pendingBytes += rest.length;
      }
    }
  } finally {
    await handle.close();
  }
}

function parse(line: string): Json | null {
  try {
    const value = JSON.parse(line);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : null;
  } catch {
    return null;
  }
}

/** The text of a message's content (text blocks only). */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (block && typeof block === "object" && (block as Json).type === "text" ? String((block as Json).text ?? "") : ""))
    .filter(Boolean)
    .join("\n");
}

/** A message's text as a title: attachments and whitespace removed, shortened. */
export function titleOf(text: string): string {
  const { text: body, paths } = splitAttachments(text);
  const line = body.replace(/\s+/g, " ").trim() || paths.map((file) => path.basename(file)).join("、");
  const chars = [...line];
  return chars.length > TITLE_CHARS ? `${chars.slice(0, TITLE_CHARS).join("")}…` : line;
}

/** The text an entry shows in the chat, and who said it; null for entries that show none. */
function entryText(entry: Json): { role: "user" | "assistant" | "custom"; text: string; at?: number } | null {
  const at = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : undefined;
  if (entry.type === "message") {
    const message = entry.message as Json | undefined;
    const role = message?.role;
    if (role === "user" || role === "assistant") return { role, text: contentText(message?.content), at };
    if (role === "custom" && message?.display === true) return { role: "custom", text: contentText(message.content), at };
    return null;
  }
  if (entry.type === "custom_message" && entry.display === true) return { role: "custom", text: contentText(entry.content), at };
  return null;
}

function isSessionNote(entry: Json): boolean {
  const message = entry.message as Json | undefined;
  return (entry.type === "custom_message" ? entry.customType : message?.customType) === SESSION_NOTE_TYPE;
}

/** The session's id, start time and first user message (cached: none of them change once written). */
async function headOf(file: string, info: fs.Stats): Promise<{ id: string | null; createdAt: number; title: string | null }> {
  const cached = titleCache.get(file);
  if (cached && cached.ino === info.ino && cached.birth === info.birthtimeMs && cached.title !== null) return cached;
  let id: string | null = null;
  let createdAt = info.birthtimeMs || info.mtimeMs;
  let title: string | null = null;
  await forEachLine(file, (line) => {
    const value = parse(line);
    if (!value) return;
    if (value.type === "session") {
      if (typeof value.id === "string") id = value.id;
      const time = typeof value.timestamp === "string" ? Date.parse(value.timestamp) : NaN;
      if (Number.isFinite(time)) createdAt = time;
      return;
    }
    const shown = entryText(value);
    // A note from another tab (session_send) doesn't name the conversation.
    if (shown && (shown.role === "user" || (shown.role === "custom" && !isSessionNote(value))) && shown.text.trim()) {
      title = titleOf(shown.text);
      return false;
    }
  }, FIRST_MESSAGE_BYTES).catch(() => {});
  const result = { ino: info.ino, birth: info.birthtimeMs, id: id ?? sessionIdFromName(path.basename(file)), createdAt, title };
  titleCache.set(file, result);
  if (titleCache.size > 2000) titleCache.delete(titleCache.keys().next().value!);
  return result;
}

function readTitles(dir: string): Record<string, string> {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(dir, TITLES_FILE), "utf8"));
    return data && typeof data === "object" && data.titles && typeof data.titles === "object" ? data.titles as Record<string, string> : {};
  } catch {
    return {};
  }
}

/** Give a session a title of the user's (empty: back to its first message). */
export function setSessionTitle(dir: string, sessionId: string, title: string) {
  const titles = readTitles(dir);
  const text = title.replace(/\s+/g, " ").trim();
  if (text) titles[sessionId] = [...text].slice(0, 100).join("");
  else delete titles[sessionId];
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, TITLES_FILE);
  const temporary = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify({ version: 1, titles }, null, 2)}\n`);
  fs.renameSync(temporary, target);
}

/** The session files in a directory with their ids, newest first. */
async function sessionFiles(dir: string): Promise<{ file: string; info: fs.Stats }[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const files = await Promise.all(names.filter((name) => name.endsWith(".jsonl")).map(async (name) => {
    const file = path.join(dir, name);
    try {
      const info = await stat(file);
      return info.isFile() && info.size > 0 ? { file, info } : null;
    } catch {
      return null;
    }
  }));
  return files.filter((item) => item !== null).sort((a, b) => b.info.mtimeMs - a.info.mtimeMs).slice(0, MAX_SESSIONS);
}

/** An agent's conversations, newest first. Sessions without a message yet are left out. */
export async function listSessions(dir: string): Promise<SessionInfo[]> {
  const titles = readTitles(dir);
  const sessions: SessionInfo[] = [];
  for (const { file, info } of await sessionFiles(dir)) {
    const head = await headOf(file, info);
    if (!head.id) continue;
    const named = titles[head.id];
    if (!named && head.title === null) continue; // nothing said yet
    sessions.push({
      id: head.id,
      title: named ?? head.title ?? "（无标题）",
      named: Boolean(named),
      createdAt: head.createdAt,
      updatedAt: info.mtimeMs,
      size: info.size,
    });
  }
  return sessions;
}

/** The title a session is listed with (the user's, or its first message); null while nothing was said or the file is missing. */
export async function sessionTitle(file: string): Promise<string | null> {
  let info: fs.Stats;
  try {
    info = await stat(file);
  } catch {
    return null;
  }
  const head = await headOf(file, info);
  const named = head.id ? readTitles(path.dirname(file))[head.id] : undefined;
  return named ?? head.title;
}

/** The file of a session in the directory. */
export async function findSession(dir: string, sessionId: string): Promise<string | null> {
  if (!/^[0-9a-f-]{36}$/.test(sessionId)) return null;
  for (const { file, info } of await sessionFiles(dir)) {
    if (sessionIdFromName(path.basename(file)) === sessionId) return file;
    const head = await headOf(file, info);
    if (head.id === sessionId) return file;
  }
  return null;
}

/** Up to ±SNIPPET_CHARS around the first match, on one line. */
function snippet(text: string, index: number, length: number): string {
  const flat = (value: string) => value.replace(/\s+/g, " ");
  const before = flat(text.slice(Math.max(0, index - SNIPPET_CHARS), index));
  const match = flat(text.slice(index, index + length));
  const after = flat(text.slice(index + length, index + length + SNIPPET_CHARS));
  return `${index > SNIPPET_CHARS ? "…" : ""}${before}${match}${after}${index + length + SNIPPET_CHARS < text.length ? "…" : ""}`;
}

/**
 * Sessions whose messages (the user's, the agent's answers, group messages)
 * contain `query`, ignoring case; newest sessions first.
 */
export async function searchSessions(
  dir: string,
  query: string,
  { maxSessions = 30, hitsPerSession = 5 }: { maxSessions?: number; hitsPerSession?: number } = {},
): Promise<SessionMatch[]> {
  const needle = query.trim();
  if (!needle) return [];
  const lower = needle.toLowerCase();
  const titles = readTitles(dir);
  const results: SessionMatch[] = [];
  for (const { file, info } of await sessionFiles(dir)) {
    if (results.length >= maxSessions) break;
    const head = await headOf(file, info);
    if (!head.id) continue;
    const hits: SessionMatch["hits"] = [];
    await forEachLine(file, (line, bytes) => {
      // Cheap checks before parsing: most lines (tool results, screenshots) don't match.
      if (bytes > SEARCH_LINE_BYTES ? !line.includes(needle) : !line.toLowerCase().includes(lower)) return;
      const entry = parse(line);
      if (!entry || typeof entry.id !== "string") return;
      const shown = entryText(entry);
      if (!shown) return;
      const index = shown.text.toLowerCase().indexOf(lower);
      if (index === -1) return;
      const text = shown.role === "user" || shown.role === "custom" ? splitAttachments(shown.text).text : shown.text;
      const at = text.toLowerCase().indexOf(lower);
      hits.push({ entryId: entry.id, role: shown.role, snippet: snippet(at === -1 ? shown.text : text, at === -1 ? index : at, needle.length), at: shown.at });
      if (hits.length >= hitsPerSession) return false;
    }).catch(() => {});
    if (hits.length) {
      results.push({ sessionId: head.id, title: titles[head.id] ?? head.title ?? "（无标题）", updatedAt: info.mtimeMs, hits });
    }
  }
  return results;
}

/** When a session file's conversation started (its header's timestamp), or null. */
export function sessionStarted(file: string): string | null {
  try {
    const handle = fs.openSync(file, "r");
    try {
      const buffer = Buffer.alloc(4096);
      const read = fs.readSync(handle, buffer, 0, buffer.length, 0);
      const header = JSON.parse(buffer.subarray(0, read).toString("utf8").split("\n")[0]) as { type?: string; timestamp?: unknown };
      return header.type === "session" && typeof header.timestamp === "string" && !Number.isNaN(Date.parse(header.timestamp)) ? header.timestamp : null;
    } finally {
      fs.closeSync(handle);
    }
  } catch {
    return null;
  }
}
