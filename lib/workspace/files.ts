/**
 * File panel operations on one workspace (server-only): list, read, upload,
 * create folders, rename and delete (into the workspace's trash).
 *
 * Every path arrives relative to the workspace root and is resolved on the
 * server (lib/workspace/paths.ts): no "..", no absolute paths, and symlinks
 * that point outside the root are refused. CapyDesk's state directory is
 * never reachable, even when a workspace contains it.
 */
import fs from "node:fs";
import path from "node:path";

import type { ChangeActor } from "./activity";
import { isWithin, resolveInside } from "./paths";
import { moveAcross, stamp } from "./manager";
import { isEntryName, NOTES_FILE, workspaceRelativePath, WORKSPACE_LIMITS } from "./workspace-config";

const MAX_ENTRIES = 2000;
const TEXT_LIMIT = 1024 * 1024;
const IMAGE_LIMIT = 10 * 1024 * 1024;
const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml",
};

export interface FileEntry {
  name: string;
  type: "file" | "dir" | "link" | "other";
  size: number;
  mtime: number;
  /** The newest recorded change (for a folder: of anything inside), from the workspace's activity. */
  change?: { by: ChangeActor; at: number; tool: string };
}

export interface DirListing {
  /** The listed directory, relative to the root ("" is the root). */
  path: string;
  entries: FileEntry[];
  truncated: boolean;
  /** Entries left out on purpose (dotfiles in the home workspace, credential folders). */
  hidden?: number;
}

export type FileContent =
  | { path: string; kind: "text"; text: string; size: number; truncated: boolean; mtime: number }
  | { path: string; kind: "image"; mimeType: string; data: string; size: number; mtime: number }
  | { path: string; kind: "binary"; size: number; mtime: number };

/** One workspace as the file operations see it. */
export interface FileScope {
  /** Real path of the workspace root. */
  root: string;
  /** Real path of CapyDesk's state directory. */
  stateDir: string;
  /** Where deleted files go. */
  trashDir: string;
  /** Hide everything whose name starts with "." (the home workspace: dotfiles hold configs and keys). */
  hideDotfiles?: boolean;
}

/** Where credentials usually live: never shown in the file panel, in any workspace. */
const SENSITIVE = new Set([
  ".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".netrc", ".git-credentials",
  ".password-store", ".pgpass", ".npmrc", ".pypirc", ".vault-token",
]);

/** Whether a path (segments relative to the root) is off limits for the file panel. */
function hidden(scope: FileScope, segments: string[]): boolean {
  return segments.some((segment) => SENSITIVE.has(segment) || (scope.hideDotfiles === true && segment.startsWith(".")));
}

const OFF_LIMITS = "这个位置不能在文件面板里访问。";

function segmentsOf(relative: unknown): string[] {
  const segments = workspaceRelativePath(relative);
  if (!segments) throw new Error("路径无效。");
  return segments;
}

/** The real path for `relative`, refusing the state directory (unless the whole workspace lives there). */
function locate(scope: FileScope, relative: unknown): { real: string; segments: string[] } {
  const segments = segmentsOf(relative);
  if (hidden(scope, segments)) throw new Error(OFF_LIMITS);
  const real = resolveInside(scope.root, segments);
  if (!isWithin(scope.stateDir, scope.root) && isWithin(scope.stateDir, real)) throw new Error(OFF_LIMITS);
  // Also where it really is: a symlink inside the workspace may point at ~/.ssh.
  if (hidden(scope, path.relative(scope.root, real).split(path.sep).filter(Boolean))) throw new Error(OFF_LIMITS);
  return { real, segments };
}

const display = (segments: string[]) => segments.join("/");

/**
 * The entry itself at `relative` (its parent resolved, its own name kept),
 * so renaming or deleting a symlink acts on the link, not on what it points to.
 */
function entryOf(scope: FileScope, relative: unknown): { path: string; segments: string[] } {
  const segments = segmentsOf(relative);
  if (!segments.length) throw new Error("不能对工作区的根目录这样做。");
  if (hidden(scope, segments)) throw new Error(OFF_LIMITS);
  const parent = locate(scope, display(segments.slice(0, -1))).real;
  const full = path.join(parent, segments.at(-1)!);
  if (!isWithin(scope.stateDir, scope.root) && isWithin(scope.stateDir, full)) throw new Error(OFF_LIMITS);
  return { path: full, segments };
}

export function listDir(scope: FileScope, relative: unknown): DirListing {
  const { real, segments } = locate(scope, relative);
  let items: fs.Dirent[];
  try {
    items = fs.readdirSync(real, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new Error(code === "ENOTDIR" ? "这不是文件夹。" : code === "ENOENT" ? "文件夹不存在。" : "无法读取这个文件夹。");
  }
  const hideState = !isWithin(scope.stateDir, scope.root);
  const entries: FileEntry[] = [];
  let hiddenCount = 0;
  for (const item of items) {
    const full = path.join(real, item.name);
    if (hideState && isWithin(scope.stateDir, full)) continue;
    if (hidden(scope, [item.name])) {
      hiddenCount++;
      continue;
    }
    let stat: fs.Stats | null = null;
    try {
      stat = fs.lstatSync(full);
    } catch {
      continue;
    }
    const type = stat.isDirectory() ? "dir" : stat.isFile() ? "file" : stat.isSymbolicLink() ? "link" : "other";
    entries.push({ name: item.name, type, size: stat.isFile() ? stat.size : 0, mtime: stat.mtimeMs });
  }
  // NOTES.md first, then folders, then files.
  const rank = (entry: FileEntry) => (segments.length === 0 && entry.name === NOTES_FILE ? 0 : entry.type === "dir" ? 1 : 2);
  entries.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  return {
    path: display(segments),
    entries: entries.slice(0, MAX_ENTRIES),
    truncated: entries.length > MAX_ENTRIES,
    ...(hiddenCount ? { hidden: hiddenCount } : {}),
  };
}

function looksBinary(buffer: Buffer): boolean {
  const sample = buffer.subarray(0, 8192);
  return sample.includes(0);
}

export function readFile(scope: FileScope, relative: unknown): FileContent {
  const { real, segments } = locate(scope, relative);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(real);
  } catch {
    throw new Error("文件不存在。");
  }
  if (!stat.isFile()) throw new Error("这不是文件。");
  const base = { path: display(segments), size: stat.size, mtime: stat.mtimeMs };
  const mimeType = IMAGE_TYPES[path.extname(real).toLowerCase()];
  if (mimeType) {
    if (stat.size > IMAGE_LIMIT) return { ...base, kind: "binary" };
    return { ...base, kind: "image", mimeType, data: fs.readFileSync(real).toString("base64") };
  }
  const fd = fs.openSync(real, "r");
  try {
    const buffer = Buffer.alloc(Math.min(stat.size, TEXT_LIMIT));
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const content = buffer.subarray(0, read);
    if (looksBinary(content)) return { ...base, kind: "binary" };
    return { ...base, kind: "text", text: content.toString("utf8"), truncated: stat.size > read };
  } finally {
    fs.closeSync(fd);
  }
}

function decodeBase64(data: unknown): Buffer {
  if (typeof data !== "string" || data.length % 4 === 1 || /[^A-Za-z0-9+/=]/.test(data)) throw new Error("文件内容无效。");
  const bytes = Buffer.from(data, "base64");
  if (bytes.length > WORKSPACE_LIMITS.upload) throw new Error("文件太大（最多 25 MiB）。");
  return bytes;
}

/** Save an uploaded file into a folder. Returns its path relative to the root. */
export function uploadFile(scope: FileScope, folder: unknown, name: unknown, data: unknown, overwrite = false): string {
  if (!isEntryName(name)) throw new Error("文件名无效。");
  const { real, segments } = locate(scope, folder);
  if (!fs.statSync(real, { throwIfNoEntry: false })?.isDirectory()) throw new Error("目标文件夹不存在。");
  const target = entryOf(scope, display([...segments, name]));
  const existing = fs.lstatSync(target.path, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) throw new Error("已有同名的文件夹或链接。");
  if (existing && !overwrite) throw new Error("已有同名文件。");
  const bytes = decodeBase64(data);
  const temporary = path.join(path.dirname(target.path), `.${name}.${process.pid}.upload`);
  fs.writeFileSync(temporary, bytes, { flag: "w", mode: 0o644 });
  fs.renameSync(temporary, target.path);
  return display(target.segments);
}

/** Write a text file (e.g. the group notes), creating folders as needed. */
export function writeText(scope: FileScope, relative: unknown, text: string, { overwrite = true } = {}): string {
  const { real, segments } = locate(scope, relative);
  if (!overwrite && fs.existsSync(real)) return display(segments);
  fs.mkdirSync(path.dirname(real), { recursive: true });
  fs.writeFileSync(real, text);
  return display(segments);
}

export function makeDir(scope: FileScope, folder: unknown, name: unknown): string {
  if (!isEntryName(name)) throw new Error("文件夹名无效。");
  const { segments } = locate(scope, folder);
  const target = entryOf(scope, display([...segments, name]));
  if (fs.lstatSync(target.path, { throwIfNoEntry: false })) throw new Error("已有同名的文件或文件夹。");
  fs.mkdirSync(target.path);
  return display(target.segments);
}

/** Rename or move within the workspace. */
export function movePath(scope: FileScope, from: unknown, to: unknown): string {
  const source = entryOf(scope, from);
  const target = entryOf(scope, to);
  if (!fs.lstatSync(source.path, { throwIfNoEntry: false })) throw new Error("文件不存在。");
  if (fs.lstatSync(target.path, { throwIfNoEntry: false })) throw new Error("目标位置已有同名的文件或文件夹。");
  if (isWithin(source.path, target.path)) throw new Error("不能把文件夹移到它自己里面。");
  fs.renameSync(source.path, target.path);
  return display(target.segments);
}

/** Move a file or folder into the workspace's trash. Returns where it went. */
export function deletePath(scope: FileScope, relative: unknown): string {
  const { path: entry, segments } = entryOf(scope, relative);
  if (!fs.lstatSync(entry, { throwIfNoEntry: false })) throw new Error("文件不存在。");
  const target = path.join(scope.trashDir, `${stamp()}-${segments.at(-1)}`);
  moveAcross(entry, target);
  return target;
}
