/**
 * Project the agent's session events (pi's shapes) onto the smaller browser protocol.
 *
 * pi 1.5.2 RPC already emits delta-only message_update records. The projection
 * also accepts older/SDK records with cumulative snapshots, and avoids sending
 * completed messages and screenshots again in turn_end and agent_end.
 */
import type {
  AgentEvent,
  AssistantStreamEvent,
  ChatMessage,
  ToolRun,
} from "./protocol";

type Json = Record<string, unknown>;

function streamEvent(value: unknown): AssistantStreamEvent | null {
  if (!value || typeof value !== "object") return null;
  const event = value as AssistantStreamEvent;
  switch (event.type) {
    case "text_start":
    case "thinking_start":
      return { type: event.type, contentIndex: event.contentIndex };
    case "text_delta":
    case "thinking_delta":
    case "toolcall_delta":
      return { type: event.type, contentIndex: event.contentIndex, delta: event.delta };
    case "text_end":
    case "thinking_end":
      return { type: event.type, contentIndex: event.contentIndex, content: event.content };
    case "toolcall_start":
      return { type: event.type, contentIndex: event.contentIndex, id: event.id, toolName: event.toolName };
    case "toolcall_end":
      return { type: event.type, contentIndex: event.contentIndex, toolCall: event.toolCall };
    default:
      return null;
  }
}

function toolResult(value: unknown): ToolRun["result"] {
  if (!value || typeof value !== "object") return undefined;
  const result = value as NonNullable<ToolRun["result"]>;
  return { content: result.content, details: result.details };
}

/** Keep authoritative message bodies and tool images intact; omit events the UI does not consume. */
export function toUiEvent(event: Json): AgentEvent | null {
  switch (event.type) {
    case "agent_start":
    case "agent_end":
    case "turn_start":
    case "turn_end":
      return { type: event.type };
    case "agent_settled":
      return { type: event.type, aborted: event.aborted as boolean };
    case "message_start":
    case "message_end":
      return { type: event.type, message: event.message as ChatMessage };
    case "message_update": {
      const update = streamEvent(event.assistantMessageEvent);
      return update ? { type: event.type, assistantMessageEvent: update } : null;
    }
    case "tool_execution_start":
      return {
        type: event.type,
        toolCallId: event.toolCallId as string,
        toolName: event.toolName as string,
        args: event.args as Json,
      };
    case "tool_execution_update":
      return {
        type: event.type,
        toolCallId: event.toolCallId as string,
        toolName: event.toolName as string,
        args: event.args as Json,
        partialResult: toolResult(event.partialResult),
      };
    case "tool_execution_end":
      return {
        type: event.type,
        toolCallId: event.toolCallId as string,
        toolName: event.toolName as string,
        result: toolResult(event.result),
        isError: event.isError as boolean,
        durationMs: event.durationMs as number | undefined,
      };
    case "queue_update":
      return { type: event.type, steering: event.steering as string[], followUp: event.followUp as string[] };
    default:
      return null;
  }
}
