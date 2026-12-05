"use client";

import { Loader2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import type { AgentsConnection } from "@/components/use-agents";
import type { TrustTier } from "@/lib/knowledge/okf";

import { TIER_LABELS } from "./badges";

export interface GraphNode { path: string; title: string; type: string; tier: TrustTier; status: string; stale: boolean }
export interface KnowledgeGraph { nodes: GraphNode[]; edges: [string, string][] }

/** At most this many concepts are drawn: beyond it a picture says little and the layout gets slow. */
export const GRAPH_LIMIT = 400;

const TIER_FILL: Record<TrustTier, string> = {
  unverified: "#fbbf24",
  "machine-confirmed": "#38bdf8",
  "human-reviewed": "#34d399",
};

function seed(text: string): number {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return (hash >>> 0) / 4294967296;
}

/**
 * A force layout (repulsion between all nodes, springs along links, a pull to
 * the centre), run to rest in one go. Starting positions come from the paths,
 * so the same bundle is drawn the same way every time.
 */
export function layoutGraph(graph: KnowledgeGraph): Map<string, { x: number; y: number }> {
  const nodes = graph.nodes.slice(0, GRAPH_LIMIT);
  const index = new Map(nodes.map((node, i) => [node.path, i]));
  const edges = graph.edges.flatMap(([from, to]) => {
    const a = index.get(from);
    const b = index.get(to);
    return a === undefined || b === undefined ? [] : [[a, b] as const];
  });
  const n = nodes.length;
  const x = new Float64Array(n);
  const y = new Float64Array(n);
  const radius = 40 * Math.sqrt(n + 1);
  nodes.forEach((node, i) => {
    const angle = seed(node.path) * Math.PI * 2;
    const distance = radius * (0.3 + 0.7 * seed(`${node.path}#`));
    x[i] = Math.cos(angle) * distance;
    y[i] = Math.sin(angle) * distance;
  });
  const dx = new Float64Array(n);
  const dy = new Float64Array(n);
  const rounds = n > 200 ? 120 : 250;
  const length = 70;
  for (let round = 0; round < rounds; round++) {
    const heat = 1 - round / rounds;
    dx.fill(0);
    dy.fill(0);
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        let ex = x[i] - x[j];
        let ey = y[i] - y[j];
        let d2 = ex * ex + ey * ey;
        if (d2 < 0.01) {
          ex = seed(`${i}:${j}`) - 0.5;
          ey = seed(`${j}:${i}`) - 0.5;
          d2 = ex * ex + ey * ey;
        }
        const force = (length * length) / d2;
        dx[i] += ex * force;
        dy[i] += ey * force;
        dx[j] -= ex * force;
        dy[j] -= ey * force;
      }
    }
    for (const [a, b] of edges) {
      const ex = x[a] - x[b];
      const ey = y[a] - y[b];
      const d = Math.sqrt(ex * ex + ey * ey) || 1;
      const force = (d - length) / d / 2;
      dx[a] -= ex * force;
      dy[a] -= ey * force;
      dx[b] += ex * force;
      dy[b] += ey * force;
    }
    const step = 10 * heat + 0.5;
    for (let i = 0; i < n; i++) {
      dx[i] -= x[i] * 0.01;
      dy[i] -= y[i] * 0.01;
      const d = Math.sqrt(dx[i] * dx[i] + dy[i] * dy[i]);
      if (d > 0) {
        x[i] += (dx[i] / d) * Math.min(d, step);
        y[i] += (dy[i] / d) * Math.min(d, step);
      }
    }
  }
  return new Map(nodes.map((node, i) => [node.path, { x: x[i], y: y[i] }]));
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** The bundle graph (OKF §6.4): concepts and the links between them. Click a concept to open it. */
export function GraphView({ knowledgeId, request, tick, onOpen }: {
  knowledgeId: string;
  request: AgentsConnection["request"];
  tick: number;
  onOpen: (path: string) => void;
}) {
  const [graph, setGraph] = useState<KnowledgeGraph | { error: string } | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const [type, setType] = useState("");

  useEffect(() => {
    let cancelled = false;
    request<KnowledgeGraph>({ type: "kb_graph", knowledgeId })
      .then((result) => !cancelled && setGraph(result))
      .catch((err: Error) => !cancelled && setGraph({ error: err.message }));
    return () => {
      cancelled = true;
    };
  }, [request, knowledgeId, tick]);

  const ready = graph && !("error" in graph) ? graph : null;
  const shown = useMemo<KnowledgeGraph | null>(() => {
    if (!ready) return null;
    if (!type) return ready;
    // A type filter keeps that type's concepts and what they link to or from.
    const keep = new Set(ready.nodes.filter((node) => node.type === type).map((node) => node.path));
    for (const [from, to] of ready.edges) {
      if (keep.has(from) || keep.has(to)) {
        keep.add(from);
        keep.add(to);
      }
    }
    return { nodes: ready.nodes.filter((node) => keep.has(node.path)), edges: ready.edges.filter(([from, to]) => keep.has(from) && keep.has(to)) };
  }, [ready, type]);
  const positions = useMemo(() => (shown ? layoutGraph(shown) : null), [shown]);

  if (!graph) return <div className="flex justify-center p-10"><Loader2 className="size-5 animate-spin text-zinc-500" /></div>;
  if ("error" in graph) return <p className="p-5 text-sm text-red-300">{graph.error}</p>;
  if (!shown || !positions) return null;
  if (graph.nodes.length === 0) return <p className="p-5 text-sm text-zinc-500">还没有概念。</p>;

  const types = [...new Set(graph.nodes.map((node) => node.type))].sort();
  const drawn = shown.nodes.filter((node) => positions.has(node.path));
  const neighbours = new Set<string>();
  if (hover) {
    neighbours.add(hover);
    for (const [from, to] of shown.edges) {
      if (from === hover) neighbours.add(to);
      if (to === hover) neighbours.add(from);
    }
  }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const { x, y } of positions.values()) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  // At least this much room, so a small bundle isn't blown up to fill the page.
  const pad = 60;
  const width = Math.max(maxX - minX + pad * 2, 720);
  const height = Math.max(maxY - minY + pad * 2, 420);
  const viewBox = `${(minX + maxX - width) / 2} ${(minY + maxY - height) / 2} ${width} ${height}`;
  const inbound = new Map<string, number>();
  for (const [, to] of shown.edges) inbound.set(to, (inbound.get(to) ?? 0) + 1);
  // Concepts more links lead to are drawn larger.
  const sizeOf = (path: string) => 6 + Math.min(8, Math.sqrt(inbound.get(path) ?? 0) * 2.5);

  return (
    <div className="flex h-full min-h-[28rem] flex-col">
      <div className="flex flex-wrap items-center gap-3 border-b border-white/10 px-4 py-2 text-xs text-zinc-400">
        <label className="flex items-center gap-1.5">
          类型
          <select className="rounded border border-white/10 bg-zinc-950 px-1.5 py-0.5 text-zinc-200" value={type} onChange={(e) => setType(e.target.value)}>
            <option value="">全部</option>
            {types.map((value) => <option key={value} value={value}>{value}</option>)}
          </select>
        </label>
        {(Object.keys(TIER_FILL) as TrustTier[]).map((tier) => (
          <span key={tier} className="flex items-center gap-1"><span className="inline-block size-2.5 rounded-full" style={{ background: TIER_FILL[tier] }} />{TIER_LABELS[tier]}</span>
        ))}
        <span className="flex items-center gap-1"><span className="inline-block size-2.5 rounded-full border-2 border-red-400" />已过期</span>
        <span className="flex items-center gap-1"><span className="inline-block size-2.5 rounded-full border border-dashed border-zinc-400" />已废弃/草稿</span>
        <span className="ml-auto">{drawn.length} 个概念 · {shown.edges.length} 条链接{shown.nodes.length > GRAPH_LIMIT ? `（只画前 ${GRAPH_LIMIT} 个）` : ""}</span>
      </div>
      <svg viewBox={viewBox} className="min-h-0 flex-1 select-none" role="img" aria-label="知识库关系图">
        <defs>
          <marker id="kb-arrow" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M0,0 L10,5 L0,10 z" fill="#71717a" />
          </marker>
        </defs>
        {shown.edges.map(([from, to]) => {
          const a = positions.get(from);
          const b = positions.get(to);
          if (!a || !b) return null;
          const lit = hover !== null && (from === hover || to === hover);
          // End at the target's edge, so the arrowhead shows.
          const d = Math.hypot(b.x - a.x, b.y - a.y) || 1;
          const cut = Math.min(sizeOf(to) + 3, d / 2);
          const x2 = b.x - ((b.x - a.x) / d) * cut;
          const y2 = b.y - ((b.y - a.y) / d) * cut;
          return <line key={`${from}>${to}`} x1={a.x} y1={a.y} x2={x2} y2={y2} stroke={lit ? "#e4e4e7" : "#52525b"} strokeOpacity={hover && !lit ? 0.25 : 0.8} strokeWidth={lit ? 1.6 : 1} markerEnd="url(#kb-arrow)" />;
        })}
        {drawn.map((node) => {
          const at = positions.get(node.path)!;
          const size = sizeOf(node.path);
          const dim = hover !== null && !neighbours.has(node.path);
          const faint = node.status !== "stable";
          return (
            <g
              key={node.path}
              transform={`translate(${at.x} ${at.y})`}
              opacity={dim ? 0.3 : 1}
              className="cursor-pointer"
              role="button"
              tabIndex={0}
              aria-label={`${node.title}（${node.path}）`}
              onMouseEnter={() => setHover(node.path)}
              onMouseLeave={() => setHover(null)}
              onFocus={() => setHover(node.path)}
              onBlur={() => setHover(null)}
              onClick={() => onOpen(node.path)}
              onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && onOpen(node.path)}
            >
              <title>{`${node.title}\n${node.path} · ${node.type} · ${TIER_LABELS[node.tier]}${node.stale ? " · 已过期" : ""}${faint ? ` · ${node.status}` : ""}`}</title>
              <circle r={size} fill={TIER_FILL[node.tier]} fillOpacity={faint ? 0.35 : 0.9} stroke={node.stale ? "#f87171" : faint ? "#a1a1aa" : "#18181b"} strokeWidth={node.stale ? 3 : 1.5} strokeDasharray={faint ? "3 2" : undefined} />
              <text y={size + 12} textAnchor="middle" fontSize={11} fill={hover === node.path ? "#fafafa" : "#d4d4d8"} style={{ paintOrder: "stroke" }} stroke="#18181b" strokeWidth={3}>
                {clip(node.title, 18)}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}
