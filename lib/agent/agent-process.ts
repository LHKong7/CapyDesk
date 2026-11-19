/**
 * One agent's process, whichever engine runs it (pi or Igor), as the agent
 * bridge sees it: JSONL commands and responses, pi-shaped events, and typed
 * requests from the agent to the server (lib/agent/igor-protocol.ts).
 *
 * `JsonlProcess` is the shared child-process client: stdout is split on LF
 * only (JSON strings may contain U+2028/2029), `response` records resolve
 * pending commands, and everything else is routed by the subclass.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";

import type { AgentEngine, HostReply, HostRequestRecord } from "./igor-protocol";

type Json = Record<string, unknown>;

export interface ProcessExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}

export interface AgentProcessEvents {
  event: [Json];
  host_request: [HostRequestRecord];
  exit: [ProcessExit];
}

export interface AgentProcess extends EventEmitter<AgentProcessEvents> {
  readonly engine: AgentEngine;
  readonly alive: boolean;
  /** Start the process; resolves once it accepts commands. */
  start(): Promise<void>;
  /** Send a command and resolve with its response data. */
  send<T = unknown>(command: Json & { type: string }, timeoutMs?: number): Promise<T>;
  /** Answer a `host_request`. */
  respondHost(id: string, reply: HostReply): void;
  getStderr(): string;
  stop(graceMs?: number): Promise<void>;
}

interface Pending {
  command: string;
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
}

export interface JsonlProcessOptions {
  /** The program run with `process.execPath`, and its arguments. */
  entry: string;
  args: string[];
  /** Extra arguments for node itself (e.g. `--import tsx`). */
  nodeArgs?: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  /** What error messages call the process. */
  label: string;
}

export abstract class JsonlProcess extends EventEmitter<AgentProcessEvents> {
  protected child: ChildProcess | null = null;
  private buffer = "";
  private pending = new Map<string, Pending>();
  private nextId = 1;
  private stderrTail = "";
  private exited = false;

  constructor(protected readonly options: JsonlProcessOptions) {
    super();
  }

  get alive(): boolean {
    return this.child !== null && !this.exited;
  }

  protected spawnChild() {
    const { entry, args, nodeArgs = [], cwd } = this.options;
    // Drop unset variables (spawn would pass them as the string "undefined").
    const env = Object.fromEntries(
      Object.entries(this.options.env).filter(([, value]) => value !== undefined),
    ) as NodeJS.ProcessEnv;
    const child = spawn(process.execPath, [...nodeArgs, entry, ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;

    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => this.onStdout(chunk));
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-8_000);
    });
    child.stdin!.on("error", () => {
      /* reported through the exit handler */
    });
    child.once("error", (err) => {
      this.stderrTail += `\n${err.message}`;
    });
    child.once("close", (code, signal) => {
      this.exited = true;
      const error = new Error(`${this.options.label} exited (${signal ?? `code ${code}`}).`);
      for (const pending of this.pending.values()) pending.reject(error);
      this.pending.clear();
      this.onClosed();
      this.emit("exit", { code, signal, stderr: this.stderrTail.trim() });
    });
  }

  /** Called once the process is gone, before `exit` is emitted. */
  protected onClosed() {}

  private onStdout(chunk: string) {
    this.buffer += chunk;
    let newline: number;
    while ((newline = this.buffer.indexOf("\n")) !== -1) {
      let line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (!line.trim()) continue;
      let record: Json;
      try {
        record = JSON.parse(line);
      } catch {
        continue; // Not a protocol record.
      }
      if (record.type === "response" && typeof record.id === "string") {
        const pending = this.pending.get(record.id);
        if (!pending) continue;
        this.pending.delete(record.id);
        if (record.success) pending.resolve(record.data);
        else pending.reject(new Error(String(record.error ?? `${pending.command} failed`)));
        continue;
      }
      this.route(record);
    }
  }

  /** A record that is not a command response. */
  protected abstract route(record: Json): void;

  protected write(record: Json) {
    if (!this.alive) throw new Error(`${this.options.label} is not running.`);
    this.child!.stdin!.write(`${JSON.stringify(record)}\n`);
  }

  send<T = unknown>(command: Json & { type: string }, timeoutMs = 60_000): Promise<T> {
    const id = `req-${this.nextId++}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.options.label} did not answer "${command.type}" in time.`));
      }, timeoutMs);
      this.pending.set(id, {
        command: command.type,
        resolve: (data) => {
          clearTimeout(timer);
          resolve(data as T);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      try {
        this.write({ ...command, id });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err as Error);
      }
    });
  }

  getStderr(): string {
    return this.stderrTail.trim();
  }

  async stop(graceMs = 3_000) {
    const child = this.child;
    if (!child || this.exited) return;
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    child.stdin?.end();
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), graceMs);
    await closed;
    clearTimeout(timer);
  }
}
