/**
 * Directory walking for the grep and find fallbacks, used when `rg` / `fd`
 * are not installed: gitignore-style globs and ignore files, best effort.
 *
 * - `.git` and `node_modules` are always skipped; other hidden entries are
 *   included (both tools run with `--hidden`).
 * - `.gitignore` files apply from the repository root down (inside a git
 *   repository; with `gitignore: "always"` also outside one, like fd's
 *   `--no-require-git`), as do the tool's own ignore files (`.ignore`, …).
 * - Symbolic links are listed but never followed.
 *
 * Not covered: global excludes, `.git/info/exclude`, nested repositories.
 */
import type { Dirent } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

const ALWAYS_SKIPPED = new Set([".git", "node_modules"]);

/** The index of the "}" closing the "{" at `open`, or -1. */
function closingBrace(glob: string, open: number): number {
  let depth = 0;
  for (let i = open; i < glob.length; i++) {
    if (glob[i] === "\\") i++;
    else if (glob[i] === "{") depth++;
    else if (glob[i] === "}" && --depth === 0) return i;
  }
  return -1;
}

/** Split on the commas outside nested braces. */
function splitAlternatives(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "\\") i++;
    else if (body[i] === "{") depth++;
    else if (body[i] === "}") depth--;
    else if (body[i] === "," && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts;
}

/**
 * A glob as a regular expression source (no anchors): `*` and `?` stop at
 * "/", `**` spans directories, `[...]` classes, `\` escapes, and with
 * `braces` (rg and fd globs, not .gitignore) `{a,b}` alternatives.
 */
export function globToRegExpSource(glob: string, braces = false): string {
  let re = "";
  let i = 0;
  while (i < glob.length) {
    const c = glob[i];
    if (c === "{" && braces) {
      const close = closingBrace(glob, i);
      if (close === -1) {
        re += "\\{";
        i++;
        continue;
      }
      const alternatives = splitAlternatives(glob.slice(i + 1, close)).map((part) => globToRegExpSource(part, true));
      re += `(?:${alternatives.join("|")})`;
      i = close + 1;
    } else if (c === "*") {
      if (glob[i + 1] === "*") {
        const atSegmentStart = i === 0 || glob[i - 1] === "/";
        const atSegmentEnd = i + 2 === glob.length || glob[i + 2] === "/";
        if (atSegmentStart && atSegmentEnd) {
          if (i + 2 === glob.length) {
            re += ".*";
            i += 2;
          } else {
            re += "(?:.*/)?";
            i += 3;
          }
          continue;
        }
        re += "[^/]*";
        i += 2;
        continue;
      }
      re += "[^/]*";
      i++;
    } else if (c === "?") {
      re += "[^/]";
      i++;
    } else if (c === "[") {
      let j = i + 1;
      if (glob[j] === "!" || glob[j] === "^") j++;
      if (glob[j] === "]") j++;
      while (j < glob.length && glob[j] !== "]") j++;
      if (j >= glob.length) {
        re += "\\[";
        i++;
        continue;
      }
      let body = glob.slice(i + 1, j);
      let negated = false;
      if (body[0] === "!" || body[0] === "^") {
        negated = true;
        body = body.slice(1);
      }
      body = body.replace(/\\/g, "\\\\").replace(/\[/g, "\\[").replace(/]/g, "\\]");
      re += negated ? `[^/${body}]` : `(?![/])[${body}]`;
      i = j + 1;
    } else if (c === "\\" && i + 1 < glob.length) {
      re += escapeRegExp(glob[i + 1]);
      i += 2;
    } else {
      re += escapeRegExp(c);
      i++;
    }
  }
  return re;
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * rg's `--glob` filter (gitignore semantics plus braces): without "/" it
 * matches the name at any depth, with "/" the whole relative path.
 */
export class GlobMatcher {
  private readonly regex: RegExp;

  constructor(glob: string) {
    let pattern = glob.endsWith("/") ? glob.slice(0, -1) : glob;
    const anchored = pattern.includes("/");
    if (pattern.startsWith("/")) pattern = pattern.slice(1);
    const source = globToRegExpSource(pattern, true);
    this.regex = new RegExp(anchored ? `^${source}$` : `(?:^|/)${source}$`);
  }

  /** `relativePath` uses "/" separators. */
  matches(relativePath: string): boolean {
    return this.regex.test(relativePath);
  }
}

interface IgnoreRule {
  regex: RegExp;
  negated: boolean;
  dirOnly: boolean;
}

/** The rules of one ignore file, relative to its directory. */
class IgnoreFile {
  constructor(
    readonly base: string,
    private readonly rules: IgnoreRule[],
  ) {}

  static parse(base: string, text: string): IgnoreFile | null {
    const rules: IgnoreRule[] = [];
    for (let line of text.split(/\r?\n/)) {
      if (!line || line.startsWith("#")) continue;
      // Trailing spaces are dropped unless escaped.
      let end = line.length;
      while (end > 0 && line[end - 1] === " " && line[end - 2] !== "\\") end--;
      line = line.slice(0, end);
      if (!line) continue;
      let negated = false;
      if (line.startsWith("!")) {
        negated = true;
        line = line.slice(1);
      } else if (line.startsWith("\\!") || line.startsWith("\\#")) {
        line = line.slice(1);
      }
      let dirOnly = false;
      if (line.endsWith("/")) {
        dirOnly = true;
        line = line.slice(0, -1);
      }
      if (!line) continue;
      const anchored = line.includes("/");
      if (line.startsWith("/")) line = line.slice(1);
      const source = globToRegExpSource(line);
      try {
        rules.push({ regex: new RegExp(anchored ? `^${source}$` : `(?:^|/)${source}$`), negated, dirOnly });
      } catch {
        /* an unusable line is skipped, as git does */
      }
    }
    return rules.length > 0 ? new IgnoreFile(base, rules) : null;
  }

  /** true: ignored, false: re-included, undefined: no rule matched. */
  verdict(absolutePath: string, isDir: boolean): boolean | undefined {
    const relative = path.relative(this.base, absolutePath).split(path.sep).join("/");
    if (!relative || relative.startsWith("../")) return undefined;
    let result: boolean | undefined;
    for (const rule of this.rules) {
      if (rule.dirOnly && !isDir) continue;
      if (rule.regex.test(relative)) result = !rule.negated;
    }
    return result;
  }
}

async function readIgnoreFiles(dir: string, names: string[]): Promise<IgnoreFile[]> {
  const files: IgnoreFile[] = [];
  for (const name of names) {
    let text: string;
    try {
      text = await readFile(path.join(dir, name), "utf-8");
    } catch {
      continue;
    }
    const parsed = IgnoreFile.parse(dir, text);
    if (parsed) files.push(parsed);
  }
  return files;
}

function isIgnored(stack: IgnoreFile[], absolutePath: string, isDir: boolean): boolean {
  let ignored = false;
  for (const file of stack) {
    const verdict = file.verdict(absolutePath, isDir);
    if (verdict !== undefined) ignored = verdict;
  }
  return ignored;
}

/** The directory holding `.git` at or above `dir`, if any. */
export async function findRepoRoot(dir: string): Promise<string | undefined> {
  for (let current = dir; ; ) {
    try {
      await stat(path.join(current, ".git"));
      return current;
    } catch {
      /* not here */
    }
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

export interface WalkEntry {
  /** Absolute path. */
  path: string;
  /** Relative to the walk's root, with "/" separators. */
  relative: string;
  isDirectory: boolean;
  isSymbolicLink: boolean;
}

export interface WalkOptions {
  signal?: AbortSignal;
  /** When `.gitignore` files apply: only inside a git repository (rg), or always (fd --no-require-git). */
  gitignore: "repo" | "always";
  /** Ignore files that always apply, e.g. [".ignore", ".rgignore"]. */
  ignoreFiles: string[];
}

/**
 * Every entry below `root` (not `root` itself), depth first, entries sorted
 * by name; ignored directories are not entered.
 */
export async function* walkTree(root: string, options: WalkOptions): AsyncGenerator<WalkEntry> {
  const repoRoot = await findRepoRoot(root);
  const useGitignore = options.gitignore === "always" || repoRoot !== undefined;
  const names = useGitignore ? [".gitignore", ...options.ignoreFiles] : options.ignoreFiles;

  // Ignore files of the directories above the root, from the repository root down.
  const stack: IgnoreFile[] = [];
  if (repoRoot && repoRoot !== root) {
    const ancestors: string[] = [];
    for (let dir = path.dirname(root); ; dir = path.dirname(dir)) {
      ancestors.unshift(dir);
      if (dir === repoRoot || path.dirname(dir) === dir) break;
    }
    for (const dir of ancestors) stack.push(...(await readIgnoreFiles(dir, names)));
  }

  async function* visit(dir: string, relativeDir: string, inherited: IgnoreFile[]): AsyncGenerator<WalkEntry> {
    if (options.signal?.aborted) throw new Error("Operation aborted");
    const rules = [...inherited, ...(await readIgnoreFiles(dir, names))];
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (ALWAYS_SKIPPED.has(entry.name)) continue;
      const absolute = path.join(dir, entry.name);
      const isDirectory = entry.isDirectory();
      if (isIgnored(rules, absolute, isDirectory)) continue;
      const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      yield { path: absolute, relative, isDirectory, isSymbolicLink: entry.isSymbolicLink() };
      if (isDirectory) yield* visit(absolute, relative, rules);
    }
  }

  yield* visit(root, "", stack);
}
