/**
 * Matching and diffs for the edit tool: exact matching first, then pi's
 * fuzzy matching (NFKC, trailing whitespace, smart quotes, dashes, special
 * spaces); replacements spliced back into the original text so untouched
 * lines keep their line endings; a numbered display diff and a unified patch.
 *
 * Adapted from pi-coding-agent (MIT), dist/core/tools/edit-diff.js and
 * dist/utils/text.js.
 */
import * as Diff from "diff";

export interface EditInput {
  oldText: string;
  newText: string;
}

/** A replacement of `matchLength` characters at `matchIndex`. */
export interface Replacement {
  matchIndex: number;
  matchLength: number;
  newText: string;
}

export interface EditDiff {
  /** Display diff: "+12 line", "-12 line", " 12 line" and " ... " for skipped lines. */
  diff: string;
  /** Unified patch. */
  patch: string;
  /** First changed line in the new file (1-based). */
  firstChangedLine: number | undefined;
}

/** Split a leading UTF-8 byte order mark from decoded text. */
export function splitBom(content: string): { bom: string; text: string } {
  return content.startsWith("﻿") ? { bom: "﻿", text: content.slice(1) } : { bom: "", text: content };
}

export function normalizeToLF(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/**
 * Apply replacements matched in `normalizeToLF(originalContent)` to
 * `originalContent` itself. Text outside the replaced ranges keeps its bytes,
 * including its line endings. Line breaks in the new text get the line
 * ending of the line where the replaced range starts.
 */
export function applyReplacementsToOriginal(originalContent: string, replacements: Replacement[]): string {
  // Only CRLF changes length when normalizing: the LF of the n-th CRLF (at original offset p) is at
  // p - n in the normalized text.
  let crlfBefore = 0;
  let nextCrlf = originalContent.indexOf("\r\n");
  const toOriginal = (offset: number) => {
    while (nextCrlf !== -1 && nextCrlf - crlfBefore < offset) {
      crlfBefore++;
      nextCrlf = originalContent.indexOf("\r\n", nextCrlf + 2);
    }
    return offset + crlfBefore;
  };

  const parts: string[] = [];
  let endsWithCr = false;
  const push = (part: string) => {
    if (part.length === 0) return;
    // A CR before a seam and an LF after it would merge into one CRLF: add an LF so the CR
    // stays a line break of its own, as the diff shows it.
    if (endsWithCr && part[0] === "\n") parts.push("\n");
    parts.push(part);
    endsWithCr = part[part.length - 1] === "\r";
  };

  let position = 0;
  for (const replacement of replacements) {
    const start = toOriginal(replacement.matchIndex);
    push(originalContent.slice(position, start));
    const ending = lineEndingAt(originalContent, start);
    push(ending === "\n" ? replacement.newText : replacement.newText.split("\n").join(ending));
    position = toOriginal(replacement.matchIndex + replacement.matchLength);
  }
  push(originalContent.slice(position));
  return parts.join("");
}

/**
 * Line ending of the line containing `offset`: its own LF or CRLF, or that
 * of the line before for an unterminated last line. A lone CR only counts in
 * files without any LF (classic Mac line endings).
 */
function lineEndingAt(content: string, offset: number): string {
  let lineFeed = content.indexOf("\n", offset);
  if (lineFeed === -1) lineFeed = content.lastIndexOf("\n", offset);
  if (lineFeed === -1) return content.includes("\r") ? "\r" : "\n";
  return content[lineFeed - 1] === "\r" ? "\r\n" : "\n";
}

/**
 * Normalize for fuzzy matching: NFKC, trailing whitespace stripped per line,
 * smart quotes, Unicode dashes and special spaces turned into ASCII.
 */
export function normalizeForFuzzyMatch(text: string): string {
  return (
    text
      .normalize("NFKC")
      .split("\n")
      .map((line) => line.trimEnd())
      .join("\n")
      // Smart single quotes → '
      .replace(/[‘’‚‛]/g, "'")
      // Smart double quotes → "
      .replace(/[“”„‟]/g, '"')
      // Hyphen, non-breaking hyphen, figure dash, en dash, em dash, horizontal bar, minus → -
      .replace(/[‐‑‒–—―−]/g, "-")
      // NBSP, U+2002-U+200A, narrow NBSP, medium math space, ideographic space → space
      .replace(/[  -   　]/g, " ")
  );
}

interface Span {
  start: number;
  end: number;
}

function lineSpans(content: string): Span[] {
  let offset = 0;
  return (content.match(/[^\n]*\n|[^\n]+/g) ?? []).map((line) => {
    const span = { start: offset, end: offset + line.length };
    offset = span.end;
    return span;
  });
}

function replacementLineRange(lines: Span[], replacement: Replacement): { startLine: number; endLine: number } {
  const start = replacement.matchIndex;
  const end = replacement.matchIndex + replacement.matchLength;
  let startLine = -1;
  for (let i = 0; i < lines.length; i++) {
    if (start >= lines[i].start && start < lines[i].end) {
      startLine = i;
      break;
    }
  }
  if (startLine === -1) throw new Error("Replacement range is outside the base content.");
  let endLine = startLine;
  while (endLine < lines.length && lines[endLine].end < end) endLine++;
  if (endLine >= lines.length) throw new Error("Replacement range is outside the base content.");
  return { startLine, endLine: endLine + 1 };
}

function applyReplacements(content: string, replacements: Replacement[], offset = 0): string {
  let result = content;
  for (let i = replacements.length - 1; i >= 0; i--) {
    const replacement = replacements[i];
    const index = replacement.matchIndex - offset;
    result = result.substring(0, index) + replacement.newText + result.substring(index + replacement.matchLength);
  }
  return result;
}

/**
 * Turn replacements matched against `baseContent` (a normalized view of the
 * original) into replacements of `originalContent`: each is widened to the
 * lines it touches, those lines are rewritten from the normalized base, and
 * all other lines keep their original text.
 */
function widenReplacementsToLines(originalContent: string, baseContent: string, replacements: Replacement[]): Replacement[] {
  const originalLines = lineSpans(originalContent);
  const baseLines = lineSpans(baseContent);
  if (originalLines.length !== baseLines.length) {
    throw new Error("Cannot preserve unchanged lines because the base content has a different line count.");
  }
  const groups: { startLine: number; endLine: number; replacements: Replacement[] }[] = [];
  for (const replacement of [...replacements].sort((a, b) => a.matchIndex - b.matchIndex)) {
    const range = replacementLineRange(baseLines, replacement);
    const current = groups[groups.length - 1];
    if (current && range.startLine < current.endLine) {
      current.endLine = Math.max(current.endLine, range.endLine);
      current.replacements.push(replacement);
      continue;
    }
    groups.push({ ...range, replacements: [replacement] });
  }
  return groups.map((group) => {
    const groupStart = baseLines[group.startLine].start;
    const groupEnd = baseLines[group.endLine - 1].end;
    const originalStart = originalLines[group.startLine].start;
    return {
      matchIndex: originalStart,
      matchLength: originalLines[group.endLine - 1].end - originalStart,
      newText: applyReplacements(baseContent.slice(groupStart, groupEnd), group.replacements, groupStart),
    };
  });
}

export interface FuzzyMatch {
  found: boolean;
  index: number;
  matchLength: number;
  usedFuzzyMatch: boolean;
  /** The content the offsets refer to: the input, or its fuzzy-normalized form. */
  contentForReplacement: string;
}

/** Find `oldText`: exactly first, then in fuzzy-normalized space. */
export function fuzzyFindText(content: string, oldText: string): FuzzyMatch {
  const exactIndex = content.indexOf(oldText);
  if (exactIndex !== -1) {
    return { found: true, index: exactIndex, matchLength: oldText.length, usedFuzzyMatch: false, contentForReplacement: content };
  }
  const fuzzyContent = normalizeForFuzzyMatch(content);
  const fuzzyOldText = normalizeForFuzzyMatch(oldText);
  const fuzzyIndex = fuzzyContent.indexOf(fuzzyOldText);
  if (fuzzyIndex === -1) {
    return { found: false, index: -1, matchLength: 0, usedFuzzyMatch: false, contentForReplacement: content };
  }
  return { found: true, index: fuzzyIndex, matchLength: fuzzyOldText.length, usedFuzzyMatch: true, contentForReplacement: fuzzyContent };
}

function countOccurrences(content: string, oldText: string): number {
  return normalizeForFuzzyMatch(content).split(normalizeForFuzzyMatch(oldText)).length - 1;
}

function notFoundError(path: string, editIndex: number, totalEdits: number): Error {
  if (totalEdits === 1) {
    return new Error(`Could not find the exact text in ${path}. The old text must match exactly including all whitespace and newlines.`);
  }
  return new Error(`Could not find edits[${editIndex}] in ${path}. The oldText must match exactly including all whitespace and newlines.`);
}

function duplicateError(path: string, editIndex: number, totalEdits: number, occurrences: number): Error {
  if (totalEdits === 1) {
    return new Error(`Found ${occurrences} occurrences of the text in ${path}. The text must be unique. Please provide more context to make it unique.`);
  }
  return new Error(`Found ${occurrences} occurrences of edits[${editIndex}] in ${path}. Each oldText must be unique. Please provide more context to make it unique.`);
}

function emptyOldTextError(path: string, editIndex: number, totalEdits: number): Error {
  if (totalEdits === 1) return new Error(`oldText must not be empty in ${path}.`);
  return new Error(`edits[${editIndex}].oldText must not be empty in ${path}.`);
}

function noChangeError(path: string, totalEdits: number): Error {
  if (totalEdits === 1) {
    return new Error(`No changes made to ${path}. The replacement produced identical content. This might indicate an issue with special characters or the text not existing as expected.`);
  }
  return new Error(`No changes made to ${path}. The replacements produced identical content.`);
}

/**
 * Apply edits to LF-normalized content. Every edit is matched against the
 * same original content. If any edit needs fuzzy matching, all matching
 * happens in fuzzy-normalized space and the changes are overlaid line by
 * line onto the original, so unchanged lines keep their bytes.
 */
export function applyEditsToNormalizedContent(
  normalizedContent: string,
  edits: EditInput[],
  path: string,
): { baseContent: string; newContent: string; replacements: Replacement[] } {
  const normalizedEdits = edits.map((edit) => ({ oldText: normalizeToLF(edit.oldText), newText: normalizeToLF(edit.newText) }));
  for (let i = 0; i < normalizedEdits.length; i++) {
    if (normalizedEdits[i].oldText.length === 0) throw emptyOldTextError(path, i, normalizedEdits.length);
  }

  const usedFuzzyMatch = normalizedEdits.some((edit) => fuzzyFindText(normalizedContent, edit.oldText).usedFuzzyMatch);
  const replacementBase = usedFuzzyMatch ? normalizeForFuzzyMatch(normalizedContent) : normalizedContent;

  const matched: (Replacement & { editIndex: number })[] = [];
  for (let i = 0; i < normalizedEdits.length; i++) {
    const edit = normalizedEdits[i];
    const match = fuzzyFindText(replacementBase, edit.oldText);
    if (!match.found) throw notFoundError(path, i, normalizedEdits.length);
    const occurrences = countOccurrences(replacementBase, edit.oldText);
    if (occurrences > 1) throw duplicateError(path, i, normalizedEdits.length, occurrences);
    matched.push({ editIndex: i, matchIndex: match.index, matchLength: match.matchLength, newText: edit.newText });
  }

  matched.sort((a, b) => a.matchIndex - b.matchIndex);
  for (let i = 1; i < matched.length; i++) {
    const previous = matched[i - 1];
    const current = matched[i];
    if (previous.matchIndex + previous.matchLength > current.matchIndex) {
      throw new Error(`edits[${previous.editIndex}] and edits[${current.editIndex}] overlap in ${path}. Merge them into one edit or target disjoint regions.`);
    }
  }

  const baseContent = normalizedContent;
  const replacements = usedFuzzyMatch ? widenReplacementsToLines(normalizedContent, replacementBase, matched) : matched;
  const newContent = applyReplacements(baseContent, replacements);
  if (baseContent === newContent) throw noChangeError(path, normalizedEdits.length);
  return { baseContent, newContent, replacements };
}

/** A standard unified patch of two whole texts. */
export function generateUnifiedPatch(path: string, oldContent: string, newContent: string, contextLines = 4): string {
  return Diff.createTwoFilesPatch(path, path, oldContent, newContent, undefined, undefined, {
    context: contextLines,
    headerOptions: Diff.FILE_HEADERS_ONLY,
  });
}

/** The display diff of two whole texts, with the first changed line (in the new file). */
export function generateDiffString(oldContent: string, newContent: string, contextLines = 4): { diff: string; firstChangedLine: number | undefined } {
  const lineNumWidth = String(Math.max(countLines(oldContent), countLines(newContent))).length;
  const { output, firstChangedLine } = formatDisplayDiff(Diff.diffLines(oldContent, newContent), 1, 1, lineNumWidth, contextLines);
  return { diff: output.join("\n"), firstChangedLine };
}

/** Number of lines as `text.split("\n").length` counts them. */
function countLines(text: string): number {
  return countLineFeeds(text, 0, text.length) + 1;
}

function countLineFeeds(text: string, start: number, end: number): number {
  let count = 0;
  for (let index = text.indexOf("\n", start); index !== -1 && index < end; index = text.indexOf("\n", index + 1)) count++;
  return count;
}

type DiffPart = { value: string; added?: boolean; removed?: boolean };

/** Format jsdiff line parts as display lines, numbering from the given 1-based old and new lines. */
function formatDisplayDiff(
  parts: DiffPart[],
  oldStartLine: number,
  newStartLine: number,
  lineNumWidth: number,
  contextLines: number,
): { output: string[]; firstChangedLine: number | undefined } {
  const output: string[] = [];
  let oldLineNum = oldStartLine;
  let newLineNum = newStartLine;
  let lastWasChange = false;
  let firstChangedLine: number | undefined;
  const pad = (n: number) => String(n).padStart(lineNumWidth, " ");
  const skipMarker = ` ${"".padStart(lineNumWidth, " ")} ...`;
  const context = (line: string) => {
    output.push(` ${pad(oldLineNum)} ${line}`);
    oldLineNum++;
    newLineNum++;
  };

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const raw = part.value.split("\n");
    if (raw[raw.length - 1] === "") raw.pop();

    if (part.added || part.removed) {
      if (firstChangedLine === undefined) firstChangedLine = newLineNum;
      for (const line of raw) {
        if (part.added) {
          output.push(`+${pad(newLineNum)} ${line}`);
          newLineNum++;
        } else {
          output.push(`-${pad(oldLineNum)} ${line}`);
          oldLineNum++;
        }
      }
      lastWasChange = true;
      continue;
    }

    // Context lines: only a few before and after changes.
    const nextPartIsChange = i < parts.length - 1 && Boolean(parts[i + 1].added || parts[i + 1].removed);
    if (lastWasChange && nextPartIsChange) {
      if (raw.length <= contextLines * 2) {
        raw.forEach(context);
      } else {
        const leading = raw.slice(0, contextLines);
        const trailing = raw.slice(raw.length - contextLines);
        const skipped = raw.length - leading.length - trailing.length;
        leading.forEach(context);
        output.push(skipMarker);
        oldLineNum += skipped;
        newLineNum += skipped;
        trailing.forEach(context);
      }
    } else if (lastWasChange) {
      const shown = raw.slice(0, contextLines);
      const skipped = raw.length - shown.length;
      shown.forEach(context);
      if (skipped > 0) {
        output.push(skipMarker);
        oldLineNum += skipped;
        newLineNum += skipped;
      }
    } else if (nextPartIsChange) {
      const skipped = Math.max(0, raw.length - contextLines);
      if (skipped > 0) {
        output.push(skipMarker);
        oldLineNum += skipped;
        newLineNum += skipped;
      }
      raw.slice(skipped).forEach(context);
    } else {
      oldLineNum += raw.length;
      newLineNum += raw.length;
    }
    lastWasChange = false;
  }
  return { output, firstChangedLine };
}

/**
 * Unchanged lines diffed on each side of a replacement: well above the 4
 * context lines shown, so jsdiff aligns a change within its window as it
 * would over the whole file.
 */
const DIFF_WINDOW_MARGIN_LINES = 32;

/**
 * Diff an edit only around its replacements, so time and memory follow the
 * size of the change, not of the file. Matches the whole-file diff except
 * that runs of repeated lines may align differently within a window.
 */
export function generateEditDiff(
  path: string,
  baseContent: string,
  newContent: string,
  replacements: Replacement[],
  contextLines = 4,
): EditDiff {
  const lineNumWidth = String(Math.max(countLines(baseContent), countLines(newContent))).length;
  const skipMarker = ` ${"".padStart(lineNumWidth, " ")} ...`;
  const output: string[] = [];
  const hunks: Diff.StructuredPatchHunk[] = [];
  let firstChangedLine: number | undefined;

  for (const window of diffWindows(baseContent, replacements)) {
    const oldText = baseContent.slice(window.oldStart, window.oldEnd);
    const newText = newContent.slice(window.newStart, window.newEnd);
    const shown = formatDisplayDiff(Diff.diffLines(oldText, newText), window.oldLine + 1, window.newLine + 1, lineNumWidth, contextLines);
    firstChangedLine ??= shown.firstChangedLine;
    // Both windows around a run of unchanged lines mark it skipped; the whole-file diff shows one marker.
    if (output[output.length - 1] === skipMarker && shown.output[0] === skipMarker) shown.output.shift();
    // A loop, not push(...lines): spreading a replacement of many lines overflows the call stack.
    for (const line of shown.output) output.push(line);
    const patch = Diff.structuredPatch(path, path, oldText, newText, undefined, undefined, { context: contextLines });
    for (const hunk of patch.hunks) {
      hunks.push({ ...hunk, oldStart: hunk.oldStart + window.oldLine, newStart: hunk.newStart + window.newLine });
    }
  }

  const patch = Diff.formatPatch(
    { oldFileName: path, newFileName: path, oldHeader: undefined, newHeader: undefined, hunks },
    Diff.FILE_HEADERS_ONLY,
  );
  return { diff: output.join("\n"), patch, firstChangedLine };
}

/** Start of the line that contains `offset`. */
function lineStartBefore(text: string, offset: number): number {
  // lastIndexOf treats a negative position as 0 and would find a line feed at offset 0.
  return offset === 0 ? 0 : text.lastIndexOf("\n", offset - 1) + 1;
}

interface DiffWindow {
  oldStart: number;
  oldEnd: number;
  oldLine: number;
  newStart: number;
  newEnd: number;
  newLine: number;
}

/** Whole-line windows with margin around the (sorted, disjoint) replacements; overlapping windows merge. */
function diffWindows(baseContent: string, replacements: Replacement[]): DiffWindow[] {
  const windows: DiffWindow[] = [];
  let offsetDelta = 0;
  let lineDelta = 0;
  let cursorOffset = 0;
  let cursorLine = 0;
  for (const replacement of replacements) {
    const matchEnd = replacement.matchIndex + replacement.matchLength;
    let start = lineStartBefore(baseContent, replacement.matchIndex);
    for (let i = 0; i < DIFF_WINDOW_MARGIN_LINES && start > 0; i++) start = lineStartBefore(baseContent, start - 1);
    let end = matchEnd;
    for (let i = 0; i <= DIFF_WINDOW_MARGIN_LINES && end < baseContent.length; i++) {
      const lineFeed = baseContent.indexOf("\n", i === 0 ? Math.max(matchEnd - 1, replacement.matchIndex) : end);
      end = lineFeed === -1 ? baseContent.length : lineFeed + 1;
    }
    const replacementOffsetDelta = replacement.newText.length - replacement.matchLength;
    const replacementLineDelta =
      countLineFeeds(replacement.newText, 0, replacement.newText.length) - countLineFeeds(baseContent, replacement.matchIndex, matchEnd);
    const previous = windows[windows.length - 1];
    if (previous && start <= previous.oldEnd) {
      previous.oldEnd = Math.max(previous.oldEnd, end);
      previous.newEnd = previous.oldEnd + offsetDelta + replacementOffsetDelta;
    } else {
      cursorLine += countLineFeeds(baseContent, cursorOffset, start);
      cursorOffset = start;
      windows.push({
        oldStart: start,
        oldEnd: end,
        oldLine: cursorLine,
        newStart: start + offsetDelta,
        newEnd: end + offsetDelta + replacementOffsetDelta,
        newLine: cursorLine + lineDelta,
      });
    }
    offsetDelta += replacementOffsetDelta;
    lineDelta += replacementLineDelta;
  }
  return windows;
}
