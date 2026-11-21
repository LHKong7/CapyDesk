/**
 * How the file tools turn the path a model gives into a file.
 *
 * Expansion ("~", a leading "@", unicode spaces, file:// URLs) is
 * `resolveToolPath` from lib/workspace/paths.ts, the same function the
 * workspace boundary judges paths with, so a tool never opens another file
 * than the one the boundary checked. This file adds pi's fallbacks for
 * macOS screenshot names, which only the read tool uses.
 *
 * Adapted from pi-coding-agent (MIT), dist/core/tools/path-utils.js.
 */
import { constants } from "node:fs";
import { access, lstat } from "node:fs/promises";
import path from "node:path";

import { resolveToolPath } from "../../lib/workspace/paths";

/** Resolve a tool path against `cwd` (absolute, normalized; not followed through symlinks). */
export function resolveToCwd(filePath: string, cwd: string): string {
  return resolveToolPath(filePath, cwd);
}

export async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

const NARROW_NO_BREAK_SPACE = " ";

/** macOS puts a narrow no-break space before AM/PM in screenshot names. */
function macOSScreenshotVariant(name: string): string {
  return name.replace(/ (AM|PM)\./gi, `${NARROW_NO_BREAK_SPACE}$1.`);
}

/** macOS stores file names decomposed (NFD). */
function nfdVariant(name: string): string {
  return name.normalize("NFD");
}

/** macOS uses U+2019 in screenshot names such as "Capture d’écran"; people type U+0027. */
function curlyQuoteVariant(name: string): string {
  return name.replace(/'/g, "’");
}

async function isPlainEntry(filePath: string): Promise<boolean> {
  try {
    return !(await lstat(filePath)).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * The read tool's path: `resolveToCwd`, or, when that does not exist, the
 * first existing macOS spelling of the file name (narrow space before
 * AM/PM, NFD, curly apostrophe, NFD plus curly apostrophe), as pi does.
 *
 * Unlike pi, only the file name is varied (never a directory) and a variant
 * that is a symbolic link is not taken: the boundary judged the path as
 * given, and a variant must stay in the directory it judged.
 */
export async function resolveReadPath(filePath: string, cwd: string): Promise<string> {
  const resolved = resolveToCwd(filePath, cwd);
  if (await pathExists(resolved)) return resolved;

  const dir = path.dirname(resolved);
  const name = path.basename(resolved);
  const nfd = nfdVariant(name);
  const variants = [macOSScreenshotVariant(name), nfd, curlyQuoteVariant(name), curlyQuoteVariant(nfd)];
  for (const variant of variants) {
    if (variant === name) continue;
    const candidate = path.join(dir, variant);
    if (await isPlainEntry(candidate)) return candidate;
  }
  return resolved;
}
