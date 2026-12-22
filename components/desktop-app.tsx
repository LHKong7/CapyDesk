"use client";

import {
  Bot,
  ClipboardList,
  CornerDownLeft,
  Delete,
  EllipsisVertical,
  Eye,
  EyeOff,
  Hand,
  Keyboard,
  KeyboardOff,
  Loader2,
  Maximize,
  Minimize,
  Monitor,
  Play,
  RefreshCw,
  Scaling,
  Square,
} from "lucide-react";
import {
  Fragment,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";

import { AgentOverlay, type OverlayMark, type OverlayWindow } from "@/components/agent-overlay";
import { DesktopStatusStrip, type DesktopAgentChip } from "@/components/desktop-status";
import { Popover } from "@/components/popover";
import { VncViewer, type VncKey, type VncViewerHandle, type ViewerState } from "@/components/vnc-viewer";
import {
  RESOLUTION_PRESETS,
  type DesktopAction,
  type DesktopErrorBody,
  type DesktopInfo,
} from "@/lib/desktop/types";

const STATUS_POLL_MS = 4000;
const MAX_AUTO_RECONNECTS = 3;
const VNC_PATH = "/websockify";

type Pending = Extract<DesktopAction, "start" | "stop"> | null;

/** What the desktop pane needs to know about the agents working on it. */
export interface DesktopAgentProps {
  /** Some agent is working on the desktop right now. */
  active: boolean;
  /** The user took over the desktop; its agents are paused. */
  userControl: boolean;
  /** The agent acting on the desktop right now, if any. */
  actingName?: string;
  /** Each agent's current step, drawn where it acts. */
  marks: OverlayMark[];
  /** Windows with the agents they belong to. */
  windows: OverlayWindow[];
  /** The agents working on the desktop, for the status strip. */
  chips: DesktopAgentChip[];
  onSelectAgent: (id: string) => void;
  onTakeOver: () => void;
  onHandBack: () => void;
}

/** The shared desktop; agents with a dedicated desktop use their own id. */
const SHARED_DESKTOP = "main";

async function fetchStatus(desktopId: string): Promise<DesktopInfo> {
  const query = desktopId === SHARED_DESKTOP ? "" : `?desktop=${encodeURIComponent(desktopId)}`;
  const res = await fetch(`/api/desktop${query}`, { cache: "no-store" });
  if (!res.ok) throw new Error(`读取桌面状态失败 (${res.status})`);
  return res.json();
}

async function postAction(desktopId: string, action: DesktopAction, resolution?: string): Promise<DesktopInfo> {
  const res = await fetch("/api/desktop", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, resolution, ...(desktopId === SHARED_DESKTOP ? {} : { desktop: desktopId }) }),
  });
  const body = await res.json();
  if (!res.ok) {
    const { error, hint } = body as DesktopErrorBody;
    throw Object.assign(new Error(error), { hint });
  }
  return body as DesktopInfo;
}

function subscribeFullscreen(callback: () => void) {
  document.addEventListener("fullscreenchange", callback);
  return () => document.removeEventListener("fullscreenchange", callback);
}

export function DesktopApp({
  desktopId = SHARED_DESKTOP,
  tabs,
  agent,
}: {
  /** Which desktop to show: "main" (shared) or an agent's dedicated one. Remount when it changes. */
  desktopId?: string;
  /** Desktop tabs shown above the toolbar when there is more than one desktop. */
  tabs?: ReactNode;
  agent?: DesktopAgentProps;
}) {
  const [desktop, setDesktop] = useState<DesktopInfo | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending>(null);
  const [actionError, setActionError] = useState<{ message: string; hint?: string } | null>(null);
  const [resolution, setResolution] = useState<string>("");

  const [viewer, setViewer] = useState<ViewerState>({ kind: "connecting" });
  const [connectKey, setConnectKey] = useState(0);
  const [scale, setScale] = useState<"fit" | "actual">("fit");
  const [viewOnly, setViewOnly] = useState(false);
  const [clipboardOpen, setClipboardOpen] = useState(false);
  const [clipboardText, setClipboardText] = useState("");
  const [typing, setTyping] = useState(false);
  const [password, setPassword] = useState("");

  const viewerRef = useRef<VncViewerHandle>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const reconnects = useRef(0);
  const reconnectTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(reconnectTimer.current), []);

  const isFullscreen = useSyncExternalStore(
    subscribeFullscreen,
    () => document.fullscreenElement !== null,
    () => false,
  );

  const canFullscreen = useSyncExternalStore(subscribeFullscreen, () => document.fullscreenEnabled, () => true);

  const refresh = useCallback(async () => {
    try {
      setDesktop(await fetchStatus(desktopId));
      setStatusError(null);
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : String(err));
    }
  }, [desktopId]);

  // Poll desktop status so the UI follows changes made from the CLI or the agent.
  useEffect(() => {
    const first = setTimeout(refresh, 0);
    const timer = setInterval(refresh, STATUS_POLL_MS);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [refresh]);

  // Remember display preferences per browser.
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem("capydesk:view") ?? "{}");
      const timer = setTimeout(() => {
        if (saved.scale === "fit" || saved.scale === "actual") setScale(saved.scale);
        if (typeof saved.resolution === "string") setResolution(saved.resolution);
      }, 0);
      return () => clearTimeout(timer);
    } catch {
      /* storage unavailable */
    }
  }, []);
  useEffect(() => {
    try {
      localStorage.setItem("capydesk:view", JSON.stringify({ scale, resolution }));
    } catch {
      /* storage unavailable */
    }
  }, [scale, resolution]);

  const runAction = async (action: "start" | "stop") => {
    setPending(action);
    setActionError(null);
    try {
      const next = await postAction(desktopId, action, action === "start" ? resolution || undefined : undefined);
      setDesktop(next);
      if (action === "start") {
        reconnects.current = 0;
        setConnectKey((key) => key + 1);
      }
    } catch (err) {
      const e = err as Error & { hint?: string };
      setActionError({ message: e.message, hint: e.hint });
    } finally {
      setPending(null);
    }
  };

  const handleViewerState = useCallback(
    (state: ViewerState) => {
      setViewer(state);
      if (state.kind === "connected") {
        reconnects.current = 0;
      } else if (state.kind === "disconnected" && state.retryable) {
        // Unexpected drop: retry a few times with backoff while the desktop is up.
        refresh();
        if (reconnects.current < MAX_AUTO_RECONNECTS) {
          const delay = 1000 * 2 ** reconnects.current;
          reconnects.current += 1;
          reconnectTimer.current = setTimeout(() => setConnectKey((key) => key + 1), delay);
        }
      }
    },
    [refresh],
  );

  const reconnect = () => {
    clearTimeout(reconnectTimer.current);
    reconnects.current = 0;
    setConnectKey((key) => key + 1);
  };

  const toggleFullscreen = () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else shellRef.current?.requestFullscreen();
  };

  const running = desktop?.running ?? false;
  const connected = running && viewer.kind === "connected";
  // While the agent works, the view is read-only unless the user takes over.
  const agentDriving = Boolean(agent?.active && !agent.userControl);
  const effectiveViewOnly = viewOnly || agentDriving;

  const controls: DesktopControl[] = [
    {
      id: "scale",
      label: scale === "fit" ? "适应窗口" : "实际大小",
      action: scale === "fit" ? "按实际大小显示（拖动移动画面）" : "缩放到适应屏幕",
      icon: <Scaling className="size-4" />,
      onClick: () => setScale(scale === "fit" ? "actual" : "fit"),
      pressed: scale === "actual",
      disabled: !connected,
    },
    {
      id: "view-only",
      label: viewOnly ? "仅查看" : "可操作",
      action: viewOnly ? "允许操作桌面" : "只看不操作",
      icon: viewOnly ? <EyeOff className="size-4" /> : <Eye className="size-4" />,
      onClick: () => setViewOnly(!viewOnly),
      pressed: viewOnly,
      disabled: !connected,
    },
    {
      id: "clipboard",
      label: "剪贴板",
      action: "剪贴板",
      icon: <ClipboardList className="size-4" />,
      onClick: () => setClipboardOpen(!clipboardOpen),
      pressed: clipboardOpen,
      disabled: !connected,
    },
    {
      id: "ctrl-alt-del",
      label: "Ctrl+Alt+Del",
      action: "发送 Ctrl+Alt+Del",
      icon: <Keyboard className="size-4" />,
      onClick: () => viewerRef.current?.sendCtrlAltDel(),
      disabled: !connected || effectiveViewOnly,
    },
    // Not on iPhones: Safari there has it only for videos.
    ...(canFullscreen ? [{
      id: "fullscreen",
      label: isFullscreen ? "退出全屏" : "全屏",
      action: isFullscreen ? "退出全屏" : "全屏",
      icon: isFullscreen ? <Minimize className="size-4" /> : <Maximize className="size-4" />,
      onClick: toggleFullscreen,
    }] : []),
    {
      id: "stop",
      label: "关闭桌面",
      action: "关闭桌面",
      icon: pending === "stop" ? <Loader2 className="size-4 animate-spin" /> : <Square className="size-4" />,
      onClick: () => void runAction("stop"),
      disabled: pending !== null || agent?.active,
      tone: "danger" as const,
    },
  ];

  return (
    <div ref={shellRef} className="flex h-full flex-col bg-zinc-950 text-zinc-100">
      {tabs}
      <header className="relative z-20 flex min-h-12 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-white/10 bg-zinc-900/80 px-2 py-1 backdrop-blur">
        <div className="flex min-w-0 max-w-full items-center gap-2">
          <Monitor className="ml-1 size-4 shrink-0 text-sky-400" aria-hidden />
          <StatusPill desktop={desktop} pending={pending} viewer={viewer} />
        </div>

        <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-1">
          {/* Phones have these over the desktop only (below). */}
          {running && agent && connected && (
            agent.userControl ? (
              <AgentButton tone="amber" onClick={agent.onHandBack} className="phone:hidden">
                <Bot className="size-3.5" /> 交还给 Agent
              </AgentButton>
            ) : agent.active ? (
              <AgentButton tone="sky" onClick={agent.onTakeOver} className="phone:hidden">
                <Hand className="size-3.5" /> 接管
              </AgentButton>
            ) : null
          )}
          {running && (
            <>
              {/* No hardware keyboard: a field to type into the desktop with. */}
              <ToolbarButton label="键盘" pressed={typing} onClick={() => setTyping(!typing)} disabled={!connected || effectiveViewOnly} className="pointer-fine:hidden">
                {typing ? <KeyboardOff className="size-4" /> : <Keyboard className="size-4" />}
              </ToolbarButton>
              <DesktopControls controls={controls} />
            </>
          )}
        </div>

        {clipboardOpen && connected && (
          <ClipboardPanel
            text={clipboardText}
            onChange={setClipboardText}
            onSend={() => {
              viewerRef.current?.pasteText(clipboardText);
              viewerRef.current?.focus();
            }}
            onClose={() => setClipboardOpen(false)}
          />
        )}
      </header>

      <main ref={mainRef} className="relative min-h-0 flex-1">
        {running && (
          <VncViewer
            ref={viewerRef}
            path={desktopId === SHARED_DESKTOP ? VNC_PATH : `${VNC_PATH}?desktop=${encodeURIComponent(desktopId)}`}
            connectKey={connectKey}
            scale={scale}
            viewOnly={effectiveViewOnly}
            onStateChange={handleViewerState}
            onClipboard={setClipboardText}
          />
        )}

        {connected && agent && desktop?.width && desktop.height && (
          <AgentOverlay
            marks={agent.marks}
            windows={agent.windows}
            desktopWidth={desktop.width}
            desktopHeight={desktop.height}
            containerRef={mainRef}
          />
        )}

        {connected && agent && !agent.userControl && (
          <DesktopStatusStrip agents={agent.chips} onSelect={agent.onSelectAgent} />
        )}

        {connected && agent && (agentDriving || agent.userControl) && (
          <div
            className={`pointer-events-none absolute inset-0 z-[6] ring-2 ring-inset ${
              agent.userControl ? "ring-amber-400/70" : "ring-sky-400/60"
            }`}
          >
            <div className="absolute left-1/2 top-3 -translate-x-1/2">
              {agent.userControl ? (
                <Badge tone="amber">
                  <Hand className="size-3.5" /> 你正在控制桌面
                  <button
                    type="button"
                    onClick={agent.onHandBack}
                    className="pointer-events-auto ml-1 rounded-full bg-amber-400 px-2 py-0.5 text-xs pointer-coarse:px-3.5 font-medium text-zinc-950 hover:bg-amber-300"
                  >
                    交还给 Agent
                  </button>
                </Badge>
              ) : (
                <Badge tone="sky">
                  <Bot className="size-3.5 animate-pulse" /> {agent.actingName ?? "Agent"} 正在操作桌面
                  <button
                    type="button"
                    onClick={agent.onTakeOver}
                    className="pointer-events-auto ml-1 rounded-full bg-sky-400 px-2 py-0.5 text-xs pointer-coarse:px-3.5 font-medium text-zinc-950 hover:bg-sky-300"
                  >
                    接管
                  </button>
                </Badge>
              )}
            </div>
          </div>
        )}

        {desktop === null && !statusError && (
          <Overlay>
            <Loader2 className="size-6 animate-spin text-zinc-400" />
          </Overlay>
        )}

        {statusError && desktop === null && (
          <Overlay>
            <Card title="无法连接 CapyDesk 服务" icon={<RefreshCw className="size-5" />}>
              <p className="text-sm text-zinc-400">{statusError}</p>
            </Card>
          </Overlay>
        )}

        {desktop && !running && (
          <Overlay>
            <Card title="桌面未运行" icon={<Monitor className="size-5" />}>
              <p className="text-sm leading-relaxed text-zinc-400">
                在这台机器上启动一个无头 Ubuntu 桌面。它完全由 CPU 渲染（Xvfb + Xfce），并通过 VNC
                显示在这里。给 Agent 发送消息时也会自动启动。
              </p>
              <label className="mt-5 block text-xs font-medium uppercase tracking-wide text-zinc-500">
                分辨率
              </label>
              <select
                value={resolution}
                onChange={(e) => setResolution(e.target.value)}
                disabled={pending !== null}
                className="mt-1.5 w-full rounded-md border border-white/10 bg-zinc-950 px-3 py-2 text-sm outline-none focus:border-sky-500"
              >
                <option value="">服务器默认</option>
                {RESOLUTION_PRESETS.map((preset) => (
                  <option key={preset} value={preset}>
                    {preset.replace("x", " × ")}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => runAction("start")}
                disabled={pending !== null}
                className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-md bg-sky-500 px-4 py-2 text-sm font-medium text-zinc-950 transition hover:bg-sky-400 disabled:opacity-60"
              >
                {pending === "start" ? <Loader2 className="size-4 animate-spin" /> : <Play className="size-4" />}
                {pending === "start" ? "正在启动桌面…" : "启动桌面"}
              </button>
              {actionError && <ErrorBox message={actionError.message} hint={actionError.hint} />}
              <p className="mt-5 text-xs text-zinc-500">
                也可以在终端运行：{" "}
                <code className="rounded bg-white/5 px-1.5 py-0.5 font-mono text-zinc-300">
                  npm run desktop:start
                </code>
              </p>
            </Card>
          </Overlay>
        )}

        {running && viewer.kind === "connecting" && (
          <Overlay dim>
            <div className="flex items-center gap-3 text-sm text-zinc-300">
              <Loader2 className="size-5 animate-spin" /> 正在连接桌面…
            </div>
          </Overlay>
        )}

        {running && viewer.kind === "credentials" && (
          <Overlay dim>
            <Card title="需要密码" icon={<Keyboard className="size-5" />}>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  viewerRef.current?.sendPassword(password);
                  setPassword("");
                  setViewer({ kind: "connecting" });
                }}
              >
                <p className="text-sm text-zinc-400">这个桌面设置了 VNC 密码。</p>
                <input
                  type="password"
                  autoFocus
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="mt-4 w-full rounded-md border border-white/10 bg-zinc-950 px-3 py-2 text-sm outline-none focus:border-sky-500"
                  placeholder="密码"
                />
                <button
                  type="submit"
                  className="mt-3 w-full rounded-md bg-sky-500 px-4 py-2 text-sm font-medium text-zinc-950 hover:bg-sky-400"
                >
                  连接
                </button>
              </form>
            </Card>
          </Overlay>
        )}

        {running && viewer.kind === "disconnected" && (
          <Overlay dim>
            <Card title="已断开" icon={<RefreshCw className="size-5" />}>
              <p className="text-sm text-zinc-400">{viewer.reason ?? "会话已关闭。"}</p>
              <button
                type="button"
                onClick={reconnect}
                className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-md bg-sky-500 px-4 py-2 text-sm font-medium text-zinc-950 hover:bg-sky-400"
              >
                <RefreshCw className="size-4" /> 重新连接
              </button>
            </Card>
          </Overlay>
        )}

        {running && actionError && (
          <div className="absolute bottom-4 left-1/2 z-10 w-[min(32rem,calc(100%-2rem))] -translate-x-1/2">
            <ErrorBox message={actionError.message} hint={actionError.hint} />
          </div>
        )}
      </main>
      {typing && connected && !effectiveViewOnly && (
        <TypingBar onText={(text) => viewerRef.current?.typeText(text)} onKey={(key) => viewerRef.current?.pressKey(key)} />
      )}
    </div>
  );
}

interface DesktopControl {
  id: string;
  /** On the toolbar: the state as it is. */
  label: string;
  /** In the menu: what choosing it does. */
  action: string;
  icon: ReactNode;
  onClick: () => void;
  pressed?: boolean;
  disabled?: boolean;
  tone?: "danger";
}

/** What there is to do with the desktop: buttons on the toolbar, or on phones a menu. */
function DesktopControls({ controls }: { controls: DesktopControl[] }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      {controls.map((control) => (
        <Fragment key={control.id}>
          {control.tone === "danger" && <div className="mx-1 h-6 w-px bg-white/10 phone:hidden" />}
          <ToolbarButton label={control.label} pressed={control.pressed} onClick={control.onClick} disabled={control.disabled} tone={control.tone} className="phone:hidden">
            {control.icon}
          </ToolbarButton>
        </Fragment>
      ))}
      <div className="relative wide:hidden">
        <ToolbarButton label="桌面选项" pressed={open} onClick={() => setOpen(!open)}><EllipsisVertical className="size-4" /></ToolbarButton>
        {open && (
          <Popover role="menu" title="桌面选项" onClose={() => setOpen(false)}>
            {controls.map((control) => (
              <button
                key={control.id}
                type="button"
                role="menuitem"
                disabled={control.disabled}
                onClick={() => {
                  setOpen(false);
                  control.onClick();
                }}
                className={`flex min-h-12 w-full items-center gap-3 rounded-lg px-1 text-left text-base active:bg-white/5 disabled:opacity-40 ${control.tone === "danger" ? "text-red-300" : "text-zinc-200"}`}
              >
                {control.icon}
                {control.action}
              </button>
            ))}
          </Popover>
        )}
      </div>
    </>
  );
}

const TYPING_KEYS: { key: VncKey; label: string; text: ReactNode }[] = [
  { key: "Escape", label: "Esc", text: "Esc" },
  { key: "Tab", label: "Tab", text: "Tab" },
  { key: "ArrowLeft", label: "左", text: "←" },
  { key: "ArrowUp", label: "上", text: "↑" },
  { key: "ArrowDown", label: "下", text: "↓" },
  { key: "ArrowRight", label: "右", text: "→" },
  { key: "Backspace", label: "退格", text: <Delete className="size-4" /> },
  { key: "Enter", label: "回车", text: <CornerDownLeft className="size-4" /> },
];

/**
 * Types into the desktop from a phone: the text goes there as a whole, so
 * the phone's own input methods and corrections work, and the keys a phone's
 * keyboard lacks (or keeps to itself) are buttons.
 */
function TypingBar({ onText, onKey }: { onText: (text: string) => void; onKey: (key: VncKey) => void }) {
  const [text, setText] = useState("");
  const keyClass = "flex min-w-0 flex-1 items-center justify-center rounded-md bg-white/10 text-sm text-zinc-200 active:bg-white/20 pointer-coarse:min-w-0";
  return (
    // Pressing a button leaves the focus in the field, so the phone's keyboard stays.
    <form
      className="shrink-0 space-y-1.5 border-t border-white/10 bg-zinc-900 p-2"
      onMouseDown={(event) => event.target instanceof HTMLInputElement || event.preventDefault()}
      onSubmit={(event) => {
        event.preventDefault();
        if (text) onText(text);
        else onKey("Enter");
        setText("");
      }}
    >
      <div className="flex gap-1">
        {TYPING_KEYS.map(({ key, label, text }) => (
          <button key={key} type="button" aria-label={label} onClick={() => onKey(key)} className={keyClass}>{text}</button>
        ))}
      </div>
      <div className="flex gap-2">
        <input
          autoFocus
          value={text}
          onChange={(event) => setText(event.target.value)}
          aria-label="输入到桌面"
          placeholder="输入到桌面（先点一下要输入的位置）"
          autoCapitalize="off"
          autoComplete="off"
          enterKeyHint="send"
          className="min-w-0 flex-1 rounded-md border border-white/10 bg-zinc-950 px-3 py-1.5 text-sm outline-none focus:border-sky-500"
        />
        <button type="submit" className="shrink-0 rounded-md bg-sky-500 px-3 text-sm font-medium text-zinc-950">{text ? "输入" : "回车"}</button>
      </div>
    </form>
  );
}

function StatusPill({
  desktop,
  pending,
  viewer,
}: {
  desktop: DesktopInfo | null;
  pending: Pending;
  viewer: ViewerState;
}) {
  let tone = "bg-zinc-500";
  let text = "检查中…";
  if (pending === "start") [tone, text] = ["bg-amber-400 animate-pulse", "启动中…"];
  else if (pending === "stop") [tone, text] = ["bg-amber-400 animate-pulse", "关闭中…"];
  else if (desktop && !desktop.running) [tone, text] = ["bg-zinc-500", "已关闭"];
  else if (desktop?.running) {
    const details = [`:${desktop.display}`, desktop.session, `${desktop.width}×${desktop.height}`].join(" · ");
    if (viewer.kind === "connected") {
      tone = desktop.healthy ? "bg-emerald-400" : "bg-amber-400";
      text = desktop.healthy ? details : `${details} · 会话已退出`;
    } else {
      [tone, text] = ["bg-amber-400", details];
    }
  }
  return (
    <div className="flex min-w-0 items-center gap-2 rounded-full border border-white/10 bg-white/5 px-2.5 py-1 text-xs text-zinc-300">
      <span className={`size-2 shrink-0 rounded-full ${tone}`} />
      <span className="truncate">{text}</span>
    </div>
  );
}

function AgentButton({
  tone,
  onClick,
  className,
  children,
}: {
  tone: "sky" | "amber";
  onClick: () => void;
  className: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`${className} mr-1 inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 py-1.5 text-xs font-medium ${
        tone === "amber"
          ? "bg-amber-400 text-zinc-950 hover:bg-amber-300"
          : "bg-sky-500/15 text-sky-200 hover:bg-sky-500/25"
      }`}
    >
      {children}
    </button>
  );
}

function Badge({ tone, children }: { tone: "sky" | "amber"; children: ReactNode }) {
  return (
    <div
      className={`flex items-center gap-1.5 whitespace-nowrap rounded-full border bg-zinc-950/85 py-1 pl-3 pr-1 text-xs shadow-lg backdrop-blur ${
        tone === "amber" ? "border-amber-400/40 text-amber-100" : "border-sky-400/40 text-sky-100"
      }`}
    >
      {children}
    </div>
  );
}

function ToolbarButton({
  label,
  onClick,
  disabled,
  pressed,
  tone,
  className = "",
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  pressed?: boolean;
  tone?: "danger";
  className?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={pressed}
      onClick={onClick}
      disabled={disabled}
      className={[
        "inline-flex size-8 pointer-coarse:size-9 phone:size-10 items-center justify-center rounded-md transition disabled:pointer-events-none disabled:opacity-40",
        pressed ? "bg-white/15 text-white" : "text-zinc-300 hover:bg-white/10 hover:text-white",
        tone === "danger" ? "hover:bg-red-500/20 hover:text-red-300" : "",
        className,
      ].join(" ")}
    >
      {children}
    </button>
  );
}

function ClipboardPanel({
  text,
  onChange,
  onSend,
  onClose,
}: {
  text: string;
  onChange: (text: string) => void;
  onSend: () => void;
  onClose: () => void;
}) {
  return (
    <div className="absolute right-3 top-full mt-2 w-80 max-w-[calc(100%-1.5rem)] rounded-lg border border-white/10 bg-zinc-900 p-3 shadow-2xl">
      <p className="text-xs text-zinc-400">
        在桌面里复制的文字会显示在这里。编辑后发送，即可粘贴到桌面的剪贴板。
      </p>
      <textarea
        value={text}
        onChange={(e) => onChange(e.target.value)}
        rows={5}
        className="mt-2 w-full resize-none rounded-md border border-white/10 bg-zinc-950 p-2 font-mono text-xs outline-none focus:border-sky-500"
      />
      <div className="mt-2 flex justify-end gap-2">
        <button type="button" onClick={onClose} className="rounded-md px-3 py-1.5 text-xs text-zinc-300 hover:bg-white/10">
          关闭
        </button>
        <button
          type="button"
          onClick={onSend}
          className="rounded-md bg-sky-500 px-3 py-1.5 text-xs font-medium text-zinc-950 hover:bg-sky-400"
        >
          发送到桌面
        </button>
      </div>
    </div>
  );
}

function Overlay({ children, dim }: { children: ReactNode; dim?: boolean }) {
  return (
    <div
      className={`absolute inset-0 z-10 flex items-center justify-center p-4 ${dim ? "bg-zinc-950/70 backdrop-blur-sm" : ""}`}
    >
      {children}
    </div>
  );
}

function Card({ title, icon, children }: { title: string; icon: ReactNode; children: ReactNode }) {
  return (
    <div className="w-full max-w-sm rounded-xl border border-white/10 bg-zinc-900 p-6 shadow-2xl">
      <div className="mb-3 flex items-center gap-2.5">
        <span className="flex size-9 items-center justify-center rounded-lg bg-sky-500/15 text-sky-400">
          {icon}
        </span>
        <h2 className="text-base font-semibold">{title}</h2>
      </div>
      {children}
    </div>
  );
}

function ErrorBox({ message, hint }: { message: string; hint?: string }) {
  return (
    <div className="mt-4 rounded-md border border-red-500/30 bg-red-500/10 p-3 text-left">
      <p className="whitespace-pre-wrap break-words font-mono text-xs text-red-200">{message}</p>
      {hint && <p className="mt-2 text-xs text-red-300/80">{hint}</p>}
    </div>
  );
}
