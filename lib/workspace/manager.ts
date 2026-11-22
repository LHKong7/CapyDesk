/**
 * WorkspaceManager — the workspaces on this server (server-only).
 *
 *   <stateDir>/workspaces/<id>/
 *     workspace.json   name, kind, path (attached), description, snapshots, createdAt
 *     files/           a managed workspace's contents
 *     trash/           files deleted from the file panel
 *
 * The home workspace ("home") is built in: the directory agents have always
 * worked in (CAPYDESK_AGENT_CWD or the home directory). It isn't stored.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  HOME_WORKSPACE_ID,
  isWorkspaceId,
  keepDaysValue,
  workspaceText,
  WORKSPACE_LIMITS,
  type LaunchWorkspace,
  type WorkspaceGrant,
  type WorkspaceInfo,
} from "./workspace-config";
import { isWithin, realpathDeep } from "./paths";
import { envSetting } from "../system/env";

const SYSTEM_DIRS = ["/bin", "/boot", "/dev", "/etc", "/lib", "/lib32", "/lib64", "/libx32", "/proc", "/run", "/sbin", "/snap", "/sys", "/usr", "/var"];
const SIZE_TTL_MS = 30_000;
const SIZE_MAX_ENTRIES = 50_000;
const MAX_WORKSPACES = 200;

type Json = Record<string, unknown>;

export interface WorkspaceManagerOptions {
  stateDir: string;
  /** Directories under which existing folders may be attached; default CAPYDESK_WORKSPACE_ROOTS or the home directory. */
  roots?: string[];
  /** The home workspace's directory; default CAPYDESK_AGENT_CWD or the home directory. */
  homePath?: string;
  log?: (message: string) => void;
}

/** CAPYDESK_WORKSPACE_ROOTS (separated like PATH), or the home directory. */
export function workspaceRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const configured = (envSetting("WORKSPACE_ROOTS", env) ?? "").split(path.delimiter).map((item) => item.trim()).filter(Boolean);
  return configured.length ? configured : [os.homedir()];
}

function readJson(file: string): Json | null {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : null;
  } catch {
    return null;
  }
}

function writeJson(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2));
  fs.renameSync(`${file}.tmp`, file);
}

/** Move a file or directory, also across filesystems. */
export function moveAcross(source: string, target: string) {
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  try {
    fs.renameSync(source, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    fs.cpSync(source, target, { recursive: true, errorOnExist: true, verbatimSymlinks: true });
    fs.rmSync(source, { recursive: true, force: true });
  }
}

function isCreatedFor(value: unknown): value is { kind: "agent"; id: string } {
  const record = value as { kind?: unknown; id?: unknown } | null;
  return typeof record === "object" && record !== null && record.kind === "agent" && typeof record.id === "string";
}

export const stamp = () => new Date().toISOString().replace(/[:.]/g, "-");

export class WorkspaceManager {
  readonly stateDir: string;
  private readonly realStateDir: string;
  private readonly roots: string[];
  private readonly homePath: string;
  private readonly log: (message: string) => void;
  private readonly workspaces = new Map<string, WorkspaceInfo>();
  private readonly sizes = new Map<string, { size: number | null; at: number }>();
  private lastCreatedAt = 0;

  constructor(options: WorkspaceManagerOptions) {
    this.stateDir = options.stateDir;
    this.log = options.log ?? (() => {});
    fs.mkdirSync(this.stateDir, { recursive: true });
    this.realStateDir = fs.realpathSync(this.stateDir);
    this.roots = (options.roots ?? workspaceRoots()).flatMap((root) => {
      try {
        return [fs.realpathSync(root)];
      } catch {
        this.log(`workspace root ${root} does not exist; ignored`);
        return [];
      }
    });
    this.homePath = options.homePath ?? envSetting("AGENT_CWD") ?? os.homedir();
    this.load();
  }

  private get directory() {
    return path.join(this.stateDir, "workspaces");
  }

  /** `<stateDir>/workspaces/<id>`: the workspace's record, managed files, activity, history and trash. */
  recordDir(id: string): string {
    if (!isWorkspaceId(id)) throw new Error("工作区标识无效。");
    return path.join(this.directory, id);
  }

  private load() {
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(this.directory);
    } catch {
      /* none yet */
    }
    for (const id of entries) {
      if (!isWorkspaceId(id) || id === HOME_WORKSPACE_ID) continue;
      const stored = readJson(path.join(this.recordDir(id), "workspace.json"));
      if (!stored) continue;
      try {
        const name = workspaceText(stored.name, WORKSPACE_LIMITS.name, "名称", true)!;
        const kind = stored.kind === "attached" ? "attached" : "managed";
        const location = kind === "managed" ? path.join(this.recordDir(id), "files") : String(stored.path ?? "");
        if (kind === "attached" && !path.isAbsolute(location)) throw new Error("bad path");
        this.workspaces.set(id, {
          id,
          name,
          description: workspaceText(stored.description, WORKSPACE_LIMITS.description, "描述"),
          kind,
          path: location,
          snapshots: typeof stored.snapshots === "boolean" ? stored.snapshots : kind === "managed",
          ...(keepDaysValue(stored.keepDays) !== undefined ? { keepDays: keepDaysValue(stored.keepDays) } : {}),
          ...(isCreatedFor(stored.createdFor) ? { createdFor: { kind: "agent" as const, id: stored.createdFor.id } } : {}),
          createdAt: typeof stored.createdAt === "number" ? stored.createdAt : 0,
        });
      } catch (error) {
        this.log(`ignoring invalid workspace ${id}: ${(error as Error).message}`);
      }
    }
  }

  private save(workspace: WorkspaceInfo) {
    const { id, name, description, kind, snapshots, keepDays, createdAt, createdFor } = workspace;
    writeJson(path.join(this.recordDir(id), "workspace.json"), {
      id, name, description, kind, ...(kind === "attached" ? { path: workspace.path } : {}), snapshots, createdAt,
      ...(keepDays !== undefined ? { keepDays } : {}),
      ...(createdFor ? { createdFor } : {}),
    });
  }

  private home(): WorkspaceInfo {
    let location = path.resolve(this.homePath);
    try {
      location = fs.realpathSync(location);
    } catch {
      /* reported when an agent starts there */
    }
    return { id: HOME_WORKSPACE_ID, name: "主目录", kind: "attached", path: location, snapshots: false, createdAt: 0, builtin: true };
  }

  /** The home workspace first, then the others in creation order. */
  list(): WorkspaceInfo[] {
    const others = [...this.workspaces.values()].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    return [this.home(), ...others];
  }

  get(id: string): WorkspaceInfo | undefined {
    return id === HOME_WORKSPACE_ID ? this.home() : this.workspaces.get(id);
  }

  require(id: string): WorkspaceInfo {
    const workspace = this.get(id);
    if (!workspace) throw new Error("这个工作区已不存在。");
    return workspace;
  }

  has(id: string): boolean {
    return id === HOME_WORKSPACE_ID || this.workspaces.has(id);
  }

  private newId(): string {
    for (;;) {
      const id = `ws-${randomBytes(4).toString("hex")}`;
      if (!this.has(id) && !fs.existsSync(this.recordDir(id))) return id;
    }
  }

  /** Creation time, strictly increasing so the list keeps creation order. */
  private now(): number {
    this.lastCreatedAt = Math.max(Date.now(), this.lastCreatedAt + 1, ...[...this.workspaces.values()].map((w) => w.createdAt + 1));
    return this.lastCreatedAt;
  }

  private checkCount() {
    if (this.workspaces.size >= MAX_WORKSPACES) throw new Error(`最多只能有 ${MAX_WORKSPACES} 个工作区。`);
  }

  /** A new managed workspace (an empty folder under the state directory). */
  create(input: { name: unknown; description?: unknown; snapshots?: unknown; createdFor?: WorkspaceInfo["createdFor"] }): WorkspaceInfo {
    this.checkCount();
    const id = this.newId();
    const workspace: WorkspaceInfo = {
      id,
      name: workspaceText(input.name, WORKSPACE_LIMITS.name, "名称", true)!,
      description: workspaceText(input.description, WORKSPACE_LIMITS.description, "描述"),
      kind: "managed",
      path: path.join(this.recordDir(id), "files"),
      snapshots: typeof input.snapshots === "boolean" ? input.snapshots : true,
      createdAt: this.now(),
      ...(input.createdFor ? { createdFor: input.createdFor } : {}),
    };
    fs.mkdirSync(workspace.path, { recursive: true, mode: 0o700 });
    this.save(workspace);
    this.workspaces.set(id, workspace);
    this.log(`created workspace ${id} (${workspace.name})`);
    return workspace;
  }

  /** Why `target` (a real path) can't be attached, or null. `checkRoots` is off for upgrades of existing settings. */
  private attachProblem(target: string, checkRoots: boolean): string | null {
    if (target === "/") return "不能关联根目录。";
    if (SYSTEM_DIRS.some((dir) => isWithin(dir, target))) return "不能关联系统目录。";
    if (isWithin(this.realStateDir, target)) return "不能关联 CapyDesk 的状态目录。";
    if (checkRoots && !this.roots.some((root) => isWithin(root, target))) {
      return `只能关联这些目录之下的文件夹：${this.roots.join("、") || "（没有允许的目录）"}。`;
    }
    return null;
  }

  private realDirectory(input: unknown): string {
    if (typeof input !== "string" || !path.isAbsolute(input) || input.length > 1024 || input.includes("\0")) {
      throw new Error("请填写目录的绝对路径。");
    }
    let target: string;
    try {
      target = fs.realpathSync(input);
    } catch {
      throw new Error(`目录 ${input} 不存在。`);
    }
    if (!fs.statSync(target).isDirectory()) throw new Error(`${input} 不是目录。`);
    return target;
  }

  /** Attach an existing directory under the allowed roots. */
  attach(input: { name?: unknown; path: unknown; description?: unknown; snapshots?: unknown }): WorkspaceInfo {
    this.checkCount();
    const target = this.realDirectory(input.path);
    const problem = this.attachProblem(target, true);
    if (problem) throw new Error(problem);
    const existing = [...this.workspaces.values()].find((workspace) => workspace.kind === "attached" && workspace.path === target);
    if (existing) throw new Error(`这个目录已经是工作区“${existing.name}”。`);
    const id = this.newId();
    const workspace: WorkspaceInfo = {
      id,
      name: workspaceText(input.name ?? path.basename(target), WORKSPACE_LIMITS.name, "名称", true)!,
      description: workspaceText(input.description, WORKSPACE_LIMITS.description, "描述"),
      kind: "attached",
      path: target,
      snapshots: typeof input.snapshots === "boolean" ? input.snapshots : false,
      createdAt: this.now(),
    };
    this.save(workspace);
    this.workspaces.set(id, workspace);
    this.log(`attached workspace ${id} at ${target}`);
    return workspace;
  }

  /**
   * The workspace for a directory an agent already worked in before
   * workspaces existed (its `cwd`): reused if attached, attached otherwise.
   * Returns null when the directory can't be a workspace.
   */
  adopt(directory: string, name: string): WorkspaceInfo | null {
    let target: string;
    try {
      target = this.realDirectory(directory);
    } catch {
      return null;
    }
    const home = this.home();
    if (target === home.path) return home;
    const existing = [...this.workspaces.values()].find((workspace) => workspace.kind === "attached" && workspace.path === target);
    if (existing) return existing;
    if (this.attachProblem(target, false)) return null;
    const id = this.newId();
    const workspace: WorkspaceInfo = {
      id,
      name: workspaceText([...name].slice(0, WORKSPACE_LIMITS.name).join(""), WORKSPACE_LIMITS.name, "名称") ?? path.basename(target),
      kind: "attached",
      path: target,
      snapshots: false,
      createdAt: this.now(),
    };
    this.save(workspace);
    this.workspaces.set(id, workspace);
    return workspace;
  }

  update(id: string, input: { name?: unknown; description?: unknown; snapshots?: unknown; keepDays?: unknown }): WorkspaceInfo {
    const workspace = this.require(id);
    if (workspace.builtin) throw new Error("主目录工作区不能修改。");
    const next: WorkspaceInfo = {
      ...workspace,
      ...(input.name !== undefined ? { name: workspaceText(input.name, WORKSPACE_LIMITS.name, "名称", true)! } : {}),
      ...(input.description !== undefined ? { description: workspaceText(input.description, WORKSPACE_LIMITS.description, "描述") } : {}),
      ...(typeof input.snapshots === "boolean" ? { snapshots: input.snapshots } : {}),
    };
    if (input.keepDays !== undefined) {
      const keepDays = keepDaysValue(input.keepDays);
      if (keepDays === undefined) throw new Error("版本保留天数无效。");
      next.keepDays = keepDays;
    }
    this.save(next);
    this.workspaces.set(id, next);
    return next;
  }

  /**
   * Delete a workspace. A managed one's files go to `<stateDir>/trash/`; an
   * attached one is only forgotten (its directory is left alone).
   */
  delete(id: string): string | null {
    const workspace = this.require(id);
    if (workspace.builtin) throw new Error("主目录工作区不能删除。");
    this.workspaces.delete(id);
    this.sizes.delete(id);
    const record = this.recordDir(id);
    if (!fs.existsSync(record)) return null;
    const target = path.join(this.stateDir, "trash", `workspace-${id}-${stamp()}`);
    moveAcross(record, target);
    this.log(`deleted workspace ${id}; ${workspace.kind === "managed" ? "files" : "records"} moved to ${target}`);
    return target;
  }

  /** The directories under which folders can be attached, or the subfolders of one of them. */
  browse(input?: unknown): { path: string | null; parent: string | null; entries: { name: string; path: string }[] } {
    if (input === undefined || input === null || input === "") {
      return { path: null, parent: null, entries: this.roots.map((root) => ({ name: root, path: root })) };
    }
    const target = this.realDirectory(input);
    if (!this.roots.some((root) => isWithin(root, target))) throw new Error("这个目录不在允许关联的范围内。");
    let names: fs.Dirent[] = [];
    try {
      names = fs.readdirSync(target, { withFileTypes: true });
    } catch {
      throw new Error("无法读取这个目录。");
    }
    const entries = names
      .filter((entry) => entry.isDirectory() && !isWithin(this.realStateDir, path.join(target, entry.name)))
      .map((entry) => ({ name: entry.name, path: path.join(target, entry.name) }))
      .sort((a, b) => Number(a.name.startsWith(".")) - Number(b.name.startsWith(".")) || a.name.localeCompare(b.name))
      .slice(0, 500);
    const isRoot = this.roots.includes(target);
    return { path: target, parent: isRoot ? null : path.dirname(target), entries };
  }

  /** Bytes used by a managed workspace, measured with a cap and cached briefly. */
  size(id: string): number | null {
    const workspace = this.get(id);
    if (!workspace || workspace.kind !== "managed") return null;
    const cached = this.sizes.get(id);
    if (cached && Date.now() - cached.at < SIZE_TTL_MS) return cached.size;
    let total = 0;
    let entries = 0;
    const walk = (dir: string): boolean => {
      let items: fs.Dirent[];
      try {
        items = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return true;
      }
      for (const item of items) {
        if (++entries > SIZE_MAX_ENTRIES) return false;
        const full = path.join(dir, item.name);
        if (item.isDirectory()) {
          if (!walk(full)) return false;
        } else if (item.isFile()) {
          try {
            total += fs.statSync(full).size;
          } catch {
            /* gone */
          }
        }
      }
      return true;
    };
    const size = walk(workspace.path) ? total : null;
    this.sizes.set(id, { size, at: Date.now() });
    return size;
  }

  /** The real directory of a workspace, created first for a managed one. */
  root(id: string): string {
    const workspace = this.require(id);
    if (workspace.kind === "managed") fs.mkdirSync(workspace.path, { recursive: true, mode: 0o700 });
    try {
      return fs.realpathSync(workspace.path);
    } catch {
      throw new Error(`工作区“${workspace.name}”的目录 ${workspace.path} 不存在。`);
    }
  }

  /** The state directory as a real path (hidden from the file panel and from bounded agents). */
  get realState(): string {
    return this.realStateDir;
  }

  /**
   * The workspaces one agent works with when its process starts: the primary one
   * (its working directory, writable) and the extra ones. Missing ones are
   * skipped; without a usable primary workspace the agent works in home.
   */
  launch(primary: string, extra: WorkspaceGrant[] = []): LaunchWorkspace[] {
    const result: LaunchWorkspace[] = [];
    const add = (id: string, access: WorkspaceGrant["access"], isPrimary: boolean) => {
      if (result.some((item) => item.id === id)) return;
      const workspace = this.get(id);
      if (!workspace) {
        this.log(`workspace ${id} no longer exists; skipped`);
        return;
      }
      let location = workspace.path;
      try {
        location = this.root(id);
      } catch {
        if (!isPrimary) return;
      }
      result.push({ id, name: workspace.name, path: location, access, ...(isPrimary ? { primary: true } : {}) });
    };
    add(primary, "write", true);
    if (!result.length) add(HOME_WORKSPACE_ID, "write", true);
    for (const grant of extra) add(grant.id, grant.access, false);
    return result;
  }

  /** The workspace a real path lies in (the deepest one), for activity records. */
  locate(target: string): { workspace: WorkspaceInfo; relative: string } | null {
    const real = realpathDeep(target);
    let best: { workspace: WorkspaceInfo; root: string } | null = null;
    for (const workspace of this.list()) {
      let root: string;
      try {
        root = fs.realpathSync(workspace.path);
      } catch {
        continue;
      }
      if (isWithin(root, real) && (!best || root.length > best.root.length)) best = { workspace, root };
    }
    return best ? { workspace: best.workspace, relative: path.relative(best.root, real).split(path.sep).join("/") } : null;
  }
}
