/**
 * DreamManager — an agent's offline tidying of its memory
 * (docs/multi-session-memory-design.md, part 5). Server-only; owned by the
 * registry, which runs the tidying in the agent's dream instance.
 *
 * When: at the agent's dreaming schedule (local time; default around 3:00,
 * staggered by agent), once all its chat tabs have been idle for a while and
 * nothing waits for the user; otherwise again every 30 minutes until four
 * hours after the scheduled time, then the night is skipped (missed dreams are
 * not made up, the next reviews everything since). Or now, from the memory
 * panel. One dream at a time on the machine; it gives way to the agents (the
 * registry stops it first when it needs room), and progress is kept per
 * conversation, so the next dream goes on where this one stopped.
 *
 * What: (1) review — each conversation with something new since the last
 * dream (the agent's chats and, as its settings allow, its group and
 * scheduled task conversations; at most 20, oldest first) is summarized by
 * the model through the gateway, the earlier summary updated with the new
 * part, and kept as the conversation's summary with `dreamed_through`;
 * (2) tidy — one run in the dream instance with only the memory tools, which
 * changes memory under the dream's write rules (lib/memory/tools.ts); all its
 * changes are one version. Then a wake report.
 */
import fs from "node:fs";
import path from "node:path";

import type { CompletedMessage } from "../agent/model-gateway";
import type { RunBudget } from "../agent/capyspark-protocol";
import { sessionIdFromName, sessionStarted, sessionTitle } from "../agent/session-list";
import { conversationTurns } from "../report/build";
import { nextRun } from "../tasks/cron";
import { amountOf, localDay, type UsageAmount } from "../usage/usage-config";
import { dreamFirstMessage, dreamSummaryPrompt, DREAM_SUMMARY_SYSTEM_PROMPT, sourceText, type ReviewedConversation } from "./dream-prompt";
import {
  defaultDreamSchedule,
  dreamCounts,
  DREAM_LIMITS,
  isWebTool,
  type DreamChange,
  type DreamReport,
  type DreamState,
  type DreamStatus,
  type DreamSuggestion,
  type DreamingSettings,
  type MemoryTrust,
  type SessionSummary,
} from "./memory-config";
import type { DreamProgress, MemoryStore } from "./store";

/** A directory of the agent's conversations a dream reviews. */
export interface DreamSource {
  dir: string;
  /** private: the agent's chats (web when they read web pages). */
  trust: "private" | "group" | "task";
  /** `group:<id>`, `task:<id>`. */
  origin?: string;
  /** The group's or task's name. */
  label?: string;
}

export interface DreamAgent {
  id: string;
  name: string;
  settings: DreamingSettings;
}

/** How the tidying run ended. */
export interface TidyResult {
  text: string | null;
  aborted: boolean;
  error?: string;
  stopReason?: string;
  /** The run's conversation (its session id). */
  session?: string;
}

export interface DreamHost {
  store: MemoryStore;
  log: (message: string) => void;
  memoryDir: (agentId: string) => string;
  /** The agents whose dreaming is on. */
  agents: () => DreamAgent[];
  /** Since when the agent's chat tabs have all been idle, nothing waiting for the user; null while one works. */
  idleSince: (agentId: string) => number | null;
  sources: (agentId: string, settings: DreamingSettings) => DreamSource[];
  /** The dream's model (its own, else the agent's), or null. */
  model: (agentId: string, settings: DreamingSettings) => { provider: string; id: string } | null;
  complete: (request: {
    model: { provider: string; id: string };
    context: { systemPrompt: string; messages: Record<string, unknown>[] };
    signal: AbortSignal;
  }) => Promise<{ message: CompletedMessage; provider: string; model: string }>;
  /** A model reply of the dream: the usage ledger counts it as the agent's (`dream`). */
  recordUsage: (agentId: string, usage: { provider: string; model: string; amount: UsageAmount }) => void;
  /** Why the agent's own budget lets no work start now, or null. */
  budgetExceeded: (agentId: string) => string | null;
  /** Whether the machine has a run slot to spare for a dream now. */
  hasRoom: () => boolean;
  /** The tidying run, in the agent's dream instance; `signal` stops it. */
  tidy: (agentId: string, input: { prompt: string; settings: DreamingSettings; signal: AbortSignal }) => Promise<TidyResult>;
  /** The agent's memory changed (its tabs refresh). */
  memoryChanged: (agentId: string) => void;
  /** A dream started, progressed or ended (the agent list). */
  stateChanged: () => void;
  now?: () => number;
}

type StopReason = "user" | "yield" | "timeout";

/** A dream in progress: what the registry's answers to the dream instance record into. */
export class DreamRun {
  readonly controller = new AbortController();
  stopReason: StopReason | null = null;
  phase: "review" | "tidy" = "review";
  done = 0;
  total = 0;
  readonly usage = { tokens: 0, cost: 0 };
  readonly changes = new Map<string, DreamChange>();
  readonly proposals: DreamReport["proposals"] = [];
  readonly suggestions: DreamSuggestion[] = [];
  /** Conversations this dream may cite, and their source. */
  readonly trusts = new Map<string, MemoryTrust>();

  constructor(readonly agentId: string, readonly settings: DreamingSettings, readonly started: string) {}

  stop(reason: StopReason) {
    if (this.controller.signal.aborted) return;
    this.stopReason = reason;
    this.controller.abort();
  }

  get apply() {
    return this.settings.apply ?? "auto";
  }

  trustOf(session: string): MemoryTrust | undefined {
    return this.trusts.get(session);
  }

  /** A change of the tidying run: one per entry (the first `before`, the latest `after`). */
  record(change: Omit<DreamChange, "id">) {
    const id = change.after.id;
    const first = this.changes.get(id);
    if (!first) {
      this.changes.set(id, { id, ...change });
      return;
    }
    const action = first.action === "added" ? "added" : change.after.status === "archived" ? "archived" : "changed";
    this.changes.set(id, { ...first, action, after: change.after, sessions: [...new Set([...first.sessions, ...change.sessions])] });
  }

  addUsage(amount: UsageAmount) {
    this.usage.tokens += amount.tokens;
    this.usage.cost += amount.cost;
  }

  /** The dream's own limit is reached. */
  overBudget(): boolean {
    const budget = this.settings.budget;
    return Boolean(budget && ((budget.tokens !== undefined && this.usage.tokens >= budget.tokens) || (budget.cost !== undefined && this.usage.cost >= budget.cost)));
  }

  /** What the dream may still use (for the tidying run), or null without a limit. */
  remainder(): RunBudget | null {
    const budget = this.settings.budget;
    if (!budget) return null;
    return {
      ...(budget.tokens !== undefined ? { maxTokens: Math.max(0, budget.tokens - this.usage.tokens) } : {}),
      ...(budget.cost !== undefined ? { maxCost: Math.max(0, budget.cost - this.usage.cost) } : {}),
    };
  }
}

interface Candidate {
  file: string;
  session: string;
  size: number;
  mtime: number;
  source: DreamSource;
}

/** Each agent's next scheduled dream: the time, and until when it may still start. */
interface Slot {
  schedule: string;
  at: number;
  /** While it is due: when to look again. */
  retryAt?: number;
  /** Why the last look didn't start it. */
  waiting?: string;
}

const MINUTE = 60_000;
/** Pieces of one conversation summarized at most (the latest; the earlier summary covers what came before). */
const MAX_PIECES = 8;
/** A summary kept at most this long. */
const SUMMARY_CHARS = 6000;
/** Tidying runs kept in the dream instance's session directory. */
const KEEP_RUNS = 30;

const flatTitle = (title: string) => title.replace(/\s+/g, " ").trim().slice(0, 120) || "（无标题）";

export class DreamManager {
  private readonly slots = new Map<string, Slot>();
  private readonly running = new Map<string, DreamRun>();
  /** Each agent's latest report as last read (the agent list asks often). */
  private readonly latest = new Map<string, DreamReport | null>();
  private timer: NodeJS.Timeout | null = null;
  private readonly now: () => number;

  constructor(private readonly host: DreamHost, options: { tickMs?: number } = {}) {
    this.now = host.now ?? Date.now;
    const tick = options.tickMs ?? MINUTE;
    if (tick > 0) {
      this.timer = setInterval(() => void this.tick(), tick);
      this.timer.unref?.();
    }
  }

  dispose() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const run of this.running.values()) run.stop("user");
  }

  /** The dream in progress for an agent. */
  active(agentId: string): DreamRun | undefined {
    return this.running.get(agentId);
  }

  get busy(): boolean {
    return this.running.size > 0;
  }

  /** The machine needs room: running dreams stop (and go on next time). Returns whether one was running. */
  yieldAll(): boolean {
    let any = false;
    for (const run of this.running.values()) {
      if (run.controller.signal.aborted) continue;
      run.stop("yield");
      any = true;
    }
    return any;
  }

  /** Stop an agent's dream (the memory panel's 停止). */
  stop(agentId: string): boolean {
    const run = this.running.get(agentId);
    if (!run) return false;
    run.stop("user");
    return true;
  }

  /** For the agent list. */
  state(agentId: string): DreamState | undefined {
    const agent = this.host.agents().find((item) => item.id === agentId);
    const run = this.running.get(agentId);
    let last = this.latest.get(agentId);
    if (last === undefined) {
      last = this.host.store.dreamReports(this.host.memoryDir(agentId))[0] ?? null;
      this.latest.set(agentId, last);
    }
    if (!agent && !run && !last) return undefined;
    const slot = agent ? this.slot(agent) : undefined;
    return {
      ...(run ? { running: { phase: run.phase, started: run.started, done: run.done, total: run.total } } : {}),
      ...(slot ? { next: new Date(slot.retryAt ?? slot.at).toISOString() } : {}),
      ...(slot?.waiting ? { waiting: slot.waiting } : {}),
      ...(last ? {
        last: {
          id: last.id,
          finished: last.finished,
          status: last.status,
          seen: last.seen === true,
          sessions: last.sessions.length,
          ...dreamCounts(last),
        },
      } : {}),
    };
  }

  /** An agent's reports changed (undone, seen, cleared): read the latest again. */
  refresh(agentId: string) {
    this.latest.delete(agentId);
  }

  /** The agent's next scheduled dream (kept while it is due). */
  private slot(agent: DreamAgent): Slot | undefined {
    const schedule = agent.settings.schedule ?? defaultDreamSchedule(agent.id);
    const current = this.slots.get(agent.id);
    if (current && current.schedule === schedule) return current;
    // Never made up: the first slot is the next one from now.
    const next = nextRun(schedule, this.now());
    if (!next) {
      this.slots.delete(agent.id);
      return undefined;
    }
    const slot = { schedule, at: next.getTime() };
    this.slots.set(agent.id, slot);
    return slot;
  }

  /** Look at every agent's schedule (once a minute). */
  async tick(): Promise<void> {
    const now = this.now();
    const agents = this.host.agents();
    for (const id of [...this.slots.keys()]) if (!agents.some((agent) => agent.id === id)) this.slots.delete(id);
    for (const agent of agents) {
      const slot = this.slot(agent);
      if (!slot || now < slot.at || (slot.retryAt !== undefined && now < slot.retryAt)) continue;
      const deadline = slot.at + DREAM_LIMITS.windowHours * 60 * MINUTE;
      if (now > deadline) {
        if (slot.waiting) this.host.log(`agent ${agent.id}: no dream tonight (${slot.waiting})`);
        this.advance(agent, slot, deadline);
        continue;
      }
      const reason = this.blocked(agent);
      if (reason) {
        slot.retryAt = now + DREAM_LIMITS.retryMinutes * MINUTE;
        slot.waiting = reason;
        this.host.stateChanged();
        continue;
      }
      this.advance(agent, slot, now);
      // One at a time: the rest start on later ticks.
      await this.run(agent, "schedule").catch((error) => this.host.log(`agent ${agent.id}: dream failed: ${(error as Error).message}`));
      return;
    }
  }

  private advance(agent: DreamAgent, slot: Slot, after: number) {
    const next = nextRun(slot.schedule, Math.max(after, slot.at) + MINUTE);
    if (next) this.slots.set(agent.id, { schedule: slot.schedule, at: next.getTime() });
    else this.slots.delete(agent.id);
    this.host.stateChanged();
  }

  /** Why a scheduled dream can't start now, or null. */
  private blocked(agent: DreamAgent): string | null {
    if (this.running.size) return "另一个梦境正在进行";
    const idle = this.host.idleSince(agent.id);
    const wait = (agent.settings.idleMinutes ?? DREAM_LIMITS.idleMinutes.default) * MINUTE;
    if (idle === null || this.now() - idle < wait) return "agent 还在忙或刚用过";
    const budget = this.host.budgetExceeded(agent.id);
    if (budget) return budget;
    if (!this.host.hasRoom()) return "机器没有空闲的运行名额";
    return null;
  }

  /**
   * Dream now (the memory panel's 现在整理): throws when it can't start or
   * nothing is new; otherwise it starts and `done` resolves with its report.
   */
  async dreamNow(agentId: string): Promise<{ done: Promise<DreamReport | null> }> {
    const agent = this.host.agents().find((item) => item.id === agentId);
    if (!agent) throw new Error("这个 agent 没有开启梦境。");
    if (this.running.has(agentId)) throw new Error("梦境已经在进行了。");
    if (this.running.size) throw new Error("另一个 agent 正在做梦，请稍后再试。");
    const budget = this.host.budgetExceeded(agentId);
    if (budget) throw new Error(`${budget}，现在不能整理。`);
    if (!this.host.hasRoom()) throw new Error("机器现在没有空闲的运行名额，请稍后再试。");
    const dir = this.host.memoryDir(agentId);
    const progress = this.host.store.dreamState(dir);
    const fresh = await this.candidates(this.host.sources(agentId, agent.settings), progress);
    if (!fresh.length && !progress.untidied.some((session) => this.host.store.summary(dir, session))) {
      throw new Error("上次梦境之后没有新的会话，没有要整理的。");
    }
    const done = this.run(agent, "manual").catch((error) => {
      this.host.log(`agent ${agentId}: dream failed: ${(error as Error).message}`);
      return null;
    });
    return { done };
  }

  /** Conversations with something new since the last dream, oldest first. */
  private async candidates(sources: DreamSource[], progress: DreamProgress): Promise<Candidate[]> {
    const since = this.now() - DREAM_LIMITS.lookbackDays * 24 * 60 * MINUTE;
    const found: Candidate[] = [];
    const seen = new Set<string>();
    for (const source of sources) {
      let names: string[];
      try {
        names = await fs.promises.readdir(source.dir);
      } catch {
        continue;
      }
      for (const name of names) {
        const session = sessionIdFromName(name);
        if (!session || seen.has(session)) continue;
        const file = path.join(source.dir, name);
        let stat: fs.Stats;
        try {
          stat = await fs.promises.stat(file);
        } catch {
          continue;
        }
        if (!stat.isFile() || stat.size === 0) continue;
        seen.add(session);
        const reviewed = progress.reviewed[session];
        if (reviewed && reviewed.size === stat.size && reviewed.mtime === stat.mtimeMs) continue;
        if (!reviewed && stat.mtimeMs < since) continue;
        found.push({ file, session, size: stat.size, mtime: stat.mtimeMs, source });
      }
    }
    // Conversations that went away are forgotten.
    for (const session of Object.keys(progress.reviewed)) if (!seen.has(session)) delete progress.reviewed[session];
    return found.sort((a, b) => a.mtime - b.mtime);
  }

  private async run(agent: DreamAgent, trigger: DreamReport["trigger"]): Promise<DreamReport | null> {
    const { store } = this.host;
    const dir = this.host.memoryDir(agent.id);
    const progress = store.dreamState(dir);
    const sources = this.host.sources(agent.id, agent.settings);
    const candidates = await this.candidates(sources, progress);
    const untidied = progress.untidied.filter((session) => store.summary(dir, session));
    if (!candidates.length && !untidied.length) {
      await store.saveDreamState(dir, { ...progress, untidied });
      this.host.log(`agent ${agent.id}: nothing new to dream about`);
      return null;
    }
    const startedAt = this.now();
    const run = new DreamRun(agent.id, agent.settings, new Date(startedAt).toISOString());
    this.running.set(agent.id, run);
    this.host.stateChanged();
    const batch = candidates.slice(0, DREAM_LIMITS.sessions);
    run.total = batch.length;
    const reviewed: DreamReport["sessions"] = [];
    let status: DreamStatus = "done";
    let reason: string | undefined;
    let notes: string | undefined;
    let runSession: string | undefined;
    let commit: string | undefined;
    const model = this.host.model(agent.id, agent.settings);
    /** Conversations whose progress is recorded (the rest are left for the next dream). */
    let processed = 0;
    try {
      if (!model) throw new DreamError("没有可用的模型：请先在设置里选好这个 agent（或梦境）的模型。");

      // 1. Review: one conversation at a time, progress kept after each.
      for (const candidate of batch) {
        if (run.controller.signal.aborted || run.overBudget() || this.host.budgetExceeded(agent.id)) break;
        try {
          const item = await this.review(agent, run, model, candidate);
          if (item) {
            reviewed.push(item);
            if (!progress.untidied.includes(item.session)) progress.untidied.push(item.session);
          }
          progress.reviewed[candidate.session] = { size: candidate.size, mtime: candidate.mtime };
          processed++;
          await store.saveDreamState(dir, progress);
        } catch (error) {
          if (run.controller.signal.aborted) break;
          // A model failure ends the review; what is reviewed is still tidied.
          status = "partial";
          reason = `回顾会话时出错：${(error as Error).message}`;
          break;
        } finally {
          run.done++;
          this.host.stateChanged();
        }
      }
      if (reviewed.length) this.host.memoryChanged(agent.id);

      // 2. Tidy: what was reviewed now and what an earlier dream left untidied.
      const toTidy = [...new Set([...progress.untidied])].flatMap((session) => {
        const summary = store.summary(dir, session);
        return summary ? [summary] : [];
      });
      for (const summary of toTidy) run.trusts.set(summary.session, summary.trust);
      if (toTidy.length && !run.controller.signal.aborted && !run.overBudget() && !this.host.budgetExceeded(agent.id)) {
        run.phase = "tidy";
        this.host.stateChanged();
        const entries = store.list(dir).entries;
        const last = store.dreamReports(dir)[0];
        const prompt = dreamFirstMessage({
          date: localDay(startedAt),
          reviewed: toTidy.map((summary): ReviewedConversation => ({ summary, source: this.sourceOf(summary, sources) })),
          entries,
          ...(last ? { last } : {}),
          apply: run.apply,
        });
        const timer = setTimeout(() => run.stop("timeout"), DREAM_LIMITS.minutes * MINUTE);
        store.beginBatch(dir);
        let result: TidyResult;
        try {
          result = await this.host.tidy(agent.id, { prompt, settings: agent.settings, signal: run.controller.signal });
        } finally {
          clearTimeout(timer);
          commit = await store.endBatch(dir, "梦境", `梦境 ${localDay(startedAt)}：整理了 ${toTidy.length} 个会话`);
        }
        notes = result.text?.trim() || undefined;
        runSession = result.session;
        if (result.error && !run.stopReason) {
          status = "error";
          reason = `整理时出错：${result.error}`;
        } else if (!result.aborted && !run.stopReason) {
          // Tidied: the next dream starts afresh.
          progress.untidied = [];
          if (result.stopReason === "max_turns") {
            status = "partial";
            reason = `整理用完了 ${DREAM_LIMITS.turns} 轮，剩下的下次接着做。`;
          } else if (result.stopReason === "budget") {
            status = "partial";
            reason = "到了用量上限，剩下的下次接着做。";
          }
        }
        if (run.changes.size) this.host.memoryChanged(agent.id);
      }
      if (run.stopReason) {
        status = run.stopReason === "user" ? "aborted" : "partial";
        reason = run.stopReason === "user" ? "用户中止了梦境。"
          : run.stopReason === "yield" ? "机器需要运行名额，梦境让路了，剩下的下次接着做。"
          : `整理超过 ${DREAM_LIMITS.minutes} 分钟，先停下了。`;
      } else if (!reason && (run.overBudget() || this.host.budgetExceeded(agent.id)) && processed < batch.length) {
        status = "partial";
        reason = run.overBudget() ? "到了这次梦境的用量上限，剩下的下次接着做。" : this.host.budgetExceeded(agent.id) ?? undefined;
      }
      await store.saveDreamState(dir, progress);
    } catch (error) {
      status = reviewed.length || run.changes.size ? "partial" : "error";
      reason = error instanceof DreamError ? error.message : `出错：${(error as Error).message}`;
    } finally {
      this.running.delete(agent.id);
    }
    const remaining = candidates.length - processed;
    const report: DreamReport = {
      id: store.newDreamId(dir, localDay(startedAt)),
      agentId: agent.id,
      trigger,
      started: run.started,
      finished: new Date(this.now()).toISOString(),
      status,
      ...(reason ? { reason } : {}),
      ...(model ? { model: `${model.provider}/${model.id}` } : {}),
      sessions: reviewed,
      remaining,
      usage: { tokens: run.usage.tokens, cost: Number(run.usage.cost.toFixed(6)) },
      changes: [...run.changes.values()],
      proposals: run.proposals,
      suggestions: run.suggestions,
      ...(commit ? { commit } : {}),
      ...(notes ? { notes: notes.slice(0, 2000) } : {}),
      ...(runSession ? { runSession } : {}),
    };
    await store.saveDreamReport(dir, report);
    this.latest.set(agent.id, report);
    this.host.log(`agent ${agent.id}: dream ${report.id} ${status}${reason ? ` (${reason})` : ""}: ${reviewed.length} conversations, ${report.changes.length} changes`);
    this.host.memoryChanged(agent.id);
    this.host.stateChanged();
    return report;
  }

  /** How the tidying run is told where a conversation took place (a group's or task's name from its origin). */
  private sourceOf(summary: SessionSummary, sources: DreamSource[]): string {
    const label = summary.origin ? sources.find((source) => source.origin === summary.origin)?.label : undefined;
    return sourceText(summary.trust, label);
  }

  /** Review one conversation: its new part summarized into its summary. Null when nothing was new. */
  private async review(
    agent: DreamAgent,
    run: DreamRun,
    model: { provider: string; id: string },
    candidate: Candidate,
  ): Promise<DreamReport["sessions"][number] | null> {
    const { store } = this.host;
    const dir = this.host.memoryDir(agent.id);
    const previous = store.summary(dir, candidate.session);
    const conversation = await conversationTurns(candidate.file, previous?.dreamedThrough ? { after: previous.dreamedThrough } : {});
    if (!conversation.turns.length || !conversation.lastId) return null;
    const usedWeb = conversation.turns.some((turn) => turn.lines.some((line) => {
      const match = /^\s*\[tool (\S+?)[:\]]/.exec(line);
      return match ? isWebTool(match[1]) : false;
    }));
    const trust: MemoryTrust = candidate.source.trust !== "private" ? candidate.source.trust
      : usedWeb || previous?.trust === "web" ? "web" : "private";
    const title = flatTitle((await sessionTitle(candidate.file).catch(() => null)) ?? previous?.title ?? "");
    const pieces = this.pieces(conversation.turns.map((turn, index) => {
      const date = turn.at ? ` · ${new Date(turn.at).toISOString().slice(0, 16).replace("T", " ")} UTC` : "";
      return `### Turn ${index + 1}${date}\n${turn.lines.join("\n")}`;
    }));
    let summary = previous?.summary;
    for (const [index, text] of pieces.entries()) {
      if (run.controller.signal.aborted) throw new Error("aborted");
      const reply = await this.host.complete({
        model,
        context: {
          systemPrompt: DREAM_SUMMARY_SYSTEM_PROMPT,
          messages: [{
            role: "user",
            content: [{
              type: "text",
              text: dreamSummaryPrompt({
                title,
                source: sourceText(trust, candidate.source.label),
                ...(summary ? { previous: summary } : {}),
                text,
                part: { index: index + 1, total: pieces.length },
              }),
            }],
            timestamp: this.now(),
          }],
        },
        signal: run.controller.signal,
      });
      const amount = amountOf(reply.message.usage);
      if (amount) {
        run.addUsage(amount);
        this.host.recordUsage(agent.id, { provider: reply.provider, model: reply.model, amount });
      }
      // Stopped meanwhile: this conversation is left for the next dream.
      if (run.controller.signal.aborted) throw new Error("aborted");
      const answer = reply.message.content.filter((block) => block.type === "text").map((block) => block.text ?? "").join("").trim();
      if (!answer) throw new Error("模型没有给出摘要。");
      summary = answer.length > SUMMARY_CHARS ? `${answer.slice(0, SUMMARY_CHARS)}…` : answer;
      if (run.overBudget()) break;
    }
    const modified = new Date(candidate.mtime).toISOString();
    const next: SessionSummary = {
      ...(previous ?? {
        workspaces: [],
        files: [],
        outcome: "done" as const,
        started: sessionStarted(candidate.file) ?? modified,
      }),
      session: candidate.session,
      title,
      updated: previous && Date.parse(previous.updated) > candidate.mtime ? previous.updated : modified,
      level: "dream",
      dreamedThrough: conversation.lastId,
      trust,
      ...(candidate.source.origin ? { origin: candidate.source.origin } : {}),
      ...(summary ? { summary } : {}),
    };
    await store.writeSummary(dir, next);
    run.trusts.set(candidate.session, trust);
    return {
      session: candidate.session,
      title,
      trust,
      ...(candidate.source.origin ? { origin: candidate.source.origin } : {}),
      ...(candidate.source.label ? { label: candidate.source.label } : {}),
    };
  }

  /** A conversation's turns in pieces of about DREAM_LIMITS.chunkChars (the latest MAX_PIECES). */
  private pieces(turns: string[]): string[] {
    const max = DREAM_LIMITS.chunkChars;
    const pieces: string[] = [];
    let current = "";
    for (const turn of turns) {
      const text = turn.length > max ? `${turn.slice(0, max - 200)}\n…(the rest of this turn is left out)` : turn;
      if (current && current.length + text.length + 2 > max) {
        pieces.push(current);
        current = "";
      }
      current = current ? `${current}\n\n${text}` : text;
    }
    if (current) pieces.push(current);
    return pieces.slice(-MAX_PIECES);
  }

  /** Keep the dream instance's latest runs. */
  static pruneRuns(sessionDir: string) {
    let files: { file: string; mtime: number }[];
    try {
      files = fs.readdirSync(sessionDir).filter((name) => name.endsWith(".jsonl"))
        .map((name) => ({ file: path.join(sessionDir, name), mtime: fs.statSync(path.join(sessionDir, name)).mtimeMs }));
    } catch {
      return;
    }
    for (const old of files.sort((a, b) => b.mtime - a.mtime).slice(KEEP_RUNS)) fs.rmSync(old.file, { force: true });
  }
}

/** A dream that can't run (shown as the report's reason). */
class DreamError extends Error {}
