/**
 * Office documents and PDFs for CapySpark's document tools and the file
 * panel's preview (docs in CLAUDE.md, "Documents"). Dependency-free: only
 * Node built-ins, so CapySpark's processes and the server share it.
 */
import path from "node:path";

import { createDocx, docxMarkdown, docxView, editDocx, type Change, type TextEdit, type View, type ViewOptions } from "./docx";
import { editPptx, pptxMarkdown, pptxView } from "./pptx";
import { createXlsx, editXlsx, xlsxMarkdown, xlsxView, type CellValue, type NewSheet, type SheetEdit } from "./xlsx";

export type { Change, TextEdit, View, CellValue, NewSheet, SheetEdit };
export { createDocx, createXlsx, editXlsx };

export type DocumentFormat = "docx" | "xlsx" | "pptx" | "pdf";

const FORMATS: Record<string, DocumentFormat> = {
  ".docx": "docx", ".docm": "docx", ".dotx": "docx", ".dotm": "docx",
  ".xlsx": "xlsx", ".xlsm": "xlsx", ".xltx": "xlsx", ".xltm": "xlsx",
  ".pptx": "pptx", ".pptm": "pptx", ".potx": "pptx", ".potm": "pptx",
  ".pdf": "pdf",
};

/** Older or other office formats, and what to convert them to. */
const CONVERTIBLE: Record<string, DocumentFormat> = {
  ".doc": "docx", ".rtf": "docx", ".odt": "docx", ".wps": "docx",
  ".xls": "xlsx", ".ods": "xlsx", ".et": "xlsx",
  ".ppt": "pptx", ".odp": "pptx", ".dps": "pptx",
};

/** The largest document the tools open (the file panel takes uploads up to 25 MiB). */
export const DOCUMENT_SIZE_LIMIT = 50 * 1024 * 1024;

export const FORMAT_NAMES: Record<DocumentFormat, string> = { docx: "Word", xlsx: "Excel", pptx: "PowerPoint", pdf: "PDF" };

export function documentFormat(file: string): DocumentFormat | null {
  return FORMATS[path.extname(file).toLowerCase()] ?? null;
}

/** For a .doc, .xls, .odt, …: how to get a format the tools read. */
export function conversionHint(file: string): string | null {
  const extension = path.extname(file).toLowerCase();
  const target = CONVERTIBLE[extension];
  if (!target) return null;
  return `${extension} files can't be read or edited directly. If LibreOffice is installed, convert it first: soffice --headless --convert-to ${target} --outdir <folder> "${file}" — then use the .${target} file.`;
}

export interface ReadOptions extends ViewOptions {
  /** Excel: the sheet to show (default: all). */
  sheet?: string;
}

/** The text view agents read (Word, Excel, PowerPoint; PDFs go through pdf.ts). */
export function documentView(format: Exclude<DocumentFormat, "pdf">, buffer: Buffer, options: ReadOptions = {}): View {
  if (format === "docx") return docxView(buffer, options);
  if (format === "pptx") return pptxView(buffer, options);
  return xlsxView(buffer, options);
}

/** Markdown for the file panel's preview. */
export function documentMarkdown(format: Exclude<DocumentFormat, "pdf">, buffer: Buffer): string {
  if (format === "docx") return docxMarkdown(buffer);
  if (format === "pptx") return pptxMarkdown(buffer);
  return xlsxMarkdown(buffer);
}

/** Text edits in a Word document or a presentation. */
export function editDocument(format: "docx" | "pptx", buffer: Buffer, edits: TextEdit[]): { buffer: Buffer; changes: Change[] } {
  return format === "docx" ? editDocx(buffer, edits) : editPptx(buffer, edits);
}
