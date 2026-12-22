"use client";

import { BarChart3, BookOpen, CalendarClock, FolderTree, HardDrive, Kanban, LayoutGrid, Library, LogOut, MessageSquare, Monitor, UserRound } from "lucide-react";
import { useState, type ReactNode } from "react";

import { Popover } from "./popover";

export type MobileTab = "chat" | "desktop" | "files";

const TABS: { id: MobileTab; label: string; icon: ReactNode }[] = [
  { id: "chat", label: "聊天", icon: <MessageSquare className="size-5" /> },
  { id: "desktop", label: "桌面", icon: <Monitor className="size-5" /> },
  { id: "files", label: "文件", icon: <FolderTree className="size-5" /> },
];

/**
 * The navigation bar of phones (`phone:`), along the bottom or, on its side,
 * along the left: the three views the wide layout shows next to each other,
 * and "更多" with what the agent list has at its foot there. It makes room
 * for the on-screen keyboard.
 */
export function MobileNav({ current, onPick, requests, profilePending, onOpenSkills, onOpenKnowledge, onOpenWorkspaces, onOpenUsage, onOpenTasks, onOpenBoard, onOpenProfile, onSignOut }: {
  current: MobileTab;
  onPick: (tab: MobileTab) => void;
  /** Approvals and questions waiting for the user, shown on 聊天 while another view is open. */
  requests: number;
  /** Proposals for the user profile waiting for the user. */
  profilePending: number;
  onOpenSkills: () => void;
  onOpenKnowledge: () => void;
  onOpenWorkspaces: () => void;
  onOpenUsage: () => void;
  onOpenTasks: () => void;
  onOpenBoard: () => void;
  onOpenProfile: () => void;
  /** Shown when the server asks for an access code (components/access.ts). */
  onSignOut?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const tools: { label: string; icon: ReactNode; onClick: () => void; count?: number }[] = [
    { label: "技能库", icon: <BookOpen className="size-5" />, onClick: onOpenSkills },
    { label: "知识库", icon: <Library className="size-5" />, onClick: onOpenKnowledge },
    { label: "工作区", icon: <HardDrive className="size-5" />, onClick: onOpenWorkspaces },
    { label: "用户资料", icon: <UserRound className="size-5" />, onClick: onOpenProfile, count: profilePending },
    { label: "定时任务", icon: <CalendarClock className="size-5" />, onClick: onOpenTasks },
    { label: "任务看板", icon: <Kanban className="size-5" />, onClick: onOpenBoard },
    { label: "用量", icon: <BarChart3 className="size-5" />, onClick: onOpenUsage },
    ...(onSignOut ? [{ label: "退出登录", icon: <LogOut className="size-5" />, onClick: onSignOut }] : []),
  ];
  return (
    <nav aria-label="主导航" className="shrink-0 border-white/10 bg-zinc-900 wide:hidden keyboard:hidden portrait:border-t portrait:pb-[env(safe-area-inset-bottom)] landscape:order-first landscape:border-r landscape:pl-[env(safe-area-inset-left)]">
      <div className="flex portrait:h-14 landscape:h-full landscape:w-16 landscape:flex-col">
        {TABS.map((tab) => (
          <NavButton key={tab.id} label={tab.label} active={!open && current === tab.id} count={tab.id === "chat" && current !== "chat" ? requests : 0} onClick={() => onPick(tab.id)}>
            {tab.icon}
          </NavButton>
        ))}
        <NavButton label="更多" active={open} expanded={open} count={profilePending} onClick={() => setOpen(true)}>
          <LayoutGrid className="size-5" />
        </NavButton>
      </div>
      {open && (
        <Popover role="menu" title="更多" onClose={() => setOpen(false)}>
          <div className="grid grid-cols-4 gap-y-2">
            {tools.map((tool) => (
              <button
                key={tool.label}
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  tool.onClick();
                }}
                className="flex flex-col items-center gap-1.5 rounded-xl py-2 text-xs text-zinc-300 active:bg-white/5"
              >
                <span className="relative flex size-12 items-center justify-center rounded-2xl bg-white/5 text-zinc-200">
                  {tool.icon}
                  <NavCount count={tool.count} />
                </span>
                {tool.label}
              </button>
            ))}
          </div>
        </Popover>
      )}
    </nav>
  );
}

function NavButton({ label, active, expanded, count, onClick, children }: {
  label: string;
  active: boolean;
  /** For the button that opens a menu. */
  expanded?: boolean;
  count: number;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={count ? `${label}，${count} 个待处理` : label}
      {...(expanded === undefined ? { "aria-current": active ? "page" as const : undefined } : { "aria-haspopup": "menu" as const, "aria-expanded": expanded })}
      onClick={onClick}
      className={`flex flex-1 flex-col items-center justify-center gap-0.5 text-[11px] ${active ? "text-sky-300" : "text-zinc-400"}`}
    >
      <span className="relative">
        {children}
        <NavCount count={count} />
      </span>
      {label}
    </button>
  );
}

function NavCount({ count = 0 }: { count?: number }) {
  if (!count) return null;
  return (
    <span aria-hidden className="absolute -right-2 -top-1 rounded-full bg-amber-400 px-1 text-[10px] font-semibold leading-4 text-zinc-950">
      {count > 99 ? "99+" : count}
    </span>
  );
}
