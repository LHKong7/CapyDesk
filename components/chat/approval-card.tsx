"use client";

import { ShieldAlert, ShieldCheck, ShieldX } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { hasSudoDeviceKey, signSudoChallenge } from "@/components/sudo-device-key";
import type { ApprovalMode, ReviewRecord, UIRequest } from "@/lib/agent/protocol";
import { validateSudoInput, type SudoChallenge } from "@/lib/agent/sudo-shared";
import { describeTool } from "@/lib/agent/tool-meta";

import { Button, type DialogResponse } from "./dialog-card";

export const APPROVAL_MODE_LABELS: Record<ApprovalMode, { label: string; description: string }> = {
  user: { label: "我来审批", description: "执行命令、修改文件、点击和输入前，先在这里征求你的同意" },
  agent: { label: "智能体自审", description: "由模型审查每个有风险的操作，明显危险或超出任务范围的会被拒绝" },
  auto: { label: "完全放行", description: "常规操作直接执行，sudo 命令仍需逐条签名批准" },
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
  if (approval.sudo || approval.toolName === "sudo") {
    return <SudoApprovalCard request={request} onRespond={onRespond} />;
  }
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

function fullSudoChallenge(request: UIRequest): SudoChallenge | undefined {
  const challenge = request.approval?.sudo;
  if (request.approval?.truncated || challenge?.version !== 1) return undefined;
  if (!Number.isFinite(challenge.expiresAt) || validateSudoInput(challenge.command, challenge.reason)) return undefined;
  if (!/^[a-z0-9-]+$/.test(challenge.agentId) || !/^[0-9a-f]{32}$/.test(challenge.hostId)) return undefined;
  if (!/^[0-9a-f]{64}$/.test(challenge.id) || request.id !== `sudo-${challenge.id}`) return undefined;
  return challenge;
}

function SudoApprovalCard({ request, onRespond }: {
  request: UIRequest;
  onRespond: (response: DialogResponse) => void;
}) {
  const challenge = fullSudoChallenge(request);
  const deadline = challenge?.expiresAt;
  const [expiredAt, setExpiredAt] = useState<number>();
  const [key, setKey] = useState<{ present: boolean; error?: string }>();
  const [check, setCheck] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const signing = useRef(false);
  const mounted = useRef(false);
  const expired = deadline !== undefined && deadline === expiredAt;
  const options = request.options;
  const allow = options?.length === 2 && options[0] === "仅允许这一次" && options[1] === "拒绝" ? options[0] : undefined;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (deadline === undefined) return;
    const timer = window.setTimeout(() => setExpiredAt(deadline), Math.max(0, deadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [deadline]);

  useEffect(() => {
    if (deadline === undefined) return;
    let cancelled = false;
    hasSudoDeviceKey().then(
      (present) => { if (!cancelled) setKey({ present }); },
      (error: Error) => { if (!cancelled) setKey({ present: false, error: error.message }); },
    );
    return () => { cancelled = true; };
  }, [check, deadline]);

  const approve = async () => {
    if (!allow || !challenge || !key?.present || expired || signing.current) return;
    signing.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const sudoSignature = await signSudoChallenge(challenge);
      if (mounted.current) onRespond({ value: allow, sudoSignature });
    } catch (error) {
      if (mounted.current) setError((error as Error).message);
    } finally {
      signing.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <div className="rounded-lg border border-amber-400/40 bg-amber-400/10 p-3 text-sm">
      <div className="flex items-center gap-2 font-medium text-amber-100">
        <ShieldAlert className="size-4 shrink-0" />
        以 root 身份执行 sudo 命令
      </div>
      {challenge ? (
        <>
          <p className="mt-2 text-xs text-amber-100">命令从服务器的 <code>/</code> 运行，不受工作区限制，输出会交给模型。签名只确认命令文本，引用的脚本或下载内容可能变化。</p>
          <dl className="mt-2 space-y-2 rounded-md bg-zinc-950/70 px-3 py-2 text-xs">
            <div>
              <dt className="text-zinc-400">Agent</dt>
              <dd className="wrap-anywhere text-zinc-100"><code>{challenge.agentId}</code></dd>
            </div>
            <div>
              <dt className="text-zinc-400">目标服务器标识</dt>
              <dd className="wrap-anywhere text-zinc-100"><code>{challenge.hostId}</code></dd>
            </div>
            <div>
              <dt className="text-zinc-400">申请原因</dt>
              <dd className="whitespace-pre-wrap wrap-anywhere text-zinc-100">{challenge.reason}</dd>
            </div>
            <div>
              <dt className="text-zinc-400">完整命令</dt>
              <dd>
                <pre dir="ltr" tabIndex={0} className="max-h-64 overflow-auto whitespace-pre-wrap wrap-anywhere font-mono text-zinc-100 [font-variant-ligatures:none] [unicode-bidi:bidi-override]">
                  {challenge.command}
                </pre>
              </dd>
            </div>
          </dl>
        </>
      ) : <p className="mt-2 text-xs text-amber-200">此请求有不完整或无法安全显示的内容，无法签名。</p>}
      {expired && <p className="mt-2 text-xs text-amber-200">此 sudo 审批已过期，请让 Agent 重新申请。</p>}
      {challenge && !key && !expired && <p role="status" className="mt-2 text-xs text-zinc-400">正在检查设备密钥…</p>}
      {challenge && key?.present === false && (
        <p className="mt-2 text-xs text-amber-200">{key.error ?? "此浏览器没有 sudo 设备密钥。请在 Agent 设置的 sudo 一栏生成密钥，并请管理员登记公钥。"}</p>
      )}
      {error && <p role="alert" className="mt-2 text-xs text-red-300">{error}</p>}
      <div className="mt-3 flex flex-wrap gap-2">
        {challenge && allow && key?.present && !expired && <Button primary disabled={busy} onClick={() => void approve()}>{busy ? "签名中…" : "签名并批准一次"}</Button>}
        {challenge && key?.present === false && !expired && <Button onClick={() => setCheck((value) => value + 1)}>检查设备密钥</Button>}
        <Button danger disabled={busy} onClick={() => onRespond(options?.includes("拒绝") ? { value: "拒绝" } : { cancelled: true })}>拒绝</Button>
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
