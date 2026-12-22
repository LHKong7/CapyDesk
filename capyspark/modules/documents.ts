/**
 * Office documents and PDFs (docs in CLAUDE.md, "Documents"): read_document,
 * edit_document (Word, PowerPoint), edit_spreadsheet (Excel) and
 * create_document (Word from Markdown, Excel from rows), over the
 * dependency-free lib/document/. The files are changed in place, written
 * whole to a temporary file and renamed, so a failed edit leaves the
 * document as it was.
 *
 * `read` and `write` on these files are turned away with a hint (read would
 * show compressed bytes, write would leave a broken document), when the
 * agent has the document tools.
 */
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  conversionHint,
  createDocx,
  createXlsx,
  documentFormat,
  documentView,
  DOCUMENT_SIZE_LIMIT,
  editDocument,
  editXlsx,
  FORMAT_NAMES,
  type Change,
  type DocumentFormat,
  type NewSheet,
  type TextEdit,
} from "../../lib/document/index";
import { pdfPageCount, pdfText } from "../../lib/document/pdf";
import { selectTools } from "../tools/select";
import { withFileMutationQueue, withFileMutationQueues } from "../tools/file-queue";
import { findExisting, mutationPlaces, resolveToCwd } from "../tools/path-utils";
import { formatSize, truncateHead } from "../tools/truncate";
import type { ToolDef } from "../tools/types";
import type { CapySparkModule, ModuleContext } from "./types";

/** PDF pages read_document shows when no limit is given. */
const PDF_PAGES = 20;

function throwIfAborted(signal: AbortSignal) {
  if (signal.aborted) throw new Error("Operation aborted");
}

async function checkDocument(file: string, shown: string) {
  let info;
  try {
    info = await stat(file);
  } catch {
    throw new Error(`${shown} does not exist.`);
  }
  if (!info.isFile()) throw new Error(`${shown} is not a file.`);
  if (info.size > DOCUMENT_SIZE_LIMIT) throw new Error(`${shown} is too large (${formatSize(info.size)}; documents up to ${formatSize(DOCUMENT_SIZE_LIMIT)} can be opened).`);
}

async function loadDocument(file: string, shown: string): Promise<Buffer> {
  await checkDocument(file, shown);
  return readFile(file);
}

/** Write a document whole: a temporary file next to it, then a rename (keeping the file's mode). */
async function saveDocument(file: string, data: Buffer) {
  const mode = await stat(file).then((info) => info.mode & 0o777, () => 0o644);
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    await writeFile(temporary, data, { mode });
    await chmod(temporary, mode);
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

/** The file's format if this tool handles it; otherwise an error saying what to use. */
function formatOf(file: string, shown: string, allowed: DocumentFormat[]): DocumentFormat {
  const format = documentFormat(file);
  if (format && allowed.includes(format)) return format;
  const hint = conversionHint(shown);
  if (hint) throw new Error(hint);
  if (format === "pdf") throw new Error("PDF files can only be read (read_document); to change one, create a Word document with the new content.");
  if (format === "xlsx") throw new Error(`${shown} is an Excel workbook: change it with edit_spreadsheet.`);
  if (format) throw new Error(`${shown} is a ${FORMAT_NAMES[format]} file: change it with edit_document.`);
  throw new Error(`${shown} is not ${allowed.map((item) => `a .${item}`).join(" or ")} file${allowed.includes("pdf") ? " (use read for text files)" : ""}.`);
}

/** The changes as lines the model and the chat card read. */
function summarize(shown: string, changes: Change[]): string {
  const clip = (text: string) => (text.length > 300 ? `${text.slice(0, 299)}…` : text);
  const lines = [`Saved ${shown}: ${changes.length} change${changes.length === 1 ? "" : "s"}.`];
  for (const change of changes.slice(0, 40)) {
    lines.push("", `(${change.where})`);
    if (change.before) lines.push(...clip(change.before).split("\n").map((line) => `- ${line}`));
    if (change.after) lines.push(...clip(change.after).split("\n").map((line) => `+ ${line}`));
  }
  if (changes.length > 40) lines.push("", `… and ${changes.length - 40} more.`);
  return lines.join("\n");
}

function readDocumentTool(): ToolDef<{ path: string; offset?: number; limit?: number; sheet?: string }> {
  return {
    name: "read_document",
    label: "read_document",
    description:
      "Read a Word (.docx), Excel (.xlsx), PowerPoint (.pptx) or PDF file as text. Word: numbered paragraphs with their styles, and tables; "
      + "Excel: each sheet as a table with row numbers and column letters, formulas with their computed values; PowerPoint: each slide's text and speaker notes; "
      + "PDF: the text of each page. Fonts, colors and images are not shown. Long documents are shown in parts: "
      + "offset/limit count Word blocks, slides, Excel rows (offset is a row number) or PDF pages; sheet picks one Excel sheet.",
    promptSnippet: "Read Word, Excel, PowerPoint and PDF files as text",
    promptGuidelines: [
      "Use read_document, not read, for .docx, .xlsx, .pptx and .pdf files. Change Word and PowerPoint files with edit_document and Excel files with edit_spreadsheet; never write them with write or bash redirection, which breaks them.",
    ],
    parameters: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", description: "Path to the document (relative or absolute)" },
        offset: { type: "integer", description: "Where to start: Word block, slide, Excel row number or PDF page (1-based)" },
        limit: { type: "integer", description: "How many blocks, slides, rows or pages to show" },
        sheet: { type: "string", description: "Excel: the sheet to show (default: all sheets)" },
      },
    },
    access: "read",
    approval: "never",
    paths: (args) => [{ path: args.path ?? ".", mode: "read" }],

    async execute(_toolCallId, args, ctx) {
      const file = findExisting(args.path, ctx.cwd).absolutePath;
      ctx.checkPath?.(file, "read");
      const format = formatOf(file, args.path, ["docx", "xlsx", "pptx", "pdf"]);
      const offset = Number.isInteger(args.offset) && args.offset! > 0 ? args.offset : undefined;
      const limit = Number.isInteger(args.limit) && args.limit! > 0 ? args.limit : undefined;
      let text: string;
      let more: string | undefined;
      if (format === "pdf") {
        await checkDocument(file, args.path);
        const pages = await pdfPageCount(file, ctx.signal);
        const first = Math.min(offset ?? 1, Math.max(1, pages));
        const last = Math.min(pages, first + (limit ?? PDF_PAGES) - 1);
        text = `PDF: ${pages} pages; pages ${first}–${last} shown.\n\n${pages ? await pdfText(file, first, last, ctx.signal) : ""}`;
        if (last < pages) more = `Continue with offset: ${last + 1}.`;
      } else {
        const view = documentView(format, await loadDocument(file, args.path), { offset, limit, sheet: args.sheet });
        text = view.text;
        more = view.more;
      }
      throwIfAborted(ctx.signal);
      const truncation = truncateHead(text);
      if (truncation.truncated) {
        text = `${truncation.content}\n\n[Output cut at ${formatSize(truncation.maxBytes)} / ${truncation.maxLines} lines. Read the rest with offset/limit${format === "xlsx" ? " (and sheet)" : ""}.]`;
      } else if (more) {
        text = `${text}\n\n[${more}]`;
      }
      return { content: [{ type: "text", text }], details: { format } };
    },
  };
}

interface EditDocumentInput {
  path: string;
  edits: TextEdit[];
}

function editDocumentTool(): ToolDef<EditDocumentInput> {
  return {
    name: "edit_document",
    label: "edit_document",
    description:
      "Edit the text of a Word (.docx) or PowerPoint (.pptx) file in place; formatting, images and everything else stay. "
      + "Each edit names text inside one paragraph (`find`, copied exactly from read_document) and what to do there: "
      + "replace — replace that text with `text` (new text takes the formatting of the text it replaces; \"\\n\" in Word is a line break); "
      + "insert_after / insert_before — add new paragraphs (one per line of `text`) after or before the paragraph containing `find`, formatted like it, or with a Word `style` such as \"Heading 2\" or \"List Paragraph\"; "
      + "delete — remove the paragraph containing `find`; "
      + "insert_row_after / delete_row (Word tables) — add a row after the table row containing `find` with `cells`, or remove that row. "
      + "`find` must match exactly once unless `all` is true. The edits run in order and are saved together; if one fails, nothing is saved.",
    promptSnippet: "Edit Word and PowerPoint text in place, keeping the formatting",
    parameters: {
      type: "object",
      required: ["path", "edits"],
      properties: {
        path: { type: "string", description: "Path to the .docx or .pptx file" },
        edits: {
          type: "array",
          minItems: 1,
          description: "Edits applied in order",
          items: {
            type: "object",
            required: ["op", "find"],
            properties: {
              op: { type: "string", enum: ["replace", "insert_after", "insert_before", "delete", "insert_row_after", "delete_row"] },
              find: { type: "string", description: "Text inside one paragraph (or table row) that identifies where to edit" },
              text: { type: "string", description: "replace: the new text (empty removes the found text); insert_*: the new paragraphs, one per line" },
              style: { type: "string", description: "Word, insert_*: paragraph style for the new paragraphs (e.g. \"Heading 2\", \"标题 2\", \"List Paragraph\", \"Normal\")" },
              all: { type: "boolean", description: "Apply to every match instead of requiring exactly one" },
              cells: { type: "array", items: { type: "string" }, description: "insert_row_after: the new row's cell texts, left to right" },
            },
          },
        },
      },
    },
    access: "write",
    approval: "review",
    paths: (args) => [{ path: args.path ?? ".", mode: "write" }],

    async execute(_toolCallId, args, ctx) {
      if (!Array.isArray(args.edits) || !args.edits.length) throw new Error("`edits` must list at least one edit.");
      const format = formatOf(resolveToCwd(args.path, ctx.cwd), args.path, ["docx", "pptx"]) as "docx" | "pptx";
      return withFileMutationQueues(mutationPlaces(args.path, ctx.cwd), async () => {
        const file = findExisting(args.path, ctx.cwd).absolutePath;
        throwIfAborted(ctx.signal);
        ctx.checkPath?.(file, "read");
        const result = editDocument(format, await loadDocument(file, args.path), args.edits);
        throwIfAborted(ctx.signal);
        ctx.checkPath?.(file, "write");
        await saveDocument(file, result.buffer);
        return { content: [{ type: "text", text: summarize(args.path, result.changes) }], details: { changes: result.changes.length } };
      });
    },
  };
}

interface EditSpreadsheetInput {
  path: string;
  sheet?: string;
  cells?: { cell: string; value: string | number | boolean | null }[];
  append_rows?: (string | number | boolean | null)[][];
}

function editSpreadsheetTool(): ToolDef<EditSpreadsheetInput> {
  return {
    name: "edit_spreadsheet",
    label: "edit_spreadsheet",
    description:
      "Change cells of an Excel (.xlsx) workbook in place; each cell keeps its formatting. Values are what you would type into Excel: "
      + "\"42\" or \"3.5\" is a number, \"TRUE\"/\"FALSE\" a boolean, \"=SUM(B2:B9)\" a formula, \"'0012\" text kept as written, \"\" clears the cell; "
      + "a date like \"2026-03-01\" typed into a date-formatted cell stays a date. "
      + "`append_rows` adds rows after the last row with content, starting at column A, formatted like the row above. "
      + "Formulas are recalculated when the file is next opened in Excel or another spreadsheet program; read_document shows their old values until then.",
    promptSnippet: "Change Excel cells and append rows, keeping the formatting",
    parameters: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", description: "Path to the .xlsx file" },
        sheet: { type: "string", description: "The sheet to change (default: the first)" },
        cells: {
          type: "array",
          description: "Cells to set",
          items: {
            type: "object",
            required: ["cell", "value"],
            properties: {
              cell: { type: "string", description: "Cell reference, e.g. B3" },
              value: { type: "string", description: "The value as typed into Excel" },
            },
          },
        },
        append_rows: {
          type: "array",
          description: "Rows to add after the last row with content; each row is a list of values from column A",
          items: { type: "array", items: { type: "string" } },
        },
      },
    },
    access: "write",
    approval: "review",
    paths: (args) => [{ path: args.path ?? ".", mode: "write" }],

    async execute(_toolCallId, args, ctx) {
      formatOf(resolveToCwd(args.path, ctx.cwd), args.path, ["xlsx"]);
      if (!args.cells?.length && !args.append_rows?.length) throw new Error("Give `cells` to set or `append_rows` to add.");
      if (args.cells !== undefined && !Array.isArray(args.cells)) throw new Error("`cells` must be a list of { cell, value }.");
      return withFileMutationQueues(mutationPlaces(args.path, ctx.cwd), async () => {
        const file = findExisting(args.path, ctx.cwd).absolutePath;
        throwIfAborted(ctx.signal);
        ctx.checkPath?.(file, "read");
        const result = editXlsx(await loadDocument(file, args.path), { sheet: args.sheet, cells: args.cells, appendRows: args.append_rows });
        throwIfAborted(ctx.signal);
        ctx.checkPath?.(file, "write");
        await saveDocument(file, result.buffer);
        return { content: [{ type: "text", text: summarize(args.path, result.changes) }], details: { changes: result.changes.length } };
      });
    },
  };
}

interface CreateDocumentInput {
  path: string;
  content?: string;
  sheets?: NewSheet[];
  overwrite?: boolean;
}

function createDocumentTool(): ToolDef<CreateDocumentInput> {
  return {
    name: "create_document",
    label: "create_document",
    description:
      "Create a Word (.docx) document from Markdown (`content`: headings, paragraphs, bulleted and numbered lists, tables, quotes, code blocks, "
      + "**bold**, *italic*, links; a line \\pagebreak starts a new page), or an Excel (.xlsx) workbook from rows (`sheets`; values as typed into Excel, "
      + "\"=…\" for formulas; header: true makes the first row bold and keeps it in view). "
      + "To change an existing document use edit_document or edit_spreadsheet, which keep its formatting; replacing one needs overwrite: true.",
    promptSnippet: "Create Word documents from Markdown and Excel workbooks from rows",
    parameters: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", description: "Path of the new .docx or .xlsx file" },
        content: { type: "string", description: ".docx: the document as Markdown" },
        sheets: {
          type: "array",
          description: ".xlsx: the sheets",
          items: {
            type: "object",
            required: ["rows"],
            properties: {
              name: { type: "string", description: "Sheet name (up to 31 characters)" },
              rows: { type: "array", items: { type: "array", items: { type: "string" } }, description: "Rows of values, from column A" },
              header: { type: "boolean", description: "Bold the first row and freeze it" },
            },
          },
        },
        overwrite: { type: "boolean", description: "Replace the file if it exists" },
      },
    },
    access: "write",
    approval: "review",
    paths: (args) => [{ path: args.path ?? ".", mode: "write" }],

    async execute(_toolCallId, args, ctx) {
      const file = resolveToCwd(args.path, ctx.cwd);
      const wanted = documentFormat(file);
      if (wanted === "pptx" || wanted === "pdf") throw new Error(`Creating ${FORMAT_NAMES[wanted]} files is not supported; create a .docx or .xlsx file.`);
      const format = formatOf(file, args.path, ["docx", "xlsx"]);
      let data: Buffer;
      if (format === "docx") {
        if (typeof args.content !== "string") throw new Error("`content` (the document as Markdown) is required for a .docx file.");
        data = createDocx(args.content);
      } else {
        if (!Array.isArray(args.sheets) || !args.sheets.length) throw new Error("`sheets` (each with `rows`) is required for a .xlsx file.");
        data = createXlsx(args.sheets);
      }
      return withFileMutationQueue(file, async () => {
        throwIfAborted(ctx.signal);
        const exists = await stat(file).then(() => true, () => false);
        if (exists && !args.overwrite) {
          throw new Error(`${args.path} already exists. Change it with ${format === "docx" ? "edit_document" : "edit_spreadsheet"} (which keeps its formatting), or set overwrite: true to replace it.`);
        }
        ctx.checkPath?.(file, "write");
        await mkdir(path.dirname(file), { recursive: true });
        throwIfAborted(ctx.signal);
        ctx.checkPath?.(file, "write");
        await saveDocument(file, data);
        return { content: [{ type: "text", text: `Created ${args.path} (${formatSize(data.length)}).` }], details: { format } };
      });
    },
  };
}

export function createDocumentTools(): ToolDef[] {
  return [readDocumentTool(), editDocumentTool(), editSpreadsheetTool(), createDocumentTool()];
}

export function documentsModule(context: ModuleContext): CapySparkModule {
  const tools = createDocumentTools();
  const enabled = new Set(selectTools(tools, context.config.tools).map((tool) => tool.name));
  return {
    name: "documents",
    tools: () => tools,
    async beforeToolCall(call) {
      const file = typeof call.args.path === "string" ? call.args.path : "";
      if (!file || (call.tool.name !== "read" && call.tool.name !== "write")) return undefined;
      const format = documentFormat(file);
      if (!format) return undefined;
      const name = FORMAT_NAMES[format];
      if (call.tool.name === "read" && enabled.has("read_document")) {
        return { block: true, reason: `${file} is a ${name} file, which read shows as compressed bytes. Use read_document instead.` };
      }
      if (call.tool.name === "write" && (format === "docx" || format === "xlsx") && enabled.has("create_document")) {
        return {
          block: true,
          reason: `Writing text into ${file} would make a broken ${name} file. Use create_document for a new document, or ${format === "docx" ? "edit_document" : "edit_spreadsheet"} to change one.`,
        };
      }
      return undefined;
    },
  };
}

