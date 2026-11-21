/**
 * The write tool: create or overwrite a file, creating parent directories.
 *
 * Adapted from pi-coding-agent (MIT), dist/core/tools/write.js.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { withFileMutationQueue } from "./file-queue";
import { resolveToCwd } from "./path-utils";
import type { ToolDef } from "./types";

export interface WriteToolInput {
  path: string;
  content: string;
}

export function createWriteTool(): ToolDef<WriteToolInput, undefined> {
  return {
    name: "write",
    label: "write",
    description:
      "Write content to a file. Creates the file if it doesn't exist, overwrites if it does. Automatically creates parent directories.",
    promptSnippet: "Create or overwrite files",
    promptGuidelines: ["Use write only for new files or complete rewrites."],
    parameters: {
      type: "object",
      required: ["path", "content"],
      properties: {
        path: { type: "string", description: "Path to the file to write (relative or absolute)" },
        content: { type: "string", description: "Content to write to the file" },
      },
    },
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    access: "write",
    approval: "review",
    paths: (args) => [{ path: args.path ?? ".", mode: "write" }],

    async execute(_toolCallId, { path, content }, ctx) {
      const absolutePath = resolveToCwd(path, ctx.cwd);
      return withFileMutationQueue(absolutePath, async () => {
        // No rejecting from an abort listener: that would release the queue while a
        // filesystem operation may still finish. Checking after each await sees the same aborts.
        const throwIfAborted = () => {
          if (ctx.signal.aborted) throw new Error("Operation aborted");
        };
        throwIfAborted();
        ctx.checkPath?.(absolutePath, "write");
        await mkdir(dirname(absolutePath), { recursive: true });
        throwIfAborted();
        ctx.checkPath?.(absolutePath, "write");
        await writeFile(absolutePath, content, "utf-8");
        throwIfAborted();
        return { content: [{ type: "text", text: `Successfully wrote to ${path}` }], details: undefined };
      });
    },
  };
}
