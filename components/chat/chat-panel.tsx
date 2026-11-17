"use client";

import {
  KeyRound,
  Loader2,
  Monitor,
  RotateCcw,
  SquarePen,
  TriangleAlert,
  X,
} from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import type { AgentConnection } from "@/components/use-agent";
import type { AgentStatus, ModelRef } from "@/lib/agent/protocol";

import { ApiKeyForm } from "./api-key-form";
import { Composer } from "./composer";
import { DialogCard } from "./dialog-card";
import { MessageList } from "./message-list";

const EXAMPLES = [
  "打开一个终端，查看这台电脑的系统信息和磁盘空间",
  "在桌面上新建一个文本文件，写一首关于远方的短诗",
  "整理一下主目录，告诉我哪些文件夹最大",
];

export function ChatPanel({
  agent,
  onShowDesktop,
  extraHeader,
  renderRequest,
  renderReview,
}: {
  agent: AgentConnection;
  /** Mobile only: switch to the desktop view. */
  onShowDesktop?: () => void;
  extraHeader?: ReactNode;
  /** Custom rendering for some dialogs (e.g. approvals); return null to use the default. */
  renderRequest?: Parameters<typeof MessageListFooter>[0]["renderRequest"];
  renderReview?: Parameters<typeof MessageList>[0]["renderReview"];
}) {
  const { state, connected, send } = agent;
  const [showKeys, setShowKeys] = useState(false);
  const [savingKey, setSavingKey] = useState(false);

  const status: AgentStatus | "offline" = !connected ? "offline" : (state?.status ?? "starting");
  const running = status === "running";
  const needsKey = state !== null && !state.model && (status === "idle" || status === "error");

  // A restart after saving a key ends the "saving" state.
  useEffect(() => {
    if (savingKey && (status === "idle" || status === "error")) {
      const timer = setTimeout(() => setSavingKey(false), 0);
      return () => clearTimeout(timer);
    }
  }, [savingKey, status]);

  const saveKey = (provider: string, key: string) => {
    if (send({ type: "set_api_key", provider, key })) {
      setSavingKey(true);
      setShowKeys(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-zinc-950">
      <header className="relative flex h-12 shrink-0 items-center gap-2 border-b border-white/10 bg-zinc-900/80 px-3">
        <span className="font-semibold tracking-tight">anywhere</span>
        <AgentStatusPill status={status} />
        <div className="ml-auto flex items-center gap-0.5">
          {extraHeader}
          <IconButton title="API Key" onClick={() => setShowKeys(!showKeys)} pressed={showKeys}>
            <KeyRound className="size-4" />
          </IconButton>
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
          <div className="absolute right-3 top-full z-30 mt-2 w-80 rounded-lg border border-white/10 bg-zinc-900 p-4 shadow-2xl">
            <ApiKeyForm configured={state.configuredProviders} busy={savingKey} onSave={saveKey} />
          </div>
        )}
      </header>

      {state && state.models.length > 0 && (
        <ModelBar
          model={state.model}
          models={state.models}
          disabled={running}
          onChange={(m) => send({ type: "set_model", provider: m.provider, id: m.id })}
        />
      )}

      <Notices agent={agent} />

      {!state ? (
        <div className="flex flex-1 items-center justify-center">
          <Loader2 className="size-5 animate-spin text-zinc-500" />
        </div>
      ) : (
        <MessageList
          transcript={state.transcript}
          running={running}
          reviews={state.reviews}
          renderReview={renderReview}
          empty={
            needsKey ? (
              <div className="mx-auto max-w-sm rounded-xl border border-white/10 bg-zinc-900 p-5">
                <ApiKeyForm configured={state.configuredProviders} busy={savingKey} onSave={saveKey} />
              </div>
            ) : (
              <Welcome
                disabled={status !== "idle"}
                onPick={(text) => send({ type: "prompt", text })}
              />
            )
          }
          footer={
            <MessageListFooter
              agent={agent}
              renderRequest={renderRequest}
              onRestart={() => send({ type: "restart" })}
            />
          }
        />
      )}

      <Composer
        running={running}
        disabled={!state || !connected || status === "starting" || needsKey || state.userControl}
        queue={state?.queue ?? { steering: [], followUp: [] }}
        onAbort={() => send({ type: "abort" })}
        onSend={(text, images, behavior) =>
          send({ type: "prompt", text, images: images.length ? images : undefined, behavior })
        }
      />
    </div>
  );
}

function MessageListFooter({
  agent,
  renderRequest,
  onRestart,
}: {
  agent: AgentConnection;
  renderRequest?: (
    request: NonNullable<AgentConnection["state"]>["pendingRequests"][number],
    respond: (response: { value?: string; confirmed?: boolean; cancelled?: boolean }) => void,
  ) => ReactNode | null;
  onRestart: () => void;
}) {
  const state = agent.state!;
  return (
    <>
      {state.pendingRequests.map((request) => {
        const respond = (response: { value?: string; confirmed?: boolean; cancelled?: boolean }) =>
          agent.send({ type: "ui_response", id: request.id, ...response });
        return (
          <div key={request.id}>
            {renderRequest?.(request, respond) ?? <DialogCard request={request} onRespond={respond} />}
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

function ModelBar({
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
    <div className="flex items-center gap-2 border-b border-white/10 px-3 py-1.5 text-xs">
      <span className="text-zinc-500">模型</span>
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
    </div>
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

function Welcome({ onPick, disabled }: { onPick: (text: string) => void; disabled: boolean }) {
  return (
    <div className="mx-auto max-w-sm pt-10 text-center">
      <h2 className="text-lg font-semibold text-zinc-100">想让 Agent 做什么？</h2>
      <p className="mt-2 text-sm leading-relaxed text-zinc-400">
        Agent 会在右边的 Ubuntu 桌面上完成任务：在终端里运行命令、打开应用、点击和输入。你可以随时插话、停止或接管桌面。
      </p>
      <div className="mt-6 space-y-2 text-left">
        {EXAMPLES.map((example) => (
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

const STATUS_TEXT: Record<AgentStatus | "offline", [string, string]> = {
  offline: ["未连接", "bg-zinc-500"],
  stopped: ["未启动", "bg-zinc-500"],
  starting: ["启动中", "bg-amber-400 animate-pulse"],
  idle: ["空闲", "bg-emerald-400"],
  running: ["工作中", "bg-sky-400 animate-pulse"],
  error: ["出错", "bg-red-400"],
};

function AgentStatusPill({ status }: { status: AgentStatus | "offline" }) {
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
