"use client";

import {
  ClipboardList,
  Eye,
  EyeOff,
  Keyboard,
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
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";

import { VncViewer, type VncViewerHandle, type ViewerState } from "@/components/vnc-viewer";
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

async function fetchStatus(): Promise<DesktopInfo> {
  const res = await fetch("/api/desktop", { cache: "no-store" });
  if (!res.ok) throw new Error(`Status request failed (${res.status})`);
  return res.json();
}

async function postAction(action: DesktopAction, resolution?: string): Promise<DesktopInfo> {
  const res = await fetch("/api/desktop", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, resolution }),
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

export function DesktopApp() {
  const [desktop, setDesktop] = useState<DesktopInfo | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending>(null);
  const [actionError, setActionError] = useState<{ message: string; hint?: string } | null>(null);
  const [resolution, setResolution] = useState<string>("1920x1080");

  const [viewer, setViewer] = useState<ViewerState>({ kind: "connecting" });
  const [connectKey, setConnectKey] = useState(0);
  const [scale, setScale] = useState<"fit" | "actual">("fit");
  const [viewOnly, setViewOnly] = useState(false);
  const [clipboardOpen, setClipboardOpen] = useState(false);
  const [clipboardText, setClipboardText] = useState("");
  const [password, setPassword] = useState("");

  const viewerRef = useRef<VncViewerHandle>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const reconnects = useRef(0);
  const reconnectTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(reconnectTimer.current), []);

  const isFullscreen = useSyncExternalStore(
    subscribeFullscreen,
    () => document.fullscreenElement !== null,
    () => false,
  );

  const refresh = useCallback(async () => {
    try {
      setDesktop(await fetchStatus());
      setStatusError(null);
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  // Poll desktop status so the UI follows changes made from the CLI too.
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
      const saved = JSON.parse(localStorage.getItem("anywhere:view") ?? "{}");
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
      localStorage.setItem("anywhere:view", JSON.stringify({ scale, resolution }));
    } catch {
      /* storage unavailable */
    }
  }, [scale, resolution]);

  const runAction = async (action: "start" | "stop") => {
    setPending(action);
    setActionError(null);
    try {
      const next = await postAction(action, action === "start" ? resolution : undefined);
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

  return (
    <div ref={shellRef} className="flex h-dvh flex-col bg-zinc-950 text-zinc-100">
      <header className="relative z-20 flex h-12 shrink-0 items-center gap-3 border-b border-white/10 bg-zinc-900/80 px-3 backdrop-blur">
        <div className="flex items-center gap-2">
          <Monitor className="size-5 text-sky-400" aria-hidden />
          <span className="font-semibold tracking-tight">anywhere</span>
        </div>
        <StatusPill desktop={desktop} pending={pending} viewer={viewer} />

        <div className="ml-auto flex items-center gap-1">
          {running && (
            <>
              <ToolbarButton
                label={scale === "fit" ? "Fit to window" : "Actual size"}
                pressed={scale === "actual"}
                onClick={() => setScale(scale === "fit" ? "actual" : "fit")}
                disabled={!connected}
              >
                <Scaling className="size-4" />
              </ToolbarButton>
              <ToolbarButton
                label={viewOnly ? "View only" : "Interactive"}
                pressed={viewOnly}
                onClick={() => setViewOnly(!viewOnly)}
                disabled={!connected}
              >
                {viewOnly ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
              </ToolbarButton>
              <ToolbarButton
                label="Clipboard"
                pressed={clipboardOpen}
                onClick={() => setClipboardOpen(!clipboardOpen)}
                disabled={!connected}
              >
                <ClipboardList className="size-4" />
              </ToolbarButton>
              <ToolbarButton
                label="Ctrl+Alt+Del"
                onClick={() => viewerRef.current?.sendCtrlAltDel()}
                disabled={!connected || viewOnly}
              >
                <Keyboard className="size-4" />
              </ToolbarButton>
              <ToolbarButton
                label={isFullscreen ? "Exit full screen" : "Full screen"}
                onClick={toggleFullscreen}
              >
                {isFullscreen ? <Minimize className="size-4" /> : <Maximize className="size-4" />}
              </ToolbarButton>
              <div className="mx-1 h-6 w-px bg-white/10" />
              <ToolbarButton
                label="Stop desktop"
                onClick={() => runAction("stop")}
                disabled={pending !== null}
                tone="danger"
              >
                {pending === "stop" ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <Square className="size-4" />
                )}
              </ToolbarButton>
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

      <main className="relative min-h-0 flex-1">
        {running && (
          <VncViewer
            ref={viewerRef}
            path={VNC_PATH}
            connectKey={connectKey}
            scale={scale}
            viewOnly={viewOnly}
            onStateChange={handleViewerState}
            onClipboard={setClipboardText}
          />
        )}

        {desktop === null && !statusError && (
          <Overlay>
            <Loader2 className="size-6 animate-spin text-zinc-400" />
          </Overlay>
        )}

        {statusError && desktop === null && (
          <Overlay>
            <Card title="Can't reach the anywhere server" icon={<RefreshCw className="size-5" />}>
              <p className="text-sm text-zinc-400">{statusError}</p>
            </Card>
          </Overlay>
        )}

        {desktop && !running && (
          <Overlay>
            <Card title="The desktop is not running" icon={<Monitor className="size-5" />}>
              <p className="text-sm leading-relaxed text-zinc-400">
                Start a headless Ubuntu desktop on this machine. It is rendered entirely on the
                CPU (Xvfb + Xfce) and streamed to this page over VNC.
              </p>
              <label className="mt-5 block text-xs font-medium uppercase tracking-wide text-zinc-500">
                Resolution
              </label>
              <select
                value={resolution}
                onChange={(e) => setResolution(e.target.value)}
                disabled={pending !== null}
                className="mt-1.5 w-full rounded-md border border-white/10 bg-zinc-950 px-3 py-2 text-sm outline-none focus:border-sky-500"
              >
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
                {pending === "start" ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <Play className="size-4" />
                )}
                {pending === "start" ? "Starting desktop…" : "Start desktop"}
              </button>
              {actionError && <ErrorBox message={actionError.message} hint={actionError.hint} />}
              <p className="mt-5 text-xs text-zinc-500">
                From a terminal:{" "}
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
              <Loader2 className="size-5 animate-spin" /> Connecting to the desktop…
            </div>
          </Overlay>
        )}

        {running && viewer.kind === "credentials" && (
          <Overlay dim>
            <Card title="Password required" icon={<Keyboard className="size-5" />}>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  viewerRef.current?.sendPassword(password);
                  setPassword("");
                  setViewer({ kind: "connecting" });
                }}
              >
                <p className="text-sm text-zinc-400">This desktop is protected by a VNC password.</p>
                <input
                  type="password"
                  autoFocus
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="mt-4 w-full rounded-md border border-white/10 bg-zinc-950 px-3 py-2 text-sm outline-none focus:border-sky-500"
                  placeholder="Password"
                />
                <button
                  type="submit"
                  className="mt-3 w-full rounded-md bg-sky-500 px-4 py-2 text-sm font-medium text-zinc-950 hover:bg-sky-400"
                >
                  Connect
                </button>
              </form>
            </Card>
          </Overlay>
        )}

        {running && viewer.kind === "disconnected" && (
          <Overlay dim>
            <Card title="Disconnected" icon={<RefreshCw className="size-5" />}>
              <p className="text-sm text-zinc-400">
                {viewer.reason ?? "The session was closed."}
              </p>
              <button
                type="button"
                onClick={reconnect}
                className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-md bg-sky-500 px-4 py-2 text-sm font-medium text-zinc-950 hover:bg-sky-400"
              >
                <RefreshCw className="size-4" /> Reconnect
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
    </div>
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
  let text = "Checking…";
  if (pending === "start") [tone, text] = ["bg-amber-400 animate-pulse", "Starting…"];
  else if (pending === "stop") [tone, text] = ["bg-amber-400 animate-pulse", "Stopping…"];
  else if (desktop && !desktop.running) [tone, text] = ["bg-zinc-500", "Stopped"];
  else if (desktop?.running) {
    const details = [
      `:${desktop.display}`,
      desktop.session,
      `${desktop.width}×${desktop.height}`,
    ].join(" · ");
    if (viewer.kind === "connected") {
      tone = desktop.healthy ? "bg-emerald-400" : "bg-amber-400";
      text = desktop.healthy ? details : `${details} · session exited`;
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

function ToolbarButton({
  label,
  onClick,
  disabled,
  pressed,
  tone,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  pressed?: boolean;
  tone?: "danger";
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
        "inline-flex size-8 items-center justify-center rounded-md transition disabled:pointer-events-none disabled:opacity-40",
        pressed ? "bg-white/15 text-white" : "text-zinc-300 hover:bg-white/10 hover:text-white",
        tone === "danger" ? "hover:bg-red-500/20 hover:text-red-300" : "",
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
    <div className="absolute right-3 top-full mt-2 w-80 rounded-lg border border-white/10 bg-zinc-900 p-3 shadow-2xl">
      <p className="text-xs text-zinc-400">
        Text copied inside the desktop shows up here. Edit it and send it to paste into the
        desktop clipboard.
      </p>
      <textarea
        value={text}
        onChange={(e) => onChange(e.target.value)}
        rows={5}
        className="mt-2 w-full resize-none rounded-md border border-white/10 bg-zinc-950 p-2 font-mono text-xs outline-none focus:border-sky-500"
      />
      <div className="mt-2 flex justify-end gap-2">
        <button
          type="button"
          onClick={onClose}
          className="rounded-md px-3 py-1.5 text-xs text-zinc-300 hover:bg-white/10"
        >
          Close
        </button>
        <button
          type="button"
          onClick={onSend}
          className="rounded-md bg-sky-500 px-3 py-1.5 text-xs font-medium text-zinc-950 hover:bg-sky-400"
        >
          Send to desktop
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
