"use client";

import { AppWindow, BookOpen, FolderTree, MonitorOff, Plus } from "lucide-react";

import { STATUS_TEXT } from "@/components/chat/chat-panel";
import type { AgentSummary, ResourceInfo } from "@/lib/agent/protocol";
import { describeTool } from "@/lib/agent/tool-meta";

import { AgentAvatar } from "./agent-avatar";

/** One line about what the agent is doing: its current step while it works, otherwise its status. */
export function agentActivity(agent: AgentSummary): string {
  if (agent.requests.some((request) => request.approval)) return "等待你审批";
  if (agent.requests.length) return "等待你回答";
  if (agent.status === "running" && agent.step) {
    const { label, summary } = describeTool(agent.step.toolName, agent.step.args);
    return `${label} ${summary}`.trim();
  }
  if (agent.status === "stopped" && agent.pendingRestart) return "等待重启";
  return STATUS_TEXT[agent.status][0];
}

const MiB = 1024 * 1024;

/** The list of agents beside the chat (wide screens). */
export function AgentRail({
  agents,
  selectedId,
  resources,
  onSelect,
  onCreate,
  onOpenSkills,
  onOpenWorkspaces,
}: {
  agents: AgentSummary[] | null;
  selectedId: string;
  resources: ResourceInfo | null;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onOpenSkills: () => void;
  onOpenWorkspaces: () => void;
}) {
  return (
    <nav aria-label="Agent 列表" className="flex h-full w-56 shrink-0 flex-col border-r border-white/10 bg-zinc-900/60">
      <div className="flex h-12 shrink-0 items-center justify-between border-b border-white/10 px-3">
        <span className="font-semibold tracking-tight">anywhere</span>
        <button
          type="button"
          title="新建 Agent"
          aria-label="新建 Agent"
          onClick={onCreate}
          className="inline-flex size-8 items-center justify-center rounded-md text-zinc-300 hover:bg-white/10 hover:text-white"
        >
          <Plus className="size-4" />
        </button>
      </div>
      <ul className="min-h-0 flex-1 space-y-0.5 overflow-y-auto p-2">
        {(agents ?? []).map((agent) => {
          const selected = agent.id === selectedId;
          const [, dot] = STATUS_TEXT[agent.status];
          return (
            <li key={agent.id}>
              <button
                type="button"
                onClick={() => onSelect(agent.id)}
                aria-current={selected ? "true" : undefined}
                className={`flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left transition ${
                  selected ? "bg-white/10" : "hover:bg-white/5"
                }`}
              >
                <span className="relative">
                  <AgentAvatar name={agent.name} avatar={agent.avatar} />
                  <span className={`absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full border-2 border-zinc-900 ${dot}`} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1">
                    <span className="truncate text-sm text-zinc-100">{agent.name}</span>
                    {agent.desktop.mode === "none" && (
                      <MonitorOff className="size-3 shrink-0 text-zinc-500" aria-label="无桌面" />
                    )}
                    {agent.desktop.mode === "dedicated" && (
                      <AppWindow className="size-3 shrink-0 text-zinc-500" aria-label="独占桌面" />
                    )}
                  </span>
                  <span className="block truncate text-xs text-zinc-500">{agentActivity(agent)}</span>
                </span>
                {agent.requests.length > 0 && (
                  <span className="rounded-full bg-amber-400 px-1.5 text-[11px] font-semibold text-zinc-950">
                    {agent.requests.length}
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ul>
      <button
        type="button"
        onClick={onOpenSkills}
        className="mx-2 mb-1 flex items-center gap-2 rounded-lg px-2 py-2 text-sm text-zinc-300 hover:bg-white/5 hover:text-white"
      >
        <BookOpen className="size-4" /> 技能库
      </button>
      <button
        type="button"
        onClick={onOpenWorkspaces}
        className="mx-2 mb-1 flex items-center gap-2 rounded-lg px-2 py-2 text-sm text-zinc-300 hover:bg-white/5 hover:text-white"
      >
        <FolderTree className="size-4" /> 工作区
      </button>
      {resources && (
        <div className="border-t border-white/10 px-3 py-2 text-[11px] text-zinc-500">
          运行中 {resources.runningAgents} / {resources.maxRunningAgents}
          {resources.maxDesktops > 0 && ` · 独占桌面 ${resources.runningDesktops} / ${resources.maxDesktops}`}
          {resources.availableMemory !== null && ` · 可用内存 ${Math.round(resources.availableMemory / MiB)} MiB`}
        </div>
      )}
    </nav>
  );
}
