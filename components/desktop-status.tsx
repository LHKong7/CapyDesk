"use client";

import { AgentAvatar } from "@/components/agents/agent-avatar";

/** One agent working on the shared desktop, as the status strip shows it. */
export interface DesktopAgentChip {
  id: string;
  name: string;
  avatar: { emoji?: string; color: string };
  /** What it is doing, e.g. "点击 (120, 300)" or "在终端运行 npm test". */
  activity: string;
  /** acting: has the desktop now; waiting: in line for it; request: waits for the user. */
  state: "acting" | "waiting" | "request" | "busy";
  /** Place in line when waiting (1 = next). */
  waiting?: number;
}

const STATE_TEXT: Record<DesktopAgentChip["state"], string> = {
  acting: "正在操作",
  waiting: "等待桌面",
  request: "等你处理",
  busy: "工作中",
};

/** Along the bottom of the desktop: every agent working on it and what it is doing. */
export function DesktopStatusStrip({
  agents,
  onSelect,
}: {
  agents: DesktopAgentChip[];
  onSelect: (id: string) => void;
}) {
  if (!agents.length) return null;
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-4 z-[7] flex justify-center px-3">
      <div className="flex max-w-full flex-wrap justify-center gap-1.5">
        {agents.map((agent) => (
          <button
            key={agent.id}
            type="button"
            onClick={() => onSelect(agent.id)}
            title={`打开 ${agent.name} 的聊天`}
            className="pointer-events-auto flex max-w-[min(22rem,100%)] items-center gap-2 rounded-full border bg-zinc-950/85 py-1 pl-1 pr-3 text-xs shadow-xl backdrop-blur hover:bg-zinc-900"
            style={{ borderColor: agent.state === "acting" ? agent.avatar.color : "rgb(255 255 255 / 0.12)" }}
          >
            <AgentAvatar name={agent.name} avatar={agent.avatar} size="sm" className={agent.state === "acting" ? "animate-pulse" : ""} />
            <span className="shrink-0 font-medium text-zinc-100">{agent.name}</span>
            <span className={`shrink-0 ${agent.state === "request" ? "text-amber-300" : agent.state === "acting" ? "text-zinc-200" : "text-zinc-500"}`}>
              {STATE_TEXT[agent.state]}
              {agent.state === "waiting" && agent.waiting ? ` #${agent.waiting}` : ""}
            </span>
            {agent.state !== "waiting" && <span className="min-w-0 truncate text-zinc-400">{agent.activity}</span>}
          </button>
        ))}
      </div>
    </div>
  );
}
