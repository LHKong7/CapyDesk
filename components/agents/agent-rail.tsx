"use client";

import { AppWindow, BarChart3, BookOpen, CalendarClock, FolderTree, Kanban, Library, Loader2, LogOut, MonitorOff, Plus, UserRound, Users } from "lucide-react";

import { STATUS_TEXT } from "@/components/chat/chat-panel";
import { parseTabInstanceId, sessionLabel, subSessionLabel } from "@/lib/agent/agent-config";
import type { AgentSummary, ResourceInfo } from "@/lib/agent/protocol";
import type { GroupSummary } from "@/lib/group/group-config";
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

/** An agent's name as marks and lists show it: a member instance also names its group, a chat tab its conversation. */
export function agentLabel(agent: Pick<AgentSummary, "name" | "group" | "task" | "tab" | "sessionTitle">): string {
  if (agent.group) return `${agent.name} · 群「${agent.group.name}」`;
  if (agent.task) return `${agent.name} · 任务「${agent.task.name}」`;
  if (agent.tab?.parent) return `${agent.name} · ${subSessionLabel(agent.tab.title ?? "")}`;
  return agent.tab ? `${agent.name} · ${agent.sessionTitle ? `「${agent.sessionTitle}」` : sessionLabel(agent.tab.index)}` : agent.name;
}

/** One of the user's agents (not a group member, a task or an extra chat tab). */
export function isOwnAgent(agent: Pick<AgentSummary, "group" | "task" | "tab">): boolean {
  return !agent.group && !agent.task && !agent.tab;
}

/**
 * An agent as the rail shows it with all its chat tabs: working when any of
 * them works (with that one's step), and every tab's open requests.
 */
export function withTabs(agent: AgentSummary, agents: AgentSummary[]): AgentSummary {
  const tabs = agents.filter((item) => item.tab?.agentId === agent.id);
  if (!tabs.length) return agent;
  const all = [agent, ...tabs];
  const working = all.find((item) => item.status === "running");
  return {
    ...agent,
    ...(working ? { status: "running" as const, step: working.step } : {}),
    requests: all.flatMap((item) => item.requests),
  };
}

/** The list of agents and groups beside the chat (wide screens). */
export function AgentRail({
  agents,
  selectedId,
  resources,
  onSelect,
  onCreate,
  onOpenSkills,
  onOpenKnowledge,
  onOpenWorkspaces,
  onOpenUsage,
  onOpenTasks,
  onOpenBoard,
  onOpenProfile,
  profilePending = 0,
  runningTasks = 0,
  groups,
  selectedGroupId,
  unread,
  onSelectGroup,
  onCreateGroup,
  onSignOut,
}: {
  agents: AgentSummary[] | null;
  /** The agent whose chat is open (ignored while a group is open). */
  selectedId: string;
  resources: ResourceInfo | null;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onOpenSkills: () => void;
  onOpenKnowledge: () => void;
  onOpenWorkspaces: () => void;
  onOpenUsage: () => void;
  onOpenTasks: () => void;
  onOpenBoard: () => void;
  onOpenProfile: () => void;
  /** Proposals for the user profile waiting for the user. */
  profilePending?: number;
  /** Scheduled tasks running now. */
  runningTasks?: number;
  groups: GroupSummary[];
  selectedGroupId: string | null;
  /** Unread messages per group. */
  unread?: Record<string, number>;
  onSelectGroup: (id: string) => void;
  onCreateGroup: () => void;
  /** Shown when the server asks for an access code (components/access.ts). */
  onSignOut?: () => void;
}) {
  const own = (agents ?? []).filter(isOwnAgent).map((agent) => withTabs(agent, agents ?? []));
  const byId = new Map(own.map((agent) => [agent.id, agent]));
  return (
    <nav aria-label="Agent 列表" className="flex h-full w-full flex-col bg-zinc-900/60">
      <div className="flex h-12 shrink-0 items-center justify-between border-b border-white/10 px-3">
        <span className="font-semibold tracking-tight">CapyDesk</span>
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
      <div className="min-h-0 flex-1 overflow-y-auto">
      <ul className="space-y-0.5 p-2">
        {own.map((agent) => {
          // One of its chat tabs is open.
          const selected = !selectedGroupId && (agent.id === selectedId || parseTabInstanceId(selectedId)?.agentId === agent.id);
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
      <div className="flex items-center justify-between px-4 pb-1 pt-2 text-[11px] font-medium uppercase tracking-wide text-zinc-500">
        群组
        <button type="button" title="新建群组" aria-label="新建群组" onClick={onCreateGroup} className="rounded p-0.5 text-zinc-400 hover:bg-white/10 hover:text-white">
          <Plus className="size-3.5" />
        </button>
      </div>
      <ul className="space-y-0.5 px-2 pb-2">
        {groups.map((group) => {
          const selected = group.id === selectedGroupId;
          const count = unread?.[group.id] ?? 0;
          return (
            <li key={group.id}>
              <button
                type="button"
                onClick={() => onSelectGroup(group.id)}
                aria-current={selected ? "true" : undefined}
                className={`flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left transition ${selected ? "bg-white/10" : "hover:bg-white/5"}`}
              >
                <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-sky-500/15 text-sky-300">
                  <Users className="size-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm text-zinc-100">{group.name}</span>
                  <span className="flex items-center gap-1 truncate text-xs text-zinc-500">
                    {group.working.length > 0 ? (
                      <>
                        <Loader2 className="size-3 shrink-0 animate-spin text-sky-300" />
                        {group.working.map((id) => byId.get(id)?.name).filter(Boolean).join("、")} 工作中
                      </>
                    ) : (
                      group.members.map((id) => byId.get(id)?.avatar.emoji ?? byId.get(id)?.name.slice(0, 1)).filter(Boolean).join(" ")
                    )}
                  </span>
                </span>
                {count > 0 && (
                  <span className="rounded-full bg-sky-500 px-1.5 text-[11px] font-semibold text-zinc-950">{count > 99 ? "99+" : count}</span>
                )}
              </button>
            </li>
          );
        })}
        {!groups.length && (
          <li>
            <button type="button" onClick={onCreateGroup} className="w-full rounded-lg px-2 py-2 text-left text-xs text-zinc-500 hover:bg-white/5 hover:text-zinc-300">
              + 新建群组，让几个 agent 一起工作
            </button>
          </li>
        )}
      </ul>
      </div>
      <button
        type="button"
        onClick={onOpenSkills}
        className="mx-2 mb-1 flex items-center gap-2 rounded-lg px-2 py-2 text-sm text-zinc-300 hover:bg-white/5 hover:text-white"
      >
        <BookOpen className="size-4" /> 技能库
      </button>
      <button
        type="button"
        onClick={onOpenKnowledge}
        className="mx-2 mb-1 flex items-center gap-2 rounded-lg px-2 py-2 text-sm text-zinc-300 hover:bg-white/5 hover:text-white"
      >
        <Library className="size-4" /> 知识库
      </button>
      <button
        type="button"
        onClick={onOpenWorkspaces}
        className="mx-2 mb-1 flex items-center gap-2 rounded-lg px-2 py-2 text-sm text-zinc-300 hover:bg-white/5 hover:text-white"
      >
        <FolderTree className="size-4" /> 工作区
      </button>
      <button
        type="button"
        onClick={onOpenProfile}
        className="mx-2 mb-1 flex items-center gap-2 rounded-lg px-2 py-2 text-sm text-zinc-300 hover:bg-white/5 hover:text-white"
      >
        <UserRound className="size-4" /> 用户资料
        {profilePending > 0 && (
          <span title={`${profilePending} 个提议待确认`} className="ml-auto rounded-full bg-amber-400 px-1.5 text-[11px] font-semibold text-zinc-950">
            {profilePending > 99 ? "99+" : profilePending}
          </span>
        )}
      </button>
      <button
        type="button"
        onClick={onOpenUsage}
        className="mx-2 mb-1 flex items-center gap-2 rounded-lg px-2 py-2 text-sm text-zinc-300 hover:bg-white/5 hover:text-white"
      >
        <BarChart3 className="size-4" /> 用量
      </button>
      <button
        type="button"
        onClick={onOpenTasks}
        className="mx-2 mb-1 flex items-center gap-2 rounded-lg px-2 py-2 text-sm text-zinc-300 hover:bg-white/5 hover:text-white"
      >
        <CalendarClock className="size-4" /> 定时任务
        {runningTasks > 0 && (
          <span className="ml-auto inline-flex items-center gap-1 text-[11px] text-sky-300">
            <Loader2 className="size-3 animate-spin" /> {runningTasks}
          </span>
        )}
      </button>
      <button
        type="button"
        onClick={onOpenBoard}
        className="mx-2 mb-1 flex items-center gap-2 rounded-lg px-2 py-2 text-sm text-zinc-300 hover:bg-white/5 hover:text-white"
      >
        <Kanban className="size-4" /> 任务看板
      </button>
      {onSignOut && (
        <button
          type="button"
          onClick={onSignOut}
          className="mx-2 mb-1 flex items-center gap-2 rounded-lg px-2 py-2 text-sm text-zinc-400 hover:bg-white/5 hover:text-white"
        >
          <LogOut className="size-4" /> 退出登录
        </button>
      )}
      {resources && (
        <div className="border-t border-white/10 px-3 py-2 text-[11px] text-zinc-500">
          运行中 {resources.runningAgents} / {resources.maxRunningAgents}
          {resources.maxDesktops > 0 && ` · 独占桌面 ${resources.runningDesktops} / ${resources.maxDesktops}`}
          {resources.runningBrowsers > 0 && ` · 浏览器 ${resources.runningBrowsers} / ${resources.maxBrowsers}`}
          {resources.availableMemory !== null && ` · 可用内存 ${Math.round(resources.availableMemory / MiB)} MiB`}
        </div>
      )}
    </nav>
  );
}
