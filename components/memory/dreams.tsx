"use client";

import { CalendarClock, ChevronDown, ChevronRight, Loader2, Moon, Square, Undo2, UserRound, Wrench } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/agents/agent-settings";
import { shortTime } from "@/components/chat/sessions-dialog";
import type { AgentsConnection } from "@/components/use-agents";
import type { DreamOverview } from "@/lib/agent/protocol";
import {
  dreamCounts,
  DREAM_STATUS_TEXT,
  KIND_TEXT,
  TRUST_TEXT,
  type DreamChange,
  type DreamReport,
  type DreamState,
  type DreamStatus,
  type DreamSuggestion,
} from "@/lib/memory/memory-config";
import { describeCron, isValidCron } from "@/lib/tasks/cron";
import { formatCost, formatTokens } from "@/lib/usage/usage-config";

const STATUS_TONE: Record<DreamStatus, string> = {
  done: "text-emerald-300",
  partial: "text-amber-300",
  skipped: "text-zinc-500",
  aborted: "text-zinc-400",
  error: "text-red-300",
};

const ACTION_TEXT: Record<DreamChange["action"], string> = { added: "新增", changed: "修改", archived: "归档" };
const ACTION_TONE: Record<DreamChange["action"], string> = {
  added: "bg-emerald-500/15 text-emerald-200",
  changed: "bg-sky-500/15 text-sky-200",
  archived: "bg-zinc-500/20 text-zinc-300",
};

const time = (iso: string | undefined) => (iso ? shortTime(Date.parse(iso)) : "");

/** A coming time: "今天 03:00", "明天 03:00", "12月24日 03:00". */
function upcoming(iso: string): string {
  const date = new Date(iso);
  const now = new Date();
  const clock = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  const days = Math.round((new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
    - new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()) / 86_400_000);
  if (days <= 0) return `今天 ${clock}`;
  if (days === 1) return `明天 ${clock}`;
  return `${date.getMonth() + 1}月${date.getDate()}日 ${clock}`;
}

/** "新增 3 条、修改 2 条、归档 1 条，2 条待确认" (the chat's banner says the same). */
export function dreamCountsText(counts: ReturnType<typeof dreamCounts>): string {
  const parts = [
    counts.added ? `新增 ${counts.added} 条` : "",
    counts.changed ? `修改 ${counts.changed} 条` : "",
    counts.archived ? `归档 ${counts.archived} 条` : "",
  ].filter(Boolean);
  const text = parts.length ? parts.join("、") : "记忆没有变化";
  return counts.pending ? `${text}，${counts.pending} 条待确认` : text;
}

/** What a running dream is doing. */
function progressText(running: NonNullable<DreamState["running"]>): string {
  return running.phase === "review"
    ? `正在回顾会话（${Math.min(running.done + 1, Math.max(running.total, 1))}/${Math.max(running.total, 1)}）`
    : "正在整理记忆";
}

function ChangeItem({ change, busy, onUndo }: { change: DreamChange; busy: boolean; onUndo?: () => void }) {
  const { before, after } = change;
  const changedBody = change.action === "changed" && before && (before.body !== after.body || before.title !== after.title);
  return (
    <li className={`flex items-start gap-2 px-3 py-2 ${change.undone ? "opacity-50" : ""}`}>
      <span className={`mt-0.5 shrink-0 rounded px-1.5 text-[11px] ${ACTION_TONE[change.action]}`}>{ACTION_TEXT[change.action]}</span>
      <div className="min-w-0 flex-1 text-xs">
        <p className="flex flex-wrap items-center gap-x-1.5">
          <span className="text-zinc-500">{KIND_TEXT[after.kind]}</span>
          <span className={`text-sm ${change.undone ? "text-zinc-400 line-through" : "text-zinc-100"}`}>{after.title}</span>
          {!change.undone && after.status === "pending" && <span className="text-amber-300">待确认</span>}
          {change.undone && <span className="text-zinc-500">已撤销</span>}
        </p>
        {changedBody ? (
          <div className="mt-0.5 space-y-0.5">
            <p className="whitespace-pre-wrap break-words text-zinc-500 line-through">{before.title !== after.title ? `${before.title}：` : ""}{before.body}</p>
            <p className="whitespace-pre-wrap break-words text-zinc-300">{after.body}</p>
          </div>
        ) : (
          <p className="mt-0.5 whitespace-pre-wrap break-words text-zinc-300">{after.body}</p>
        )}
        {after.source.trust !== "private" && <p className="mt-0.5 text-[11px] text-amber-200/80">来自{TRUST_TEXT[after.source.trust]}</p>}
      </div>
      {onUndo && !change.undone && (
        <button
          type="button"
          disabled={busy}
          onClick={onUndo}
          title="撤销这一处"
          className="shrink-0 rounded p-1 text-zinc-400 hover:bg-white/10 hover:text-white disabled:opacity-50"
        >
          <Undo2 className="size-3.5" />
        </button>
      )}
    </li>
  );
}

function ReportItem({ report, open, onToggle, busy, conflicts, onUndo, onOpenProfile, onSuggest }: {
  report: DreamReport;
  open: boolean;
  onToggle: () => void;
  busy: boolean;
  /** Titles an undo of this report skipped (changed since). */
  conflicts?: string[];
  onUndo: (ids: string[] | null) => void;
  onOpenProfile?: () => void;
  onSuggest?: (suggestion: DreamSuggestion) => void;
}) {
  const counts = dreamCounts(report);
  const undoable = report.changes.some((change) => !change.undone);
  return (
    <li className="rounded-lg border border-white/10">
      <button type="button" onClick={onToggle} className="flex w-full items-start gap-2 px-3 py-2 text-left">
        {open ? <ChevronDown className="mt-0.5 size-3.5 shrink-0 text-zinc-500" /> : <ChevronRight className="mt-0.5 size-3.5 shrink-0 text-zinc-500" />}
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-x-2 text-sm">
            <span className="text-zinc-100">{time(report.finished)}</span>
            <span className={`text-xs ${STATUS_TONE[report.status]}`}>{DREAM_STATUS_TEXT[report.status]}</span>
            {report.trigger === "manual" && <span className="text-xs text-zinc-500">手动</span>}
            {!report.seen && <span className="rounded bg-sky-500/20 px-1 text-[10px] text-sky-200">新</span>}
          </span>
          <span className="block text-xs text-zinc-400">
            回顾了 {report.sessions.length} 个会话 · {report.changes.length > 0 && report.changes.every((change) => change.undone) ? "改动都已撤销" : dreamCountsText(counts)}
            {report.remaining > 0 ? ` · 还有 ${report.remaining} 个下次回顾` : ""}
          </span>
        </span>
      </button>
      {open && (
        <div className="space-y-3 border-t border-white/10 px-3 py-3 text-xs">
          {report.reason && <p className={STATUS_TONE[report.status]}>{report.reason}</p>}
          {report.notes && (
            <p className="whitespace-pre-wrap break-words rounded border border-white/10 bg-black/20 px-2 py-1.5 text-zinc-300">{report.notes}</p>
          )}

          {report.changes.length > 0 && (
            <div className="space-y-1.5">
              <div className="flex items-center gap-2">
                <span className="text-zinc-400">记忆的改动</span>
                <span className="ml-auto" />
                {undoable && (
                  <Button disabled={busy} onClick={() => onUndo(null)}>
                    {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Undo2 className="size-3.5" />}撤销整次梦境
                  </Button>
                )}
              </div>
              {conflicts && conflicts.length > 0 && (
                <p className="text-amber-200">这些条目梦境之后又改过，没有撤销：{conflicts.join("、")}</p>
              )}
              <ul className="divide-y divide-white/5 rounded-lg border border-white/10">
                {report.changes.map((change) => (
                  <ChangeItem key={change.id} change={change} busy={busy} onUndo={() => onUndo([change.id])} />
                ))}
              </ul>
            </div>
          )}

          {report.proposals.length > 0 && (
            <div className="space-y-1">
              <p className="flex items-center gap-1.5 text-zinc-400"><UserRound className="size-3.5" />给用户资料的提议</p>
              <ul className="space-y-0.5">
                {report.proposals.map((proposal, index) => (
                  <li key={proposal.id ?? index} className="flex gap-2 text-zinc-300">
                    <span className="min-w-0 flex-1 truncate">{proposal.title}</span>
                    <span className="shrink-0 text-zinc-500">{proposal.outcome}</span>
                  </li>
                ))}
              </ul>
              {onOpenProfile && report.proposals.some((proposal) => proposal.outcome === "待确认" || proposal.outcome === "并入已有的提议") && (
                <button type="button" onClick={onOpenProfile} className="text-sky-300 hover:text-sky-200">到用户资料里确认</button>
              )}
            </div>
          )}

          {report.suggestions.length > 0 && (
            <div className="space-y-1.5">
              <p className="text-zinc-400">建议</p>
              <ul className="space-y-1.5">
                {report.suggestions.map((suggestion, index) => (
                  <li key={index} className="flex items-start gap-2 rounded-lg border border-white/10 px-2.5 py-1.5">
                    {suggestion.kind === "task" ? <CalendarClock className="mt-0.5 size-3.5 shrink-0 text-violet-300" /> : <Wrench className="mt-0.5 size-3.5 shrink-0 text-violet-300" />}
                    <span className="min-w-0 flex-1">
                      <span className="block text-zinc-100">
                        {suggestion.kind === "task" ? "定时任务" : "技能"}：{suggestion.title}
                        {suggestion.schedule && isValidCron(suggestion.schedule) && <span className="ml-1.5 text-zinc-500">{describeCron(suggestion.schedule)}</span>}
                      </span>
                      <span className="block text-zinc-400">{suggestion.reason}</span>
                    </span>
                    {onSuggest && (
                      <button type="button" onClick={() => onSuggest(suggestion)} className="shrink-0 rounded px-1.5 py-0.5 text-sky-300 hover:bg-white/10 hover:text-sky-200">
                        {suggestion.kind === "task" ? "设置任务" : "创建技能"}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {report.sessions.length > 0 && (
            <div className="space-y-0.5">
              <p className="text-zinc-400">回顾的会话</p>
              {report.sessions.map((item) => (
                <p key={item.session} className="flex gap-2 text-zinc-300">
                  <span className="min-w-0 flex-1 truncate">{item.title}</span>
                  {item.trust !== "private" && (
                    <span className="shrink-0 text-amber-200/80">{item.label ? `${TRUST_TEXT[item.trust]}「${item.label}」` : TRUST_TEXT[item.trust]}</span>
                  )}
                </p>
              ))}
            </div>
          )}

          <p className="text-[11px] text-zinc-500">
            {time(report.started)} 开始{report.model ? ` · ${report.model}` : ""} · {formatTokens(report.usage.tokens)} tokens
            {report.usage.cost > 0 ? ` · ${formatCost(report.usage.cost)}` : ""}
          </p>
        </div>
      )}
    </li>
  );
}

/**
 * The memory panel's 梦境 page: whether and when the agent dreams, the dream
 * in progress (stop it), 现在整理, and the wake reports with their changes
 * (undo one or the whole dream), profile proposals and suggestions.
 */
export function DreamsPanel({ agentId, state, tick, request, onOpenSettings, onOpenProfile, onSuggest, onError }: {
  agentId: string;
  /** The agent list's dream state (live), when known. */
  state?: DreamState;
  /** Changes with every `memory_changed` for the agent. */
  tick: number;
  request: AgentsConnection["request"];
  onOpenSettings?: () => void;
  onOpenProfile?: () => void;
  onSuggest?: (suggestion: DreamSuggestion) => void;
  onError: (message: string | null) => void;
}) {
  const [overview, setOverview] = useState<DreamOverview | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  /** The newest report seen: a newer one opens by itself. */
  const newest = useRef<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<Record<string, string[]>>({});
  const [reload, setReload] = useState(0);
  const live = state ?? overview?.state;
  const running = live?.running;
  // Reload when a dream starts or ends and when memory changes.
  const reloadKey = `${tick}:${reload}:${running ? "running" : "idle"}:${live?.last?.id ?? ""}`;

  useEffect(() => {
    let cancelled = false;
    request<DreamOverview>({ type: "dream_list", agentId })
      .then((data) => {
        if (cancelled) return;
        setOverview(data);
        const latest = data.reports[0]?.id ?? null;
        if (latest !== newest.current) {
          newest.current = latest;
          setOpen(latest);
        }
      })
      .catch((err: Error) => !cancelled && onError(err.message));
    return () => {
      cancelled = true;
    };
  }, [request, agentId, reloadKey, onError]);

  // Opening the page shows the reports: the chat's banner goes away.
  const marked = useRef(new Set<string>());
  useEffect(() => {
    for (const report of overview?.reports ?? []) {
      if (report.seen || marked.current.has(report.id)) continue;
      marked.current.add(report.id);
      void request({ type: "dream_seen", agentId, reportId: report.id }).catch(() => {});
    }
  }, [overview, request, agentId]);

  const act = async (key: string, task: () => Promise<unknown>) => {
    setBusy(key);
    onError(null);
    try {
      await task();
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setBusy(null);
      setReload((value) => value + 1);
    }
  };

  const undo = (report: DreamReport, ids: string[] | null) => void act(report.id, async () => {
    const result = await request<{ undone: number; conflicts: string[] }>({ type: "dream_undo", agentId, reportId: report.id, ...(ids ? { ids } : {}) });
    setConflicts((current) => ({ ...current, [report.id]: result.conflicts }));
  });

  if (!overview) return <div className="flex justify-center py-6"><Loader2 className="size-5 animate-spin text-zinc-500" /></div>;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-white/10 bg-black/20 px-3 py-2 text-xs">
        <Moon className="size-3.5 shrink-0 text-indigo-300" />
        <span className="min-w-0 flex-1 text-zinc-300">
          {running ? (
            <span className="flex items-center gap-1.5 text-indigo-200"><Loader2 className="size-3.5 animate-spin" />{progressText(running)}</span>
          ) : overview.enabled ? (
            <>
              下次梦境：{live?.next ? upcoming(live.next) : "—"}
              {live?.waiting && <span className="ml-1.5 text-amber-200/80">（在等：{live.waiting}）</span>}
            </>
          ) : (
            <>
              没有打开梦境：打开后，agent 会在空闲时回顾最近的对话，整理记忆。
              {onOpenSettings && <button type="button" onClick={onOpenSettings} className="ml-1 text-sky-300 hover:text-sky-200">在 Agent 设置里打开</button>}
            </>
          )}
        </span>
        {running ? (
          <Button disabled={busy !== null} onClick={() => void act("stop", () => request({ type: "dream_stop", agentId }))}>
            <Square className="size-3.5" />停止
          </Button>
        ) : overview.enabled && (
          <Button primary disabled={busy !== null} onClick={() => void act("now", () => request({ type: "dream_now", agentId }))}>
            {busy === "now" ? <Loader2 className="size-3.5 animate-spin" /> : <Moon className="size-3.5" />}现在整理
          </Button>
        )}
      </div>

      {overview.reports.length === 0 ? (
        <p className="py-6 text-center text-xs text-zinc-500">还没有梦境报告。</p>
      ) : (
        <ul className="space-y-2">
          {overview.reports.map((report) => (
            <ReportItem
              key={report.id}
              report={report}
              open={open === report.id}
              onToggle={() => setOpen(open === report.id ? null : report.id)}
              busy={busy === report.id}
              conflicts={conflicts[report.id]}
              onUndo={(ids) => undo(report, ids)}
              onOpenProfile={onOpenProfile}
              onSuggest={onSuggest}
            />
          ))}
        </ul>
      )}
      <p className="text-xs text-zinc-500">
        梦境只改记忆：私聊得出的直接生效，群组、定时任务和读过网页的对话得出的放进“待确认”。用户自己写的条目梦境不会改。整次梦境是记忆历史里的一个版本。
      </p>
    </div>
  );
}
