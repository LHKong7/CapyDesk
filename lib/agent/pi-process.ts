/**
 * Minimal client for pi's RPC mode (`pi --mode rpc`): one child process,
 * JSONL commands on stdin, JSONL responses/events on stdout.
 *
 * pi ships its own RpcClient, but it cannot answer extension UI requests,
 * which we need for in-chat approvals.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";

type Json = Record<string, unknown>;

export interface PiProcessOptions {
  cwd: string;
  args: string[];
  env: Record<string, string | undefined>;
}

export interface PiExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}

interface Pending {
  command: string;
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
}

/** Resolve pi's CLI entry point (overridable with ANYWHERE_PI_CLI). */
export function resolvePiCli(): string {
  if (process.env.ANYWHERE_PI_CLI) return process.env.ANYWHERE_PI_CLI;
  const local = path.join(
    process.cwd(),
    "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
  );
  if (fs.existsSync(local)) return local;
  throw new Error(
    "Cannot find @earendil-works/pi-coding-agent. Run `npm install`, or set ANYWHERE_PI_CLI.",
  );
}

export class PiProcess extends EventEmitter<{
  event: [Json];
  ui_request: [Json];
  exit: [PiExit];
}> {
  private child: ChildProcess | null = null;
  private buffer = "";
  private pending = new Map<string, Pending>();
  private nextId = 1;
  private stderrTail = "";
  private exited = false;

  constructor(private readonly options: PiProcessOptions) {
    super();
  }

  get alive(): boolean {
    return this.child !== null && !this.exited;
  }

  start() {
    const cli = resolvePiCli();
    // Drop unset variables (spawn would pass them as the string "undefined").
    const env = Object.fromEntries(
      Object.entries(this.options.env).filter(([, value]) => value !== undefined),
    ) as NodeJS.ProcessEnv;
    const child = spawn(process.execPath, [cli, "--mode", "rpc", ...this.options.args], {
      cwd: this.options.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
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
      const error = new Error(`pi exited (${signal ?? `code ${code}`}).`);
      for (const pending of this.pending.values()) pending.reject(error);
      this.pending.clear();
      this.emit("exit", { code, signal, stderr: this.stderrTail.trim() });
    });
  }

  /** Split stdout on LF only (JSON strings may contain U+2028/2029). */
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
      this.route(record);
    }
  }

  private route(record: Json) {
    if (record.type === "response" && typeof record.id === "string") {
      const pending = this.pending.get(record.id);
      if (!pending) return;
      this.pending.delete(record.id);
      if (record.success) pending.resolve(record.data);
      else pending.reject(new Error(String(record.error ?? `${pending.command} failed`)));
      return;
    }
    if (record.type === "extension_ui_request") {
      this.emit("ui_request", record);
      return;
    }
    this.emit("event", record);
  }

  private write(record: Json) {
    if (!this.alive) throw new Error("pi is not running.");
    this.child!.stdin!.write(`${JSON.stringify(record)}\n`);
  }

  /** Send a command and resolve with its response data. */
  send<T = unknown>(command: Json & { type: string }, timeoutMs = 60_000): Promise<T> {
    const id = `req-${this.nextId++}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`pi did not answer "${command.type}" in time.`));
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

  /** Answer an `extension_ui_request`. */
  respondUI(response: { id: string; value?: string; confirmed?: boolean; cancelled?: boolean }) {
    const record: Json = { type: "extension_ui_response", id: response.id };
    if (response.cancelled) record.cancelled = true;
    else if (response.confirmed !== undefined) record.confirmed = response.confirmed;
    else record.value = response.value ?? "";
    this.write(record);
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
