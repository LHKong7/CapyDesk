/**
 * Groups on disk (server-only):
 *
 *   <stateDir>/groups/<group id>/
 *     group.json        the group's settings
 *     messages.jsonl    group messages, append-only
 *     delivery.json     per member: the last message delivered into its session
 *     members/<agent id>/sessions/, agent-terminal/, instructions.md
 */
import fs from "node:fs";
import path from "node:path";

import { moveAcross, stamp } from "../workspace/manager";
import { isGroupId, normalizeGroup, type GroupMessage, type GroupProfile } from "./group-config";

const CHUNK = 64 * 1024;
/** Longest line read back from messages.jsonl; longer ones are skipped. */
const MAX_LINE = 4 * 1024 * 1024;

export function groupDir(stateDir: string, id: string): string {
  if (!isGroupId(id)) throw new Error("群组标识无效。");
  return path.join(stateDir, "groups", id);
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function writeJson(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2));
  fs.renameSync(`${file}.tmp`, file);
}

function isMessage(value: unknown): value is GroupMessage {
  const message = value as GroupMessage;
  return typeof message === "object" && message !== null && Number.isInteger(message.seq) && typeof message.from === "string"
    && typeof message.text === "string" && typeof message.at === "number";
}

/**
 * Read messages.jsonl backwards: the newest messages first, until `take`
 * says to stop. Never loads the whole file.
 */
function readBackwards(file: string, take: (message: GroupMessage) => boolean): void {
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return;
  }
  try {
    let position = fs.fstatSync(fd).size;
    let tail = Buffer.alloc(0);
    while (position > 0) {
      const size = Math.min(CHUNK, position);
      position -= size;
      const chunk = Buffer.alloc(size);
      fs.readSync(fd, chunk, 0, size, position);
      let buffer = Buffer.concat([chunk, tail]);
      let end = buffer.length;
      for (let i = buffer.length - 1; i >= 0; i--) {
        if (buffer[i] !== 0x0a) continue;
        const line = buffer.subarray(i + 1, end);
        end = i;
        if (line.length && !emit(line)) return;
      }
      buffer = buffer.subarray(0, end);
      if (buffer.length > MAX_LINE) buffer = Buffer.alloc(0); // an absurd line: skip it
      tail = buffer;
    }
    if (tail.length) emit(tail);
  } finally {
    fs.closeSync(fd);
  }
  function emit(line: Buffer): boolean {
    let value: unknown;
    try {
      value = JSON.parse(line.toString("utf8"));
    } catch {
      return true;
    }
    return isMessage(value) ? take(value) : true;
  }
}

export class GroupStore {
  constructor(private readonly stateDir: string, private readonly log: (message: string) => void = () => {}) {}

  dir(id: string): string {
    return groupDir(this.stateDir, id);
  }

  list(): GroupProfile[] {
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(path.join(this.stateDir, "groups"));
    } catch {
      return [];
    }
    const groups: GroupProfile[] = [];
    for (const id of entries) {
      if (!isGroupId(id)) continue;
      const stored = readJson(path.join(this.dir(id), "group.json"));
      if (!stored) continue;
      try {
        groups.push(normalizeGroup(stored, id));
      } catch (error) {
        this.log(`ignoring invalid group ${id}: ${(error as Error).message}`);
      }
    }
    return groups.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  save(group: GroupProfile) {
    writeJson(path.join(this.dir(group.id), "group.json"), group);
  }

  append(id: string, message: GroupMessage) {
    const file = path.join(this.dir(id), "messages.jsonl");
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(file, `${JSON.stringify(message)}\n`, { mode: 0o600 });
  }

  /**
   * The newest messages before `beforeSeq` (all when omitted), oldest first,
   * at most `limit` of them and about `maxBytes` of JSON.
   */
  read(id: string, { limit, maxBytes, beforeSeq }: { limit: number; maxBytes: number; beforeSeq?: number }) {
    const messages: GroupMessage[] = [];
    let bytes = 0;
    let hasEarlier = false;
    readBackwards(path.join(this.dir(id), "messages.jsonl"), (message) => {
      if (beforeSeq !== undefined && message.seq >= beforeSeq) return true;
      const size = JSON.stringify(message).length;
      if (messages.length >= limit || (messages.length && bytes + size > maxBytes)) {
        hasEarlier = true;
        return false;
      }
      messages.push(message);
      bytes += size;
      return true;
    });
    return { messages: messages.reverse(), hasEarlier };
  }

  /** The newest message's seq (0 when there are none). */
  lastSeq(id: string): number {
    let seq = 0;
    readBackwards(path.join(this.dir(id), "messages.jsonl"), (message) => {
      seq = message.seq;
      return false;
    });
    return seq;
  }

  readDelivery(id: string): Record<string, number> {
    const value = readJson(path.join(this.dir(id), "delivery.json"));
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter(([, seq]) => Number.isInteger(seq))) as Record<string, number>;
  }

  saveDelivery(id: string, delivery: Record<string, number>) {
    writeJson(path.join(this.dir(id), "delivery.json"), delivery);
  }

  /** Move a deleted group's directory to `<stateDir>/trash/`. */
  trash(id: string): string | null {
    const source = this.dir(id);
    if (!fs.existsSync(source)) return null;
    const target = path.join(this.stateDir, "trash", `group-${id}-${stamp()}`);
    moveAcross(source, target);
    return target;
  }

  /** Move one member's sessions and terminal files to `<stateDir>/trash/` (it left the group, or was deleted). */
  /** "新话题": a member's group sessions go to the trash, so its next start begins a new one. */
  trashSessions(id: string, agentId: string): string | null {
    const source = path.join(this.dir(id), "members", agentId, "sessions");
    if (!fs.existsSync(source)) return null;
    const target = path.join(this.stateDir, "trash", `group-${id}-${agentId}-sessions-${stamp()}`);
    moveAcross(source, target);
    return target;
  }

  trashMember(id: string, agentId: string): string | null {
    const source = path.join(this.dir(id), "members", agentId);
    if (!fs.existsSync(source)) return null;
    const target = path.join(this.stateDir, "trash", `group-${id}-${agentId}-${stamp()}`);
    moveAcross(source, target);
    return target;
  }
}
