/**
 * The Markdown `create_document` turns into a Word document: headings,
 * paragraphs, bulleted and numbered lists (nested by indentation), block
 * quotes, fenced code, GFM tables, horizontal rules and page breaks
 * (a line `\pagebreak` or `<!-- pagebreak -->`); inline bold, italic,
 * strikethrough, code and links. Anything else stays as text.
 */

export interface Inline {
  text: string;
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  code?: boolean;
  link?: string;
}

export type Block =
  | { type: "heading"; level: number; content: Inline[] }
  | { type: "paragraph"; content: Inline[] }
  /** `list`: which list the item belongs to (numbered lists restart per list). */
  | { type: "item"; ordered: boolean; level: number; list: number; start: number; content: Inline[] }
  | { type: "quote"; content: Inline[] }
  | { type: "code"; lines: string[] }
  | { type: "table"; header: Inline[][]; rows: Inline[][][]; align: ("left" | "center" | "right" | null)[] }
  | { type: "rule" }
  | { type: "pagebreak" };

const PUNCTUATION = /[\\`*_{}[\]()#+\-.!|~<>"']/;
const CJK = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/;

/** Inline Markdown as runs of text with their formatting. */
export function parseInline(source: string, base: Omit<Inline, "text"> = {}): Inline[] {
  const out: Inline[] = [];
  let buffer = "";
  const flush = () => {
    if (buffer) out.push({ ...base, text: buffer });
    buffer = "";
  };
  let i = 0;
  while (i < source.length) {
    const char = source[i];
    if (char === "\\" && i + 1 < source.length && PUNCTUATION.test(source[i + 1])) {
      buffer += source[i + 1];
      i += 2;
      continue;
    }
    if (char === "`") {
      let ticks = 1;
      while (source[i + ticks] === "`") ticks++;
      const fence = "`".repeat(ticks);
      const close = source.indexOf(fence, i + ticks);
      if (close > i) {
        flush();
        let code = source.slice(i + ticks, close);
        if (/^ .* $/.test(code)) code = code.slice(1, -1);
        out.push({ ...base, text: code, code: true });
        i = close + ticks;
        continue;
      }
    }
    if (char === "[") {
      const close = source.indexOf("](", i + 1);
      const end = close > i ? source.indexOf(")", close + 2) : -1;
      if (close > i && end > close) {
        const target = source.slice(close + 2, end).trim().split(/\s+/)[0];
        flush();
        out.push(...parseInline(source.slice(i + 1, close), { ...base, ...(target ? { link: target.replace(/^<|>$/g, "") } : {}) }));
        i = end + 1;
        continue;
      }
    }
    const marker = source.startsWith("**", i) || source.startsWith("__", i) ? source.slice(i, i + 2)
      : source.startsWith("~~", i) ? "~~"
        : char === "*" || char === "_" ? char : "";
    // An opener is followed by text and, for "_", not inside a word (snake_case stays).
    if (marker && source[i + marker.length] && !/\s/.test(source[i + marker.length])
      && !(marker[0] === "_" && i > 0 && /[\p{L}\p{N}]/u.test(source[i - 1]))) {
      let close = source.indexOf(marker, i + marker.length + 1);
      while (close > 0 && (/\s/.test(source[close - 1]) || (marker.length === 1 && source[close + 1] === marker))) {
        close = source.indexOf(marker, close + (source[close + 1] === marker ? 2 : 1));
      }
      // "***" closing "**": the bold ends with the last two, an italic inside takes the first.
      while (close > 0 && marker.length === 2 && source[close + 2] === marker[0]) close++;
      if (close > i) {
        flush();
        const style = marker === "~~" ? { strike: true } : marker.length === 2 ? { bold: true } : { italic: true };
        out.push(...parseInline(source.slice(i + marker.length, close), { ...base, ...style }));
        i = close + marker.length;
        continue;
      }
    }
    buffer += char;
    i++;
  }
  flush();
  return out;
}

/** Lines of one paragraph joined: with a space, or nothing between CJK characters. */
function joinLines(lines: string[]): string {
  return lines.reduce((text, line) => {
    if (!text) return line;
    return CJK.test(text.at(-1)!) && CJK.test(line[0] ?? "") ? text + line : `${text} ${line}`;
  }, "");
}

const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const ITEM = /^(\s*)([-*+]|(\d{1,9})[.)])\s+(.*)$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const RULE = /^ {0,3}([-*_])(\s*\1){2,}\s*$/;
const PAGE_BREAK = /^\s*(\\pagebreak|<!--\s*pagebreak\s*-->)\s*$/i;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

function cells(line: string): string[] {
  let row = line.trim();
  if (row.startsWith("|")) row = row.slice(1);
  if (row.endsWith("|") && !row.endsWith("\\|")) row = row.slice(0, -1);
  const out: string[] = [];
  let cell = "";
  for (let i = 0; i < row.length; i++) {
    if (row[i] === "\\" && row[i + 1] === "|") {
      cell += "|";
      i++;
    } else if (row[i] === "|") {
      out.push(cell.trim());
      cell = "";
    } else cell += row[i];
  }
  out.push(cell.trim());
  return out;
}

function indentOf(text: string): number {
  let width = 0;
  for (const char of text) {
    if (char === " ") width++;
    else if (char === "\t") width += 4;
    else break;
  }
  return width;
}

export function parseMarkdown(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  let quote: string[] = [];
  let lists = 0;
  /** The open list: its id and, per level, the indentation and whether it's numbered. */
  let open: { id: number; levels: { indent: number; ordered: boolean }[] } | null = null;
  let item: Extract<Block, { type: "item" }> | null = null;
  let itemLines: string[] = [];

  const endParagraph = () => {
    if (paragraph.length) blocks.push({ type: "paragraph", content: parseInline(joinLines(paragraph)) });
    paragraph = [];
  };
  const endQuote = () => {
    if (quote.length) blocks.push({ type: "quote", content: parseInline(joinLines(quote)) });
    quote = [];
  };
  const endItem = () => {
    if (item) {
      item.content = parseInline(joinLines(itemLines));
      blocks.push(item);
    }
    item = null;
    itemLines = [];
  };
  const endList = () => {
    endItem();
    open = null;
  };
  const endAll = () => {
    endParagraph();
    endQuote();
    endList();
  };

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const fence = FENCE.exec(line);
    if (fence) {
      endAll();
      const code: string[] = [];
      index++;
      while (index < lines.length && !lines[index].trim().startsWith(fence[1])) code.push(lines[index++]);
      blocks.push({ type: "code", lines: code });
      continue;
    }
    if (!line.trim()) {
      endParagraph();
      endQuote();
      // A blank line ends an item's text but not the list: the next item continues it.
      endItem();
      continue;
    }
    if (PAGE_BREAK.test(line)) {
      endAll();
      blocks.push({ type: "pagebreak" });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      endAll();
      blocks.push({ type: "heading", level: heading[1].length, content: parseInline(heading[2]) });
      continue;
    }
    if (paragraph.length && /^ {0,3}(=+|-+)\s*$/.test(line)) {
      // A setext heading: the paragraph above, underlined.
      blocks.push({ type: "heading", level: line.trim()[0] === "=" ? 1 : 2, content: parseInline(joinLines(paragraph)) });
      paragraph = [];
      continue;
    }
    if (RULE.test(line)) {
      endAll();
      blocks.push({ type: "rule" });
      continue;
    }
    if (line.includes("|") && index + 1 < lines.length && TABLE_SEPARATOR.test(lines[index + 1]) && lines[index + 1].includes("-")) {
      endAll();
      const header = cells(line);
      const align = cells(lines[index + 1]).map((cell) =>
        cell.startsWith(":") && cell.endsWith(":") ? "center" as const : cell.endsWith(":") ? "right" as const : cell.startsWith(":") ? "left" as const : null);
      const rows: Inline[][][] = [];
      index += 2;
      while (index < lines.length && lines[index].includes("|") && lines[index].trim()) {
        const row = cells(lines[index]);
        rows.push(header.map((_, column) => parseInline(row[column] ?? "")));
        index++;
      }
      index--;
      blocks.push({ type: "table", header: header.map((cell) => parseInline(cell)), rows, align });
      continue;
    }
    const listItem = ITEM.exec(line);
    if (listItem && !(paragraph.length && listItem[3] !== undefined && listItem[3] !== "1")) {
      endParagraph();
      endQuote();
      endItem();
      const indent = indentOf(listItem[1]);
      const ordered = listItem[3] !== undefined;
      if (!open) open = { id: ++lists, levels: [] };
      const list: { id: number; levels: { indent: number; ordered: boolean }[] } = open;
      while (list.levels.length && list.levels.at(-1)!.indent > indent) list.levels.pop();
      if (!list.levels.length || list.levels.at(-1)!.indent < indent) list.levels.push({ indent, ordered });
      else if (list.levels.length === 1 && list.levels[0].ordered !== ordered) {
        // Switching between bullets and numbers at the top starts another list.
        open = { id: ++lists, levels: [{ indent, ordered }] };
      }
      const level = Math.min(8, open.levels.length - 1);
      item = { type: "item", ordered, level, list: open.id, start: ordered ? Number(listItem[3]) : 1, content: [] };
      itemLines = [listItem[4].trim()];
      continue;
    }
    if (item && indentOf(line) > 0) {
      // An item's continuation line.
      itemLines.push(line.trim());
      continue;
    }
    if (/^ {0,3}>/.test(line)) {
      endParagraph();
      endList();
      quote.push(line.replace(/^ {0,3}>\s?/, ""));
      continue;
    }
    if (item) {
      // Lazy continuation: text right after an item belongs to it.
      if (itemLines.length) {
        itemLines.push(line.trim());
        continue;
      }
      endList();
    }
    if (open && !item) endList();
    endQuote();
    paragraph.push(line.trim());
  }
  endAll();
  return blocks;
}
