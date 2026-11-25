/**
 * UsageLedger — every model reply's usage, by day, agent, model and source,
 * kept in `<stateDir>/usage/<YYYY-MM>.json` (one file per month, rewritten
 * whole: a month holds at most days × agents × models × sources buckets).
 *
 * The bridges report each assistant message as it ends; the registry
 * attributes member and task instances to their agent. Budgets
 * (lib/usage/usage-config.ts) are checked against what is recorded here.
 */
import fs from "node:fs";
import path from "node:path";

import {
  addAmount,
  emptyAmount,
  isDay,
  localDay,
  monthOf,
  type UsageAmount,
  type UsageBucket,
  type UsageSource,
} from "./usage-config";

const FILE_VERSION = 1;
const FLUSH_DELAY_MS = 2_000;
/** Months a query may span (a year and a bit). */
const MAX_MONTHS = 14;

interface MonthFile {
  version: number;
  buckets: UsageBucket[];
  /** The agents' names when they last used something. */
  names?: Record<string, string>;
}

interface Month {
  buckets: Map<string, UsageBucket>;
  names: Map<string, string>;
  dirty: boolean;
}

export interface UsageEntry {
  agentId: string;
  /** The agent's name now, kept so deleted agents still have one. */
  agentName?: string;
  provider: string;
  model: string;
  source: UsageSource;
  amount: UsageAmount;
  at?: number;
}

const keyOf = (bucket: Pick<UsageBucket, "day" | "agentId" | "provider" | "model" | "source">) =>
  [bucket.day, bucket.agentId, bucket.provider, bucket.model, bucket.source].join("\u0000");

export class UsageLedger {
  private readonly dir: string;
  private readonly months = new Map<string, Month>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(stateDir: string, private readonly log: (message: string) => void = () => {}) {
    this.dir = path.join(stateDir, "usage");
  }

  private file(month: string) {
    return path.join(this.dir, `${month}.json`);
  }

  private load(month: string): Month {
    let loaded = this.months.get(month);
    if (loaded) return loaded;
    loaded = { buckets: new Map(), names: new Map(), dirty: false };
    try {
      const data = JSON.parse(fs.readFileSync(this.file(month), "utf8")) as MonthFile;
      if (data?.version === FILE_VERSION && Array.isArray(data.buckets)) {
        for (const bucket of data.buckets) {
          if (!bucket || !isDay(bucket.day) || typeof bucket.agentId !== "string") continue;
          loaded.buckets.set(keyOf(bucket), bucket);
        }
        for (const [id, name] of Object.entries(data.names ?? {})) if (typeof name === "string") loaded.names.set(id, name);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.log(`could not read usage of ${month}: ${(error as Error).message}`);
    }
    this.months.set(month, loaded);
    return loaded;
  }

  /** Count one model reply. */
  record(entry: UsageEntry) {
    const day = localDay(entry.at ?? Date.now());
    const month = this.load(monthOf(day));
    const base = { day, agentId: entry.agentId, provider: entry.provider || "unknown", model: entry.model || "unknown", source: entry.source };
    const key = keyOf(base);
    const current = month.buckets.get(key) ?? { ...base, ...emptyAmount(), requests: 0 };
    month.buckets.set(key, { ...current, ...addAmount(current, entry.amount), requests: current.requests + 1 });
    if (entry.agentName) month.names.set(entry.agentId, entry.agentName);
    month.dirty = true;
    this.scheduleFlush();
  }

  /** The buckets of the days from `from` to `to` (inclusive, YYYY-MM-DD). */
  query(from: string, to: string): { buckets: UsageBucket[]; names: Map<string, string> } {
    if (!isDay(from) || !isDay(to) || from > to) throw new Error("日期范围无效。");
    const buckets: UsageBucket[] = [];
    const names = new Map<string, string>();
    for (const month of monthsBetween(monthOf(from), monthOf(to))) {
      const loaded = this.load(month);
      for (const bucket of loaded.buckets.values()) {
        if (bucket.day >= from && bucket.day <= to) buckets.push(bucket);
      }
      for (const [id, name] of loaded.names) names.set(id, name);
    }
    return { buckets, names };
  }

  /** What an agent used on a day and in that day's month (all sources). */
  spent(agentId: string, now = Date.now()): { today: { tokens: number; cost: number }; month: { tokens: number; cost: number } } {
    const day = localDay(now);
    const today = { tokens: 0, cost: 0 };
    const month = { tokens: 0, cost: 0 };
    for (const bucket of this.load(monthOf(day)).buckets.values()) {
      if (bucket.agentId !== agentId) continue;
      month.tokens += bucket.tokens;
      month.cost += bucket.cost;
      if (bucket.day === day) {
        today.tokens += bucket.tokens;
        today.cost += bucket.cost;
      }
    }
    return { today, month };
  }

  private scheduleFlush() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, FLUSH_DELAY_MS);
    this.timer.unref?.();
  }

  /** Write the months that changed (also at shutdown). */
  flush() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    for (const [month, loaded] of this.months) {
      if (!loaded.dirty) continue;
      const data: MonthFile = {
        version: FILE_VERSION,
        buckets: [...loaded.buckets.values()].sort((a, b) => keyOf(a).localeCompare(keyOf(b))),
        names: Object.fromEntries(loaded.names),
      };
      try {
        fs.mkdirSync(this.dir, { recursive: true });
        const target = this.file(month);
        const temporary = `${target}.${process.pid}.tmp`;
        fs.writeFileSync(temporary, `${JSON.stringify(data)}\n`);
        fs.renameSync(temporary, target);
        loaded.dirty = false;
      } catch (error) {
        this.log(`could not save usage of ${month}: ${(error as Error).message}`);
      }
    }
  }
}

/** YYYY-MM months from `from` to `to`, at most MAX_MONTHS. */
function monthsBetween(from: string, to: string): string[] {
  const months: string[] = [];
  let [year, month] = from.split("-").map(Number);
  const [endYear, endMonth] = to.split("-").map(Number);
  while ((year < endYear || (year === endYear && month <= endMonth)) && months.length < MAX_MONTHS) {
    months.push(`${year}-${String(month).padStart(2, "0")}`);
    month++;
    if (month > 12) {
      month = 1;
      year++;
    }
  }
  if (months.length >= MAX_MONTHS && months[months.length - 1] !== to) throw new Error(`最多查询 ${MAX_MONTHS} 个月。`);
  return months;
}
