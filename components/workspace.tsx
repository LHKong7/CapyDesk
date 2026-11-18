"use client";

import { Settings2 } from "lucide-react";
import { useMemo, useState } from "react";

import { AgentRail } from "@/components/agents/agent-rail";
import { AgentSettingsDialog, CreateAgentDialog } from "@/components/agents/agent-settings";
import { AgentSwitcher } from "@/components/agents/agent-switcher";
import { ApprovalInbox } from "@/components/agents/approval-inbox";
import { ChatPanel, IconButton } from "@/components/chat/chat-panel";
import { DesktopApp, type DesktopAgentProps } from "@/components/desktop-app";
import { useAgents } from "@/components/use-agents";
import type { ToolRun } from "@/lib/agent/protocol";

/** Agents on the left (wide screens), the selected agent's chat, and the live desktop on the right. */
export function Workspace() {
  const hub = useAgents();
  const { agent, agents, selectedId, select } = hub;
  const { state, send } = agent;
  const [chatOpen, setChatOpen] = useState(true);
  const [mobileView, setMobileView] = useState<"chat" | "desktop">("chat");
  const [dialog, setDialog] = useState<"settings" | "create" | null>(null);

  const latestTool = useMemo<ToolRun | null>(() => {
    const runs = Object.values(state?.transcript.tools ?? {});
    return runs.reduce<ToolRun | null>((latest, run) => (!latest || run.startedAt >= latest.startedAt ? run : latest), null);
  }, [state?.transcript.tools]);

  const sharesDesktop = state?.profile?.desktop?.mode !== "none";
  const desktopAgent: DesktopAgentProps | undefined = state
    ? {
        active: state.status === "running" && sharesDesktop,
        userControl: state.userControl,
        tool: state.status === "running" && sharesDesktop ? latestTool : null,
        awaitingApproval: Boolean(
          latestTool && state.pendingRequests.some((r) => r.approval?.toolCallId === latestTool.toolCallId),
        ),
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
            <AgentSwitcher agents={agents} selectedId={selectedId} onSelect={select} onCreate={() => setDialog("create")} />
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
          onCreate={(input) => {
            if (hub.createAgent(input)) setDialog(null);
          }}
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  );
}
