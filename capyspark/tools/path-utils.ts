/**
 * How the file tools turn the path a model gives into a file.
 *
 * The rules (pi 1.11's: the path as written first, then the spellings macOS
 * and models give the same name) are in lib/workspace/paths.ts, where the
 * workspace boundary, the write guards and the change records use them too,
 * so a tool never opens another file than the one they judged. Tools that
 * open a file check the place they found again with `ctx.checkPath`.
 */
import { constants } from "node:fs";
import { access } from "node:fs/promises";

import { findToolPath, resolveToolPath, toolPathCandidates, type PathCandidate } from "../../lib/workspace/paths";

/** The path as written against `cwd` (absolute, normalized; not followed through symlinks): what `write` creates. */
export function resolveToCwd(filePath: string, cwd: string): string {
  return resolveToolPath(filePath, cwd);
}

/** The existing entry a path names, and the spelling it was found under; the path as written when there is none. */
export function findExisting(filePath: string, cwd: string): PathCandidate {
  return findToolPath(filePath, cwd);
}

/** Every place a path may name, to queue a mutation on before looking (withFileMutationQueues). */
export function mutationPlaces(filePath: string, cwd: string): string[] {
  return toolPathCandidates(filePath, cwd).map((candidate) => candidate.absolutePath);
}

export async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}
