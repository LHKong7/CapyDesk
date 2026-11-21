/**
 * The grep tool: `rg --json` when ripgrep is installed (never downloaded),
 * else a Node walk with JavaScript regular expressions producing the same
 * output: "path:line: text" for matches, "path-line- text" for context
 * lines, lines cut to 500 characters, at most `limit` matches and 50KB.
 *
 * The fallback (also forced with `CAPYSPARK_NO_RG=1` or `backend: "node"`)
 * differs from rg where the engines do: JavaScript regex syntax instead of
 * Rust's, files with NUL bytes skipped, `.git` and `node_modules` always
 * skipped, and ignore files read as walk.ts describes.
 *
 * Adapted from pi-coding-agent (MIT), dist/core/tools/grep.js.
 */
import { spawn, spawnSync } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";

import { resolveToCwd } from "./path-utils";
import { DEFAULT_MAX_BYTES, formatSize, GREP_MAX_LINE_LENGTH, truncateHead, truncateLine, type TruncationResult } from "./truncate";
import type { ToolDef, ToolResult } from "./types";
import { escapeRegExp, GlobMatcher, walkTree } from "./walk";

export interface GrepToolInput {
  pattern: string;
  path?: string;
  glob?: string;
  ignoreCase?: boolean;
  literal?: boolean;
  context?: number;
  limit?: number;
}

export interface GrepToolDetails {
  truncation?: TruncationResult;
  matchLimitReached?: number;
  linesTruncated?: boolean;
}

export interface GrepToolOptions {
  /** `auto` (default): rg when it is on PATH and `CAPYSPARK_NO_RG` is not "1", else the Node fallback. */
  backend?: "auto" | "rg" | "node";
}

const DEFAULT_LIMIT = 100;

const commandCache = new Map<string, boolean>();

/** Whether `command --version` runs (cached). */
export function commandExists(command: string): boolean {
  let exists = commandCache.get(command);
  if (exists === undefined) {
    try {
      exists = !spawnSync(command, ["--version"], { stdio: "ignore", timeout: 5000 }).error;
    } catch {
      exists = false;
    }
    commandCache.set(command, exists);
  }
  return exists;
}

function ripgrepWanted(backend: GrepToolOptions["backend"]): boolean {
  if (backend === "rg") return true;
  if (backend === "node") return false;
  return process.env.CAPYSPARK_NO_RG !== "1" && commandExists("rg");
}

/** Decode a ripgrep JSON text field (path or line); non-UTF-8 data arrives base64-encoded in `bytes`. */
function decodeRgText(data: { text?: unknown; bytes?: unknown } | undefined): string {
  if (typeof data?.text === "string") return data.text;
  if (typeof data?.bytes === "string") return Buffer.from(data.bytes, "base64").toString("utf-8");
  return "";
}

/**
 * Turns match and context lines, in the order rg reports them, into the
 * tool's output; tells the producer when to stop (a match past the limit
 * proves the limit cut results off, and the last match's context is done).
 */
class GrepCollector {
  private readonly outputLines: string[] = [];
  /** Size of the full output, including lines past the byte cap that are counted, not stored. */
  private outputBytes = 0;
  private outputLineCount = 0;
  private matchCount = 0;
  private matchLimitReached = false;
  private linesTruncated = false;
  private lastFile: string | undefined;
  private limitHit = false;
  private trailingContextEnd = 0;
  done = false;

  constructor(
    private readonly formatPath: (filePath: string) => string,
    private readonly limit: number,
    private readonly context: number,
    /** Files left out of the results (the boundary's state directory). */
    private readonly skip?: (filePath: string) => boolean,
  ) {}

  private pushLine(filePath: string, lineNumber: number, lineText: string, isMatch: boolean) {
    this.lastFile = filePath;
    const relativePath = this.formatPath(filePath);
    // Only the line terminator: a lone CR inside a line is content, as in the read tool.
    const { text, wasTruncated } = truncateLine(lineText.replace(/\r?\n?$/, ""));
    if (wasTruncated) this.linesTruncated = true;
    const line = isMatch ? `${relativePath}:${lineNumber}: ${text}` : `${relativePath}-${lineNumber}- ${text}`;
    // Lines past the byte cap are dropped by the truncation below, so they are only counted.
    if (this.outputBytes - 1 <= DEFAULT_MAX_BYTES) this.outputLines.push(line);
    this.outputBytes += Buffer.byteLength(line, "utf-8") + 1;
    this.outputLineCount++;
  }

  /** One line; returns true once no more lines are wanted. */
  add(filePath: string, lineNumber: number, lineText: string, isMatch: boolean): boolean {
    if (this.done) return true;
    if (this.skip?.(filePath)) return false;
    if (!this.limitHit) {
      this.pushLine(filePath, lineNumber, lineText, isMatch);
      if (!isMatch) return false;
      this.matchCount++;
      if (this.matchCount >= this.limit) {
        this.limitHit = true;
        this.trailingContextEnd = lineNumber + this.context;
      }
      return false;
    }
    const inWindow = filePath === this.lastFile && lineNumber <= this.trailingContextEnd;
    // A match inside the last match's trailing context is shown as context.
    if (inWindow) this.pushLine(filePath, lineNumber, lineText, false);
    // Only another match proves that the limit cut results off.
    if (isMatch) this.matchLimitReached = true;
    if (this.matchLimitReached && !(inWindow && lineNumber < this.trailingContextEnd)) this.done = true;
    return this.done;
  }

  result(): ToolResult<GrepToolDetails | undefined> {
    if (this.matchCount === 0) return { content: [{ type: "text", text: "No matches found" }], details: undefined };
    // No line limit: the match limit already capped the rows.
    const truncation = truncateHead(this.outputLines.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
    truncation.totalLines = this.outputLineCount;
    truncation.totalBytes = this.outputBytes - 1;
    let output = truncation.content;
    const details: GrepToolDetails = {};
    const notices: string[] = [];
    if (this.matchLimitReached) {
      notices.push(`${this.limit} matches limit reached. Use limit=${this.limit * 2} for more, or refine pattern`);
      details.matchLimitReached = this.limit;
    }
    if (truncation.truncated) {
      notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
      details.truncation = truncation;
    }
    if (this.linesTruncated) {
      notices.push(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`);
      details.linesTruncated = true;
    }
    if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;
    return { content: [{ type: "text", text: output }], details: Object.keys(details).length > 0 ? details : undefined };
  }
}

interface SearchRequest {
  pattern: string;
  searchPath: string;
  isDirectory: boolean;
  glob?: string;
  ignoreCase?: boolean;
  literal?: boolean;
  context: number;
}

function runRipgrep(request: SearchRequest, collector: GrepCollector, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    // --no-config: the tool's contract must not depend on the user's RIPGREP_CONFIG_PATH.
    const args = ["--no-config", "--json", "--line-number", "--color=never", "--hidden"];
    if (request.ignoreCase) args.push("--ignore-case");
    if (request.literal) args.push("--fixed-strings");
    // rg never matches a leading "./" ("./src/*.ts" finds nothing), so drop it; "!" negates.
    if (request.glob) args.push("--glob", request.glob.replace(/^(!?)(?:\.\/)+/, "$1"));
    // rg reports the surrounding lines as `context` events.
    if (request.context > 0) args.push("--context", String(request.context));
    // rg roots --glob at its own cwd, so a directory search runs inside it, searching "." (rg
    // canonicalizes its cwd: with an absolute path a symlinked directory would leave the glob root).
    args.push("--", request.pattern, request.isDirectory ? "." : request.searchPath);

    const child = spawn("rg", args, { cwd: request.isDirectory ? request.searchPath : undefined, stdio: ["ignore", "pipe", "pipe"] });
    const lines = createInterface({ input: child.stdout });
    let stderr = "";
    let aborted = false;
    let killedForLimit = false;
    let settled = false;

    const stopChild = (forLimit = false) => {
      if (!child.killed) {
        killedForLimit = forLimit;
        child.kill();
      }
    };
    const onAbort = () => {
      aborted = true;
      stopChild();
    };
    const cleanup = () => {
      lines.close();
      signal.removeEventListener("abort", onAbort);
    };
    signal.addEventListener("abort", onAbort, { once: true });

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    lines.on("line", (line) => {
      if (collector.done || !line.trim()) return;
      let event: { type?: string; data?: { path?: { text?: unknown; bytes?: unknown }; line_number?: unknown; lines?: { text?: unknown; bytes?: unknown } } };
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      const isMatch = event.type === "match";
      if (!isMatch && event.type !== "context") return;
      const filePath = decodeRgText(event.data?.path);
      const lineNumber = event.data?.line_number;
      if (!filePath || typeof lineNumber !== "number") return;
      if (collector.add(filePath, lineNumber, decodeRgText(event.data?.lines), isMatch)) stopChild(true);
    });

    child.on("error", (error) => {
      cleanup();
      if (settled) return;
      settled = true;
      reject(new Error(`Failed to run ripgrep: ${error.message}`));
    });

    child.on("close", (code) => {
      cleanup();
      if (settled) return;
      settled = true;
      if (aborted) reject(new Error("Operation aborted"));
      else if (!killedForLimit && code !== 0 && code !== 1) reject(new Error(stderr.trim() || `ripgrep exited with code ${code}`));
      else resolve();
    });
  });
}

/** The fallback's regular expression: Unicode-aware when the pattern allows it. */
function compilePattern(pattern: string, ignoreCase: boolean | undefined, literal: boolean | undefined): RegExp {
  const source = literal ? escapeRegExp(pattern) : pattern;
  const flags = ignoreCase ? "i" : "";
  try {
    return new RegExp(source, `${flags}u`);
  } catch {
    try {
      return new RegExp(source, flags);
    } catch (error) {
      throw new Error(`regex parse error: ${(error as Error).message}`);
    }
  }
}

async function searchFile(filePath: string, regex: RegExp, context: number, collector: GrepCollector): Promise<void> {
  let buffer: Buffer;
  try {
    buffer = await readFile(filePath);
  } catch {
    return;
  }
  // Binary files are skipped, as rg does when walking.
  if (buffer.includes(0)) return;
  let text = buffer.toString("utf-8");
  if (text.startsWith("﻿")) text = text.slice(1);
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();

  const matches: number[] = [];
  for (let i = 0; i < lines.length; i++) if (regex.test(lines[i])) matches.push(i);
  if (matches.length === 0) return;

  const isMatch = new Set(matches);
  let next = 0;
  for (const match of matches) {
    const from = Math.max(next, match - context);
    const to = Math.min(lines.length - 1, match + context);
    for (let i = from; i <= to; i++) {
      if (collector.add(filePath, i + 1, lines[i], isMatch.has(i))) return;
    }
    next = Math.max(next, to + 1);
  }
}

async function runFallback(request: SearchRequest, collector: GrepCollector, signal: AbortSignal): Promise<void> {
  const regex = compilePattern(request.pattern, request.ignoreCase, request.literal);
  if (!request.isDirectory) {
    await searchFile(request.searchPath, regex, request.context, collector);
    return;
  }
  let glob: { matcher: GlobMatcher; negated: boolean } | undefined;
  if (request.glob) {
    const normalized = request.glob.replace(/^(!?)(?:\.\/)+/, "$1");
    const negated = normalized.startsWith("!");
    glob = { matcher: new GlobMatcher(negated ? normalized.slice(1) : normalized), negated };
  }
  const entries = walkTree(request.searchPath, { signal, gitignore: "repo", ignoreFiles: [".ignore", ".rgignore"] });
  for await (const entry of entries) {
    if (signal.aborted) throw new Error("Operation aborted");
    if (collector.done) return;
    if (entry.isDirectory || entry.isSymbolicLink) continue;
    if (glob) {
      const matched = glob.matcher.matches(entry.relative);
      if (glob.negated ? matched : !matched) continue;
    }
    await searchFile(entry.path, regex, request.context, collector);
  }
}

export function createGrepTool(options: GrepToolOptions = {}): ToolDef<GrepToolInput, GrepToolDetails | undefined> {
  return {
    name: "grep",
    label: "grep",
    description: `Search file contents for a pattern. Returns matching lines with file paths and line numbers. Respects .gitignore. Output is truncated to ${DEFAULT_LIMIT} matches or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). Long lines are truncated to ${GREP_MAX_LINE_LENGTH} chars.`,
    promptSnippet: "Search file contents for patterns (respects .gitignore)",
    parameters: {
      type: "object",
      required: ["pattern"],
      properties: {
        pattern: { type: "string", description: "Search pattern (regex or literal string)" },
        path: { type: "string", description: "Directory or file to search (default: current directory)" },
        glob: {
          type: "string",
          description:
            "Filter files by glob pattern, relative to path, e.g. '*.ts', 'src/**/*.ts' or '**/*.spec.ts'. A pattern without '/' matches file names at any depth",
        },
        ignoreCase: { type: "boolean", description: "Case-insensitive search (default: false)" },
        literal: { type: "boolean", description: "Treat pattern as literal string instead of regex (default: false)" },
        context: { type: "number", description: "Number of lines to show before and after each match (default: 0)" },
        limit: { type: "number", description: "Maximum number of matches to return (default: 100)" },
      },
    },
    access: "read",
    approval: "never",
    paths: (args) => [{ path: args.path ?? ".", mode: "read" }],

    async execute(_toolCallId, { pattern, path: searchDir, glob, ignoreCase, literal, context, limit }, ctx) {
      const { signal } = ctx;
      if (signal.aborted) throw new Error("Operation aborted");

      const searchPath = resolveToCwd(searchDir || ".", ctx.cwd);
      let isDirectory: boolean;
      try {
        isDirectory = (await stat(searchPath)).isDirectory();
      } catch {
        throw new Error(`Path not found: ${searchPath}`);
      }

      // Clamped so String() never yields exponent notation, which rg rejects.
      const contextValue = context && context > 0 ? Math.min(Math.floor(context), Number.MAX_SAFE_INTEGER) : 0;
      const effectiveLimit = Math.max(1, Math.floor(limit ?? DEFAULT_LIMIT));
      const formatPath = (filePath: string) => {
        if (isDirectory) {
          const relative = path.relative(searchPath, path.resolve(searchPath, filePath));
          if (relative && !relative.startsWith("..")) return relative.replace(/\\/g, "/");
        }
        return path.basename(filePath);
      };

      const hidden = ctx.hidden;
      const skip = hidden ? (filePath: string) => hidden(isDirectory ? path.resolve(searchPath, filePath) : searchPath) : undefined;
      const collector = new GrepCollector(formatPath, effectiveLimit, contextValue, skip);
      const request: SearchRequest = { pattern, searchPath, isDirectory, glob, ignoreCase, literal, context: contextValue };
      if (ripgrepWanted(options.backend)) await runRipgrep(request, collector, signal);
      else await runFallback(request, collector, signal);
      if (signal.aborted) throw new Error("Operation aborted");
      return collector.result();
    },
  };
}
