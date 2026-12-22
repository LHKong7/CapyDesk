/**
 * MemoryStore — the only writer of agents' memories (server-only;
 * docs/multi-session-memory-design.md, part 3). One memory is a directory:
 *
 *   agents/<id>/memory/entries/<entry id>.md     the agent's notes (mode 600)
 *   agents/<id>/memory/sessions/<session id>.md  what each conversation did
 *   agents/<id>/memory/history.git               versions of the entries
 *   agents/<id>/memory/dreams/<id>.md            wake reports (and state.json)
 *
 * Every write goes through here, in order (one queue per memory), so the
 * agent's tabs, the memory panel and later the dreams never overwrite each
 * other: a change names the revision it read and is refused when someone
 * changed the entry since. The files are re-read when they change on disk
 * (an agent without a workspace boundary can edit them with bash); a file
 * that doesn't parse is reported in the panel and left out of the prompt.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { versionsAvailable, WorkspaceVersions, type VersionInfo, type VersionScope } from "../workspace/versions";
import { parseDreamReport, parseEntry, parseSummary, serializeDreamReport, serializeEntry, serializeSummary } from "./format";
import {
  CHAT_TRUSTS,
  DREAM_LIMITS,
  MEMORY_LIMITS,
  type BrokenEntry,
  type DreamReport,
  type MemoryAuthor,
  type MemoryEntry,
  type MemoryEntryInput,
  type MemoryKind,
  type MemoryStatus,
  type MemoryTrust,
  type SessionSummary,
} from "./memory-config";
import { isExpired, lastActive, memorySection, recentSessionsSection, type MemorySectionOptions } from "./prompt";
import { Bm25Index, similarity } from "./search";
import { findSecret } from "./secrets";

/** An error with a message for the user (memory panel) and one for the agent (tools). */
export class MemoryError extends Error {
  constructor(message: string, readonly english: string) {
    super(message);
  }
}

interface Cached<T> {
  value: T;
  mtime: number;
  size: number;
}

interface Memory {
  entries: Map<string, Cached<MemoryEntry>>;
  broken: Map<string, Cached<BrokenEntry>>;
  summaries: Map<string, Cached<SessionSummary>>;
  /** Entries as `e:<id>`, summaries as `s:<session id>`. */
  index: Bm25Index;
}

/** Who changes memory, and where it came from. */
export interface ChangeMeta {
  by: MemoryAuthor;
  /** Shown as the version's author ("名称 · 会话 2", "用户"). */
  author: string;
  /** The session it was said in. */
  session?: string;
  /** More sessions it comes from (a dream cites the conversations it read). */
  sessions?: string[];
  trust?: MemoryTrust;
}

export interface SaveOutcome {
  entry: MemoryEntry;
  created: boolean;
  /** Entries that look like the same thing. */
  similar: MemoryEntry[];
  /** The version the change is (undo goes back before it); absent without git. */
  commit?: string;
  /** Entries archived to stay within MEMORY_LIMITS.entries. */
  archived: MemoryEntry[];
}

export interface SearchOptions {
  kinds?: MemoryKind[];
  /** Also archived and pending entries (default true for the agent's search). */
  all?: boolean;
  /** Only entries that apply with these workspaces (agent-wide ones always do). */
  workspaces?: readonly string[];
  /** Summaries too: all of them, or those of these sources (a chat's: CHAT_TRUSTS). */
  summaries?: boolean | readonly MemoryTrust[];
  limit?: number;
  /** Count the entries found as used (default true; a dream's looking doesn't). */
  markUsed?: boolean;
}

export interface SearchResult {
  entries: MemoryEntry[];
  summaries: SessionSummary[];
}

const DUPLICATE = 0.5;
const REPORT_ID = /^\d{4}-\d{2}-\d{2}-\d{1,3}$/;
const REPORT_FILE = /^\d{4}-\d{2}-\d{2}-\d{1,3}\.md$/;

/** `dreams/state.json`: each reviewed conversation's file as it was (size, mtime), and those reviewed but not yet tidied. */
export interface DreamProgress {
  reviewed: Record<string, { size: number; mtime: number }>;
  untidied: string[];
}
const ENTRY_FILE = /^(m-[a-z0-9]{6})\.md$/;
const SUMMARY_FILE = /^([0-9a-f-]{36})\.md$/;

function writeAtomic(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(temp, text, { mode: 0o600 });
  fs.renameSync(temp, file);
}

const entryText = (entry: MemoryEntry) => `${entry.title}\n${entry.body}\n${entry.kind}`;
const summaryIndexText = (summary: SessionSummary) =>
  [summary.title, summary.summary, summary.lastRequest, summary.lastAnswer, summary.files.join(" ")].filter(Boolean).join("\n");

export class MemoryStore {
  readonly versions: WorkspaceVersions;
  private readonly memories = new Map<string, Memory>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly log: (message: string) => void;
  private readonly now: () => number;
  private readonly useVersions: boolean;
  /** Memories whose changes go into one version at the end (a dream): the entries changed meanwhile. */
  private readonly batches = new Map<string, Set<string>>();

  constructor(options: { log?: (message: string) => void; now?: () => number; versions?: boolean } = {}) {
    this.log = options.log ?? (() => {});
    this.now = options.now ?? Date.now;
    this.useVersions = options.versions ?? versionsAvailable();
    // A memory's id is its directory; the history is <dir>/history.git with entries/ as the work tree.
    this.versions = new WorkspaceVersions((dir) => dir, this.log, { now: this.now });
  }

  static entriesDir(dir: string) {
    return path.join(dir, "entries");
  }

  static sessionsDir(dir: string) {
    return path.join(dir, "sessions");
  }

  private scope(dir: string): VersionScope | null {
    if (!this.useVersions) return null;
    fs.mkdirSync(MemoryStore.entriesDir(dir), { recursive: true, mode: 0o700 });
    return { id: dir, root: MemoryStore.entriesDir(dir), keepDays: 0 };
  }

  /** Run changes to one memory one at a time. */
  private serial<T>(dir: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(dir) ?? Promise.resolve();
    const next = previous.then(task, task);
    const tail: Promise<void> = next.then(() => {}, () => {}).then(() => {
      if (this.queues.get(dir) === tail) this.queues.delete(dir);
    });
    this.queues.set(dir, tail);
    return next;
  }

  // --- reading -----------------------------------------------------------------

  /** The memory as it is on disk now (files changed since the last look are read again). */
  private load(dir: string): Memory {
    let memory = this.memories.get(dir);
    if (!memory) {
      memory = { entries: new Map(), broken: new Map(), summaries: new Map(), index: new Bm25Index() };
      this.memories.set(dir, memory);
    }
    this.refreshEntries(dir, memory);
    this.refreshSummaries(dir, memory);
    return memory;
  }

  private refreshEntries(dir: string, memory: Memory) {
    const folder = MemoryStore.entriesDir(dir);
    let names: string[] = [];
    try {
      names = fs.readdirSync(folder);
    } catch {
      /* no entries yet */
    }
    const seen = new Set<string>();
    for (const name of names) {
      const match = ENTRY_FILE.exec(name);
      if (!match) continue;
      const id = match[1];
      const file = path.join(folder, name);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      seen.add(id);
      const cached = memory.entries.get(id) ?? memory.broken.get(id);
      if (cached && cached.mtime === stat.mtimeMs && cached.size === stat.size) continue;
      memory.entries.delete(id);
      memory.broken.delete(id);
      memory.index.delete(`e:${id}`);
      try {
        const entry = parseEntry(fs.readFileSync(file, "utf8"));
        if (entry.id !== id) throw new Error(`its id is ${entry.id}, not ${id}`);
        memory.entries.set(id, { value: entry, mtime: stat.mtimeMs, size: stat.size });
        memory.index.set(`e:${id}`, entryText(entry));
      } catch (error) {
        memory.broken.set(id, { value: { id, file, error: (error as Error).message }, mtime: stat.mtimeMs, size: stat.size });
      }
    }
    for (const id of [...memory.entries.keys(), ...memory.broken.keys()]) {
      if (seen.has(id)) continue;
      memory.entries.delete(id);
      memory.broken.delete(id);
      memory.index.delete(`e:${id}`);
    }
  }

  private refreshSummaries(dir: string, memory: Memory) {
    const folder = MemoryStore.sessionsDir(dir);
    let names: string[] = [];
    try {
      names = fs.readdirSync(folder);
    } catch {
      /* none yet */
    }
    const seen = new Set<string>();
    for (const name of names) {
      const match = SUMMARY_FILE.exec(name);
      if (!match) continue;
      const file = path.join(folder, name);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      seen.add(match[1]);
      const cached = memory.summaries.get(match[1]);
      if (cached && cached.mtime === stat.mtimeMs && cached.size === stat.size) continue;
      memory.summaries.delete(match[1]);
      memory.index.delete(`s:${match[1]}`);
      try {
        const summary = parseSummary(fs.readFileSync(file, "utf8"));
        memory.summaries.set(match[1], { value: summary, mtime: stat.mtimeMs, size: stat.size });
        memory.index.set(`s:${match[1]}`, summaryIndexText(summary));
      } catch (error) {
        this.log(`memory ${dir}: summary ${name} doesn't parse: ${(error as Error).message}`);
      }
    }
    for (const id of memory.summaries.keys()) {
      if (seen.has(id)) continue;
      memory.summaries.delete(id);
      memory.index.delete(`s:${id}`);
    }
  }

  /** Every entry (newest change first) and the files that don't parse. */
  list(dir: string): { entries: MemoryEntry[]; broken: BrokenEntry[] } {
    const memory = this.load(dir);
    return {
      entries: [...memory.entries.values()].map((cached) => cached.value).sort((a, b) => Date.parse(b.updated) - Date.parse(a.updated)),
      broken: [...memory.broken.values()].map((cached) => cached.value),
    };
  }

  get(dir: string, id: string): MemoryEntry | undefined {
    return this.load(dir).entries.get(id)?.value;
  }

  /** The `<agent_memory>` section. Expired todos are archived on the way. */
  section(dir: string, options: Omit<MemorySectionOptions, "now">): string {
    const now = this.now();
    const entries = this.list(dir).entries;
    const expired = entries.filter((entry) => entry.status === "active" && entry.kind === "todo" && isExpired(entry, now));
    if (expired.length) void this.archiveExpired(dir, expired.map((entry) => entry.id));
    return memorySection(entries.filter((entry) => !expired.includes(entry)), { ...options, now });
  }

  /** How many active entries the section would show (for the panel). */
  shownCount(dir: string, options: Omit<MemorySectionOptions, "now" | "writable">): number {
    const section = memorySection(this.list(dir).entries, { ...options, writable: true, now: this.now() });
    return section.split("\n").filter((line) => line.startsWith("- [")).length;
  }

  private archiveExpired(dir: string, ids: string[]) {
    return this.serial(dir, async () => {
      const scope = this.scope(dir);
      if (scope) await this.versions.ensure(scope).catch(() => {});
      const files: string[] = [];
      for (const id of ids) {
        const entry = this.get(dir, id);
        if (!entry || entry.status !== "active") continue;
        this.writeEntry(dir, { ...entry, status: "archived", updated: new Date(this.now()).toISOString(), revision: entry.revision + 1 });
        files.push(`${id}.md`);
      }
      if (scope && files.length) {
        await this.versions.snapshot(scope, files, { author: "CapyDesk", message: "到期的待办已归档", kind: "user" }).catch(() => null);
      }
    }).catch((error) => this.log(`memory ${dir}: archiving expired todos failed: ${(error as Error).message}`));
  }

  /**
   * Entries (and summaries) matching the query, best first. An empty query
   * lists the newest. Found entries count as used.
   */
  search(dir: string, query: string, options: SearchOptions = {}): SearchResult {
    const memory = this.load(dir);
    const limit = Math.min(Math.max(options.limit ?? 10, 1), 50);
    const accept = (entry: MemoryEntry) => (options.all !== false || entry.status === "active")
      && (!options.kinds?.length || options.kinds.includes(entry.kind))
      && (!options.workspaces || entry.scope === "agent" || options.workspaces.includes(entry.scope.slice("workspace:".length)));
    const summaryWanted = (summary: SessionSummary | undefined) => Boolean(summary) && (options.summaries === true
      || (Array.isArray(options.summaries) && options.summaries.includes(summary!.trust)));
    let entries: MemoryEntry[];
    let summaries: SessionSummary[] = [];
    if (query.trim()) {
      const hits = memory.index.search(query, {
        limit: limit * 3,
        filter: (id) => (id.startsWith("e:") ? accept(memory.entries.get(id.slice(2))!.value) : summaryWanted(memory.summaries.get(id.slice(2))?.value)),
      });
      entries = hits.filter((hit) => hit.id.startsWith("e:")).map((hit) => memory.entries.get(hit.id.slice(2))!.value).slice(0, limit);
      summaries = hits.filter((hit) => hit.id.startsWith("s:")).map((hit) => memory.summaries.get(hit.id.slice(2))!.value).slice(0, limit);
    } else {
      entries = [...memory.entries.values()].map((cached) => cached.value).filter(accept)
        .sort((a, b) => lastActive(b) - lastActive(a)).slice(0, limit);
      if (options.summaries) summaries = this.recentSummaries(dir, { limit, ...(Array.isArray(options.summaries) ? { trusts: options.summaries } : {}) });
    }
    if (entries.length && options.markUsed !== false) void this.markUsed(dir, entries.map((entry) => entry.id));
    return { entries, summaries };
  }

  /** Found by the agent: `uses` and `last_used` (no new revision, no version). */
  private markUsed(dir: string, ids: string[]) {
    return this.serial(dir, async () => {
      const at = new Date(this.now()).toISOString();
      for (const id of ids) {
        const entry = this.get(dir, id);
        if (entry) this.writeEntry(dir, { ...entry, uses: entry.uses + 1, lastUsed: at });
      }
    }).catch((error) => this.log(`memory ${dir}: recording use failed: ${(error as Error).message}`));
  }

  /** Active entries most like this text (other than `except`). */
  similar(dir: string, text: string, except?: string): MemoryEntry[] {
    const memory = this.load(dir);
    return memory.index.search(text, { limit: 10, filter: (id) => id.startsWith("e:") && id !== `e:${except}` })
      .map((hit) => memory.entries.get(hit.id.slice(2))!.value)
      .filter((entry) => entry.status !== "archived" && similarity(entryText(entry), text) >= DUPLICATE)
      .slice(0, 3);
  }

  // --- changing ----------------------------------------------------------------

  private file(dir: string, id: string) {
    return path.join(MemoryStore.entriesDir(dir), `${id}.md`);
  }

  private writeEntry(dir: string, entry: MemoryEntry) {
    writeAtomic(this.file(dir, entry.id), serializeEntry(entry));
  }

  private newId(dir: string): string {
    for (;;) {
      const id = `m-${[...randomBytes(6)].map((byte) => "abcdefghijklmnopqrstuvwxyz0123456789"[byte % 36]).join("")}`;
      if (!fs.existsSync(this.file(dir, id))) return id;
    }
  }

  private async commit(dir: string, ids: string[], author: string, message: string, kind: "user" | "run" = "run"): Promise<string | undefined> {
    const scope = this.scope(dir);
    if (!scope) return undefined;
    // A dream's changes become one version when it ends (`endBatch`); the user's own changes meanwhile are versions of their own.
    const batch = this.batches.get(dir);
    if (batch && kind === "run") {
      for (const id of ids) batch.add(id);
      return undefined;
    }
    try {
      const version = await this.versions.snapshot(scope, ids.map((id) => `${id}.md`), { author, message, kind });
      return version?.commit;
    } catch (error) {
      this.log(`memory ${dir}: could not record a version: ${(error as Error).message}`);
      return undefined;
    }
  }

  private async ensureHistory(dir: string) {
    const scope = this.scope(dir);
    if (scope) await this.versions.ensure(scope).catch((error) => this.log(`memory ${dir}: could not start the history: ${error.message}`));
  }

  /**
   * Add an entry, or change one (`id` with the `revision` read). Refused for
   * secrets, a changed entry, and past the size limits; entries that look
   * like the same thing come back in `similar`.
   */
  save(dir: string, input: MemoryEntryInput & { id?: string; revision?: number; status?: MemoryStatus }, meta: ChangeMeta): Promise<SaveOutcome> {
    return this.serial(dir, async () => {
      const secret = findSecret(`${input.title}\n${input.body}`);
      if (secret) {
        throw new MemoryError("不要把密码和密钥记进记忆。", `This looks like ${secret}. Never save passwords, keys or tokens in memory; leave them where they are and mention only where they are kept.`);
      }
      const now = new Date(this.now()).toISOString();
      const existing = input.id ? this.get(dir, input.id) : undefined;
      if (input.id && !existing) throw new MemoryError("这条记忆不存在。", `There is no memory entry ${input.id}.`);
      if (existing && input.revision !== undefined && input.revision !== existing.revision) {
        throw new MemoryError(
          "这条记忆在你打开之后被改过，请重新打开后再改。",
          `Entry ${existing.id} changed since you read it (revision ${existing.revision} now, you read ${input.revision}). Read it again with memory_search, then make your change.`,
        );
      }
      if (existing && meta.by !== "user" && input.revision === undefined) {
        throw new MemoryError("修改需要版本号。", `Give the revision you read (memory_search shows it) to change entry ${existing.id}.`);
      }
      await this.ensureHistory(dir);
      const archived: MemoryEntry[] = [];
      if (!existing) archived.push(...this.makeRoom(dir, now));
      const sessions = [...new Set([...(existing?.source.sessions ?? []), ...(meta.session ? [meta.session] : []), ...(meta.sessions ?? [])])].slice(-20);
      // The user's own edit vouches for the entry; otherwise the least trusted source counts.
      const trust: MemoryTrust = meta.by === "user" ? "private"
        : [meta.trust, existing?.source.trust].find((value) => value && value !== "private") ?? "private";
      const entry: MemoryEntry = {
        id: existing?.id ?? this.newId(dir),
        kind: input.kind,
        title: input.title,
        body: input.body,
        status: input.status ?? (existing ? (existing.status === "archived" ? "active" : existing.status) : "active"),
        pinned: input.pinned ?? existing?.pinned ?? false,
        scope: input.scope ?? existing?.scope ?? "agent",
        by: existing && meta.by === "user" ? "user" : existing?.by ?? meta.by,
        source: { sessions, trust },
        created: existing?.created ?? now,
        updated: now,
        revision: (existing?.revision ?? 0) + 1,
        uses: existing?.uses ?? 0,
        lastUsed: existing?.lastUsed ?? null,
        expires: input.expires === undefined ? existing?.expires ?? null : input.expires,
      };
      const similar = this.similar(dir, entryText(entry), entry.id);
      this.writeEntry(dir, entry);
      const commit = await this.commit(dir, [entry.id, ...archived.map((item) => item.id)], meta.author, `${existing ? "修改" : "记住"}：${entry.title}`, meta.by === "user" ? "user" : "run");
      return { entry: this.get(dir, entry.id) ?? entry, created: !existing, similar, archived, ...(commit ? { commit } : {}) };
    });
  }

  /** Past MEMORY_LIMITS.entries: archive the least recently used unpinned entries to make room for one more. */
  private makeRoom(dir: string, now: string): MemoryEntry[] {
    const live = this.list(dir).entries.filter((entry) => entry.status !== "archived");
    const over = live.length + 1 - MEMORY_LIMITS.entries;
    if (over <= 0) return [];
    const victims = live.filter((entry) => !entry.pinned && entry.status === "active").sort((a, b) => lastActive(a) - lastActive(b)).slice(0, over);
    if (victims.length < over) throw new MemoryError(`记忆最多 ${MEMORY_LIMITS.entries} 条。`, `Memory is full (${MEMORY_LIMITS.entries} entries); archive some with memory_forget first.`);
    for (const entry of victims) this.writeEntry(dir, { ...entry, status: "archived", updated: now, revision: entry.revision + 1 });
    return victims;
  }

  /** Archive, restore or confirm an entry; `revision`, when given, must be the current one. */
  setStatus(dir: string, id: string, status: MemoryStatus, meta: ChangeMeta, revision?: number): Promise<SaveOutcome> {
    return this.serial(dir, async () => {
      const entry = this.get(dir, id);
      if (!entry) throw new MemoryError("这条记忆不存在。", `There is no memory entry ${id}.`);
      if (revision !== undefined && revision !== entry.revision) {
        throw new MemoryError("这条记忆在你打开之后被改过。", `Entry ${id} changed since you read it; read it again with memory_search first.`);
      }
      await this.ensureHistory(dir);
      if (entry.status === status) return { entry, created: false, similar: [], archived: [] };
      const next = { ...entry, status, updated: new Date(this.now()).toISOString(), revision: entry.revision + 1 };
      this.writeEntry(dir, next);
      const verb = status === "archived" ? "忘记" : status === "pending" ? "待确认" : entry.status === "pending" ? "确认" : "恢复";
      const commit = await this.commit(dir, [id], meta.author, `${verb}：${entry.title}`, meta.by === "user" ? "user" : "run");
      return { entry: next, created: false, similar: [], archived: [], ...(commit ? { commit } : {}) };
    });
  }

  setPinned(dir: string, id: string, pinned: boolean, meta: ChangeMeta): Promise<MemoryEntry> {
    return this.serial(dir, async () => {
      const entry = this.get(dir, id);
      if (!entry) throw new MemoryError("这条记忆不存在。", `There is no memory entry ${id}.`);
      if (entry.pinned === pinned) return entry;
      await this.ensureHistory(dir);
      const next = { ...entry, pinned, updated: new Date(this.now()).toISOString(), revision: entry.revision + 1 };
      this.writeEntry(dir, next);
      await this.commit(dir, [id], meta.author, `${pinned ? "置顶" : "取消置顶"}：${entry.title}`, "user");
      return next;
    });
  }

  /** Delete an entry for good (it stays in the version history until the memory is cleared). */
  remove(dir: string, id: string, meta: ChangeMeta): Promise<void> {
    return this.serial(dir, async () => {
      const entry = this.get(dir, id);
      const broken = this.load(dir).broken.get(id);
      if (!entry && !broken) return;
      await this.ensureHistory(dir);
      fs.rmSync(this.file(dir, id), { force: true });
      await this.commit(dir, [id], meta.author, `删除：${entry?.title ?? id}`, "user");
    });
  }

  /**
   * Undo a change made by `commit` to entry `id` (the tool card's 撤销): the
   * entry goes back to how it was before (or away, if the change created it).
   * Refused when the entry changed since (its revision is no longer `revision`).
   */
  undo(dir: string, id: string, commit: string, revision: number, meta: ChangeMeta): Promise<MemoryEntry | null> {
    return this.serial(dir, async () => {
      const scope = this.scope(dir);
      if (!scope) throw new MemoryError("服务器上没有 git，不能撤销。", "Undo needs git on the server.");
      const entry = this.get(dir, id);
      if ((entry?.revision ?? 0) !== revision) throw new MemoryError("这条记忆之后又改过了，请在记忆面板里修改。", `Entry ${id} changed since.`);
      const file = `${id}.md`;
      const versions = await this.versions.list(scope, { path: file, limit: 200 });
      const at = versions.findIndex((version) => version.commit === commit || version.commit.startsWith(commit));
      if (at === -1) throw new MemoryError("找不到这次修改。", "No such change.");
      const created = versions[at].files.some((item) => item.path === file && item.status === "A");
      const before = created ? null : versions[at + 1] ? await this.versions.read(scope, file, versions[at + 1].commit) : null;
      if (!created && !before) throw new MemoryError("找不到这条记忆之前的版本。", "The earlier version is gone.");
      const title = entry?.title ?? id;
      if (!before) {
        fs.rmSync(this.file(dir, id), { force: true });
      } else {
        const previous = parseEntry(before.toString("utf8"));
        this.writeEntry(dir, { ...previous, revision: revision + 1, updated: new Date(this.now()).toISOString() });
      }
      await this.commit(dir, [id], meta.author, `撤销：${versions[at].message || title}`, "user");
      return this.get(dir, id) ?? null;
    });
  }

  /** The versions of the memory, or of one entry. */
  history(dir: string, id?: string): Promise<VersionInfo[]> {
    const scope = this.scope(dir);
    if (!scope) return Promise.resolve([]);
    return this.versions.list(scope, { ...(id ? { path: `${id}.md` } : {}), limit: 100 });
  }

  /** An entry as it was in a version (the file's text), or null. */
  async readVersion(dir: string, id: string, commit: string): Promise<string | null> {
    const scope = this.scope(dir);
    if (!scope) return null;
    return (await this.versions.read(scope, `${id}.md`, commit))?.toString("utf8") ?? null;
  }

  /** Put an entry back as it was in a version; the restore is a revision (and a version) of its own. */
  restoreVersion(dir: string, id: string, commit: string, meta: ChangeMeta): Promise<MemoryEntry> {
    return this.serial(dir, async () => {
      const scope = this.scope(dir);
      if (!scope) throw new MemoryError("服务器上没有 git，没有版本记录。", "No versions without git.");
      const data = await this.versions.read(scope, `${id}.md`, commit);
      if (!data) throw new MemoryError("这个版本里没有这条记忆。", "The entry is not in that version.");
      const old = parseEntry(data.toString("utf8"));
      const current = this.get(dir, id);
      const entry = { ...old, revision: Math.max(current?.revision ?? 0, old.revision) + 1, updated: new Date(this.now()).toISOString() };
      this.writeEntry(dir, entry);
      await this.commit(dir, [id], meta.author, `恢复：${entry.title}（${commit.slice(0, 8)} 的版本）`, "user");
      return entry;
    });
  }

  // --- session summaries ---------------------------------------------------------

  summary(dir: string, session: string): SessionSummary | undefined {
    return this.load(dir).summaries.get(session)?.value;
  }

  writeSummary(dir: string, summary: SessionSummary): Promise<void> {
    return this.serial(dir, async () => {
      writeAtomic(path.join(MemoryStore.sessionsDir(dir), `${summary.session}.md`), serializeSummary(summary));
    });
  }

  removeSummary(dir: string, session: string): Promise<void> {
    if (!/^[0-9a-f-]{36}$/.test(session)) return Promise.resolve();
    return this.serial(dir, async () => {
      fs.rmSync(path.join(MemoryStore.sessionsDir(dir), `${session}.md`), { force: true });
    });
  }

  /** Summaries, newest first. */
  recentSummaries(dir: string, { limit = 5, except, trusts }: { limit?: number; except?: string; trusts?: readonly MemoryTrust[] } = {}): SessionSummary[] {
    return [...this.load(dir).summaries.values()].map((cached) => cached.value)
      .filter((summary) => summary.session !== except && (!trusts || trusts.includes(summary.trust)))
      .sort((a, b) => Date.parse(b.updated) - Date.parse(a.updated))
      .slice(0, limit);
  }

  /** Summaries matching the query, best first (of these sources only, when given). */
  searchSummaries(dir: string, query: string, limit = 8, trusts?: readonly MemoryTrust[]): SessionSummary[] {
    const memory = this.load(dir);
    return memory.index.search(query, {
      limit,
      filter: (id) => id.startsWith("s:") && (!trusts || trusts.includes(memory.summaries.get(id.slice(2))!.value.trust)),
    }).map((hit) => memory.summaries.get(hit.id.slice(2))!.value);
  }

  /** The `<recent_sessions>` section: the agent's own chats (a group's or a task's summaries are for its dreams). */
  recentSection(dir: string, limit: number, except?: string): string | null {
    if (limit <= 0) return null;
    return recentSessionsSection(this.recentSummaries(dir, { limit, except, trusts: CHAT_TRUSTS }));
  }

  // --- dreams (docs/multi-session-memory-design.md, part 5) ---------------------------

  static dreamsDir(dir: string) {
    return path.join(dir, "dreams");
  }

  /** From now until `endBatch`, the agent-side changes of this memory are kept for one version. */
  beginBatch(dir: string) {
    if (!this.batches.has(dir)) this.batches.set(dir, new Set());
  }

  /** One version of everything changed since `beginBatch` (undefined: nothing changed, or no git). */
  endBatch(dir: string, author: string, message: string): Promise<string | undefined> {
    return this.serial(dir, async () => {
      const ids = this.batches.get(dir);
      this.batches.delete(dir);
      if (!ids?.size) return undefined;
      return this.commit(dir, [...ids], author, message, "run");
    });
  }

  /** What the dreams keep between runs (`dreams/state.json`): the conversations reviewed, and which wait to be tidied. */
  dreamState(dir: string): DreamProgress {
    try {
      const value = JSON.parse(fs.readFileSync(path.join(MemoryStore.dreamsDir(dir), "state.json"), "utf8")) as Partial<DreamProgress>;
      return {
        reviewed: value.reviewed && typeof value.reviewed === "object" ? value.reviewed : {},
        untidied: Array.isArray(value.untidied) ? value.untidied.filter((item) => typeof item === "string") : [],
      };
    } catch {
      return { reviewed: {}, untidied: [] };
    }
  }

  saveDreamState(dir: string, state: DreamProgress): Promise<void> {
    return this.serial(dir, async () => writeAtomic(path.join(MemoryStore.dreamsDir(dir), "state.json"), `${JSON.stringify(state)}\n`));
  }

  /** The wake reports, newest first (files that don't parse are left out). */
  dreamReports(dir: string): DreamReport[] {
    let names: string[];
    try {
      names = fs.readdirSync(MemoryStore.dreamsDir(dir));
    } catch {
      return [];
    }
    const reports: DreamReport[] = [];
    for (const name of names) {
      if (!REPORT_FILE.test(name)) continue;
      try {
        reports.push(parseDreamReport(fs.readFileSync(path.join(MemoryStore.dreamsDir(dir), name), "utf8")));
      } catch (error) {
        this.log(`memory ${dir}: wake report ${name} is unreadable: ${(error as Error).message}`);
      }
    }
    return reports.sort((a, b) => Date.parse(b.started) - Date.parse(a.started) || b.id.localeCompare(a.id, undefined, { numeric: true }));
  }

  dreamReport(dir: string, id: string): DreamReport | undefined {
    if (!REPORT_ID.test(id)) return undefined;
    try {
      return parseDreamReport(fs.readFileSync(path.join(MemoryStore.dreamsDir(dir), `${id}.md`), "utf8"));
    } catch {
      return undefined;
    }
  }

  /** A new report's id: the local date and the next number of that day. */
  newDreamId(dir: string, day: string): string {
    for (let n = 1; ; n++) {
      const id = `${day}-${n}`;
      if (!fs.existsSync(path.join(MemoryStore.dreamsDir(dir), `${id}.md`))) return id;
    }
  }

  /** Write a report (and drop the oldest past DREAM_LIMITS.reports). */
  saveDreamReport(dir: string, report: DreamReport): Promise<void> {
    return this.serial(dir, async () => {
      writeAtomic(path.join(MemoryStore.dreamsDir(dir), `${report.id}.md`), serializeDreamReport(report));
      const reports = this.dreamReports(dir);
      for (const old of reports.slice(DREAM_LIMITS.reports)) fs.rmSync(path.join(MemoryStore.dreamsDir(dir), `${old.id}.md`), { force: true });
    });
  }

  /**
   * Undo a dream's changes (all, or those of `ids`): each entry goes back to
   * how it was before the dream (an added one away), as a new revision; one
   * version for all. An entry changed since the dream is left as it is and
   * listed in `conflicts`.
   */
  undoDream(dir: string, reportId: string, ids: string[] | null, meta: ChangeMeta): Promise<{ report: DreamReport; undone: number; conflicts: string[] }> {
    return this.serial(dir, async () => {
      const report = this.dreamReport(dir, reportId);
      if (!report) throw new MemoryError("找不到这份醒来报告。", "No such wake report.");
      await this.ensureHistory(dir);
      const now = new Date(this.now()).toISOString();
      const touched: string[] = [];
      const conflicts: string[] = [];
      for (const change of report.changes) {
        if (change.undone || (ids && !ids.includes(change.id))) continue;
        const current = this.get(dir, change.id);
        if ((current?.revision ?? 0) !== change.after.revision) {
          conflicts.push(current?.title ?? change.after.title);
          continue;
        }
        if (!change.before) fs.rmSync(this.file(dir, change.id), { force: true });
        else this.writeEntry(dir, { ...change.before, revision: change.after.revision + 1, updated: now });
        change.undone = true;
        touched.push(change.id);
      }
      if (touched.length) {
        const what = touched.length === 1 ? report.changes.find((change) => change.id === touched[0])!.after.title : `${touched.length} 处改动`;
        await this.commit(dir, touched, meta.author, `撤销梦境 ${report.id}：${what}`, "user");
        writeAtomic(path.join(MemoryStore.dreamsDir(dir), `${report.id}.md`), serializeDreamReport(report));
      }
      return { report, undone: touched.length, conflicts };
    });
  }

  /** The user opened a report (the chat's banner goes away). */
  markDreamSeen(dir: string, reportId: string): Promise<void> {
    return this.serial(dir, async () => {
      const report = this.dreamReport(dir, reportId);
      if (!report || report.seen) return;
      writeAtomic(path.join(MemoryStore.dreamsDir(dir), `${report.id}.md`), serializeDreamReport({ ...report, seen: true }));
    });
  }

  // --- the whole memory ----------------------------------------------------------

  /** Everything, as one Markdown document (the panel's 导出). */
  exportMarkdown(dir: string, name: string): string {
    const { entries } = this.list(dir);
    const parts = [`# ${name} 的记忆`, "", `导出于 ${new Date(this.now()).toISOString()}`, ""];
    const order = { active: 0, pending: 1, archived: 2 } as const;
    for (const entry of [...entries].sort((a, b) => order[a.status] - order[b.status] || Number(b.pinned) - Number(a.pinned))) {
      parts.push(`## ${entry.title}`, "", `- id: ${entry.id}`, `- 类型: ${entry.kind}`, `- 状态: ${entry.status}${entry.pinned ? "（置顶）" : ""}`, `- 范围: ${entry.scope}`, `- 来源: ${entry.by}，${entry.source.trust}`, `- 修改于: ${entry.updated}`);
      if (entry.expires) parts.push(`- 到期: ${entry.expires}`);
      parts.push("", entry.body, "");
    }
    const summaries = this.recentSummaries(dir, { limit: 10_000 });
    if (summaries.length) {
      parts.push("# 会话摘要", "");
      for (const summary of summaries) {
        parts.push(`## ${summary.title}`, "", `- 会话: ${summary.session}`, `- 时间: ${summary.started} – ${summary.updated}`, `- 结果: ${summary.outcome}`);
        if (summary.files.length) parts.push(`- 文件: ${summary.files.join("、")}`);
        if (summary.summary) parts.push("", summary.summary);
        if (summary.lastRequest) parts.push("", `最近的请求：${summary.lastRequest}`);
        if (summary.lastAnswer) parts.push(`最后的回答：${summary.lastAnswer}`);
        parts.push("");
      }
    }
    return parts.join("\n");
  }

  /** Delete everything: entries, summaries and the version history. */
  clear(dir: string): Promise<void> {
    return this.serial(dir, async () => {
      for (const name of ["entries", "sessions", "dreams", "history.git"]) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
      this.memories.delete(dir);
    });
  }

  /** Forget the cache of a memory whose directory went away (an agent deleted). */
  drop(dir: string) {
    this.memories.delete(dir);
  }
}
