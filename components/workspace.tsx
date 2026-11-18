"use client";

import { Settings2 } from "lucide-react";
import { useMemo, useState } from "react";

import type { OverlayMark, OverlayWindow } from "@/components/agent-overlay";

import { agentActivity, AgentRail } from "@/components/agents/agent-rail";
import { AgentSettingsDialog, CreateAgentDialog } from "@/components/agents/agent-settings";
import { AgentSwitcher } from "@/components/agents/agent-switcher";
import { SkillLibraryDialog } from "@/components/agents/skill-library";
import { ApprovalInbox } from "@/components/agents/approval-inbox";
import { ChatPanel, IconButton } from "@/components/chat/chat-panel";
import { DesktopApp, type DesktopAgentProps } from "@/components/desktop-app";
import type { DesktopAgentChip } from "@/components/desktop-status";
import { useAgents } from "@/components/use-agents";
import type { AgentSummary, DesktopWindowInfo } from "@/lib/agent/protocol";

/** Agents on the left (wide screens), the selected agent's chat, and the live desktop on the right. */
export function Workspace() {
  const hub = useAgents();
  const { agent, agents, selectedId, select } = hub;
  const { state, send } = agent;
  const [chatOpen, setChatOpen] = useState(true);
  const [mobileView, setMobileView] = useState<"chat" | "desktop">("chat");
  const [dialog, setDialog] = useState<"settings" | "create" | "skills" | null>(null);

  const desktopView = useMemo(() => sharedDesktopView(agents ?? [], hub.windows), [agents, hub.windows]);
  const desktopAgent: DesktopAgentProps | undefined = agents
    ? {
        ...desktopView,
        userControl: Boolean(state?.userControl) || desktopView.userControl,
        onSelectAgent: (id) => {
          select(id);
          setMobileView("chat");
        },
        onTakeOver: () => send({ type: "take_over" }),
        onHandBack: () => send({ type: "hand_back" }),
      }
    : undefined;

  const profile = state?.profile;
  const summary = agents?.find((item) => item.id === selectedId);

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
      <section className={`h-full min-w-0 flex-1 ${mobileView === "desktop" ? "block" : "hidden"} md:block`}>
        <DesktopApp
          agent={desktopAgent}
          chatOpen={chatOpen}
          onToggleChat={() => setChatOpen(!chatOpen)}
          onShowChat={() => setMobileView("chat")}
        />
      </section>

      {dialog === "settings" && profile && (
        <AgentSettingsDialog
          key={profile.id}
          profile={profile}
          pendingRestart={Boolean(summary?.pendingRestart)}
          skills={hub.skills}
          onOpenSkills={() => setDialog("skills")}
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
          onCreate={(input) => {
            if (hub.createAgent(input)) setDialog(null);
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === "skills" && (
        <SkillLibraryDialog skills={hub.skills} agents={agents} request={hub.request} onClose={() => setDialog(null)} />
      )}
    </div>
  );
}

/** What the shared desktop shows about the agents working on it. */
function sharedDesktopView(agents: AgentSummary[], windows: DesktopWindowInfo[]) {
  const shared = agents.filter((agent) => agent.desktop.mode === "shared");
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
