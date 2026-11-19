"use client";

import { ShieldAlert, ShieldCheck, ShieldX } from "lucide-react";

import type { ApprovalMode, ReviewRecord, UIRequest } from "@/lib/agent/protocol";
import { describeTool } from "@/lib/agent/tool-meta";

import { Button, type DialogResponse } from "./dialog-card";

export const APPROVAL_MODE_LABELS: Record<ApprovalMode, { label: string; description: string }> = {
  user: { label: "我来审批", description: "执行命令、修改文件、点击和输入前，先在这里征求你的同意" },
  agent: { label: "智能体自审", description: "由模型审查每个有风险的操作，明显危险或超出任务范围的会被拒绝" },
  auto: { label: "完全放行", description: "所有操作直接执行，不做审查" },
};

/** Approval prompt for a tool call (`user` mode, or when the self-review failed). */
export function ApprovalCard({
  request,
  onRespond,
}: {
  request: UIRequest;
  onRespond: (response: DialogResponse) => void;
}) {
  const approval = request.approval!;
  const { label, summary } = describeTool(approval.toolName, approval.args);
  // Boundary approvals ("越界写入") offer only allow and deny: each such action is asked separately.
  const options = request.options ?? [];
  const [allow, allowSession, deny] = options.length === 2 ? [options[0], undefined, options[1]] : options;
  const command = approval.toolName === "bash" ? String(approval.args.command ?? "") : null;
  const detail =
    command ??
    (approval.toolName === "write" || approval.toolName === "edit"
      ? String(approval.args.path ?? "")
      : approval.toolName === "type_text"
        ? String(approval.args.text ?? "")
        : null);

  return (
    <div className="rounded-lg border border-amber-400/40 bg-amber-400/10 p-3 text-sm">
      <div className="flex items-center gap-2 font-medium text-amber-100">
        <ShieldAlert className="size-4 shrink-0" />
        {request.title}
      </div>
      <div className="mt-2 rounded-md bg-zinc-950/70 px-3 py-2">
        <div className="text-xs text-zinc-400">
          {label}
          {!detail && summary ? ` · ${summary}` : ""}
        </div>
        {detail && (
          <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-zinc-100">
            {detail}
          </pre>
        )}
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        {allow && <Button primary onClick={() => onRespond({ value: allow })}>{allow}</Button>}
        {allowSession && <Button onClick={() => onRespond({ value: allowSession })}>{allowSession}</Button>}
        {deny && <Button danger onClick={() => onRespond({ value: deny })}>{deny}</Button>}
      </div>
    </div>
  );
}

/** Small verdict chip shown on a tool card. */
export function ReviewBadge({ review }: { review: ReviewRecord }) {
  const allowed = review.decision === "allow";
  const text =
    review.mode === "agent" ? (allowed ? "自审通过" : "自审拒绝") : allowed ? "已批准" : "已拒绝";
  const Icon = allowed ? ShieldCheck : ShieldX;
  return (
    <span
      title={review.reason}
      className={`inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[11px] ${
        allowed ? "bg-emerald-500/15 text-emerald-300" : "bg-red-500/15 text-red-300"
      }`}
    >
      <Icon className="size-3" />
      {text}
    </span>
  );
}
