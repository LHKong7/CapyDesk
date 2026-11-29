/**
 * CapySpark's agent loop (docs/agent-runtime-design.md, "Agent loop"). A run turns
 * through "model reply → tool calls → model reply" until the model stops;
 * steering messages enter before the next model call, follow-ups when the
 * agent would otherwise stop. The semantics and event order are pi-agent-core's
 * (agent-loop.js, MIT), so the browser's reducer and tests need no change.
 *
 * The loop knows nothing about approvals, desktops or groups: those come in
 * through the hooks, which the session (capyspark/session.ts) fills.
 */
import type { Api, AssistantMessage, Context, Model, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai";

import type { LlmEvent, LlmStream } from "./llm";
import { convertToLlm, type AgentMessage } from "./messages";
import type { ToolContext, ToolDef, ToolResult } from "./tools/types";

export type LoopEvent =
  | { type: "agent_start" }
  | { type: "agent_end"; messages: AgentMessage[] }
  | { type: "turn_start" }
  | { type: "turn_end"; message: AssistantMessage; toolResults: ToolResultMessage[] }
  | { type: "message_start"; message: AgentMessage }
  | { type: "message_update"; assistantMessageEvent: LlmEvent }
  | { type: "message_end"; message: AgentMessage }
  | { type: "tool_execution_start"; toolCallId: string; toolName: string; args: unknown }
  | { type: "tool_execution_update"; toolCallId: string; toolName: string; args: unknown; partialResult: ToolResult }
  | { type: "tool_execution_end"; toolCallId: string; toolName: string; result: ToolResult; isError: boolean; durationMs?: number };

export interface ToolCallInfo {
  toolCall: ToolCall;
  tool: ToolDef;
  /** Validated arguments. */
  args: Record<string, unknown>;
  assistant: AssistantMessage;
}

export interface LoopHooks {
  /** The tools the model may call (declared to it through system messages, patched by `prepareNextTurn`). */
  tools(): ToolDef[];
  /** The model for the next request. */
  model(): Model<Api>;
  /** Stream one model reply for this context. */
  stream(context: Context, signal: AbortSignal): LlmStream;
  /** The thinking level the next request asks for ("off" without reasoning); recorded on the reply, as pi's loop does. */
  thinkingLevel?(): string;
  /** Prune or rewrite the context sent to the model (screenshot pruning). Never throws. */
  transformContext?(messages: AgentMessage[]): AgentMessage[];
  /**
   * Before every turn after the first, ahead of its `turn_start` (pi's
   * `prepareNextTurn`): compaction, and the system message patch (prompt
   * sections, tool loadout). Returned messages enter the turn before the
   * queued ones.
   */
  prepareNextTurn?(messages: AgentMessage[], signal: AbortSignal): Promise<AgentMessage[]>;
  /** The permission pipeline; `block` turns the call into an error result with `reason`. */
  beforeToolCall?(call: ToolCallInfo, signal: AbortSignal): Promise<{ block: true; reason: string; terminate?: boolean } | undefined>;
  /** After a tool ran (terminal echo, file records); may replace parts of the result. */
  afterToolCall?(call: ToolCallInfo, result: ToolResult, isError: boolean): Promise<Partial<ToolResult> & { isError?: boolean } | undefined>;
  /** After a turn's results are in, before `turn_end`; "end" stops the run (turn limit, budget). */
  finishTurn?(message: AssistantMessage, results: ToolResultMessage[]): Promise<"end" | undefined>;
  pollSteering(): AgentMessage[];
  pollFollowUp(): AgentMessage[];
  /** The environment a tool runs in. */
  toolContext(toolCallId: string, signal: AbortSignal, onUpdate: (partial: ToolResult) => void): ToolContext;
  /** Events, awaited in order. `message_end` is where messages are persisted. */
  emit(event: LoopEvent): Promise<void>;
}

const TRUNCATED_CALL = (name: string) =>
  `Tool call "${name}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.`;

function errorResult(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], details: {} };
}

interface Finalized {
  toolCall: ToolCall;
  result: ToolResult;
  isError: boolean;
  durationMs?: number;
}

export interface LoopOptions {
  /**
   * Do not poll steering before the first request: the run starts from
   * steering messages already taken (pi's `continue()` after a reply).
   */
  skipInitialSteeringPoll?: boolean;
}

/**
 * Run the loop from `prompts` over `messages` (the context, mutated in
 * place), as pi's runAgentLoop / runAgentLoopContinue (no prompts) do.
 * Returns the run's new messages.
 *
 * The inner loop turns while the model calls tools or steering is queued;
 * the outer loop takes follow-ups once the agent would stop. An error or
 * aborted reply ends the run at once. An abort during tool execution does
 * not: like pi, the loop goes on to its next request, which the aborted
 * signal turns into an aborted reply.
 */
export async function runLoop(messages: AgentMessage[], prompts: AgentMessage[], hooks: LoopHooks, signal: AbortSignal, options: LoopOptions = {}): Promise<AgentMessage[]> {
  const newMessages: AgentMessage[] = [];
  const emitMessage = async (message: AgentMessage) => {
    await hooks.emit({ type: "message_start", message });
    await hooks.emit({ type: "message_end", message });
    messages.push(message);
    newMessages.push(message);
  };

  await hooks.emit({ type: "agent_start" });
  await hooks.emit({ type: "turn_start" });
  for (const message of prompts) await emitMessage(message);
  // Steering queued while the run was starting (none when the run starts from steering).
  let pending = options.skipInitialSteeringPoll ? [] : hooks.pollSteering();
  let turnCompleted = false;

  while (true) {
    let moreToolCalls = true;
    while (moreToolCalls || pending.length > 0) {
      let prepared: AgentMessage[] = [];
      if (turnCompleted) {
        prepared = (await hooks.prepareNextTurn?.(messages, signal)) ?? [];
        // Preparation can take long (compaction): take steering queued meanwhile, but only
        // when none was taken already, so one-at-a-time mode never delivers two in a turn.
        if (pending.length === 0) pending = hooks.pollSteering();
        await hooks.emit({ type: "turn_start" });
      }
      for (const message of [...prepared, ...pending]) await emitMessage(message);
      pending = [];

      const reply = await streamReply(messages, hooks, signal);
      newMessages.push(reply);
      turnCompleted = true;
      if (reply.stopReason === "error" || reply.stopReason === "aborted") {
        await hooks.finishTurn?.(reply, []);
        await hooks.emit({ type: "turn_end", message: reply, toolResults: [] });
        await hooks.emit({ type: "agent_end", messages: newMessages });
        return newMessages;
      }

      const calls = reply.content.filter((block): block is ToolCall => block.type === "toolCall");
      const results: ToolResultMessage[] = [];
      moreToolCalls = false;
      if (calls.length > 0) {
        const batch = reply.stopReason === "length"
          ? await failTruncated(calls, hooks)
          : await executeTools(reply, calls, hooks, signal);
        for (const message of batch.messages) {
          messages.push(message);
          newMessages.push(message);
          results.push(message);
        }
        moreToolCalls = !batch.terminate;
      }

      const decision = await hooks.finishTurn?.(reply, results);
      await hooks.emit({ type: "turn_end", message: reply, toolResults: results });
      if (decision === "end") {
        await hooks.emit({ type: "agent_end", messages: newMessages });
        return newMessages;
      }
      pending = hooks.pollSteering();
    }
    // The agent would stop here: follow-ups continue it.
    const followUps = hooks.pollFollowUp();
    if (followUps.length === 0) break;
    pending = followUps;
  }
  await hooks.emit({ type: "agent_end", messages: newMessages });
  return newMessages;
}

/** Stream one reply; the partial message sits at the end of `messages` while it streams. */
async function streamReply(messages: AgentMessage[], hooks: LoopHooks, signal: AbortSignal): Promise<AssistantMessage> {
  const visible = hooks.transformContext ? hooks.transformContext(messages) : messages;
  const context: Context = { messages: convertToLlm(visible) };
  const thinkingLevel = hooks.thinkingLevel?.();
  const stream = hooks.stream(context, signal);
  let started = false;
  for await (const event of stream) {
    if (event.type === "start") {
      started = true;
      const partial = (event.partial as AssistantMessage | undefined) ?? {
        role: "assistant", content: [], api: hooks.model().api, provider: hooks.model().provider, model: hooks.model().id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "pending", timestamp: Date.now(),
      } as unknown as AssistantMessage;
      await hooks.emit({ type: "message_start", message: partial });
    } else if (started && event.type !== "done" && event.type !== "error") {
      await hooks.emit({ type: "message_update", assistantMessageEvent: event });
    }
  }
  const reply = await stream.result();
  // AssistantMessage.thinkingLevel: the level the loop requested, whichever way the reply ended.
  if (thinkingLevel !== undefined) Object.assign(reply, { thinkingLevel });
  if (!started) await hooks.emit({ type: "message_start", message: reply });
  messages.push(reply);
  await hooks.emit({ type: "message_end", message: reply });
  return reply;
}

async function failTruncated(calls: ToolCall[], hooks: LoopHooks) {
  const results: ToolResultMessage[] = [];
  for (const toolCall of calls) {
    await hooks.emit({ type: "tool_execution_start", toolCallId: toolCall.id, toolName: toolCall.name, args: toolCall.arguments });
    const finalized: Finalized = { toolCall, result: errorResult(TRUNCATED_CALL(toolCall.name)), isError: true };
    await emitEnd(finalized, hooks);
    results.push(await emitResultMessage(finalized, hooks));
  }
  return { messages: results, terminate: false };
}

type Prepared =
  | { kind: "immediate"; finalized: Finalized }
  | { kind: "prepared"; toolCall: ToolCall; tool: ToolDef; args: Record<string, unknown> };

async function prepare(reply: AssistantMessage, toolCall: ToolCall, hooks: LoopHooks, signal: AbortSignal): Promise<Prepared> {
  const immediate = (message: string, terminate?: boolean): Prepared => ({
    kind: "immediate",
    finalized: { toolCall, result: { ...errorResult(message), ...(terminate ? { terminate: true } : {}) }, isError: true },
  });
  // Once aborted, skip preparation and the hooks (no approval card); the
  // callers still record this result, so no call is left without one (pi #9986).
  if (signal.aborted) return immediate("Operation aborted");
  const tool = hooks.tools().find((candidate) => candidate.name === toolCall.name);
  if (!tool) return immediate(`Tool ${toolCall.name} not found`);
  try {
    const prepared = tool.prepareArguments ? { ...toolCall, arguments: tool.prepareArguments(toolCall.arguments) as ToolCall["arguments"] } : toolCall;
    const args = validateToolArguments({ name: tool.name, description: tool.description, parameters: tool.parameters }, prepared) as Record<string, unknown>;
    const blocked = await hooks.beforeToolCall?.({ toolCall, tool, args, assistant: reply }, signal);
    if (signal.aborted) return immediate("Operation aborted");
    if (blocked) return immediate(blocked.reason || "Tool execution was blocked", blocked.terminate);
    return { kind: "prepared", toolCall, tool, args };
  } catch (error) {
    return immediate(error instanceof Error ? error.message : String(error));
  }
}

async function execute(reply: AssistantMessage, prepared: Extract<Prepared, { kind: "prepared" }>, hooks: LoopHooks, signal: AbortSignal): Promise<Finalized> {
  const { toolCall, tool, args } = prepared;
  const updates: Promise<void>[] = [];
  let accepting = true;
  const onUpdate = (partial: ToolResult) => {
    if (!accepting) return;
    updates.push(hooks.emit({ type: "tool_execution_update", toolCallId: toolCall.id, toolName: toolCall.name, args: toolCall.arguments, partialResult: partial }));
  };
  const started = performance.now();
  let result: ToolResult;
  let isError: boolean;
  try {
    result = await tool.execute(toolCall.id, args, hooks.toolContext(toolCall.id, signal, onUpdate));
    isError = result.isError === true;
  } catch (error) {
    result = errorResult(error instanceof Error ? error.message : String(error));
    isError = true;
  }
  const durationMs = Math.round(performance.now() - started);
  accepting = false;
  await Promise.all(updates);
  try {
    const override = await hooks.afterToolCall?.({ toolCall, tool, args, assistant: reply }, result, isError);
    if (override) {
      const { isError: overrideError, ...fields } = override;
      result = { ...result, ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) };
      if (overrideError !== undefined) isError = overrideError;
    }
  } catch (error) {
    result = errorResult(error instanceof Error ? error.message : String(error));
    isError = true;
  }
  return { toolCall, result, isError, durationMs };
}

/**
 * pi's tool execution: preflight one call at a time (validation, permission),
 * then run the allowed calls in parallel unless one is `sequential`.
 * In parallel, `tool_execution_end` follows completion order and result
 * messages follow the model's order.
 */
async function executeTools(reply: AssistantMessage, calls: ToolCall[], hooks: LoopHooks, signal: AbortSignal) {
  const sequential = calls.some((call) => hooks.tools().find((tool) => tool.name === call.name)?.executionMode === "sequential");
  return sequential ? executeSequential(reply, calls, hooks, signal) : executeParallel(reply, calls, hooks, signal);
}

/**
 * One call after the other: each result message right after its call. After
 * an abort, the calls not started yet get an "Operation aborted" result.
 */
async function executeSequential(reply: AssistantMessage, calls: ToolCall[], hooks: LoopHooks, signal: AbortSignal) {
  const finalized: Finalized[] = [];
  const results: ToolResultMessage[] = [];
  for (const toolCall of calls) {
    await hooks.emit({ type: "tool_execution_start", toolCallId: toolCall.id, toolName: toolCall.name, args: toolCall.arguments });
    const prepared = await prepare(reply, toolCall, hooks, signal);
    const done = prepared.kind === "immediate" ? prepared.finalized : await execute(reply, prepared, hooks, signal);
    await emitEnd(done, hooks);
    results.push(await emitResultMessage(done, hooks));
    finalized.push(done);
  }
  return { messages: results, terminate: finalized.length > 0 && finalized.every((done) => done.result.terminate === true) };
}

async function executeParallel(reply: AssistantMessage, calls: ToolCall[], hooks: LoopHooks, signal: AbortSignal) {
  const finalized: (Finalized | (() => Promise<Finalized>))[] = [];
  for (const toolCall of calls) {
    await hooks.emit({ type: "tool_execution_start", toolCallId: toolCall.id, toolName: toolCall.name, args: toolCall.arguments });
    const prepared = await prepare(reply, toolCall, hooks, signal);
    if (prepared.kind === "immediate") {
      await emitEnd(prepared.finalized, hooks);
      finalized.push(prepared.finalized);
    } else {
      finalized.push(async () => {
        if (signal.aborted) {
          const aborted: Finalized = { toolCall, result: errorResult("Operation aborted"), isError: true };
          await emitEnd(aborted, hooks);
          return aborted;
        }
        const done = await execute(reply, prepared, hooks, signal);
        await emitEnd(done, hooks);
        return done;
      });
    }
  }
  const ordered = await Promise.all(finalized.map((entry) => (typeof entry === "function" ? entry() : Promise.resolve(entry))));
  const results: ToolResultMessage[] = [];
  for (const done of ordered) results.push(await emitResultMessage(done, hooks));
  return { messages: results, terminate: ordered.length > 0 && ordered.every((done) => done.result.terminate === true) };
}

async function emitEnd(finalized: Finalized, hooks: LoopHooks) {
  await hooks.emit({
    type: "tool_execution_end",
    toolCallId: finalized.toolCall.id,
    toolName: finalized.toolCall.name,
    result: finalized.result,
    isError: finalized.isError,
    ...(finalized.durationMs === undefined ? {} : { durationMs: finalized.durationMs }),
  });
}

async function emitResultMessage(finalized: Finalized, hooks: LoopHooks): Promise<ToolResultMessage> {
  const message = {
    role: "toolResult",
    toolCallId: finalized.toolCall.id,
    toolName: finalized.toolCall.name,
    content: finalized.result.content ?? [],
    details: finalized.result.details,
    ...(finalized.result.usage ? { usage: finalized.result.usage } : {}),
    isError: finalized.isError,
    ...(finalized.durationMs === undefined ? {} : { durationMs: finalized.durationMs }),
    timestamp: Date.now(),
  } as ToolResultMessage;
  await hooks.emit({ type: "message_start", message });
  await hooks.emit({ type: "message_end", message });
  return message;
}
