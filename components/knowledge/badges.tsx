"use client";

import type { TrustTier } from "@/lib/knowledge/okf";

export const TIER_LABELS: Record<TrustTier, string> = {
  unverified: "未确认",
  "machine-confirmed": "机器确认",
  "human-reviewed": "人工确认",
};

const TIER_HINTS: Record<TrustTier, string> = {
  unverified: "最后一次修改之后没有人或流程确认过",
  "machine-confirmed": "最后一次修改之后由自动流程或团队确认过，没有具体的人确认",
  "human-reviewed": "最后一次修改之后有人确认过",
};

const TIER_TONES: Record<TrustTier, string> = {
  unverified: "border-amber-400/30 bg-amber-400/10 text-amber-200",
  "machine-confirmed": "border-sky-400/30 bg-sky-400/10 text-sky-200",
  "human-reviewed": "border-emerald-400/30 bg-emerald-400/10 text-emerald-200",
};

const badge = "inline-flex shrink-0 items-center rounded border px-1.5 py-px text-[10px] leading-4";

/**
 * The trust tier. `local` (human-reviewed only): true when the review was
 * confirmed in CapyDesk for this content, false when it is only stated in the file.
 */
export function TrustBadge({ tier, local }: { tier: TrustTier; local?: boolean }) {
  const suffix = tier === "human-reviewed" && local !== undefined ? (local ? " · 本机" : " · 文件声明") : "";
  const hint = tier === "human-reviewed" && local === false
    ? "文件里写着有人确认过，但不是在这台机器的 CapyDesk 里确认的"
    : tier === "human-reviewed" && local ? "在这台机器的 CapyDesk 里确认过，确认之后内容没有改动" : TIER_HINTS[tier];
  return <span title={hint} className={`${badge} ${TIER_TONES[tier]}`}>{TIER_LABELS[tier]}{suffix}</span>;
}

/** The status, unless it is the default (stable). */
export function StatusBadge({ status }: { status: string }) {
  if (status === "stable") return null;
  if (status === "draft") return <span title="还没审过，可能不完整" className={`${badge} border-white/15 bg-white/5 text-zinc-300`}>草稿</span>;
  if (status === "deprecated") return <span title="已废弃：不是现行内容，请看替代它的概念" className={`${badge} border-zinc-500/40 bg-zinc-500/10 text-zinc-400 line-through`}>已废弃</span>;
  return <span title="不是 OKF 定义的状态，读取方当作非现行" className={`${badge} border-zinc-500/40 bg-zinc-500/10 text-zinc-400`}>{status}</span>;
}

export function StaleBadge({ stale, title }: { stale: boolean; title?: string }) {
  if (!stale) return null;
  return <span title={title ?? "已过复核日期：需要重新核对，不代表内容错误"} className={`${badge} border-red-400/30 bg-red-400/10 text-red-200`}>已过期</span>;
}

/** A date for the knowledge pages: the day, and the time when it isn't midnight UTC. */
export function formatWhen(value: number | string | null | undefined): string {
  if (value === null || value === undefined || value === "") return "—";
  const time = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(time)) return String(value);
  const date = new Date(time);
  const day = date.toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" });
  return date.getUTCHours() || date.getUTCMinutes() ? `${day} ${date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}` : day;
}
