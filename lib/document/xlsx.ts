/**
 * Excel workbooks (.xlsx): sheets as Markdown tables with row numbers and
 * column letters, cell edits that keep each cell's formatting, appended
 * rows, and new workbooks.
 *
 * New text goes in as inline strings (the shared string table is only
 * read); formulas are written without a cached value and the workbook is
 * marked to recalculate when it is opened.
 */
import type { Change, View } from "./docx";
import { OfficePackage, prefixFor, REL_NS } from "./package";
import { attr, childElements, descendants, el, escapeAttr, escapeText, firstChild, insertAfter, removeNode, setAttr, textContent, xmlSafe, XML_DECLARATION, type XmlElement } from "./xml";

export type CellValue = string | number | boolean | null;

const MAX_COLUMN = 16384;
const MAX_ROW = 1048576;

export function columnName(index: number): string {
  let name = "";
  for (let n = index; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}

export function columnIndex(name: string): number {
  let index = 0;
  for (const char of name.toUpperCase()) index = index * 26 + char.charCodeAt(0) - 64;
  return index;
}

export function parseRef(ref: string): { row: number; column: number } | null {
  const match = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})$/.exec(ref.trim());
  if (!match) return null;
  const column = columnIndex(match[1]);
  const row = Number(match[2]);
  if (column < 1 || column > MAX_COLUMN || row < 1 || row > MAX_ROW) return null;
  return { row, column };
}

const refOf = (row: number, column: number) => `${columnName(column)}${row}`;

export type Input =
  | { kind: "empty" }
  | { kind: "number"; value: number }
  | { kind: "boolean"; value: boolean }
  | { kind: "formula"; value: string }
  | { kind: "text"; value: string };

const NUMBER = /^[-+]?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][-+]?\d{1,3})?$/;

/**
 * A value as Excel reads what is typed into a cell: "" clears it, "=…" is a
 * formula, "'…" is text as written, numbers and TRUE/FALSE are themselves.
 * Numbers with leading zeros or more than 15 digits (phone and ID numbers)
 * stay text, where Excel would lose them.
 */
export function interpretInput(value: CellValue | undefined): Input {
  if (value === null || value === undefined) return { kind: "empty" };
  if (typeof value === "number") return Number.isFinite(value) ? { kind: "number", value } : { kind: "text", value: String(value) };
  if (typeof value === "boolean") return { kind: "boolean", value };
  const text = String(value);
  if (text === "") return { kind: "empty" };
  if (text.length > 1 && text.startsWith("=")) return { kind: "formula", value: text.slice(1) };
  if (text.startsWith("'")) return { kind: "text", value: text.slice(1) };
  if (/^(true|false)$/i.test(text)) return { kind: "boolean", value: text.toLowerCase() === "true" };
  if (NUMBER.test(text) && text.replace(/[-+.]|[eE].*$/g, "").length <= 15) return { kind: "number", value: Number(text) };
  return { kind: "text", value: text };
}

// --- dates -------------------------------------------------------------------------------

const DATE_FORMAT_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);

function isDateFormat(code: string): boolean {
  const plain = code.replace(/"[^"]*"/g, "").replace(/\\./g, "").replace(/\[(?!h\]|m\]|s\])[^\]]*\]/gi, "");
  if (/^general$/i.test(plain.trim())) return false;
  return /[dmyhs]/i.test(plain) && !/[0#?]/.test(plain.replace(/[dmyhs]+/gi, ""));
}

function fromSerial(serial: number, date1904: boolean): string {
  const base = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  // 1900-based serials before March 1900 count Excel's nonexistent 29 Feb 1900.
  const days = !date1904 && serial < 61 ? serial + 1 : serial;
  const date = new Date(base + Math.round(days * 86400000));
  const iso = date.toISOString();
  const time = iso.slice(11, 19).replace(/:00$/, "");
  if (serial < 1 && serial >= 0) return time;
  return serial % 1 === 0 ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${time}`;
}

function toSerial(text: string, date1904: boolean): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(text.trim());
  if (!match) return null;
  const [, y, m, d, hh = "0", mm = "0", ss = "0"] = match;
  const time = Date.UTC(Number(y), Number(m) - 1, Number(d), Number(hh), Number(mm), Number(ss));
  if (Number.isNaN(time)) return null;
  const base = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  const serial = (time - base) / 86400000;
  return !date1904 && serial < 61 ? serial - 1 : serial;
}

// --- the workbook -----------------------------------------------------------------------

interface Sheet {
  name: string;
  part: string;
  hidden: boolean;
}

type SharedFormulas = Map<string, { formula: string; row: number; column: number }>;

class Workbook {
  readonly pkg: OfficePackage;
  readonly main: string;
  readonly x: string;
  readonly sheets: Sheet[];
  readonly date1904: boolean;
  private strings: string[] | null = null;
  private dateStyles: Set<number> | null = null;

  constructor(buffer: Buffer) {
    this.pkg = OfficePackage.open(buffer);
    const main = this.pkg.mainPart();
    if (!main || !this.pkg.has(main)) throw new Error("Not an Excel workbook (no main part).");
    this.main = main;
    const root = this.pkg.xml(main).root;
    if (!/(^|:)workbook$/.test(root.name)) throw new Error("Not an Excel workbook.");
    this.x = prefixFor(root, "spreadsheetml", root.name.includes(":") ? root.name.slice(0, root.name.indexOf(":") + 1) : "");
    const properties = firstChild(root, `${this.x}workbookPr`);
    this.date1904 = ["1", "true"].includes(properties ? attr(properties, "date1904") ?? "" : "");
    const rels = new Map(this.pkg.rels(main).map((rel) => [rel.id, rel]));
    const list = firstChild(root, `${this.x}sheets`);
    this.sheets = (list ? childElements(list, `${this.x}sheet`) : []).flatMap((item) => {
      const id = item.attrs.find(([name]) => name.endsWith(":id"))?.[1];
      const rel = id ? rels.get(id) : undefined;
      if (!rel || rel.external || rel.kind !== "worksheet") return []; // chart sheets and macro sheets have no cells
      const part = OfficePackage.resolve(main, rel.target);
      if (!this.pkg.has(part)) return [];
      return [{ name: attr(item, "name") ?? part, part, hidden: (attr(item, "state") ?? "visible") !== "visible" }];
    });
  }

  sheet(name?: string): Sheet {
    if (!this.sheets.length) throw new Error("The workbook has no worksheets.");
    if (name === undefined || name === "") return this.sheets[0];
    const found = this.sheets.find((sheet) => sheet.name === name) ?? this.sheets.find((sheet) => sheet.name.toLowerCase() === name.toLowerCase());
    if (!found) throw new Error(`No sheet named "${name}". Sheets: ${this.sheets.map((sheet) => `"${sheet.name}"`).join(", ")}.`);
    return found;
  }

  sharedStrings(): string[] {
    if (this.strings) return this.strings;
    const part = this.pkg.related(this.main, "sharedStrings").find((candidate) => this.pkg.has(candidate));
    const root = part ? this.pkg.xml(part).root : undefined;
    this.strings = root ? childElements(root, `${this.x}si`).map((item) => this.richText(item)) : [];
    return this.strings;
  }

  /** The text of a shared or inline string (runs joined, phonetic guides left out). */
  richText(item: XmlElement): string {
    return descendants(item, `${this.x}t`, (child) => child.name === `${this.x}rPh`).map(textContent).join("");
  }

  /** Cell style indexes whose number format is a date or time. */
  isDateStyle(index: number): boolean {
    if (!this.dateStyles) {
      this.dateStyles = new Set();
      const part = this.pkg.related(this.main, "styles").find((candidate) => this.pkg.has(candidate));
      const root = part ? this.pkg.xml(part).root : undefined;
      if (root) {
        const custom = new Map<number, string>();
        const formats = firstChild(root, `${this.x}numFmts`);
        for (const format of formats ? childElements(formats, `${this.x}numFmt`) : []) {
          custom.set(Number(attr(format, "numFmtId")), attr(format, "formatCode") ?? "");
        }
        const xfs = firstChild(root, `${this.x}cellXfs`);
        (xfs ? childElements(xfs, `${this.x}xf`) : []).forEach((xf, position) => {
          const id = Number(attr(xf, "numFmtId") ?? 0);
          if (DATE_FORMAT_IDS.has(id) || (custom.has(id) && isDateFormat(custom.get(id)!))) this.dateStyles!.add(position);
        });
      }
    }
    return this.dateStyles.has(index);
  }

  sheetData(sheet: Sheet): XmlElement {
    const data = firstChild(this.pkg.xml(sheet.part).root, `${this.x}sheetData`);
    if (!data) throw new Error(`Sheet "${sheet.name}" has no cell data.`);
    return data;
  }

  /** The shared formulas of a sheet by index: their text and the cell they are written for. */
  sharedFormulas(sheet: Sheet): SharedFormulas {
    const shared: SharedFormulas = new Map();
    for (const f of descendants(this.sheetData(sheet), `${this.x}f`)) {
      const index = attr(f, "si");
      if (attr(f, "t") !== "shared" || index === undefined || !attr(f, "ref") || !textContent(f)) continue;
      const ref = attr(f, "ref")!.split(":")[0];
      const at = parseRef(ref);
      if (at) shared.set(index, { formula: textContent(f), ...at });
    }
    return shared;
  }

  /** What a cell shows: its value (dates as dates), and its formula if it has one. */
  cellValue(cell: XmlElement, shared?: SharedFormulas): { value: string; formula?: string } {
    const x = this.x;
    const type = attr(cell, "t") ?? "n";
    const v = firstChild(cell, `${x}v`);
    const raw = v ? textContent(v) : "";
    const f = firstChild(cell, `${x}f`);
    let formula = f && textContent(f) ? textContent(f) : undefined;
    if (f && !formula && shared && attr(f, "t") === "shared") {
      // A cell sharing another cell's formula: that formula, moved here.
      const head = shared.get(attr(f, "si") ?? "");
      const at = parseRef(attr(cell, "r") ?? "");
      if (head && at) formula = shiftFormula(head.formula, at.row - head.row, at.column - head.column);
    }
    let value: string;
    switch (type) {
      case "s":
        value = this.sharedStrings()[Number(raw)] ?? "";
        break;
      case "inlineStr": {
        const inline = firstChild(cell, `${x}is`);
        value = inline ? this.richText(inline) : "";
        break;
      }
      case "b":
        value = raw === "1" ? "TRUE" : raw === "0" ? "FALSE" : raw;
        break;
      case "str":
      case "e":
      case "d":
        value = raw;
        break;
      default: {
        const number = Number(raw);
        const style = Number(attr(cell, "s") ?? 0);
        // The shortest form of the stored double (8.1999999999999993 is 8.2).
        value = raw === "" || !Number.isFinite(number) ? raw : this.isDateStyle(style) ? fromSerial(number, this.date1904) : String(number);
      }
    }
    return { value, formula };
  }

  /** Cells by row: row number → column → cell element. */
  grid(sheet: Sheet): Map<number, Map<number, XmlElement>> {
    const grid = new Map<number, Map<number, XmlElement>>();
    let rowNumber = 0;
    for (const row of childElements(this.sheetData(sheet), `${this.x}row`)) {
      rowNumber = Number(attr(row, "r") ?? rowNumber + 1);
      let column = 0;
      const cells = new Map<number, XmlElement>();
      for (const cell of childElements(row, `${this.x}c`)) {
        const ref = attr(cell, "r");
        column = ref ? parseRef(ref)?.column ?? column + 1 : column + 1;
        cells.set(column, cell);
      }
      grid.set(rowNumber, cells);
    }
    return grid;
  }

  merged(sheet: Sheet): string[] {
    const root = this.pkg.xml(sheet.part).root;
    const merges = firstChild(root, `${this.x}mergeCells`);
    return merges ? childElements(merges, `${this.x}mergeCell`).map((item) => attr(item, "ref") ?? "").filter(Boolean) : [];
  }
}

const cellText = (text: string) => text.replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>");

function shown(book: Workbook, cell: XmlElement, shared: SharedFormulas): string {
  const { value, formula } = book.cellValue(cell, shared);
  return formula ? `=${formula}${value !== "" ? ` → ${value}` : ""}` : value;
}

export interface SheetViewOptions {
  sheet?: string;
  /** First row number to show. */
  offset?: number;
  /** How many rows (with content) to show per sheet. */
  limit?: number;
}

const MAX_COLUMNS_SHOWN = 60;

/** Sheets for an agent: Markdown tables with row numbers and column letters, formulas with their values. */
export function xlsxView(buffer: Buffer, options: SheetViewOptions = {}): View {
  const book = new Workbook(buffer);
  const sheets = options.sheet !== undefined && options.sheet !== "" ? [book.sheet(options.sheet)] : book.sheets;
  const limit = Math.max(1, options.limit ?? 200);
  const offset = Math.max(1, options.offset ?? 1);
  const lines = [
    `Excel workbook: ${book.sheets.length} sheets (${book.sheets.map((sheet) => `"${sheet.name}"${sheet.hidden ? " (hidden)" : ""}`).join(", ")}).`,
    "Cells are addressed as in Excel (B3). A formula is shown as `=FORMULA → its last computed value`.",
  ];
  const more: string[] = [];
  for (const sheet of sheets) {
    const grid = book.grid(sheet);
    const shared = book.sharedFormulas(sheet);
    const filled = [...grid.entries()]
      .map(([row, cells]) => [row, [...cells.entries()].filter(([, cell]) => shown(book, cell, shared) !== "")] as const)
      .filter(([, cells]) => cells.length)
      .sort((a, b) => a[0] - b[0]);
    lines.push("");
    if (!filled.length) {
      lines.push(`## Sheet "${sheet.name}" (empty)`);
      continue;
    }
    const rows = filled.filter(([row]) => row >= offset).slice(0, limit);
    const maxColumn = Math.max(...filled.flatMap(([, cells]) => cells.map(([column]) => column)));
    const minColumn = Math.min(...filled.flatMap(([, cells]) => cells.map(([column]) => column)));
    const lastColumn = Math.min(maxColumn, minColumn + MAX_COLUMNS_SHOWN - 1);
    const range = `${refOf(filled[0][0], minColumn)}:${refOf(filled.at(-1)![0], maxColumn)}`;
    const shownRange = rows.length ? `rows ${rows[0][0]}–${rows.at(-1)![0]} shown` : `no rows from ${offset} on`;
    lines.push(`## Sheet "${sheet.name}" (${range}, ${filled.length} rows with content; ${shownRange})`);
    if (rows.length) {
      const columns = Array.from({ length: lastColumn - minColumn + 1 }, (_, index) => minColumn + index);
      lines.push(`| | ${columns.map(columnName).join(" | ")} |`, `|---|${columns.map(() => "---").join("|")}|`);
      for (const [row, cells] of rows) {
        const byColumn = new Map(cells);
        lines.push(`| ${row} | ${columns.map((column) => {
          const cell = byColumn.get(column);
          return cell ? cellText(shown(book, cell, shared)) : "";
        }).join(" | ")} |`);
      }
    }
    if (maxColumn > lastColumn) lines.push(`(Columns after ${columnName(lastColumn)} are not shown.)`);
    const merged = book.merged(sheet);
    if (merged.length) lines.push(`Merged cells: ${merged.slice(0, 50).join(", ")}${merged.length > 50 ? ", …" : ""}`);
    const next = filled.find(([row]) => row > (rows.at(-1)?.[0] ?? Infinity));
    if (next) more.push(`sheet: "${sheet.name}", offset: ${next[0]}`);
  }
  return { text: lines.join("\n"), more: more.length ? `More rows: read_document with ${more.join("; or ")}.` : undefined };
}

/** The workbook as Markdown tables for the file panel (the first 500 rows of each sheet). */
export function xlsxMarkdown(buffer: Buffer): string {
  const book = new Workbook(buffer);
  return book.sheets.map((sheet) => {
    const grid = book.grid(sheet);
    const shared = book.sharedFormulas(sheet);
    // The value; a formula not calculated yet (written by an agent) shows itself.
    const display = (cell: XmlElement) => {
      const { value, formula } = book.cellValue(cell, shared);
      return value !== "" ? value : formula ? `=${formula}` : "";
    };
    const rows = [...grid.entries()].filter(([, cells]) => [...cells.values()].some((cell) => display(cell) !== "")).sort((a, b) => a[0] - b[0]);
    if (!rows.length) return `### ${sheet.name}\n\n（空）`;
    const columns = rows.flatMap(([, cells]) => [...cells.keys()]);
    const first = Math.min(...columns);
    const last = Math.min(Math.max(...columns), first + MAX_COLUMNS_SHOWN - 1);
    const range = Array.from({ length: last - first + 1 }, (_, index) => first + index);
    const lines = [`### ${sheet.name}`, "", `| | ${range.map(columnName).join(" | ")} |`, `|---|${range.map(() => "---").join("|")}|`];
    for (const [row, cells] of rows.slice(0, 500)) {
      lines.push(`| ${row} | ${range.map((column) => {
        const cell = cells.get(column);
        return cell ? cellText(display(cell)).replace(/([\\`*_[\]<>#~])/g, "\\$1") : "";
      }).join(" | ")} |`);
    }
    if (rows.length > 500) lines.push("", `（共 ${rows.length} 行，只显示前 500 行。）`);
    return lines.join("\n");
  }).join("\n\n");
}

// --- editing ------------------------------------------------------------------------------

/** A formula moved by (rows, columns): relative references shift, absolute ($) ones stay. */
export function shiftFormula(formula: string, rows: number, columns: number): string {
  let out = "";
  let i = 0;
  while (i < formula.length) {
    const char = formula[i];
    if (char === '"') {
      const end = formula.indexOf('"', i + 1);
      let close = end;
      while (close >= 0 && formula[close + 1] === '"') close = formula.indexOf('"', close + 2);
      const stop = close < 0 ? formula.length : close + 1;
      out += formula.slice(i, stop);
      i = stop;
      continue;
    }
    if (char === "'" || char === "[") {
      const closer = char === "'" ? "'" : "]";
      const end = formula.indexOf(closer, i + 1);
      const stop = end < 0 ? formula.length : end + 1;
      out += formula.slice(i, stop);
      i = stop;
      continue;
    }
    const match = /^(\$?)([A-Z]{1,3})(\$?)(\d{1,7})(?![A-Za-z0-9_(.])/.exec(formula.slice(i));
    const before = i > 0 ? formula[i - 1] : "";
    if (match && !/[A-Za-z0-9_.]/.test(before)) {
      const [whole, absColumn, letters, absRow, digits] = match;
      const column = absColumn ? columnIndex(letters) : columnIndex(letters) + columns;
      const row = absRow ? Number(digits) : Number(digits) + rows;
      out += column >= 1 && row >= 1 ? `${absColumn}${columnName(column)}${absRow}${row}` : "#REF!";
      i += whole.length;
      continue;
    }
    out += char;
    i++;
  }
  return out;
}

export interface SheetEdit {
  sheet?: string;
  /** Cells to set, as typed into Excel (interpretInput): a value, "=FORMULA", or ""/null to clear. */
  cells?: { cell: string; value: CellValue }[];
  /** Rows added after the last row with content, from column A. */
  appendRows?: CellValue[][];
}

function display(value: CellValue): string {
  return value === null || value === "" ? "(empty)" : typeof value === "string" ? value : String(value);
}

export function editXlsx(buffer: Buffer, edit: SheetEdit): { buffer: Buffer; changes: Change[] } {
  const book = new Workbook(buffer);
  const x = book.x;
  const sheet = book.sheet(edit.sheet);
  const data = book.sheetData(sheet);
  const changes: Change[] = [];

  const rowElement = (number: number): XmlElement => {
    const rows = childElements(data, `${x}row`);
    let previous: XmlElement | undefined;
    for (const row of rows) {
      const r = Number(attr(row, "r"));
      if (r === number) {
        setAttr(row, "spans", undefined);
        return row;
      }
      if (r > number) break;
      previous = row;
    }
    const created = el(`${x}row`, { r: number });
    if (previous) insertAfter(data, previous, created);
    else data.children.unshift(created);
    return created;
  };
  const cellElement = (row: XmlElement, rowNumber: number, column: number): XmlElement => {
    const ref = refOf(rowNumber, column);
    let previous: XmlElement | undefined;
    for (const cell of childElements(row, `${x}c`)) {
      const at = parseRef(attr(cell, "r") ?? "")?.column ?? 0;
      if (at === column) return cell;
      if (at > column) break;
      previous = cell;
    }
    const created = el(`${x}c`, { r: ref });
    if (previous) insertAfter(row, previous, created);
    else {
      const extension = row.children.findIndex((child) => child.type === "element" && child.name !== `${x}c`);
      row.children.splice(extension < 0 ? row.children.length : extension, 0, created);
    }
    return created;
  };

  /** Before overwriting the head of a shared formula, give the cells that share it their own formulas. */
  const unshare = (cell: XmlElement, rowNumber: number, column: number) => {
    const f = firstChild(cell, `${x}f`);
    if (!f || attr(f, "t") !== "shared" || !attr(f, "ref")) return;
    const index = attr(f, "si");
    const formula = textContent(f);
    for (const row of childElements(data, `${x}row`)) {
      for (const other of childElements(row, `${x}c`)) {
        if (other === cell) continue;
        const shared = firstChild(other, `${x}f`);
        if (!shared || attr(shared, "t") !== "shared" || attr(shared, "si") !== index) continue;
        const at = parseRef(attr(other, "r") ?? "");
        if (!at) continue;
        shared.attrs = [];
        shared.children = [{ type: "text", text: shiftFormula(formula, at.row - rowNumber, at.column - column) }];
      }
    }
  };

  const setCell = (ref: string, value: CellValue, record = true) => {
    const at = parseRef(ref);
    if (!at) throw new Error(`"${ref}" is not a cell reference (like B3).`);
    if (value !== null && !["string", "number", "boolean"].includes(typeof value)) throw new Error(`The value for ${ref} must be text, a number, true/false or null.`);
    const input = interpretInput(value);
    const row = rowElement(at.row);
    const cell = cellElement(row, at.row, at.column);
    const before = book.cellValue(cell);
    unshare(cell, at.row, at.column);
    const style = attr(cell, "s");
    const keep = cell.children.filter((child) => child.type === "element" && ![`${x}f`, `${x}v`, `${x}is`].includes(child.name));
    setAttr(cell, "t", undefined);
    let content: XmlElement[] = [];
    if (input.kind === "number") content = [el(`${x}v`, {}, [String(input.value)])];
    else if (input.kind === "boolean") {
      setAttr(cell, "t", "b");
      content = [el(`${x}v`, {}, [input.value ? "1" : "0"])];
    } else if (input.kind === "formula") {
      content = [el(`${x}f`, {}, [xmlSafe(input.value)])];
    } else if (input.kind === "text") {
      // A date typed into a date-formatted cell stays a date.
      const serial = style !== undefined && book.isDateStyle(Number(style)) ? toSerial(input.value, book.date1904) : null;
      if (serial !== null) content = [el(`${x}v`, {}, [String(serial)])];
      else {
        setAttr(cell, "t", "inlineStr");
        content = [el(`${x}is`, {}, [el(`${x}t`, /^\s|\s$/.test(input.value) ? { "xml:space": "preserve" } : {}, [xmlSafe(input.value)])])];
      }
    }
    cell.children = [...content, ...keep];
    if (input.kind === "empty" && style === undefined && !keep.length) removeNode(row, cell);
    if (record) {
      const old = before.formula ? `=${before.formula}` : before.value || "(empty)";
      changes.push({ where: sheet.name, before: `${ref}: ${old}`, after: `${ref}: ${display(value)}` });
    }
  };

  for (const item of edit.cells ?? []) {
    if (!item || typeof item.cell !== "string") throw new Error("Each cell edit needs `cell` (like B3) and `value`.");
    setCell(item.cell, item.value === undefined ? null : item.value);
  }

  if (edit.appendRows?.length) {
    const grid = book.grid(sheet);
    let last = 0;
    for (const [row, cells] of grid) if ([...cells.values()].some((cell) => book.cellValue(cell).value !== "" || firstChild(cell, `${x}f`))) last = Math.max(last, row);
    const template = grid.get(last);
    edit.appendRows.forEach((values, index) => {
      if (!Array.isArray(values)) throw new Error("append_rows must be a list of rows, each a list of values.");
      const rowNumber = last + 1 + index;
      values.forEach((value, column) => {
        if (value === null || value === undefined || value === "") return;
        // Formatted like the cell above it (number formats, fonts, borders).
        const style = template?.get(column + 1) && attr(template.get(column + 1)!, "s");
        const cell = cellElement(rowElement(rowNumber), rowNumber, column + 1);
        if (style && attr(cell, "s") === undefined) cell.attrs.splice(1, 0, ["s", style]);
        setCell(refOf(rowNumber, column + 1), value, false);
      });
      changes.push({ where: sheet.name, before: "", after: `row ${rowNumber}: ${values.map((value) => display(value ?? null)).join(" | ")}` });
    });
  }

  // The used range, for the sheet's dimension.
  const root = book.pkg.xml(sheet.part).root;
  const dimension = firstChild(root, `${x}dimension`);
  if (dimension) {
    let minRow = Infinity, maxRow = 0, minColumn = Infinity, maxColumn = 0;
    for (const [row, cells] of book.grid(sheet)) {
      for (const column of cells.keys()) {
        minRow = Math.min(minRow, row);
        maxRow = Math.max(maxRow, row);
        minColumn = Math.min(minColumn, column);
        maxColumn = Math.max(maxColumn, column);
      }
    }
    setAttr(dimension, "ref", maxRow ? (minRow === maxRow && minColumn === maxColumn ? refOf(minRow, minColumn) : `${refOf(minRow, minColumn)}:${refOf(maxRow, maxColumn)}`) : "A1");
  }
  book.pkg.touch(sheet.part);
  recalculateOnOpen(book);
  return { buffer: book.pkg.save(), changes };
}

/** Workbook elements in schema order up to calcPr, which must come after them. */
const BEFORE_CALC = ["fileVersion", "fileSharing", "workbookPr", "workbookProtection", "bookViews", "sheets", "functionGroups", "externalReferences", "definedNames"];

/**
 * Formulas changed: drop the calculation chain (Excel rebuilds it; a stale one makes it
 * "repair" the file) and ask for a full recalculation when the workbook is opened.
 */
function recalculateOnOpen(book: Workbook) {
  const { pkg, main, x } = book;
  for (const part of pkg.related(main, "calcChain")) {
    pkg.remove(part);
    pkg.setOverride(part, null);
  }
  pkg.removeRels(main, (rel) => rel.kind === "calcChain");
  const root = pkg.xml(main).root;
  let calc = firstChild(root, `${x}calcPr`);
  if (!calc) {
    calc = el(`${x}calcPr`, { calcId: "191029" });
    const before = root.children.filter((child): child is XmlElement => child.type === "element" && BEFORE_CALC.includes(child.name.slice(x.length))).at(-1);
    if (before) insertAfter(root, before, calc);
    else root.children.unshift(calc);
  }
  setAttr(calc, "fullCalcOnLoad", "1");
  pkg.touch(main);
}

// --- creating -----------------------------------------------------------------------------

export interface NewSheet {
  name?: string;
  rows: CellValue[][];
  /** Bold the first row and keep it in view while scrolling. */
  header?: boolean;
}

const INVALID_SHEET_CHARS = /[[\]:*?/\\]/g;

function cellXml(ref: string, value: CellValue, style: number): string {
  const s = style ? ` s="${style}"` : "";
  const input = interpretInput(value);
  switch (input.kind) {
    case "empty":
      return style ? `<c r="${ref}"${s}/>` : "";
    case "number":
      return `<c r="${ref}"${s}><v>${input.value}</v></c>`;
    case "boolean":
      return `<c r="${ref}"${s} t="b"><v>${input.value ? 1 : 0}</v></c>`;
    case "formula":
      return `<c r="${ref}"${s}><f>${escapeText(xmlSafe(input.value))}</f></c>`;
    case "text": {
      const space = /^\s|\s$/.test(input.value) ? ' xml:space="preserve"' : "";
      return `<c r="${ref}"${s} t="inlineStr"><is><t${space}>${escapeText(xmlSafe(input.value))}</t></is></c>`;
    }
  }
}

/** Characters as wide as two Latin ones count twice for the column width. */
function textWidth(value: CellValue): number {
  const text = value === null ? "" : String(value);
  if (text.startsWith("=")) return 10;
  let width = 0;
  for (const char of text.split("\n")[0]) width += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(char) ? 2 : 1;
  return width;
}

/** A new workbook with one or more sheets of values. */
export function createXlsx(sheets: NewSheet[], now = new Date()): Buffer {
  if (!sheets.length) throw new Error("Give at least one sheet.");
  const names = new Set<string>();
  const named = sheets.map((sheet, index) => {
    let name = (sheet.name ?? "").replace(INVALID_SHEET_CHARS, "_").replace(/^'|'$/g, "").trim().slice(0, 31) || `Sheet${index + 1}`;
    for (let n = 2; names.has(name.toLowerCase()); n++) name = `${name.slice(0, 28)} (${n})`;
    names.add(name.toLowerCase());
    if (!Array.isArray(sheet.rows) || sheet.rows.some((row) => !Array.isArray(row))) throw new Error(`Sheet "${name}": rows must be a list of rows, each a list of values.`);
    return { ...sheet, name };
  });

  const sheetXml = (sheet: NewSheet) => {
    const columns = Math.max(0, ...sheet.rows.map((row) => row.length));
    const widths = Array.from({ length: columns }, (_, column) => Math.min(60, Math.max(8, ...sheet.rows.map((row) => textWidth(row[column] ?? null) + 2))));
    const rows = sheet.rows.map((row, index) => {
      const style = sheet.header && index === 0 ? 1 : 0;
      const cells = row.map((value, column) => cellXml(refOf(index + 1, column + 1), value ?? null, style)).join("");
      return cells ? `<row r="${index + 1}">${cells}</row>` : "";
    }).join("");
    const last = sheet.rows.length && columns ? `A1:${refOf(sheet.rows.length, columns)}` : "A1";
    const view = sheet.header && sheet.rows.length > 1
      ? '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews>'
      : '<sheetViews><sheetView workbookViewId="0"/></sheetViews>';
    const cols = columns ? `<cols>${widths.map((width, column) => `<col min="${column + 1}" max="${column + 1}" width="${width}" customWidth="1"/>`).join("")}</cols>` : "";
    return `${XML_DECLARATION}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${REL_NS}">`
      + `<dimension ref="${last}"/>${view}<sheetFormatPr defaultRowHeight="15"/>${cols}<sheetData>${rows}</sheetData>`
      + '<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/></worksheet>';
  };

  const sheetml = "application/vnd.openxmlformats-officedocument.spreadsheetml";
  const pkg = OfficePackage.empty();
  const put = (part: string, text: string) => pkg.setBytes(part, Buffer.from(text, "utf8"));
  const stamp = now.toISOString().replace(/\.\d+Z$/, "Z");
  put("[Content_Types].xml", `${XML_DECLARATION}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>'
    + `<Override PartName="/xl/workbook.xml" ContentType="${sheetml}.sheet.main+xml"/>`
    + named.map((_, index) => `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="${sheetml}.worksheet+xml"/>`).join("")
    + `<Override PartName="/xl/styles.xml" ContentType="${sheetml}.styles+xml"/>`
    + '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>');
  put("_rels/.rels", `${XML_DECLARATION}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
    + `<Relationship Id="rId1" Type="${REL_NS}/officeDocument" Target="xl/workbook.xml"/>`
    + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>');
  put("docProps/core.xml", `${XML_DECLARATION}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">`
    + `<dcterms:created xsi:type="dcterms:W3CDTF">${stamp}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${stamp}</dcterms:modified></cp:coreProperties>`);
  put("xl/workbook.xml", `${XML_DECLARATION}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${REL_NS}">`
    + '<bookViews><workbookView xWindow="0" yWindow="0" windowWidth="28800" windowHeight="16000"/></bookViews><sheets>'
    + named.map((sheet, index) => `<sheet name="${escapeAttr(sheet.name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join("")
    + '</sheets><calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>');
  put("xl/_rels/workbook.xml.rels", `${XML_DECLARATION}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
    + named.map((_, index) => `<Relationship Id="rId${index + 1}" Type="${REL_NS}/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join("")
    + `<Relationship Id="rId${named.length + 1}" Type="${REL_NS}/styles" Target="styles.xml"/></Relationships>`);
  put("xl/styles.xml", `${XML_DECLARATION}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">`
    + '<fonts count="2"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts>'
    + '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
    + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
    + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    + '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>'
    + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>');
  named.forEach((sheet, index) => put(`xl/worksheets/sheet${index + 1}.xml`, sheetXml(sheet)));
  return pkg.save();
}
