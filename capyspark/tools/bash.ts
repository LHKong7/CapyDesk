/**
 * The bash tool: runs a command through the agent's `TerminalBackend` (the
 * Agent Terminal, or a plain child process in tests), streams the output's
 * tail while it runs, and returns its last 2000 lines / 50KB. Longer output
 * is saved whole in the agent's tmp directory, named as the sandbox shows it.
 * ANSI escape sequences are removed from what the model reads.
 *
 * Adapted from pi-coding-agent (MIT): dist/core/tools/bash.js,
 * output-accumulator.js, dist/utils/output-files.js and dist/utils/ansi.js
 * (itself derived from ansi-regex / strip-ansi by Sindre Sorhus, MIT).
 */
import { randomBytes } from "node:crypto";
import { createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import { unlink } from "node:fs/promises";
import path from "node:path";

import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, truncateTail, type TruncationResult } from "./truncate";
import type { ToolDef } from "./types";

export interface BashToolInput {
  command: string;
  /** Seconds. */
  timeout?: number;
}

export interface BashToolDetails {
  /** Missing in streamed partial results. */
  exit_code?: number;
  truncated: boolean;
  /** The full output (real path), when the output was truncated. */
  full_output_path?: string;
  /** Why the full output could not be saved, when it was truncated and saving failed. */
  full_output_error?: string;
}

/** Minimum time between streamed partial results. */
export const BASH_UPDATE_THROTTLE_MS = 100;
/** Output waiting for the full output file beyond which the command's output waits (OutputAccumulator.drained). */
export const MAX_PENDING_WRITE_BYTES = 8 * 1024 * 1024;

// ---------------------------------------------------------------------------
// ANSI escape sequences

// Valid string terminators: BEL, ESC\ and 0x9c.
const ST = "(?:\\u0007|\\u001B\\u005C|\\u009C)";
// OSC: ESC ] ... ST
const OSC_START = "\\u001B\\]";
// CSI and related: ESC/C1, optional intermediates, optional parameters, then a final byte. A private
// prefix (<, =, >) only right after a real CSI introducer, so ESC = / ESC > don't swallow digits after them.
const CSI_START = "(?:(?:\\u001B\\[|\\u009B)[<=>]|[\\u001B\\u009B][[\\]()#;?]*)(?:\\d{1,4}(?:[;:]\\d{0,4})*)?";
const CSI_FINAL = "[\\dA-PR-TZcf-nq-uy=><~]";
const ANSI_REGEX = new RegExp(`(?:${OSC_START}[\\s\\S]*?${ST})|${CSI_START}${CSI_FINAL}`, "g");
// An unfinished sequence at the end of the text: OSC without its ST, or CSI without its final byte.
const UNFINISHED_ANSI_AT_END = new RegExp(`(?:${OSC_START}(?:[^\\u0007\\u009C\\u001B]|\\u001B(?!\\\\))*|${CSI_START})$`);
// The longest unfinished sequence held back while streaming; longer ones are processed as they are.
const MAX_PENDING_ANSI_LENGTH = 256;

export function stripAnsi(value: string): string {
  if (!value.includes("\u001B") && !value.includes("\u009B")) return value;
  return value.replace(ANSI_REGEX, "");
}

/** Split streamed text into a part safe to strip now and an unfinished sequence to prepend to the next chunk. */
export function splitIncompleteAnsiSuffix(value: string): { complete: string; pending: string } {
  if (!value.includes("\u001B") && !value.includes("\u009B")) return { complete: value, pending: "" };
  const windowStart = Math.max(0, value.length - MAX_PENDING_ANSI_LENGTH);
  const match = UNFINISHED_ANSI_AT_END.exec(value.slice(windowStart));
  if (!match) return { complete: value, pending: "" };
  const splitAt = windowStart + match.index;
  return { complete: value.slice(0, splitAt), pending: value.slice(splitAt) };
}

// ---------------------------------------------------------------------------
// Output accumulator

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf-8");
}

export interface OutputSnapshot {
  content: string;
  truncation: TruncationResult;
  /** Real path of the full output file, once there is one. */
  fullOutputPath?: string;
  /** Why the full output file could not be written, when it could not. */
  fullOutputError?: string;
}

/**
 * Streaming output with bounded memory: decodes chunks (UTF-8, ANSI
 * removed), keeps only a decoded tail for snapshots, and saves the raw bytes
 * to a file in `tmpDir` once the output is over the limits.
 */
export class OutputAccumulator {
  private readonly maxLines: number;
  private readonly maxBytes: number;
  private readonly maxRollingBytes: number;
  private readonly decoder = new TextDecoder();
  private pendingAnsi = "";
  private rawChunks: Buffer[] = [];
  private tailText = "";
  private tailBytes = 0;
  private tailStartsAtLineBoundary = true;
  private totalRawBytes = 0;
  private totalDecodedBytes = 0;
  private completedLines = 0;
  private totalLines = 0;
  private currentLineBytes = 0;
  private hasOpenLine = false;
  private finished = false;
  private tempFilePath: string | undefined;
  private tempFileStream: WriteStream | undefined;
  private tempFileError: Error | undefined;
  private readonly tmpDir: string;
  private readonly prefix: string;

  constructor(tmpDir: string, options: { maxLines?: number; maxBytes?: number; prefix?: string } = {}) {
    this.tmpDir = tmpDir;
    this.prefix = options.prefix ?? "capyspark-bash";
    this.maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.maxRollingBytes = Math.max(this.maxBytes * 2, 1);
  }

  append(data: Buffer): void {
    if (this.finished) throw new Error("Cannot append to a finished output accumulator");
    this.totalRawBytes += data.length;
    this.appendText(this.decoder.decode(data, { stream: true }));
    if (this.tempFileStream || this.shouldUseTempFile()) {
      this.ensureTempFile();
      this.tempFileStream?.write(data);
    } else if (data.length > 0) {
      this.rawChunks.push(data);
    }
  }

  finish(): void {
    if (this.finished) return;
    this.finished = true;
    const rest = this.pendingAnsi + this.decoder.decode();
    this.pendingAnsi = "";
    this.appendDecodedText(stripAnsi(rest));
    if (this.shouldUseTempFile()) this.ensureTempFile();
  }

  snapshot(options: { persistIfTruncated?: boolean } = {}): OutputSnapshot {
    const tail = truncateTail(this.snapshotText(), { maxLines: this.maxLines, maxBytes: this.maxBytes });
    const truncated = this.totalLines > this.maxLines || this.totalDecodedBytes > this.maxBytes;
    const truncatedBy = truncated ? (tail.truncatedBy ?? (this.totalDecodedBytes > this.maxBytes ? "bytes" : "lines")) : null;
    const truncation: TruncationResult = {
      ...tail,
      truncated,
      truncatedBy,
      totalLines: this.totalLines,
      totalBytes: this.totalDecodedBytes,
      maxLines: this.maxLines,
      maxBytes: this.maxBytes,
    };
    if (options.persistIfTruncated && truncation.truncated) this.ensureTempFile();
    return {
      content: truncation.content,
      truncation,
      fullOutputPath: this.tempFileError ? undefined : this.tempFilePath,
      ...(this.tempFileError ? { fullOutputError: this.tempFileError.message } : {}),
    };
  }

  /**
   * Undefined while the full output file keeps up with the output; once
   * more than MAX_PENDING_WRITE_BYTES wait to be written, a promise for when
   * they are, so a fast command never piles its output up in memory.
   */
  drained(): Promise<void> | undefined {
    const stream = this.tempFileStream;
    if (!stream || stream.destroyed || stream.writableLength < MAX_PENDING_WRITE_BYTES) return undefined;
    return new Promise((resolve) => {
      const done = () => {
        stream.off("drain", done);
        stream.off("close", done);
        resolve();
      };
      stream.on("drain", done);
      stream.on("close", done);
    });
  }

  async closeTempFile(): Promise<void> {
    const stream = this.tempFileStream;
    if (!stream) return;
    this.tempFileStream = undefined;
    await new Promise<void>((resolve) => {
      if (stream.destroyed) {
        resolve();
        return;
      }
      stream.once("close", () => resolve());
      stream.end();
    });
  }

  /** Remove the full output file (output that ended up within the limits). */
  async discardTempFile(): Promise<void> {
    await this.closeTempFile();
    if (!this.tempFilePath) return;
    await unlink(this.tempFilePath).catch(() => undefined);
    this.tempFilePath = undefined;
  }

  lastLineBytes(): number {
    return this.currentLineBytes;
  }

  private appendText(text: string): void {
    const { complete, pending } = splitIncompleteAnsiSuffix(this.pendingAnsi + text);
    this.pendingAnsi = pending;
    this.appendDecodedText(stripAnsi(complete));
  }

  private appendDecodedText(text: string): void {
    if (text.length === 0) return;
    const bytes = byteLength(text);
    this.totalDecodedBytes += bytes;
    this.tailText += text;
    this.tailBytes += bytes;
    if (this.tailBytes > this.maxRollingBytes * 2) this.trimTail();

    let newlines = 0;
    let lastNewline = -1;
    for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) {
      newlines++;
      lastNewline = i;
    }
    if (newlines === 0) {
      this.currentLineBytes += bytes;
      this.hasOpenLine = true;
    } else {
      this.completedLines += newlines;
      const rest = text.slice(lastNewline + 1);
      this.currentLineBytes = byteLength(rest);
      this.hasOpenLine = rest.length > 0;
    }
    this.totalLines = this.completedLines + (this.hasOpenLine ? 1 : 0);
  }

  private trimTail(): void {
    const buffer = Buffer.from(this.tailText, "utf-8");
    if (buffer.length <= this.maxRollingBytes) {
      this.tailBytes = buffer.length;
      return;
    }
    let start = buffer.length - this.maxRollingBytes;
    while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start++;
    this.tailStartsAtLineBoundary = start === 0 ? this.tailStartsAtLineBoundary : buffer[start - 1] === 0x0a;
    this.tailText = buffer.subarray(start).toString("utf-8");
    this.tailBytes = byteLength(this.tailText);
  }

  private snapshotText(): string {
    if (this.tailStartsAtLineBoundary) return this.tailText;
    const firstNewline = this.tailText.indexOf("\n");
    return firstNewline === -1 ? this.tailText : this.tailText.slice(firstNewline + 1);
  }

  private shouldUseTempFile(): boolean {
    return this.totalRawBytes > this.maxBytes || this.totalDecodedBytes > this.maxBytes || this.totalLines > this.maxLines;
  }

  private ensureTempFile(): void {
    if (this.tempFilePath) return;
    // Output can carry private data: only the user may read it; `wx` never follows a planted link.
    this.tempFilePath = path.join(this.tmpDir, `${this.prefix}-${randomBytes(8).toString("hex")}.log`);
    try {
      mkdirSync(this.tmpDir, { recursive: true });
    } catch {
      /* the stream reports it */
    }
    const stream = createWriteStream(this.tempFilePath, { mode: 0o600, flags: "wx" });
    stream.on("error", (error) => {
      this.tempFileError = error;
    });
    this.tempFileStream = stream;
    for (const chunk of this.rawChunks) stream.write(chunk);
    this.rawChunks = [];
  }
}

// ---------------------------------------------------------------------------
// Tool

export function createBashTool(): ToolDef<BashToolInput, BashToolDetails | undefined> {
  return {
    name: "bash",
    label: "bash",
    description: `Execute a bash command in the current working directory. Returns stdout and stderr. Output is truncated to last ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). If truncated, full output is saved to a temp file. Optionally provide a timeout in seconds.`,
    promptSnippet: "Execute bash commands (ls, grep, find, etc.)",
    promptGuidelines: ["You can inspect CAPYSPARK_* environment variables for current model and session details."],
    parameters: {
      type: "object",
      required: ["command"],
      properties: {
        command: { type: "string", description: "Shell command to execute" },
        timeout: { type: "number", description: "Timeout in seconds (optional, no default timeout)" },
      },
    },
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    executionMode: "sequential",
    access: "exec",
    approval: "review",

    async execute(_toolCallId, { command, timeout }, ctx) {
      const output = new OutputAccumulator(ctx.tmpDir);
      const shownPath = (realPath: string | undefined) =>
        realPath === undefined ? undefined : path.join(ctx.tmpDirShown, path.basename(realPath));
      // Errors name the real temp file; the model knows the directory by its shown path.
      const shownError = (message: string) => message.split(ctx.tmpDir).join(ctx.tmpDirShown);

      let acceptingOutput = true;
      let updateTimer: ReturnType<typeof setTimeout> | undefined;
      let updateDirty = false;
      let lastUpdateAt = 0;

      const emitOutputUpdate = () => {
        if (!updateDirty) return;
        updateDirty = false;
        lastUpdateAt = Date.now();
        const snapshot = output.snapshot({ persistIfTruncated: true });
        ctx.onUpdate({
          content: [{ type: "text", text: snapshot.content || "" }],
          details: { truncated: snapshot.truncation.truncated, full_output_path: snapshot.fullOutputPath },
        });
      };
      const clearUpdateTimer = () => {
        if (updateTimer) {
          clearTimeout(updateTimer);
          updateTimer = undefined;
        }
      };
      const scheduleOutputUpdate = () => {
        updateDirty = true;
        const delay = BASH_UPDATE_THROTTLE_MS - (Date.now() - lastUpdateAt);
        if (delay <= 0) {
          clearUpdateTimer();
          emitOutputUpdate();
          return;
        }
        updateTimer ??= setTimeout(() => {
          updateTimer = undefined;
          emitOutputUpdate();
        }, delay);
      };

      ctx.onUpdate({ content: [], details: undefined });

      const onData = (data: Buffer) => {
        if (!acceptingOutput) return;
        output.append(data);
        scheduleOutputUpdate();
        return output.drained();
      };

      const finishOutput = async () => {
        acceptingOutput = false;
        output.finish();
        clearUpdateTimer();
        emitOutputUpdate();
        if (!output.snapshot({ persistIfTruncated: true }).truncation.truncated) {
          // Raw output over the limits whose text (without ANSI) is within them.
          await output.discardTempFile();
          return { ...output.snapshot(), fullOutputPath: undefined, fullOutputError: undefined };
        }
        // The file is only final once closed: a write can still fail while it flushes (pi 1.6).
        await output.closeTempFile();
        return output.snapshot({ persistIfTruncated: true });
      };

      const formatOutput = (snapshot: OutputSnapshot, emptyText = "(no output)") => {
        const { truncation } = snapshot;
        let text = snapshot.content || emptyText;
        if (truncation.truncated) {
          const startLine = truncation.totalLines - truncation.outputLines + 1;
          const endLine = truncation.totalLines;
          const shown = shownPath(snapshot.fullOutputPath);
          const fullOutput = shown ? `Full output: ${shown}`
            : snapshot.fullOutputError ? `Could not save the full output: ${shownError(snapshot.fullOutputError)}`
            : "Full output could not be saved.";
          if (truncation.lastLinePartial) {
            // The partial line is the first one shown: blank lines may follow it.
            const lastLineSize = formatSize(output.lastLineBytes());
            text += `\n\n[Showing last ${formatSize(truncation.outputBytes)} of line ${startLine} (line is ${lastLineSize}). ${fullOutput}]`;
          } else if (truncation.truncatedBy === "lines") {
            text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines}. ${fullOutput}]`;
          } else {
            text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines} (${formatSize(DEFAULT_MAX_BYTES)} limit). ${fullOutput}]`;
          }
        }
        return text;
      };

      const appendStatus = (text: string, status: string) => `${text ? `${text}\n\n` : ""}${status}`;

      try {
        let exitCode: number | null;
        try {
          // Only the agent's variables, never the runtime's own environment.
          const env = ctx.env;
          ({ exitCode } = await ctx.terminal.exec(command, ctx.cwd, { onData, signal: ctx.signal, timeout, env }));
        } catch (error) {
          const text = formatOutput(await finishOutput(), "");
          if (error instanceof Error && error.message === "aborted") {
            throw new Error(appendStatus(text, "Command aborted"));
          }
          if (error instanceof Error && error.message.startsWith("timeout:")) {
            throw new Error(appendStatus(text, `Command timed out after ${error.message.split(":")[1]} seconds`));
          }
          throw error;
        }

        const snapshot = await finishOutput();
        const text = formatOutput(snapshot);
        if (exitCode === null) throw new Error(appendStatus(text, "Command terminated without an exit code"));

        const details: BashToolDetails = { exit_code: exitCode, truncated: snapshot.truncation.truncated };
        if (snapshot.truncation.truncated && snapshot.fullOutputPath) details.full_output_path = snapshot.fullOutputPath;
        else if (snapshot.truncation.truncated && snapshot.fullOutputError) details.full_output_error = shownError(snapshot.fullOutputError);
        if (exitCode !== 0) {
          return { content: [{ type: "text", text: appendStatus(text, `Command exited with code ${exitCode}`) }], details, isError: true };
        }
        return { content: [{ type: "text", text }], details };
      } finally {
        clearUpdateTimer();
      }
    },
  };
}
