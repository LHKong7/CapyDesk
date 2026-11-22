/**
 * Turn-taking on a shared desktop. One mouse, one keyboard, one focused
 * window: only the lease holder acts (clicks, types, opens windows); other
 * agents wait in line. Server-only, no I/O.
 *
 * - An agent asks before each GUI action. The holder renews its lease with
 *   every action and loses it after a few idle seconds, when its run ends,
 *   or (if others wait) after holding it for a minute.
 * - Every action bumps a sequence number. An agent whose last screenshot is
 *   older than someone else's action gets `stale` instead of acting, so it
 *   never clicks at coordinates read from an outdated screen.
 * - While the user has taken over, nobody is granted the desktop; handing
 *   back counts as an action by "user".
 */

export interface LeaseGrant {
  /** Someone else acted since this agent's last screenshot. */
  stale: boolean;
  /** Who acted last (agent id or "user"), when stale. */
  lastActor?: string;
}

export interface LeaseInfo {
  holder: string | null;
  /** Agent ids waiting, in order. */
  queue: string[];
  userControl: boolean;
}

interface Waiter {
  agentId: string;
  force: boolean;
  resolve: (grant: LeaseGrant) => void;
  reject: (error: Error) => void;
}

export interface LeaseOptions {
  /** Release after this long without an action (default 5 s). */
  idleMs?: number;
  /** With others waiting, the holder yields after this long (default 60 s). */
  maxHoldMs?: number;
  onChange?: () => void;
  now?: () => number;
}

export const USER_ACTOR = "user";

export class DesktopLease {
  private holder: string | null = null;
  private heldSince = 0;
  private queue: Waiter[] = [];
  private seq = 0;
  private lastActor: string | null = null;
  private readonly seen = new Map<string, number>();
  private userControl = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly idleMs: number;
  private readonly maxHoldMs: number;
  private readonly onChange: () => void;
  private readonly now: () => number;

  constructor(options: LeaseOptions = {}) {
    this.idleMs = options.idleMs ?? 5_000;
    this.maxHoldMs = options.maxHoldMs ?? 60_000;
    this.onChange = options.onChange ?? (() => {});
    this.now = options.now ?? Date.now;
  }

  info(): LeaseInfo {
    return { holder: this.holder, queue: this.queue.map((w) => w.agentId), userControl: this.userControl };
  }

  /**
   * Wait for this agent's turn to act on the desktop. `signal` withdraws
   * the wait (the agent stopped waiting): it leaves the line untouched by
   * a turn it would never use.
   */
  acquire(agentId: string, { force = false, signal }: { force?: boolean; signal?: AbortSignal } = {}): Promise<LeaseGrant> {
    if (signal?.aborted) return Promise.reject(new Error("aborted"));
    if (!this.userControl) {
      if (this.holder === agentId) {
        const overHeld = this.queue.length > 0 && this.now() - this.heldSince > this.maxHoldMs;
        if (!overHeld) return Promise.resolve(this.grant(agentId, force));
        // Give the others a turn: go to the back of the line.
        this.holder = null;
      } else if (this.holder === null && this.queue.length === 0) {
        return Promise.resolve(this.grant(agentId, force));
      }
    }
    const waiting = new Promise<LeaseGrant>((resolve, reject) => {
      const waiter = { agentId, force, resolve, reject };
      this.queue.push(waiter);
      signal?.addEventListener("abort", () => {
        if (!this.queue.includes(waiter)) return; // already granted
        this.queue = this.queue.filter((other) => other !== waiter);
        reject(new Error("aborted"));
        this.next();
        this.onChange();
      }, { once: true });
    });
    this.next();
    this.onChange();
    return waiting;
  }

  /** The agent took a screenshot: it has seen the desktop as it is now. */
  saw(agentId: string) {
    this.seen.set(agentId, this.seq);
  }

  /** The agent's run ended (or it stopped): give up its turn and its place in line. */
  release(agentId: string) {
    let changed = false;
    const leaving = this.queue.filter((w) => w.agentId === agentId);
    if (leaving.length) {
      this.queue = this.queue.filter((w) => w.agentId !== agentId);
      for (const waiter of leaving) waiter.reject(new Error("aborted"));
      changed = true;
    }
    if (this.holder === agentId) {
      this.holder = null;
      this.clearIdle();
      changed = true;
    }
    this.next();
    if (changed) this.onChange();
  }

  /** The agent (or member instance) was deleted: give up its turn and forget what it saw. */
  forget(agentId: string) {
    this.release(agentId);
    this.seen.delete(agentId);
  }

  /** The user took over the desktop: nobody acts until they hand it back. */
  pauseForUser() {
    this.userControl = true;
    this.holder = null;
    this.clearIdle();
    this.onChange();
  }

  /** The user handed the desktop back; it may look different now. */
  resumeFromUser() {
    if (!this.userControl) return;
    this.userControl = false;
    this.seq++;
    this.lastActor = USER_ACTOR;
    this.next();
    this.onChange();
  }

  private grant(agentId: string, force: boolean): LeaseGrant {
    if (this.holder !== agentId) this.heldSince = this.now();
    this.holder = agentId;
    const lastActor = this.lastActor;
    const stale = !force && lastActor !== null && lastActor !== agentId && this.seq > (this.seen.get(agentId) ?? -1);
    if (!stale) {
      // The action happens now and changes what everyone else has seen.
      this.seq++;
      this.lastActor = agentId;
    }
    this.armIdle(agentId);
    return stale ? { stale, lastActor: lastActor! } : { stale };
  }

  private next() {
    if (this.userControl || this.holder !== null) return;
    const waiter = this.queue.shift();
    if (!waiter) return;
    waiter.resolve(this.grant(waiter.agentId, waiter.force));
    this.onChange();
  }

  private armIdle(agentId: string) {
    this.clearIdle();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.holder !== agentId) return;
      this.holder = null;
      this.next();
      this.onChange();
    }, this.idleMs);
    this.idleTimer.unref?.();
  }

  private clearIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  dispose() {
    this.clearIdle();
    for (const waiter of this.queue) waiter.reject(new Error("aborted"));
    this.queue = [];
  }
}
