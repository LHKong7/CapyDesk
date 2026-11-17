"use client";

import { Bot } from "lucide-react";
import { useEffect, useState, type RefObject } from "react";

import type { ToolRun } from "@/lib/agent/protocol";
import { describeTool, overlayPoint } from "@/lib/agent/tool-meta";

const LINGER_MS = 1800;

interface Layout {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Draws what the agent is doing on top of the live desktop: a ripple where it
 * clicks/scrolls, a line for drags, and a caption describing the current step.
 */
export function AgentOverlay({
  tool,
  note,
  desktopWidth,
  desktopHeight,
  containerRef,
}: {
  tool: ToolRun | null;
  /** Extra status shown in the caption, e.g. waiting for approval. */
  note?: string;
  desktopWidth: number;
  desktopHeight: number;
  containerRef: RefObject<HTMLElement | null>;
}) {
  const [layout, setLayout] = useState<Layout | null>(null);
  const [hiddenId, setHiddenId] = useState<string | null>(null);

  // Track where the noVNC canvas sits inside the viewer (it moves on resize,
  // scale changes and scrolling in 1:1 mode).
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const canvas = el.querySelector("canvas");
      if (!canvas) return setLayout(null);
      const box = el.getBoundingClientRect();
      const rect = canvas.getBoundingClientRect();
      setLayout({ left: rect.left - box.left, top: rect.top - box.top, width: rect.width, height: rect.height });
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    const resize = new ResizeObserver(schedule);
    resize.observe(el);
    const mutations = new MutationObserver(schedule);
    mutations.observe(el, { subtree: true, childList: true, attributes: true, attributeFilter: ["style", "width", "height"] });
    el.addEventListener("scroll", schedule, true);
    schedule();
    return () => {
      resize.disconnect();
      mutations.disconnect();
      el.removeEventListener("scroll", schedule, true);
      cancelAnimationFrame(frame);
    };
  }, [containerRef]);

  // Keep a finished step on screen briefly, then fade it out.
  const toolId = tool?.toolCallId;
  const finished = tool ? tool.status !== "running" : false;
  useEffect(() => {
    if (!toolId || !finished) return;
    const timer = setTimeout(() => setHiddenId(toolId), LINGER_MS);
    return () => clearTimeout(timer);
  }, [toolId, finished]);

  if (!tool || hiddenId === tool.toolCallId) return null;

  const { label, summary } = describeTool(tool.toolName, tool.args);
  const point = overlayPoint(tool.toolName, tool.args, desktopWidth, desktopHeight);

  // Desktop pixels -> position over the canvas as currently laid out.
  const toScreen = (x: number, y: number) =>
    layout && desktopWidth && desktopHeight
      ? {
          left: layout.left + (x * layout.width) / desktopWidth,
          top: layout.top + (y * layout.height) / desktopHeight,
        }
      : null;
  const from = point ? toScreen(point.x, point.y) : null;
  const to = point?.to ? toScreen(point.to.x, point.to.y) : null;

  return (
    <div className="pointer-events-none absolute inset-0 z-[5] overflow-hidden">
      {from && to && (
        <svg className="absolute inset-0 size-full">
          <line
            x1={from.left}
            y1={from.top}
            x2={to.left}
            y2={to.top}
            stroke="rgb(56 189 248)"
            strokeWidth="3"
            strokeDasharray="6 6"
          />
        </svg>
      )}
      {from && (
        <div className="absolute" style={{ left: from.left, top: from.top }}>
          {tool.status === "running" && <span key={tool.toolCallId} className="agent-ripple" />}
          <span className="agent-dot" />
        </div>
      )}
      {to && (
        <div className="absolute" style={{ left: to.left, top: to.top }}>
          <span className="agent-dot" />
        </div>
      )}
      <div className="absolute bottom-5 left-1/2 flex max-w-[min(36rem,calc(100%-2rem))] -translate-x-1/2 items-center gap-2 rounded-full border border-sky-400/30 bg-zinc-950/85 px-3.5 py-1.5 text-sm shadow-xl backdrop-blur">
        <Bot className={`size-4 shrink-0 text-sky-400 ${tool.status === "running" ? "animate-pulse" : ""}`} />
        <span className="shrink-0 font-medium text-zinc-100">{label}</span>
        <span className="truncate text-zinc-400">{summary}</span>
        {tool.toolName === "bash" && !note && <span className="shrink-0 text-xs text-zinc-500">· Agent 终端</span>}
        {note && <span className="shrink-0 text-xs text-amber-300">· {note}</span>}
      </div>
    </div>
  );
}
