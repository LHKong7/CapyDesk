/**
 * Version snapshots of a workspace (docs/agent-team-design.md, "版本和撤销"),
 * server-only.
 *
 *   <stateDir>/workspaces/<id>/history.git   a shadow git repository, the workspace as its work tree
 *
 * The user's own .git is never touched (git skips any .git inside the work
 * tree), .gitignore is honored, and files over 10 MiB and heavy folders
 * (node_modules, …) are left out. Each agent run that changed files becomes
 * one commit with just those files; the user's file panel changes are commits
 * of their own. Undoing a run puts its files back as they were before it,
 * and is itself a commit, so it can be undone too.
 *
 * Retention: versions older than the workspace's `keepDays` are dropped
 * (checked at most once a day, after a snapshot), but the newest
 * MIN_VERSIONS always stay. The newest version older than the limit stays
 * too, as the base the later ones undo to. Git's `shallow` file cuts the
 * history there and gc removes what only older versions used; commit ids
 * don't change, so "撤销这一轮的修改" keeps working.
 */
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { KEEP_DAYS, MIN_VERSIONS } from "./workspace-config";

const MAX_FILE = 10 * 1024 * 1024;
const EXCLUDES = ["node_modules/", ".venv/", "__pycache__/", ".cache/", ".next/", "*.pyc"];
const KINDS = ["base", "run", "user", "undo", "restore"] as const;
const PRUNE_EVERY_MS = 24 * 60 * 60 * 1000;
const SIZE_TTL_MS = 60_000;
const noop = () => {};
/** The commit message trailer that says what made a version (versions from when the project was called anywhere have `Anywhere-Kind`). */
const KIND_TRAILER = "CapyDesk-Kind";
export type VersionKind = (typeof KINDS)[number];

export interface VersionInfo {
  commit: string;
  at: number;
  author: string;
  message: string;
  kind: VersionKind;
  files: { path: string; status: "A" | "M" | "D" }[];
}

/** One workspace as the version store sees it. */
export interface VersionScope {
  id: string;
  /** Real path of the work tree. */
  root: string;
  /** Retention in days (0: keep everything); default 30. */
  keepDays?: number;
}

let gitAvailable: boolean | undefined;

/** Versions need git on the server; without it the feature is hidden. */
export function versionsAvailable(): boolean {
  if (gitAvailable === undefined) gitAvailable = spawnSync("git", ["--version"], { stdio: "ignore", timeout: 5_000 }).status === 0;
  return gitAvailable;
}

function run(args: string[], options: { input?: string; encoding?: "buffer" } = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile("git", args, {
      encoding: "buffer",
      maxBuffer: 64 * 1024 * 1024,
      timeout: 60_000,
      // The user's git configuration (hooks, signing, filters) must not apply.
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
    }, (error, stdout, stderr) => {
      if (error) reject(new Error(`git ${args.find((arg) => !arg.startsWith("-")) ?? ""}: ${stderr.toString().trim() || error.message}`));
      else resolve(stdout);
    });
    if (options.input !== undefined) child.stdin?.end(options.input);
  });
}

export class WorkspaceVersions {
  /** One git operation at a time per workspace (git's index lock). */
  private readonly queues = new Map<string, Promise<unknown>>();

  private readonly pruned = new Map<string, number>();
  private readonly sizes = new Map<string, { size: number; at: number }>();
  private readonly now: () => number;
  private readonly minVersions: number;

  constructor(
    private readonly recordDir: (workspaceId: string) => string,
    private readonly log: (message: string) => void = () => {},
    options: { now?: () => number; minVersions?: number } = {},
  ) {
    this.now = options.now ?? Date.now;
    this.minVersions = options.minVersions ?? MIN_VERSIONS;
  }

  private gitDir(id: string) {
    return path.join(this.recordDir(id), "history.git");
  }

  private git(scope: VersionScope, args: string[], input?: string) {
    return run([
      `--git-dir=${this.gitDir(scope.id)}`, `--work-tree=${scope.root}`,
      "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "core.quotePath=false",
      ...args,
    ], input === undefined ? {} : { input });
  }

  private serial<T>(id: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(id) ?? Promise.resolve();
    const next = previous.then(task, task);
    // The queue keeps only the order, not the task's result (a file read from history can be 10 MiB),
    // and an idle workspace's entry goes once its last task is done.
    const tail: Promise<void> = next.then(noop, noop).then(() => {
      if (this.queues.get(id) === tail) this.queues.delete(id);
    });
    this.queues.set(id, tail);
    return next;
  }

  has(id: string): boolean {
    return fs.existsSync(path.join(this.gitDir(id), "HEAD"));
  }

  /** Large files (and the static excludes) go to info/exclude before files are added. */
  private writeExcludes(scope: VersionScope, large: string[]) {
    const file = path.join(this.gitDir(scope.id), "info", "exclude");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, [...EXCLUDES, ...large.map((item) => `/${item}`)].join("\n") + "\n");
  }

  private largeFiles(scope: VersionScope, candidates?: string[]): string[] {
    const large: string[] = [];
    const check = (relative: string) => {
      try {
        if (fs.statSync(path.join(scope.root, relative)).size > MAX_FILE) large.push(relative);
      } catch {
        /* deleted */
      }
    };
    if (candidates) {
      candidates.forEach(check);
      return large;
    }
    const result = spawnSync("find", [scope.root, "(", "-name", ".git", "-o", "-name", "node_modules", ")", "-prune", "-o", "-type", "f", "-size", "+10M", "-print"], {
      encoding: "utf8", timeout: 10_000,
    });
    for (const line of (result.stdout ?? "").split("\n")) {
      if (line.startsWith(`${scope.root}/`)) large.push(line.slice(scope.root.length + 1));
    }
    return large;
  }

  /** Create the repository with the workspace's current files as its first version. */
  private async init(scope: VersionScope) {
    if (this.has(scope.id)) return;
    await run(["init", "--quiet", "--bare", this.gitDir(scope.id)]);
    await this.git(scope, ["config", "core.bare", "false"]);
    await this.git(scope, ["config", "user.name", "CapyDesk"]);
    await this.git(scope, ["config", "user.email", "capydesk@localhost"]);
    await this.git(scope, ["config", "gc.auto", "256"]);
    this.writeExcludes(scope, this.largeFiles(scope));
    await this.git(scope, ["add", "-A"]);
    await this.git(scope, ["commit", "--quiet", "--allow-empty", "-m", "初始版本", "-m", `${KIND_TRAILER}: base`]);
    this.log(`workspace ${scope.id}: version history started`);
  }

  /**
   * Start the history (a first version with the files as they are now), so
   * a run's changes have a version to go back to. Call it before a run.
   */
  ensure(scope: VersionScope): Promise<void> {
    if (this.has(scope.id)) return Promise.resolve();
    return this.serial(scope.id, () => this.init(scope));
  }

  /** The listed files git should add: not ignored, and either on disk or known to git (deleted). */
  private async addable(scope: VersionScope, files: string[]): Promise<string[]> {
    const present: string[] = [];
    const missing: string[] = [];
    for (const file of files) (fs.existsSync(path.join(scope.root, file)) ? present : missing).push(file);
    const ignored = present.length
      ? new Set((await this.git(scope, ["check-ignore", "--stdin"], present.join("\n")).catch(() => Buffer.alloc(0))).toString().split("\n"))
      : new Set<string>();
    const tracked = missing.length
      ? new Set((await this.git(scope, ["ls-files", "--", ...missing])).toString().split("\n"))
      : new Set<string>();
    return [...present.filter((file) => !ignored.has(file)), ...missing.filter((file) => tracked.has(file))];
  }

  /**
   * Commit changes. `paths`: only these files (an agent run's changes), or
   * "all". Returns null when nothing changed.
   */
  snapshot(scope: VersionScope, paths: string[] | "all", meta: { author: string; message: string; kind: VersionKind }): Promise<VersionInfo | null> {
    return this.serial(scope.id, async () => {
      await this.init(scope);
      let list = paths === "all" ? undefined : [...new Set(paths)].filter((item) => item && !item.startsWith("../"));
      if (list) {
        this.writeExcludes(scope, this.largeFiles(scope, list));
        list = await this.addable(scope, list);
        if (!list.length) return null;
      } else {
        this.writeExcludes(scope, this.largeFiles(scope));
      }
      await this.git(scope, ["add", "-A", "--", ...(list ?? ["."])]);
      const staged = (await this.git(scope, ["diff", "--cached", "--name-only"])).toString().trim();
      if (!staged) return null;
      const author = meta.author.replace(/[<>\n]/g, " ").slice(0, 80) || "CapyDesk";
      await this.git(scope, [
        "commit", "--quiet", `--author=${author} <agent@capydesk>`,
        "-m", meta.message.split("\n")[0].slice(0, 200) || "（无说明）",
        "-m", `${KIND_TRAILER}: ${meta.kind}`,
      ]);
      const version = (await this.listNow(scope, { limit: 1 }))[0] ?? null;
      this.sizes.delete(scope.id);
      await this.pruneNow(scope, false).catch((error: Error) => this.log(`workspace ${scope.id}: pruning versions failed: ${error.message}`));
      return version;
    });
  }

  /**
   * Drop versions past the workspace's retention: at most once a day unless
   * `force`. Returns how many were dropped.
   */
  prune(scope: VersionScope, { force = false } = {}): Promise<number> {
    if (!this.has(scope.id)) return Promise.resolve(0);
    return this.serial(scope.id, () => this.pruneNow(scope, force));
  }

  private async pruneNow(scope: VersionScope, force: boolean): Promise<number> {
    const keepDays = scope.keepDays ?? KEEP_DAYS.default;
    if (!keepDays) return 0;
    if (!force && this.now() - (this.pruned.get(scope.id) ?? 0) < PRUNE_EVERY_MS) return 0;
    this.pruned.set(scope.id, this.now());
    // Newest first, down to the current boundary.
    const versions = (await this.git(scope, ["log", "--format=%H %ct"])).toString().trim().split("\n").filter(Boolean)
      .map((line) => {
        const [commit, at] = line.split(" ");
        return { commit, at: Number(at) * 1000 };
      });
    const cutoff = this.now() - keepDays * 24 * 60 * 60 * 1000;
    const oldest = versions.findIndex((version) => version.at < cutoff);
    if (oldest < 0) return 0;
    // That version stays as the base of the newer ones; the newest few always stay.
    const boundary = Math.max(oldest, this.minVersions);
    if (boundary >= versions.length - 1) return 0;
    fs.writeFileSync(path.join(this.gitDir(scope.id), "shallow"), `${versions[boundary].commit}\n`);
    await this.git(scope, ["reflog", "expire", "--expire=now", "--all"]);
    await this.git(scope, ["gc", "--quiet", "--prune=now"]);
    this.sizes.delete(scope.id);
    const dropped = versions.length - 1 - boundary;
    this.log(`workspace ${scope.id}: dropped ${dropped} versions older than ${keepDays} days`);
    return dropped;
  }

  /** Bytes the version history takes on disk (cached for a minute), or null without one. */
  size(id: string): number | null {
    if (!this.has(id)) return null;
    const cached = this.sizes.get(id);
    if (cached && this.now() - cached.at < SIZE_TTL_MS) return cached.size;
    let total = 0;
    const walk = (dir: string) => {
      let items: fs.Dirent[];
      try {
        items = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const item of items) {
        const full = path.join(dir, item.name);
        if (item.isDirectory()) walk(full);
        else if (item.isFile()) {
          try {
            total += fs.statSync(full).size;
          } catch {
            /* gone */
          }
        }
      }
    };
    walk(this.gitDir(id));
    this.sizes.set(id, { size: total, at: this.now() });
    return total;
  }

  /** Whether the history was cut at this version (older ones were dropped). */
  private isBoundary(id: string, commit: string): boolean {
    try {
      return fs.readFileSync(path.join(this.gitDir(id), "shallow"), "utf8").split("\n").some((line) => line && line.startsWith(commit));
    } catch {
      return false;
    }
  }

  /** Versions of the workspace (newest first), or of one file. */
  list(scope: VersionScope, options: { path?: string; limit?: number } = {}): Promise<VersionInfo[]> {
    if (!this.has(scope.id)) return Promise.resolve([]);
    return this.serial(scope.id, () => this.listNow(scope, options));
  }

  private async listNow(scope: VersionScope, { path: file, limit = 50 }: { path?: string; limit?: number }): Promise<VersionInfo[]> {
    const out = (await this.git(scope, [
      "log", `-n${Math.min(Math.max(limit, 1), 200)}`, "--no-renames", "--name-status",
      "--format=%x1e%H%x1f%at%x1f%an%x1f%s%x1f%b%x1d",
      ...(file ? ["--", file] : []),
    ])).toString("utf8");
    const versions: VersionInfo[] = [];
    for (const record of out.split("\x1e")) {
      if (!record.trim()) continue;
      const [head, tail = ""] = record.split("\x1d");
      const [commit, at, author, message, body] = head.split("\x1f");
      const kind = /(?:CapyDesk|Anywhere)-Kind: (\w+)/.exec(body ?? "")?.[1] as VersionKind | undefined;
      const files = tail.split("\n").flatMap((line) => {
        const match = /^([AMD])\t(.+)$/.exec(line);
        return match ? [{ status: match[1] as "A" | "M" | "D", path: match[2] }] : [];
      });
      versions.push({ commit, at: Number(at) * 1000, author, message, kind: kind && KINDS.includes(kind) ? kind : "run", files });
    }
    return versions;
  }

  private checkCommit(commit: unknown): string {
    if (typeof commit !== "string" || !/^[0-9a-f]{7,64}$/.test(commit)) throw new Error("版本无效。");
    return commit;
  }

  /** A file's content in a version, or null when the file isn't in it. */
  async read(scope: VersionScope, file: string, commit: string): Promise<Buffer | null> {
    const ref = this.checkCommit(commit);
    if (!this.has(scope.id)) return null;
    return this.serial(scope.id, async () => {
      try {
        return await this.git(scope, ["show", `${ref}:${file}`]);
      } catch {
        return null;
      }
    });
  }

  private async exists(scope: VersionScope, ref: string, file: string) {
    return this.git(scope, ["cat-file", "-e", `${ref}:${file}`]).then(() => true, () => false);
  }

  /** Put files back as they are in `ref` (deleting those it doesn't have). */
  private async restorePaths(scope: VersionScope, ref: string, files: string[]) {
    for (const file of files) {
      if (await this.exists(scope, ref, file)) {
        await this.git(scope, ["restore", `--source=${ref}`, "--staged", "--worktree", "--", file]);
      } else {
        fs.rmSync(path.join(scope.root, file), { force: true });
        await this.git(scope, ["rm", "--quiet", "--cached", "--ignore-unmatch", "--", file]);
      }
    }
  }

  /** Restore one file to a version; the restore is a version of its own. */
  async restoreFile(scope: VersionScope, file: string, commit: string, author: string): Promise<VersionInfo | null> {
    const ref = this.checkCommit(commit);
    return this.serial(scope.id, async () => {
      if (!this.has(scope.id)) throw new Error("这个工作区还没有版本记录。");
      // Keep what is there now first, so the restore can itself be undone.
      const current = await this.addable(scope, [file]);
      if (current.length) await this.git(scope, ["add", "-A", "--", ...current]);
      if ((await this.git(scope, ["diff", "--cached", "--name-only"])).toString().trim()) {
        await this.git(scope, ["commit", "--quiet", `--author=${author} <agent@capydesk>`, "-m", `恢复前的 ${file}`, "-m", `${KIND_TRAILER}: user`]);
      }
      await this.restorePaths(scope, ref, [file]);
      if (!(await this.git(scope, ["diff", "--cached", "--name-only"])).toString().trim()) return null;
      await this.git(scope, ["commit", "--quiet", `--author=${author} <agent@capydesk>`, "-m", `恢复 ${file} 到 ${ref.slice(0, 8)} 的版本`, "-m", `${KIND_TRAILER}: restore`]);
      return (await this.listNow(scope, { limit: 1 }))[0] ?? null;
    });
  }

  /**
   * What happened to a version's files after it, which undoing it would undo
   * too: later versions that touched them (with their authors and times),
   * and `pending` files whose changes aren't recorded yet.
   */
  async laterChanges(scope: VersionScope, commit: string): Promise<{
    /** When the version was recorded. */
    at: number;
    versions: { path: string; authors: string[]; at: number }[];
    pending: string[];
  }> {
    const ref = this.checkCommit(commit);
    if (!this.has(scope.id)) return { at: 0, versions: [], pending: [] };
    return this.serial(scope.id, async () => {
      const [parents = "", time = "0"] = (await this.git(scope, ["log", "-n1", "--format=%P%x1f%ct", ref])).toString().trim().split("\x1f");
      const parent = parents.split(" ")[0];
      const at = Number(time) * 1000;
      if (!parent) return { at, versions: [], pending: [] };
      const files = (await this.git(scope, ["diff-tree", "--no-commit-id", "--no-renames", "--name-only", "-r", parent, ref]))
        .toString().split("\n").filter(Boolean);
      if (!files.length) return { at, versions: [], pending: [] };
      const later = new Map<string, { authors: Set<string>; at: number }>();
      const log = (await this.git(scope, ["log", "--no-renames", "--name-only", "--format=%x1e%an%x1f%at", `${ref}..HEAD`, "--", ...files])).toString("utf8");
      for (const record of log.split("\x1e")) {
        const [head, ...paths] = record.split("\n");
        if (!head) continue;
        const [author, at] = head.split("\x1f");
        for (const file of paths.filter(Boolean)) {
          const entry = later.get(file) ?? { authors: new Set<string>(), at: 0 };
          entry.authors.add(author);
          entry.at = Math.max(entry.at, Number(at) * 1000);
          later.set(file, entry);
        }
      }
      const status = (await this.git(scope, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...files])).toString("utf8");
      const pending = status.split("\0").filter((line) => line.length > 3).map((line) => line.slice(3));
      return {
        at,
        versions: [...later].map(([file, entry]) => ({ path: file, authors: [...entry.authors], at: entry.at })),
        pending: [...new Set(pending)],
      };
    });
  }

  /** Undo one version: its files go back to how they were before it. The undo is a version of its own. */
  async undo(scope: VersionScope, commit: string, author: string): Promise<VersionInfo | null> {
    const ref = this.checkCommit(commit);
    return this.serial(scope.id, async () => {
      if (!this.has(scope.id)) throw new Error("这个工作区还没有版本记录。");
      const info = (await this.git(scope, ["log", "-n1", "--format=%P%x1f%s", ref])).toString().trim();
      const [parents = "", subject = ""] = info.split("\x1f");
      const parent = parents.split(" ")[0];
      if (!parent) {
        throw new Error(this.isBoundary(scope.id, ref) ? "更早的版本已按保留期限清理，这个版本不能再撤销。" : "初始版本不能撤销。");
      }
      const changed = (await this.git(scope, ["diff-tree", "--no-commit-id", "--no-renames", "--name-only", "-r", parent, ref]))
        .toString().split("\n").filter(Boolean);
      if (!changed.length) return null;
      // Keep the current state of those files first (later changes by others), so the undo can be undone.
      const current = await this.addable(scope, changed);
      if (current.length) await this.git(scope, ["add", "-A", "--", ...current]);
      if ((await this.git(scope, ["diff", "--cached", "--name-only"])).toString().trim()) {
        await this.git(scope, ["commit", "--quiet", `--author=${author} <agent@capydesk>`, "-m", "撤销前的状态", "-m", `${KIND_TRAILER}: user`]);
      }
      await this.restorePaths(scope, parent, changed);
      if (!(await this.git(scope, ["diff", "--cached", "--name-only"])).toString().trim()) return null;
      await this.git(scope, ["commit", "--quiet", `--author=${author} <agent@capydesk>`, "-m", `撤销：${subject}`, "-m", `${KIND_TRAILER}: undo`]);
      this.sizes.delete(scope.id);
      return (await this.listNow(scope, { limit: 1 }))[0] ?? null;
    });
  }
}
