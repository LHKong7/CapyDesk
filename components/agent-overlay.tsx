"use client";

import { useEffect, useState, type RefObject } from "react";

import { describeTool, overlayPoint } from "@/lib/agent/tool-meta";

const LINGER_MS = 1800;

interface Layout {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** One agent's current (or just finished) step, drawn where it acts. */
export interface OverlayMark {
  /** The tool call id. */
  id: string;
  agentName: string;
  emoji?: string;
  color: string;
  toolName: string;
  args: Record<string, unknown>;
  running: boolean;
  /** When a finished step ended; it fades out shortly after. */
  endedAt?: number;
}

/** A window on the desktop with the agent it belongs to and the one acting on it. */
export interface OverlayWindow {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  owner?: { name: string; emoji?: string; color: string };
  /** Acted on in the last few seconds. */
  actor?: { name: string; emoji?: string; color: string };
}

/**
 * Draws who does what on top of the live desktop: each agent's clicks,
 * scrolls and drags in its own color with its name, and name tags on the
 * windows agents opened or are working in. Drawn in the browser only, so
 * the agents' own screenshots never contain these marks.
 */
export function AgentOverlay({
  marks,
  windows,
  desktopWidth,
  desktopHeight,
  containerRef,
}: {
  marks: OverlayMark[];
  windows: OverlayWindow[];
  desktopWidth: number;
  desktopHeight: number;
  containerRef: RefObject<HTMLElement | null>;
}) {
  const [layout, setLayout] = useState<Layout | null>(null);
  const [now, setNow] = useState(() => Date.now());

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

  // Keep finished steps on screen briefly, then fade them out.
  const lingering = marks.some((mark) => !mark.running && mark.endedAt !== undefined && now - mark.endedAt < LINGER_MS);
  useEffect(() => {
    if (!lingering) return;
    const timer = setTimeout(() => setNow(Date.now()), 300);
    return () => clearTimeout(timer);
  }, [lingering, now]);
  useEffect(() => {
    const timer = setTimeout(() => setNow(Date.now()), 0);
    return () => clearTimeout(timer);
  }, [marks]);

  if (!layout || !desktopWidth || !desktopHeight) return null;

  // Desktop pixels -> position over the canvas as currently laid out.
  const sx = layout.width / desktopWidth;
  const sy = layout.height / desktopHeight;
  const toScreen = (x: number, y: number) => ({ left: layout.left + x * sx, top: layout.top + y * sy });

  const visible = marks.filter((mark) => mark.running || (mark.endedAt !== undefined && now - mark.endedAt < LINGER_MS));

  return (
    <div className="pointer-events-none absolute inset-0 z-[5] overflow-hidden">
      {windows.map((window) => {
        const tag = window.actor ?? window.owner;
        if (!tag) return null;
        const { left, top } = toScreen(window.x, window.y);
        const acting = Boolean(window.actor);
        return (
          <div
            key={window.id}
            className="absolute rounded-sm"
            style={{
              left,
              top,
              width: window.width * sx,
              height: window.height * sy,
              boxShadow: `inset 0 0 0 ${acting ? 2 : 1}px ${tag.color}${acting ? "" : "99"}`,
            }}
          >
            <span
              className="absolute left-1 top-1 flex max-w-[calc(100%-0.5rem)] items-center gap-1 truncate rounded px-1.5 py-0.5 text-[11px] font-medium text-zinc-950 shadow"
              style={{ backgroundColor: tag.color }}
            >
              {tag.emoji && <span aria-hidden>{tag.emoji}</span>}
              <span className="truncate">{tag.name}</span>
              {acting && <span className="shrink-0 opacity-80">· 正在操作</span>}
              {acting && window.owner && window.owner.name !== window.actor!.name && (
                <span className="shrink-0 opacity-70">（{window.owner.name} 的窗口）</span>
              )}
            </span>
          </div>
        );
      })}

      {visible.map((mark) => {
        const point = overlayPoint(mark.toolName, mark.args, desktopWidth, desktopHeight);
        if (!point) return null;
        const from = toScreen(point.x, point.y);
        const to = point.to ? toScreen(point.to.x, point.to.y) : null;
        const { label } = describeTool(mark.toolName, mark.args);
        return (
          <div key={mark.id} style={{ ["--mark-color" as string]: mark.color }}>
            {to && (
              <svg className="absolute inset-0 size-full">
                <line
                  x1={from.left}
                  y1={from.top}
                  x2={to.left}
                  y2={to.top}
                  stroke={mark.color}
                  strokeWidth="3"
                  strokeDasharray="6 6"
                />
              </svg>
            )}
            <div className="absolute" style={{ left: from.left, top: from.top }}>
              {mark.running && <span key={mark.id} className="agent-ripple" />}
              <span className="agent-dot" />
              <span
                className="absolute left-3 top-3 whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] font-medium text-zinc-950 shadow"
                style={{ backgroundColor: mark.color }}
              >
                {mark.emoji ? `${mark.emoji} ` : ""}
                {mark.agentName} · {label}
              </span>
            </div>
            {to && (
              <div className="absolute" style={{ left: to.left, top: to.top }}>
                <span className="agent-dot" />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
