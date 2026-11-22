/**
 * "Agent Terminal": a tmux session shown in a terminal window on the virtual
 * desktop. CapySpark's bash tool runs its commands here (as its TerminalBackend),
 * so the user sees every command and its output live, while the output is
 * also streamed back to the model like pi's bash tool does.
 *
 * Jobs are handed to capyspark/terminal-runner.sh through files and a FIFO.
 */
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { TerminalBackend } from "./tools/types";

const SESSION = "agent";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function exec(command: string, args: string[]) {
  return new Promise<string>((resolve, reject) => {
    execFile(command, args, { env: process.env, timeout: 10_000 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${command} ${args[0] ?? ""} failed: ${stderr || error.message}`));
      else resolve(stdout);
    });
  });
}

const which = (command: string) =>
  (process.env.PATH ?? "")
    .split(path.delimiter)
    .some((dir) => dir && fs.existsSync(path.join(dir, command)));

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

type ExecOptions = Parameters<TerminalBackend["exec"]>[2];

export interface AgentTerminalOptions {
  /** tmux `-L` socket name; one per agent so agents never share a pane. */
  socket?: string;
  /** Window title shown on the desktop. */
  title?: string;
  /** Open a terminal window on the desktop; false for agents without a desktop. */
  window?: boolean;
  /**
   * Called before the window opens (it takes the keyboard focus), e.g. to wait for a turn on a
   * shared desktop. `signal` ends the wait: the command was aborted, or a note gave up waiting.
   */
  beforeOpenWindow?: (signal?: AbortSignal) => Promise<void>;
  /** bwrap arguments for one command (lib/workspace/sandbox.ts); null or absent: run it directly. */
  sandbox?: (job: { commandFile: string; cwd: string }) => string[] | null;
  /** Folders in which the runner looks for files a command changed (skipping .git, node_modules, …). */
  watch?: string[];
  /** Files a command changed in the watched folders (absolute paths, at most 200). */
  onChanged?: (files: string[]) => void;
}

/** How long a note waits for the desktop before it is printed without opening the window. */
const NOTE_WINDOW_WAIT_MS = 3_000;
/** How often a running command checks that the runner is still there. */
const RUNNER_CHECK_MS = 1_000;
/** Most output passed on per read of a job's output file before the job's checks run again. */
const PUMP_BYTES = 4 * 1024 * 1024;

export class AgentTerminal {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly fifo: string;
  private readonly socket: string;
  private readonly title: string;
  private readonly window: boolean;
  private readonly beforeOpenWindow?: (signal?: AbortSignal) => Promise<void>;
  private readonly sandbox?: AgentTerminalOptions["sandbox"];
  private readonly watch?: string[];
  private readonly onChanged?: (files: string[]) => void;

  constructor(
    private readonly jobDir: string,
    private readonly runnerPath: string,
    { socket = "capydesk-agent", title = "Agent Terminal", window = true, beforeOpenWindow, sandbox, watch, onChanged }: AgentTerminalOptions = {},
  ) {
    this.fifo = path.join(jobDir, "queue");
    this.socket = socket;
    this.title = title;
    this.window = window;
    this.beforeOpenWindow = beforeOpenWindow;
    this.sandbox = sandbox;
    this.watch = watch;
    this.onChanged = onChanged;
  }

  private tmux(...args: string[]) {
    // -u: always treat the terminal as UTF-8 (otherwise wide characters become "_").
    return exec("tmux", ["-u", "-L", this.socket, ...args]);
  }

  /** Run jobs one at a time, in submission order. */
  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const result = this.queue.then(job, job);
    this.queue = result.catch(() => {});
    return result;
  }

  /**
   * Make sure the tmux session exists and a window shows it on the desktop.
   * `signal` cuts short the wait for the desktop before the window opens.
   */
  async ensure(signal?: AbortSignal) {
    if (!which("tmux")) throw new Error("tmux is not installed. Run scripts/install-ubuntu-deps.sh.");
    fs.mkdirSync(this.jobDir, { recursive: true });
    if (!fs.existsSync(this.fifo)) await exec("mkfifo", ["-m", "600", this.fifo]);

    let exists = await this.tmux("has-session", "-t", SESSION).then(
      () => true,
      () => false,
    );
    // The tmux session outlives the server. If it runs an older runner script
    // (e.g. after an update), replace it so fixes to the runner take effect; so
    // too if its runner serves another job directory (another state directory
    // on the same socket): it would never read this one's jobs.
    const version = createHash("sha1").update(`${fs.readFileSync(this.runnerPath)}\0${this.jobDir}`).digest("hex").slice(0, 12);
    if (exists) {
      const running = await this.tmux("show-options", "-v", "-t", SESSION, "@capydesk_runner").catch(() => "");
      if (running.trim() !== version) {
        await this.tmux("kill-session", "-t", SESSION).catch(() => {});
        exists = false;
      }
    }
    if (!exists) {
      await this.tmux(
        "new-session", "-d", "-s", SESSION, "-x", "120", "-y", "34",
        `bash ${shellQuote(this.runnerPath)} ${shellQuote(this.jobDir)} ${shellQuote(this.title)}`,
      );
      await this.tmux("set-option", "-t", SESSION, "@capydesk_runner", version);
      await this.tmux("set-option", "-t", SESSION, "status", "off");
      await this.tmux("set-option", "-t", SESSION, "history-limit", "20000");
      await this.tmux("set-option", "-t", SESSION, "mouse", "on");
    }

    if (!this.window) return;
    const clients = await this.tmux("list-clients", "-t", SESSION).catch(() => "");
    if (!clients.trim()) await this.beforeOpenWindow?.(signal).catch(() => {});
    if (signal?.aborted) return;
    // Without a terminal emulator there is no window to wait for; don't stall every command.
    if (!clients.trim() && this.openWindow()) {
      for (let i = 0; i < 40; i++) {
        await sleep(100);
        if ((await this.tmux("list-clients", "-t", SESSION).catch(() => "")).trim()) break;
      }
    }
  }

  /** Open a terminal window attached to the session. False if no emulator is installed. */
  private openWindow(): boolean {
    const attach = ["tmux", "-u", "-L", this.socket, "attach", "-t", SESSION];
    const [command, args] = which("xfce4-terminal")
      ? ["xfce4-terminal", [`--title=${this.title}`, "--geometry=120x34+40+60", "--hide-menubar", "-x", ...attach]]
      : which("xterm")
        ? ["xterm", ["-T", this.title, "-geometry", "120x34+40+60", "-fa", "Monospace", "-fs", "10", "-e", ...attach]]
        : [null, []];
    if (!command) return false;
    const child = spawn(command, args as string[], {
      detached: true,
      stdio: "ignore",
      env: process.env,
    });
    child.on("error", () => {
      /* no terminal emulator; commands still run, just not visibly */
    });
    child.unref();
    return true;
  }

  /** Hand a job id to the runner. The runner holds the FIFO open, so ENXIO means it is gone. */
  private async submit(id: string, signal?: AbortSignal) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        try {
          const fd = fs.openSync(this.fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
          fs.writeSync(fd, `${id}\n`);
          fs.closeSync(fd);
          return;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENXIO") throw err;
          await sleep(50); // Runner busy finishing the previous job.
        }
      }
      // The runner is gone (e.g. the session was killed): recreate it once.
      await this.tmux("kill-session", "-t", SESSION).catch(() => {});
      await this.ensure(signal);
    }
    throw new Error("The Agent Terminal is not responding.");
  }

  /**
   * Print a line in the Agent Terminal without running anything. A note never
   * waits long for the desktop (the user may hold it): after a few seconds it
   * is printed without opening the window, so it cannot hold up the commands
   * queued behind it.
   */
  note(text: string): Promise<void> {
    return this.enqueue(async () => {
      const giveUp = new AbortController();
      const timer = setTimeout(() => giveUp.abort(), NOTE_WINDOW_WAIT_MS);
      try {
        await this.ensure(giveUp.signal);
        const id = randomUUID();
        fs.writeFileSync(path.join(this.jobDir, `${id}.note`), text);
        await this.submit(id, giveUp.signal);
      } finally {
        clearTimeout(timer);
      }
    });
  }

  interrupt() {
    return this.tmux("send-keys", "-t", SESSION, "C-c").catch(() => {});
  }

  operations(): TerminalBackend {
    return {
      exec: (command, cwd, options) => this.enqueue(() => this.run(command, cwd, options)),
    };
  }

  private async run(command: string, cwd: string, { onData, signal, timeout, env }: ExecOptions) {
    if (signal?.aborted) throw new Error("aborted");
    // pi's check: never run somewhere else (the runner would otherwise start in another folder).
    if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`);
    }
    await this.ensure(signal);
    // Aborted while waiting for the desktop: the command never starts.
    if (signal?.aborted) throw new Error("aborted");

    const id = randomUUID();
    const file = (ext: string) => path.join(this.jobDir, `${id}.${ext}`);
    // Pass DISPLAY and the session variables (pi's PI_*, CapySpark's CAPYSPARK_*) to the command.
    const exports = Object.entries(env ?? {})
      .filter(([key, value]) => value !== undefined && (key === "DISPLAY" || key.startsWith("PI_") || key.startsWith("CAPYSPARK_")))
      .map(([key, value]) => `export ${key}=${shellQuote(String(value))}`);
    // The tmux server keeps the environment it started with: an agent that no longer has a
    // desktop must not reach the one it had.
    if (env?.DISPLAY === undefined) exports.unshift("unset DISPLAY");
    fs.writeFileSync(file("cmd"), exports.length ? `${exports.join("\n")}\n${command}` : command);
    fs.writeFileSync(file("show"), command);
    fs.writeFileSync(file("cwd"), cwd);
    // The runner wraps the command in bwrap with these arguments (NUL-separated).
    const sandbox = this.sandbox?.({ commandFile: file("cmd"), cwd });
    if (sandbox) fs.writeFileSync(file("sandbox"), `${sandbox.join("\0")}\0`);
    if (this.watch?.length) fs.writeFileSync(file("watch"), `${this.watch.join("\n")}\n`);
    await this.submit(id, signal);

    let offset = 0;
    const buffer = Buffer.alloc(64 * 1024);
    /**
     * Pass on new output, at most PUMP_BYTES of it (a command can write
     * faster than it is read: the loop must get back to its abort and
     * timeout checks), waiting whenever onData asks to. Whether more is
     * waiting in the file.
     */
    const pump = async (): Promise<boolean> => {
      let fd: number;
      try {
        fd = fs.openSync(file("out"), "r");
      } catch {
        return false; // Not started yet.
      }
      try {
        let total = 0;
        let read: number;
        while (total < PUMP_BYTES && (read = fs.readSync(fd, buffer, 0, buffer.length, offset)) > 0) {
          offset += read;
          total += read;
          const waiting = onData(Buffer.from(buffer.subarray(0, read)));
          if (waiting) await waiting;
        }
        return total >= PUMP_BYTES;
      } finally {
        fs.closeSync(fd);
      }
    };

    /** Signal the job's process group (the runner writes its id); false before the job started. */
    const signalJob = (name: NodeJS.Signals) => {
      let pid: number;
      try {
        pid = Number(fs.readFileSync(file("pid"), "utf8").trim());
      } catch {
        return false;
      }
      if (!Number.isInteger(pid) || pid <= 1) return false;
      try {
        process.kill(-pid, name);
      } catch {
        /* already gone */
      }
      return true;
    };
    const stopError = (reason: "aborted" | "timeout") => new Error(reason === "aborted" ? "aborted" : `timeout:${timeout}`);

    const timeoutAt = timeout ? Date.now() + timeout * 1000 : Infinity;
    let stopReason: "aborted" | "timeout" | null = null;
    let stopDeadline = Infinity;
    let killed = false;
    let nextRunnerCheck = Date.now() + RUNNER_CHECK_MS;
    try {
      for (;;) {
        const more = await pump();
        if ((!more || stopReason) && fs.existsSync(file("exit"))) {
          // The rest of the output (all of it unless the command was stopped; a stopped one's is not waited for).
          if (stopReason) await pump();
          else while ((await pump()) && !signal?.aborted) { /* more */ }
          const code = Number(fs.readFileSync(file("exit"), "utf8").trim());
          this.reportChanged(file("changed"));
          if (stopReason) throw stopError(stopReason);
          return { exitCode: Number.isFinite(code) ? code : 1 };
        }
        if (!stopReason && (signal?.aborted || Date.now() > timeoutAt)) {
          stopReason = signal?.aborted ? "aborted" : "timeout";
          stopDeadline = Date.now() + 5_000;
          // Ctrl+C for the job's own process group (the runner's window keyboard would do the same).
          if (!signalJob("SIGINT")) await this.interrupt();
        } else if (stopReason && Date.now() > stopDeadline) {
          if (!killed && signalJob("SIGKILL")) {
            // It ignored Ctrl+C: killed, the runner finishes the job within moments.
            killed = true;
            stopDeadline = Date.now() + 2_000;
          } else {
            await this.tmux("kill-session", "-t", SESSION).catch(() => {});
            throw stopError(stopReason);
          }
        }
        if (Date.now() >= nextRunnerCheck) {
          nextRunnerCheck = Date.now() + RUNNER_CHECK_MS;
          // The runner can die mid-job (an agent ran `tmux kill-server`, `pkill bash`): no exit will come.
          const alive = await this.tmux("has-session", "-t", SESSION).then(() => true, () => false);
          if (!alive && !fs.existsSync(file("exit"))) {
            signalJob("SIGKILL");
            if (stopReason) throw stopError(stopReason);
            throw new Error("The Agent Terminal closed while the command was running; it is restarted for the next command.");
          }
        }
        // Output still waiting: read on right away (after letting other work in).
        if (more) await new Promise((resolve) => setImmediate(resolve));
        else await sleep(80);
      }
    } finally {
      for (const ext of ["cmd", "show", "cwd", "out", "exit", "sandbox", "watch", "changed", "mark", "before", "pid"]) fs.rmSync(file(ext), { force: true });
    }
  }

  /** Pass on the files the runner found changed during a command. */
  private reportChanged(listFile: string) {
    if (!this.onChanged) return;
    let files: string[] = [];
    try {
      files = fs.readFileSync(listFile, "utf8").split("\n").filter((line) => line.startsWith("/"));
    } catch {
      return;
    }
    if (files.length) this.onChanged(files.slice(0, 200));
  }
}
