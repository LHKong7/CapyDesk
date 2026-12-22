"use client";

import { CornerDownRight, Plus, X } from "lucide-react";
import { useState } from "react";

import { sessionLabel, subSessionLabel } from "@/lib/agent/agent-config";
import type { AgentSummary } from "@/lib/agent/protocol";

/**
 * An agent's chat tabs: its own first, then its session instances by index
 * (docs/multi-session-memory-design.md), each followed by the sub-sessions it
 * started (part 6).
 */
export function tabsOf(agents: AgentSummary[] | null, agentId: string): AgentSummary[] {
  const own = agents?.find((agent) => agent.id === agentId && !agent.group && !agent.task && !agent.tab);
  if (!own) return [];
  const extra = (agents ?? []).filter((agent) => agent.tab?.agentId === agentId).sort((a, b) => a.tab!.index - b.tab!.index);
  const subs = (parent: string) => extra.filter((agent) => agent.tab?.parent === parent);
  const users = extra.filter((agent) => !agent.tab?.parent);
  const ordered = [own, ...users].flatMap((tab) => [tab, ...subs(tab.id)]);
  // A sub-session whose chat is gone (it closes with it, but the roster may lag) still shows.
  return [...ordered, ...extra.filter((agent) => !ordered.includes(agent))];
}

/** The user's own tabs (its sub-sessions left out): what the agent's tab limit counts. */
export function userTabCount(tabs: AgentSummary[]): number {
  return tabs.filter((tab) => !tab.tab?.parent).length;
}

/** How a tab is named: a sub-session by its task, others by their conversation's title, or "新会话". */
export function tabTitle(tab: AgentSummary): string {
  if (tab.tab?.parent) return tab.tab.title || "子会话";
  return tab.sessionTitle || "新会话";
}

/** How a tab is named in full: "会话 2", or "子会话「…」". */
export function tabName(tab: AgentSummary): string {
  return tab.tab?.parent ? subSessionLabel(tab.tab.title ?? "") : sessionLabel(tab.tab?.index ?? 0);
}

/**
 * The row of an agent's chat tabs under the chat header: each one's
 * conversation, whether it works or waits for an answer, "+" for another and
 * a close button on the extra ones (asking again when it is working).
 */
export function SessionTabs({ tabs, selectedId, canAdd, onSelect, onNew, onClose, error, onDismissError }: {
  tabs: AgentSummary[];
  selectedId: string;
  /** Another tab may be opened (under the agent's limit). */
  canAdd: boolean;
  onSelect: (id: string) => void;
  onNew: () => void;
  onClose: (id: string) => void;
  /** Opening or closing a tab failed. */
  error?: string | null;
  onDismissError?: () => void;
}) {
  const [confirm, setConfirm] = useState<string | null>(null);
  return (
    <div role="tablist" aria-label="会话标签页" className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-white/10 bg-zinc-900/50 px-2 py-1">
      {tabs.map((tab) => {
        const index = tab.tab?.index ?? 0;
        const sub = Boolean(tab.tab?.parent);
        const selected = tab.id === selectedId;
        const working = tab.status === "running" || tab.status === "starting";
        const waiting = tab.requests.length > 0;
        const state = waiting ? "等待你回答" : working ? "正在工作" : tab.status === "error" ? "出错了" : "空闲";
        return (
          <div
            key={tab.id}
            className={`group flex max-w-52 shrink-0 items-center rounded-md ${selected ? "bg-white/10 text-zinc-100" : "text-zinc-400 hover:bg-white/5 hover:text-zinc-200"}`}
          >
            <button
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => onSelect(tab.id)}
              title={sub ? `${tabName(tab)}：agent 在对话中开启的子会话（${state}）` : `${tabName(tab)} · ${tabTitle(tab)}（${state}）`}
              className="flex min-w-0 items-center gap-1.5 py-1 pl-2 pr-1.5 text-xs pointer-coarse:px-2.5"
            >
              {sub && <CornerDownRight aria-label="子会话" className="size-3 shrink-0 text-zinc-500" />}
              <span
                aria-label={state}
                className={`size-1.5 shrink-0 rounded-full ${waiting ? "bg-amber-400" : working ? "animate-pulse bg-sky-400" : tab.status === "error" ? "bg-red-400" : "bg-zinc-600"}`}
              />
              <span className="truncate">{tabTitle(tab)}</span>
            </button>
            {index > 0 && (
              // By touch only the open tab can be closed: the others are for switching.
              <button
                type="button"
                aria-label={`关闭${tabName(tab)}`}
                title={confirm === tab.id ? "它正在工作，再点一次停止并关闭" : sub ? "关闭子会话（它的对话会保留）" : "关闭标签页（会话保留在历史会话里）"}
                onClick={() => {
                  if (working && confirm !== tab.id) {
                    setConfirm(tab.id);
                    return;
                  }
                  setConfirm(null);
                  onClose(tab.id);
                }}
                onBlur={() => setConfirm((current) => (current === tab.id ? null : current))}
                className={`mr-1 rounded p-0.5 ${selected ? "" : "pointer-coarse:hidden"} ${confirm === tab.id ? "text-red-300" : "text-zinc-500 opacity-60 hover:bg-white/10 hover:text-white group-hover:opacity-100 pointer-coarse:opacity-100"}`}
              >
                <X className="size-3" />
              </button>
            )}
          </div>
        );
      })}
      <button
        type="button"
        onClick={onNew}
        disabled={!canAdd}
        title={canAdd ? "新标签页：同时开始另一个对话" : "标签页已到上限，可以在 Agent 设置里调整"}
        aria-label="新标签页"
        className="shrink-0 rounded p-1 text-zinc-400 hover:bg-white/10 hover:text-white disabled:opacity-40 disabled:hover:bg-transparent"
      >
        <Plus className="size-3.5" />
      </button>
      {error && (
        <span role="alert" className="ml-1 flex min-w-0 items-center gap-1 text-[11px] text-amber-300">
          <span className="truncate" title={error}>{error}</span>
          {onDismissError && (
            <button type="button" aria-label="知道了" onClick={onDismissError} className="shrink-0 rounded p-0.5 hover:bg-white/10">
              <X className="size-3" />
            </button>
          )}
        </span>
      )}
    </div>
  );
}
