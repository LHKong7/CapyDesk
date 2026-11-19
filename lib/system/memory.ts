/**
 * How many agents (and dedicated desktops) this machine can run at once.
 * Server-only.
 *
 * Two layers: limits computed from the machine's memory when the server
 * starts, and a check of the memory actually available before each start.
 * The budgets are first estimates; see docs/custom-agents-design.md
 * ("内存与并发") for how they are to be calibrated.
 */
import fs from "node:fs";
import os from "node:os";

const MiB = 1024 * 1024;

export interface MemoryBudget {
  /** Operating system, the Next server and the default desktop (and Igor's model gateway). */
  base: number;
  /** One agent process. */
  agent: number;
  /** An Openbox desktop with a browser. */
  desktop: number;
  /** Kept free on top of a new process's budget. */
  margin: number;
}

/**
 * The budgets for the engine agents run on (docs/agent-runtime-design.md,
 * "实测内存"). Igor: an idle process measured about 60 MB, and it keeps only
 * the current context (old screenshots pruned); the one model gateway,
 * about 125 MB, counts in `base`. pi keeps the whole session and grows with it.
 */
export function memoryBudget(env: Record<string, string | undefined> = process.env): MemoryBudget {
  const pi = env.ANYWHERE_ENGINE === "pi";
  return {
    base: (pi ? 1024 : 1152) * MiB,
    agent: (pi ? 300 : 160) * MiB,
    desktop: 512 * MiB,
    margin: 256 * MiB,
  };
}

export const MEMORY_BUDGET = memoryBudget();

export interface MemoryLimits {
  /** Total memory the limits were computed from (machine or cgroup). */
  total: number;
  maxRunningAgents: number;
  maxDesktops: number;
}

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

function readNumber(file: string): number | null {
  try {
    const text = fs.readFileSync(file, "utf8").trim();
    const value = Number(text);
    return text !== "max" && Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

/** The container's memory limit (cgroup v2, then v1), or null outside a limited cgroup. */
function cgroupLimit(): number | null {
  const v2 = readNumber("/sys/fs/cgroup/memory.max");
  if (v2) return v2;
  const v1 = readNumber("/sys/fs/cgroup/memory/memory.limit_in_bytes");
  // v1 reports a huge number when unlimited.
  return v1 && v1 < 2 ** 60 ? v1 : null;
}

export function machineMemory(): number {
  const limit = cgroupLimit();
  return limit ? Math.min(limit, os.totalmem()) : os.totalmem();
}

/**
 * Memory available for a new process, or null when it can't be measured
 * reliably (outside Linux, where free memory excludes reclaimable caches).
 */
export function availableMemory(): number | null {
  if (process.platform !== "linux") return null;
  const limit = cgroupLimit();
  const used = limit ? readNumber("/sys/fs/cgroup/memory.current") : null;
  let available: number | null = null;
  try {
    const match = /^MemAvailable:\s+(\d+)\s+kB/m.exec(fs.readFileSync("/proc/meminfo", "utf8"));
    if (match) available = Number(match[1]) * 1024;
  } catch {
    /* fall through */
  }
  if (limit && used !== null) available = Math.min(available ?? Infinity, limit - used);
  return available;
}

function override(value: string | undefined): number | null {
  if (!value) return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/** Limits for a machine with `total` bytes; ANYWHERE_MAX_RUNNING_AGENTS / ANYWHERE_MAX_DESKTOPS override them. */
export function memoryLimits(
  total = machineMemory(),
  env: Record<string, string | undefined> = process.env,
): MemoryLimits {
  const { base, agent, desktop } = memoryBudget(env);
  const agents = clamp(Math.floor((total - base) / agent), 1, 16);
  // Leave room for at least two agents before giving memory to dedicated desktops.
  const desktops = clamp(Math.floor((total - base - 2 * agent) / desktop), 0, 8);
  return {
    total,
    maxRunningAgents: Math.max(1, override(env.ANYWHERE_MAX_RUNNING_AGENTS) ?? agents),
    maxDesktops: override(env.ANYWHERE_MAX_DESKTOPS) ?? desktops,
  };
}

/** Whether `available` bytes leave room for something that needs `budget` bytes. */
export function hasRoomFor(budget: number, available = availableMemory()): boolean {
  return available === null || available >= budget + MEMORY_BUDGET.margin;
}

/** The machine has no room for another agent right now (it may later): too many running, or too little memory. */
export class CapacityError extends Error {
  override name = "CapacityError";
}

/** Waiting for room to start an agent was cancelled (e.g. its group was stopped). */
export class AdmitCancelled extends Error {
  override name = "AdmitCancelled";
}
