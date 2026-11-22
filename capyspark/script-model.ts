/**
 * The agent test's scripted model (`anywhere-test/script`): it answers with the
 * steps of the latest user message's `PLAN: [...]`, the format of
 * scripts/mock-llm.mjs, in process and without a network. An agent test
 * (lib/agent/agent-test.ts) uses it to call each of the agent's tools through
 * the real loop, modules and tools without spending tokens.
 *
 * Only a CapySpark process started for an agent test (`CapySparkConfig.selfTest`)
 * has it: worker.ts wraps the model gateway in a ScriptedGateway then. Every
 * other model still goes to the gateway, so the same test can go on with the
 * agent's real model.
 *
 * A plan's steps: `{ tool, args, note? }`, `{ tools: [{ tool, args }, …], note? }`
 * (several calls in one reply) or a final `{ say }`. Each tool result counts as
 * one call done; when every call is done, the reply is the plan's `say`.
 */
import type { Api, AssistantMessage, Context, Message, Model } from "@earendil-works/pi-ai";

import { EventQueue, type LlmOptions, type LlmStream, type ModelGateway, type ModelInfo } from "./llm";
import type { Json } from "./jsonl";
import { SELF_TEST_MODEL } from "../lib/agent/capyspark-protocol";

export interface ScriptCall {
  tool: string;
  args?: Json;
}

export interface ScriptStep {
  tool?: string;
  args?: Json;
  tools?: ScriptCall[];
  note?: string;
  say?: string;
}

const ZERO_USAGE = {
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** The model as the session sees it. */
export const SCRIPT_MODEL = {
  id: SELF_TEST_MODEL.id,
  name: "Agent test script",
  api: "openai-completions",
  provider: SELF_TEST_MODEL.provider,
  baseUrl: "",
  reasoning: false,
  input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 8192,
} as unknown as Model<Api>;

function textOf(content: Message["content"]): string {
  if (typeof content === "string") return content;
  return content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

/** The end of the JSON array starting at `start` (bracket matching that skips strings), or -1. */
function arrayEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (char === "\\") i++;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === "[" || char === "{") depth++;
    else if (char === "]" || char === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/** The last top-level `PLAN: [...]` of a message (one quoted inside another plan is skipped), as JSON text. */
export function findPlan(text: string): string | null {
  let found: string | null = null;
  let from = 0;
  for (;;) {
    const at = text.indexOf("PLAN:", from);
    if (at === -1) return found;
    const offset = text.slice(at + 5).search(/\S/);
    if (offset === -1 || text[at + 5 + offset] !== "[") {
      from = at + 5;
      continue;
    }
    const begin = at + 5 + offset;
    const end = arrayEnd(text, begin);
    found = text.slice(begin, end === -1 ? undefined : end);
    from = end === -1 ? text.length : end;
  }
}

/** The next step for a conversation: the latest user message's plan, minus the calls already answered. */
export function nextScriptStep(messages: Message[]): ScriptStep {
  let lastUser = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") {
      lastUser = i;
      break;
    }
  }
  const plan = lastUser >= 0 ? findPlan(textOf(messages[lastUser].content)) : null;
  if (!plan) return { say: "(test script) No PLAN in the message." };
  let steps: ScriptStep[];
  try {
    steps = JSON.parse(plan) as ScriptStep[];
    if (!Array.isArray(steps)) throw new Error("not an array");
  } catch (error) {
    return { say: `(test script) The PLAN is not valid JSON: ${(error as Error).message}` };
  }
  const done = messages.slice(lastUser + 1).filter((message) => message.role === "toolResult").length;
  let seen = 0;
  for (const step of steps) {
    const calls = step.tools?.length ?? (step.tool ? 1 : 0);
    if (!calls) continue;
    if (seen === done) return step;
    seen += calls;
  }
  return steps.find((step) => typeof step.say === "string") ?? { say: "Done." };
}

let nextCallId = 1;

/** The assistant message for one step. */
export function scriptReply(step: ScriptStep, model: Model<Api> = SCRIPT_MODEL): AssistantMessage {
  const calls: ScriptCall[] = step.tools ?? (step.tool ? [{ tool: step.tool, args: step.args }] : []);
  const text = calls.length ? step.note : step.say ?? "";
  return {
    role: "assistant",
    content: [
      ...(text ? [{ type: "text" as const, text }] : []),
      ...calls.map((call) => ({
        type: "toolCall" as const,
        id: `script_${process.pid}_${nextCallId++}`,
        name: call.tool,
        arguments: (call.args ?? {}) as never,
      })),
    ],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: structuredClone(ZERO_USAGE),
    stopReason: calls.length ? "toolUse" : "stop",
    timestamp: Date.now(),
  };
}

const isScript = (provider: string, id: string) => provider === SELF_TEST_MODEL.provider && id === SELF_TEST_MODEL.id;

/** The model gateway plus the scripted model. */
export class ScriptedGateway implements ModelGateway {
  constructor(private readonly inner: ModelGateway) {}

  async getModel(provider: string, id: string): Promise<ModelInfo> {
    if (isScript(provider, id)) return { model: SCRIPT_MODEL, available: true };
    return this.inner.getModel(provider, id);
  }

  async listModels(available: boolean) {
    const models = await this.inner.listModels(available).catch(() => []);
    return [...models, { provider: SELF_TEST_MODEL.provider, id: SELF_TEST_MODEL.id, input: ["text", "image"] }];
  }

  stream(model: Model<Api>, context: Context, options: LlmOptions, signal: AbortSignal): LlmStream {
    if (!isScript(model.provider, model.id)) return this.inner.stream(model, context, options, signal);
    const queue = new EventQueue();
    const reply = scriptReply(nextScriptStep(context.messages), model);
    if (signal.aborted) {
      queue.end({ ...reply, content: [], stopReason: "aborted", errorMessage: "Request was aborted" });
      return queue;
    }
    queue.push({ type: "start", partial: { ...reply, content: [] } });
    queue.end(reply);
    return queue;
  }

  request<T = unknown>(record: Json & { type: string }): Promise<T> {
    return this.inner.request<T>(record);
  }

  close() {
    this.inner.close();
  }
}
