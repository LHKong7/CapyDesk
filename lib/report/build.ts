/**
 * Build a run report (lib/report/report-config.ts) from a session file: the
 * file is read once to index its entries (ids, parents, where each line is),
 * the active branch is followed from the last entry, the run is picked, and
 * only that run's lines are read again in full.
 */
import { open } from "node:fs/promises";

import { REVIEW_ENTRY_TYPE } from "../agent/approval-shared";
import { splitAttachments } from "../agent/attachments";
import type { ChatMessage } from "../agent/protocol";
import { titleOf } from "../agent/session-list";
import { describeTool } from "../agent/tool-meta";
import { amountOf } from "../usage/usage-config";
import type { ReportImage, ReportStatus, ReportStep, RunReportData, RunSelector } from "./report-config";

type Json = Record<string, unknown>;

interface Indexed {
  id: string;
  parentId: string | null;
  type: string;
  offset: number;
  length: number;
  role?: string;
  display?: boolean;
  stopReason?: string;
  at?: number;
}

const CHUNK = 1024 * 1024;
const ARG_CHARS = 1500;
const RESULT_CHARS = 3000;
/** Tools whose `path` argument is a file they wrote. */
const WRITING_TOOLS = new Set(["write", "edit", "create_document", "edit_document", "edit_spreadsheet"]);

export interface BuildOptions {
  agent: { id: string; name: string };
  /** How images are kept: as `/agent-images/` URLs (`toUrl`), as data, or left out. */
  images: "url" | "data" | "none";
  /** Turns an image into its URL (HistoryMedia.projectMessage). */
  toUrl?: (image: { data: string; mimeType: string }) => string | null;
  /** At most this many images (the rest are counted as omitted). */
  maxImages?: number;
}

/** Every complete line of a file with where it starts and how long it is (bytes). */
async function forEachLine(file: string, onLine: (line: string, offset: number, length: number) => void) {
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(CHUNK);
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    let position = 0;
    let lineStart = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, CHUNK, position);
      if (bytesRead === 0) break;
      const view = buffer.subarray(0, bytesRead);
      let start = 0;
      for (let newline = view.indexOf(10); newline !== -1; newline = view.indexOf(10, start)) {
        const part = view.subarray(start, newline);
        const bytes = pendingBytes + part.length;
        const line = pending.length ? Buffer.concat([...pending, part], bytes) : part;
        onLine(line.toString("utf8"), lineStart, bytes);
        pending = [];
        pendingBytes = 0;
        start = newline + 1;
        lineStart = position + newline + 1;
      }
      if (start < bytesRead) {
        const rest = Buffer.from(view.subarray(start));
        pending.push(rest);
        pendingBytes += rest.length;
      }
      position += bytesRead;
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

const timeOf = (value: unknown) => {
  const time = typeof value === "string" ? Date.parse(value) : typeof value === "number" ? value : NaN;
  return Number.isFinite(time) ? time : undefined;
};

/** The file's entries on the active branch (the last entry and its ancestors), oldest first. */
async function activeBranch(file: string): Promise<{ sessionId: string; path: Indexed[] }> {
  const byId = new Map<string, Indexed>();
  let last: string | null = null;
  let sessionId = "";
  await forEachLine(file, (line, offset, length) => {
    if (!line.trim()) return;
    const value = parse(line);
    if (!value) return;
    if (value.type === "session") {
      if (!sessionId && typeof value.id === "string") sessionId = value.id;
      return;
    }
    if (typeof value.id !== "string" || typeof value.type !== "string") return;
    const message = value.type === "message" ? (value.message as Json | undefined) : undefined;
    byId.set(value.id, {
      id: value.id,
      parentId: typeof value.parentId === "string" ? value.parentId : null,
      type: value.type,
      offset,
      length,
      role: message ? String(message.role) : value.type === "custom_message" ? "custom" : undefined,
      display: message ? message.display === true : value.display === true,
      stopReason: typeof message?.stopReason === "string" ? message.stopReason : undefined,
      at: timeOf(value.timestamp),
    });
    last = value.id;
  });
  const path: Indexed[] = [];
  const seen = new Set<string>();
  for (let id: string | null = last; id && !seen.has(id); id = byId.get(id)?.parentId ?? null) {
    seen.add(id);
    const entry = byId.get(id);
    if (!entry) break;
    path.push(entry);
  }
  return { sessionId, path: path.reverse() };
}

const isMessage = (entry: Indexed) => entry.type === "message" || entry.type === "custom_message";
const isShownCustom = (entry: Indexed) => entry.role === "custom" && entry.display === true;

/**
 * Where runs start on the branch: each user message, and (in a group) the
 * first of the group messages that start an answer after the last one ended.
 */
function runStarts(path: Indexed[]): number[] {
  const starts: number[] = [];
  const messages = path.map((entry, index) => ({ entry, index })).filter(({ entry }) => isMessage(entry));
  for (let i = 0; i < messages.length; i++) {
    const { entry, index } = messages[i];
    if (entry.role === "user") {
      starts.push(index);
      continue;
    }
    if (!isShownCustom(entry)) continue;
    const previous = messages[i - 1]?.entry;
    if (previous && isShownCustom(previous)) continue; // inside a block of group messages
    let next = i;
    while (next < messages.length && isShownCustom(messages[next].entry)) next++;
    const after = messages[next]?.entry;
    const idle = !previous || (previous.role === "assistant" && previous.stopReason !== "toolUse");
    if (after?.role === "assistant" && idle) starts.push(index);
  }
  return starts;
}

/** The [start, end) range of the selected run on the branch; null when there is none. */
function pickRun(path: Indexed[], selector: RunSelector): [number, number] | null {
  const starts = runStarts(path);
  if (!starts.length) return null;
  let pick = starts.length - 1;
  if (selector.entryId) {
    const at = path.findIndex((entry) => entry.id === selector.entryId);
    if (at === -1) return null;
    pick = -1;
    for (let i = 0; i < starts.length; i++) if (starts[i] <= at) pick = i;
    if (pick === -1) return null;
  } else if (selector.after !== undefined) {
    pick = starts.findIndex((start) => (path[start].at ?? 0) >= selector.after!);
    if (pick === -1) return null;
  }
  return [starts[pick], starts[pick + 1] ?? path.length];
}

/** Read the given lines in full. */
async function readEntries(file: string, entries: Indexed[]): Promise<Json[]> {
  const handle = await open(file, "r");
  try {
    const result: Json[] = [];
    for (const entry of [...entries].sort((a, b) => a.offset - b.offset)) {
      const buffer = Buffer.allocUnsafe(entry.length);
      await handle.read(buffer, 0, entry.length, entry.offset);
      const value = parse(buffer.toString("utf8"));
      if (value) result.push(value);
    }
    const order = new Map(entries.map((entry, index) => [entry.id, index]));
    return result.sort((a, b) => (order.get(String(a.id)) ?? 0) - (order.get(String(b.id)) ?? 0));
  } finally {
    await handle.close();
  }
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (block && typeof block === "object" && (block as Json).type === "text" ? String((block as Json).text ?? "") : ""))
    .filter(Boolean)
    .join("\n");
}

function shorten(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…（共 ${text.length} 字）` : text;
}

function shortArgs(args: unknown): Record<string, unknown> {
  if (!args || typeof args !== "object" || Array.isArray(args)) return {};
  return Object.fromEntries(Object.entries(args as Json).map(([key, value]) => {
    if (typeof value === "string") return [key, shorten(value, ARG_CHARS)];
    if (value && typeof value === "object") {
      const json = JSON.stringify(value);
      return [key, json.length > ARG_CHARS ? shorten(json, ARG_CHARS) : value];
    }
    return [key, value];
  }));
}

/**
 * The report of one run of a session file, or null when the file has no
 * such run. Throws when the file can't be read.
 */
export async function buildRunReport(file: string, selector: RunSelector, options: BuildOptions): Promise<RunReportData | null> {
  const { sessionId, path } = await activeBranch(file);
  const range = pickRun(path, selector);
  if (!range) return null;
  const entries = await readEntries(file, path.slice(range[0], range[1]));
  const maxImages = options.maxImages ?? 200;

  let prompt = "";
  let startedAt = 0;
  let endedAt = 0;
  let model: string | null = null;
  let answer: string | null = null;
  let status: ReportStatus = "done";
  let error: string | undefined;
  const usage = { tokens: 0, input: 0, output: 0, cost: 0 };
  const steps: ReportStep[] = [];
  const tools = new Map<string, Extract<ReportStep, { kind: "tool" }>>();
  const files = new Map<string, string>();
  const counts = { tools: 0, errors: 0, images: 0, omittedImages: 0 };

  const keepImage = (block: Json): ReportImage | null => {
    if (options.images === "none") return null;
    const data = typeof block.data === "string" ? block.data : "";
    const mimeType = typeof block.mimeType === "string" ? block.mimeType : "image/png";
    if (!data) return null;
    if (counts.images >= maxImages) {
      counts.omittedImages++;
      return null;
    }
    counts.images++;
    if (options.images === "data") return { mimeType, data };
    const url = options.toUrl?.({ data, mimeType }) ?? null;
    return url ? { mimeType, url } : null;
  };

  entries.forEach((entry, index) => {
    const at = timeOf(entry.timestamp);
    if (at !== undefined) {
      startedAt ||= at;
      endedAt = Math.max(endedAt, at);
    }
    if (entry.type === "custom" && entry.customType === REVIEW_ENTRY_TYPE) {
      const data = entry.data as Json | undefined;
      const step = data && tools.get(String(data.toolCallId));
      if (step && (data.decision === "allow" || data.decision === "deny")) {
        step.review = { decision: data.decision, mode: String(data.mode ?? ""), ...(typeof data.reason === "string" ? { reason: data.reason } : {}) };
      }
      return;
    }
    if (entry.type === "compaction") {
      steps.push({ kind: "note", at, text: "较早的对话已压缩为摘要，以便继续工作。" });
      return;
    }
    const message = entry.type === "message" ? (entry.message as Json | undefined)
      : entry.type === "custom_message" ? { role: "custom", content: entry.content, display: entry.display } : undefined;
    if (!message) return;
    const role = String(message.role);
    if (index === 0) {
      prompt = contentText(message.content);
      return;
    }
    if (role === "user") {
      steps.push({ kind: "message", at, from: "user", text: contentText(message.content) });
    } else if (role === "custom") {
      if (message.display === true) steps.push({ kind: "message", at, from: "group", text: contentText(message.content) });
    } else if (role === "assistant") {
      const amount = amountOf(message.usage);
      if (amount) {
        usage.tokens += amount.tokens;
        usage.input += amount.input + amount.cacheRead + amount.cacheWrite;
        usage.output += amount.output;
        usage.cost += amount.cost;
      }
      if (typeof message.model === "string") model = typeof message.provider === "string" ? `${message.provider}/${message.model}` : message.model;
      const blocks = Array.isArray(message.content) ? (message.content as Json[]) : [];
      let text = "";
      for (const block of blocks) {
        if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
          text += (text ? "\n\n" : "") + block.text;
          steps.push({ kind: "text", at, text: block.text });
        } else if (block.type === "toolCall" && typeof block.id === "string") {
          const name = String(block.name ?? "");
          const args = (block.arguments ?? {}) as Json;
          const { label, summary } = describeTool(name, args);
          const step: Extract<ReportStep, { kind: "tool" }> = { kind: "tool", at, id: block.id, name, label, summary, args: shortArgs(args), images: [] };
          tools.set(block.id, step);
          steps.push(step);
          counts.tools++;
          if (WRITING_TOOLS.has(name) && typeof args.path === "string" && !files.has(args.path)) files.set(args.path, name);
        }
      }
      if (text) answer = text;
      const stop = message.stopReason;
      if (stop === "error") {
        status = "error";
        error = typeof message.errorMessage === "string" ? message.errorMessage : undefined;
      } else if (stop === "aborted") {
        status = "aborted";
      } else if (stop === "toolUse") {
        status = "unfinished";
      } else {
        status = "done";
        error = undefined;
      }
    } else if (role === "toolResult") {
      const step = tools.get(String(message.toolCallId));
      if (!step) return;
      const blocks = Array.isArray(message.content) ? (message.content as Json[]) : [];
      step.result = shorten(contentText(blocks), RESULT_CHARS);
      step.isError = message.isError === true;
      if (step.isError) counts.errors++;
      if (at !== undefined && step.at !== undefined) step.durationMs = Math.max(0, at - step.at);
      for (const block of blocks) {
        if (block.type !== "image") continue;
        const image = keepImage(block);
        if (image) step.images.push(image);
      }
    }
  });

  // The last answer is shown as the answer, not again as a step (assigned in the callback above).
  const finalAnswer = answer as string | null;
  const last = steps[steps.length - 1];
  if (last?.kind === "text" && finalAnswer?.endsWith(last.text)) steps.pop();
  const { text: promptText, paths: attachments } = splitAttachments(prompt);

  return {
    agent: options.agent,
    sessionId,
    startEntryId: path[range[0]].id,
    title: titleOf(prompt) || "（没有文字的消息）",
    prompt: promptText,
    attachments,
    startedAt,
    endedAt,
    model,
    usage,
    steps,
    answer: finalAnswer,
    status: status as ReportStatus,
    ...(error ? { error } : {}),
    files: [...files].map(([file, tool]) => ({ path: file, tool })),
    counts,
  };
}

/** A message's images as the media store's URLs (HistoryMedia.projectMessage), for `toUrl`. */
export function urlProjector(project: (message: ChatMessage) => ChatMessage) {
  return (image: { data: string; mimeType: string }): string | null => {
    try {
      const [block] = project({ role: "toolResult", content: [{ type: "image", data: image.data, mimeType: image.mimeType }] }).content as { url?: string }[];
      return block?.url ?? null;
    } catch {
      return null;
    }
  };
}

/** A tool result line longer than this (screenshots) isn't read for a conversation's text. */
const TEXT_LINE_BYTES = 256 * 1024;

/** One run of a conversation as text: who said what, and one line per tool step. */
export interface ConversationTurn {
  at?: number;
  lines: string[];
}

export interface ConversationText {
  sessionId: string;
  turns: ConversationTurn[];
  /** The branch's last entry (what a dream records as reviewed). */
  lastId?: string;
  /** `after` is no longer on the branch (the conversation went another way): all of it is here. */
  restarted?: boolean;
}

/**
 * A whole conversation as text (session_read, docs/multi-session-memory-design.md):
 * the active branch's runs, each with the user's and the agent's words, the
 * messages that came in along the way, and a line per tool call (no
 * screenshots, results left out). A compaction shows its summary.
 */
export async function conversationTurns(file: string, options: { after?: string } = {}): Promise<ConversationText> {
  const { sessionId, path } = await activeBranch(file);
  const starts = runStarts(path);
  if (!starts.length || starts[0] > 0) starts.unshift(0);
  // Only what came after an entry (a dream's `dreamed_through`); all of it when the entry is no longer on the branch.
  const afterIndex = options.after ? path.findIndex((entry) => entry.id === options.after) : -1;
  const restarted = Boolean(options.after) && afterIndex === -1;
  const wanted = path.filter((entry, index) => index > afterIndex && !(entry.role === "toolResult" && entry.length > TEXT_LINE_BYTES));
  const entries = new Map((await readEntries(file, wanted)).map((entry) => [String(entry.id), entry]));
  const turns: ConversationTurn[] = [];
  const failed = new Set<string>();
  for (const entry of entries.values()) {
    const message = entry.type === "message" ? (entry.message as Json | undefined) : undefined;
    if (message?.role === "toolResult" && message.isError === true) failed.add(String(message.toolCallId));
  }
  starts.forEach((start, index) => {
    const end = starts[index + 1] ?? path.length;
    const lines: string[] = [];
    let at: number | undefined;
    for (const indexed of path.slice(Math.max(start, afterIndex + 1), end)) {
      const entry = entries.get(indexed.id);
      if (!entry) continue;
      at ??= indexed.at;
      if (entry.type === "compaction") {
        const summary = typeof entry.summary === "string" ? entry.summary.trim() : "";
        lines.push(`[The conversation before this point was compacted into a summary${summary ? `:\n${shorten(summary, 4000)}` : ""}]`);
        continue;
      }
      if (entry.type === "custom_message") {
        if (entry.display !== true) continue;
        const text = contentText(entry.content).trim();
        if (text) lines.push(`Message (${String(entry.customType ?? "custom")}): ${text}`);
        continue;
      }
      const message = entry.type === "message" ? (entry.message as Json | undefined) : undefined;
      if (!message) continue;
      if (message.role === "user") {
        const text = contentText(message.content).trim();
        if (text) lines.push(`User: ${text}`);
      } else if (message.role === "assistant") {
        for (const block of Array.isArray(message.content) ? (message.content as Json[]) : []) {
          if (block.type === "text" && typeof block.text === "string" && block.text.trim()) lines.push(`Assistant: ${block.text.trim()}`);
          else if (block.type === "toolCall") {
            const name = String(block.name ?? "");
            const { summary } = describeTool(name, (block.arguments ?? {}) as Json);
            lines.push(`  [tool ${name}${summary ? `: ${summary}` : ""}${failed.has(String(block.id)) ? " — failed" : ""}]`);
          }
        }
        if (message.stopReason === "error" && typeof message.errorMessage === "string") lines.push(`  [the model request failed: ${shorten(message.errorMessage, 300)}]`);
        if (message.stopReason === "aborted") lines.push("  [stopped by the user]");
      }
    }
    if (lines.length) turns.push({ ...(at !== undefined ? { at } : {}), lines });
  });
  const last = path.at(-1)?.id;
  return { sessionId, turns, ...(last ? { lastId: last } : {}), ...(restarted ? { restarted } : {}) };
}
