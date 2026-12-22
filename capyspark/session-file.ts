/**
 * CapySpark's session files: pi's version 3 session format (a JSONL tree), so
 * sessions pi wrote continue under CapySpark and lib/agent/history-store.ts reads
 * CapySpark's files unchanged (docs/agent-runtime-design.md, "会话文件").
 *
 *   first line   { type: "session", version: 3, id, timestamp, cwd }
 *   each entry   { type, id, parentId, timestamp, … }, a child of the current leaf
 *
 * The file is created only once the session holds a user or assistant
 * message; every entry after that is one synchronous append, so an entry is on
 * disk before anything reports it. Adapted from pi-coding-agent's
 * session-manager.js (MIT).
 */
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { ImageContent, SystemMessage, TextContent, Usage } from "@earendil-works/pi-ai";

import { isAudio } from "../lib/agent/audio";
import type { AgentMessage, CustomMessage } from "./messages";

export const SESSION_VERSION = 3;

interface EntryBase {
  id: string;
  parentId: string | null;
  timestamp: string;
}

export type SessionEntry = EntryBase & (
  | { type: "message"; message: AgentMessage }
  | { type: "custom_message"; customType: string; content: CustomMessage["content"]; display: boolean; details?: unknown }
  | { type: "custom"; customType: string; data?: unknown }
  | { type: "model_change"; provider: string; modelId: string }
  | { type: "thinking_level_change"; thinkingLevel: string }
  | {
      type: "compaction";
      summary: string;
      firstKeptEntryId: string;
      tokensBefore: number;
      details?: unknown;
      usage?: Usage;
      fromHook?: boolean;
      systemMessage?: SystemMessage;
    }
  | { type: "context_edit"; targetId: string; replacement: { content: string | (TextContent | ImageContent)[] } | null }
  | { type: "branch_summary"; fromId: string | null; summary: string; details?: unknown }
  | { type: "label"; targetId: string; label?: string }
  | { type: "session_info"; name?: string }
  | { type: "usage"; kind?: string; provider?: string; model?: string; usage?: Usage }
);

/** An entry's own fields (what `append` is given). */
type EntryFields = SessionEntry extends infer E ? (E extends SessionEntry ? Omit<E, "id" | "parentId" | "timestamp"> : never) : never;

export interface SessionHeader {
  type: "session";
  version: number;
  id: string;
  timestamp: string;
  cwd: string;
  parentSession?: string;
}

/** One context entry and the messages it contributes. */
export interface ProjectedEntry {
  entry: SessionEntry;
  messages: AgentMessage[];
}

export interface SessionProjection {
  entries: ProjectedEntry[];
  messages: AgentMessage[];
  thinkingLevel: string | null;
  model: { provider: string; modelId: string } | null;
}

/** A time-ordered UUID (v7), as pi names its sessions. */
export function uuidv7(): string {
  const bytes = randomBytes(16);
  // 48-bit millisecond timestamp, big-endian.
  let ms = Date.now();
  for (let i = 5; i >= 0; i--) {
    bytes[i] = ms % 256;
    ms = Math.floor(ms / 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The directory pi (and CapySpark) keep a working directory's sessions in when the agent has no session directory of its own. */
export function defaultSessionDir(agentDir: string, cwd: string): string {
  const resolved = path.resolve(cwd);
  const safe = `--${resolved.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return path.join(path.resolve(agentDir), "sessions", safe);
}

function readHeader(file: string): SessionHeader | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const buffer = Buffer.alloc(64 * 1024);
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const first = buffer.subarray(0, read).toString("utf8").split("\n")[0];
    const header = JSON.parse(first);
    return header?.type === "session" && typeof header.id === "string" ? header : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** The newest session (by modification time) with a readable header in `dir`, if any. */
export function newestSession(dir: string): string | null {
  let files: { file: string; mtime: number }[];
  try {
    files = fs.readdirSync(dir)
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => path.join(dir, name))
      .map((file) => ({ file, mtime: fs.statSync(file).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
  } catch {
    return null;
  }
  return files.find(({ file }) => readHeader(file))?.file ?? null;
}

/** The file is not a session file (no header, or a format CapySpark does not read). */
export class SessionFormatError extends Error {
  override name = "SessionFormatError";
}

const CHUNK = 1 << 20;

/** Where a line is in its file, in bytes (without the newline). */
interface LineSpan {
  offset: number;
  length: number;
}

/**
 * Each line of a file, read in chunks (a session file can outgrow the
 * longest string V8 allows, about 512 MiB), with where it is in the file.
 * Says whether the file ends with a newline (an empty file counts as
 * ending with one).
 */
function forEachLine(file: string, onLine: (line: string, span: LineSpan) => void): { endsWithNewline: boolean } {
  const fd = fs.openSync(file, "r");
  try {
    const chunk = Buffer.alloc(CHUNK);
    let pending: Buffer[] = [];
    let lastByte = 10;
    /** The file offset of the chunk, and of the line being read. */
    let position = 0;
    let lineStart = 0;
    for (;;) {
      const read = fs.readSync(fd, chunk, 0, CHUNK, null);
      if (read === 0) break;
      const view = chunk.subarray(0, read);
      let start = 0;
      for (let newline = view.indexOf(10, start); newline !== -1; newline = view.indexOf(10, start)) {
        pending.push(view.subarray(start, newline));
        const end = position + newline;
        onLine(Buffer.concat(pending).toString("utf8"), { offset: lineStart, length: end - lineStart });
        pending = [];
        start = newline + 1;
        lineStart = end + 1;
      }
      // The chunk buffer is reused: keep a copy of the unfinished line.
      if (start < read) pending.push(Buffer.from(view.subarray(start)));
      lastByte = view[read - 1];
      position += read;
    }
    if (pending.length) onLine(Buffer.concat(pending).toString("utf8"), { offset: lineStart, length: position - lineStart });
    return { endsWithNewline: lastByte === 10 };
  } finally {
    fs.closeSync(fd);
  }
}

/** The session id in a file name `<timestamp>_<id>.jsonl`, if it has one. */
function idFromName(file: string): string | null {
  return /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/.exec(path.basename(file))?.[1] ?? null;
}

export class SessionFile {
  private header: SessionHeader;
  private all: SessionEntry[] = [];
  private byId = new Map<string, SessionEntry>();
  private leaf: string | null = null;
  private flushed: boolean;
  /** The file may not end with a newline (a write failed part way): the next append starts a line. */
  private brokenTail = false;

  private constructor(readonly file: string, header: SessionHeader, entries: SessionEntry[], flushed: boolean) {
    this.header = header;
    this.flushed = flushed;
    for (const entry of entries) {
      this.all.push(entry);
      this.byId.set(entry.id, entry);
    }
    this.leaf = entries.length ? entries[entries.length - 1].id : null;
  }

  /** A new session in `dir`; its file appears with the first user or assistant message. */
  static create(dir: string, cwd: string): SessionFile {
    const id = uuidv7();
    const timestamp = new Date().toISOString();
    return SessionFile.createAt(path.join(dir, `${timestamp.replace(/[:.]/g, "-")}_${id}.jsonl`), cwd, id, timestamp);
  }

  /**
   * A new session at exactly this path: a session reopened (a restart)
   * before its first message reached the disk, as pi does it. It keeps the
   * id its file name gives.
   */
  static createAt(file: string, cwd: string, id = idFromName(file) ?? uuidv7(), timestamp = new Date().toISOString()): SessionFile {
    return new SessionFile(file, { type: "session", version: SESSION_VERSION, id, timestamp, cwd }, [], false);
  }

  /**
   * Open a session for a restart: the file, or a new session at its path
   * when it was never written (or is empty: a crash right after creating it).
   */
  static reopen(file: string, cwd: string): SessionFile {
    const size = fs.statSync(file, { throwIfNoEntry: false })?.size;
    if (!size) {
      if (size === 0) fs.rmSync(file, { force: true });
      return SessionFile.createAt(file, cwd);
    }
    return SessionFile.open(file);
  }

  /** Read a session file. Version 2 files are read as version 3 (pi's `hookMessage` role is `custom`). */
  static open(file: string): SessionFile {
    let header: SessionHeader | null = null;
    const entries: SessionEntry[] = [];
    // A long session's file holds every screenshot it ever took. Their data is
    // set aside while reading, so memory never holds them all at once, and
    // read back afterwards only for the entries still in the context: what
    // releaseImages() would have kept.
    const setAside = new Map<string, LineSpan>();
    const { endsWithNewline } = forEachLine(file, (line, span) => {
      if (!line.trim()) return;
      let record: Record<string, unknown>;
      try {
        record = JSON.parse(line);
      } catch {
        return; // a partial last line from a crash
      }
      if (record.type === "session") {
        header ??= record as unknown as SessionHeader;
        return;
      }
      if (typeof record.id !== "string" || typeof record.type !== "string") return;
      if (record.type === "message") {
        const message = record.message as { role?: string; content?: unknown } | undefined;
        if (message?.role === "hookMessage") message.role = "custom";
        if (message && setAsideImages(message)) setAside.set(record.id, span);
      } else if (record.type === "custom_message" && setAsideImages(record)) {
        setAside.set(record.id, span);
      }
      entries.push(record as unknown as SessionEntry);
    });
    const found = header as SessionHeader | null;
    if (!found) throw new SessionFormatError(`${file} is not a session file.`);
    if (found.version === 1) throw new SessionFormatError(`${file} uses session format 1, which CapySpark does not read.`);
    // A partial last line (a write cut short) is left behind; new entries start on a line of their own (pi does this too).
    if (!endsWithNewline) fs.appendFileSync(file, "\n");
    const session = new SessionFile(file, { ...found, version: SESSION_VERSION }, entries, true);
    if (setAside.size) session.readBackImages(setAside);
    return session;
  }

  /** Read back the images `open` set aside, for the entries in the context. */
  private readBackImages(setAside: Map<string, LineSpan>) {
    const wanted = [...this.visibleIds()]
      .flatMap((id) => {
        const span = setAside.get(id);
        return span ? [{ id, ...span }] : [];
      })
      .sort((a, b) => a.offset - b.offset);
    if (!wanted.length) return;
    const fd = fs.openSync(this.file, "r");
    try {
      for (const { id, offset, length } of wanted) {
        const bytes = Buffer.alloc(length);
        fs.readSync(fd, bytes, 0, length, offset);
        let record: { message?: { content?: unknown }; content?: unknown };
        try {
          record = JSON.parse(bytes.toString("utf8"));
        } catch {
          continue;
        }
        const entry = this.byId.get(id);
        if (entry?.type === "message") (entry.message as { content?: unknown }).content = record.message?.content;
        else if (entry?.type === "custom_message") entry.content = record.content as typeof entry.content;
      }
    } finally {
      fs.closeSync(fd);
    }
  }

  /**
   * The newest session in `dir`, or a new one when there is none or it is
   * not a session file. Not filtered by working directory: the directory is
   * the agent's. Other errors (permissions, I/O) are thrown, so a
   * conversation is never silently left behind.
   */
  static continueRecent(dir: string, cwd: string): SessionFile {
    const file = newestSession(dir);
    if (file) {
      try {
        return SessionFile.open(file);
      } catch (error) {
        if (!(error instanceof SessionFormatError)) throw error;
      }
    }
    return SessionFile.create(dir, cwd);
  }

  get id(): string {
    return this.header.id;
  }

  get cwd(): string {
    return this.header.cwd;
  }

  get leafId(): string | null {
    return this.leaf;
  }

  /** The file exists on disk. */
  get persisted(): boolean {
    return this.flushed;
  }

  entries(): readonly SessionEntry[] {
    return this.all;
  }

  getEntry(id: string): SessionEntry | undefined {
    return this.byId.get(id);
  }

  /** Entries after `since` in file order (all without it); throws for an unknown id. */
  entriesSince(since?: string): SessionEntry[] {
    if (!since) return [...this.all];
    const index = this.all.findIndex((entry) => entry.id === since);
    if (index === -1) throw new Error(`Entry ${since} not found`);
    return this.all.slice(index + 1);
  }

  private newId(): string {
    for (let i = 0; i < 100; i++) {
      const id = randomUUID().slice(0, 8);
      if (!this.byId.has(id)) return id;
    }
    return randomUUID();
  }

  private hasConversation(): boolean {
    return this.all.some((entry) => entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant"));
  }

  private persist(entry: SessionEntry) {
    if (!this.flushed) {
      if (!this.hasConversation()) return;
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const fd = fs.openSync(this.file, "wx", 0o600);
      try {
        fs.writeSync(fd, `${JSON.stringify(this.header)}\n`);
        for (const existing of this.all) fs.writeSync(fd, `${JSON.stringify(existing)}\n`);
      } finally {
        fs.closeSync(fd);
      }
      this.flushed = true;
    } else {
      // After a failed write the file may end in part of a line: begin a new one first.
      const line = `${this.brokenTail ? "\n" : ""}${JSON.stringify(entry)}\n`;
      try {
        fs.appendFileSync(this.file, line);
        this.brokenTail = false;
      } catch (error) {
        this.brokenTail = true;
        throw error;
      }
    }
  }

  /** Append as a child of the leaf; the entry becomes the leaf. */
  private append(fields: EntryFields, id = this.newId()): SessionEntry {
    const entry = { ...fields, id, parentId: this.leaf, timestamp: new Date().toISOString() } as SessionEntry;
    const previous = this.leaf;
    this.all.push(entry);
    this.byId.set(entry.id, entry);
    this.leaf = entry.id;
    try {
      this.persist(entry);
    } catch (error) {
      // An entry that was not written must not become the parent of later ones.
      this.all.pop();
      this.byId.delete(entry.id);
      this.leaf = previous;
      throw error;
    }
    return entry;
  }

  /** Messages; custom messages go through appendCustomMessage, summaries through their own entries. */
  appendMessage(message: AgentMessage): string {
    if (message.role === "custom") {
      return this.appendCustomMessage(message.customType, message.content, message.display, message.details);
    }
    return this.append({ type: "message", message }).id;
  }

  appendCustomMessage(customType: string, content: CustomMessage["content"], display: boolean, details?: unknown): string {
    return this.append({ type: "custom_message", customType, content, display, details }).id;
  }

  /** An entry for the app (e.g. approval records); never part of the model's context. */
  appendCustom(customType: string, data: unknown): SessionEntry {
    return this.append({ type: "custom", customType, data });
  }

  appendModelChange(provider: string, modelId: string): string {
    return this.append({ type: "model_change", provider, modelId }).id;
  }

  appendThinkingLevelChange(thinkingLevel: string): string {
    return this.append({ type: "thinking_level_change", thinkingLevel }).id;
  }

  appendCompaction(input: { summary: string; firstKeptEntryId?: string; tokensBefore: number; details?: unknown; usage?: Usage; systemMessage?: SystemMessage }): string {
    const timestamp = new Date().toISOString();
    const id = this.newId();
    const entry = this.append({
      type: "compaction",
      summary: input.summary,
      // Nothing kept: pi points the entry at itself.
      firstKeptEntryId: input.firstKeptEntryId ?? id,
      tokensBefore: input.tokensBefore,
      details: input.details,
      usage: input.usage,
      fromHook: false,
      ...(input.systemMessage ? { systemMessage: { ...input.systemMessage, timestamp: new Date(timestamp).getTime() } } : {}),
    }, id);
    return entry.id;
  }

  /** Hide (`null`) or replace an earlier entry's content in the model's context; the entry itself stays. */
  appendContextEdit(targetId: string, replacement: { content: string | (TextContent | ImageContent)[] } | null): string {
    const target = this.byId.get(targetId);
    if (!target) throw new Error(`Entry ${targetId} not found`);
    const editable = target.type === "custom_message"
      || (target.type === "message" && ["user", "assistant", "toolResult"].includes(target.message.role));
    if (!editable) throw new Error(`Entry ${targetId} does not contribute editable model content`);
    const role = target.type === "message" ? target.message.role : "custom";
    const normalized = replacement !== null && (role === "assistant" || role === "toolResult") && typeof replacement.content === "string"
      ? { content: [{ type: "text" as const, text: replacement.content }] }
      : replacement;
    return this.append({ type: "context_edit", targetId, replacement: normalized }).id;
  }

  /**
   * Images the model will not see again leave memory (the file keeps them,
   * and history reads the file): those of entries outside the context of
   * `leafId` (before the latest compaction, other branches) and of entries
   * the context replaces with a context edit. Returns how many were released.
   */
  releaseImages(leafId: string | null = this.leaf): number {
    const visible = this.visibleIds(leafId);
    let released = 0;
    for (const entry of this.all) {
      if (visible.has(entry.id)) continue;
      if (entry.type === "message") {
        const message = entry.message as { content?: unknown };
        const content = withoutImageData(message.content);
        if (content) {
          message.content = content.blocks;
          released += content.count;
        }
      } else if (entry.type === "custom_message") {
        const content = withoutImageData(entry.content);
        if (content) {
          entry.content = content.blocks as typeof entry.content;
          released += content.count;
        }
      }
    }
    return released;
  }

  /** The entries whose own content the model sees from `leafId` (a context edit replaces its target's). */
  private visibleIds(leafId: string | null = this.leaf): Set<string> {
    const context = this.projection(leafId).entries.map((item) => item.entry);
    const visible = new Set(context.map((entry) => entry.id));
    for (const entry of context) if (entry.type === "context_edit") visible.delete(entry.targetId);
    return visible;
  }

  /** Root-to-leaf path. */
  branch(leafId: string | null = this.leaf): SessionEntry[] {
    const path: SessionEntry[] = [];
    let current = leafId ? this.byId.get(leafId) : undefined;
    while (current) {
      path.push(current);
      current = current.parentId ? this.byId.get(current.parentId) : undefined;
    }
    return path.reverse();
  }

  /**
   * The model's context from the leaf, as pi builds it: the active branch;
   * from the latest compaction on, its system message and summary, then the
   * kept entries and everything after; the latest context edit per target.
   */
  projection(leafId: string | null = this.leaf): SessionProjection {
    const branch = this.branch(leafId);
    let thinkingLevel: string | null = null;
    let model: SessionProjection["model"] = null;
    for (const entry of branch) {
      if (entry.type === "thinking_level_change") thinkingLevel = entry.thinkingLevel;
      else if (entry.type === "model_change") model = { provider: entry.provider, modelId: entry.modelId };
      else if (entry.type === "message" && entry.message.role === "assistant") {
        model = { provider: entry.message.provider, modelId: entry.message.model };
      }
    }

    let compaction: Extract<SessionEntry, { type: "compaction" }> | null = null;
    for (const entry of branch) if (entry.type === "compaction") compaction = entry;
    let contextEntries = branch;
    if (compaction) {
      const index = branch.findIndex((entry) => entry.id === compaction!.id);
      contextEntries = [compaction];
      let kept = false;
      for (let i = 0; i < index; i++) {
        const entry = branch[i];
        if (entry.id === compaction.firstKeptEntryId) kept = true;
        if (kept && !(entry.type === "message" && entry.message.role === "system")) contextEntries.push(entry);
      }
      // A loop, not push(...): spreading ~120k entries overflows the stack (pi #12154).
      for (let i = index + 1; i < branch.length; i++) contextEntries.push(branch[i]);
    }

    const edits = new Map<string, Extract<SessionEntry, { type: "context_edit" }>>();
    for (const entry of contextEntries) if (entry.type === "context_edit") edits.set(entry.targetId, entry);
    const entries = contextEntries.map((entry, index) => ({
      entry,
      messages: entry.type === "compaction" && index > 0 ? [] : projectEntry(entry, edits.get(entry.id)),
    }));
    return { entries, messages: entries.flatMap((item) => item.messages), thinkingLevel, model };
  }
}

export const RELEASED_IMAGE = "[Image no longer in the context.]";
export const RELEASED_RECORDING = "[Recording no longer in the context.]";

/** Content with every image and recording replaced by a note, or null when there is none. */
function withoutImageData(content: unknown): { blocks: unknown[]; count: number } | null {
  if (!Array.isArray(content)) return null;
  let count = 0;
  const blocks = content.map((block) => {
    const audio = isAudio(block);
    if (!audio && (!block || typeof block !== "object" || (block as { type?: unknown }).type !== "image")) return block;
    count++;
    return { type: "text", text: audio ? RELEASED_RECORDING : RELEASED_IMAGE };
  });
  return count ? { blocks, count } : null;
}

/** Replace the images in `holder.content` with notes (as releaseImages does); whether there were any. */
function setAsideImages(holder: { content?: unknown }): boolean {
  const content = withoutImageData(holder.content);
  if (!content) return false;
  holder.content = content.blocks;
  return true;
}

/** The messages one entry contributes to the model's context. */
function entryMessages(entry: SessionEntry): AgentMessage[] {
  switch (entry.type) {
    case "message": {
      const message = entry.message as AgentMessage & { content?: unknown };
      if (message.role === "system" && message.content == null) return [{ ...message, content: "" }];
      if ((message.role === "user" || message.role === "assistant" || message.role === "toolResult") && message.content == null) {
        return [{ ...message, content: [] } as AgentMessage];
      }
      return [message];
    }
    case "custom_message":
      return [{
        role: "custom",
        customType: entry.customType,
        content: entry.content ?? [],
        display: entry.display,
        details: entry.details,
        timestamp: new Date(entry.timestamp).getTime(),
      }];
    case "branch_summary":
      return entry.summary ? [{ role: "branchSummary", summary: entry.summary, fromId: entry.fromId, timestamp: new Date(entry.timestamp).getTime() }] : [];
    case "compaction": {
      const summary: AgentMessage = { role: "compactionSummary", summary: entry.summary, tokensBefore: entry.tokensBefore, timestamp: new Date(entry.timestamp).getTime() };
      return entry.systemMessage ? [entry.systemMessage, summary] : [summary];
    }
    default:
      return [];
  }
}

function projectEntry(entry: SessionEntry, edit: Extract<SessionEntry, { type: "context_edit" }> | undefined): AgentMessage[] {
  const messages = entryMessages(entry);
  if (!edit) return messages;
  if (edit.replacement === null) return [];
  const replacement = edit.replacement;
  return messages.map((message) => {
    if (message.role !== "user" && message.role !== "assistant" && message.role !== "toolResult" && message.role !== "custom") return message;
    const content = (message.role === "assistant" || message.role === "toolResult") && typeof replacement.content === "string"
      ? [{ type: "text" as const, text: replacement.content }]
      : replacement.content;
    return { ...message, content } as AgentMessage;
  });
}
