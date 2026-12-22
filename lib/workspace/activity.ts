/**
 * Who changed what in each workspace (docs/agent-team-design.md, "多个 agent
 * 同时写"), server-only.
 *
 *   <stateDir>/workspaces/<id>/activity.jsonl   one change per line, append-only
 *
 * Changes come from agents' file tools and shell commands (reported by the
 * extension) and from the user's file panel. The newest change of each file
 * is kept in memory, for the file panel and for the read-before-write check:
 * an agent that read a file and then wants to overwrite it is stopped when
 * someone else changed it in between.
 */
import fs from "node:fs";
import path from "node:path";

/** Who made a change: an agent (with the group it worked in) or the user. */
export type ChangeActor =
  | { kind: "agent"; id: string; name: string; group?: string }
  | { kind: "user" };

export interface ChangeRecord {
  at: number;
  /** Relative to the workspace root, "/"-separated. */
  path: string;
  by: ChangeActor;
  /** What changed it: a file tool (write, edit), "bash", or a file panel action (upload, move, delete, mkdir). */
  tool: string;
}

/** A change as kept in memory: `order` puts reads and changes of this process in sequence (0: from disk). */
type Indexed = ChangeRecord & { order: number };

/** Changes kept in memory per workspace (the newest per file). */
const MAX_FILES = 20_000;
/** How much of activity.jsonl is read back when a workspace is first used. */
const TAIL_BYTES = 2 * 1024 * 1024;

const sameActor = (a: ChangeActor, b: ChangeActor) =>
  a.kind === b.kind && (a.kind === "user" || a.id === (b as { id: string }).id);

export class WorkspaceActivity {
  /** workspace id → path → newest change. */
  private readonly latest = new Map<string, Map<string, Indexed>>();
  /** reader (agent or member instance id) → workspace id + path → the order of its last read. */
  private readonly reads = new Map<string, Map<string, number>>();
  /**
   * Orders reads and changes: timestamps can't (a read and another agent's
   * change may share a millisecond).
   */
  private clock = 0;
  /** Agents (or member instances) in a run → the files they changed in it, per workspace. */
  private readonly runs = new Map<string, Map<string, Set<string>>>();

  constructor(private readonly recordDir: (workspaceId: string) => string) {}

  private file(workspaceId: string) {
    return path.join(this.recordDir(workspaceId), "activity.jsonl");
  }

  private index(workspaceId: string): Map<string, Indexed> {
    let index = this.latest.get(workspaceId);
    if (index) return index;
    index = new Map();
    this.latest.set(workspaceId, index);
    let text = "";
    try {
      const fd = fs.openSync(this.file(workspaceId), "r");
      try {
        const size = fs.fstatSync(fd).size;
        const start = Math.max(0, size - TAIL_BYTES);
        const buffer = Buffer.alloc(size - start);
        fs.readSync(fd, buffer, 0, buffer.length, start);
        text = buffer.toString("utf8");
        if (start > 0) text = text.slice(text.indexOf("\n") + 1);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return index;
    }
    for (const line of text.split("\n")) {
      if (!line) continue;
      try {
        const record = JSON.parse(line) as ChangeRecord;
        // Older than anything this process saw: order 0.
        if (typeof record.path === "string" && typeof record.at === "number" && record.by) index.set(record.path, { ...record, order: 0 });
      } catch {
        /* a torn line */
      }
    }
    return index;
  }

  /** An agent's run starts: collect the files it changes until the run ends. */
  beginRun(source: string) {
    this.runs.set(source, new Map());
  }

  /** The files an agent's current run changed so far, per workspace (empty when it isn't running). */
  runFiles(source: string): Map<string, string[]> {
    return new Map([...(this.runs.get(source) ?? new Map<string, Set<string>>()).entries()].map(([id, files]) => [id, [...files]]));
  }

  /** An agent's run ended: the files it changed, per workspace. */
  endRun(source: string): Map<string, string[]> {
    const run = this.runs.get(source);
    this.runs.delete(source);
    return new Map([...(run ?? new Map<string, Set<string>>()).entries()].map(([id, files]) => [id, [...files]]));
  }

  /** Record changes to files of one workspace; `source` is the reporting agent or member instance. */
  record(workspaceId: string, paths: string[], by: ChangeActor, tool: string, at = Date.now(), source?: string) {
    if (!paths.length) return;
    const run = source ? this.runs.get(source) : undefined;
    if (run) {
      const files = run.get(workspaceId) ?? new Set<string>();
      for (const file of paths) files.add(file);
      run.set(workspaceId, files);
    }
    const index = this.index(workspaceId);
    const lines: string[] = [];
    for (const file of new Set(paths)) {
      const record: ChangeRecord = { at, path: file, by, tool };
      index.delete(file); // keep insertion order = recency
      index.set(file, { ...record, order: ++this.clock });
      lines.push(JSON.stringify(record));
    }
    while (index.size > MAX_FILES) index.delete(index.keys().next().value!);
    try {
      fs.mkdirSync(path.dirname(this.file(workspaceId)), { recursive: true, mode: 0o700 });
      fs.appendFileSync(this.file(workspaceId), `${lines.join("\n")}\n`, { mode: 0o600 });
    } catch {
      /* the in-memory record still serves the check */
    }
  }

  /** The newest change of a file. */
  last(workspaceId: string, file: string): ChangeRecord | undefined {
    const indexed = this.index(workspaceId).get(file);
    if (!indexed) return undefined;
    const { order: _order, ...record } = indexed;
    void _order;
    return record;
  }

  /** The newest change of each direct entry of a folder ("" is the root); a folder shows its newest change inside. */
  inFolder(workspaceId: string, folder: string): Map<string, ChangeRecord> {
    const prefix = folder ? `${folder}/` : "";
    const result = new Map<string, ChangeRecord>();
    for (const record of this.index(workspaceId).values()) {
      if (!record.path.startsWith(prefix)) continue;
      const name = record.path.slice(prefix.length).split("/")[0];
      if (!name) continue;
      const seen = result.get(name);
      if (!seen || seen.at <= record.at) result.set(name, { at: record.at, path: record.path, by: record.by, tool: record.tool });
    }
    return result;
  }

  /** An agent read a file (its content is now what it knows). */
  noteRead(reader: string, workspaceId: string, file: string) {
    let reads = this.reads.get(reader);
    if (!reads) this.reads.set(reader, (reads = new Map()));
    const key = `${workspaceId}\0${file}`;
    reads.delete(key); // keep insertion order = recency, so the least recently read file goes first
    reads.set(key, ++this.clock);
    if (reads.size > MAX_FILES) reads.delete(reads.keys().next().value!);
  }

  /**
   * Whether `actor` (as `reader`) may overwrite a file: refused (with the
   * change that came between) when it read the file and someone else changed
   * it afterwards. A file it never read, or changed last itself, is fine.
   */
  checkWrite(reader: string, actor: ChangeActor, workspaceId: string, file: string): ChangeRecord | null {
    const read = this.reads.get(reader)?.get(`${workspaceId}\0${file}`);
    if (read === undefined) return null;
    const last = this.index(workspaceId).get(file);
    if (!last || sameActor(last.by, actor) || last.order < read) return null;
    return this.last(workspaceId, file)!;
  }

  /** Forget a deleted workspace. */
  forget(workspaceId: string) {
    this.latest.delete(workspaceId);
    for (const [reader, reads] of this.reads) {
      for (const key of reads.keys()) if (key.startsWith(`${workspaceId}\0`)) reads.delete(key);
      if (!reads.size) this.reads.delete(reader);
    }
  }

  /** Forget a deleted agent or member instance: what it read, and a run it was in. */
  forgetReader(reader: string) {
    this.reads.delete(reader);
    this.runs.delete(reader);
  }
}

/** How a change's author is named to agents and in the UI. */
export function actorName(actor: ChangeActor): string {
  if (actor.kind === "user") return "用户";
  return actor.group ? `${actor.name}（群「${actor.group}」）` : actor.name;
}
