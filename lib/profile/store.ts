/**
 * ProfileStore — the only writer of the user profile (server-only;
 * docs/multi-session-memory-design.md, part 4). The profile is one directory:
 *
 *   <stateDir>/profile/files/profile.json        the basic fields (mode 600)
 *   <stateDir>/profile/files/entries/<id>.md     the other entries
 *   <stateDir>/profile/proposals.jsonl           what agents proposed, and what became of it
 *   <stateDir>/profile/history.git               versions of files/
 *
 * Only the user writes the profile; agents propose. A proposal that repeats
 * an entry is not stored, one that repeats a pending proposal adds its
 * evidence to it, and one like a proposal the user declined is dropped, so
 * the user isn't asked twice. Changes are queued one at a time and name the
 * revision they read. Files are re-read when they change on disk.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { similarity } from "../memory/search";
import { findSecret } from "../memory/secrets";
import { versionsAvailable, WorkspaceVersions, type VersionInfo, type VersionScope } from "../workspace/versions";
import { parseBasics, parseProfileEntry, parseProposal, serializeBasics, serializeProfileEntry, serializeProposal } from "./format";
import {
  FIELD_TEXT,
  KIND_TEXT,
  PROFILE_FIELDS,
  PROFILE_LIMITS,
  PROPOSAL_STATUS_TEXT,
  PROPOSAL_TRUST_TEXT,
  VISIBILITY_TEXT,
  titleFrom,
  type BrokenProfileEntry,
  type ProfileBasics,
  type ProfileEntry,
  type ProfileEntryInput,
  type ProfileKind,
  type ProfileProposal,
  type ProfileVisibility,
  type ProposalEvidence,
  type ProposalStatus,
  type UserProfileAccess,
  type UserProfileOverview,
  type UserProfileSummary,
} from "./profile-config";
import { orderedEntries, profileSection, type ProfileSectionResult } from "./prompt";

/** An error with a message for the user (the profile page) and one for the agent (tools). */
export class ProfileError extends Error {
  constructor(message: string, readonly english: string) {
    super(message);
  }
}

/** Texts at least this alike are the same thing. */
const DUPLICATE = 0.6;
/** A proposed change this close to the entry changes nothing. */
const UNCHANGED = 0.9;
const ENTRY_FILE = /^(p-[a-z0-9]{6})\.md$/;
const USER = "用户";

function writeAtomic(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(temp, text, { mode: 0o600 });
  fs.renameSync(temp, file);
}

function randomId(prefix: string) {
  return `${prefix}-${[...randomBytes(6)].map((byte) => "abcdefghijklmnopqrstuvwxyz0123456789"[byte % 36]).join("")}`;
}

const entryText = (entry: { title: string; body: string }) => `${entry.title}\n${entry.body}`;
const proposalText = (proposal: { title: string; text: string }) => `${proposal.title}\n${proposal.text}`;

interface Cached<T> {
  value: T;
  mtime: number;
  size: number;
}

/** What an agent proposes. */
export interface ProposalInput {
  kind: ProfileKind;
  title?: string;
  text: string;
  replaces?: string;
  visibility?: ProfileVisibility;
}

/** What became of a proposal. */
export type ProposeOutcome =
  /** Stored, waiting for the user. */
  | { outcome: "new"; proposal: ProfileProposal }
  /** The same as a pending proposal: its evidence was added there. */
  | { outcome: "merged"; proposal: ProfileProposal }
  /** The profile already says this. */
  | { outcome: "exists"; entry: ProfileEntry }
  /** The change wouldn't change the entry. */
  | { outcome: "unchanged"; entry: ProfileEntry }
  /** The user declined the same proposal before. */
  | { outcome: "declined"; proposal: ProfileProposal };

export interface EntryChange {
  entry: ProfileEntry;
  created: boolean;
  commit?: string;
}

export class ProfileStore {
  readonly dir: string;
  private readonly versions: WorkspaceVersions;
  private readonly useVersions: boolean;
  private readonly log: (message: string) => void;
  private readonly now: () => number;
  private queue: Promise<unknown> = Promise.resolve();
  private entries = new Map<string, Cached<ProfileEntry>>();
  private broken = new Map<string, Cached<BrokenProfileEntry>>();
  private basicsCache: (Cached<{ basics: ProfileBasics; revision: number }>) | null = null;
  private proposalsCache: (Cached<{ proposals: Map<string, ProfileProposal>; lines: number }>) | null = null;

  constructor(dir: string, options: { log?: (message: string) => void; now?: () => number; versions?: boolean } = {}) {
    this.dir = dir;
    this.log = options.log ?? (() => {});
    this.now = options.now ?? Date.now;
    this.useVersions = options.versions ?? versionsAvailable();
    // The history is <dir>/history.git with files/ as the work tree.
    this.versions = new WorkspaceVersions((id) => id, this.log, { now: this.now });
  }

  private get filesDir() {
    return path.join(this.dir, "files");
  }

  private get entriesDir() {
    return path.join(this.filesDir, "entries");
  }

  private get basicsFile() {
    return path.join(this.filesDir, "profile.json");
  }

  private get proposalsFile() {
    return path.join(this.dir, "proposals.jsonl");
  }

  private entryFile(id: string) {
    return path.join(this.entriesDir, `${id}.md`);
  }

  private scope(): VersionScope | null {
    if (!this.useVersions) return null;
    fs.mkdirSync(this.filesDir, { recursive: true, mode: 0o700 });
    return { id: this.dir, root: this.filesDir, keepDays: 0 };
  }

  get versioned(): boolean {
    return this.useVersions;
  }

  /** Run changes one at a time. */
  private serial<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task);
    this.queue = next.then(() => {}, () => {});
    return next;
  }

  private stamp() {
    return new Date(this.now()).toISOString();
  }

  // --- reading -----------------------------------------------------------------

  /** The basic fields and their revision. */
  basics(): { basics: ProfileBasics; revision: number } {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(this.basicsFile);
    } catch {
      this.basicsCache = null;
      return { basics: {}, revision: 0 };
    }
    const cached = this.basicsCache;
    if (cached && cached.mtime === stat.mtimeMs && cached.size === stat.size) return cached.value;
    let value: { basics: ProfileBasics; revision: number };
    try {
      value = parseBasics(fs.readFileSync(this.basicsFile, "utf8"));
    } catch (error) {
      this.log(`profile: profile.json doesn't parse: ${(error as Error).message}`);
      value = { basics: {}, revision: 0 };
    }
    this.basicsCache = { value, mtime: stat.mtimeMs, size: stat.size };
    return value;
  }

  private refreshEntries() {
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.entriesDir);
    } catch {
      /* no entries yet */
    }
    const seen = new Set<string>();
    for (const name of names) {
      const match = ENTRY_FILE.exec(name);
      if (!match) continue;
      const id = match[1];
      let stat: fs.Stats;
      try {
        stat = fs.statSync(this.entryFile(id));
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      seen.add(id);
      const cached = this.entries.get(id) ?? this.broken.get(id);
      if (cached && cached.mtime === stat.mtimeMs && cached.size === stat.size) continue;
      this.entries.delete(id);
      this.broken.delete(id);
      try {
        const entry = parseProfileEntry(fs.readFileSync(this.entryFile(id), "utf8"));
        if (entry.id !== id) throw new Error(`its id is ${entry.id}, not ${id}`);
        this.entries.set(id, { value: entry, mtime: stat.mtimeMs, size: stat.size });
      } catch (error) {
        this.broken.set(id, { value: { id, error: (error as Error).message }, mtime: stat.mtimeMs, size: stat.size });
      }
    }
    for (const id of [...this.entries.keys(), ...this.broken.keys()]) {
      if (seen.has(id)) continue;
      this.entries.delete(id);
      this.broken.delete(id);
    }
  }

  /** Every entry, in the order the user added them, and the files that don't parse. */
  list(): { entries: ProfileEntry[]; broken: BrokenProfileEntry[] } {
    this.refreshEntries();
    return {
      entries: orderedEntries([...this.entries.values()].map((cached) => cached.value)),
      broken: [...this.broken.values()].map((cached) => cached.value),
    };
  }

  get(id: string): ProfileEntry | undefined {
    this.refreshEntries();
    return this.entries.get(id)?.value;
  }

  /** An entry by id, or by its title (exactly, or the one title that contains the words). */
  find(ref: string): ProfileEntry | undefined {
    const wanted = ref.trim();
    if (/^p-[a-z0-9]{6}$/.test(wanted)) return this.get(wanted);
    const key = wanted.toLowerCase().replace(/\s+/g, " ");
    const { entries } = this.list();
    const exact = entries.find((entry) => entry.title.toLowerCase() === key);
    if (exact) return exact;
    const loose = entries.filter((entry) => entry.title.toLowerCase().includes(key) || key.includes(entry.title.toLowerCase()));
    return loose.length === 1 ? loose[0] : undefined;
  }

  private loadProposals(): Map<string, ProfileProposal> {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(this.proposalsFile);
    } catch {
      this.proposalsCache = null;
      return new Map();
    }
    const cached = this.proposalsCache;
    if (cached && cached.mtime === stat.mtimeMs && cached.size === stat.size) return cached.value.proposals;
    const proposals = new Map<string, ProfileProposal>();
    let lines = 0;
    for (const line of fs.readFileSync(this.proposalsFile, "utf8").split("\n")) {
      if (!line.trim()) continue;
      lines++;
      const proposal = parseProposal(line);
      if (proposal) proposals.set(proposal.id, proposal);
    }
    this.proposalsCache = { value: { proposals, lines }, mtime: stat.mtimeMs, size: stat.size };
    return proposals;
  }

  /** Proposals: pending ones first (oldest first), then decided ones, newest first. */
  proposals({ decided = 50 }: { decided?: number } = {}): ProfileProposal[] {
    const all = [...this.loadProposals().values()];
    const pending = all.filter((item) => item.status === "pending").sort((a, b) => Date.parse(a.created) - Date.parse(b.created));
    const done = all.filter((item) => item.status !== "pending").sort((a, b) => Date.parse(b.updated) - Date.parse(a.updated)).slice(0, decided);
    return [...pending, ...done];
  }

  proposal(id: string): ProfileProposal | undefined {
    return this.loadProposals().get(id);
  }

  summary(): UserProfileSummary {
    const { basics } = this.basics();
    return {
      pending: [...this.loadProposals().values()].filter((item) => item.status === "pending").length,
      entries: this.list().entries.length,
      basics: PROFILE_FIELDS.some((field) => basics[field]),
    };
  }

  overview(identity?: string): UserProfileOverview {
    const { basics, revision } = this.basics();
    const { entries, broken } = this.list();
    return { basics, basicsRevision: revision, entries, broken, proposals: this.proposals(), versions: this.useVersions, ...(identity ? { identity } : {}) };
  }

  /** The `<user_profile>` section for an agent with this access. */
  section(access: UserProfileAccess): ProfileSectionResult {
    return profileSection(this.basics().basics, this.list().entries, access);
  }

  /** Entries that say about the same as this text (for memory_save's note). */
  similar(text: string, threshold = DUPLICATE): ProfileEntry[] {
    return this.list().entries.filter((entry) => similarity(entryText(entry), text) >= threshold).slice(0, 3);
  }

  // --- the user's changes --------------------------------------------------------

  private async commit(files: string[], message: string): Promise<string | undefined> {
    const scope = this.scope();
    if (!scope) return undefined;
    try {
      const version = await this.versions.snapshot(scope, files, { author: USER, message, kind: "user" });
      return version?.commit;
    } catch (error) {
      this.log(`profile: could not record a version: ${(error as Error).message}`);
      return undefined;
    }
  }

  private async ensureHistory() {
    const scope = this.scope();
    if (scope) await this.versions.ensure(scope).catch((error) => this.log(`profile: could not start the history: ${error.message}`));
  }

  /** Change the basic fields (all of them: an empty field is cleared); `revision` is the one read. */
  setBasics(basics: ProfileBasics, revision: number): Promise<{ basics: ProfileBasics; revision: number }> {
    return this.serial(async () => {
      const current = this.basics();
      if (revision !== current.revision) throw new ProfileError("基本信息在你打开之后被改过，请重新打开后再改。", "The basics changed since.");
      const secret = findSecret(Object.values(basics).join("\n"));
      if (secret) throw new ProfileError("不要把密码和密钥写进用户资料。", `This looks like ${secret}.`);
      await this.ensureHistory();
      const next = { basics, revision: current.revision + 1 };
      writeAtomic(this.basicsFile, serializeBasics(basics, next.revision));
      await this.commit(["profile.json"], "修改基本信息");
      return this.basics();
    });
  }

  private writeEntry(entry: ProfileEntry) {
    writeAtomic(this.entryFile(entry.id), serializeProfileEntry(entry));
  }

  private newEntryId(): string {
    for (;;) {
      const id = randomId("p");
      if (!fs.existsSync(this.entryFile(id))) return id;
    }
  }

  /** Write an entry; the caller holds the queue. */
  private async putEntry(
    input: ProfileEntryInput,
    { id, revision, source, message }: { id?: string; revision?: number; source?: ProfileEntry["source"]; message?: string },
  ): Promise<EntryChange> {
    const secret = findSecret(`${input.title}\n${input.body}`);
    if (secret) throw new ProfileError("不要把密码和密钥写进用户资料。", `This looks like ${secret}; never put passwords, keys or tokens in the user profile.`);
    const existing = id ? this.get(id) : undefined;
    if (id && !existing) throw new ProfileError("这一条不存在了。", `There is no profile entry ${id}.`);
    if (existing && revision !== undefined && revision !== existing.revision) {
      throw new ProfileError("这一条在你打开之后被改过，请重新打开后再改。", `Entry ${existing.id} changed since.`);
    }
    if (!existing && this.list().entries.length >= PROFILE_LIMITS.entries) {
      throw new ProfileError(`用户资料最多 ${PROFILE_LIMITS.entries} 条。`, `The user profile holds at most ${PROFILE_LIMITS.entries} entries.`);
    }
    await this.ensureHistory();
    const now = this.stamp();
    const merged = source || existing?.source
      ? {
          proposals: [...new Set([...(existing?.source?.proposals ?? []), ...(source?.proposals ?? [])])].slice(-50),
          agents: [...new Set([...(existing?.source?.agents ?? []), ...(source?.agents ?? [])])].slice(-50),
        }
      : undefined;
    const entry: ProfileEntry = {
      id: existing?.id ?? this.newEntryId(),
      kind: input.kind,
      title: input.title,
      body: input.body,
      visibility: input.visibility,
      created: existing?.created ?? now,
      updated: now,
      revision: (existing?.revision ?? 0) + 1,
      ...(merged ? { source: merged } : {}),
    };
    this.writeEntry(entry);
    const commit = await this.commit([`entries/${entry.id}.md`], message ?? `${existing ? "修改" : "新增"}：${entry.title}`);
    return { entry: this.get(entry.id) ?? entry, created: !existing, ...(commit ? { commit } : {}) };
  }

  /** Add an entry, or change one (`id` with the `revision` read). */
  saveEntry(input: ProfileEntryInput & { id?: string; revision?: number }, message?: string): Promise<EntryChange> {
    return this.serial(() => this.putEntry(input, { id: input.id, revision: input.revision, message }));
  }

  /** Delete an entry (it stays in the version history). */
  removeEntry(id: string, revision?: number): Promise<void> {
    return this.serial(async () => {
      const entry = this.get(id);
      if (!entry && !this.broken.has(id)) return;
      if (entry && revision !== undefined && revision !== entry.revision) throw new ProfileError("这一条在你打开之后被改过。", `Entry ${id} changed since.`);
      await this.ensureHistory();
      fs.rmSync(this.entryFile(id), { force: true });
      await this.commit([`entries/${id}.md`], `删除：${entry?.title ?? id}`);
    });
  }

  // --- proposals -------------------------------------------------------------------

  private appendProposal(proposal: ProfileProposal) {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const all = this.loadProposals();
    const lines = this.proposalsCache?.value.lines ?? 0;
    all.set(proposal.id, proposal);
    if (lines + 1 > Math.max(200, all.size * 3)) {
      // Keep the file short: one line per proposal.
      writeAtomic(this.proposalsFile, [...all.values()].map(serializeProposal).join("\n") + "\n");
    } else {
      fs.appendFileSync(this.proposalsFile, `${serializeProposal(proposal)}\n`, { mode: 0o600 });
    }
    this.proposalsCache = null;
  }

  /**
   * An agent's proposal. Refused for secrets; not stored when the profile
   * already says it, when it repeats a pending proposal (the evidence is
   * added there) or one the user declined.
   */
  propose(input: ProposalInput, evidence: ProposalEvidence): Promise<ProposeOutcome> {
    return this.serial(async () => {
      const text = input.text.replace(/\r\n/g, "\n").trim();
      const title = input.title?.replace(/\s+/g, " ").trim() || titleFrom(text);
      if (!text) throw new ProfileError("提议是空的。", "Give the text to propose.");
      if ([...text].length > PROFILE_LIMITS.body) throw new ProfileError("提议太长。", `The text is at most ${PROFILE_LIMITS.body} characters: one point, short.`);
      if ([...title].length > PROFILE_LIMITS.title) throw new ProfileError("标题太长。", `The title is at most ${PROFILE_LIMITS.title} characters.`);
      const secret = findSecret(`${title}\n${text}`);
      if (secret) throw new ProfileError("提议里像是有密码或密钥。", `This looks like ${secret}; never put passwords, keys or tokens in the user profile.`);
      const candidate = `${title}\n${text}`;
      let replaces: ProfileEntry | undefined;
      if (input.replaces) {
        replaces = this.get(input.replaces);
        if (!replaces) throw new ProfileError("要改的条目不存在。", `There is no profile entry ${input.replaces}; to add a new one, leave out replaces.`);
        if (similarity(entryText(replaces), candidate) >= UNCHANGED && replaces.kind === input.kind) return { outcome: "unchanged", entry: replaces };
      } else {
        const same = this.list().entries.find((entry) => similarity(entryText(entry), candidate) >= DUPLICATE);
        if (same) return { outcome: "exists", entry: same };
      }
      const sameTarget = (proposal: ProfileProposal) => (proposal.replaces ?? null) === (replaces?.id ?? null);
      const all = [...this.loadProposals().values()];
      const like = (proposal: ProfileProposal) => sameTarget(proposal) && similarity(proposalText(proposal), candidate) >= DUPLICATE;
      const declined = all.find((proposal) => proposal.status === "rejected" && like(proposal));
      if (declined) return { outcome: "declined", proposal: declined };
      const pending = all.find((proposal) => proposal.status === "pending" && like(proposal));
      const now = this.stamp();
      const quote = evidence.quote ? [...evidence.quote.trim()].slice(0, PROFILE_LIMITS.quote).join("") : undefined;
      const item: ProposalEvidence = { ...evidence, ...(quote ? { quote } : {}), at: now };
      if (pending) {
        const repeat = pending.evidence.findIndex((old) => old.agentId === item.agentId && old.session === item.session);
        const evidenceList = repeat === -1 ? [...pending.evidence, item] : pending.evidence.map((old, index) => (index === repeat ? { ...old, ...item } : old));
        const next: ProfileProposal = { ...pending, evidence: evidenceList.slice(-20), updated: now };
        this.appendProposal(next);
        return { outcome: "merged", proposal: next };
      }
      if (all.filter((proposal) => proposal.status === "pending").length >= PROFILE_LIMITS.pending) {
        throw new ProfileError("待确认的提议太多。", `${PROFILE_LIMITS.pending} proposals already wait for the user; don't propose more until they decide.`);
      }
      let id = randomId("pp");
      while (all.some((proposal) => proposal.id === id)) id = randomId("pp");
      const proposal: ProfileProposal = {
        id,
        kind: input.kind,
        title,
        text,
        ...(replaces ? { replaces: replaces.id } : {}),
        visibility: input.visibility ?? replaces?.visibility ?? "always",
        evidence: [item],
        status: "pending",
        created: now,
        updated: now,
      };
      this.appendProposal(proposal);
      return { outcome: "new", proposal };
    });
  }

  private decide(proposal: ProfileProposal, status: ProposalStatus, entry?: string) {
    this.appendProposal({ ...proposal, status, updated: this.stamp(), ...(entry ? { entry } : {}) });
  }

  private pendingProposal(id: string): ProfileProposal {
    const proposal = this.proposal(id);
    if (!proposal) throw new ProfileError("这个提议不存在。", `There is no proposal ${id}.`);
    if (proposal.status !== "pending") throw new ProfileError(`这个提议已经${PROPOSAL_STATUS_TEXT[proposal.status]}。`, `Proposal ${id} is ${proposal.status}.`);
    return proposal;
  }

  private static agentNames(proposal: ProfileProposal) {
    return [...new Set(proposal.evidence.map((item) => item.agentName))];
  }

  /**
   * Accept a proposal, as it is or as the user edited it: a new entry, or a
   * change to the entry it replaces (`revision`: the entry's revision the
   * user saw).
   */
  accept(id: string, input: ProfileEntryInput, revision?: number): Promise<EntryChange> {
    return this.serial(async () => {
      const proposal = this.pendingProposal(id);
      const target = proposal.replaces && this.get(proposal.replaces) ? proposal.replaces : undefined;
      const names = ProfileStore.agentNames(proposal);
      const change = await this.putEntry(input, {
        id: target,
        revision: target ? revision : undefined,
        source: { proposals: [proposal.id], agents: names },
        message: `接受提议：${input.title}（来自 ${names.join("、")}）`,
      });
      this.decide(proposal, "accepted", change.entry.id);
      return change;
    });
  }

  /** Put a proposal into an existing entry, with the text the user wrote for it. */
  mergeInto(id: string, entryId: string, input: ProfileEntryInput, revision: number): Promise<EntryChange> {
    return this.serial(async () => {
      const proposal = this.pendingProposal(id);
      const names = ProfileStore.agentNames(proposal);
      const change = await this.putEntry(input, {
        id: entryId,
        revision,
        source: { proposals: [proposal.id], agents: names },
        message: `合并提议：${input.title}（来自 ${names.join("、")}）`,
      });
      this.decide(proposal, "merged", change.entry.id);
      return change;
    });
  }

  /** Decline a proposal; the same one is not asked again. */
  reject(id: string): Promise<ProfileProposal> {
    return this.serial(async () => {
      const proposal = this.pendingProposal(id);
      this.decide(proposal, "rejected");
      return this.proposal(id)!;
    });
  }

  // --- versions --------------------------------------------------------------------

  /** The versions of the profile, or of one file (`profile.json`, `entries/<id>.md`). */
  history(file?: string): Promise<VersionInfo[]> {
    const scope = this.scope();
    if (!scope) return Promise.resolve([]);
    if (file !== undefined && !ProfileStore.isVersionPath(file)) return Promise.resolve([]);
    return this.versions.list(scope, { ...(file ? { path: file } : {}), limit: 100 });
  }

  static isVersionPath(file: string): boolean {
    return file === "profile.json" || /^entries\/p-[a-z0-9]{6}\.md$/.test(file);
  }

  async readVersion(file: string, commit: string): Promise<string | null> {
    const scope = this.scope();
    if (!scope || !ProfileStore.isVersionPath(file)) return null;
    return (await this.versions.read(scope, file, commit))?.toString("utf8") ?? null;
  }

  /** Put a file back as it was in a version; the restore is a revision (and a version) of its own. */
  restoreVersion(file: string, commit: string): Promise<void> {
    return this.serial(async () => {
      const scope = this.scope();
      if (!scope) throw new ProfileError("服务器上没有 git，没有版本记录。", "No versions without git.");
      if (!ProfileStore.isVersionPath(file)) throw new ProfileError("不能恢复这个文件。", "Unknown file.");
      const data = await this.versions.read(scope, file, commit);
      if (!data) throw new ProfileError("这个版本里没有这个文件。", "The file is not in that version.");
      const label = `（${commit.slice(0, 8)} 的版本）`;
      if (file === "profile.json") {
        const old = parseBasics(data.toString("utf8"));
        writeAtomic(this.basicsFile, serializeBasics(old.basics, this.basics().revision + 1));
        await this.commit([file], `恢复基本信息${label}`);
        return;
      }
      const old = parseProfileEntry(data.toString("utf8"));
      const current = this.get(old.id);
      if (!current && this.list().entries.length >= PROFILE_LIMITS.entries) {
        throw new ProfileError(`用户资料最多 ${PROFILE_LIMITS.entries} 条。`, "The profile is full.");
      }
      this.writeEntry({ ...old, revision: Math.max(current?.revision ?? 0, old.revision) + 1, updated: this.stamp() });
      await this.commit([file], `恢复：${old.title}${label}`);
    });
  }

  // --- the whole profile -------------------------------------------------------------

  /** Everything, as one Markdown document (the page's 导出). */
  exportMarkdown(): string {
    const { basics } = this.basics();
    const parts = ["# 用户资料", "", `导出于 ${this.stamp()}`, ""];
    const filled = PROFILE_FIELDS.filter((field) => basics[field]);
    if (filled.length) {
      parts.push("## 基本信息", "", ...filled.map((field) => `- ${FIELD_TEXT[field].label}：${basics[field]}`), "");
    }
    for (const entry of this.list().entries) {
      parts.push(`## ${entry.title}`, "", `- id: ${entry.id}`, `- 类型: ${KIND_TEXT[entry.kind]}`, `- 显示: ${VISIBILITY_TEXT[entry.visibility]}`, `- 修改于: ${entry.updated}`);
      if (entry.source?.agents.length) parts.push(`- 来自提议: ${entry.source.agents.join("、")}`);
      parts.push("", entry.body, "");
    }
    const pending = this.proposals({ decided: 0 });
    if (pending.length) {
      parts.push("# 待确认的提议", "");
      for (const proposal of pending) {
        parts.push(`## ${proposal.title}`, "", `- id: ${proposal.id}`, `- 类型: ${KIND_TEXT[proposal.kind]}`);
        if (proposal.replaces) parts.push(`- 修改: ${proposal.replaces}`);
        for (const item of proposal.evidence) {
          parts.push(`- ${item.agentName}（${PROPOSAL_TRUST_TEXT[item.trust]}，${item.at}）${item.quote ? `：「${item.quote}」` : ""}`);
        }
        parts.push("", proposal.text, "");
      }
    }
    return parts.join("\n");
  }
}
