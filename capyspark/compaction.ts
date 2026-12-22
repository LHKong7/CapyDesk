/**
 * CapySpark's context compaction (docs/agent-runtime-design.md, "上下文压缩和截图"):
 * once the context nears the model's window, the older part of the session is
 * summarised by the model into one structured checkpoint and the newest
 * ~20k tokens stay as they are. Prompts, texts, constants and algorithms are
 * pi's (1.5.2, dist/core/compaction/compaction.js and utils.js), so a session
 * pi compacted goes on the same way under CapySpark.
 *
 * Pure functions: `prepareCompaction` picks what to summarise from the
 * session's projected entries (`SessionFile.projection().entries`), `compact`
 * asks the model through `complete` (the session sends it through the model
 * gateway) and returns what `SessionFile.appendCompaction` stores.
 *
 * Adapted from pi-coding-agent (MIT).
 */
import type { AssistantMessage, ImageContent, Message, SystemMessage, TextContent, Tool, Usage } from "@earendil-works/pi-ai";

import { type AudioContent, audioSeconds } from "../lib/agent/audio";
import { convertToLlm, type AgentMessage } from "./messages";
import type { ProjectedEntry, SessionEntry } from "./session-file";

// pi-ai's contentText and getCurrentSystemMessage, here so that this module
// needs no pi-ai code at runtime (scripts load it as CommonJS, pi-ai is ESM only).

/** The text blocks of a content, joined. */
function contentText(content: string | readonly { type: string; text?: string }[], separator = "\n"): string {
  if (typeof content === "string") return content;
  return content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join(separator);
}

/** Every system message replayed into one: content appended, sections patched by name, tools added and removed. */
function currentSystemMessage(messages: readonly AgentMessage[]): SystemMessage | undefined {
  const content: string[] = [];
  const sections = new Map<string, string>();
  const tools = new Map<string, Tool>();
  let timestamp: number | undefined;
  for (const message of messages) {
    if (message.role !== "system") continue;
    timestamp ??= message.timestamp;
    const text = contentText(message.content);
    if (text.length > 0) content.push(text);
    for (const [name, value] of Object.entries(message.sections ?? {})) {
      if (value === null) sections.delete(name);
      else sections.set(name, value);
    }
    for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
    for (const tool of message.toolsAdded ?? []) tools.set(tool.name, tool);
  }
  if (timestamp === undefined && tools.size === 0) return undefined;
  return {
    role: "system",
    content: content.join("\n\n"),
    ...(sections.size > 0 ? { sections: Object.fromEntries(sections) } : {}),
    ...(tools.size > 0 ? { toolsAdded: [...tools.values()] } : {}),
    timestamp: timestamp ?? 0,
  };
}

// ============================================================================
// Settings and model calls
// ============================================================================

export interface CompactionSettings {
  /** Tokens kept free for the reply: compaction starts above `contextWindow - reserveTokens`. */
  reserveTokens: number;
  /** About how many of the newest tokens stay verbatim. */
  keepRecentTokens: number;
}

export const DEFAULT_COMPACTION: CompactionSettings = { reserveTokens: 16384, keepRecentTokens: 20000 };

/** One summarization call; the session turns it into a gateway request (no prompt caching, pi's reasoning rule). */
export interface SummaryRequest {
  systemPrompt: string;
  messages: Message[];
  maxTokens?: number;
  signal?: AbortSignal;
}

export type CompleteFn = (request: SummaryRequest) => Promise<AssistantMessage>;

export interface CompactOptions {
  /** Extra focus for the summary (the `compact` command's instructions). */
  customInstructions?: string;
  signal?: AbortSignal;
  maxTokens?: number;
}

export interface CompactionDetails {
  readFiles: string[];
  modifiedFiles: string[];
}

export interface CompactionResult {
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  details: CompactionDetails;
  usage?: Usage;
}

// ============================================================================
// Token estimates
// ============================================================================

const ESTIMATED_IMAGE_CHARS = 4800;
/** 32 tokens a second, what Gemini counts (others a little less). */
const ESTIMATED_AUDIO_CHARS_PER_SECOND = 128;

function contentChars(content: string | readonly (TextContent | ImageContent)[]): number {
  if (typeof content === "string") return content.length;
  let chars = 0;
  // A user message can also hold recordings, which pi-ai's types don't know.
  for (const block of content as readonly (TextContent | ImageContent | AudioContent)[]) {
    if (block.type === "text" && block.text) chars += block.text.length;
    else if (block.type === "image") chars += ESTIMATED_IMAGE_CHARS;
    else if (block.type === "audio") chars += Math.ceil(audioSeconds(block.data.length) * ESTIMATED_AUDIO_CHARS_PER_SECOND);
  }
  return chars;
}

/** A message's tokens estimated as characters / 4, an image as 4800 characters (errs high). */
export function estimateTokens(message: AgentMessage): number {
  let chars = 0;
  switch (message.role) {
    case "system":
      chars = contentChars(message.content);
      for (const section of Object.values(message.sections ?? {})) if (section) chars += section.length;
      if (message.toolsAdded) chars += JSON.stringify(message.toolsAdded).length;
      break;
    case "user":
    case "custom":
    case "toolResult":
      chars = contentChars(message.content);
      break;
    case "assistant":
      for (const block of message.content) {
        if (block.type === "text") chars += block.text.length;
        else if (block.type === "thinking") chars += block.thinking.length;
        else if (block.type === "toolCall") chars += block.name.length + JSON.stringify(block.arguments).length;
      }
      break;
    case "branchSummary":
    case "compactionSummary":
      chars = message.summary.length;
      break;
    default:
      return 0;
  }
  return Math.ceil(chars / 4);
}

/** A reply's context size: the provider's total, or the sum of its parts. */
export function calculateContextTokens(usage: Usage): number {
  return usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

/** The usage of a reply that can be trusted: not aborted, not an error, not all zero. */
function assistantUsage(message: AgentMessage): Usage | undefined {
  if (message.role !== "assistant" || !message.usage) return undefined;
  if (message.stopReason === "aborted" || message.stopReason === "error") return undefined;
  return calculateContextTokens(message.usage) > 0 ? message.usage : undefined;
}

export interface ContextTokenEstimate {
  tokens: number;
  /** From the last trusted reply's usage; 0 without one. */
  usageTokens: number;
  /** Estimated tokens of the messages after that reply (of all messages without one). */
  trailingTokens: number;
  /** That reply's index in the messages. */
  lastUsageIndex: number | null;
}

/** The last trusted reply's usage plus estimates of the messages after it; all estimated without one. */
export function estimateContextTokens(messages: readonly AgentMessage[]): ContextTokenEstimate {
  let index = -1;
  let usage: Usage | undefined;
  for (let i = messages.length - 1; i >= 0 && !usage; i--) {
    usage = assistantUsage(messages[i]);
    if (usage) index = i;
  }
  if (!usage) {
    let estimated = 0;
    for (const message of messages) estimated += estimateTokens(message);
    return { tokens: estimated, usageTokens: 0, trailingTokens: estimated, lastUsageIndex: null };
  }
  const usageTokens = calculateContextTokens(usage);
  let trailingTokens = 0;
  for (let i = index + 1; i < messages.length; i++) trailingTokens += estimateTokens(messages[i]);
  return { tokens: usageTokens + trailingTokens, usageTokens, trailingTokens, lastUsageIndex: index };
}

/**
 * The context size of a list of messages, for the threshold check: as
 * `estimateContextTokens`, except that a reply from before the latest
 * compaction (kept verbatim by it) measured the old, larger context, so then
 * every message is estimated, as pi's projected estimate does; otherwise each
 * check would compact again right after a compaction.
 */
export function contextTokens(messages: readonly AgentMessage[]): number {
  const estimate = estimateContextTokens(messages);
  if (estimate.lastUsageIndex === null) return estimate.tokens;
  const reply = messages[estimate.lastUsageIndex];
  const stale = messages.some((message) => message.role === "compactionSummary" && reply.timestamp <= message.timestamp);
  if (!stale) return estimate.tokens;
  return messages.reduce((sum, message) => sum + estimateTokens(message), 0);
}

/**
 * Each projected entry's position on the branch. A projection lists the latest
 * compaction first, then the kept entries (older than it), then the entries
 * after it, the first of which is its child.
 */
function branchPositions(entries: readonly ProjectedEntry[]): number[] {
  const first = entries[0]?.entry;
  if (first?.type !== "compaction") return entries.map((_, index) => index);
  let after = entries.findIndex((item, index) => index > 0 && item.entry.parentId === first.id);
  if (after === -1) after = entries.length;
  return entries.map((_, index) => (index === 0 ? after : index < after ? index : index + 1));
}

/**
 * The context size of a projection (pi's estimateProjectedContextTokens): as
 * `contextTokens`, unless a context edit or compaction came after the reply
 * whose usage it would use; then every message is estimated, the system
 * messages as the one current system message.
 */
export function projectedContextTokens(entries: readonly ProjectedEntry[]): number {
  const messages = entries.flatMap((item) => item.messages);
  const estimate = estimateContextTokens(messages);
  if (estimate.lastUsageIndex !== null) {
    const positions = branchPositions(entries);
    let usagePosition = -1;
    let end = 0;
    for (let i = 0; i < entries.length; i++) {
      end += entries[i].messages.length;
      if (estimate.lastUsageIndex < end) {
        usagePosition = positions[i];
        break;
      }
    }
    let invalidated = -1;
    entries.forEach((item, i) => {
      if (item.entry.type === "context_edit" || item.entry.type === "compaction") invalidated = Math.max(invalidated, positions[i]);
    });
    if (usagePosition > invalidated) return estimate.tokens;
  }
  const system = currentSystemMessage(messages);
  let tokens = system ? estimateTokens(system) : 0;
  for (const message of messages) if (message.role !== "system") tokens += estimateTokens(message);
  return tokens;
}

/** pi's threshold: compact once the context is within `reserveTokens` of the window. */
export function shouldCompact(tokens: number, contextWindow: number, settings: { reserveTokens: number; enabled?: boolean }): boolean {
  if (settings.enabled === false) return false;
  // An unknown window (0) never triggers, as in pi's check between turns.
  if (contextWindow <= 0) return false;
  return tokens > contextWindow - settings.reserveTokens;
}

// ============================================================================
// File operations
// ============================================================================

export interface FileOperations {
  read: Set<string>;
  written: Set<string>;
  edited: Set<string>;
}

export function createFileOps(): FileOperations {
  return { read: new Set(), written: new Set(), edited: new Set() };
}

function addFileOp(toolName: string, args: unknown, fileOps: FileOperations) {
  const value = (args as { path?: unknown } | null | undefined)?.path;
  const path = typeof value === "string" ? value : undefined;
  if (!path) return;
  switch (toolName) {
    case "read":
      fileOps.read.add(path);
      break;
    case "write":
      fileOps.written.add(path);
      break;
    case "edit":
      fileOps.edited.add(path);
      break;
  }
}

/** The `path` of read, write and edit calls in an assistant message, or in the nested calls a tool result records. */
export function extractFileOpsFromMessage(message: AgentMessage, fileOps: FileOperations) {
  if (message.role === "toolResult") {
    for (const call of message.nestedCalls?.calls ?? []) addFileOp(call.name, call.arguments, fileOps);
    return;
  }
  if (message.role !== "assistant" || !Array.isArray(message.content)) return;
  for (const block of message.content) {
    if (typeof block !== "object" || block === null || block.type !== "toolCall") continue;
    if (!("arguments" in block) || !("name" in block)) continue;
    addFileOp(block.name, block.arguments, fileOps);
  }
}

/** Files only read, and files written or edited, each sorted. */
export function computeFileLists(fileOps: FileOperations): CompactionDetails {
  const modified = new Set([...fileOps.edited, ...fileOps.written]);
  const readFiles = [...fileOps.read].filter((file) => !modified.has(file)).sort();
  const modifiedFiles = [...modified].sort();
  return { readFiles, modifiedFiles };
}

/** The file lists as the tags appended to a summary ("" when both are empty). */
export function formatFileOperations(readFiles: readonly string[], modifiedFiles: readonly string[]): string {
  const sections: string[] = [];
  if (readFiles.length > 0) sections.push(`<read-files>\n${readFiles.join("\n")}\n</read-files>`);
  if (modifiedFiles.length > 0) sections.push(`<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`);
  if (sections.length === 0) return "";
  return `\n\n${sections.join("\n\n")}`;
}

// ============================================================================
// Serialization
// ============================================================================

/** Maximum characters of a tool result in a summarization request. */
const TOOL_RESULT_MAX_CHARS = 2000;

/** At most the first `maxUnits` UTF-16 code units of `text`, without splitting a surrogate pair. */
function sliceHead(text: string, maxUnits: number): string {
  const end = Math.max(0, maxUnits);
  const high = text.charCodeAt(end - 1);
  const low = text.charCodeAt(end);
  return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff ? text.slice(0, end - 1) : text.slice(0, end);
}

function truncateForSummary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const truncatedChars = text.length - maxChars;
  return `${sliceHead(text, maxChars)}\n\n[... ${truncatedChars} more characters truncated]`;
}

/**
 * The conversation as text, so the summarizer reads it instead of continuing
 * it. Call `convertToLlm` first. Tool results are cut to 2000 characters;
 * thinking is left out (providers return summaries of the real reasoning, and
 * replayed thinking can make the request larger than what it summarises).
 */
export function serializeConversation(messages: readonly Message[]): string {
  const parts: string[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      const content = contentText(message.content, "");
      if (content) parts.push(`[User]: ${content}`);
    } else if (message.role === "assistant") {
      const toolCalls: string[] = [];
      for (const block of message.content) {
        if (block.type === "toolCall") {
          const args = Object.entries(block.arguments ?? {})
            .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
            .join(", ");
          toolCalls.push(`${block.name}(${args})`);
        }
      }
      if (message.content.some((block) => block.type === "text")) parts.push(`[Assistant]: ${contentText(message.content)}`);
      if (toolCalls.length > 0) parts.push(`[Assistant tool calls]: ${toolCalls.join("; ")}`);
    } else if (message.role === "toolResult") {
      const content = contentText(message.content, "");
      if (content) parts.push(`[Tool result]: ${truncateForSummary(content, TOOL_RESULT_MAX_CHARS)}`);
    }
  }
  return parts.join("\n\n");
}

// ============================================================================
// Cut point
// ============================================================================

/** Messages the kept part may start with: never a tool result, which must follow its call. */
function isCutPointMessage(message: AgentMessage): boolean {
  switch (message.role) {
    case "user":
    case "assistant":
    case "custom":
    case "branchSummary":
    case "compactionSummary":
      return true;
    default:
      return false;
  }
}

function isTurnStartMessage(message: AgentMessage): boolean {
  switch (message.role) {
    case "user":
    case "custom":
    case "branchSummary":
    case "compactionSummary":
      return true;
    default:
      return false;
  }
}

function isTurnStart(item: ProjectedEntry): boolean {
  return item.entry.type !== "compaction" && item.messages.some(isTurnStartMessage);
}

function findTurnStart(entries: readonly ProjectedEntry[], entryIndex: number, startIndex: number): number {
  for (let i = entryIndex; i >= startIndex; i--) if (isTurnStart(entries[i])) return i;
  return -1;
}

/** Whether an entry has messages of its own, before context edits. */
function contributesMessages(entry: SessionEntry): boolean {
  switch (entry.type) {
    case "message":
    case "custom_message":
    case "compaction":
      return true;
    case "branch_summary":
      return Boolean(entry.summary);
    default:
      return false;
  }
}

export interface CutPoint {
  /** The first entry kept verbatim. */
  firstKeptEntryIndex: number;
  /** When the cut splits a turn, the entry that started it; otherwise -1. */
  turnStartIndex: number;
  isSplitTurn: boolean;
}

/**
 * Where to cut `entries[startIndex, endIndex)` to keep about `keepRecentTokens`:
 * walk back from the newest entry adding estimates until the budget is
 * reached, then take the closest cut point at or after that entry (or the last
 * one, when only tool results follow), and pull in the metadata entries just
 * before it.
 */
export function findCutPoint(entries: readonly ProjectedEntry[], startIndex: number, endIndex: number, keepRecentTokens: number): CutPoint {
  const cutPoints: number[] = [];
  for (let i = startIndex; i < endIndex; i++) {
    const item = entries[i];
    if (item.entry.type !== "compaction" && item.messages.some(isCutPointMessage)) cutPoints.push(i);
  }
  if (cutPoints.length === 0) return { firstKeptEntryIndex: startIndex, turnStartIndex: -1, isSplitTurn: false };

  let accumulatedTokens = 0;
  let exceededBudget = false;
  let cutIndex = cutPoints[0];
  for (let i = endIndex - 1; i >= startIndex; i--) {
    const messageTokens = entries[i].messages.reduce((sum, message) => sum + estimateTokens(message), 0);
    if (messageTokens === 0) continue;
    accumulatedTokens += messageTokens;
    if (accumulatedTokens >= keepRecentTokens) {
      exceededBudget = true;
      cutIndex = cutPoints.find((candidate) => candidate >= i) ?? cutPoints[cutPoints.length - 1];
      break;
    }
  }

  // A recovery attempt and its omission edits are invisible after the last
  // visible input. Advance only for a closed suffix holding an omitted
  // assistant attempt; other metadata must not move the cut past unsent input.
  const suffix = entries.slice(cutIndex + 1, endIndex);
  const isVisible = (item: ProjectedEntry) => item.entry.type !== "context_edit" && contributesMessages(item.entry);
  const isOmitted = (item: ProjectedEntry) => isVisible(item) && item.messages.length === 0;
  const omittedIds = new Set(suffix.filter(isOmitted).map((item) => item.entry.id));
  const hasExternalReplacement = suffix.some((item) =>
    item.entry.type === "context_edit" && item.entry.replacement !== null && !omittedIds.has(item.entry.targetId));
  const isRecoveryOmissionSuffix = exceededBudget
    && !hasExternalReplacement
    && suffix.some((item) => item.entry.type === "message" && item.entry.message.role === "assistant" && isOmitted(item))
    && suffix.every((item) => item.entry.type !== "compaction" && (!isVisible(item) || isOmitted(item)));
  if (isRecoveryOmissionSuffix) cutIndex++;

  while (cutIndex > startIndex) {
    const previous = entries[cutIndex - 1];
    if (previous.entry.type === "compaction" || previous.messages.length > 0) break;
    cutIndex--;
  }

  const startsTurn = isTurnStart(entries[cutIndex]);
  const turnStartIndex = startsTurn ? -1 : findTurnStart(entries, cutIndex, startIndex);
  return { firstKeptEntryIndex: cutIndex, turnStartIndex, isSplitTurn: !startsTurn && turnStartIndex !== -1 };
}

// ============================================================================
// Preparation
// ============================================================================

export interface CompactionPreparation {
  firstKeptEntryId: string;
  /** Messages for the history summary. */
  messagesToSummarize: AgentMessage[];
  /** With a split turn, the turn's messages before the cut, summarised on their own. */
  turnPrefixMessages: AgentMessage[];
  isSplitTurn: boolean;
  tokensBefore: number;
  /** The summary of the compaction this one extends. */
  previousSummary?: string;
  fileOps: FileOperations;
  settings: { keepRecentTokens: number };
}

/** The messages an entry gives the summary: not a compaction's, no system messages (the compaction entry carries those). */
function summarizable(item: ProjectedEntry): AgentMessage[] {
  if (item.entry.type === "compaction") return [];
  return item.messages.filter((message) => message.role !== "system");
}

/**
 * What to summarise, from the session's projected entries. Null when there is
 * nothing to do: the branch ends with a compaction, or everything would be kept.
 */
export function prepareCompaction(entries: readonly ProjectedEntry[], settings: { keepRecentTokens: number }): CompactionPreparation | null {
  // The branch ends with a compaction when the latest one (projected first) has no child.
  const first = entries[0]?.entry;
  if (first?.type === "compaction" && !entries.some((item) => item.entry.parentId === first.id)) return null;

  // The latest compaction is projected first; older ones in its kept range contribute nothing.
  const previousIndex = entries.findIndex((item) => item.entry.type === "compaction" && item.messages.length > 0);
  const previousEntry = previousIndex >= 0 ? entries[previousIndex].entry : undefined;
  const previous = previousEntry?.type === "compaction" ? previousEntry : undefined;
  const boundaryStart = previous ? previousIndex + 1 : 0;
  const boundaryEnd = entries.length;

  const tokensBefore = projectedContextTokens(entries);
  const cutPoint = findCutPoint(entries, boundaryStart, boundaryEnd, settings.keepRecentTokens);
  const firstKeptEntryId = entries[cutPoint.firstKeptEntryIndex]?.entry.id;
  if (!firstKeptEntryId) return null;

  const historyEnd = cutPoint.isSplitTurn ? cutPoint.turnStartIndex : cutPoint.firstKeptEntryIndex;
  const messagesToSummarize = entries.slice(boundaryStart, historyEnd).flatMap(summarizable);
  const turnPrefixMessages = cutPoint.isSplitTurn
    ? entries.slice(cutPoint.turnStartIndex, cutPoint.firstKeptEntryIndex).flatMap(summarizable)
    : [];
  if (messagesToSummarize.length === 0 && turnPrefixMessages.length === 0) return null;

  const fileOps = createFileOps();
  // The previous compaction's lists carry over (`fromHook` kept for pi's session files).
  if (previous && !previous.fromHook && previous.details) {
    const details = previous.details as { readFiles?: unknown; modifiedFiles?: unknown };
    if (Array.isArray(details.readFiles)) for (const file of details.readFiles) if (typeof file === "string") fileOps.read.add(file);
    if (Array.isArray(details.modifiedFiles)) for (const file of details.modifiedFiles) if (typeof file === "string") fileOps.edited.add(file);
  }
  for (const message of messagesToSummarize) extractFileOpsFromMessage(message, fileOps);
  if (cutPoint.isSplitTurn) for (const message of turnPrefixMessages) extractFileOpsFromMessage(message, fileOps);

  return {
    firstKeptEntryId,
    messagesToSummarize,
    turnPrefixMessages,
    isSplitTurn: cutPoint.isSplitTurn,
    tokensBefore,
    previousSummary: previous?.summary,
    fileOps,
    settings,
  };
}

// ============================================================================
// Prompts
// ============================================================================

export const SUMMARIZATION_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

export const SUMMARIZATION_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

const UPDATE_SUMMARIZATION_INSTRUCTIONS = `Update the existing structured summary with new information. RULES:
- PRESERVE all existing information from the previous summary
- ADD new progress, decisions, and context from the new messages
- UPDATE the Progress section: move items from "In Progress" to "Done" when completed
- UPDATE "Next Steps" based on what was accomplished
- PRESERVE exact file paths, function names, and error messages
- If something is no longer relevant, you may remove it

Use this EXACT format:

## Goal
[Preserve existing goals, add new ones if the task expanded]

## Constraints & Preferences
- [Preserve existing, add new ones discovered]

## Progress
### Done
- [x] [Include previously done items AND newly completed items]

### In Progress
- [ ] [Current work - update based on progress]

### Blocked
- [Current blockers - remove if resolved]

## Key Decisions
- **[Decision]**: [Brief rationale] (preserve all previous, add new)

## Next Steps
1. [Update based on current state]

## Critical Context
- [Preserve important context, add new if needed]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

export const UPDATE_SUMMARIZATION_PROMPT = `The messages above are NEW conversation messages to incorporate into the existing summary provided in <previous-summary> tags.

${UPDATE_SUMMARIZATION_INSTRUCTIONS}`;

export const TURN_PREFIX_SUMMARIZATION_PROMPT = `The messages above are earlier context from an ongoing conversation. Later messages are stored separately and do not need to be reconstructed.

Create a concise checkpoint of the user's request and the progress shown above. This checkpoint will be placed before the later messages so the conversation can continue with the necessary context.

## Original Request
[What did the user ask for?]

## Progress So Far
- [Key decisions and work completed in these messages]

## Context Needed to Continue
- [Information from these messages needed to understand the later work]

Only summarize information explicitly present above. Do not infer or recreate later messages.`;

// ============================================================================
// Summarization
// ============================================================================

/** Why a summarization reply can't be stored, if it can't: an error, or a length stop (partial text). */
export function getSummarizationFailure(response: AssistantMessage, label: string): string | undefined {
  if (response.stopReason === "error") return `${label} failed: ${response.errorMessage || "Unknown error"}`;
  if (response.stopReason === "length") return `${label} failed: generation hit the token cap and the summary is incomplete`;
  return undefined;
}

/** Sum of two usages, keeping the optional token splits when either side reports them. */
function combineUsage(first: Usage, second: Usage): Usage {
  return {
    input: first.input + second.input,
    output: first.output + second.output,
    cacheRead: first.cacheRead + second.cacheRead,
    cacheWrite: first.cacheWrite + second.cacheWrite,
    ...(first.cacheWrite1h !== undefined || second.cacheWrite1h !== undefined
      ? { cacheWrite1h: (first.cacheWrite1h ?? 0) + (second.cacheWrite1h ?? 0) }
      : {}),
    ...(first.reasoning !== undefined || second.reasoning !== undefined
      ? { reasoning: (first.reasoning ?? 0) + (second.reasoning ?? 0) }
      : {}),
    totalTokens: first.totalTokens + second.totalTokens,
    cost: {
      input: first.cost.input + second.cost.input,
      output: first.cost.output + second.cost.output,
      cacheRead: first.cost.cacheRead + second.cost.cacheRead,
      cacheWrite: first.cost.cacheWrite + second.cost.cacheWrite,
      total: first.cost.total + second.cost.total,
      // A sum is provider-reported only when every part is.
      totalFromProvider: first.cost.totalFromProvider === true && second.cost.totalFromProvider === true,
    },
  };
}

async function summarize(complete: CompleteFn, promptText: string, label: string, options: CompactOptions): Promise<{ text: string; usage: Usage }> {
  const response = await complete({
    systemPrompt: SUMMARIZATION_SYSTEM_PROMPT,
    messages: [{ role: "user", content: [{ type: "text", text: promptText }], timestamp: Date.now() }],
    ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  options.signal?.throwIfAborted();
  const failure = getSummarizationFailure(response, label);
  if (failure) throw new Error(failure);
  // pi would keep the partial text of an aborted reply; it must not become a checkpoint.
  if (response.stopReason === "aborted") throw new Error(`${label} was aborted`);
  if (response.content.some((block) => block.type === "toolCall")) throw new Error(`${label} attempted to call a tool`);
  return { text: contentText(response.content), usage: response.usage };
}

/** A new summary, or an update of `previousSummary` with the messages. */
function generateSummary(messages: AgentMessage[], complete: CompleteFn, previousSummary: string | undefined, options: CompactOptions) {
  let basePrompt = previousSummary ? UPDATE_SUMMARIZATION_PROMPT : SUMMARIZATION_PROMPT;
  if (options.customInstructions) basePrompt = `${basePrompt}\n\nAdditional focus: ${options.customInstructions}`;
  const conversationText = serializeConversation(convertToLlm(messages));
  let promptText = `<conversation>\n${conversationText}\n</conversation>\n\n`;
  if (previousSummary) promptText += `<previous-summary>\n${previousSummary}\n</previous-summary>\n\n`;
  promptText += basePrompt;
  return summarize(complete, promptText, "Summarization", options);
}

/** The summary of a split turn's first part. */
function generateTurnPrefixSummary(messages: AgentMessage[], complete: CompleteFn, options: CompactOptions) {
  const conversationText = serializeConversation(convertToLlm(messages));
  let promptText = `# Conversation\n${conversationText}\n\n# Instructions\n${TURN_PREFIX_SUMMARIZATION_PROMPT}`;
  if (options.customInstructions) promptText = `${promptText}\n\nAdditional focus: ${options.customInstructions}`;
  return summarize(complete, promptText, "Turn prefix summarization", options);
}

/**
 * Summarise a prepared compaction. A split turn takes two calls (the history,
 * then the turn's first part), joined into one summary; the file lists follow
 * it. Throws pi's error message when a reply fails.
 */
export async function compact(preparation: CompactionPreparation, complete: CompleteFn, options: CompactOptions = {}): Promise<CompactionResult> {
  const { firstKeptEntryId, messagesToSummarize, turnPrefixMessages, isSplitTurn, tokensBefore, previousSummary, fileOps } = preparation;
  let summary: string;
  let usage: Usage | undefined;
  if (isSplitTurn && turnPrefixMessages.length > 0) {
    let historyText = previousSummary ?? "No prior history.";
    let historyUsage: Usage | undefined;
    if (messagesToSummarize.length > 0) {
      const history = await generateSummary(messagesToSummarize, complete, previousSummary, options);
      historyText = history.text;
      historyUsage = history.usage;
    }
    const turnPrefix = await generateTurnPrefixSummary(turnPrefixMessages, complete, options);
    summary = `${historyText}\n\n---\n\n**Turn Context (split turn):**\n\n${turnPrefix.text}`;
    usage = historyUsage ? combineUsage(historyUsage, turnPrefix.usage) : turnPrefix.usage;
  } else {
    const result = await generateSummary(messagesToSummarize, complete, previousSummary, options);
    summary = result.text;
    usage = result.usage;
  }

  const { readFiles, modifiedFiles } = computeFileLists(fileOps);
  summary += formatFileOperations(readFiles, modifiedFiles);
  return { summary, firstKeptEntryId, tokensBefore, details: { readFiles, modifiedFiles }, usage };
}
