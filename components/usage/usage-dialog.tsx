"use client";

import { Loader2, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { Button, Modal } from "@/components/agents/agent-settings";
import type { AgentsConnection } from "@/components/use-agents";
import {
  addAmount,
  emptyAmount,
  formatCost,
  formatTokens,
  localDay,
  shiftDay,
  USAGE_SOURCE_LABELS,
  USAGE_SOURCES,
  type BudgetStatus,
  type UsageAmount,
  type UsageBucket,
  type UsageReport,
  type UsageSource,
} from "@/lib/usage/usage-config";

type Range = "7d" | "30d" | "month" | "last-month";
type Metric = "cost" | "tokens";

const RANGES: { value: Range; label: string }[] = [
  { value: "7d", label: "最近 7 天" },
  { value: "30d", label: "最近 30 天" },
  { value: "month", label: "本月" },
  { value: "last-month", label: "上月" },
];

/** The first and last day of a range, YYYY-MM-DD. */
function rangeDays(range: Range, today = localDay()): { from: string; to: string } {
  const [year, month] = today.split("-").map(Number);
  switch (range) {
    case "7d":
      return { from: shiftDay(today, -6), to: today };
    case "30d":
      return { from: shiftDay(today, -29), to: today };
    case "month":
      return { from: localDay(new Date(year, month - 1, 1)), to: today };
    case "last-month":
      return { from: localDay(new Date(year, month - 2, 1)), to: localDay(new Date(year, month - 1, 0)) };
  }
}

function daysBetween(from: string, to: string): string[] {
  const days: string[] = [];
  for (let day = from; day <= to && days.length < 400; day = shiftDay(day, 1)) days.push(day);
  return days;
}

interface Row extends UsageAmount {
  key: string;
  label: string;
  requests: number;
}

function group(buckets: UsageBucket[], keyOf: (bucket: UsageBucket) => string, labelOf: (key: string) => string): Row[] {
  const rows = new Map<string, Row>();
  for (const bucket of buckets) {
    const key = keyOf(bucket);
    const row = rows.get(key) ?? { key, label: labelOf(key), requests: 0, ...emptyAmount() };
    rows.set(key, { ...row, ...addAmount(row, bucket), requests: row.requests + bucket.requests });
  }
  return [...rows.values()];
}

const value = (amount: UsageAmount, metric: Metric) => (metric === "cost" ? amount.cost : amount.tokens);
const format = (amount: number, metric: Metric) => (metric === "cost" ? formatCost(amount) : `${formatTokens(amount)} tokens`);

/** The usage page: model usage by day, agent, model and source, and each agent's budget. */
export function UsageDialog({ request, onClose, onEditAgent }: {
  request: AgentsConnection["request"];
  onClose: () => void;
  /** Open an agent's settings (to change its budget). */
  onEditAgent?: (agentId: string) => void;
}) {
  const [range, setRange] = useState<Range>("7d");
  const [metric, setMetric] = useState<Metric>("cost");
  const [agentFilter, setAgentFilter] = useState<string | null>(null);
  const [report, setReport] = useState<UsageReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const { from, to } = rangeDays(range);

  useEffect(() => {
    let cancelled = false;
    request<UsageReport>({ type: "usage_report", from, to })
      .then((data) => {
        if (cancelled) return;
        setReport(data);
        setError(null);
      })
      .catch((err: Error) => !cancelled && setError(err.message))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [request, from, to]);

  const names = useMemo(() => new Map((report?.agents ?? []).map((agent) => [agent.id, agent.name])), [report]);
  const buckets = useMemo(
    () => (report?.buckets ?? []).filter((bucket) => !agentFilter || bucket.agentId === agentFilter),
    [report, agentFilter],
  );
  const total = useMemo(() => buckets.reduce<UsageAmount & { requests: number }>(
    (sum, bucket) => ({ ...addAmount(sum, bucket), requests: sum.requests + bucket.requests }),
    { ...emptyAmount(), requests: 0 },
  ), [buckets]);
  const days = useMemo(() => daysBetween(from, to), [from, to]);
  const perDay = useMemo(() => {
    const map = new Map<string, Map<UsageSource, number>>();
    for (const bucket of buckets) {
      const day = map.get(bucket.day) ?? new Map<UsageSource, number>();
      day.set(bucket.source, (day.get(bucket.source) ?? 0) + value(bucket, metric));
      map.set(bucket.day, day);
    }
    return map;
  }, [buckets, metric]);
  const maxDay = Math.max(0, ...[...perDay.values()].map((day) => [...day.values()].reduce((a, b) => a + b, 0)));
  const byAgent = useMemo(
    () => group(report?.buckets ?? [], (bucket) => bucket.agentId, (id) => names.get(id) ?? id).sort((a, b) => value(b, metric) - value(a, metric)),
    [report, names, metric],
  );
  const byModel = useMemo(
    () => group(buckets, (bucket) => `${bucket.provider}/${bucket.model}`, (key) => key).sort((a, b) => value(b, metric) - value(a, metric)),
    [buckets, metric],
  );
  const bySource = useMemo(() => group(buckets, (bucket) => bucket.source, (key) => USAGE_SOURCE_LABELS[key as UsageSource] ?? key), [buckets]);
  const budgets = report?.budgets ?? [];
  const noCost = total.tokens > 0 && total.cost === 0;

  return (
    <Modal
      wide
      title="用量"
      onClose={onClose}
      footer={
        <>
          {error && <span className="min-w-0 flex-1 text-xs text-red-300">{error}</span>}
          <span className="ml-auto" />
          <Button onClick={onClose}>关闭</Button>
        </>
      }
    >
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex rounded-md border border-white/10 p-0.5">
          {RANGES.map((item) => (
            <button
              key={item.value}
              type="button"
              onClick={() => {
                setLoading(true);
                setRange(item.value);
              }}
              className={`rounded px-2 py-1 text-xs ${range === item.value ? "bg-white/10 text-white" : "text-zinc-400 hover:text-zinc-200"}`}
            >
              {item.label}
            </button>
          ))}
        </div>
        <div className="flex rounded-md border border-white/10 p-0.5">
          {(["cost", "tokens"] as const).map((item) => (
            <button
              key={item}
              type="button"
              onClick={() => setMetric(item)}
              className={`rounded px-2 py-1 text-xs ${metric === item ? "bg-white/10 text-white" : "text-zinc-400 hover:text-zinc-200"}`}
            >
              {item === "cost" ? "费用" : "Token"}
            </button>
          ))}
        </div>
        {agentFilter && (
          <button
            type="button"
            onClick={() => setAgentFilter(null)}
            className="inline-flex items-center gap-1 rounded-full bg-sky-500/15 px-2 py-0.5 text-xs text-sky-200 hover:bg-sky-500/25"
          >
            {names.get(agentFilter) ?? agentFilter} <X className="size-3" />
          </button>
        )}
        {loading && <Loader2 className="size-4 animate-spin text-zinc-500" />}
      </div>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Stat label="费用" value={formatCost(total.cost)} />
        <Stat label="Token" value={formatTokens(total.tokens)} hint={`输入 ${formatTokens(total.input + total.cacheRead + total.cacheWrite)} · 输出 ${formatTokens(total.output)}`} />
        <Stat label="模型回复" value={String(total.requests)} />
        <Stat label="缓存命中" value={total.input + total.cacheRead > 0 ? `${Math.round((total.cacheRead / (total.input + total.cacheRead)) * 100)}%` : "—"} />
      </div>
      {noCost && <p className="text-xs text-zinc-500">这些模型没有价格信息（例如本地模型），只能按 token 统计。</p>}

      <section className="space-y-2">
        <h3 className="text-xs font-medium text-zinc-400">每天{metric === "cost" ? "费用" : " token"}</h3>
        <div className="flex h-32 items-end gap-px rounded-md border border-white/10 px-2 pb-1 pt-2" role="img" aria-label="每天的用量">
          {days.map((day) => {
            const sources = perDay.get(day);
            const sum = sources ? [...sources.values()].reduce((a, b) => a + b, 0) : 0;
            const title = `${day}：${format(sum, metric)}${sources ? `\n${[...sources].map(([source, amount]) => `${USAGE_SOURCE_LABELS[source]} ${format(amount, metric)}`).join("\n")}` : ""}`;
            return (
              <div key={day} title={title} className="flex h-full min-w-0 flex-1 flex-col justify-end">
                {USAGE_SOURCES.map((source) => {
                  const amount = sources?.get(source) ?? 0;
                  if (!amount || !maxDay) return null;
                  return <div key={source} className={`${SOURCE_COLORS[source]} w-full first:rounded-t-sm`} style={{ height: `${Math.max(2, (amount / maxDay) * 100)}%` }} />;
                })}
              </div>
            );
          })}
        </div>
        <div className="flex justify-between text-[11px] text-zinc-500">
          <span>{days[0]}</span>
          <span className="flex flex-wrap gap-3">
            {USAGE_SOURCES.filter((source) => bySource.some((row) => row.key === source)).map((source) => (
              <span key={source} className="inline-flex items-center gap-1">
                <span className={`size-2 rounded-sm ${SOURCE_COLORS[source]}`} /> {USAGE_SOURCE_LABELS[source]}
              </span>
            ))}
          </span>
          <span>{days[days.length - 1]}</span>
        </div>
      </section>

      <section className="space-y-2">
        <h3 className="text-xs font-medium text-zinc-400">按 Agent{agentFilter ? "（点击可筛选，再点一次取消）" : "（点击筛选）"}</h3>
        <Table
          rows={byAgent}
          metric={metric}
          empty="这段时间没有用量。"
          selected={agentFilter}
          onPick={(key) => setAgentFilter(agentFilter === key ? null : key)}
        />
      </section>

      <section className="space-y-2">
        <h3 className="text-xs font-medium text-zinc-400">按模型</h3>
        <Table rows={byModel} metric={metric} empty="这段时间没有用量。" />
      </section>

      <section className="space-y-2">
        <h3 className="text-xs font-medium text-zinc-400">预算</h3>
        {budgets.length ? (
          <ul className="space-y-2">
            {budgets.map((status) => (
              <BudgetRow key={status.agentId} status={status} name={names.get(status.agentId) ?? status.agentId} onEdit={onEditAgent} />
            ))}
          </ul>
        ) : (
          <p className="text-xs text-zinc-500">还没有 agent 设置预算。在 Agent 设置的“高级”里可以给每个 agent 设每天或每月的费用、token 上限。</p>
        )}
      </section>
    </Modal>
  );
}

const SOURCE_COLORS: Record<UsageSource, string> = {
  chat: "bg-sky-400",
  group: "bg-violet-400",
  task: "bg-amber-400",
  dream: "bg-indigo-400",
  test: "bg-zinc-500",
};

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-lg border border-white/10 px-3 py-2">
      <div className="text-[11px] text-zinc-500">{label}</div>
      <div className="mt-0.5 text-lg font-semibold tabular-nums text-zinc-100">{value}</div>
      {hint && <div className="truncate text-[11px] text-zinc-500" title={hint}>{hint}</div>}
    </div>
  );
}

function Table({ rows, metric, empty, selected, onPick }: {
  rows: Row[];
  metric: Metric;
  empty: string;
  selected?: string | null;
  onPick?: (key: string) => void;
}) {
  const max = Math.max(0, ...rows.map((row) => value(row, metric)));
  if (!rows.length) return <p className="text-xs text-zinc-500">{empty}</p>;
  return (
    <ul className="divide-y divide-white/5 rounded-md border border-white/10">
      {rows.map((row) => {
        const content = (
          <>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-zinc-200">{row.label}</span>
              <span className="mt-1 block h-1 rounded-full bg-white/5">
                <span className="block h-1 rounded-full bg-sky-400/70" style={{ width: `${max ? (value(row, metric) / max) * 100 : 0}%` }} />
              </span>
            </span>
            <span className="w-16 shrink-0 text-right tabular-nums text-zinc-500">{row.requests} 次</span>
            <span className="w-20 shrink-0 text-right tabular-nums text-zinc-400">{formatTokens(row.tokens)}</span>
            <span className="w-20 shrink-0 text-right tabular-nums text-zinc-200">{formatCost(row.cost)}</span>
          </>
        );
        return (
          <li key={row.key}>
            {onPick ? (
              <button
                type="button"
                onClick={() => onPick(row.key)}
                className={`flex w-full items-center gap-3 px-3 py-2 text-left text-xs hover:bg-white/5 ${selected === row.key ? "bg-white/10" : ""}`}
              >
                {content}
              </button>
            ) : (
              <div className="flex items-center gap-3 px-3 py-2 text-xs">{content}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function BudgetRow({ status, name, onEdit }: { status: BudgetStatus; name: string; onEdit?: (agentId: string) => void }) {
  const { budget, today, month } = status;
  const bars = [
    budget.dailyCost ? { label: "今天费用", used: today.cost, limit: budget.dailyCost, text: `${formatCost(today.cost)} / ${formatCost(budget.dailyCost)}` } : null,
    budget.dailyTokens ? { label: "今天 token", used: today.tokens, limit: budget.dailyTokens, text: `${formatTokens(today.tokens)} / ${formatTokens(budget.dailyTokens)}` } : null,
    budget.monthlyCost ? { label: "本月费用", used: month.cost, limit: budget.monthlyCost, text: `${formatCost(month.cost)} / ${formatCost(budget.monthlyCost)}` } : null,
    budget.monthlyTokens ? { label: "本月 token", used: month.tokens, limit: budget.monthlyTokens, text: `${formatTokens(month.tokens)} / ${formatTokens(budget.monthlyTokens)}` } : null,
  ].filter((bar) => bar !== null);
  return (
    <li className="rounded-md border border-white/10 px-3 py-2">
      <div className="flex items-center justify-between text-xs">
        <span className="font-medium text-zinc-200">{name}</span>
        {onEdit && (
          <button type="button" onClick={() => onEdit(status.agentId)} className="text-sky-300 hover:text-sky-200">
            调整
          </button>
        )}
      </div>
      <div className="mt-2 grid gap-2 sm:grid-cols-2">
        {bars.map((bar) => {
          const ratio = Math.min(1, bar.used / bar.limit);
          const tone = ratio >= 1 ? "bg-red-400" : ratio >= 0.8 ? "bg-amber-400" : "bg-emerald-400";
          return (
            <div key={bar.label} className="space-y-1">
              <div className="flex justify-between text-[11px] text-zinc-500">
                <span>{bar.label}</span>
                <span className="tabular-nums">{bar.text}</span>
              </div>
              <div className="h-1.5 rounded-full bg-white/5">
                <div className={`h-1.5 rounded-full ${tone}`} style={{ width: `${ratio * 100}%` }} />
              </div>
            </div>
          );
        })}
      </div>
    </li>
  );
}
