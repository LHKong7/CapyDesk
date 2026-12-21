"use client";

import { BarChart3, BookOpen, Library, CalendarClock, ChevronDown, FolderTree, Kanban, LogOut, Plus, UserRound, Users } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { parseTabInstanceId } from "@/lib/agent/agent-config";
import type { AgentSummary } from "@/lib/agent/protocol";
import type { GroupSummary } from "@/lib/group/group-config";

import { AgentAvatar } from "./agent-avatar";
import { agentActivity, isOwnAgent, withTabs } from "./agent-rail";

/** The selected agent's name in the chat header; on narrow screens it opens the agent list. */
export function AgentSwitcher({
  agents,
  selectedId,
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
  groups = [],
  selectedGroup,
  onSelectGroup,
  onCreateGroup,
  onSignOut,
}: {
  agents: AgentSummary[] | null;
  selectedId: string;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onOpenSkills: () => void;
  onOpenKnowledge: () => void;
  onOpenWorkspaces: () => void;
  onOpenUsage?: () => void;
  onOpenTasks?: () => void;
  onOpenBoard?: () => void;
  onOpenProfile?: () => void;
  /** Proposals for the user profile waiting for the user. */
  profilePending?: number;
  /** Groups appear in the same menu on narrow screens. */
  groups?: GroupSummary[];
  selectedGroup?: GroupSummary | null;
  onSelectGroup?: (id: string) => void;
  onCreateGroup?: () => void;
  /** Shown when the server asks for an access code (components/access.ts). */
  onSignOut?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const selected = agents?.find((agent) => agent.id === selectedId);

  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent | KeyboardEvent) => {
      if (event instanceof KeyboardEvent ? event.key === "Escape" : !root.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
    };
  }, [open]);

  if (!selected && !selectedGroup) return <span data-chat-title className="block truncate font-semibold tracking-tight">CapyDesk</span>;
  const baseId = parseTabInstanceId(selectedId)?.agentId ?? selectedId;
  const others = (agents ?? []).filter((agent) => isOwnAgent(agent) && (selectedGroup || agent.id !== baseId)).map((agent) => withTabs(agent, agents ?? []));
  const waiting = others.some((agent) => agent.requests.length > 0);

  return (
    <div ref={root} title={selectedGroup?.name ?? selected?.name} className="relative min-w-0">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        aria-haspopup="menu"
        className="flex min-w-0 max-w-full items-center gap-2 rounded-md px-1 py-1 hover:bg-white/5 md:pointer-events-none"
      >
        {selectedGroup ? (
          <>
            <Users className="size-4 shrink-0 text-sky-300" />
            <span data-chat-title className="truncate font-semibold tracking-tight">{selectedGroup.name}</span>
          </>
        ) : selected ? (
          <>
            <AgentAvatar name={selected.name} avatar={selected.avatar} size="sm" />
            <span data-chat-title className="truncate font-semibold tracking-tight">{selected.name}</span>
          </>
        ) : null}
        <ChevronDown className="size-3.5 shrink-0 text-zinc-500 md:hidden" />
        {waiting && <span className="size-2 shrink-0 rounded-full bg-amber-400 md:hidden" aria-label="其他 Agent 有请求" />}
      </button>
      {open && (
        <div role="menu" className="absolute left-0 top-full z-30 mt-2 w-72 max-w-[calc(100vw-1.5rem)] rounded-lg border border-white/10 bg-zinc-900 p-1.5 shadow-2xl md:hidden">
          {others.map((agent) => (
            <button
              key={agent.id}
              type="button"
              role="menuitem"
              onClick={() => {
                onSelect(agent.id);
                setOpen(false);
              }}
              className="flex w-full items-center gap-2.5 rounded-md px-2 py-2 text-left hover:bg-white/5"
            >
              <AgentAvatar name={agent.name} avatar={agent.avatar} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm text-zinc-100">{agent.name}</span>
                <span className="block truncate text-xs text-zinc-500">{agentActivity(agent)}</span>
              </span>
              {agent.requests.length > 0 && (
                <span className="rounded-full bg-amber-400 px-1.5 text-[11px] font-semibold text-zinc-950">
                  {agent.requests.length}
                </span>
              )}
            </button>
          ))}
          {groups.filter((group) => group.id !== selectedGroup?.id).map((group) => (
            <button
              key={group.id}
              type="button"
              role="menuitem"
              onClick={() => {
                onSelectGroup?.(group.id);
                setOpen(false);
              }}
              className="flex w-full items-center gap-2.5 rounded-md px-2 py-2 text-left hover:bg-white/5"
            >
              <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-sky-500/15 text-sky-300"><Users className="size-4" /></span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm text-zinc-100">群「{group.name}」</span>
                <span className="block truncate text-xs text-zinc-500">{group.working.length ? "有成员在工作" : `${group.members.length} 个成员`}</span>
              </span>
            </button>
          ))}
          {onCreateGroup && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onCreateGroup();
                setOpen(false);
              }}
              className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-sm text-sky-300 hover:bg-white/5"
            >
              <Users className="size-4" /> 新建群组
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onCreate();
              setOpen(false);
            }}
            className="mt-1 flex w-full items-center gap-2 rounded-md border-t border-white/10 px-2 py-2 text-sm text-sky-300 hover:bg-white/5"
          >
            <Plus className="size-4" /> 新建 Agent
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onOpenSkills();
              setOpen(false);
            }}
            className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-sm text-zinc-300 hover:bg-white/5"
          >
            <BookOpen className="size-4" /> 技能库
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onOpenKnowledge();
              setOpen(false);
            }}
            className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-sm text-zinc-300 hover:bg-white/5"
          >
            <Library className="size-4" /> 知识库
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onOpenWorkspaces();
              setOpen(false);
            }}
            className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-sm text-zinc-300 hover:bg-white/5"
          >
            <FolderTree className="size-4" /> 工作区
          </button>
          {onOpenTasks && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onOpenTasks();
                setOpen(false);
              }}
              className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-sm text-zinc-300 hover:bg-white/5"
            >
              <CalendarClock className="size-4" /> 定时任务
            </button>
          )}
          {onOpenBoard && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onOpenBoard();
                setOpen(false);
              }}
              className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-sm text-zinc-300 hover:bg-white/5"
            >
              <Kanban className="size-4" /> 任务看板
            </button>
          )}
          {onOpenProfile && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onOpenProfile();
                setOpen(false);
              }}
              className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-sm text-zinc-300 hover:bg-white/5"
            >
              <UserRound className="size-4" /> 用户资料
              {profilePending > 0 && (
                <span className="ml-auto rounded-full bg-amber-400 px-1.5 text-[11px] font-semibold text-zinc-950">{profilePending > 99 ? "99+" : profilePending}</span>
              )}
            </button>
          )}
          {onOpenUsage && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onOpenUsage();
                setOpen(false);
              }}
              className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-sm text-zinc-300 hover:bg-white/5"
            >
              <BarChart3 className="size-4" /> 用量
            </button>
          )}
          {onSignOut && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onSignOut();
              }}
              className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-sm text-zinc-400 hover:bg-white/5"
            >
              <LogOut className="size-4" /> 退出登录
            </button>
          )}
        </div>
      )}
    </div>
  );
}
