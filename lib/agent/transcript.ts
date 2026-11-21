/**
 * Pure reducer that turns the agent's streamed session events (pi's event shapes) into a transcript.
 * The bridge and the browser run the same code, so a browser that connects
 * mid-run receives the bridge's state and continues from there with the
 * live events.
 */
import type {
  AgentEvent,
  AssistantStreamEvent,
  ChatMessage,
  ContentBlock,
  ToolRun,
  TranscriptState,
} from "./protocol";

export function emptyTranscript(): TranscriptState {
  return { messages: [], openIndex: null, tools: {} };
}

export function transcriptFromMessages(messages: ChatMessage[]): TranscriptState {
  return boundTranscript({ messages, openIndex: null, tools: {} });
}

export const LIVE_MESSAGE_LIMIT = 40;
export const LIVE_TEXT_BUDGET = 1024 * 1024;
const messageSizes = new WeakMap<ChatMessage, number>();

/** A soft budget: keep a whole tool-call/result group and any active work. */
export function boundTranscript(state: TranscriptState): TranscriptState {
  const { messages } = state;
  let bytes = 0;
  const sizes = messages.map((message) => {
    let size = messageSizes.get(message);
    if (size === undefined) {
      size = JSON.stringify(message).length * 2;
      messageSizes.set(message, size);
    }
    bytes += size;
    return size;
  });
  const active = new Set(Object.values(state.tools).filter((tool) => tool.status === "running").map((tool) => tool.toolCallId));
  let pinned = state.openIndex ?? messages.length;
  messages.forEach((message, index) => {
    if (Array.isArray(message.content) && message.content.some((block) => block.type === "toolCall" && active.has(block.id))) {
      pinned = Math.min(pinned, index);
    }
  });
  let start = 0;
  while (messages.length - start > LIVE_MESSAGE_LIMIT || bytes > LIVE_TEXT_BUDGET) {
    let next = start + 1;
    while (next < messages.length && messages[next].role === "toolResult") next++;
    if (next >= messages.length || next > pinned) break;
    for (let i = start; i < next; i++) bytes -= sizes[i];
    start = next;
  }
  const kept = start ? messages.slice(start) : messages;
  const referenced = new Set(active);
  for (const message of kept) {
    if (message.toolCallId) referenced.add(message.toolCallId);
    if (Array.isArray(message.content)) {
      for (const block of message.content) if (block.type === "toolCall") referenced.add(block.id);
    }
  }
  const tools = Object.fromEntries(Object.entries(state.tools).filter(([id]) => referenced.has(id)));
  if (!start && Object.keys(tools).length === Object.keys(state.tools).length) return state;
  return { ...state, messages: kept, tools, openIndex: state.openIndex === null ? null : state.openIndex - start };
}

/** Streaming tool calls carry their partial JSON arguments here until complete. */
export type StreamingToolCall = Extract<ContentBlock, { type: "toolCall" }> & {
  partialArgs?: string;
};

function cloneMessage(message: ChatMessage): ChatMessage {
  return {
    ...message,
    content: Array.isArray(message.content)
      ? message.content.map((block) => ({ ...block }))
      : message.content,
  };
}

function applyStreamEvent(message: ChatMessage, event: AssistantStreamEvent): ChatMessage {
  if (!("contentIndex" in event)) return message;
  const content: ContentBlock[] = Array.isArray(message.content)
    ? message.content.slice()
    : message.content
      ? [{ type: "text", text: message.content }]
      : [];
  const i = event.contentIndex;
  const block = content[i];

  switch (event.type) {
    case "text_start":
      content[i] = { type: "text", text: "" };
      break;
    case "text_delta":
      content[i] = { type: "text", text: (block?.type === "text" ? block.text : "") + event.delta };
      break;
    case "text_end":
      content[i] = { type: "text", text: event.content };
      break;
    case "thinking_start":
      content[i] = { type: "thinking", thinking: "" };
      break;
    case "thinking_delta":
      content[i] = {
        type: "thinking",
        thinking: (block?.type === "thinking" ? block.thinking : "") + event.delta,
      };
      break;
    case "thinking_end":
      content[i] = { type: "thinking", thinking: event.content };
      break;
    case "toolcall_start":
      content[i] = {
        type: "toolCall",
        id: event.id,
        name: event.toolName,
        arguments: {},
        partialArgs: "",
      } as StreamingToolCall;
      break;
    case "toolcall_delta": {
      if (block?.type !== "toolCall") return message;
      const streaming = block as StreamingToolCall;
      const next: StreamingToolCall = {
        ...streaming,
        partialArgs: (streaming.partialArgs ?? "") + event.delta,
      };
      content[i] = next;
      break;
    }
    case "toolcall_end":
      content[i] = event.toolCall;
      break;
    default:
      return message;
  }
  return { ...message, content };
}

export function applyEvent(state: TranscriptState, event: AgentEvent): TranscriptState {
  const next = applyRawEvent(state, event);
  // The open message/tool is pinned anyway. Measuring its whole growing JSON
  // on every token makes streaming quadratic; budget it at message boundaries.
  return event.type === "message_update" || event.type === "tool_execution_update"
    ? next : boundTranscript(next);
}

function applyRawEvent(state: TranscriptState, event: AgentEvent): TranscriptState {
  switch (event.type) {
    case "message_start": {
      const messages = [...state.messages, cloneMessage(event.message)];
      return { ...state, messages, openIndex: messages.length - 1 };
    }
    case "message_update": {
      if (state.openIndex === null) return state;
      const current = state.messages[state.openIndex];
      const updated = applyStreamEvent(current, event.assistantMessageEvent);
      if (updated === current) return state;
      const messages = state.messages.slice();
      messages[state.openIndex] = updated;
      return { ...state, messages };
    }
    case "message_end": {
      const messages = state.messages.slice();
      if (state.openIndex !== null) messages[state.openIndex] = event.message;
      else messages.push(event.message);
      // The toolResult message now holds the result (and any screenshot), and
      // the UI prefers it; don't keep a second copy in `tools` for every tab.
      const id = event.message.role === "toolResult" ? event.message.toolCallId : undefined;
      const run = id ? state.tools[id] : undefined;
      if (id && run?.result) {
        const { result: _dropped, ...rest } = run;
        void _dropped;
        return { ...state, messages, openIndex: null, tools: { ...state.tools, [id]: rest } };
      }
      return { ...state, messages, openIndex: null };
    }
    case "tool_execution_start": {
      const run: ToolRun = {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        args: event.args ?? {},
        status: "running",
        startedAt: Date.now(),
      };
      return { ...state, tools: { ...state.tools, [event.toolCallId]: run } };
    }
    case "tool_execution_update": {
      const run = state.tools[event.toolCallId];
      if (!run) return state;
      return {
        ...state,
        tools: { ...state.tools, [event.toolCallId]: { ...run, result: event.partialResult } },
      };
    }
    case "tool_execution_end": {
      const run = state.tools[event.toolCallId] ?? {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        args: {},
        startedAt: Date.now(),
      };
      const done: ToolRun = {
        ...run,
        status: event.isError ? "error" : "done",
        result: event.result,
        durationMs: event.durationMs,
      };
      return { ...state, tools: { ...state.tools, [event.toolCallId]: done } };
    }
    default:
      return state;
  }
}

/** Plain text of a message's content (text blocks only). */
export function messageText(message: ChatMessage): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .filter((block): block is Extract<ContentBlock, { type: "text" }> => block.type === "text")
    .map((block) => block.text)
    .join("");
}
