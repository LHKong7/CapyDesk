/**
 * Messages exchanged between the browser and the agent bridge over the
 * `/agent` WebSocket. Client-safe: type-only imports from pi.
 */
import type {
  ImageContent,
  TextContent,
  ThinkingContent,
  ToolCall,
  Usage,
} from "@earendil-works/pi-ai";
import type { CustomProviderConfig, CustomProviderInput } from "./providers";

export const AGENT_WEBSOCKET_PATH = "/agent";

/**
 * How tool calls are approved before they run:
 * - `user`  — the user approves risky actions in the chat
 * - `agent` — a reviewer model call judges each risky action
 * - `auto`  — everything runs without review
 */
export type ApprovalMode = "user" | "agent" | "auto";
export const APPROVAL_MODES: ApprovalMode[] = ["user", "agent", "auto"];

export type AgentStatus = "stopped" | "starting" | "idle" | "running" | "error";

export type ContentBlock = TextContent | ThinkingContent | (ImageContent & { url?: string }) | ToolCall;

/** A transcript message as pi reports it (user, assistant, toolResult, custom, …). */
export interface ChatMessage {
  /** Stable session entry id, or a temporary id until the live message is persisted. */
  id?: string;
  role: string;
  content: string | ContentBlock[];
  timestamp?: number;
  // assistant
  stopReason?: string;
  errorMessage?: string;
  usage?: Usage;
  model?: string;
  // toolResult
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  details?: unknown;
  durationMs?: number;
  // custom
  customType?: string;
  display?: boolean;
}

export interface ToolRun {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  status: "running" | "done" | "error";
  /** Latest partial result while running, final result once finished. */
  result?: { content?: ContentBlock[]; details?: unknown };
  startedAt: number;
  durationMs?: number;
}

export interface ModelRef {
  provider: string;
  id: string;
  /** Whether the model accepts images (needed to see screenshots). */
  images?: boolean;
}

export interface ReviewRecord {
  toolCallId: string;
  toolName: string;
  mode: ApprovalMode;
  decision: "allow" | "deny";
  reason?: string;
}

/** A pending question from the agent (approval prompt or generic dialog). */
export interface UIRequest {
  id: string;
  method: "select" | "confirm" | "input" | "editor";
  title: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  /** Present when this is a tool approval prompt from the anywhere extension. */
  approval?: { toolCallId: string; toolName: string; args: Record<string, unknown> };
}

export interface AgentMeta {
  status: AgentStatus;
  error?: string;
  model: ModelRef | null;
  models: ModelRef[];
  approvalMode: ApprovalMode;
  queue: { steering: string[]; followUp: string[] };
  pendingRequests: UIRequest[];
  reviews: Record<string, ReviewRecord>;
  /** The user took over the desktop; the agent is paused. */
  userControl: boolean;
  /** Providers with a stored or environment API key. */
  configuredProviders: string[];
  /** Editable endpoint/model metadata; never includes credentials. */
  customProviders: CustomProviderConfig[];
  sessionId?: string;
  history?: { epoch: string; hasEarlier: boolean };
  notice?: { level: "info" | "warning" | "error"; message: string; at: number };
}

export interface TranscriptState {
  messages: ChatMessage[];
  /** Index in `messages` of the message currently streaming, if any. */
  openIndex: number | null;
  tools: Record<string, ToolRun>;
}

export interface AgentSnapshot extends AgentMeta {
  transcript: TranscriptState;
}

export interface HistoryPage {
  messages: ChatMessage[];
  reviews: Record<string, ReviewRecord>;
  olderCursor: string | null;
}

// --- browser -> server -------------------------------------------------------

export type ClientMessage =
  | { type: "prompt"; text: string; images?: ImageContent[]; behavior?: "steer" | "followUp" }
  | { type: "abort" }
  | { type: "restart" }
  | { type: "new_session" }
  | { type: "load_history"; requestId: string; epoch: string; cursor?: string }
  | { type: "set_model"; provider: string; id: string }
  | { type: "set_approval_mode"; mode: ApprovalMode }
  | { type: "set_api_key"; provider: string; key: string }
  | { type: "set_custom_provider"; config: CustomProviderInput }
  | {
      type: "ui_response";
      id: string;
      value?: string;
      confirmed?: boolean;
      cancelled?: boolean;
    }
  | { type: "take_over" }
  | { type: "hand_back"; note?: string };

// --- server -> browser -------------------------------------------------------

export type ServerMessage =
  | { type: "snapshot"; snapshot: AgentSnapshot }
  | { type: "event"; event: AgentEvent }
  | { type: "meta"; meta: Partial<AgentMeta> }
  | { type: "history_page"; requestId: string; epoch: string; page: HistoryPage }
  | { type: "history_error"; requestId: string; epoch: string; message: string }
  | { type: "error"; message: string };

/**
 * The subset of pi's JSON session events the UI consumes. Kept structural so
 * the browser bundle doesn't depend on pi's internal types. Other event types
 * may arrive at runtime and are ignored by the transcript reducer.
 */
export type AgentEvent =
  | { type: "agent_start" }
  | { type: "agent_end" }
  | { type: "agent_settled"; aborted: boolean }
  | { type: "turn_start" }
  | { type: "turn_end" }
  | { type: "message_start"; message: ChatMessage }
  | { type: "message_update"; assistantMessageEvent: AssistantStreamEvent }
  | { type: "message_end"; message: ChatMessage }
  | { type: "tool_execution_start"; toolCallId: string; toolName: string; args: Record<string, unknown> }
  | {
      type: "tool_execution_update";
      toolCallId: string;
      toolName: string;
      args: Record<string, unknown>;
      partialResult: ToolRun["result"];
    }
  | {
      type: "tool_execution_end";
      toolCallId: string;
      toolName: string;
      result: ToolRun["result"];
      isError: boolean;
      durationMs?: number;
    }
  | { type: "queue_update"; steering: string[]; followUp: string[] };

export type AssistantStreamEvent =
  | { type: "text_start"; contentIndex: number }
  | { type: "text_delta"; contentIndex: number; delta: string }
  | { type: "text_end"; contentIndex: number; content: string }
  | { type: "thinking_start"; contentIndex: number }
  | { type: "thinking_delta"; contentIndex: number; delta: string }
  | { type: "thinking_end"; contentIndex: number; content: string }
  | { type: "toolcall_start"; contentIndex: number; id: string; toolName: string }
  | { type: "toolcall_delta"; contentIndex: number; delta: string }
  | { type: "toolcall_end"; contentIndex: number; toolCall: ToolCall };
