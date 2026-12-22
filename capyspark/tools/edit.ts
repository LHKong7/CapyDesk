/**
 * The edit tool: exact text replacements in one file, each matched against
 * the original content (see edit-diff.ts), written back with the file's own
 * line endings and byte order mark.
 *
 * Adapted from pi-coding-agent (MIT), dist/core/tools/edit.js.
 */
import { constants } from "node:fs";
import { access, readFile, writeFile } from "node:fs/promises";

import {
  applyEditsToNormalizedContent,
  applyReplacementsToOriginal,
  generateEditDiff,
  normalizeToLF,
  splitBom,
  type EditDiff,
  type EditInput,
} from "./edit-diff";
import { withFileMutationQueues } from "./file-queue";
import { findExisting, mutationPlaces } from "./path-utils";
import type { ToolDef } from "./types";

export interface EditToolInput {
  path: string;
  edits: EditInput[];
}

export type EditToolDetails = EditDiff;

function isSingleEditInput(value: unknown): value is EditInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const edit = value as Record<string, unknown>;
  return typeof edit.oldText === "string" && typeof edit.newText === "string";
}

/**
 * Accept the shapes models send besides `edits: [...]`: `edits` as a JSON
 * string (Opus 4.6, GLM-5.1), a single edit object instead of an array, and
 * the older top-level `oldText` / `newText` (appended to `edits`).
 */
export function prepareEditArguments(input: unknown): unknown {
  if (!input || typeof input !== "object") return input;
  const args: Record<string, unknown> = { ...(input as Record<string, unknown>) };

  if (typeof args.edits === "string") {
    try {
      const parsed: unknown = JSON.parse(args.edits);
      if (Array.isArray(parsed)) args.edits = parsed;
      else if (isSingleEditInput(parsed)) args.edits = [parsed];
    } catch {
      /* left as is; validation reports it */
    }
  } else if (isSingleEditInput(args.edits)) {
    args.edits = [args.edits];
  }

  if (typeof args.oldText !== "string" || typeof args.newText !== "string") return args;
  const edits = Array.isArray(args.edits) ? [...(args.edits as unknown[])] : [];
  edits.push({ oldText: args.oldText, newText: args.newText });
  delete args.oldText;
  delete args.newText;
  return { ...args, edits };
}

export function createEditTool(): ToolDef<EditToolInput, EditToolDetails> {
  return {
    name: "edit",
    label: "edit",
    description:
      "Edit a single file using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file. If two changes affect the same block or nearby lines, merge them into one edit instead of emitting overlapping edits. Do not include large unchanged regions just to connect distant changes.",
    promptSnippet: "Make precise file edits with exact text replacement, including multiple disjoint edits in one call",
    promptGuidelines: [
      "Use edit for targeted changes. Batch changes to one file in a single call.",
      "Each edits[].oldText must exactly and uniquely match the original file. Keep matches short and non-overlapping; merge nearby changes without including large unchanged regions.",
    ],
    parameters: {
      type: "object",
      required: ["path", "edits"],
      properties: {
        path: { type: "string", description: "Path to the file to edit (relative or absolute)" },
        edits: {
          type: "array",
          items: {
            type: "object",
            required: ["oldText", "newText"],
            properties: {
              oldText: {
                type: "string",
                description:
                  "Exact text for one targeted replacement. It must be unique in the original file and must not overlap with any other edits[].oldText in the same call.",
              },
              newText: { type: "string", description: "Replacement text for this targeted edit." },
            },
          },
          description:
            "One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead.",
        },
      },
    },
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    access: "write",
    approval: "review",
    paths: (args) => [{ path: args.path ?? ".", mode: "write" }],
    prepareArguments: prepareEditArguments,

    async execute(_toolCallId, input, ctx) {
      if (!Array.isArray(input.edits) || input.edits.length === 0) {
        throw new Error("Edit tool input is invalid. edits must contain at least one replacement.");
      }
      const { path, edits } = input;

      return withFileMutationQueues(mutationPlaces(path, ctx.cwd), async () => {
        // No rejecting from an abort listener: that would release the queue while a
        // filesystem operation may still finish. Checking after each await sees the same aborts.
        const throwIfAborted = () => {
          if (ctx.signal.aborted) throw new Error("Operation aborted");
        };
        throwIfAborted();
        // Messages and the diff name the spelling the file was found under.
        const { spelling: shown, absolutePath } = findExisting(path, ctx.cwd);
        ctx.checkPath?.(absolutePath, "write");

        try {
          await access(absolutePath, constants.R_OK | constants.W_OK);
        } catch (error) {
          throwIfAborted();
          const message = error instanceof Error && "code" in error ? `Error code: ${(error as NodeJS.ErrnoException).code}` : String(error);
          throw new Error(`Could not edit file: ${shown}. ${message}.`);
        }
        throwIfAborted();

        const rawContent = (await readFile(absolutePath)).toString("utf-8");
        throwIfAborted();

        // The model never includes an invisible BOM in oldText.
        const { bom, text: content } = splitBom(rawContent);
        const normalizedContent = normalizeToLF(content);
        const { baseContent, newContent, replacements } = applyEditsToNormalizedContent(normalizedContent, edits, shown);
        // Diff before writing, so computing it cannot fail after the write.
        const editDiff = generateEditDiff(shown, baseContent, newContent, replacements);
        throwIfAborted();

        // Splice into the original text so untouched lines keep their line endings. Without any CR
        // the original is the normalized text, and the normalized result is already final.
        const finalContent = bom + (content === normalizedContent ? newContent : applyReplacementsToOriginal(content, replacements));
        ctx.checkPath?.(absolutePath, "write");
        await writeFile(absolutePath, finalContent, "utf-8");
        throwIfAborted();

        return {
          content: [{ type: "text", text: `Successfully replaced ${edits.length} block(s) in ${shown}.` }],
          details: editDiff,
        };
      });
    },
  };
}
