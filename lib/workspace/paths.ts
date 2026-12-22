/**
 * Path checks for workspaces. Node-only and free of Next/React, so both the
 * server (file panel) and CapySpark (workspace boundary) use them.
 *
 * Paths are compared by their real location: symlinks are resolved, and a
 * path that does not exist yet (a file about to be created) is judged by the
 * real path of its deepest existing ancestor plus the rest of the path.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** `child` is `parent` or inside it (both absolute, already resolved). */
export function isWithin(parent: string, child: string): boolean {
  if (child === parent) return true;
  const prefix = parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`;
  return child.startsWith(prefix);
}

/**
 * The real location of `target` (absolute): realpath of its deepest existing
 * ancestor, joined with the segments that don't exist yet. A dangling
 * symlink counts as its target, so it can't be used to create files elsewhere.
 */
export function realpathDeep(target: string): string {
  let current = path.resolve(target);
  const rest: string[] = [];
  for (let hops = 0; hops < 64; hops++) {
    try {
      return path.join(fs.realpathSync(current), ...rest);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    }
    // A dangling symlink: follow it by hand, then keep resolving.
    try {
      const link = fs.readlinkSync(current);
      current = path.resolve(path.dirname(current), link);
      continue;
    } catch {
      /* not a symlink: it doesn't exist */
    }
    const parent = path.dirname(current);
    if (parent === current) return path.join(current, ...rest);
    rest.unshift(path.basename(current));
    current = parent;
  }
  throw new Error("Too many symbolic links.");
}

/** Where a path given to a file tool may lead: how it was spelled, and the place that spelling names. */
export interface PathCandidate {
  spelling: string;
  absolutePath: string;
}

/**
 * Place a tool's path as written: "~" is the home directory, `file://` URLs
 * are decoded, relative paths start at `cwd`. Nothing else is changed (pi
 * 1.11's rule), so a name that starts with "@" or holds a full-width space
 * is found. This is what `write` creates.
 */
export function resolveToolPath(input: string, cwd: string, home = os.homedir()): string {
  let value = input;
  if (value === "~") value = home;
  else if (value.startsWith("~/")) value = path.join(home, value.slice(2));
  else if (value.startsWith("file://")) value = fileURLToPath(value);
  return path.resolve(cwd, value);
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/**
 * `name` and the spellings macOS gives names people and models type
 * otherwise: a narrow no-break space before AM/PM in screenshot names,
 * decomposed (NFD) accents, a curly apostrophe ("Capture d’écran").
 */
function variants(name: string): string[] {
  const decomposed = name.normalize("NFD");
  return [
    name,
    name.replace(/ (AM|PM)\./gi, "\u202F$1."),
    decomposed,
    name.replace(/'/g, "\u2019"),
    decomposed.replace(/'/g, "\u2019"),
  ];
}

/**
 * The places a path may name for a tool that needs an existing entry, in the
 * order tried: as written, its variants, then with its Unicode spaces as
 * plain ones and that spelling's variants (pi's `readCandidates`; a
 * `file://` URL is only tried as written). The first is the path as written.
 */
export function toolPathCandidates(input: string, cwd: string, home = os.homedir()): PathCandidate[] {
  const spellings = input.startsWith("file://") ? [input] : [...variants(input), ...variants(input.replace(UNICODE_SPACES, " "))];
  const candidates = new Map<string, PathCandidate>();
  for (const spelling of spellings) {
    const absolutePath = resolveToolPath(spelling, cwd, home);
    if (!candidates.has(absolutePath)) candidates.set(absolutePath, { spelling, absolutePath });
  }
  return [...candidates.values()];
}

/** An entry is there, whatever it is (a dangling link too); one that can't be asked about counts, so the tool reports why. */
function entryExists(absolutePath: string): boolean {
  try {
    fs.lstatSync(absolutePath);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/** The first place of `input` that names an entry, or the path as written when none does. */
export function findToolPath(input: string, cwd: string, home = os.homedir()): PathCandidate {
  const candidates = toolPathCandidates(input, cwd, home);
  if (candidates.length === 1) return candidates[0];
  return candidates.find((candidate) => entryExists(candidate.absolutePath)) ?? candidates[0];
}

/** Tools that create their file at the path as written; every other file tool works on an existing entry. */
const CREATING_TOOLS = new Set(["write", "create_document"]);

/**
 * The file a tool call is about, exactly as the tool itself finds it. What
 * judges a call (the workspace boundary, the write guards, the change
 * records) must ask here, so it never judges another file than the tool opens.
 */
export function toolTarget(toolName: string, input: string, cwd: string, home = os.homedir()): string {
  return CREATING_TOOLS.has(toolName) ? resolveToolPath(input, cwd, home) : findToolPath(input, cwd, home).absolutePath;
}

/**
 * The real path of `segments` inside a workspace `root` (real path), or an
 * error when it would leave the root, e.g. through a symlink.
 */
export function resolveInside(root: string, segments: string[]): string {
  const target = realpathDeep(path.join(root, ...segments));
  if (!isWithin(root, target)) throw new Error("路径不在这个工作区里。");
  return target;
}
