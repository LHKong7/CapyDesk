/** Read-only, bounded pages of pi 1.5.2's append-only session tree. */
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { open, stat, type FileHandle } from "node:fs/promises";

import { REVIEW_ENTRY_TYPE } from "./approval-shared";
import type { ChatMessage, ReviewRecord } from "./protocol";

const CHUNK_BYTES = 64 * 1024;
const PAGE_MESSAGES = 40;
const PAGE_BYTES = 1024 * 1024;
/**
 * What the user attached (photos, recordings of voice messages) counts for a
 * part of its size: one of them would otherwise be a page of its own.
 */
const ATTACHED_SHARE = 1 / 8;
// The WebSocket accepts up to 25 MiB of already-encoded JSON, including images.
export const MAX_HISTORY_RECORD_BYTES = 32 * 1024 * 1024;
const STALE = "聊天历史已变化，请重新加载聊天。";
const INVALID_CURSOR = "历史分页游标无效或已过期。";

type Json = Record<string, unknown>;
type StoredMessage = ChatMessage & { id: string };
interface Entry extends Json {
  type: string;
  id: string;
  parentId: string | null;
}
interface Identity {
  dev: number;
  ino: number;
  size: number;
}
interface Cursor extends Identity {
  version: 1;
  epoch: string;
  sessionId: string;
  before: number;
  nextId: string;
}
interface Line {
  text: string;
  start: number;
  bytes: number;
}
export interface HistoryPage {
  messages: ChatMessage[];
  reviews: Record<string, ReviewRecord>;
  olderCursor: string | null;
}

function record(value: unknown): Json | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : null;
}

function parse(text: string): Json | null {
  try {
    return record(JSON.parse(text.trim()));
  } catch {
    // Pi also skips malformed physical lines. A broken parent chain still fails below.
    return null;
  }
}

function entryFromLine(text: string): Entry | null {
  const value = parse(text);
  return value && value.type !== "session" && typeof value.type === "string" &&
    typeof value.id === "string" && value.id.length > 0 &&
    (value.parentId === null || typeof value.parentId === "string")
    ? (value as Entry)
    : null;
}

async function readChunk(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, position + filled);
    if (bytesRead === 0) throw new Error(STALE);
    filled += bytesRead;
  }
  return buffer;
}

function checkRecordSize(bytes: number) {
  if (bytes > MAX_HISTORY_RECORD_BYTES) throw new Error("单条聊天历史记录超过 32 MiB，无法加载。");
}

/** Decode only complete physical lines; an unfinished append at EOF is discarded. */
async function* reverseLines(handle: FileHandle, end: number, minimum = 0): AsyncGenerator<Line> {
  let position = end;
  let lineEnd = end;
  let foundDelimiter = false;
  let parts: Buffer[] = [];
  let partBytes = 0;
  while (position > minimum) {
    const start = Math.max(minimum, position - CHUNK_BYTES);
    const chunk = await readChunk(handle, start, position - start);
    let right = chunk.length;
    let newline = chunk.lastIndexOf(10, right - 1);
    while (newline !== -1) {
      if (foundDelimiter) {
        const segment = chunk.subarray(newline + 1, right);
        const bytes = segment.length + partBytes;
        checkRecordSize(bytes);
        const line = parts.length
          ? Buffer.concat([segment, ...parts.reverse()], bytes)
          : segment;
        // Clear fragments before yielding: retained memory is one record plus one chunk.
        parts = [];
        partBytes = 0;
        yield { text: line.toString("utf8"), start: start + newline + 1, bytes };
      } else {
        foundDelimiter = true;
      }
      lineEnd = start + newline;
      right = newline;
      newline = right > 0 ? chunk.lastIndexOf(10, right - 1) : -1;
    }
    if (foundDelimiter && right > 0) {
      const fragment = chunk.subarray(0, right);
      parts.push(fragment);
      partBytes += fragment.length;
      checkRecordSize(partBytes);
    }
    position = start;
  }
  if (foundDelimiter && lineEnd > minimum) {
    yield { text: Buffer.concat(parts.reverse(), partBytes).toString("utf8"), start: minimum, bytes: partBytes };
  }
}

async function checkHeader(handle: FileHandle, size: number, sessionId: string) {
  let parts: Buffer[] = [];
  let bytes = 0;
  for (let position = 0; position < size;) {
    const chunk = await readChunk(handle, position, Math.min(CHUNK_BYTES, size - position));
    let left = 0;
    for (let newline = chunk.indexOf(10); newline !== -1; newline = chunk.indexOf(10, left)) {
      const segment = chunk.subarray(left, newline);
      checkRecordSize(bytes + segment.length);
      const value = parse(Buffer.concat([...parts, segment], bytes + segment.length).toString("utf8"));
      parts = [];
      bytes = 0;
      if (value) {
        if (value.type !== "session" || value.id !== sessionId ||
          (value.version !== 2 && value.version !== 3)) {
          throw new Error("会话文件与当前聊天不匹配，或历史格式不受支持。");
        }
        return;
      }
      left = newline + 1;
    }
    if (left < chunk.length) {
      const fragment = chunk.subarray(left);
      parts.push(fragment);
      bytes += fragment.length;
      checkRecordSize(bytes);
    }
    position += chunk.length;
  }
  throw new Error("会话文件缺少完整的历史文件头。");
}

function attachedBytes(message: ChatMessage): number {
  if (!Array.isArray(message.content)) return 0;
  return message.content.reduce((sum, block) => sum + ((block.type === "image" || block.type === "audio") && typeof block.data === "string" ? block.data.length : 0), 0);
}

function messageFromEntry(entry: Entry): StoredMessage | null {
  const timestamp = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
  const time = Number.isFinite(timestamp) ? { timestamp } : {};
  if (entry.type === "message") {
    const message = record(entry.message);
    if (!message || !["user", "assistant", "toolResult", "custom"].includes(String(message.role))) return null;
    if (message.role === "custom" && message.display !== true) return null;
    return { ...message, id: entry.id, content: message.content ?? [] } as StoredMessage;
  }
  if (entry.type === "custom_message" && entry.display === true) {
    return {
      id: entry.id, role: "custom", content: (entry.content ?? []) as ChatMessage["content"],
      display: true, customType: typeof entry.customType === "string" ? entry.customType : undefined,
      details: entry.details, ...time,
    };
  }
  if (entry.type === "compaction" || entry.type === "branch_summary") {
    return {
      id: entry.id, role: entry.type === "compaction" ? "compactionSummary" : "branchSummary",
      content: typeof entry.summary === "string" ? entry.summary : "", ...time,
    };
  }
  return null;
}

function reviewFromEntry(entry: Entry): ReviewRecord | null {
  if (entry.type !== "custom" || entry.customType !== REVIEW_ENTRY_TYPE) return null;
  const value = record(entry.data);
  return value && typeof value.toolCallId === "string" && typeof value.toolName === "string" &&
    ["user", "agent", "auto"].includes(String(value.mode)) &&
    (value.decision === "allow" || value.decision === "deny")
    ? (value as unknown as ReviewRecord)
    : null;
}

export class SessionHistory {
  readonly epoch = randomUUID();
  private readonly cursorKey = randomBytes(32);
  private identity: Identity | undefined;

  constructor(private readonly file: string, private readonly sessionId: string) {}

  private checkIdentity(info: Identity, expected = this.identity) {
    if (!Number.isSafeInteger(info.size) || info.size < 0 ||
      (expected && (info.dev !== expected.dev || info.ino !== expected.ino || info.size < expected.size))) {
      throw new Error(STALE);
    }
    this.identity = { dev: info.dev, ino: info.ino, size: Math.max(info.size, this.identity?.size ?? 0) };
  }

  private async openFile(): Promise<{ handle: FileHandle; info: Identity } | null> {
    let handle: FileHandle;
    try {
      handle = await open(this.file, "r");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (this.identity) throw new Error(STALE);
      return null;
    }
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new Error(STALE);
      this.checkIdentity(info);
      await checkHeader(handle, info.size, this.sessionId);
      return { handle, info };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  private async verifyFile(handle: FileHandle, expected: Identity) {
    this.checkIdentity(await handle.stat(), expected);
    try {
      this.checkIdentity(await stat(this.file), expected);
    } catch {
      throw new Error(STALE);
    }
  }

  private encodeCursor(cursor: Cursor): string {
    const payload = Buffer.from(JSON.stringify(cursor)).toString("base64url");
    const signature = createHmac("sha256", this.cursorKey).update(payload).digest("base64url");
    return `${payload}.${signature}`;
  }

  private decodeCursor(value: string): Cursor {
    if (value.length > 4096 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value)) throw new Error(INVALID_CURSOR);
    const [payload, signature] = value.split(".");
    const actual = Buffer.from(signature, "base64url");
    const expected = createHmac("sha256", this.cursorKey).update(payload).digest();
    if (actual.toString("base64url") !== signature || actual.length !== expected.length ||
      !timingSafeEqual(actual, expected)) throw new Error(INVALID_CURSOR);
    const cursor = parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!cursor || cursor.version !== 1 || cursor.epoch !== this.epoch || cursor.sessionId !== this.sessionId ||
      typeof cursor.dev !== "number" || typeof cursor.ino !== "number" ||
      typeof cursor.size !== "number" || !Number.isSafeInteger(cursor.size) ||
      typeof cursor.before !== "number" || !Number.isSafeInteger(cursor.before) ||
      cursor.before <= 0 || cursor.before > cursor.size || typeof cursor.nextId !== "string" || !cursor.nextId) {
      throw new Error(INVALID_CURSOR);
    }
    return cursor as unknown as Cursor;
  }

  async lastEntryId(): Promise<string | undefined> {
    const file = await this.openFile();
    if (!file) return undefined;
    try {
      let id: string | undefined;
      for await (const line of reverseLines(file.handle, file.info.size)) {
        const entry = entryFromLine(line.text);
        if (entry) { id = entry.id; break; }
      }
      await this.verifyFile(file.handle, file.info);
      return id;
    } finally {
      await file.handle.close();
    }
  }

  async page({ leafId, cursor: encoded }: { leafId?: string | null; cursor?: string }): Promise<HistoryPage> {
    const cursor = encoded === undefined ? undefined : this.decodeCursor(encoded);
    const file = await this.openFile();
    if (!file) {
      if (cursor || leafId) throw new Error(STALE);
      return { messages: [], reviews: {}, olderCursor: null };
    }
    try {
      if (cursor) this.checkIdentity(file.info, cursor);
      let wanted = cursor ? cursor.nextId : leafId;
      const messages: StoredMessage[] = [];
      const pageEnd = cursor?.before ?? file.info.size;
      let pageLeaf: string | undefined;
      let pageStart = pageEnd;
      let bytes = 0;
      let olderCursor: string | null = null;
      if (wanted !== null) {
        for await (const line of reverseLines(file.handle, pageEnd)) {
          const entry = entryFromLine(line.text);
          if (!entry || (wanted !== undefined && entry.id !== wanted)) continue;
          pageLeaf ??= entry.id;
          pageStart = line.start;
          wanted = entry.parentId;
          bytes += line.bytes;
          const message = messageFromEntry(entry);
          if (message) messages.push(message);
          if (message?.role === "user") bytes -= attachedBytes(message) * (1 - ATTACHED_SHARE);
          if (wanted === null) break;
          // Reading backwards through the assistant includes all its newer tool results.
          // A single large group may exceed the budget, but it must not be split.
          if ((messages.length >= PAGE_MESSAGES || bytes >= PAGE_BYTES) &&
            (message?.role === "assistant" || message?.role === "user")) {
            olderCursor = this.encodeCursor({
              version: 1, epoch: this.epoch, sessionId: this.sessionId,
              dev: file.info.dev, ino: file.info.ino, size: cursor?.size ?? file.info.size,
              before: line.start, nextId: wanted,
            });
            break;
          }
        }
      }
      if (wanted && olderCursor === null) throw new Error(`聊天历史不完整：找不到记录 ${wanted}。`);
      const toolIds = new Set<string>();
      for (const message of messages) {
        if (message.toolCallId) toolIds.add(message.toolCallId);
        if (Array.isArray(message.content)) {
          for (const block of message.content) if (block.type === "toolCall") toolIds.add(block.id);
        }
      }
      const reviews = new Map<string, ReviewRecord>();
      if (toolIds.size && pageLeaf) {
        // Reviews can precede results that have not finished yet. Revisit only this
        // page after learning its tool IDs, rather than retaining arbitrary metadata.
        let reviewParent: string | null = pageLeaf;
        for await (const line of reverseLines(file.handle, pageEnd, pageStart)) {
          const entry = entryFromLine(line.text);
          if (!entry || entry.id !== reviewParent) continue;
          reviewParent = entry.parentId;
          const review = reviewFromEntry(entry);
          if (review && toolIds.has(review.toolCallId) && !reviews.has(review.toolCallId)) {
            reviews.set(review.toolCallId, review);
          }
        }
      }
      await this.verifyFile(file.handle, file.info);
      return {
        messages: messages.reverse(),
        reviews: Object.fromEntries(reviews),
        olderCursor,
      };
    } finally {
      await file.handle.close();
    }
  }
}
