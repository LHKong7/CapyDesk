"use client";

import {
  Check,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  Copy,
  Download,
  FileText,
  Link2,
  Loader2,
  ShieldCheck,
  ShieldX,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { Button, Modal } from "@/components/agents/agent-settings";
import { Markdown } from "@/components/chat/markdown";
import type { AgentsConnection } from "@/components/use-agents";
import type { ReportTarget } from "@/lib/agent/protocol";
import {
  durationText,
  REPORT_STATUS_TEXT,
  SHARE_DAYS,
  type ReportImage,
  type ReportStep,
  type RunReportData,
  type ShareInfo,
} from "@/lib/report/report-config";
import { formatCost, formatTokens } from "@/lib/usage/usage-config";

function fromBase64(data: string): Uint8Array<ArrayBuffer> {
  const binary = atob(data);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function save(name: string, mimeType: string, data: string) {
  const url = URL.createObjectURL(new Blob([fromBase64(data)], { type: mimeType }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

const imageSrc = (image: ReportImage) => image.url ?? (image.data ? `data:${image.mimeType};base64,${image.data}` : "");

const time = (at: number) => new Date(at).toLocaleString("zh-CN", { hour12: false });

/** What one run did, step by step; export it or share it as a read-only page. */
export function RunReportDialog({ request, target, onClose }: {
  request: AgentsConnection["request"];
  target: ReportTarget;
  onClose: () => void;
}) {
  const [report, setReport] = useState<RunReportData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [shareDays, setShareDays] = useState<number>(7);
  const [shared, setShared] = useState<ShareInfo | null>(null);
  const [shares, setShares] = useState<ShareInfo[] | null>(null);
  const [copied, setCopied] = useState(false);
  const [zoom, setZoom] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    request<RunReportData>({ type: "run_report", target })
      .then((data) => !cancelled && setReport(data))
      .catch((err: Error) => !cancelled && setError(err.message));
    return () => {
      cancelled = true;
    };
  }, [request, target]);

  const act = useCallback(async (name: string, task: () => Promise<void>) => {
    setBusy(name);
    setError(null);
    try {
      await task();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  }, []);

  const exportAs = (format: "html" | "markdown") => act(format, async () => {
    const file = await request<{ name: string; mimeType: string; data: string }>({ type: "export_run_report", target, format });
    save(file.name, file.mimeType, file.data);
  });

  const share = () => act("share", async () => {
    const info = await request<ShareInfo>({ type: "share_run_report", target, days: shareDays });
    setShared(info);
    setCopied(false);
    setShares(null);
  });

  const shareUrl = (share: ShareInfo) => `${window.location.origin}/share/${share.id}`;
  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError("无法写入剪贴板，请手动复制链接。");
    }
  };

  let toolIndex = 0;
  return (
    <Modal
      wide
      title="运行报告"
      onClose={onClose}
      footer={
        <>
          {error && <span className="min-w-0 flex-1 text-xs text-red-300">{error}</span>}
          <span className="ml-auto" />
          <Button disabled={!report || busy !== null} onClick={() => void exportAs("html")}>
            {busy === "html" ? <Loader2 className="size-3.5 animate-spin" /> : <Download className="size-3.5" />} 导出 HTML
          </Button>
          <Button disabled={!report || busy !== null} onClick={() => void exportAs("markdown")}>
            {busy === "markdown" ? <Loader2 className="size-3.5 animate-spin" /> : <FileText className="size-3.5" />} 导出 Markdown
          </Button>
          <Button onClick={onClose}>关闭</Button>
        </>
      }
    >
      {!report ? (
        <div className="flex justify-center py-10">
          {error ? <span className="text-sm text-zinc-400">{error}</span> : <Loader2 className="size-5 animate-spin text-zinc-500" />}
        </div>
      ) : (
        <>
          <header className="space-y-2">
            {report.task && <div className="text-xs text-amber-200">定时任务「{report.task.name}」· {report.task.trigger}</div>}
            <h3 className="text-base font-semibold leading-snug text-zinc-100">{report.title}</h3>
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-zinc-500">
              <span>{report.agent.name}</span>
              {report.model && <span>{report.model}</span>}
              <span>{time(report.startedAt)}</span>
              <span>用时 {durationText(report.endedAt - report.startedAt)}</span>
              <span className={report.status === "done" ? "text-emerald-300" : report.status === "error" ? "text-red-300" : "text-amber-200"}>
                {REPORT_STATUS_TEXT[report.status]}
              </span>
              <span>{formatTokens(report.usage.tokens)} tokens · {formatCost(report.usage.cost)}</span>
              <span>{report.counts.tools} 次工具调用{report.counts.errors ? `，${report.counts.errors} 次失败` : ""}</span>
            </div>
          </header>

          <section className="space-y-1.5">
            <h4 className="text-xs font-medium text-zinc-400">任务</h4>
            <div className="whitespace-pre-wrap break-words rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2 text-sm text-zinc-200">
              {report.prompt || "（没有文字）"}
            </div>
            {report.attachments.length > 0 && (
              <div className="text-xs text-zinc-500">附件：{report.attachments.join("、")}</div>
            )}
          </section>

          <section className="space-y-1.5">
            <h4 className="text-xs font-medium text-zinc-400">过程</h4>
            {report.steps.length === 0 ? (
              <p className="text-xs text-zinc-500">没有中间步骤。</p>
            ) : (
              <ol className="space-y-1.5">
                {report.steps.map((step, index) => (
                  <Step key={index} step={step} index={step.kind === "tool" ? ++toolIndex : 0} onZoom={setZoom} />
                ))}
              </ol>
            )}
            {report.counts.omittedImages > 0 && <p className="text-xs text-zinc-500">另有 {report.counts.omittedImages} 张截图没有显示。</p>}
          </section>

          {report.files.length > 0 && (
            <section className="space-y-1.5">
              <h4 className="text-xs font-medium text-zinc-400">修改的文件</h4>
              <ul className="space-y-0.5 text-xs">
                {report.files.map((file) => (
                  <li key={file.path} className="flex items-center gap-2">
                    <code className="truncate text-zinc-300">{file.path}</code>
                    <span className="text-zinc-500">{file.tool}</span>
                  </li>
                ))}
              </ul>
              <p className="text-[11px] text-zinc-500">只列出文件工具写过的文件；终端命令改动的文件见文件面板的“版本”。</p>
            </section>
          )}

          <section className="space-y-1.5">
            <h4 className="text-xs font-medium text-zinc-400">结果</h4>
            {report.error && <div className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-200">{report.error}</div>}
            {report.answer ? (
              <div className="rounded-lg border border-white/10 px-3 py-2 text-sm text-zinc-200">
                <Markdown text={report.answer} />
              </div>
            ) : (
              <p className="text-xs text-zinc-500">没有文字回答。</p>
            )}
          </section>

          <section className="space-y-2 rounded-lg border border-white/10 px-3 py-3">
            <h4 className="flex items-center gap-1.5 text-xs font-medium text-zinc-300"><Link2 className="size-3.5" /> 分享只读链接</h4>
            <p className="text-xs leading-relaxed text-zinc-500">
              生成一个不用登录就能打开的页面（报告此刻的副本，含截图）。拿到链接的人都能看到，请只发给信任的人；到期后链接失效，也可以随时删除。
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <select className="rounded-md border border-white/10 bg-zinc-950 px-2 py-1 text-xs text-zinc-200" value={shareDays} onChange={(e) => setShareDays(Number(e.target.value))}>
                {SHARE_DAYS.map((days) => <option key={days} value={days}>{days} 天有效</option>)}
              </select>
              <Button disabled={busy !== null} onClick={() => void share()}>
                {busy === "share" ? <Loader2 className="size-3.5 animate-spin" /> : <Link2 className="size-3.5" />} 生成链接
              </Button>
              <button
                type="button"
                className="text-xs text-sky-300 hover:text-sky-200"
                onClick={() => void act("list", async () => setShares((await request<{ shares: ShareInfo[] }>({ type: "list_shares" })).shares))}
              >
                管理已分享的链接
              </button>
            </div>
            {shared && (
              <div className="flex items-center gap-2 rounded-md bg-white/5 px-2 py-1.5 text-xs">
                <code className="min-w-0 flex-1 truncate text-zinc-200">{shareUrl(shared)}</code>
                <button type="button" onClick={() => void copy(shareUrl(shared))} className="inline-flex items-center gap-1 text-sky-300 hover:text-sky-200">
                  {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />} {copied ? "已复制" : "复制"}
                </button>
                <span className="text-zinc-500">到 {time(shared.expiresAt)}</span>
              </div>
            )}
            {shares && (
              shares.length === 0 ? <p className="text-xs text-zinc-500">没有有效的分享链接。</p> : (
                <ul className="divide-y divide-white/5 rounded-md border border-white/10 text-xs">
                  {shares.map((item) => (
                    <li key={item.id} className="flex items-center gap-2 px-2 py-1.5">
                      <span className="min-w-0 flex-1 truncate text-zinc-300" title={item.title}>{item.agentName} · {item.title}</span>
                      <span className="shrink-0 text-zinc-500">到 {time(item.expiresAt)}</span>
                      <button type="button" aria-label="复制链接" title="复制链接" onClick={() => void copy(shareUrl(item))} className="rounded p-1 text-zinc-400 hover:bg-white/10 hover:text-white">
                        <Copy className="size-3.5" />
                      </button>
                      <button
                        type="button"
                        aria-label="删除链接"
                        title="删除链接（立即失效）"
                        onClick={() => void act("delete", async () => {
                          setShares((await request<{ shares: ShareInfo[] }>({ type: "delete_share", id: item.id })).shares);
                          if (shared?.id === item.id) setShared(null);
                        })}
                        className="rounded p-1 text-zinc-400 hover:bg-white/10 hover:text-red-300"
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                    </li>
                  ))}
                </ul>
              )
            )}
          </section>
        </>
      )}
      {zoom && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/80 p-4" onClick={() => setZoom(null)}>
          <button type="button" aria-label="关闭" className="absolute right-4 top-4 text-zinc-300 hover:text-white" onClick={() => setZoom(null)}>
            <X className="size-5" />
          </button>
          {/* eslint-disable-next-line @next/next/no-img-element -- screenshots from the media store */}
          <img src={zoom} alt="截图" className="max-h-full max-w-full rounded border border-white/10" />
        </div>
      )}
    </Modal>
  );
}

function Step({ step, index, onZoom }: { step: ReportStep; index: number; onZoom: (src: string) => void }) {
  if (step.kind === "text") {
    return (
      <li className="border-l-2 border-sky-400/40 pl-3 text-sm text-zinc-300">
        <Markdown text={step.text} />
      </li>
    );
  }
  if (step.kind === "note") return <li className="text-xs text-zinc-500">{step.text}</li>;
  if (step.kind === "message") {
    return (
      <li className="rounded-md border border-white/10 bg-white/[0.03] px-3 py-1.5 text-xs text-zinc-400">
        <span className="mr-1 text-zinc-500">{step.from === "group" ? "群消息：" : "补充："}</span>
        <span className="whitespace-pre-wrap">{step.text}</span>
      </li>
    );
  }
  const Icon = step.result === undefined ? CircleDashed : step.isError ? CircleAlert : CircleCheck;
  const tone = step.result === undefined ? "text-amber-300" : step.isError ? "text-red-300" : "text-emerald-300";
  const hasDetails = Object.keys(step.args).length > 0 || Boolean(step.result);
  return (
    <li className="rounded-md border border-white/10">
      <details className="group">
        <summary className={`flex list-none items-center gap-2 px-2.5 py-1.5 text-xs ${hasDetails ? "cursor-pointer hover:bg-white/5" : ""}`}>
          <span className="w-5 shrink-0 text-right tabular-nums text-zinc-500">{index}</span>
          <Icon className={`size-3.5 shrink-0 ${tone}`} />
          <span className="shrink-0 font-medium text-zinc-200">{step.label}</span>
          <code className="min-w-0 flex-1 truncate text-zinc-400">{step.summary}</code>
          {step.review && (step.review.decision === "allow"
            ? <ShieldCheck className="size-3.5 shrink-0 text-emerald-300" aria-label="已批准" />
            : <ShieldX className="size-3.5 shrink-0 text-red-300" aria-label="已拒绝" />)}
          {step.durationMs !== undefined && <span className="shrink-0 text-zinc-500">{durationText(step.durationMs)}</span>}
          {hasDetails && <ChevronRight className="size-3.5 shrink-0 text-zinc-500 transition group-open:rotate-90" />}
        </summary>
        {hasDetails && (
          <div className="space-y-2 border-t border-white/5 px-3 py-2">
            {Object.keys(step.args).length > 0 && (
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded bg-black/30 p-2 font-mono text-[11px] text-zinc-300">{JSON.stringify(step.args, null, 2)}</pre>
            )}
            {step.result && (
              <pre className={`max-h-60 overflow-auto whitespace-pre-wrap break-words rounded bg-black/30 p-2 font-mono text-[11px] ${step.isError ? "text-red-200" : "text-zinc-300"}`}>{step.result}</pre>
            )}
            {step.review?.reason && <p className="text-[11px] text-zinc-500">审批理由：{step.review.reason}</p>}
          </div>
        )}
      </details>
      {step.images.length > 0 && (
        <div className="flex gap-2 overflow-x-auto px-2.5 pb-2">
          {step.images.map((image, i) => {
            const src = imageSrc(image);
            return src ? (
              <button key={i} type="button" onClick={() => onZoom(src)} className="shrink-0">
                {/* eslint-disable-next-line @next/next/no-img-element -- screenshots from the media store */}
                <img src={src} alt="截图" loading="lazy" className="h-24 rounded border border-white/10 hover:border-sky-400/60" />
              </button>
            ) : null;
          })}
        </div>
      )}
    </li>
  );
}
