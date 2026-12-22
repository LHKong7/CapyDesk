"use client";

import { ChevronDown, Plus, Users } from "lucide-react";
import { useState } from "react";

import { Popover } from "@/components/popover";
import { parseTabInstanceId } from "@/lib/agent/agent-config";
import type { AgentSummary } from "@/lib/agent/protocol";
import type { GroupSummary } from "@/lib/group/group-config";

import { AgentAvatar } from "./agent-avatar";
import { agentActivity, isOwnAgent, withTabs } from "./agent-rail";

const rowClass = "flex min-h-14 w-full items-center gap-3 rounded-lg px-1 text-left active:bg-white/5";

/** The selected agent's name in the chat header; on phones it opens the list of agents and groups. */
export function AgentSwitcher({
  agents,
  selectedId,
  onSelect,
  onCreate,
  groups = [],
  selectedGroup,
  onSelectGroup,
  onCreateGroup,
}: {
  agents: AgentSummary[] | null;
  selectedId: string;
  onSelect: (id: string) => void;
  onCreate: () => void;
  /** Groups appear in the same list. */
  groups?: GroupSummary[];
  selectedGroup?: GroupSummary | null;
  onSelectGroup?: (id: string) => void;
  onCreateGroup?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const selected = agents?.find((agent) => agent.id === selectedId);

  if (!selected && !selectedGroup) return <span data-chat-title className="block truncate font-semibold tracking-tight">CapyDesk</span>;
  const baseId = parseTabInstanceId(selectedId)?.agentId ?? selectedId;
  const others = (agents ?? []).filter((agent) => isOwnAgent(agent) && (selectedGroup || agent.id !== baseId)).map((agent) => withTabs(agent, agents ?? []));
  const waiting = others.some((agent) => agent.requests.length > 0);

  return (
    <div title={selectedGroup?.name ?? selected?.name} className="relative min-w-0">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        aria-haspopup="menu"
        className="flex min-w-0 max-w-full items-center gap-2 rounded-md px-1 py-1 hover:bg-white/5 wide:pointer-events-none"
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
        <ChevronDown className="size-3.5 shrink-0 text-zinc-500 wide:hidden" />
        {waiting && <span className="size-2 shrink-0 rounded-full bg-amber-400 wide:hidden" aria-label="其他 Agent 有请求" />}
      </button>
      {open && (
        <div className="wide:hidden">
          <Popover role="menu" title="切换 Agent 或群组" onClose={() => setOpen(false)}>
            {others.map((agent) => (
              <button
                key={agent.id}
                type="button"
                role="menuitem"
                onClick={() => {
                  onSelect(agent.id);
                  setOpen(false);
                }}
                className={rowClass}
              >
                <AgentAvatar name={agent.name} avatar={agent.avatar} className="!size-10" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-zinc-100">{agent.name}</span>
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
                className={rowClass}
              >
                <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-sky-500/15 text-sky-300"><Users className="size-4" /></span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-zinc-100">群「{group.name}」</span>
                  <span className="block truncate text-xs text-zinc-500">{group.working.length ? "有成员在工作" : `${group.members.length} 个成员`}</span>
                </span>
              </button>
            ))}
            <div className="mt-2 grid grid-cols-2 gap-2 border-t border-white/10 pt-3 text-sm text-sky-300">
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  onCreate();
                  setOpen(false);
                }}
                className="flex min-h-11 items-center justify-center gap-2 rounded-lg bg-white/5"
              >
                <Plus className="size-4" /> 新建 Agent
              </button>
              {onCreateGroup && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    onCreateGroup();
                    setOpen(false);
                  }}
                  className="flex min-h-11 items-center justify-center gap-2 rounded-lg bg-white/5"
                >
                  <Users className="size-4" /> 新建群组
                </button>
              )}
            </div>
          </Popover>
        </div>
      )}
    </div>
  );
}
