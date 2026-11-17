"use client";

import { useMemo, useState } from "react";

import { ChatPanel } from "@/components/chat/chat-panel";
import { DesktopApp, type DesktopAgentProps } from "@/components/desktop-app";
import { useAgent } from "@/components/use-agent";
import type { ToolRun } from "@/lib/agent/protocol";

/** Chat with the agent on the left, the live desktop it works on to the right. */
export function Workspace() {
  const agent = useAgent();
  const { state, send } = agent;
  const [chatOpen, setChatOpen] = useState(true);
  const [mobileView, setMobileView] = useState<"chat" | "desktop">("chat");

  const latestTool = useMemo<ToolRun | null>(() => {
    const runs = Object.values(state?.transcript.tools ?? {});
    return runs.reduce<ToolRun | null>((latest, run) => (!latest || run.startedAt >= latest.startedAt ? run : latest), null);
  }, [state?.transcript.tools]);

  const desktopAgent: DesktopAgentProps | undefined = state
    ? {
        active: state.status === "running",
        userControl: state.userControl,
        tool: state.status === "running" ? latestTool : null,
        awaitingApproval: Boolean(
          latestTool && state.pendingRequests.some((r) => r.approval?.toolCallId === latestTool.toolCallId),
        ),
        onTakeOver: () => send({ type: "take_over" }),
        onHandBack: () => send({ type: "hand_back" }),
      }
    : undefined;

  return (
    <div className="flex h-dvh overflow-hidden bg-zinc-950 text-zinc-100">
      <aside
        className={`h-full w-full shrink-0 border-r border-white/10 md:w-[420px] ${
          mobileView === "chat" ? "block" : "hidden"
        } ${chatOpen ? "md:block" : "md:hidden"}`}
      >
        <ChatPanel agent={agent} onShowDesktop={() => setMobileView("desktop")} />
      </aside>
      <section className={`h-full min-w-0 flex-1 ${mobileView === "desktop" ? "block" : "hidden"} md:block`}>
        <DesktopApp
          agent={desktopAgent}
          chatOpen={chatOpen}
          onToggleChat={() => setChatOpen(!chatOpen)}
          onShowChat={() => setMobileView("chat")}
        />
      </section>
    </div>
  );
}
