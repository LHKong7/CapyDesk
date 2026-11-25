"use client";

import {
  History,
  KeyRound,
  Loader2,
  Monitor,
  RotateCcw,
  SquarePen,
  TriangleAlert,
  X,
} from "lucide-react";
import Image from "next/image";
import { useEffect, useMemo, useState, type ReactNode } from "react";

import type { AgentConnection } from "@/components/use-agents";
import { LaterChanges } from "@/components/files/later-changes";
import { APPROVAL_MODES, type AgentStatus, type ApprovalMode, type ModelRef, type AgentSnapshot, type LaterChange } from "@/lib/agent/protocol";
import type { CustomProviderInput } from "@/lib/agent/providers";

import { ApiKeyForm } from "./api-key-form";
import type { UploadFiles } from "./attachments";
import type { ProviderAccess } from "./provider-settings";
import { APPROVAL_MODE_LABELS, ApprovalCard, ReviewBadge } from "./approval-card";
import { Composer } from "./composer";
import { DialogCard } from "./dialog-card";
import { MessageList } from "./message-list";

const TERMINAL_EXAMPLES = [
  "查看这台电脑的系统信息和磁盘空间",
  "在工作目录里新建一个 README.md，介绍这个目录里有什么",
  "找出主目录里占用空间最大的几个文件夹",
];

const EXAMPLES = [
  "打开一个终端，查看这台电脑的系统信息和磁盘空间",
  "在桌面上新建一个文本文件，写一首关于远方的短诗",
  "整理一下主目录，告诉我哪些文件夹最大",
];

export function ChatPanel({
  agent,
  providers,
  onShowDesktop,
  title,
  headerActions,
  onOpenSessions,
  onUndoRun,
  onCheckUndo,
  upload,
}: {
  agent: AgentConnection;
  /** Attach files to messages: uploaded into the agent's working directory (absent: images only). */
  upload?: UploadFiles;
  /** Model providers and their sign-in flows (the settings popover). */
  providers: ProviderAccess;
  /** Undo one workspace's changes of the last run ("撤销这一轮的修改"); absent: not offered. */
  onUndoRun?: (workspaceId: string, commit: string) => Promise<void>;
  /** Before undoing: files of that version changed since, by whom. */
  onCheckUndo?: (workspaceId: string, commit: string) => Promise<LaterChange[]>;
  /** Mobile only: switch to the desktop view. */
  onShowDesktop?: () => void;
  /** Shown at the start of the header instead of the product name, e.g. the agent's name. */
  title?: ReactNode;
  /** Extra header buttons, before the built-in ones. */
  headerActions?: ReactNode;
  /** Open the list of earlier conversations ("历史会话"); absent: not offered. */
  onOpenSessions?: () => void;
}) {
  const { state, connected, connection, send } = agent;
  const [showKeys, setShowKeys] = useState(false);
  // Saving a key restarts the agent: "sent" until it goes to "starting", then
  // "restarting" until it is idle (or failed) again.
  const [saving, setSaving] = useState<"no" | "sent" | "restarting">("no");

  const status: AgentStatus | "offline" | "connecting" =
    connection === "connecting" ? "connecting" : !connected ? "offline" : (state?.status ?? "starting");
  const running = status === "running";
  const needsKey = state !== null && !state.model && (status === "idle" || status === "error");
  const historyPage = agent.history.active ? agent.history.page : null;
  const historyTranscript = useMemo(
    () => historyPage && { messages: historyPage.messages, openIndex: null, tools: {} },
    [historyPage],
  );
  const hasLiveFooter = state && (state.pendingRequests.length > 0 || state.status === "error" || state.userControl);

  // Follow the restart through status changes (state adjusted during render).
  const [seen, setSeen] = useState({ status, error: agent.error });
  if (seen.status !== status || seen.error !== agent.error) {
    setSeen({ status, error: agent.error });
    if (saving === "sent" && agent.error && agent.error !== seen.error) setSaving("no"); // rejected
    else if (saving === "sent" && status === "starting") setSaving("restarting");
    else if (saving === "restarting" && (status === "idle" || status === "error")) setSaving("no");
  }
  // Never leave the spinner on if a status change was missed.
  useEffect(() => {
    if (saving === "no") return;
    const timer = setTimeout(() => setSaving("no"), 20_000);
    return () => clearTimeout(timer);
  }, [saving]);
  const savingKey = saving !== "no";
  const configurationBusy = savingKey || running || status === "starting" || !connected;

  const saveCustom = (config: CustomProviderInput) => {
    agent.clearError();
    if (send({ type: "set_custom_provider", config })) {
      setSaving("sent");
      return true;
    }
    return false;
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-zinc-950">
      <header className="relative flex h-12 shrink-0 items-center gap-2 border-b border-white/10 bg-zinc-900/80 px-3">
        {title ?? <span className="font-semibold tracking-tight">CapyDesk</span>}
        <AgentStatusPill status={status} />
        <div className="ml-auto flex items-center gap-0.5">
          {headerActions}
          <IconButton title="模型服务" onClick={() => setShowKeys(!showKeys)} pressed={showKeys}>
            <KeyRound className="size-4" />
          </IconButton>
          {onOpenSessions && (
            <IconButton title="历史会话" onClick={onOpenSessions} disabled={!state}>
              <History className="size-4" />
            </IconButton>
          )}
          <IconButton
            title="新对话"
            onClick={() => send({ type: "new_session" })}
            disabled={!state || status === "starting"}
          >
            <SquarePen className="size-4" />
          </IconButton>
          {onShowDesktop && (
            <IconButton title="查看桌面" onClick={onShowDesktop} className="md:hidden">
              <Monitor className="size-4" />
            </IconButton>
          )}
        </div>
        {showKeys && state && (
          <div className="absolute right-3 top-full z-30 mt-2 max-h-[calc(100dvh-5rem)] w-80 max-w-[calc(100vw-1.5rem)] overflow-y-auto rounded-lg border border-white/10 bg-zinc-900 p-4 shadow-2xl">
            <ApiKeyForm
              customProviders={state.customProviders ?? []}
              busy={configurationBusy}
              saving={savingKey}
              onSaveCustom={saveCustom}
              providers={providers}
            />
          </div>
        )}
      </header>

      {state && (
        <div className="flex items-center gap-3 border-b border-white/10 px-3 py-1.5 text-xs">
          {state.models.length > 0 && (
            <ModelPicker
              model={state.model}
              models={state.models}
              disabled={running}
              onChange={(m) => send({ type: "set_model", provider: m.provider, id: m.id })}
            />
          )}
          <ApprovalPicker
            mode={state.approvalMode}
            onChange={(mode) => send({ type: "set_approval_mode", mode })}
          />
        </div>
      )}

      <Notices agent={agent} />

      {!state ? (
        <div className="flex flex-1 items-center justify-center">
          <Loader2 className="size-5 animate-spin text-zinc-500" />
        </div>
      ) : (
        <MessageList
          transcript={historyTranscript ?? state.transcript}
          running={running}
          historical={Boolean(historyPage)}
          reviews={historyPage?.reviews ?? state.reviews}
          history={{
            view: agent.history,
            available: Boolean(state.history && (state.history.hasEarlier || state.transcript.messages.length)),
            connected,
            onBrowse: agent.browseHistory,
            onEarlier: agent.loadEarlierHistory,
            onNewer: agent.loadNewerHistory,
            onRetry: agent.retryHistory,
            onLatest: agent.returnToLatest,
          }}
          renderReview={(review) => <ReviewBadge review={review} />}
          empty={
            historyPage ? (
              <p className="py-8 text-center text-xs text-zinc-500">暂无可显示的历史记录。</p>
            ) : needsKey ? (
              <div className="mx-auto max-w-sm rounded-xl border border-white/10 bg-zinc-900 p-5">
                <ApiKeyForm
                  customProviders={state.customProviders ?? []}
                  busy={configurationBusy}
                  saving={savingKey}
                  onSaveCustom={saveCustom}
                  providers={providers}
                />
              </div>
            ) : (
              <Welcome
                disabled={status !== "idle"}
                hasDesktop={state.profile?.desktop?.mode !== "none"}
                onPick={(text) => send({ type: "prompt", text })}
              />
            )
          }
          footer={
            hasLiveFooter ? <MessageListFooter agent={agent} onRestart={() => send({ type: "restart" })} /> : undefined
          }
        />
      )}

      {state?.lastRun && !running && onUndoRun && <LastRunBar lastRun={state.lastRun} onUndo={onUndoRun} onCheck={onCheckUndo} />}

      <Composer
        running={running}
        disabled={!state || !connected || status === "starting" || needsKey || state.userControl}
        queue={state?.queue ?? { steering: [], followUp: [] }}
        onAbort={() => send({ type: "abort" })}
        onSend={(text, images, behavior) =>
          send({ type: "prompt", text, images: images.length ? images : undefined, behavior })
        }
        upload={upload}
      />
    </div>
  );
}

/** What the last run changed, with "撤销这一轮的修改" (each workspace's changes are one version). */
function LastRunBar({ lastRun, onUndo, onCheck }: {
  lastRun: NonNullable<AgentSnapshot["lastRun"]>;
  onUndo: (workspaceId: string, commit: string) => Promise<void>;
  onCheck?: (workspaceId: string, commit: string) => Promise<LaterChange[]>;
}) {
  const key = lastRun.changes.map((change) => change.commit).join(",");
  const [state, setState] = useState<{ key: string; busy?: boolean; done?: boolean; error?: string; later?: LaterChange[] }>({ key });
  const current: typeof state = state.key === key ? state : { key };
  const files = lastRun.changes.reduce((sum, change) => sum + change.files.length, 0);
  const undoAll = async () => {
    setState({ key, busy: true });
    try {
      for (const change of lastRun.changes) await onUndo(change.workspaceId, change.commit);
      setState({ key, done: true });
    } catch (error) {
      setState({ key, error: (error as Error).message });
    }
  };
  if (current.done) {
    return <div className="border-t border-white/10 px-3 py-1.5 text-xs text-emerald-300">已撤销这一轮的修改；在文件面板的“版本”里可以再恢复。</div>;
  }
  if (current.later) {
    return (
      <div className="border-t border-white/10 px-3 py-1.5">
        <LaterChanges later={current.later} what="这一轮" busy={current.busy} onConfirm={() => void undoAll()} onCancel={() => setState({ key })} />
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-white/10 px-3 py-1.5 text-xs text-zinc-400">
      <span className="min-w-0 truncate" title={lastRun.changes.flatMap((change) => change.files.map((file) => `${change.workspaceName} / ${file}`)).join("\n")}>
        这一轮改了 {files} 个文件（{lastRun.changes.map((change) => change.workspaceName).join("、")}）
      </span>
      <button
        type="button"
        disabled={current.busy}
        onClick={async () => {
          setState({ key, busy: true });
          try {
            // Files changed since (by others, or later runs) are undone too: ask first.
            const later: LaterChange[] = [];
            for (const change of onCheck ? lastRun.changes : []) {
              const items = await onCheck!(change.workspaceId, change.commit);
              later.push(...items.map((item) => ({ ...item, path: lastRun.changes.length > 1 ? `${change.workspaceName} / ${item.path}` : item.path })));
            }
            if (later.length) setState({ key, later });
            else await undoAll();
          } catch (error) {
            setState({ key, error: (error as Error).message });
          }
        }}
        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-sky-300 hover:bg-white/5 hover:text-sky-200 disabled:opacity-50"
      >
        <RotateCcw className="size-3" /> 撤销这一轮的修改
      </button>
      {current.error && <span className="text-red-300">{current.error}</span>}
    </div>
  );
}

function MessageListFooter({ agent, onRestart }: { agent: AgentConnection; onRestart: () => void }) {
  const state = agent.state!;
  return (
    <>
      {state.pendingRequests.map((request) => {
        const respond = (response: { value?: string; confirmed?: boolean; cancelled?: boolean }) =>
          agent.send({ type: "ui_response", id: request.id, ...response });
        return (
          <div key={request.id}>
            {request.approval ? (
              <ApprovalCard request={request} onRespond={respond} />
            ) : (
              <DialogCard request={request} onRespond={respond} />
            )}
          </div>
        );
      })}
      {state.status === "error" && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-sm">
          <div className="flex items-center gap-2 font-medium text-red-200">
            <TriangleAlert className="size-4" /> Agent 出错了
          </div>
          {state.error && (
            <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-red-200/80">
              {state.error}
            </pre>
          )}
          <button
            type="button"
            onClick={onRestart}
            className="mt-3 inline-flex items-center gap-1.5 rounded-md bg-white/10 px-3 py-1.5 text-xs text-zinc-100 hover:bg-white/15"
          >
            <RotateCcw className="size-3.5" /> 重新启动 Agent
          </button>
        </div>
      )}
      {state.userControl && (
        <div className="rounded-lg border border-amber-400/30 bg-amber-400/10 p-3 text-xs text-amber-100">
          你正在控制桌面，Agent 已暂停。完成后点击桌面上方的“交还给 Agent”。
        </div>
      )}
    </>
  );
}

function ModelPicker({
  model,
  models,
  disabled,
  onChange,
}: {
  model: ModelRef | null;
  models: ModelRef[];
  disabled: boolean;
  onChange: (model: ModelRef) => void;
}) {
  const key = (m: ModelRef) => `${m.provider}/${m.id}`;
  const providers = [...new Set(models.map((m) => m.provider))];
  return (
    <label className="flex min-w-0 flex-1 items-center gap-1.5">
      <span className="shrink-0 text-zinc-500">模型</span>
      <select
        value={model ? key(model) : ""}
        disabled={disabled}
        onChange={(e) => {
          const next = models.find((m) => key(m) === e.target.value);
          if (next) onChange(next);
        }}
        className="min-w-0 flex-1 truncate rounded border border-white/10 bg-zinc-950 px-2 py-1 text-zinc-200 outline-none focus:border-sky-500 disabled:opacity-60"
      >
        {!model && <option value="">未选择</option>}
        {providers.map((provider) => (
          <optgroup key={provider} label={provider}>
            {models
              .filter((m) => m.provider === provider)
              .map((m) => (
                <option key={key(m)} value={key(m)}>
                  {m.id}
                </option>
              ))}
          </optgroup>
        ))}
      </select>
      {model?.images === false && (
        <span title="此模型不支持图片输入，无法看到桌面截图" className="text-amber-300">
          <TriangleAlert className="size-3.5" />
        </span>
      )}
    </label>
  );
}

function ApprovalPicker({ mode, onChange }: { mode: ApprovalMode; onChange: (mode: ApprovalMode) => void }) {
  return (
    <label className="flex shrink-0 items-center gap-1.5" title={APPROVAL_MODE_LABELS[mode].description}>
      <span className="text-zinc-500">审批</span>
      <select
        value={mode}
        onChange={(e) => onChange(e.target.value as ApprovalMode)}
        className={`rounded border bg-zinc-950 px-2 py-1 outline-none focus:border-sky-500 ${
          mode === "auto" ? "border-amber-400/40 text-amber-200" : "border-white/10 text-zinc-200"
        }`}
      >
        {APPROVAL_MODES.map((m) => (
          <option key={m} value={m}>
            {APPROVAL_MODE_LABELS[m].label}
          </option>
        ))}
      </select>
    </label>
  );
}

function Notices({ agent }: { agent: AgentConnection }) {
  const notice = agent.state?.notice;
  const [dismissedAt, setDismissedAt] = useState(0);
  const [now, setNow] = useState(0);

  useEffect(() => {
    const tick = () => setNow(Date.now());
    const first = setTimeout(tick, 0);
    const timer = setInterval(tick, 1000);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, []);

  const showNotice = notice && notice.at > dismissedAt && now - notice.at < 8000;
  if (!showNotice && !agent.error) return null;
  const tone = agent.error || notice?.level === "error"
    ? "border-red-500/30 bg-red-500/10 text-red-200"
    : notice?.level === "warning"
      ? "border-amber-400/30 bg-amber-400/10 text-amber-100"
      : "border-sky-500/30 bg-sky-500/10 text-sky-100";
  return (
    <div className={`mx-3 mt-2 flex items-start gap-2 rounded-md border px-3 py-2 text-xs ${tone}`}>
      <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">
        {agent.error ?? notice?.message}
      </span>
      <button
        type="button"
        aria-label="关闭"
        onClick={() => {
          agent.clearError();
          setDismissedAt(Date.now());
        }}
      >
        <X className="size-3.5" />
      </button>
    </div>
  );
}

function Welcome({ onPick, disabled, hasDesktop }: {
  onPick: (text: string) => void;
  disabled: boolean;
  /** Agents without a desktop work only through the shell and files. */
  hasDesktop: boolean;
}) {
  return (
    <div className="mx-auto max-w-sm pt-4 text-center">
      <Image
        src="/brand/capyspark-mascot-flame.png"
        alt="CapySpark 水豚头顶一撮橙黄色火焰，抬爪打招呼"
        width={192}
        height={128}
        sizes="192px"
        className="mx-auto mb-2 h-32 w-48 object-contain"
      />
      <p className="mb-2 text-xs font-semibold tracking-wide text-amber-300">CapySpark</p>
      <h2 className="text-lg font-semibold text-zinc-100">想让 Agent 做什么？</h2>
      <p className="mt-2 text-sm leading-relaxed text-zinc-400">
        {hasDesktop
          ? "Agent 会在右边的 Ubuntu 桌面上完成任务：在终端里运行命令、打开应用、点击和输入。你可以随时插话、停止或接管桌面。"
          : "这个 Agent 没有桌面，只通过终端和文件完成任务：读写文件、运行命令，过程显示在聊天里。你可以随时插话或停止。"}
      </p>
      <div className="mt-6 space-y-2 text-left">
        {(hasDesktop ? EXAMPLES : TERMINAL_EXAMPLES).map((example) => (
          <button
            key={example}
            type="button"
            disabled={disabled}
            onClick={() => onPick(example)}
            className="w-full rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2 text-sm text-zinc-300 hover:border-sky-500/40 hover:bg-sky-500/5 disabled:opacity-50"
          >
            {example}
          </button>
        ))}
      </div>
    </div>
  );
}

export const STATUS_TEXT: Record<AgentStatus | "offline" | "connecting", [string, string]> = {
  connecting: ["连接中", "bg-amber-400 animate-pulse"],
  offline: ["未连接", "bg-red-400"],
  stopped: ["未启动", "bg-zinc-500"],
  starting: ["启动中", "bg-amber-400 animate-pulse"],
  idle: ["空闲", "bg-emerald-400"],
  running: ["工作中", "bg-sky-400 animate-pulse"],
  error: ["出错", "bg-red-400"],
};

function AgentStatusPill({ status }: { status: AgentStatus | "offline" | "connecting" }) {
  const [text, tone] = STATUS_TEXT[status];
  return (
    <span className="flex items-center gap-1.5 rounded-full border border-white/10 bg-white/5 px-2 py-0.5 text-xs text-zinc-300">
      <span className={`size-1.5 rounded-full ${tone}`} />
      {text}
    </span>
  );
}

export function IconButton({
  title,
  onClick,
  disabled,
  pressed,
  className = "",
  children,
}: {
  title: string;
  onClick: () => void;
  disabled?: boolean;
  pressed?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      aria-pressed={pressed}
      onClick={onClick}
      disabled={disabled}
      className={`inline-flex size-8 items-center justify-center rounded-md transition disabled:pointer-events-none disabled:opacity-40 ${
        pressed ? "bg-white/15 text-white" : "text-zinc-300 hover:bg-white/10 hover:text-white"
      } ${className}`}
    >
      {children}
    </button>
  );
}
