/**
 * JSONL framing for CapySpark's channels (stdio with the server, the model
 * gateway's Unix socket): one JSON object per line, split on LF only, since
 * JSON strings may contain U+2028/2029. Writes respect backpressure order by
 * going through the stream's own buffer.
 */
import { lineSplitter } from "../lib/agent/line-splitter";
import type { Readable, Writable } from "node:stream";

export type Json = Record<string, unknown>;

/** Call `onRecord` for every JSON object read from `input`; malformed lines are skipped. */
export function readJsonl(input: Readable, onRecord: (record: Json) => void, onEnd?: () => void) {
  input.setEncoding("utf8");
  input.on("data", lineSplitter((line) => {
    if (!line.trim()) return;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      return;
    }
    if (record && typeof record === "object" && !Array.isArray(record)) onRecord(record as Json);
  }));
  if (onEnd) {
    input.on("end", onEnd);
    input.on("close", onEnd);
  }
}

/** Write one record; false when the stream is gone. */
export function writeJsonl(output: Writable, record: Json): boolean {
  if (output.destroyed || output.writableEnded) return false;
  try {
    output.write(`${JSON.stringify(record)}\n`);
    return true;
  } catch {
    return false;
  }
}

/** Requests over a JSONL channel, correlated by id; `response` records settle them. */
export class JsonlRequester {
  private pending = new Map<string, { resolve: (data: unknown) => void; reject: (error: Error) => void; onEvent?: (record: Json) => void }>();
  private nextId = 1;

  constructor(private readonly send: (record: Json) => boolean, private readonly prefix = "r") {}

  request<T = unknown>(
    record: Json & { type: string },
    options: { onEvent?: (record: Json) => void; signal?: AbortSignal; onAbort?: (id: string) => void; timeoutMs?: number } = {},
  ): Promise<T> {
    const id = `${this.prefix}${this.nextId++}`;
    return new Promise<T>((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(new Error("aborted"));
        return;
      }
      const abort = () => options.onAbort?.(id);
      options.signal?.addEventListener("abort", abort, { once: true });
      // No answer in time: give up on it (a late answer is then ignored).
      const timer = options.timeoutMs === undefined ? undefined : setTimeout(() => {
        this.pending.get(id)?.reject(new Error(`No answer to ${record.type} within ${Math.round(options.timeoutMs! / 1000)} s.`));
        this.pending.delete(id);
      }, options.timeoutMs);
      this.pending.set(id, {
        resolve: (data) => {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", abort);
          resolve(data as T);
        },
        reject: (error) => {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", abort);
          reject(error);
        },
        onEvent: options.onEvent,
      });
      if (!this.send({ ...record, id })) {
        this.pending.delete(id);
        reject(new Error("The channel is closed."));
      }
    });
  }

  /** Route an incoming record; true when it belonged to a pending request. */
  handle(record: Json): boolean {
    const id = typeof record.id === "string" ? record.id : null;
    if (!id) return false;
    const pending = this.pending.get(id);
    if (!pending) return false;
    if (record.type === "response") {
      this.pending.delete(id);
      if (record.success) pending.resolve(record.data);
      else pending.reject(new Error(String(record.error ?? "request failed")));
      return true;
    }
    pending.onEvent?.(record);
    return true;
  }

  /** Fail every pending request (the channel closed). */
  failAll(error: Error) {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }
}

/** A response record. */
export function response(id: unknown, command: string, result: { data?: unknown } | { error: string }): Json {
  return "error" in result
    ? { type: "response", id, command, success: false, error: result.error }
    : { type: "response", id, command, success: true, ...(result.data === undefined ? {} : { data: result.data }) };
}
