/**
 * Where scheduled tasks are kept: `<stateDir>/tasks/<id>/` with `task.json`
 * (mode 600: it holds the webhook token's hash), `runs.json` (the latest
 * runs), `seen.json` (files a folder trigger has already handled) and
 * `instance/` (the task instance's sessions, Agent Terminal and sandbox
 * directories; see taskPaths in lib/agent/profile.ts).
 */
import fs from "node:fs";
import path from "node:path";

import { isBoardCardId, normalizeBoardCardInput, type BoardCardInput } from "./board-types";
import { isTaskId, normalizeTask, TASK_LIMITS, type TaskProfile, type TaskRun } from "./task-config";

function writeJson(file: string, value: unknown, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode });
  fs.renameSync(temporary, file);
}

export interface BoardCardRecord extends BoardCardInput {
  id: string;
  createdAt: number;
  completedAt?: number;
  runs: TaskRun[];
}

export class TaskStore {
  readonly root: string;
  private readonly boardRoot: string;

  constructor(private readonly stateDir: string, private readonly log: (message: string) => void = () => {}) {
    this.root = path.join(stateDir, "tasks");
    this.boardRoot = path.join(this.root, "board");
  }

  dir(id: string): string {
    if (!isTaskId(id)) throw new Error("任务标识无效。");
    return path.join(this.root, id);
  }

  list(): TaskProfile[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.root);
    } catch {
      return [];
    }
    const tasks: TaskProfile[] = [];
    for (const name of names) {
      if (!isTaskId(name)) continue;
      try {
        const data = JSON.parse(fs.readFileSync(path.join(this.root, name, "task.json"), "utf8"));
        tasks.push(normalizeTask(data, name, typeof data?.createdAt === "number" ? data.createdAt : Date.now()));
      } catch (error) {
        this.log(`task ${name} could not be read: ${(error as Error).message}`);
      }
    }
    return tasks.sort((a, b) => a.createdAt - b.createdAt);
  }

  save(task: TaskProfile) {
    writeJson(path.join(this.dir(task.id), "task.json"), task);
  }

  listBoardCards(): BoardCardRecord[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.boardRoot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.log(`could not list board cards: ${(error as Error).message}`);
      return [];
    }
    const cards: BoardCardRecord[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -5);
      if (!isBoardCardId(id)) continue;
      try {
        const data = JSON.parse(fs.readFileSync(path.join(this.boardRoot, name), "utf8"));
        const input = normalizeBoardCardInput(data);
        const createdAt = Number.isFinite(data.createdAt) ? data.createdAt : 0;
        const completedAt = Number.isFinite(data.completedAt) ? data.completedAt : undefined;
        const runs = Array.isArray(data.runs) ? (data.runs as TaskRun[]).filter((run) => run?.taskId === input.taskId && run.cardId === id) : [];
        cards.push({ ...input, id, createdAt, completedAt, runs });
      } catch (error) {
        this.log(`board card ${id} could not be read: ${(error as Error).message}`);
      }
    }
    return cards.sort((a, b) => a.createdAt - b.createdAt);
  }

  saveBoardCard(card: BoardCardRecord) {
    if (!isBoardCardId(card.id)) throw new Error("卡片标识无效。");
    writeJson(path.join(this.boardRoot, `${card.id}.json`), card);
  }

  runs(id: string): TaskRun[] {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(this.dir(id), "runs.json"), "utf8"));
      return Array.isArray(data?.runs) ? (data.runs as TaskRun[]).slice(0, TASK_LIMITS.runsKept) : [];
    } catch {
      return [];
    }
  }

  saveRuns(id: string, runs: TaskRun[]) {
    try {
      writeJson(path.join(this.dir(id), "runs.json"), { version: 1, runs: runs.slice(0, TASK_LIMITS.runsKept) });
    } catch (error) {
      this.log(`could not save the runs of task ${id}: ${(error as Error).message}`);
    }
  }

  seen(id: string): string[] {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(this.dir(id), "seen.json"), "utf8"));
      return Array.isArray(data?.files) ? data.files.filter((name: unknown) => typeof name === "string") : [];
    } catch {
      return [];
    }
  }

  saveSeen(id: string, files: string[]) {
    try {
      writeJson(path.join(this.dir(id), "seen.json"), { version: 1, files });
    } catch (error) {
      this.log(`could not save the seen files of task ${id}: ${(error as Error).message}`);
    }
  }

  /** Move a deleted task's directory (its runs and conversations) to the trash. */
  trash(id: string): string | null {
    const source = this.dir(id);
    if (!fs.existsSync(source)) return null;
    const trash = path.join(this.stateDir, "trash");
    fs.mkdirSync(trash, { recursive: true, mode: 0o700 });
    const target = path.join(trash, `task-${id}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
    fs.renameSync(source, target);
    return target;
  }
}
