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

/**
 * Expand a path the way CapySpark's file tools (pi's) do (a leading "@" is dropped, "~"
 * is the home directory, relative paths start at `cwd`), then resolve it.
 */
export function resolveToolPath(input: string, cwd: string, home = os.homedir()): string {
  let value = input.replace(/[  -   　]/g, " ");
  if (value.startsWith("@")) value = value.slice(1);
  if (value === "~") value = home;
  else if (value.startsWith("~/")) value = path.join(home, value.slice(2));
  else if (value.startsWith("file://")) value = new URL(value).pathname;
  return path.resolve(cwd, value);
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
