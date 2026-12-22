/**
 * The read tool: a text file's lines from the start (or `offset`), cut to
 * 2000 lines / 50KB with a hint how to continue; an image file as an image
 * block sized for the current model.
 *
 * Adapted from pi-coding-agent (MIT), dist/core/tools/read.js.
 */
import { constants } from "node:fs";
import { access, open, readFile } from "node:fs/promises";
import { TextDecoder } from "node:util";

import type { ImageContent, TextContent } from "@earendil-works/pi-ai";

import { detectImageMimeTypeFromFile, processImage } from "./images";
import { findExisting } from "./path-utils";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, truncateHead, type TruncationResult } from "./truncate";
import type { ToolDef } from "./types";

export interface ReadToolInput {
  path: string;
  offset?: number;
  limit?: number;
}

export interface ReadToolDetails {
  truncation?: TruncationResult;
  /**
   * The model selected when an image was read, if it has no image input. For
   * the user only: pi-ai gives that model a placeholder per request, so the
   * stored result stays right after a switch to a model that can see it (pi 1.6, #12131).
   */
  imageUnsupportedByModel?: string;
}

/**
 * Chunks of a local file the way fs.readFile reads it: a regular file up to
 * its size when opened (text appended meanwhile is not counted, a growing
 * file still ends); a file reporting size 0 (/proc files) and other types
 * until EOF. Aborts are left to the reader, which stops taking chunks;
 * leaving its loop closes the stream. A signal given to the stream itself
 * could abort before the stream's iterator listens, and its unhandled
 * 'error' would end the process (pi 1.6, #11956).
 */
async function* readLocalFileChunks(filePath: string): AsyncGenerator<Buffer> {
  const handle = await open(filePath, "r");
  try {
    const stats = await handle.stat();
    const end = stats.isFile() && stats.size > 0 ? stats.size - 1 : undefined;
    for await (const chunk of handle.createReadStream({ end, autoClose: false })) yield chunk as Buffer;
  } finally {
    await handle.close();
  }
}

/**
 * Whether a range can be streamed. Other values (fractional, negative limit)
 * take the whole-file path, whose array slicing defines what they select,
 * e.g. limit -1 as all lines but the last.
 */
function isStreamableRange(offset: number | undefined, limit: number | undefined): boolean {
  return (
    (offset === undefined || Number.isInteger(offset)) && (limit === undefined || (Number.isInteger(limit) && limit >= 0))
  );
}

interface Selection {
  totalFileLines: number;
  truncation: TruncationResult;
  firstLineBytes: number;
}

/** Lines of a whole file in memory, for unusual ranges. */
function selectLinesFromBuffer(buffer: Buffer, startLine: number, limit: number | undefined): Selection {
  const allLines = buffer.toString("utf-8").split("\n");
  const endLine = limit === undefined ? undefined : Math.min(startLine + limit, allLines.length);
  const truncation = truncateHead(allLines.slice(startLine, endLine).join("\n"));
  const firstLineBytes = truncation.firstLineExceedsLimit ? Buffer.byteLength(allLines[startLine], "utf-8") : 0;
  return { totalFileLines: allLines.length, truncation, firstLineBytes };
}

/**
 * Lines of a file read in chunks. Only lines truncateHead can show are
 * stored; the rest are counted, so memory does not grow with the file.
 */
async function selectLinesFromStream(
  chunks: AsyncIterable<Buffer>,
  startLine: number,
  limit: number | undefined,
  signal: AbortSignal,
): Promise<Selection> {
  const endLine = limit === undefined ? Number.POSITIVE_INFINITY : startLine + limit;
  // Non-fatal UTF-8 that keeps a byte order mark decodes like Buffer.toString("utf-8").
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const storedLines: string[] = [];
  let storedBytes = 0;
  let storedPastCaps = false;
  let line = 0;
  let selectedLines = 0;
  let selectedBytes = 0;
  let firstLineBytes = 0;
  let lastLineEmpty = true;
  // The selected line being read: its text while it is stored, and its size.
  let pieces: string[] | undefined = [];
  let lineBytes = 0;
  let lineHasText = false;

  const appendToLine = (text: string, start: number, end: number) => {
    lineHasText = true;
    if (!pieces) return;
    const piece = text.slice(start, end);
    // A line over the byte cap is never shown, and a first line over it is only measured.
    if (lineBytes <= DEFAULT_MAX_BYTES) pieces.push(piece);
    lineBytes += Buffer.byteLength(piece, "utf-8");
  };

  const finishLine = () => {
    if (pieces) {
      if (selectedLines === 0) firstLineBytes = lineBytes;
      // Storing continues one line past the caps: truncateHead ignores a trailing empty line, so the
      // line after the cap must be there for it to decide truncation as for the full text.
      if (storedLines.length > DEFAULT_MAX_LINES || storedBytes > DEFAULT_MAX_BYTES) storedPastCaps = true;
      const text = pieces.join("");
      storedBytes += Buffer.byteLength(text, "utf-8") + (storedLines.length > 0 ? 1 : 0);
      storedLines.push(text);
    }
    selectedLines++;
    lastLineEmpty = !lineHasText;
    pieces = storedPastCaps ? undefined : [];
    lineBytes = 0;
    lineHasText = false;
  };

  const select = (text: string) => {
    let position = 0;
    // Start of the selected text in this piece, measured as a whole: the joined lines' size.
    let selectionStart = -1;
    for (;;) {
      const selected = line >= startLine && line < endLine;
      if (selected && selectionStart === -1) selectionStart = position;
      const newline = text.indexOf("\n", position);
      const end = newline === -1 ? text.length : newline;
      if (selected && end > position) appendToLine(text, position, end);
      if (newline === -1) break;
      if (selected) {
        finishLine();
        if (line + 1 === endLine) {
          selectedBytes += Buffer.byteLength(text.slice(selectionStart, newline), "utf-8");
          selectionStart = -1;
        }
      }
      line++;
      position = newline + 1;
    }
    if (selectionStart !== -1) selectedBytes += Buffer.byteLength(text.slice(selectionStart), "utf-8");
  };

  for await (const chunk of chunks) {
    if (signal.aborted) throw new Error("Operation aborted");
    select(decoder.decode(chunk, { stream: true }));
  }
  select(decoder.decode());
  if (line >= startLine && line < endLine) finishLine();

  const truncation: TruncationResult = {
    ...truncateHead(storedLines.join("\n")),
    // truncateHead's counts for the joined selected lines, which drop a trailing empty line.
    totalLines: selectedBytes === 0 ? 0 : selectedLines - (lastLineEmpty ? 1 : 0),
    totalBytes: selectedBytes,
  };
  return { totalFileLines: line + 1, truncation, firstLineBytes };
}

async function readText(
  absolutePath: string,
  { path, offset, limit }: ReadToolInput,
  signal: AbortSignal,
): Promise<{ text: string; details?: ReadToolDetails }> {
  // offset is 1-indexed.
  const startLine = offset ? Math.max(0, offset - 1) : 0;
  const startLineDisplay = startLine + 1;
  const { totalFileLines, truncation, firstLineBytes } = isStreamableRange(offset, limit)
    ? await selectLinesFromStream(readLocalFileChunks(absolutePath), startLine, limit, signal)
    : selectLinesFromBuffer(await readFile(absolutePath), startLine, limit);

  if (startLine >= totalFileLines) {
    throw new Error(`Offset ${offset} is beyond end of file (${totalFileLines} lines total)`);
  }

  // A limit given by the model is honored before truncation.
  const userLimitedLines = limit === undefined ? undefined : Math.min(startLine + limit, totalFileLines) - startLine;

  if (truncation.firstLineExceedsLimit) {
    const size = formatSize(firstLineBytes);
    return {
      text: `[Line ${startLineDisplay} is ${size}, exceeds ${formatSize(DEFAULT_MAX_BYTES)} limit. Use bash: sed -n '${startLineDisplay}p' ${path} | head -c ${DEFAULT_MAX_BYTES}]`,
      details: { truncation },
    };
  }
  if (truncation.truncated) {
    const endLineDisplay = startLineDisplay + truncation.outputLines - 1;
    const nextOffset = endLineDisplay + 1;
    const range = `${startLineDisplay}-${endLineDisplay} of ${totalFileLines}`;
    const notice =
      truncation.truncatedBy === "lines"
        ? `[Showing lines ${range}. Use offset=${nextOffset} to continue.]`
        : `[Showing lines ${range} (${formatSize(DEFAULT_MAX_BYTES)} limit). Use offset=${nextOffset} to continue.]`;
    return { text: `${truncation.content}\n\n${notice}`, details: { truncation } };
  }
  if (userLimitedLines !== undefined && startLine + userLimitedLines < totalFileLines) {
    const remaining = totalFileLines - (startLine + userLimitedLines);
    const nextOffset = startLine + userLimitedLines + 1;
    return { text: `${truncation.content}\n\n[${remaining} more lines in file. Use offset=${nextOffset} to continue.]` };
  }
  return { text: truncation.content };
}

export function createReadTool(): ToolDef<ReadToolInput, ReadToolDetails | undefined> {
  return {
    name: "read",
    label: "read",
    description: `Read the contents of a file. Supports text files and images (jpg, png, gif, webp, bmp). Images are sent as attachments. For text files, output is truncated to ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). Use offset/limit for large files. When you need the full file, continue with offset until complete.`,
    promptSnippet: "Read file contents",
    promptGuidelines: ["Use read to examine files instead of cat or sed."],
    parameters: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", description: "Path to the file to read (relative or absolute)" },
        offset: { type: "number", description: "Line number to start reading from (1-indexed)" },
        limit: { type: "number", description: "Maximum number of lines to read" },
      },
    },
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    access: "read",
    approval: "never",
    paths: (args) => [{ path: args.path ?? ".", mode: "read" }],

    async execute(_toolCallId, args, ctx) {
      const { signal } = ctx;
      if (signal.aborted) throw new Error("Operation aborted");
      let onAbort!: () => void;
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(new Error("Operation aborted"));
        signal.addEventListener("abort", onAbort, { once: true });
      });
      // Settles the race when the read finishes first.
      aborted.catch(() => undefined);

      const run = async () => {
        const { spelling: shown, absolutePath } = findExisting(args.path, ctx.cwd);
        ctx.checkPath?.(absolutePath, "read");
        await access(absolutePath, constants.R_OK);
        const mimeType = await detectImageMimeTypeFromFile(absolutePath);

        if (mimeType) {
          const processed = await processImage(await readFile(absolutePath), mimeType, ctx.imageLimits);
          if (!processed.ok) {
            return { content: [{ type: "text", text: `Read image file ${shown} [${mimeType}]\n${processed.message}` }] as TextContent[] };
          }
          // Named: after several reads the model could not otherwise tell which image is which.
          let note = `Read image file ${shown} [${processed.mimeType}]`;
          if (processed.hints.length > 0) note += `\n${processed.hints.join("\n")}`;
          const content: (TextContent | ImageContent)[] = [
            { type: "text", text: note },
            { type: "image", data: processed.data, mimeType: processed.mimeType },
          ];
          if (!ctx.modelAcceptsImages) return { content, details: { imageUnsupportedByModel: ctx.modelId ?? "unknown" } };
          return { content };
        }

        const { text, details } = await readText(absolutePath, { ...args, path: shown }, signal);
        return { content: [{ type: "text", text }] as TextContent[], details };
      };

      try {
        return await Promise.race([run(), aborted]);
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    },
  };
}
