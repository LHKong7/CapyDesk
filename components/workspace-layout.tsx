"use client";

import { PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { useEffect, useId, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from "react";

import { useAppViewport } from "./use-app-viewport";

const STORAGE_KEY = "capydesk:workspace-layout";
const MIN_RAIL = 144;
const MAX_RAIL = 400;
const MIN_CHAT = 272;
const MIN_RIGHT = 320;
const DIVIDER_WIDTH = 8;
const KEYBOARD_STEP = 16;

type ResizablePane = "rail" | "chat";
type Layout = Record<ResizablePane, number> & { chatOpen: boolean };
const DEFAULT_LAYOUT: Layout = { rail: 224, chat: 420, chatOpen: true };

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

function readLayout(): Layout {
  try {
    const saved: Partial<Layout> | null = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
    return {
      rail: typeof saved?.rail === "number" && Number.isFinite(saved.rail) ? Math.round(saved.rail) : DEFAULT_LAYOUT.rail,
      chat: typeof saved?.chat === "number" && Number.isFinite(saved.chat) ? Math.round(saved.chat) : DEFAULT_LAYOUT.chat,
      chatOpen: typeof saved?.chatOpen === "boolean" ? saved.chatOpen : DEFAULT_LAYOUT.chatOpen,
    };
  } catch {
    return DEFAULT_LAYOUT;
  }
}

export function WorkspaceLayout({ mobileView, nav, rail, chat, rightTabs, right, children }: {
  /** Phones show the chat or the right pane, and switch with `nav`. */
  mobileView: "chat" | "desktop";
  nav: ReactNode;
  rail: ReactNode;
  chat: ReactNode;
  rightTabs: ReactNode;
  right: ReactNode;
  children: ReactNode;
}) {
  useAppViewport();
  const root = useRef<HTMLDivElement>(null);
  const railId = useId();
  const chatId = useId();
  const [stored, setStored] = useState<Layout | null>(null);
  const [width, setWidth] = useState(1280);
  const [preview, setPreview] = useState<{ pane: ResizablePane; width: number } | null>(null);

  useEffect(() => {
    if (!root.current) return;
    const observer = new ResizeObserver(([entry]) => {
      setWidth(Math.floor(entry.contentRect.width));
      setStored((layout) => layout ?? readLayout());
    });
    observer.observe(root.current);
    return () => observer.disconnect();
  }, []);

  const layout = stored ?? DEFAULT_LAYOUT;
  const { chatOpen } = layout;
  // Keep the right pane usable on small screens without changing saved widths.
  const leftSpace = Math.max(MIN_RAIL + MIN_CHAT, width - MIN_RIGHT - 2 * DIVIDER_WIDTH);
  const railMax = Math.min(MAX_RAIL, leftSpace - MIN_CHAT);
  const railWidth = clamp(preview?.pane === "rail" ? preview.width : layout.rail, MIN_RAIL, railMax);
  const chatMax = leftSpace - railWidth;
  const chatWidth = clamp(preview?.pane === "chat" ? preview.width : layout.chat, MIN_CHAT, chatMax);
  const toggleLabel = chatOpen ? "隐藏聊天" : "显示聊天";

  function save(patch: Partial<Layout>) {
    const next = { ...(stored ?? readLayout()), ...patch };
    setStored(next);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // The current layout remains editable if the browser blocks storage.
    }
  }

  function divider(pane: ResizablePane, id: string, label: string, value: number, min: number, max: number) {
    return (
      <WorkspaceDivider
        label={label}
        controls={id}
        value={value}
        min={min}
        max={max}
        dragging={preview?.pane === pane}
        onPreview={(width) => setPreview(width === null ? null : { pane, width })}
        onSave={(width) => save({ [pane]: width })}
        onReset={() => save({ [pane]: DEFAULT_LAYOUT[pane] })}
      />
    );
  }

  return (
    <div
      ref={root}
      className="flex h-(--app-height) overflow-hidden bg-zinc-950 text-zinc-100 phone:fixed phone:inset-x-0 phone:top-(--app-top) phone:flex-col phone:pt-[env(safe-area-inset-top)] phone:landscape:flex-row phone:landscape:pr-[env(safe-area-inset-right)] phone:landscape:pb-[env(safe-area-inset-bottom)]"
      style={{ "--chat-width": `${chatWidth}px`, "--chat-min": `${MIN_CHAT}px`, "--right-min": `${MIN_RIGHT}px` } as CSSProperties}
    >
      <div id={railId} className={`hidden h-full ${chatOpen ? "wide:block" : ""}`} style={{ width: railWidth, minWidth: MIN_RAIL }}>
        {rail}
      </div>
      {chatOpen && divider("rail", railId, "调整 Agent 列表宽度", railWidth, MIN_RAIL, railMax)}
      <aside
        id={chatId}
        aria-label="聊天"
        className={`flex-col phone:min-h-0 phone:min-w-0 phone:flex-1 wide:h-full wide:w-(--chat-width) wide:min-w-(--chat-min) ${
          mobileView === "chat" ? "phone:flex" : "phone:hidden"
        } ${chatOpen ? "wide:flex" : "wide:hidden"}`}
      >
        {chat}
      </aside>
      {chatOpen && divider("chat", chatId, "调整聊天宽度", chatWidth, MIN_CHAT, chatMax)}
      <section className={`min-w-0 flex-1 flex-col phone:min-h-0 ${mobileView === "desktop" ? "phone:flex" : "phone:hidden"} wide:flex wide:h-full wide:min-w-(--right-min)`}>
        <div className="flex h-9 shrink-0 items-center gap-1 border-b border-white/10 bg-zinc-900 px-2 phone:hidden">
          <button
            type="button"
            title={toggleLabel}
            aria-label={toggleLabel}
            aria-expanded={chatOpen}
            aria-controls={`${railId} ${chatId}`}
            onClick={() => save({ chatOpen: !chatOpen })}
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-zinc-300 hover:bg-white/10 hover:text-white"
          >
            {chatOpen ? <PanelLeftClose className="size-4" /> : <PanelLeftOpen className="size-4" />}
          </button>
          {rightTabs}
        </div>
        {right}
      </section>
      {nav}
      {children}
    </div>
  );
}

function WorkspaceDivider({ label, controls, value, min, max, dragging, onPreview, onSave, onReset }: {
  label: string;
  controls: string;
  value: number;
  min: number;
  max: number;
  dragging: boolean;
  onPreview: (width: number | null) => void;
  onSave: (width: number) => void;
  onReset: () => void;
}) {
  const drag = useRef<{ id: number; x: number; width: number } | null>(null);

  function widthAt(event: PointerEvent) {
    const start = drag.current;
    if (start?.id !== event.pointerId) return null;
    return clamp(Math.round(start.width + event.clientX - start.x), min, max);
  }

  function cancelDrag(event: PointerEvent) {
    if (drag.current?.id !== event.pointerId) return;
    drag.current = null;
    onPreview(null);
  }

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-label={label}
      aria-controls={controls}
      aria-orientation="vertical"
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      aria-valuetext={`${value} 像素`}
      title={`${label}，双击恢复默认`}
      className={`group relative hidden shrink-0 cursor-col-resize touch-none select-none place-items-center focus-visible:outline-none wide:grid ${dragging ? "bg-sky-400/10" : "hover:bg-white/5"}`}
      style={{ width: DIVIDER_WIDTH }}
      onPointerDown={(event) => {
        if (!event.isPrimary || event.button !== 0 || drag.current) return;
        event.preventDefault();
        event.currentTarget.focus({ preventScroll: true });
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, x: event.clientX, width: value };
        onPreview(value);
      }}
      onPointerMove={(event) => {
        const width = widthAt(event);
        if (width !== null) onPreview(width);
      }}
      onPointerUp={(event) => {
        const width = widthAt(event);
        if (width === null) return;
        if (width !== drag.current?.width) onSave(width);
        cancelDrag(event);
      }}
      onPointerCancel={cancelDrag}
      onLostPointerCapture={cancelDrag}
      onDoubleClick={onReset}
      onKeyDown={(event) => {
        if (drag.current) {
          if (event.key === "Escape") {
            event.preventDefault();
            event.currentTarget.releasePointerCapture(drag.current.id);
            drag.current = null;
            onPreview(null);
          }
          return;
        }
        const next = {
          ArrowLeft: value - KEYBOARD_STEP,
          ArrowRight: value + KEYBOARD_STEP,
          Home: min,
          End: max,
        }[event.key];
        if (event.key === "Enter") {
          event.preventDefault();
          onReset();
        } else if (next !== undefined) {
          event.preventDefault();
          const width = clamp(next, min, max);
          if (width !== value) onSave(width);
        }
      }}
    >
      <span aria-hidden className="pointer-events-none absolute inset-y-0 w-px bg-white/10 group-hover:bg-sky-400/50 group-focus-visible:bg-sky-400" />
      <span aria-hidden className={`pointer-events-none relative h-8 w-0.5 rounded-full group-hover:bg-sky-300 group-focus-visible:bg-sky-300 ${dragging ? "bg-sky-300" : "bg-zinc-600"}`} />
    </div>
  );
}
