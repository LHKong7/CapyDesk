/**
 * Word documents (.docx): a numbered text view for agents, a Markdown
 * preview for the file panel, text edits that keep the formatting, and new
 * documents from Markdown.
 */
import { parseMarkdown, type Block, type Inline } from "./markdown";
import { OfficePackage, prefixFor, REL_NS } from "./package";
import { excerpt, findParagraphs, findText, paragraphOf, wordDialect, type Dialect, type Paragraph } from "./paragraphs";
import { attr, childElements, clone, descendants, el, escapeAttr, escapeText, firstChild, insertAfter, insertBefore, parentMap, removeNode, setAttr, xmlSafe, XML_DECLARATION, type XmlElement } from "./xml";

const W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";

export interface Change {
  /** Where: "body", "header", a table, … */
  where: string;
  before: string;
  after: string;
}

/** One edit_document step. `find` is text inside one paragraph. */
export interface TextEdit {
  op: "replace" | "insert_after" | "insert_before" | "delete" | "insert_row_after" | "delete_row";
  find: string;
  /** The replacement (replace) or the new paragraphs, one per line (insert_*). */
  text?: string;
  /** Word: the new paragraphs' style ("Heading 2", "List Paragraph", "标题 2", or a style id). */
  style?: string;
  /** Change every occurrence instead of requiring exactly one. */
  all?: boolean;
  /** insert_row_after: the new row's cell texts. */
  cells?: string[];
}

interface StyleInfo {
  id: string;
  name: string;
  type: string;
  basedOn?: string;
  outline?: number;
  isDefault: boolean;
}

/** A Word package opened for reading or editing. */
class WordDocument {
  readonly pkg: OfficePackage;
  readonly main: string;
  readonly w: string;
  readonly dialect: Dialect;
  private stylesCache: Map<string, StyleInfo> | null = null;

  constructor(buffer: Buffer) {
    this.pkg = OfficePackage.open(buffer);
    const main = this.pkg.mainPart();
    if (!main || !this.pkg.has(main)) throw new Error("Not a Word document (no main document part).");
    this.main = main;
    const root = this.pkg.xml(main).root;
    if (!/(^|:)document$/.test(root.name)) throw new Error("Not a Word document (its main part is not a document).");
    this.w = prefixFor(root, "wordprocessingml", root.name.includes(":") ? root.name.slice(0, root.name.indexOf(":") + 1) : "w:");
    this.dialect = wordDialect(this.w, (name) => this.styleId(name));
  }

  get body(): XmlElement {
    const body = firstChild(this.pkg.xml(this.main).root, `${this.w}body`);
    if (!body) throw new Error("The document has no body.");
    return body;
  }

  /** Header, footer, footnote and endnote parts, with what to call them. */
  extraParts(): { part: string; where: string }[] {
    const parts: { part: string; where: string }[] = [];
    for (const kind of ["header", "footer", "footnotes", "endnotes"]) {
      for (const part of this.pkg.related(this.main, kind)) if (this.pkg.has(part)) parts.push({ part, where: kind });
    }
    return parts;
  }

  // --- styles ---

  private stylesPart(): string | undefined {
    return this.pkg.related(this.main, "styles").find((part) => this.pkg.has(part));
  }

  styles(): Map<string, StyleInfo> {
    if (this.stylesCache) return this.stylesCache;
    const styles = new Map<string, StyleInfo>();
    const part = this.stylesPart();
    if (part) {
      const w = this.w;
      for (const style of childElements(this.pkg.xml(part).root, `${w}style`)) {
        const id = attr(style, `${w}styleId`);
        if (!id) continue;
        const properties = firstChild(style, `${w}pPr`);
        const outline = properties && firstChild(properties, `${w}outlineLvl`);
        styles.set(id, {
          id,
          name: attr(firstChild(style, `${w}name`) ?? style, `${w}val`) ?? id,
          type: attr(style, `${w}type`) ?? "paragraph",
          basedOn: attr(firstChild(style, `${w}basedOn`) ?? style, `${w}val`),
          outline: outline ? Number(attr(outline, `${w}val`)) : undefined,
          isDefault: ["1", "true", "on"].includes(attr(style, `${w}default`) ?? ""),
        });
      }
    }
    this.stylesCache = styles;
    return styles;
  }

  styleOf(paragraph: XmlElement): StyleInfo | undefined {
    const properties = firstChild(paragraph, `${this.w}pPr`);
    const id = properties && attr(firstChild(properties, `${this.w}pStyle`) ?? properties, `${this.w}val`);
    const styles = this.styles();
    if (id) return styles.get(id);
    return [...styles.values()].find((style) => style.type === "paragraph" && style.isDefault);
  }

  /** The heading level (1–6) a paragraph's style or own outline level gives it, or 0. */
  headingLevel(paragraph: XmlElement): number {
    const properties = firstChild(paragraph, `${this.w}pPr`);
    const own = properties && firstChild(properties, `${this.w}outlineLvl`);
    if (own) {
      const level = Number(attr(own, `${this.w}val`));
      if (level >= 0 && level < 6) return level + 1;
    }
    const styles = this.styles();
    let style = this.styleOf(paragraph);
    for (let depth = 0; style && depth < 10; depth++) {
      const name = style.name.toLowerCase();
      const heading = /^heading\s*(\d)$/.exec(name);
      if (heading) return Math.min(6, Number(heading[1]));
      if (name === "title") return 1;
      if (style.outline !== undefined && style.outline >= 0 && style.outline < 6) return style.outline + 1;
      style = style.basedOn ? styles.get(style.basedOn) : undefined;
    }
    return 0;
  }

  /** A style id for a style name, id or common Chinese name; adds a built-in style the document doesn't define yet. */
  styleId(requested: string): string {
    const styles = [...this.styles().values()].filter((style) => style.type === "paragraph");
    const key = (text: string) => text.toLowerCase().replace(/\s+/g, "");
    const wanted = key(STYLE_ALIASES[key(requested)] ?? requested);
    const byId = styles.find((style) => style.id === requested);
    if (byId) return byId.id;
    const byName = styles.find((style) => key(style.name) === wanted);
    if (byName) return byName.id;
    const builtin = BUILTIN_STYLES[wanted];
    const part = this.stylesPart();
    if (!builtin || !part) {
      const names = styles.map((style) => style.name).slice(0, 30).join(", ");
      throw new Error(`Unknown paragraph style "${requested}". Styles in this document: ${names || "(none)"}.`);
    }
    const taken = new Set(this.styles().keys());
    let id = builtin.id;
    for (let n = 2; taken.has(id); n++) id = `${builtin.id}${n}`;
    const normal = styles.find((style) => style.isDefault)?.id;
    const root = this.pkg.xml(part).root;
    root.children.push(builtin.element(this.w, id, normal));
    this.pkg.touch(part);
    this.stylesCache = null;
    return id;
  }

  // --- paragraphs ---

  /** Every paragraph in the body, headers, footers and notes (also in tables and text boxes). */
  paragraphs(): Paragraph[] {
    const w = this.w;
    const out: Paragraph[] = [];
    const add = (root: XmlElement, where: string) => {
      const parents = parentMap(root);
      // mc:Fallback repeats a text box's content for old readers; edit what Word shows.
      for (const element of descendants(root, `${w}p`, (item) => item.name === "mc:Fallback")) {
        const parent = parents.get(element);
        if (parent) out.push(paragraphOf(this.dialect, element, parent, where));
      }
    };
    add(this.body, "body");
    for (const { part, where } of this.extraParts()) add(this.pkg.xml(part).root, where);
    return out;
  }

  touchAll() {
    this.pkg.touch(this.main);
    for (const { part } of this.extraParts()) this.pkg.touch(part);
  }
}

// --- built-in styles -----------------------------------------------------------------

const STYLE_ALIASES: Record<string, string> = {
  正文: "normal", 标题: "title", 副标题: "subtitle", 列表段落: "list paragraph", 引用: "quote", 明显引用: "intense quote",
  ...Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => [`标题${n}`, `heading ${n}`])),
};

const HEADING_SIZES = [32, 28, 26, 24, 22, 22];

interface Builtin {
  id: string;
  element(w: string, id: string, basedOn?: string): XmlElement;
}

function styleElement(w: string, id: string, name: string, basedOn: string | undefined, pPr: XmlElement[], rPr: XmlElement[], extra: XmlElement[] = []): XmlElement {
  return el(`${w}style`, { [`${w}type`]: "paragraph", [`${w}styleId`]: id }, [
    el(`${w}name`, { [`${w}val`]: name }),
    ...(basedOn ? [el(`${w}basedOn`, { [`${w}val`]: basedOn })] : []),
    ...extra,
    el(`${w}qFormat`),
    ...(pPr.length ? [el(`${w}pPr`, {}, pPr)] : []),
    ...(rPr.length ? [el(`${w}rPr`, {}, rPr)] : []),
  ]);
}

const BUILTIN_STYLES: Record<string, Builtin> = {
  ...Object.fromEntries([1, 2, 3, 4, 5, 6].map((level) => [`heading${level}`, {
    id: `Heading${level}`,
    element: (w: string, id: string, basedOn?: string) => styleElement(w, id, `heading ${level}`, basedOn, [
      el(`${w}keepNext`), el(`${w}keepLines`),
      el(`${w}spacing`, { [`${w}before`]: level === 1 ? 360 : 240, [`${w}after`]: 120 }),
      el(`${w}outlineLvl`, { [`${w}val`]: level - 1 }),
    ], [el(`${w}b`), el(`${w}bCs`), el(`${w}sz`, { [`${w}val`]: HEADING_SIZES[level - 1] }), el(`${w}szCs`, { [`${w}val`]: HEADING_SIZES[level - 1] })],
    basedOn ? [el(`${w}next`, { [`${w}val`]: basedOn })] : []),
  }])),
  title: {
    id: "Title",
    element: (w, id, basedOn) => styleElement(w, id, "Title", basedOn, [el(`${w}spacing`, { [`${w}after`]: 240 }), el(`${w}jc`, { [`${w}val`]: "center" })],
      [el(`${w}b`), el(`${w}bCs`), el(`${w}sz`, { [`${w}val`]: 44 }), el(`${w}szCs`, { [`${w}val`]: 44 })]),
  },
  subtitle: {
    id: "Subtitle",
    element: (w, id, basedOn) => styleElement(w, id, "Subtitle", basedOn, [el(`${w}jc`, { [`${w}val`]: "center" })],
      [el(`${w}color`, { [`${w}val`]: "595959" }), el(`${w}sz`, { [`${w}val`]: 28 }), el(`${w}szCs`, { [`${w}val`]: 28 })]),
  },
  listparagraph: {
    id: "ListParagraph",
    element: (w, id, basedOn) => styleElement(w, id, "List Paragraph", basedOn, [el(`${w}ind`, { [`${w}left`]: 720 }), el(`${w}contextualSpacing`)], []),
  },
  quote: {
    id: "Quote",
    element: (w, id, basedOn) => styleElement(w, id, "Quote", basedOn, [el(`${w}ind`, { [`${w}left`]: 720, [`${w}right`]: 720 })],
      [el(`${w}i`), el(`${w}iCs`), el(`${w}color`, { [`${w}val`]: "404040" })]),
  },
};

// --- reading -------------------------------------------------------------------------

type Block_ =
  | { kind: "paragraph"; element: XmlElement; text: string }
  | { kind: "table"; element: XmlElement; rows: string[][] };

function blocksOf(doc: WordDocument, container: XmlElement): Block_[] {
  const w = doc.w;
  const blocks: Block_[] = [];
  for (const child of container.children) {
    if (child.type !== "element") continue;
    if (child.name === `${w}p`) blocks.push({ kind: "paragraph", element: child, text: paragraphOf(doc.dialect, child, container, "").text });
    else if (child.name === `${w}tbl`) blocks.push({ kind: "table", element: child, rows: tableRows(doc, child) });
    else if (child.name === `${w}sdt`) {
      const content = firstChild(child, `${w}sdtContent`);
      if (content) blocks.push(...blocksOf(doc, content));
    } else if (child.name === `${w}customXml`) blocks.push(...blocksOf(doc, child));
  }
  return blocks;
}

function rowsOf(doc: WordDocument, table: XmlElement): XmlElement[] {
  const w = doc.w;
  const rows: XmlElement[] = [];
  const visit = (container: XmlElement) => {
    for (const child of childElements(container)) {
      if (child.name === `${w}tr`) rows.push(child);
      else if (child.name === `${w}sdt`) visit(firstChild(child, `${w}sdtContent`) ?? child);
      else if (child.name === `${w}customXml`) visit(child);
    }
  };
  visit(table);
  return rows;
}

function cellsOf(doc: WordDocument, row: XmlElement): XmlElement[] {
  const w = doc.w;
  const cells: XmlElement[] = [];
  const visit = (container: XmlElement) => {
    for (const child of childElements(container)) {
      if (child.name === `${w}tc`) cells.push(child);
      else if (child.name === `${w}sdt`) visit(firstChild(child, `${w}sdtContent`) ?? child);
      else if (child.name === `${w}customXml`) visit(child);
    }
  };
  visit(row);
  return cells;
}

function tableRows(doc: WordDocument, table: XmlElement): string[][] {
  return rowsOf(doc, table).map((row) => cellsOf(doc, row).map((cell) =>
    descendants(cell, `${doc.w}p`, (item) => item.name === "mc:Fallback").map((p) => paragraphOf(doc.dialect, p, cell, "").text).filter(Boolean).join("\n")));
}

const cellText = (text: string) => text.replace(/\|/g, "\\|").replace(/\n/g, "<br>");

function tableLines(rows: string[][], indent = ""): string[] {
  if (!rows.length) return [];
  const width = Math.max(...rows.map((row) => row.length));
  const line = (row: string[]) => `${indent}| ${Array.from({ length: width }, (_, column) => cellText(row[column] ?? "")).join(" | ")} |`;
  return [line(rows[0]), `${indent}|${" --- |".repeat(width)}`, ...rows.slice(1).map(line)];
}

export interface ViewOptions {
  /** First block (1-based) to show. */
  offset?: number;
  /** How many blocks to show. */
  limit?: number;
}

export interface View {
  text: string;
  /** How to read on, when not everything was shown. */
  more?: string;
}

/** The text an agent reads: numbered blocks, styles named, tables as Markdown. */
export function docxView(buffer: Buffer, options: ViewOptions = {}): View {
  const doc = new WordDocument(buffer);
  const blocks = blocksOf(doc, doc.body).filter((block) => block.kind === "table" || block.text.trim());
  const offset = Math.max(1, options.offset ?? 1);
  const end = Math.min(blocks.length, offset - 1 + (options.limit ?? blocks.length));
  const paragraphs = blocks.filter((block) => block.kind === "paragraph").length;
  const used = new Set<string>();
  for (const block of blocks) if (block.kind === "paragraph") used.add(doc.styleOf(block.element)?.name ?? "Normal");
  const lines = [
    `Word document: ${paragraphs} paragraphs, ${blocks.length - paragraphs} tables (empty paragraphs not shown).`,
    `Paragraph styles in use: ${[...used].join(", ") || "Normal"}.`,
    "",
  ];
  for (let index = offset - 1; index < end; index++) {
    const block = blocks[index];
    const number = index + 1;
    if (block.kind === "table") {
      const width = Math.max(0, ...block.rows.map((row) => row.length));
      lines.push(`[${number}] Table, ${block.rows.length} rows × ${width} columns:`, ...tableLines(block.rows, "    "));
      continue;
    }
    const style = doc.styleOf(block.element);
    const notes: string[] = [];
    if (style && !style.isDefault) notes.push(style.name);
    const properties = firstChild(block.element, `${doc.w}pPr`);
    const numbering = properties && firstChild(properties, `${doc.w}numPr`);
    if (numbering) {
      const level = Number(attr(firstChild(numbering, `${doc.w}ilvl`) ?? numbering, `${doc.w}val`) ?? 0);
      notes.push(`list item${level ? `, level ${level + 1}` : ""}`);
    }
    const label = notes.length ? `[${number} · ${notes.join(" · ")}]` : `[${number}]`;
    lines.push(`${label} ${block.text.replace(/\n/g, "\n    ")}`);
  }
  if (end >= blocks.length) {
    const extras = doc.extraParts().filter((item) => item.where === "header" || item.where === "footer");
    const shown: string[] = [];
    for (const { part, where } of extras) {
      const text = blocksOf(doc, doc.pkg.xml(part).root)
        .map((block) => (block.kind === "paragraph" ? block.text : block.rows.map((row) => row.join(" | ")).join("\n")))
        .filter((text) => text.trim()).join(" / ");
      if (text && !shown.includes(`${where}:${text}`)) {
        shown.push(`${where}:${text}`);
        lines.push(`[${where}] ${text}`);
      }
    }
    if (shown.length) lines.splice(lines.length - shown.length, 0, "", "Headers and footers (edit_document's find reaches them too):");
  }
  return { text: lines.join("\n"), more: end < blocks.length ? `Blocks ${offset}–${end} of ${blocks.length} shown. Continue with offset: ${end + 1}.` : undefined };
}

const MARKDOWN_SPECIAL = /([\\`*_[\]<>#|~])/g;

function escapeMarkdown(text: string): string {
  return text.replace(MARKDOWN_SPECIAL, "\\$1");
}

function isOn(properties: XmlElement | undefined, name: string): boolean {
  const element = properties && firstChild(properties, name);
  if (!element) return false;
  const value = element.attrs.find(([key]) => key.endsWith(":val"))?.[1];
  return value === undefined || !["0", "false", "off", "none"].includes(value);
}

/** A paragraph's text as Markdown, with bold and italic. */
function inlineMarkdown(doc: WordDocument, paragraph: XmlElement): string {
  const w = doc.w;
  const pieces: { text: string; bold: boolean; italic: boolean }[] = [];
  for (const atom of doc.dialect.atoms(paragraph)) {
    const properties = firstChild(atom.parent, `${w}rPr`);
    const bold = isOn(properties, `${w}b`);
    const italic = isOn(properties, `${w}i`);
    const last = pieces.at(-1);
    if (last && last.bold === bold && last.italic === italic) last.text += atom.text;
    else pieces.push({ text: atom.text, bold, italic });
  }
  return pieces.map(({ text, bold, italic }) => {
    const marker = `${bold ? "**" : ""}${italic ? "*" : ""}`;
    const body = escapeMarkdown(text).replace(/\t/g, " ").replace(/\n/g, "  \n");
    if (!marker || !body.trim()) return body;
    const lead = /^\s*/.exec(body)![0];
    const trail = /\s*$/.exec(body)![0];
    return `${lead}${marker}${body.trim()}${[...marker].reverse().join("")}${trail}`;
  }).join("");
}

/** The document as Markdown for the file panel's preview. */
export function docxMarkdown(buffer: Buffer): string {
  const doc = new WordDocument(buffer);
  const out: string[] = [];
  for (const block of blocksOf(doc, doc.body)) {
    if (block.kind === "table") {
      out.push(tableLines(block.rows.map((row) => row.map(escapeMarkdown))).join("\n"));
      continue;
    }
    const text = inlineMarkdown(doc, block.element).trim();
    if (!text) continue;
    const level = doc.headingLevel(block.element);
    const properties = firstChild(block.element, `${doc.w}pPr`);
    const numbering = properties && firstChild(properties, `${doc.w}numPr`);
    if (level) out.push(`${"#".repeat(level)} ${text.replace(/\s*\n\s*/g, " ")}`);
    else if (numbering) {
      const depth = Number(attr(firstChild(numbering, `${doc.w}ilvl`) ?? numbering, `${doc.w}val`) ?? 0);
      out.push(`${"  ".repeat(Math.min(8, depth))}- ${text}`);
    } else out.push(text);
  }
  // List items stay together; everything else is its own paragraph.
  return out.reduce((text, line, index) => {
    if (!index) return line;
    const list = /^\s*- /.test(line) && /^\s*- /.test(out[index - 1]);
    return `${text}${list ? "\n" : "\n\n"}${line}`;
  }, "");
}

// --- editing --------------------------------------------------------------------------

function describe(edit: TextEdit, index: number): string {
  return `Edit ${index + 1} (${edit.op} "${excerpt(edit.find, 40)}")`;
}

function notFound(paragraphs: Paragraph[], find: string): string {
  const words = find.split(/\s+/).filter((word) => word.length > 1);
  const near = paragraphs.find((paragraph) => words.some((word) => paragraph.text.includes(word)));
  const hint = find.includes("\n\n")
    ? " `find` must be text inside one paragraph."
    : near ? ` A paragraph with similar text: "${excerpt(near.text, 80)}".` : "";
  return `the text was not found.${hint} Read the document again with read_document and copy the text exactly.`;
}

function ambiguous(count: number, matches: Paragraph[]): string {
  const where = [...new Set(matches.map((paragraph) => `"${excerpt(paragraph.text, 50)}"`))].slice(0, 3).join("; ");
  return `found ${count} times (${where}). Add more of the surrounding text to make it unique, or set all: true.`;
}

/** Apply text edits to paragraphs (Word or PowerPoint); throws with the failing edit's number. */
export function applyTextEdits(paragraphsOf: () => Paragraph[], dialect: Dialect, edits: TextEdit[], tables?: TableOps): Change[] {
  const changes: Change[] = [];
  edits.forEach((edit, index) => {
    const fail = (message: string): never => {
      throw new Error(`${describe(edit, index)}: ${message}`);
    };
    if (typeof edit.find !== "string" || !edit.find) fail("`find` is empty.");
    const paragraphs = paragraphsOf();
    if (edit.op === "replace") {
      if (typeof edit.text !== "string") fail("`text` (the replacement) is missing.");
      const matches = findText(paragraphs, edit.find);
      if (!matches.length) fail(notFound(paragraphs, edit.find));
      if (matches.length > 1 && !edit.all) fail(ambiguous(matches.length, matches.map((match) => match.paragraph)));
      // Last match first, so earlier offsets stay valid.
      const byParagraph = new Map<Paragraph, number[][]>();
      for (const match of matches) byParagraph.set(match.paragraph, [...(byParagraph.get(match.paragraph) ?? []), [match.start, match.end]]);
      for (const [paragraph, ranges] of byParagraph) {
        const before = paragraph.text;
        let current = paragraph;
        for (const [start, end] of ranges.sort((a, b) => b[0] - a[0])) {
          dialect.splice(current, start, end, edit.text!);
          current = paragraphOf(dialect, current.element, current.parent, current.where);
        }
        changes.push({ where: paragraph.where, before, after: current.text });
      }
      return;
    }
    if (edit.op === "insert_after" || edit.op === "insert_before") {
      if (typeof edit.text !== "string") fail("`text` (the new paragraphs) is missing.");
      const targets = findParagraphs(paragraphs, edit.find);
      if (!targets.length) fail(notFound(paragraphs, edit.find));
      if (targets.length > 1 && !edit.all) fail(ambiguous(targets.length, targets));
      for (const target of targets) {
        const created = edit.text!.split("\n").map((line) => dialect.newParagraph(target.element, line, edit.style));
        if (edit.op === "insert_after") insertAfter(target.parent, target.element, ...created);
        else insertBefore(target.parent, target.element, ...created);
        changes.push({
          where: target.where,
          before: target.text,
          after: edit.op === "insert_after" ? `${target.text}\n${edit.text}` : `${edit.text}\n${target.text}`,
        });
      }
      return;
    }
    if (edit.op === "delete") {
      const targets = findParagraphs(paragraphs, edit.find);
      if (!targets.length) fail(notFound(paragraphs, edit.find));
      if (targets.length > 1 && !edit.all) fail(ambiguous(targets.length, targets));
      for (const target of targets) {
        if (dialect.mustKeep(target.element, target.parent)) dialect.clear(target.element);
        else removeNode(target.parent, target.element);
        changes.push({ where: target.where, before: target.text, after: "" });
      }
      return;
    }
    if (edit.op === "insert_row_after" || edit.op === "delete_row") {
      if (!tables) fail("rows can only be changed in Word tables.");
      const targets = findParagraphs(paragraphs, edit.find).filter((paragraph) => tables!.rowOf(paragraph.element));
      if (!targets.length) fail(`no table row contains the text. ${notFound(paragraphs, edit.find)}`);
      const rows = [...new Set(targets.map((paragraph) => tables!.rowOf(paragraph.element)!))];
      if (rows.length > 1 && !edit.all) fail(ambiguous(rows.length, targets));
      for (const row of rows) {
        const before = tables!.rowText(row);
        if (edit.op === "delete_row") tables!.deleteRow(row);
        else tables!.insertRowAfter(row, edit.cells ?? (edit.text !== undefined ? edit.text.split("\t") : fail("`cells` (the new row's texts) is missing.")));
        changes.push({ where: "table", before, after: edit.op === "delete_row" ? "" : `${before}\n${(edit.cells ?? edit.text?.split("\t") ?? []).join(" | ")}` });
      }
      return;
    }
    fail(`unknown op "${String(edit.op)}".`);
  });
  return changes;
}

interface TableOps {
  rowOf(paragraph: XmlElement): XmlElement | undefined;
  rowText(row: XmlElement): string;
  insertRowAfter(row: XmlElement, cells: string[]): void;
  deleteRow(row: XmlElement): void;
}

function wordTables(doc: WordDocument): TableOps {
  const w = doc.w;
  let parents = parentMap(doc.body);
  const refresh = () => {
    parents = parentMap(doc.body);
  };
  const ancestor = (element: XmlElement, name: string) => {
    for (let current = parents.get(element); current; current = parents.get(current)) {
      if (current.name === name) return current;
      if (current === doc.body) return undefined;
    }
    return undefined;
  };
  return {
    rowOf(paragraph) {
      refresh();
      return ancestor(paragraph, `${w}tr`);
    },
    rowText(row) {
      return cellsOf(doc, row).map((cell) => descendants(cell, `${w}p`).map((p) => paragraphOf(doc.dialect, p, cell, "").text).join(" ")).join(" | ");
    },
    insertRowAfter(row, texts) {
      const cells = cellsOf(doc, row);
      if (texts.length > cells.length) throw new Error(`the row has ${cells.length} cells, but ${texts.length} texts were given.`);
      const copy = clone(row);
      for (const name of ["w14:paraId", "w14:textId"]) setAttr(copy, name, undefined);
      const rowProperties = firstChild(copy, `${w}trPr`);
      if (rowProperties) rowProperties.children = rowProperties.children.filter((child) => !(child.type === "element" && child.name === `${w}tblHeader`));
      cellsOf(doc, copy).forEach((cell, column) => {
        const first = descendants(cell, `${w}p`)[0];
        const properties = firstChild(cell, `${w}tcPr`);
        if (properties) properties.children = properties.children.filter((child) => !(child.type === "element" && child.name === `${w}vMerge`));
        const paragraph = first ? doc.dialect.newParagraph(first, texts[column] ?? "") : el(`${w}p`, {}, []);
        cell.children = [...(properties ? [properties] : []), paragraph];
      });
      const parent = parents.get(row);
      if (!parent) throw new Error("the row's table was not found.");
      insertAfter(parent, row, copy);
    },
    deleteRow(row) {
      const parent = parents.get(row);
      if (!parent) throw new Error("the row's table was not found.");
      removeNode(parent, row);
      const table = parent.name === `${w}tbl` ? parent : ancestor(row, `${w}tbl`);
      if (table && !rowsOf(doc, table).length) {
        const holder = parents.get(table);
        if (holder) removeNode(holder, table);
      }
    },
  };
}

export function editDocx(buffer: Buffer, edits: TextEdit[]): { buffer: Buffer; changes: Change[] } {
  const doc = new WordDocument(buffer);
  const changes = applyTextEdits(() => doc.paragraphs(), doc.dialect, edits, wordTables(doc));
  doc.touchAll();
  return { buffer: doc.pkg.save(), changes };
}

// --- creating -------------------------------------------------------------------------

const RUN_FONT = '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/>';

function runXml(inline: Inline, extra = ""): string {
  const properties = [
    inline.link ? '<w:rStyle w:val="Hyperlink"/>' : "",
    inline.code ? RUN_FONT : "",
    inline.bold ? "<w:b/><w:bCs/>" : "",
    inline.italic ? "<w:i/><w:iCs/>" : "",
    inline.strike ? "<w:strike/>" : "",
    extra,
    inline.code ? '<w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/>' : "",
  ].join("");
  const parts = xmlSafe(inline.text).split(/(\t|\n)/).filter(Boolean).map((part) =>
    part === "\t" ? "<w:tab/>" : part === "\n" ? "<w:br/>" : `<w:t xml:space="preserve">${escapeText(part)}</w:t>`);
  return `<w:r>${properties ? `<w:rPr>${properties}</w:rPr>` : ""}${parts.join("")}</w:r>`;
}

function paragraphXml(content: Inline[], links: (url: string) => string | null, pPr = "", runExtra = ""): string {
  const runs = content.map((inline) => {
    const id = inline.link ? links(inline.link) : null;
    const run = runXml(id ? inline : { ...inline, link: undefined }, runExtra);
    return id ? `<w:hyperlink r:id="${id}" w:history="1">${run}</w:hyperlink>` : run;
  });
  return `<w:p>${pPr ? `<w:pPr>${pPr}</w:pPr>` : ""}${runs.join("")}</w:p>`;
}

const TEXT_WIDTH = 9026; // A4 with 2.54 cm margins, in twentieths of a point

function stylesXml(): string {
  const heading = (level: number) => {
    const size = HEADING_SIZES[level - 1];
    return `<w:style w:type="paragraph" w:styleId="Heading${level}"><w:name w:val="heading ${level}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="9"/><w:qFormat/>`
      + `<w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="${level === 1 ? 360 : 240}" w:after="120"/><w:outlineLvl w:val="${level - 1}"/></w:pPr>`
      + `<w:rPr><w:b/><w:bCs/><w:sz w:val="${size}"/><w:szCs w:val="${size}"/></w:rPr></w:style>`;
  };
  return `${XML_DECLARATION}<w:styles xmlns:w="${W_NS}">`
    + '<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="等线" w:cs="Calibri"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-US" w:eastAsia="zh-CN"/></w:rPr></w:rPrDefault>'
    + '<w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="300" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>'
    + '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>'
    + '<w:style w:type="character" w:default="1" w:styleId="DefaultParagraphFont"><w:name w:val="Default Paragraph Font"/><w:uiPriority w:val="1"/><w:semiHidden/></w:style>'
    + '<w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:semiHidden/><w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>'
    + '<w:style w:type="numbering" w:default="1" w:styleId="NoList"><w:name w:val="No List"/><w:semiHidden/></w:style>'
    + '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="240"/><w:jc w:val="center"/></w:pPr><w:rPr><w:b/><w:bCs/><w:sz w:val="44"/><w:szCs w:val="44"/></w:rPr></w:style>'
    + [1, 2, 3, 4, 5, 6].map(heading).join("")
    + '<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="60"/><w:ind w:left="720"/><w:contextualSpacing/></w:pPr></w:style>'
    + '<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:pBdr><w:left w:val="single" w:sz="18" w:space="8" w:color="BFBFBF"/></w:pBdr><w:ind w:left="360" w:right="360"/></w:pPr><w:rPr><w:i/><w:iCs/><w:color w:val="404040"/></w:rPr></w:style>'
    + `<w:style w:type="paragraph" w:styleId="Code"><w:name w:val="Code"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:rPr>${RUN_FONT}<w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr></w:style>`
    + '<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:basedOn w:val="DefaultParagraphFont"/><w:uiPriority w:val="99"/><w:unhideWhenUsed/><w:rPr><w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr></w:style>'
    + '<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:basedOn w:val="TableNormal"/><w:uiPriority w:val="39"/><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:tblPr><w:tblBorders>'
    + ["top", "left", "bottom", "right", "insideH", "insideV"].map((side) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="A6A6A6"/>`).join("")
    + "</w:tblBorders></w:tblPr></w:style></w:styles>";
}

const BULLETS = ["•", "◦", "▪"];
const NUMBER_FORMATS = ["decimal", "lowerLetter", "lowerRoman"];

function numberingXml(lists: Map<number, { levels: Map<number, boolean>; start: number }>): string {
  const abstracts: string[] = [];
  const nums: string[] = [];
  let id = 0;
  for (const [, list] of lists) {
    id++;
    const levels = Array.from({ length: 9 }, (_, level) => {
      const ordered = list.levels.get(level) ?? list.levels.get(0) ?? false;
      const indent = 720 + level * 360;
      const format = ordered ? NUMBER_FORMATS[level % 3] : "bullet";
      const text = ordered ? `%${level + 1}.` : BULLETS[level % 3];
      return `<w:lvl w:ilvl="${level}"><w:start w:val="${level === 0 ? list.start : 1}"/><w:numFmt w:val="${format}"/><w:lvlText w:val="${escapeAttr(text)}"/><w:lvlJc w:val="left"/>`
        + `<w:pPr><w:ind w:left="${indent}" w:hanging="360"/></w:pPr>${ordered ? "" : '<w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:hint="default"/></w:rPr>'}</w:lvl>`;
    }).join("");
    abstracts.push(`<w:abstractNum w:abstractNumId="${id}"><w:multiLevelType w:val="hybridMultilevel"/>${levels}</w:abstractNum>`);
    nums.push(`<w:num w:numId="${id}"><w:abstractNumId w:val="${id}"/></w:num>`);
  }
  return `${XML_DECLARATION}<w:numbering xmlns:w="${W_NS}">${abstracts.join("")}${nums.join("")}</w:numbering>`;
}

function inlineText(content: Inline[]): string {
  return content.map((inline) => inline.text).join("");
}

/** A new Word document from Markdown. */
export function createDocx(markdown: string, now = new Date()): Buffer {
  const blocks = parseMarkdown(markdown);
  const links = new Map<string, string>();
  const linkId = (url: string) => {
    if (!/^(https?:|mailto:)/i.test(url)) return null;
    if (!links.has(url)) links.set(url, `rId${links.size + 10}`);
    return links.get(url)!;
  };
  const lists = new Map<number, { levels: Map<number, boolean>; start: number }>();
  const listNumbers = new Map<number, number>();
  for (const block of blocks) {
    if (block.type !== "item") continue;
    const list = lists.get(block.list) ?? { levels: new Map<number, boolean>(), start: block.ordered && block.level === 0 ? block.start : 1 };
    if (!list.levels.has(block.level)) list.levels.set(block.level, block.ordered);
    lists.set(block.list, list);
    if (!listNumbers.has(block.list)) listNumbers.set(block.list, listNumbers.size + 1);
  }

  const body: string[] = [];
  const write = (block: Block) => {
    switch (block.type) {
      case "heading":
        body.push(paragraphXml(block.content, linkId, `<w:pStyle w:val="Heading${block.level}"/>`));
        break;
      case "paragraph":
        body.push(paragraphXml(block.content, linkId));
        break;
      case "item":
        body.push(paragraphXml(block.content, linkId, `<w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="${block.level}"/><w:numId w:val="${listNumbers.get(block.list)}"/></w:numPr>`));
        break;
      case "quote":
        body.push(paragraphXml(block.content, linkId, '<w:pStyle w:val="Quote"/>'));
        break;
      case "code":
        for (const line of block.lines.length ? block.lines : [""]) body.push(paragraphXml(line ? [{ text: line }] : [], linkId, '<w:pStyle w:val="Code"/>'));
        body.push("<w:p/>");
        break;
      case "rule":
        body.push('<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="BFBFBF"/></w:pBdr></w:pPr></w:p>');
        break;
      case "pagebreak":
        body.push('<w:p><w:r><w:br w:type="page"/></w:r></w:p>');
        break;
      case "table": {
        const columns = Math.max(block.header.length, ...block.rows.map((row) => row.length), 1);
        const width = Math.floor(TEXT_WIDTH / columns);
        const cell = (content: Inline[], column: number, header: boolean) => {
          const align = block.align[column];
          const pPr = align && align !== "left" ? `<w:jc w:val="${align}"/>` : "";
          return `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/>${header ? '<w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/>' : ""}</w:tcPr>`
            + `${paragraphXml(content.length ? content : [], linkId, pPr, header ? "<w:b/><w:bCs/>" : "")}</w:tc>`;
        };
        const row = (cells: Inline[][], header: boolean) =>
          `<w:tr>${header ? "<w:trPr><w:tblHeader/></w:trPr>" : ""}${Array.from({ length: columns }, (_, column) => cell(cells[column] ?? [], column, header)).join("")}</w:tr>`;
        body.push(
          `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="5000" w:type="pct"/><w:tblLook w:val="04A0" w:firstRow="1" w:lastRow="0" w:firstColumn="0" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/></w:tblPr>`
          + `<w:tblGrid>${`<w:gridCol w:w="${width}"/>`.repeat(columns)}</w:tblGrid>${row(block.header, true)}${block.rows.map((cells) => row(cells, false)).join("")}</w:tbl>`,
          "<w:p/>",
        );
        break;
      }
    }
  };
  blocks.forEach(write);
  // A document ends with a paragraph (not a table).
  if (!body.length || !body.at(-1)!.startsWith("<w:p")) body.push("<w:p/>");

  const document = `${XML_DECLARATION}<w:document xmlns:w="${W_NS}" xmlns:r="${REL_NS}"><w:body>${body.join("")}`
    + '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="851" w:footer="992" w:gutter="0"/><w:cols w:space="425"/></w:sectPr></w:body></w:document>';
  const rel = (id: string, type: string, target: string, external = false) =>
    `<Relationship Id="${id}" Type="${REL_NS}/${type}" Target="${escapeAttr(target)}"${external ? ' TargetMode="External"' : ""}/>`;
  const documentRels = `${XML_DECLARATION}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
    + rel("rId1", "styles", "styles.xml") + rel("rId2", "settings", "settings.xml") + (lists.size ? rel("rId3", "numbering", "numbering.xml") : "")
    + [...links].map(([url, id]) => rel(id, "hyperlink", url, true)).join("") + "</Relationships>";
  const title = blocks.find((block): block is Extract<Block, { type: "heading" }> => block.type === "heading");
  const stamp = now.toISOString().replace(/\.\d+Z$/, "Z");
  const core = `${XML_DECLARATION}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">`
    + (title ? `<dc:title>${escapeText(xmlSafe(inlineText(title.content)))}</dc:title>` : "")
    + `<dcterms:created xsi:type="dcterms:W3CDTF">${stamp}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${stamp}</dcterms:modified></cp:coreProperties>`;
  const override = (part: string, type: string) => `<Override PartName="/${part}" ContentType="${type}"/>`;
  const word = "application/vnd.openxmlformats-officedocument.wordprocessingml";
  const contentTypes = `${XML_DECLARATION}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>'
    + override("word/document.xml", `${word}.document.main+xml`) + override("word/styles.xml", `${word}.styles+xml`)
    + override("word/settings.xml", `${word}.settings+xml`) + (lists.size ? override("word/numbering.xml", `${word}.numbering+xml`) : "")
    + override("docProps/core.xml", "application/vnd.openxmlformats-package.core-properties+xml") + "</Types>";
  const packageRels = `${XML_DECLARATION}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
    + rel("rId1", "officeDocument", "word/document.xml")
    + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>';
  const settings = `${XML_DECLARATION}<w:settings xmlns:w="${W_NS}"><w:defaultTabStop w:val="420"/><w:characterSpacingControl w:val="compressPunctuation"/>`
    + '<w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>';

  const pkg = OfficePackage.empty();
  const put = (part: string, text: string) => pkg.setBytes(part, Buffer.from(text, "utf8"));
  put("[Content_Types].xml", contentTypes);
  put("_rels/.rels", packageRels);
  put("docProps/core.xml", core);
  put("word/document.xml", document);
  put("word/_rels/document.xml.rels", documentRels);
  put("word/styles.xml", stylesXml());
  put("word/settings.xml", settings);
  if (lists.size) put("word/numbering.xml", numberingXml(lists));
  return pkg.save();
}
