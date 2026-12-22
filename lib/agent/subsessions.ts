/**
 * The server's record of sub-sessions (docs/multi-session-memory-design.md,
 * part 6): which chat started each one, whether it is working, how its runs
 * ended, who waits for it, and the budget a chat's run shares with the
 * sub-sessions it starts. The registry owns one and does the work (starting,
 * stopping, closing); this only keeps the books. Server-only, no I/O.
 */
import type { RunBudget } from "./capyspark-protocol";
import type { SubSessionResult } from "./approval-shared";

/** How a sub-session's run ended (the bridge's SettledResult, with the files it changed). */
export interface SubRun {
  at: number;
  aborted: boolean;
  text: string | null;
  usage: { tokens: number; cost: number } | null;
  stopReason?: string;
  error?: string;
  files: string[];
}

/**
 * What one run of a chat shares with the sub-sessions it starts: the most they
 * may use together, and what they used. Once used up, its working
 * sub-sessions are stopped and no more start in that run.
 */
export interface BudgetPool {
  limit: RunBudget;
  used: { tokens: number; cost: number };
  exhausted: boolean;
}

export interface SubRecord {
  id: string;
  agentId: string;
  /** The chat that started it (an instance id). */
  parent: string;
  title: string;
  openedAt: number;
  /** From its task (or a message) until its run settles. */
  working: boolean;
  /** Runs it finished. */
  runs: number;
  last: SubRun | null;
  /** Its tab was closed. */
  closed: boolean;
  /** The budget it shares with the other sub-sessions of its chat's run, if that run had one. */
  pool: BudgetPool | null;
}

/** Records of closed sub-sessions kept for session_wait (the newest). */
const KEEP_CLOSED = 60;

export class SubSessions {
  private readonly records = new Map<string, SubRecord>();
  /** Each chat's current run's pool, by the chat's instance id. */
  private readonly pools = new Map<string, BudgetPool>();
  /** Open waits: each checks whether it is over, or ends now. */
  private waiters = new Set<{ check: () => void; end: () => void }>();

  get(id: string): SubRecord | undefined {
    return this.records.get(id);
  }

  /** The open sub-sessions a chat started, oldest first. */
  openOf(parent: string): SubRecord[] {
    return [...this.records.values()].filter((record) => record.parent === parent && !record.closed).sort((a, b) => a.openedAt - b.openedAt);
  }

  /** A chat's run started: its sub-sessions from now on share a new pool. */
  parentRunStarted(parent: string) {
    this.pools.delete(parent);
  }

  /**
   * The pool a new sub-session of this chat joins, given what the chat's run
   * has left now (`left`, null without a budget). Null without a budget.
   */
  poolFor(parent: string, left: RunBudget | null): BudgetPool | null {
    let pool = this.pools.get(parent) ?? null;
    if (!pool && left) {
      pool = { limit: { ...left }, used: { tokens: 0, cost: 0 }, exhausted: false };
      this.pools.set(parent, pool);
    }
    return pool;
  }

  /** What a sub-session joining `pool` may use: what is left of it, and no more than the chat's run has left. */
  static share(pool: BudgetPool | null, left: RunBudget | null): RunBudget | undefined {
    if (!pool) return undefined;
    const budget: RunBudget = {};
    if (pool.limit.maxTokens !== undefined) budget.maxTokens = Math.min(pool.limit.maxTokens - pool.used.tokens, left?.maxTokens ?? Infinity);
    if (pool.limit.maxCost !== undefined) budget.maxCost = Math.min(pool.limit.maxCost - pool.used.cost, left?.maxCost ?? Infinity);
    return budget;
  }

  add(record: Omit<SubRecord, "working" | "runs" | "last" | "closed">): SubRecord {
    const full: SubRecord = { ...record, working: false, runs: 0, last: null, closed: false };
    this.records.set(record.id, full);
    return full;
  }

  /** It was given work (its task, or a message from the user). */
  started(id: string) {
    const record = this.records.get(id);
    if (record && !record.closed) record.working = true;
  }

  /** Its run settled. */
  settled(id: string, run: SubRun) {
    const record = this.records.get(id);
    if (!record) return;
    record.working = false;
    record.runs++;
    record.last = run;
    this.wake();
  }

  /**
   * It used this much: added to its pool. True when that used the pool up
   * just now (the registry then stops the pool's working sub-sessions).
   */
  used(id: string, tokens: number, cost: number): boolean {
    const pool = this.records.get(id)?.pool;
    if (!pool) return false;
    pool.used.tokens += tokens;
    pool.used.cost += cost;
    const over = (pool.limit.maxTokens !== undefined && pool.used.tokens >= pool.limit.maxTokens)
      || (pool.limit.maxCost !== undefined && pool.used.cost >= pool.limit.maxCost);
    if (!over || pool.exhausted) return false;
    pool.exhausted = true;
    return true;
  }

  /** The working sub-sessions sharing this one's pool. */
  poolMates(id: string): SubRecord[] {
    const pool = this.records.get(id)?.pool;
    return pool ? [...this.records.values()].filter((record) => record.pool === pool && record.working && !record.closed) : [];
  }

  /** Its tab was closed: it answers no more. */
  closed(id: string) {
    const record = this.records.get(id);
    if (!record || record.closed) return;
    record.closed = true;
    record.working = false;
    this.wake();
    // Keep the newest closed ones, so a wait after closing still finds them.
    const closed = [...this.records.values()].filter((item) => item.closed).sort((a, b) => a.openedAt - b.openedAt);
    for (const item of closed.slice(0, Math.max(0, closed.length - KEEP_CLOSED))) this.records.delete(item.id);
  }

  /** Forget it (it never started, or its agent was deleted). */
  forget(id: string) {
    this.records.delete(id);
    this.wake();
  }

  /** A chat was closed (or its agent deleted): its pools go. */
  parentGone(parent: string) {
    this.pools.delete(parent);
  }

  /**
   * Resolves once none of `ids` is working, after `timeoutMs`, or when
   * `signal` aborts, whichever comes first.
   */
  wait(ids: string[], timeoutMs: number, signal?: AbortSignal): Promise<void> {
    const busy = () => ids.some((id) => this.records.get(id)?.working);
    if (!busy() || signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const waiter = {
        end: () => {
          clearTimeout(timer);
          this.waiters.delete(waiter);
          signal?.removeEventListener("abort", waiter.end);
          resolve();
        },
        check: () => {
          if (!busy()) waiter.end();
        },
      };
      const timer = setTimeout(waiter.end, timeoutMs);
      this.waiters.add(waiter);
      signal?.addEventListener("abort", waiter.end, { once: true });
    });
  }

  private wake() {
    for (const waiter of [...this.waiters]) waiter.check();
  }

  /** End every wait now (the server is shutting down). */
  dispose() {
    for (const waiter of [...this.waiters]) waiter.end();
  }
}

/** Shorten an answer for session_wait. */
export function shortAnswer(text: string | null | undefined, max: number): string | null {
  if (!text?.trim()) return null;
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max)}\n…(shortened: the whole answer is in its tab)` : trimmed;
}

/** How a finished run reads in session_wait: status and reason. */
export function runOutcome(run: SubRun, poolExhausted: boolean): Pick<SubSessionResult, "status" | "reason"> {
  if (run.error || run.stopReason === "error") return { status: "error", reason: run.error ?? "the model request failed" };
  if (run.aborted) return { status: "stopped", reason: poolExhausted ? "the run's budget was used up" : "it was stopped" };
  if (run.stopReason === "max_turns") return { status: "stopped", reason: "it reached the agent's turn limit" };
  if (run.stopReason === "budget") return { status: "stopped", reason: "its budget was used up" };
  return { status: "done" };
}
