/**
 * The ls tool: a directory's entries, sorted case-insensitively, "/" after
 * directories, dotfiles included, cut to `limit` entries and 50KB.
 *
 * Adapted from pi-coding-agent (MIT), dist/core/tools/ls.js.
 */
import { readdir, stat } from "node:fs/promises";
import nodePath from "node:path";

import { findExisting, pathExists } from "./path-utils";
import { DEFAULT_MAX_BYTES, formatSize, truncateHead, type TruncationResult } from "./truncate";
import type { ToolDef } from "./types";

export interface LsToolInput {
  path?: string;
  limit?: number;
}

export interface LsToolDetails {
  truncation?: TruncationResult;
  entryLimitReached?: number;
}

const DEFAULT_LIMIT = 500;

export function createLsTool(): ToolDef<LsToolInput, LsToolDetails | undefined> {
  return {
    name: "ls",
    label: "ls",
    description: `List directory contents. Returns entries sorted alphabetically, with '/' suffix for directories. Includes dotfiles. Output is truncated to ${DEFAULT_LIMIT} entries or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first).`,
    promptSnippet: "List directory contents",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory to list (default: current directory)" },
        limit: { type: "number", description: "Maximum number of entries to return (default: 500)" },
      },
    },
    access: "read",
    approval: "never",
    paths: (args) => [{ path: args.path ?? ".", mode: "read" }],

    async execute(_toolCallId, { path, limit }, ctx) {
      const { signal } = ctx;
      const throwIfAborted = () => {
        if (signal.aborted) throw new Error("Operation aborted");
      };
      throwIfAborted();

      const dirPath = findExisting(path || ".", ctx.cwd).absolutePath;
      // A limit of 0 would list nothing and report "(empty directory)", so it means 1.
      const effectiveLimit = Math.max(1, Math.floor(limit ?? DEFAULT_LIMIT));

      if (!(await pathExists(dirPath))) throw new Error(`Path not found: ${dirPath}`);
      if (!(await stat(dirPath)).isDirectory()) throw new Error(`Not a directory: ${dirPath}`);
      let entries: string[];
      try {
        entries = await readdir(dirPath);
      } catch (error) {
        throw new Error(`Cannot read directory: ${(error as Error).message}`);
      }
      throwIfAborted();

      entries.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));

      const results: string[] = [];
      let entryLimitReached = false;
      for (const entry of entries) {
        throwIfAborted();
        if (results.length >= effectiveLimit) {
          entryLimitReached = true;
          break;
        }
        let suffix = "";
        try {
          if ((await stat(nodePath.join(dirPath, entry))).isDirectory()) suffix = "/";
        } catch {
          // Entries that cannot be stat'ed (dangling links) are left out.
          continue;
        }
        results.push(entry + suffix);
      }
      throwIfAborted();

      if (results.length === 0) return { content: [{ type: "text", text: "(empty directory)" }], details: undefined };

      // No separate line limit: the entry count is already capped.
      const truncation = truncateHead(results.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
      let output = truncation.content;
      const details: LsToolDetails = {};
      const notices: string[] = [];
      if (entryLimitReached) {
        notices.push(`${effectiveLimit} entries limit reached. Use limit=${effectiveLimit * 2} for more`);
        details.entryLimitReached = effectiveLimit;
      }
      if (truncation.truncated) {
        notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
        details.truncation = truncation;
      }
      if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;
      return { content: [{ type: "text", text: output }], details: Object.keys(details).length > 0 ? details : undefined };
    },
  };
}
