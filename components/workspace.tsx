"use client";

import { FolderTree, Monitor, Settings2 } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";

import type { OverlayMark, OverlayWindow } from "@/components/agent-overlay";

import { AgentAvatar } from "@/components/agents/agent-avatar";
import { agentActivity, AgentRail } from "@/components/agents/agent-rail";
import { AgentSettingsDialog, CreateAgentDialog } from "@/components/agents/agent-settings";
import { AgentSwitcher } from "@/components/agents/agent-switcher";
import { SkillLibraryDialog } from "@/components/agents/skill-library";
import { ApprovalInbox } from "@/components/agents/approval-inbox";
import { ChatPanel, IconButton } from "@/components/chat/chat-panel";
import { DesktopApp, type DesktopAgentProps } from "@/components/desktop-app";
import type { DesktopAgentChip } from "@/components/desktop-status";
import { FilePanel, type PanelWorkspace } from "@/components/files/file-panel";
import { useAgents } from "@/components/use-agents";
import { WorkspacesDialog } from "@/components/workspaces/workspaces-dialog";
import type { AgentProfile } from "@/lib/agent/agent-config";
import type { AgentSummary, DesktopWindowInfo } from "@/lib/agent/protocol";
import { HOME_WORKSPACE_ID, type WorkspaceSummary } from "@/lib/workspace/workspace-config";

/** Agents on the left (wide screens), the selected agent's chat, and the live desktop on the right. */
export function Workspace() {
  const hub = useAgents();
  const { agent, agents, selectedId, select } = hub;
  const { state } = agent;
  const [chatOpen, setChatOpen] = useState(true);
  const [mobileView, setMobileView] = useState<"chat" | "desktop">("chat");
  const [dialog, setDialog] = useState<"settings" | "create" | "skills" | "workspaces" | null>(null);
  const [rightTab, setRightTab] = useState<"desktop" | "files">("desktop");
  const [desktopTab, setDesktopTab] = useState(SHARED_DESKTOP);
  const dedicated = (agents ?? []).filter((item) => item.desktop.mode === "dedicated");
  // The desktop view follows the selected agent to the desktop it works on: when
  // another agent is selected, or its desktop setting becomes known or changes.
  const selectedMode = agents?.find((item) => item.id === selectedId)?.desktop.mode;
  const followKey = `${selectedId}:${selectedMode ?? ""}`;
  const [followed, setFollowed] = useState(followKey);
  if (followed !== followKey) {
    setFollowed(followKey);
    if (selectedMode === "dedicated") setDesktopTab(selectedId);
    else if (selectedMode === "shared") setDesktopTab(SHARED_DESKTOP);
  }
  const shownDesktop = desktopTab === SHARED_DESKTOP || dedicated.some((item) => item.id === desktopTab) ? desktopTab : SHARED_DESKTOP;

  const desktopView = useMemo(() => desktopViewOf(shownDesktop, agents ?? [], hub.windows), [shownDesktop, agents, hub.windows]);
  const desktopTarget = shownDesktop === SHARED_DESKTOP ? {} : { desktopId: shownDesktop };
  const desktopAgent: DesktopAgentProps | undefined = agents
    ? {
        ...desktopView,
        userControl: Boolean(state?.userControl) || desktopView.userControl,
        onSelectAgent: (id) => {
          select(id);
          setMobileView("chat");
        },
        onTakeOver: () => hub.sendRaw({ type: "take_over", ...desktopTarget }),
        onHandBack: () => hub.sendRaw({ type: "hand_back", ...desktopTarget }),
      }
    : undefined;

  const profile = state?.profile;
  const summary = agents?.find((item) => item.id === selectedId);
  const panelWorkspaces = useMemo(() => agentWorkspaces(profile, hub.workspaces), [profile, hub.workspaces]);

  return (
    <div className="flex h-dvh overflow-hidden bg-zinc-950 text-zinc-100">
      <div className={`hidden h-full ${chatOpen ? "md:block" : ""}`}>
        <AgentRail
          agents={agents}
          selectedId={selectedId}
          resources={hub.resources}
          onSelect={select}
          onCreate={() => setDialog("create")}
          onOpenSkills={() => setDialog("skills")}
          onOpenWorkspaces={() => setDialog("workspaces")}
        />
      </div>
      <aside
        className={`h-full w-full shrink-0 border-r border-white/10 md:w-[420px] ${
          mobileView === "chat" ? "block" : "hidden"
        } ${chatOpen ? "md:block" : "md:hidden"}`}
      >
        <ChatPanel
          agent={agent}
          onShowDesktop={() => setMobileView("desktop")}
          title={
            <AgentSwitcher
              agents={agents}
              selectedId={selectedId}
              onSelect={select}
              onCreate={() => setDialog("create")}
              onOpenSkills={() => setDialog("skills")}
              onOpenWorkspaces={() => setDialog("workspaces")}
            />
          }
          headerActions={
            <>
              <ApprovalInbox
                agents={agents}
                excludeId={selectedId}
                onRespond={(agentId, id, response) => hub.sendRaw({ type: "ui_response", agentId, id, ...response })}
                onOpen={select}
              />
              <IconButton title="Agent 设置" onClick={() => setDialog("settings")} disabled={!profile}>
                <Settings2 className="size-4" />
              </IconButton>
            </>
          }
        />
      </aside>
      <section className={`h-full min-w-0 flex-1 flex-col ${mobileView === "desktop" ? "flex" : "hidden"} md:flex`}>
        <RightTabs current={rightTab} onPick={setRightTab} />
        <div className={`min-h-0 flex-1 ${rightTab === "desktop" ? "" : "hidden"}`}>
          <DesktopApp
            key={shownDesktop}
            desktopId={shownDesktop}
            tabs={
              dedicated.length > 0 ? (
                <DesktopTabs current={shownDesktop} dedicated={dedicated} onPick={setDesktopTab} />
              ) : undefined
            }
            agent={desktopAgent}
            chatOpen={chatOpen}
            onToggleChat={() => setChatOpen(!chatOpen)}
            onShowChat={() => setMobileView("chat")}
          />
        </div>
        {rightTab === "files" && (
          <div className="min-h-0 flex-1">
            <FilePanel
              key={selectedId}
              workspaces={panelWorkspaces}
              request={hub.request}
              onShowChat={() => setMobileView("chat")}
            />
          </div>
        )}
      </section>

      {dialog === "settings" && profile && (
        <AgentSettingsDialog
          key={profile.id}
          profile={profile}
          pendingRestart={Boolean(summary?.pendingRestart)}
          skills={hub.skills}
          maxDesktops={hub.resources?.maxDesktops ?? 0}
          workspaces={hub.workspaces}
          usage={summary?.usage}
          onOpenSkills={() => setDialog("skills")}
          onOpenWorkspaces={() => setDialog("workspaces")}
          onSave={(input) => {
            if (hub.sendRaw({ type: "update_agent", agentId: profile.id, profile: input })) setDialog(null);
          }}
          onDuplicate={() => {
            if (hub.duplicateAgent(profile.id)) setDialog(null);
          }}
          onDelete={() => {
            if (hub.sendRaw({ type: "delete_agent", agentId: profile.id })) setDialog(null);
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === "create" && (
        <CreateAgentDialog
          skills={hub.skills}
          maxDesktops={hub.resources?.maxDesktops ?? 0}
          workspaces={hub.workspaces}
          onCreate={(input) => {
            if (hub.createAgent(input)) setDialog(null);
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === "skills" && (
        <SkillLibraryDialog skills={hub.skills} agents={agents} request={hub.request} onClose={() => setDialog(null)} />
      )}
      {dialog === "workspaces" && (
        <WorkspacesDialog workspaces={hub.workspaces} request={hub.request} onClose={() => setDialog(null)} />
      )}
    </div>
  );
}

const SHARED_DESKTOP = "main";

/** The workspaces an agent uses, as the file panel offers them. */
function agentWorkspaces(profile: AgentProfile | undefined, all: WorkspaceSummary[]): PanelWorkspace[] {
  if (!profile) return [];
  const grants = profile.workspaces
    ? [{ id: profile.workspaces.primary, access: "write" as const, primary: true }, ...(profile.workspaces.extra ?? [])]
    : [{ id: HOME_WORKSPACE_ID, access: "write" as const, primary: true }];
  return grants.flatMap((grant) => {
    const workspace = all.find((item) => item.id === grant.id);
    return workspace ? [{ id: workspace.id, name: workspace.name, access: grant.access, primary: "primary" in grant ? grant.primary : undefined }] : [];
  });
}

/** Desktop or files, on the right. */
function RightTabs({ current, onPick, extra }: { current: "desktop" | "files"; onPick: (tab: "desktop" | "files") => void; extra?: ReactNode }) {
  const tab = (active: boolean) =>
    `flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs ${active ? "bg-white/10 text-white" : "text-zinc-400 hover:bg-white/5 hover:text-zinc-200"}`;
  return (
    <div role="tablist" aria-label="右侧视图" className="flex h-9 shrink-0 items-center gap-1 border-b border-white/10 bg-zinc-900 px-2">
      <button type="button" role="tab" aria-selected={current === "desktop"} onClick={() => onPick("desktop")} className={tab(current === "desktop")}>
        <Monitor className="size-3.5" /> 桌面
      </button>
      <button type="button" role="tab" aria-selected={current === "files"} onClick={() => onPick("files")} className={tab(current === "files")}>
        <FolderTree className="size-3.5" /> 文件
      </button>
      {extra}
    </div>
  );
}

/** One tab per desktop: the shared one and each dedicated desktop. */
function DesktopTabs({ current, dedicated, onPick }: {
  current: string;
  dedicated: AgentSummary[];
  onPick: (id: string) => void;
}) {
  const tab = (active: boolean) =>
    `flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 text-xs ${active ? "bg-white/10 text-white" : "text-zinc-400 hover:bg-white/5 hover:text-zinc-200"}`;
  return (
    <div role="tablist" aria-label="桌面" className="flex h-9 shrink-0 items-center gap-1 overflow-x-auto border-b border-white/10 bg-zinc-900 px-2">
      <button type="button" role="tab" aria-selected={current === SHARED_DESKTOP} onClick={() => onPick(SHARED_DESKTOP)} className={tab(current === SHARED_DESKTOP)}>
        <Monitor className="size-3.5" /> 共享桌面
      </button>
      {dedicated.map((agent) => (
        <button key={agent.id} type="button" role="tab" aria-selected={current === agent.id} onClick={() => onPick(agent.id)} className={tab(current === agent.id)}>
          <AgentAvatar name={agent.name} avatar={agent.avatar} size="sm" className="!size-4 text-[9px]" />
          {agent.name}
        </button>
      ))}
    </div>
  );
}

/** What a desktop shows about the agents working on it: the shared one, or one agent's own. */
function desktopViewOf(desktopId: string, agents: AgentSummary[], windows: DesktopWindowInfo[]) {
  const shared = agents.filter((agent) => agent.desktop.id === desktopId);
  // Window tracking covers the shared desktop.
  if (desktopId !== SHARED_DESKTOP) windows = [];
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  const tag = (id: string | undefined) => {
    const agent = id ? byId.get(id) : undefined;
    return agent && { name: agent.name, emoji: agent.avatar.emoji, color: agent.avatar.color };
  };

  const marks: OverlayMark[] = shared.flatMap((agent) => {
    const step = agent.step;
    if (!step) return [];
    const running = agent.status === "running" && step.status === "running";
    return [{
      id: step.toolCallId,
      agentName: agent.name,
      emoji: agent.avatar.emoji,
      color: agent.avatar.color,
      toolName: step.toolName,
      args: step.args,
      running,
      endedAt: running ? undefined : step.startedAt + (step.durationMs ?? 0),
    }];
  });

  const tagged: OverlayWindow[] = windows.map((window) => ({
    id: window.id,
    x: window.x,
    y: window.y,
    width: window.width,
    height: window.height,
    owner: tag(window.owner),
    actor: tag(window.actor),
  }));

  const chips: DesktopAgentChip[] = shared
    .filter((agent) => agent.status === "running" || agent.requests.length > 0 || agent.lease?.holding || agent.lease?.waiting)
    .map((agent) => ({
      id: agent.id,
      name: agent.name,
      avatar: agent.avatar,
      activity: agentActivity(agent),
      state: agent.requests.length ? "request" : agent.lease?.holding ? "acting" : agent.lease?.waiting ? "waiting" : "busy",
      waiting: agent.lease?.waiting,
    }));

  return {
    active: shared.some((agent) => agent.status === "running"),
    userControl: shared.some((agent) => agent.userControl),
    actingName: shared.find((agent) => agent.lease?.holding)?.name,
    marks,
    windows: tagged,
    chips,
  };
}
