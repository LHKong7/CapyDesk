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
  /** Operating system, the Next server and the default desktop (and CapySpark's model gateway). */
  base: number;
  /** One agent process. */
  agent: number;
  /** An Openbox desktop with a browser. */
  desktop: number;
  /** An agent's own Chrome (its browser tools), with a few tabs. */
  browser: number;
  /** Kept free on top of a new process's budget. */
  margin: number;
}

/**
 * The budgets (docs/agent-runtime-design.md, "实测内存"): an idle CapySpark process
 * measured about 60 MB, and it keeps only the images the model still sees;
 * the one model gateway, about 125 MB, counts in `base`.
 */
export const MEMORY_BUDGET: MemoryBudget = {
  base: 1152 * MiB,
  agent: 160 * MiB,
  desktop: 512 * MiB,
  // Headless Chrome with one or two ordinary pages: about 250–400 MB over its processes.
  browser: 384 * MiB,
  margin: 256 * MiB,
};

export interface MemoryLimits {
  /** Total memory the limits were computed from (machine or cgroup). */
  total: number;
  maxRunningAgents: number;
  maxDesktops: number;
  /** Agents' browsers (browser tools) running at once; at least one. */
  maxBrowsers: number;
}

/**
 * Ceilings on the computed limits. The limits follow from memory, so these
 * only bind on large machines; the check of available memory before each
 * start still applies under them.
 */
export const LIMIT_CEILINGS = { agents: 64, desktops: 32, browsers: 32 } as const;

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

/**
 * Limits for a machine with `total` bytes; CAPYDESK_MAX_RUNNING_AGENTS,
 * CAPYDESK_MAX_DESKTOPS and CAPYDESK_MAX_BROWSERS override them.
 *
 * The margin the start check keeps free is kept out of every limit, so that
 * the limits alone don't fill the machine: a 2 GiB machine runs 4 agents and
 * no dedicated desktop (a "2 GB" server reporting 1.9 GiB, 3).
 */
export function memoryLimits(
  total = machineMemory(),
  env: Record<string, string | undefined> = process.env,
): MemoryLimits {
  const { base, agent, desktop, browser, margin } = MEMORY_BUDGET;
  const free = total - base - margin;
  const agents = clamp(Math.floor(free / agent), 1, LIMIT_CEILINGS.agents);
  // Leave room for at least two agents before giving memory to dedicated desktops.
  const desktops = clamp(Math.floor((free - 2 * agent) / desktop), 0, LIMIT_CEILINGS.desktops);
  // Browsers too: after two agents; one is always allowed (the memory check before each start still applies).
  const browsers = clamp(Math.floor((free - 2 * agent) / browser), 1, LIMIT_CEILINGS.browsers);
  return {
    total,
    maxRunningAgents: Math.max(1, override(env.CAPYDESK_MAX_RUNNING_AGENTS) ?? agents),
    maxDesktops: override(env.CAPYDESK_MAX_DESKTOPS) ?? desktops,
    maxBrowsers: override(env.CAPYDESK_MAX_BROWSERS) ?? browsers,
  };
}

/**
 * Whether memory is running out: less than twice the margin available. The
 * registry then stops idle agents at once (`relieveMemoryPressure`), before
 * the kernel's OOM killer picks a process. False when it can't be measured.
 */
export function memoryLow(available = availableMemory()): boolean {
  return available !== null && available < 2 * MEMORY_BUDGET.margin;
}

/** Whether `available` bytes leave room for something that needs `budget` bytes. */
export function hasRoomFor(budget: number, available = availableMemory()): boolean {
  return available === null || available >= budget + MEMORY_BUDGET.margin;
}

/**
 * Whether memory is plentiful: at least a quarter of the machine free, and
 * room for another agent with a dedicated desktop and a browser. False when
 * it can't be measured. Idle agents keep running while it is (the registry's
 * `stopIdleAgents`): a quicker answer, with memory that would sit unused.
 */
export function memoryPlentiful(total = machineMemory(), available = availableMemory()): boolean {
  if (available === null) return false;
  const { agent, desktop, browser, margin } = MEMORY_BUDGET;
  return available >= Math.max(total / 4, agent + desktop + browser + margin);
}

/** The machine has no room for another agent right now (it may later): too many running, or too little memory. */
export class CapacityError extends Error {
  override name = "CapacityError";
}

/** Waiting for room to start an agent was cancelled (e.g. its group was stopped). */
export class AdmitCancelled extends Error {
  override name = "AdmitCancelled";
}
