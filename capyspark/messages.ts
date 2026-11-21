/**
 * CapySpark's messages: pi-ai's LLM messages plus the three kinds pi's sessions
 * hold (custom, compaction summary, branch summary), with the same shapes,
 * because the browser and lib/agent/history-store.ts read them as pi wrote
 * them. `convertToLlm` turns them into what a model receives, exactly as pi
 * does (pi-coding-agent dist/core/messages.js, MIT).
 */
import type {
  AssistantMessage,
  ImageContent,
  Message,
  SystemMessage,
  TextContent,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";

export interface CustomMessage {
  role: "custom";
  customType: string;
  content: string | (TextContent | ImageContent)[];
  display: boolean;
  details?: unknown;
  timestamp: number;
}

export interface CompactionSummaryMessage {
  role: "compactionSummary";
  summary: string;
  tokensBefore: number;
  timestamp: number;
}

export interface BranchSummaryMessage {
  role: "branchSummary";
  summary: string;
  fromId: string | null;
  timestamp: number;
}

export type AgentMessage = Message | CustomMessage | CompactionSummaryMessage | BranchSummaryMessage;

export type { AssistantMessage, SystemMessage, ToolResultMessage, UserMessage };

export const COMPACTION_SUMMARY_PREFIX = "The conversation history before this point was compacted into the following summary:\n<summary>\n";
export const COMPACTION_SUMMARY_SUFFIX = "\n</summary>";
export const BRANCH_SUMMARY_PREFIX = "The following is a summary of a branch that this conversation came back from:\n<summary>\n";
export const BRANCH_SUMMARY_SUFFIX = "</summary>";

export function convertToLlm(messages: AgentMessage[]): Message[] {
  const result: Message[] = [];
  for (const message of messages) {
    switch (message.role) {
      case "custom":
        result.push({
          role: "user",
          content: typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content,
          timestamp: message.timestamp,
        });
        break;
      case "branchSummary":
        result.push({
          role: "user",
          content: [{ type: "text", text: BRANCH_SUMMARY_PREFIX + message.summary + BRANCH_SUMMARY_SUFFIX }],
          timestamp: message.timestamp,
        });
        break;
      case "compactionSummary":
        result.push({
          role: "user",
          content: [{ type: "text", text: COMPACTION_SUMMARY_PREFIX + message.summary + COMPACTION_SUMMARY_SUFFIX }],
          timestamp: message.timestamp,
        });
        break;
      case "system":
      case "user":
      case "assistant":
      case "toolResult":
        result.push(message);
        break;
    }
  }
  return result;
}

/** The text blocks of a message, joined. */
export function messageText(message: AgentMessage): string {
  if (message.role === "compactionSummary" || message.role === "branchSummary") return message.summary;
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is TextContent => block?.type === "text")
    .map((block) => block.text)
    .join("");
}

export const EMPTY_USAGE = () => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

/** Add `usage` into `total` (in place). */
export function addUsage(total: AssistantMessage["usage"], usage: AssistantMessage["usage"] | undefined) {
  if (!usage) return total;
  total.input += usage.input ?? 0;
  total.output += usage.output ?? 0;
  total.cacheRead += usage.cacheRead ?? 0;
  total.cacheWrite += usage.cacheWrite ?? 0;
  total.totalTokens += usage.totalTokens ?? 0;
  total.cost.input += usage.cost?.input ?? 0;
  total.cost.output += usage.cost?.output ?? 0;
  total.cost.cacheRead += usage.cost?.cacheRead ?? 0;
  total.cost.cacheWrite += usage.cost?.cacheWrite ?? 0;
  total.cost.total += usage.cost?.total ?? 0;
  return total;
}
