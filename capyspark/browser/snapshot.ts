/**
 * A page as the model reads it: one line per block of text, headings as
 * "#", list items as "-", table cells joined with " | ", and interactive
 * elements inline with their refs — links as `[text](e12)`, everything else
 * as `role "name" [e12]` with its value and state. Long pages are read in
 * pieces (`offset`); after an action on the same page the model gets the
 * lines that changed instead of the whole page again.
 */
import { diffArrays } from "diff";

import type { RawSnapshot, SnapshotToken } from "./page-script";

type ElementToken = Extract<SnapshotToken, { t: "el" }>;

/** How much of a page one result holds (characters). */
export const SNAPSHOT_LIMIT = 12_000;
/** How much of a change list one result holds before it gives the page instead. */
export const DIFF_LIMIT = 4_000;

const quote = (text: string) => JSON.stringify(text);

export function formatElement(token: ElementToken): string {
  if (token.role === "link") {
    const name = token.name || "link";
    const extra = token.states?.length ? ` (${token.states.join(", ")})` : "";
    return `[${name.replace(/[[\]]/g, (char) => (char === "[" ? "(" : ")"))}](${token.ref}${token.href ? ` ${token.href}` : ""})${extra}`;
  }
  let text = `${token.role}${token.name ? ` ${quote(token.name)}` : ""} [${token.ref}]`;
  if (token.value !== undefined) text += ` = ${quote(token.value)}`;
  if (token.placeholder) text += ` (placeholder ${quote(token.placeholder)})`;
  if (token.states?.length) text += ` (${token.states.join(", ")})`;
  if (token.options?.length) text += ` options: ${token.options.join(" | ")}${token.moreOptions ? ` (+${token.moreOptions} more)` : ""}`;
  return text;
}

const FIELD_ROLES = new Set(["textbox", "searchbox", "select", "combobox", "checkbox", "radio", "switch", "slider", "spinbutton", "file", "color"]);

const NO_SPACE_BEFORE = /^[\s.,;:!?)\]}%'"’”]/;

/** Render the walker's tokens as lines of text. */
export function renderTokens(tokens: SnapshotToken[]): string {
  const lines: string[] = [];
  let line = "";
  let prefix = "";
  let preformatted = false;
  let afterElement = false;

  const flush = () => {
    const text = preformatted ? line.replace(/\s+$/, "") : line.replace(/\s+/g, " ").trim();
    if (text.trim()) lines.push(prefix + text);
    line = "";
    prefix = "";
    preformatted = false;
    afterElement = false;
  };
  const append = (piece: string, element: boolean) => {
    if (!piece) return;
    if (line && !/\s$/.test(line) && !/^\s/.test(piece)) {
      if (element ? !/[([{"'“‘]$/.test(line) : afterElement && !NO_SPACE_BEFORE.test(piece)) line += " ";
    }
    line += piece;
    afterElement = element;
  };

  for (const token of tokens) {
    switch (token.t) {
      case "br":
        flush();
        break;
      case "heading":
        if (line.trim()) flush();
        prefix = `${"#".repeat(Math.min(6, Math.max(1, token.level)))} `;
        break;
      case "item":
        if (line.trim()) flush();
        prefix = `${"  ".repeat(Math.min(6, token.depth))}${token.marker} `;
        break;
      case "cell":
        if (line.trim()) {
          line = line.replace(/\s+$/, "");
          line += " | ";
          afterElement = false;
        }
        break;
      case "text":
        if (token.pre) {
          const parts = token.s.split("\n");
          parts.forEach((part, index) => {
            if (index > 0) {
              const keep = prefix;
              preformatted = true;
              flush();
              prefix = keep && !keep.startsWith("#") ? " ".repeat(keep.length) : "";
            }
            preformatted = true;
            append(part, false);
          });
        } else {
          append(line && /\s$/.test(line) ? token.s.replace(/^\s+/, "") : token.s, false);
        }
        break;
      case "img":
        append(`[image: ${token.alt}]`, true);
        break;
      case "frame":
        flush();
        lines.push(`[frame${token.name ? `: ${token.name}` : ""} — its content is from another site and can't be read]`);
        break;
      case "el":
        // Form fields get a line each: easier to read, and a typed value changes one line.
        if (FIELD_ROLES.has(token.role)) {
          if (line.trim()) flush();
          append(formatElement(token), true);
          flush();
        } else {
          append(formatElement(token), true);
        }
        break;
    }
  }
  flush();
  return lines.join("\n");
}

export function pageHeader(raw: Pick<RawSnapshot, "title" | "url">): string {
  return `Page: ${raw.title.trim() || "(no title)"}\nURL: ${raw.url}`;
}

export interface SnapshotPiece {
  text: string;
  offset: number;
  end: number;
  total: number;
}

/** The part of `text` from `offset`, at most `limit` characters, ending at a line break when one is near. */
export function snapshotPiece(text: string, offset = 0, limit = SNAPSHOT_LIMIT): SnapshotPiece {
  const total = text.length;
  const start = Math.max(0, Math.min(Math.floor(offset), total));
  let end = Math.min(total, start + limit);
  if (end < total) {
    const lineEnd = text.lastIndexOf("\n", end);
    if (lineEnd > start + limit / 2) end = lineEnd + 1;
  }
  return { text: text.slice(start, end), offset: start, end, total };
}

/** The note after a piece that isn't the whole page. */
export function pieceNote(piece: SnapshotPiece): string {
  if (piece.offset === 0 && piece.end >= piece.total) return "";
  if (piece.end >= piece.total) return `[End of the page text: characters ${piece.offset}–${piece.end} of ${piece.total}.]`;
  return `[Page text cut: characters ${piece.offset}–${piece.end} of ${piece.total}. Call browser_snapshot with offset=${piece.end} to read on.]`;
}

/** A page's text, or the piece of it from `offset`, with its header and note. */
export function formatSnapshot(raw: Pick<RawSnapshot, "title" | "url" | "cut">, text: string, offset = 0, limit = SNAPSHOT_LIMIT): string {
  const piece = snapshotPiece(text, offset, limit);
  const parts = [pageHeader(raw), ""];
  if (!text.trim()) parts.push("(The page shows no text.)");
  else if (!piece.text.trim()) parts.push(`(Nothing after offset ${offset}; the page text has ${piece.total} characters.)`);
  else parts.push(piece.text.replace(/\n$/, ""));
  const note = pieceNote(piece);
  if (note) parts.push("", note);
  if (raw.cut) parts.push("[The page is very large; only its first part was read.]");
  return parts.join("\n");
}

export interface SnapshotDiff {
  /** Lines added ("+ ") and removed ("- "), or a note that nothing changed. */
  text: string;
  changed: number;
  /** Too many changes to list: show the page instead. */
  large: boolean;
}

/** What changed between two renderings of the same page, line by line. */
export function diffSnapshots(before: string, after: string, limit = DIFF_LIMIT): SnapshotDiff {
  const old = before ? before.split("\n") : [];
  const now = after ? after.split("\n") : [];
  const changes = diffArrays(old, now);
  const lines: string[] = [];
  let changed = 0;
  for (const change of changes) {
    if (!change.added && !change.removed) continue;
    for (const value of change.value) {
      changed++;
      lines.push(`${change.added ? "+" : "-"} ${value}`);
    }
  }
  if (!changed) return { text: "No change in the page text.", changed: 0, large: false };
  const large = changed > Math.max(40, now.length / 2);
  let text = "";
  let shown = 0;
  for (const line of lines) {
    if (text.length + line.length + 1 > limit) break;
    text += `${line}\n`;
    shown++;
  }
  if (shown < lines.length) text += `… ${lines.length - shown} more changed lines; call browser_snapshot to read the whole page.\n`;
  return { text: `Changes on the page (+ added, - removed):\n${text.replace(/\n$/, "")}`, changed, large: large || shown < lines.length / 2 };
}
