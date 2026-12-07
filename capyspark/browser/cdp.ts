/**
 * A minimal Chrome DevTools Protocol client: one connection to the browser
 * with flat sessions (Target.attachToTarget `flatten`), over a pipe
 * (`--remote-debugging-pipe`: NUL-delimited JSON on the browser's fds 3 and 4)
 * or a WebSocket (`--remote-debugging-port`).
 */
import type { Readable, Writable } from "node:stream";

import WebSocket from "ws";

/** A message channel to the browser. */
export interface Transport {
  send(message: string): void;
  close(): void;
  onmessage?: (message: string) => void;
  onclose?: (reason: string) => void;
}

/** CDP over the browser's pipe: we write to its fd 3 and read its fd 4. */
export class PipeTransport implements Transport {
  onmessage?: (message: string) => void;
  onclose?: (reason: string) => void;
  private pending: Buffer[] = [];
  private closed = false;

  constructor(private readonly output: Writable, private readonly input: Readable) {
    input.on("data", (chunk: Buffer) => this.receive(chunk));
    input.on("close", () => this.finish("the browser closed its pipe"));
    input.on("error", (error) => this.finish(error.message));
    output.on("error", (error) => this.finish(error.message));
  }

  private receive(chunk: Buffer) {
    let start = 0;
    for (let end = chunk.indexOf(0); end !== -1; end = chunk.indexOf(0, start)) {
      this.pending.push(chunk.subarray(start, end));
      const message = Buffer.concat(this.pending).toString("utf8");
      this.pending = [];
      start = end + 1;
      this.onmessage?.(message);
    }
    if (start < chunk.length) this.pending.push(chunk.subarray(start));
  }

  private finish(reason: string) {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.(reason);
  }

  send(message: string) {
    if (this.closed) return;
    this.output.write(`${message}\0`);
  }

  close() {
    this.output.end();
    this.input.destroy();
    this.finish("closed");
  }
}

/** CDP over the WebSocket the browser announces in DevToolsActivePort. */
export function connectWebSocket(url: string, timeoutMs = 10_000): Promise<Transport> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { perMessageDeflate: false, maxPayload: 512 * 1024 * 1024 });
    const timer = setTimeout(() => {
      socket.terminate();
      reject(new Error("The browser's DevTools socket did not answer."));
    }, timeoutMs);
    const transport: Transport = {
      send: (message) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(message);
      },
      close: () => socket.close(),
    };
    socket.on("message", (data) => transport.onmessage?.(data.toString()));
    socket.on("close", () => transport.onclose?.("the DevTools socket closed"));
    socket.once("open", () => {
      clearTimeout(timer);
      resolve(transport);
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

type Json = Record<string, unknown>;
type Handler = (params: Json, sessionId: string | undefined) => void;

export class CdpError extends Error {
  constructor(readonly method: string, message: string, readonly code?: number) {
    super(`${method}: ${message}`);
  }
}

/** One connection to the browser; events and commands of attached targets carry their session id. */
export class CdpConnection {
  private nextId = 1;
  private readonly pending = new Map<number, { method: string; resolve: (value: Json) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private readonly handlers = new Map<string, Set<Handler>>();
  private readonly closeHandlers = new Set<(reason: string) => void>();
  private rawHandler: ((text: string, message: Json) => void) | null = null;
  closed = false;

  constructor(private readonly transport: Transport) {
    transport.onmessage = (message) => this.dispatch(message);
    transport.onclose = (reason) => this.shut(reason);
  }

  private dispatch(text: string) {
    let message: Json;
    try {
      message = JSON.parse(text) as Json;
    } catch {
      return;
    }
    if (typeof message.id === "number") {
      const pending = this.pending.get(message.id);
      if (!pending) {
        this.rawHandler?.(text, message);
        return;
      }
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      const error = message.error as { message?: string; code?: number } | undefined;
      if (error) pending.reject(new CdpError(pending.method, error.message ?? "failed", error.code));
      else pending.resolve((message.result ?? {}) as Json);
      return;
    }
    if (typeof message.method !== "string") return;
    const sessionId = typeof message.sessionId === "string" ? message.sessionId : undefined;
    for (const handler of [...(this.handlers.get(message.method) ?? [])]) {
      try {
        handler((message.params ?? {}) as Json, sessionId);
      } catch {
        /* a listener's failure is its own */
      }
    }
    this.rawHandler?.(text, message);
  }

  private shut(reason: string) {
    if (this.closed) return;
    this.closed = true;
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`The browser connection closed (${reason}).`));
    }
    this.pending.clear();
    for (const handler of [...this.closeHandlers]) handler(reason);
  }

  /** Send a command (to a target's session when `sessionId` is given). */
  send<T = Json>(method: string, params: Json = {}, sessionId?: string, timeoutMs = 30_000): Promise<T> {
    if (this.closed) return Promise.reject(new Error("The browser is not running."));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CdpError(method, `no answer within ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve: resolve as (value: Json) => void, reject, timer });
      this.transport.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  }

  /** Listen to an event; returns the function that stops listening. */
  on(method: string, handler: Handler): () => void {
    let set = this.handlers.get(method);
    if (!set) this.handlers.set(method, (set = new Set()));
    set.add(handler);
    return () => set.delete(handler);
  }

  /**
   * Relay traffic (the browser gate, docs/browser-gate-design.md): `handler`
   * gets every event and every answer to a request this connection didn't
   * send itself, as the browser's text and parsed. One handler at a time.
   */
  onRaw(handler: ((text: string, message: Json) => void) | null) {
    this.rawHandler = handler;
  }

  /** Send a message as it is (its id must not collide with this connection's own, which count up from 1). */
  sendRaw(text: string) {
    if (!this.closed) this.transport.send(text);
  }

  onClose(handler: (reason: string) => void): () => void {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  close() {
    this.transport.close();
    this.shut("closed");
  }
}
