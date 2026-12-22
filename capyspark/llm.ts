/**
 * CapySpark's access to models: the model gateway (capyspark/gateway.ts) over its Unix
 * socket, or an in-process stand-in for tests. CapySpark never holds credentials;
 * it sends the context and gets the provider's stream back as events.
 *
 * Events travel without pi-ai's growing `partial` message (like pi's RPC
 * events): `start` carries the empty message, `toolcall_start` the call's id
 * and tool name, and the final message comes with the end of the stream.
 */
import net from "node:net";

import type { Api, AssistantMessage, AssistantMessageEvent, Context, Model, Models } from "@earendil-works/pi-ai";

import { JsonlRequester, readJsonl, writeJsonl, type Json } from "./jsonl";

/** A stream event as CapySpark sees it (pi-ai's, minus `partial`). */
export type LlmEvent = Json & { type: string };

export interface LlmStream extends AsyncIterable<LlmEvent> {
  /** The final message; never rejects (failures are an `error`/`aborted` message). */
  result(): Promise<AssistantMessage>;
}

/** What CapySpark may set per request; the gateway adds pi's settings and CapySpark's identity. */
export interface LlmOptions {
  reasoning?: string;
  sessionId?: string;
  maxTokens?: number;
  temperature?: number;
  cacheRetention?: "none" | "short" | "long";
}

export interface ModelInfo {
  model: Model<Api> | null;
  /** The model's provider has credentials. */
  available: boolean;
}

export interface ModelGateway {
  getModel(provider: string, id: string): Promise<ModelInfo>;
  listModels(available: boolean): Promise<{ provider: string; id: string; input: string[]; audio?: boolean }[]>;
  stream(model: Model<Api>, context: Context, options: LlmOptions, signal: AbortSignal): LlmStream;
  /** Other gateway requests (mcp.*). */
  request<T = unknown>(record: Json & { type: string }): Promise<T>;
  close(): void;
}

/** pi-ai's event without `partial`, as the gateway sends it. */
export function slimEvent(event: AssistantMessageEvent): LlmEvent {
  const { partial, ...rest } = event as AssistantMessageEvent & { partial?: AssistantMessage };
  if (event.type === "start") return { type: "start", partial };
  if (event.type === "done") return { type: "done", reason: event.reason };
  if (event.type === "error") return { type: "error", reason: event.reason };
  if (event.type === "toolcall_start" && partial) {
    const block = partial.content[event.contentIndex];
    if (block?.type === "toolCall") return { ...rest, id: block.id, toolName: block.name };
  }
  return rest as LlmEvent;
}

/** An assistant message for a request that failed before or outside the provider's stream. */
/**
 * The reply to a request whose run was already aborted: what pi's ModelRuntime
 * gives (its `signal.throwIfAborted()`), so both engines record the same.
 */
export const ABORTED_BEFORE_START = "This operation was aborted";

/** How long a gateway request other than a model call may take (models.*, mcp.config, mcp.authorize). */
const GATEWAY_REQUEST_TIMEOUT_MS = 60_000;

export function failedMessage(model: Pick<Model<Api>, "api" | "provider" | "id">, errorMessage: string, aborted = false): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: aborted ? "aborted" : "error",
    errorMessage,
    timestamp: Date.now(),
  };
}

/** A push-based async iterable of events with a final result. */
export class EventQueue implements LlmStream {
  private events: LlmEvent[] = [];
  private waiting: ((value: IteratorResult<LlmEvent>) => void) | null = null;
  private ended = false;
  private final: Promise<AssistantMessage>;
  private settle!: (message: AssistantMessage) => void;

  constructor() {
    this.final = new Promise((resolve) => {
      this.settle = resolve;
    });
  }

  push(event: LlmEvent) {
    if (this.ended) return;
    if (this.waiting) {
      const resolve = this.waiting;
      this.waiting = null;
      resolve({ value: event, done: false });
    } else {
      this.events.push(event);
    }
  }

  end(message: AssistantMessage) {
    if (this.ended) return;
    this.ended = true;
    this.settle(message);
    if (this.waiting) {
      const resolve = this.waiting;
      this.waiting = null;
      resolve({ value: undefined, done: true });
    }
  }

  result() {
    return this.final;
  }

  [Symbol.asyncIterator](): AsyncIterator<LlmEvent> {
    return {
      next: () => {
        const event = this.events.shift();
        if (event) return Promise.resolve({ value: event, done: false });
        if (this.ended) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => {
          this.waiting = resolve;
        });
      },
    };
  }
}

/**
 * The gateway is restarting (or briefly unreachable): worded so pi-ai's
 * isRetryableAssistantError counts it as transient, and the session retries.
 */
const gatewayUnavailable = (detail: string) => `Model gateway service is temporarily unavailable (${detail}).`;
export const GATEWAY_LOST = gatewayUnavailable("connection lost");

/** The model gateway over its Unix socket. Reconnects on the next request after the gateway restarts. */
export class SocketGateway implements ModelGateway {
  /** The provider turned the recordings in a request down; it was answered without them. */
  onAudioRefused?: (model: { provider: string; id: string }) => void;
  private socket: net.Socket | null = null;
  private connecting: Promise<JsonlRequester> | null = null;
  private requester: JsonlRequester | null = null;
  private closed = false;

  constructor(private readonly socketPath: string, private readonly token: string) {}

  private connect(): Promise<JsonlRequester> {
    if (this.requester && this.socket && !this.socket.destroyed) return Promise.resolve(this.requester);
    if (this.connecting) return this.connecting;
    this.connecting = new Promise<JsonlRequester>((resolve, reject) => {
      const socket = net.createConnection(this.socketPath);
      const requester = new JsonlRequester((record) => writeJsonl(socket, record), "g");
      let greeted = false;
      socket.once("connect", () => writeJsonl(socket, { type: "hello", token: this.token }));
      // Before the greeting, failures mean the gateway is (re)starting: its socket is not there
      // yet, or the server has not re-registered this agent's token. Both pass with a retry.
      socket.on("error", (error) => {
        if (!greeted) reject(new Error(gatewayUnavailable(error.message)));
      });
      readJsonl(socket, (record) => {
        if (!greeted) {
          if (record.type === "hello_ok") {
            greeted = true;
            this.socket = socket;
            this.requester = requester;
            resolve(requester);
          } else {
            reject(new Error(gatewayUnavailable(`it refused this agent: ${String(record.error ?? "unknown")}`)));
            socket.destroy();
          }
          return;
        }
        requester.handle(record);
      }, () => {
        if (this.socket === socket) {
          this.socket = null;
          this.requester = null;
        }
        requester.failAll(new Error(GATEWAY_LOST));
        if (!greeted) reject(new Error(GATEWAY_LOST));
      });
    }).finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  /** A request other than a model call; it fails after a minute without an answer, so a run never waits forever. */
  async request<T = unknown>(record: Json & { type: string }): Promise<T> {
    if (this.closed) throw new Error("The model gateway connection is closed.");
    const requester = await this.connect();
    return requester.request<T>(record, { timeoutMs: GATEWAY_REQUEST_TIMEOUT_MS });
  }

  async getModel(provider: string, id: string): Promise<ModelInfo> {
    // `id` is the request id on this channel, so the model id travels as `modelId`.
    const reply = await this.request<{ model: Model<Api> | null; available?: boolean }>({ type: "models.get", provider, modelId: id });
    return { model: reply.model, available: Boolean(reply.available) };
  }

  async listModels(available: boolean) {
    const { models } = await this.request<{ models: { provider: string; id: string; input: string[]; audio?: boolean }[] }>({ type: "models.list", available });
    return models;
  }

  stream(model: Model<Api>, context: Context, options: LlmOptions, signal: AbortSignal): LlmStream {
    const queue = new EventQueue();
    const fail = (message: string, aborted = false) => queue.end(failedMessage(model, message, aborted));
    if (signal.aborted) {
      fail(ABORTED_BEFORE_START, true);
      return queue;
    }
    void this.connect().then((requester) => {
      let requestId: string | null = null;
      return requester.request<AssistantMessage>(
        { type: "llm.stream", model: { provider: model.provider, id: model.id }, context: context as unknown as Json, options: options as Json },
        {
          signal,
          onAbort: (id) => {
            requestId = id;
            writeJsonl(this.socket!, { type: "llm.cancel", target: id });
          },
          onEvent: (record) => {
            requestId ??= String(record.id);
            if (record.type === "llm.event") queue.push(record.event as LlmEvent);
            else if (record.type === "llm.notice" && record.notice === "audio_refused") this.onAudioRefused?.({ provider: model.provider, id: model.id });
          },
        },
      ).then((message) => queue.end(message), (error: Error) => {
        void requestId;
        fail(error.message === "aborted" ? "Request was aborted" : error.message, error.message === "aborted" || signal.aborted);
      });
    }, (error: Error) => fail(error.message));
    return queue;
  }

  close() {
    this.closed = true;
    this.socket?.destroy();
    this.socket = null;
    this.requester = null;
  }
}

/** An in-process gateway over a pi-ai Models collection (tests: a faux provider). */
export class LocalGateway implements ModelGateway {
  constructor(private readonly models: Models, private readonly handlers: Record<string, (record: Json) => Promise<unknown>> = {}) {}

  async getModel(provider: string, id: string): Promise<ModelInfo> {
    const model = this.models.getModel(provider, id) ?? null;
    return { model, available: Boolean(model) };
  }

  async listModels() {
    return this.models.getModels().map((model) => ({ provider: model.provider, id: model.id, input: [...model.input] }));
  }

  stream(model: Model<Api>, context: Context, options: LlmOptions, signal: AbortSignal): LlmStream {
    const queue = new EventQueue();
    if (signal.aborted) {
      queue.end(failedMessage(model, ABORTED_BEFORE_START, true));
      return queue;
    }
    void (async () => {
      try {
        const stream = this.models.streamSimple(model, context, { ...options, signal } as never);
        for await (const event of stream) {
          if (event.type === "done" || event.type === "error") break;
          queue.push(slimEvent(event));
        }
        queue.end(await stream.result());
      } catch (error) {
        queue.end(failedMessage(model, (error as Error).message, signal.aborted));
      }
    })();
    return queue;
  }

  async request<T = unknown>(record: Json & { type: string }): Promise<T> {
    const handler = this.handlers[record.type];
    if (!handler) throw new Error(`unknown request ${record.type}`);
    return (await handler(record)) as T;
  }

  close() {}
}
