/**
 * The find tool: files and directories matching a glob, relative to the
 * search directory, with `fd` (Ubuntu names it `fdfind`; never downloaded)
 * or else a Node walk producing the same output, at most `limit` results
 * and 50KB.
 *
 * As with fd, a pattern without "/" matches entry names; one with "/" is
 * matched against the whole path (with "**\/" put in front); an all-lowercase
 * pattern matches case-insensitively; directories end in "/" (fd 9 and
 * later). The fallback (also forced with `CAPYSPARK_NO_FD=1` or `backend: "node"`)
 * always skips `.git` and `node_modules` and reads ignore files as walk.ts
 * describes.
 *
 * Adapted from pi-coding-agent (MIT), dist/core/tools/find.js.
 */
import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";

import { commandExists } from "./grep";
import { pathExists, resolveToCwd } from "./path-utils";
import { DEFAULT_MAX_BYTES, formatSize, truncateHead, type TruncationResult } from "./truncate";
import type { ToolDef, ToolResult } from "./types";
import { findRepoRoot, globToRegExpSource, walkTree } from "./walk";

export interface FindToolInput {
  pattern: string;
  path?: string;
  limit?: number;
}

export interface FindToolDetails {
  truncation?: TruncationResult;
  resultLimitReached?: number;
}

export interface FindToolOptions {
  /** `auto` (default): fd (or fdfind) when on PATH and `CAPYSPARK_NO_FD` is not "1", else the Node fallback. */
  backend?: "auto" | "fd" | "node";
}

const DEFAULT_LIMIT = 1000;

/** The fd command on PATH: "fd", or Ubuntu's "fdfind". */
function fdCommand(): string | undefined {
  return ["fd", "fdfind"].find((name) => commandExists(name));
}

/** A find result relative to the search root, with "/" separators and a directory's trailing "/" kept. */
export function relativizeFindResultPath(resultPath: string, searchPath: string): string {
  const hadTrailingSeparator = resultPath.endsWith(path.sep);
  const relativePath = path.isAbsolute(resultPath) ? path.relative(searchPath, resultPath) : resultPath;
  const posixPath = relativePath.split(path.sep).join("/");
  return hadTrailingSeparator && !posixPath.endsWith("/") ? `${posixPath}/` : posixPath;
}

/** Results within the limit, stored only up to the first past the byte cap (truncateHead drops the rest). */
class FindCollector {
  private readonly stored: string[] = [];
  private count = 0;
  /** Byte size of all results within the limit, each with a trailing newline. */
  private outputBytes = 0;
  limitReached = false;

  constructor(
    private readonly limit: number,
    /** Results left out (the boundary's state directory). */
    private readonly skip?: (result: string) => boolean,
  ) {}

  /** One result; returns true once the limit is passed. */
  add(result: string): boolean {
    if (this.skip?.(result)) return false;
    if (this.count === this.limit) {
      this.limitReached = true;
      return true;
    }
    this.count++;
    if (this.outputBytes - 1 <= DEFAULT_MAX_BYTES) this.stored.push(result);
    this.outputBytes += Buffer.byteLength(result, "utf-8") + 1;
    return false;
  }

  get resultCount(): number {
    return this.count;
  }

  result(): ToolResult<FindToolDetails | undefined> {
    if (this.count === 0) return { content: [{ type: "text", text: "No files found matching pattern" }], details: undefined };
    const truncation: TruncationResult = {
      ...truncateHead(this.stored.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER }),
      totalLines: this.count,
      totalBytes: this.outputBytes - 1,
    };
    let output = truncation.content;
    const details: FindToolDetails = {};
    const notices: string[] = [];
    if (this.limitReached) {
      notices.push(`${this.limit} results limit reached. Use limit=${this.limit * 2} for more, or refine pattern`);
      details.resultLimitReached = this.limit;
    }
    if (truncation.truncated) {
      notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
      details.truncation = truncation;
    }
    if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;
    return { content: [{ type: "text", text: output }], details: Object.keys(details).length > 0 ? details : undefined };
  }
}

/**
 * fd matches a pattern with "/" against the absolute path, so it needs a
 * leading "**\/" to match anything below the search root.
 */
function effectivePattern(pattern: string): { pattern: string; isPathPattern: boolean } {
  const isPathPattern = pattern.includes("/");
  if (isPathPattern && !pattern.startsWith("/") && !pattern.startsWith("**/") && pattern !== "**") {
    return { pattern: `**/${pattern}`, isPathPattern };
  }
  return { pattern, isPathPattern };
}

function runFd(fd: string, pattern: string, searchPath: string, insideGitRepo: boolean, collector: FindCollector, limit: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const args = ["--color=never", "--hidden"];
    // fd ignores .gitignore outside git repositories unless told otherwise; inside one, its
    // default keeps parent rules from crossing into nested repositories.
    if (!insideGitRepo) args.push("--no-require-git");
    const effective = effectivePattern(pattern);
    // One result past the limit tells "exactly N matches" apart from "more than N".
    args.push("--glob", "--max-results", String(limit + 1));
    if (effective.isPathPattern) args.push("--full-path");
    args.push("--", effective.pattern, searchPath);

    const child = spawn(fd, args, { stdio: ["ignore", "pipe", "pipe"] });
    const lines = createInterface({ input: child.stdout });
    let stderr = "";
    let settled = false;
    const stopChild = () => {
      if (!child.killed) child.kill();
    };
    const onAbort = () => stopChild();
    signal.addEventListener("abort", onAbort, { once: true });
    const finish = (error?: Error) => {
      lines.close();
      signal.removeEventListener("abort", onAbort);
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve();
    };

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    lines.on("line", (rawLine) => {
      const line = rawLine.replace(/\r$/, "").trim();
      if (!line) return;
      if (collector.add(relativizeFindResultPath(line, searchPath))) stopChild();
    });
    child.on("error", (error) => finish(new Error(`Failed to run fd: ${error.message}`)));
    child.on("close", (code) => {
      if (signal.aborted) finish(new Error("Operation aborted"));
      else if (code !== 0 && collector.resultCount === 0) finish(new Error(stderr.trim() || `fd exited with code ${code}`));
      else finish();
    });
  });
}

async function runFallback(pattern: string, searchPath: string, collector: FindCollector, signal: AbortSignal): Promise<void> {
  const effective = effectivePattern(pattern);
  // fd's smart case: an all-lowercase pattern matches case-insensitively.
  const flags = effective.pattern === effective.pattern.toLowerCase() ? "i" : "";
  const regex = new RegExp(`^${globToRegExpSource(effective.pattern, true)}$`, flags);
  for await (const entry of walkTree(searchPath, { signal, gitignore: "always", ignoreFiles: [".ignore", ".fdignore"] })) {
    if (signal.aborted) throw new Error("Operation aborted");
    const subject = effective.isPathPattern ? entry.path.split(path.sep).join("/") : path.basename(entry.path);
    if (!regex.test(subject)) continue;
    if (collector.add(entry.isDirectory ? `${entry.relative}/` : entry.relative)) return;
  }
}

export function createFindTool(options: FindToolOptions = {}): ToolDef<FindToolInput, FindToolDetails | undefined> {
  return {
    name: "find",
    label: "find",
    description: `Search for files by glob pattern. Returns matching file paths relative to the search directory. Respects .gitignore. Output is truncated to ${DEFAULT_LIMIT} results or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first).`,
    promptSnippet: "Find files by glob pattern (respects .gitignore)",
    parameters: {
      type: "object",
      required: ["pattern"],
      properties: {
        pattern: { type: "string", description: "Glob pattern to match files, e.g. '*.ts', '**/*.json', or 'src/**/*.spec.ts'" },
        path: { type: "string", description: "Directory to search in (default: current directory)" },
        limit: { type: "number", description: "Maximum number of results (default: 1000)" },
      },
    },
    access: "read",
    approval: "never",
    paths: (args) => [{ path: args.path ?? ".", mode: "read" }],

    async execute(_toolCallId, { pattern, path: searchDir, limit }, ctx) {
      const { signal } = ctx;
      if (signal.aborted) throw new Error("Operation aborted");

      const searchPath = resolveToCwd(searchDir || ".", ctx.cwd);
      // fd treats --max-results 0 as unlimited, so a limit below 1 means 1.
      const effectiveLimit = Math.max(1, Math.floor(limit ?? DEFAULT_LIMIT));
      if (!(await pathExists(searchPath))) throw new Error(`Path not found: ${searchPath}`);
      if (!(await stat(searchPath)).isDirectory()) throw new Error(`Not a directory: ${searchPath}`);

      const hidden = ctx.hidden;
      const collector = new FindCollector(effectiveLimit, hidden ? (result) => hidden(path.resolve(searchPath, result)) : undefined);
      const fd = options.backend === "node" || (options.backend !== "fd" && process.env.CAPYSPARK_NO_FD === "1") ? undefined : fdCommand();
      if (options.backend === "fd" && !fd) throw new Error("fd is not available");
      if (fd) {
        const insideGitRepo = (await findRepoRoot(searchPath)) !== undefined;
        if (signal.aborted) throw new Error("Operation aborted");
        await runFd(fd, pattern, searchPath, insideGitRepo, collector, effectiveLimit, signal);
      } else {
        await runFallback(pattern, searchPath, collector, signal);
      }
      if (signal.aborted) throw new Error("Operation aborted");
      return collector.result();
    },
  };
}
