"use client";

import { ArrowLeft, Brain, FlaskConical, FolderTree, Inbox, Monitor, Moon, Settings2, SquarePlus, UserRound, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";

import { signOut, useAccessStatus } from "@/components/access";
import type { OverlayMark, OverlayWindow } from "@/components/agent-overlay";

import { AgentAvatar } from "@/components/agents/agent-avatar";
import { agentActivity, agentLabel, AgentRail, isOwnAgent } from "@/components/agents/agent-rail";
import { AgentSettingsDialog, CreateAgentDialog } from "@/components/agents/agent-settings";
import { AgentTestDialog } from "@/components/agents/agent-test-dialog";
import { AgentSwitcher } from "@/components/agents/agent-switcher";
import { SkillLibraryDialog } from "@/components/agents/skill-library";
import { ApprovalInbox, ApprovalInboxContent, pendingAgents } from "@/components/agents/approval-inbox";
import { FileLinkContext, toBase64, type UploadFiles } from "@/components/chat/attachments";
import { VoiceContext } from "@/components/chat/voice";
import { ChatPanel, IconButton, type ChatHeaderAction } from "@/components/chat/chat-panel";
import { MemoryUndoContext, OpenTabContext, PathLabelContext } from "@/components/chat/tool-card";
import { DesktopApp, type DesktopAgentProps } from "@/components/desktop-app";
import type { DesktopAgentChip } from "@/components/desktop-status";
import { FilePanel, type PanelWorkspace } from "@/components/files/file-panel";
import { GroupChat } from "@/components/groups/group-chat";
import { defaultGroupInput, GroupSettingsDialog } from "@/components/groups/group-settings";
import { MobileNav } from "@/components/mobile-nav";
import { useAgents } from "@/components/use-agents";
import { WorkspaceLayout } from "@/components/workspace-layout";
import { WorkspacesDialog } from "@/components/workspaces/workspaces-dialog";
import { KnowledgeDialog } from "@/components/knowledge/knowledge-dialog";
import { UsageDialog } from "@/components/usage/usage-dialog";
import { SessionsDialog } from "@/components/chat/sessions-dialog";
import { MemoryDialog, type MemoryView } from "@/components/memory/memory-dialog";
import { dreamCountsText } from "@/components/memory/dreams";
import { ProfileDialog, type ProfileView } from "@/components/profile/profile-dialog";
import { SessionTabs, tabName, tabsOf, tabTitle, userTabCount } from "@/components/chat/session-tabs";
import { RunReportDialog } from "@/components/reports/run-report-dialog";
import { BoardDialog } from "@/components/tasks/board-dialog";
import { TasksDialog } from "@/components/tasks/tasks-dialog";
import { RunReportContext } from "@/components/reports/report-context";
import type { ReportTarget } from "@/lib/agent/protocol";
import { localDay, type UsageReport } from "@/lib/usage/usage-config";
import { UPLOAD_FOLDER } from "@/lib/agent/attachments";
import type { AgentSummary, DesktopWindowInfo, LaterChange, McpServerList, SkillInput } from "@/lib/agent/protocol";
import type { DreamState, DreamSuggestion } from "@/lib/memory/memory-config";
import { isValidCron } from "@/lib/tasks/cron";
import { maxSessions, parseTabInstanceId } from "@/lib/agent/agent-config";
import { MEMORY_LIMITS } from "@/lib/memory/memory-config";
import { memberInstanceId, type GroupInput, type GroupSummary } from "@/lib/group/group-config";
import type { WorkspaceSummary } from "@/lib/workspace/workspace-config";

/** Agents and groups on the left (wide screens), the selected chat, and the live desktop or files on the right. */
export function Workspace() {
  const hub = useAgents();
  /** The server asks for an access code: offer to sign out. */
  const onSignOut = useAccessStatus()?.enabled ? () => void signOut() : undefined;
  const { agent, agents, selectedId, select } = hub;
  const { state } = agent;
  const [mobileView, setMobileView] = useState<"chat" | "desktop">("chat");
  const [dialog, setDialog] = useState<"settings" | "test" | "create" | "skills" | "knowledge" | "workspaces" | "group" | "create-group" | "usage" | "sessions" | "memory" | "profile" | "tasks" | "board" | null>(null);
  /** The user profile page's first tab (its proposals, when opened from their badge). */
  const [profileView, setProfileView] = useState<ProfileView>("basics");
  /** The memory panel's first page (梦境, from the chat's banner). */
  const [memoryView, setMemoryView] = useState<MemoryView>("active");
  /** A dream's suggestion, opened in the task or skill dialog. */
  const [taskPrefill, setTaskPrefill] = useState<{ name: string; agentId: string; prompt: string; cron?: string } | null>(null);
  const [skillPrefill, setSkillPrefill] = useState<SkillInput | null>(null);
  const [rightTab, setRightTab] = useState<"desktop" | "files">("desktop");
  const [desktopTab, setDesktopTab] = useState(SHARED_DESKTOP);
  /** The run report shown, if any. */
  const [reportTarget, setReportTarget] = useState<ReportTarget | null>(null);
  /** In a group: the member whose work is open ("查看工作过程"), shown instead of the group chat. */
  const [memberView, setMemberView] = useState<string | null>(null);
  const groupSummary = hub.group ? hub.groups.find((item) => item.id === hub.group!.id) ?? null : null;
  const inGroup = Boolean(hub.group);
  const showingMember = inGroup && memberView !== null && memberView === selectedId;
  const unread = useUnread(hub.groups, hub.group && !showingMember ? hub.group : null);

  const dedicated = uniqueDesktops((agents ?? []).filter((item) => item.desktop.mode === "dedicated"));
  // The desktop view follows the selected agent to the desktop it works on: when
  // another agent is selected, or its desktop setting becomes known or changes.
  const selectedSummary = agents?.find((item) => item.id === selectedId);
  const selectedMode = selectedSummary?.desktop.mode;
  const followKey = `${selectedId}:${selectedMode ?? ""}`;
  const [followed, setFollowed] = useState(followKey);
  if (followed !== followKey) {
    setFollowed(followKey);
    if (selectedMode === "dedicated" && selectedSummary?.desktop.id) setDesktopTab(selectedSummary.desktop.id);
    else if (selectedMode === "shared") setDesktopTab(SHARED_DESKTOP);
  }
  const shownDesktop = desktopTab === SHARED_DESKTOP || dedicated.some((item) => item.desktop.id === desktopTab) ? desktopTab : SHARED_DESKTOP;

  const desktopView = useMemo(() => desktopViewOf(shownDesktop, agents ?? [], hub.windows), [shownDesktop, agents, hub.windows]);
  const desktopTarget = shownDesktop === SHARED_DESKTOP ? {} : { desktopId: shownDesktop };

  const selectAgent = (id: string) => {
    const member = agents?.find((item) => item.id === id)?.group;
    if (member) {
      // A member instance (from the inbox or the desktop): open it inside its group.
      hub.openGroup(member.id);
      setMemberView(id);
    } else {
      hub.openGroup(null);
      setMemberView(null);
    }
    select(id);
    setMobileView("chat");
  };
  // The tab last open for each agent: choosing the agent again (rail, switcher) goes back to it.
  const lastTabs = useRef<Record<string, string>>({});
  useEffect(() => {
    const base = parseTabInstanceId(selectedId)?.agentId;
    if (base) lastTabs.current[base] = selectedId;
    else lastTabs.current[selectedId] = selectedId;
  }, [selectedId]);
  const chooseAgent = (id: string) => {
    const last = lastTabs.current[id];
    selectAgent(last && agents?.some((item) => item.id === last && item.tab?.agentId === id) ? last : id);
  };
  const openGroup = (id: string) => {
    hub.openGroup(id);
    setMemberView(null);
    setMobileView("chat");
  };
  const openMember = (agentId: string) => {
    if (!hub.group) return;
    const id = memberInstanceId(hub.group.id, agentId);
    setMemberView(id);
    select(id);
  };

  const desktopAgent: DesktopAgentProps | undefined = agents
    ? {
        ...desktopView,
        userControl: Boolean(state?.userControl) || desktopView.userControl,
        onSelectAgent: selectAgent,
        onTakeOver: () => hub.sendRaw({ type: "take_over", ...desktopTarget }),
        onHandBack: () => hub.sendRaw({ type: "hand_back", ...desktopTarget }),
      }
    : undefined;

  const profile = state?.profile;
  const summary = agents?.find((item) => item.id === selectedId);
  // The agent (or a member of the open group) is kept to its workspaces, which the sandbox can't enforce here.
  const bounded = inGroup && !showingMember
    ? (agents ?? []).some((item) => item.group?.id === hub.group?.id && item.boundary !== "off")
    : summary?.boundary !== undefined && summary.boundary !== "off";
  const own = (agents ?? []).filter(isOwnAgent);
  // The agent's chat tabs (its own and its session instances), when an agent of the user's is open.
  const baseId = summary?.tab?.agentId ?? (summary && isOwnAgent(summary) ? summary.id : null);
  /** The agent itself, when one of its tabs is open (its dreams are on it). */
  const baseSummary = baseId ? agents?.find((item) => item.id === baseId) : undefined;
  const agentTabs = baseId ? tabsOf(agents, baseId) : [];
  // Sub-sessions don't count toward the agent's tab limit.
  const userTabs = userTabCount(agentTabs);
  const tabLimit = state?.profile ? maxSessions(state.profile) : userTabs + 1;
  const [tabError, setTabError] = useState<string | null>(null);
  const panelWorkspaces = useMemo(() => {
    if (groupSummary && !showingMember) {
      // The group's own workspaces: the group workspace (NOTES.md first) and the others.
      const grants = [
        ...(groupSummary.workspace ? [{ id: groupSummary.workspace, access: "write" as const, primary: true }] : []),
        ...(groupSummary.extraWorkspaces ?? []),
      ];
      return panelOf(grants, hub.workspaces, hub.versions);
    }
    return panelOf(summary?.workspaces ?? [], hub.workspaces, hub.versions);
  }, [groupSummary, showingMember, summary, hub.workspaces, hub.versions]);

  // File names in group messages open in the file panel: relative ones in the group workspace.
  const [reveal, setReveal] = useState<{ workspaceId: string; path: string } | null>(null);
  const clearReveal = useCallback(() => setReveal(null), []);
  const groupFile = useMemo(() => {
    const roots = panelWorkspaces.flatMap((item) => {
      const workspace = hub.workspaces.find((candidate) => candidate.id === item.id);
      return workspace ? [{ id: workspace.id, path: workspace.path.replace(/\/+$/, ""), primary: item.primary }] : [];
    });
    const primary = roots.find((root) => root.primary) ?? roots[0];
    return (input: string): { workspaceId: string; path: string } | null => {
      if (input.startsWith("/")) {
        const match = roots.filter((root) => input.startsWith(`${root.path}/`)).sort((a, b) => b.path.length - a.path.length)[0];
        return match ? { workspaceId: match.id, path: input.slice(match.path.length + 1) } : null;
      }
      const relative = input.replace(/^(\.\/)+/, "");
      if (!primary || input.startsWith("~") || relative.split("/").includes("..")) return null;
      return { workspaceId: primary.id, path: relative };
    };
  }, [panelWorkspaces, hub.workspaces]);
  const openReport = useCallback((entryId: string) => setReportTarget({ agentId: selectedId, entryId }), [selectedId]);
  const canOpenGroupFile = useCallback((path: string) => groupFile(path) !== null, [groupFile]);
  const openGroupFile = useCallback((path: string) => {
    const target = groupFile(path);
    if (!target) return;
    setReveal(target);
    setRightTab("files");
    setMobileView("desktop");
  }, [groupFile]);

  // Tool cards name files by workspace: "工作区名 / 相对路径".
  const pathLabel = useMemo(() => workspacePathLabel(summary?.workspaces ?? [], hub.workspaces), [summary?.workspaces, hub.workspaces]);
  // A memory_save card's 撤销 (the memory is the agent's, whichever tab asks).
  const undoMemory = useCallback(async (change: { id: string; commit: string; revision: number }) => {
    await hub.request({ type: "memory_undo", agentId: selectedId, ...change });
  }, [hub, selectedId]);
  /** A sub-session's tab: one conversation, no history to switch to (docs/multi-session-memory-design.md, part 6). */
  const subTab = Boolean(summary?.tab?.parent);
  const { request } = hub;
  const spent = useAgentSpent(request, dialog === "settings" ? profile?.id ?? null : null);
  const listMcpServers = useCallback(() => request<McpServerList>({ type: "list_mcp_servers" }), [request]);
  const fileLinks = useMemo(() => ({ canOpen: canOpenGroupFile, open: openGroupFile }), [canOpenGroupFile, openGroupFile]);
  const voice = useMemo(() => ({
    settings: hub.voice,
    transcribe: async (data: string, model?: { provider: string; id: string }) =>
      (await request<{ text: string }>({ type: "transcribe", data, ...(model ? { model: { provider: model.provider, id: model.id } } : {}) })).text,
  }), [hub.voice, request]);

  // Files attached in the chat go into its working directory: the agent's primary workspace, or the group workspace.
  const uploadTarget = panelWorkspaces.find((item) => item.primary)?.id;
  const upload = useMemo<UploadFiles | undefined>(() => uploadTarget ? async (files) => {
    const paths: string[] = [];
    for (const file of files) {
      const data = toBase64(await file.arrayBuffer());
      const saved = await request<{ path: string }>({ type: "upload_file", workspaceId: uploadTarget, path: UPLOAD_FOLDER, name: file.name, data, unique: true });
      paths.push(saved.path);
    }
    return paths;
  } : undefined, [uploadTarget, request]);

  const openProfile = (view: ProfileView = "basics") => {
    setProfileView(view);
    setDialog("profile");
  };
  const openMemory = (view: MemoryView = "active") => {
    setMemoryView(view);
    setDialog("memory");
  };
  /** A dream suggested a scheduled task or a skill: the dialog opens on it, for the user to set up or not. */
  const openSuggestion = (agentId: string, suggestion: DreamSuggestion) => {
    if (suggestion.kind === "task") {
      setTaskPrefill({
        name: suggestion.title,
        agentId,
        prompt: suggestion.prompt ?? suggestion.reason,
        ...(suggestion.schedule && isValidCron(suggestion.schedule) ? { cron: suggestion.schedule } : {}),
      });
      setDialog("tasks");
    } else {
      setSkillPrefill({ name: "", description: `${suggestion.title}：${suggestion.reason}`.slice(0, 500), body: suggestion.prompt ?? `# ${suggestion.title}\n\n${suggestion.reason}\n` });
      setDialog("skills");
    }
  };
  const profilePending = hub.userProfile.pending;
  const switcher = (
    <AgentSwitcher
      agents={agents}
      selectedId={selectedId}
      onSelect={chooseAgent}
      onCreate={() => setDialog("create")}
      groups={hub.groups}
      selectedGroup={inGroup && !showingMember ? groupSummary : null}
      onSelectGroup={openGroup}
      onCreateGroup={() => setDialog("create-group")}
    />
  );
  /** The pages of the machine, not of one agent: at the foot of the agent list, or on phones under 更多. */
  const pages = {
    onOpenSkills: () => setDialog("skills"),
    onOpenKnowledge: () => setDialog("knowledge"),
    onOpenWorkspaces: () => setDialog("workspaces"),
    onOpenUsage: () => setDialog("usage"),
    onOpenTasks: () => setDialog("tasks"),
    onOpenBoard: () => setDialog("board"),
    onOpenProfile: () => openProfile(profilePending ? "proposals" : "basics"),
    onSignOut,
  };
  const inbox: ComponentProps<typeof ApprovalInbox> = {
    agents,
    excludeId: inGroup && !showingMember ? "" : selectedId,
    onRespond: (agentId, id, response) => hub.sendRaw({ type: "ui_response", agentId, id, ...response }),
    onOpen: selectAgent,
  };

  /** Another chat tab for the open agent: a new conversation, or `sessionId`; it opens once the server confirms. */
  const openTab = (sessionId?: string) => {
    if (!baseId) return;
    setTabError(null);
    request<{ instanceId: string }>({ type: "open_tab", agentId: baseId, ...(sessionId ? { sessionId } : {}) })
      .then(({ instanceId }) => selectAgent(instanceId), (error: Error) => setTabError(error.message));
  };
  const closeTab = (id: string) => {
    setTabError(null);
    // Closing the open tab: the one before it opens.
    if (id === selectedId) {
      const at = agentTabs.findIndex((tab) => tab.id === id);
      const next = agentTabs[at - 1] ?? agentTabs[at + 1];
      if (next) selectAgent(next.id);
    }
    request({ type: "close_tab", instanceId: id }).catch((error: Error) => setTabError(error.message));
  };

  let chat: ReactNode;
  if (inGroup && !showingMember) {
    chat = groupSummary ? (
      <GroupChat
        group={groupSummary}
        view={hub.group}
        agents={agents ?? []}
        connected={agent.connected}
        onPost={hub.postToGroup}
        onStop={() => hub.sendRaw({ type: "group_stop", groupId: groupSummary.id })}
        onNewTopic={async () => {
          await hub.request({ type: "group_new_topic", groupId: groupSummary.id });
        }}
        onOpenSettings={() => setDialog("group")}
        onOpenMember={openMember}
        onLoadEarlier={hub.loadEarlierGroupMessages}
        canOpenFile={canOpenGroupFile}
        onOpenFile={openGroupFile}
        upload={upload}
        title={switcher}
        headerActions={(
          <>
            {profilePending > 0 && (
              <IconButton title={`用户资料有 ${profilePending} 个提议待确认`} onClick={() => openProfile("proposals")}>
                <span className="relative">
                  <UserRound className="size-4" />
                  <span className="absolute -right-2 -top-2 rounded-full bg-amber-400 px-1 text-[10px] font-semibold leading-4 text-zinc-950">{profilePending}</span>
                </span>
              </IconButton>
            )}
            <ApprovalInbox {...inbox} />
          </>
        )}
      />
    ) : (
      <div className="flex h-full items-center justify-center text-sm text-zinc-500">这个群组已不存在。</div>
    );
  } else {
    const member = summary?.group;
    const taskOf = summary?.task;
    const waiting = pendingAgents(agents, inbox.excludeId);
    const count = waiting.reduce((sum, item) => sum + item.requests.length, 0);
    const testing = hub.agentTests[baseId ?? selectedId]?.state === "running";
    // Settings and tests are the agent's: from one of its extra tabs they open on the agent's own.
    const openAgentDialog = (which: "settings" | "test") => {
      if (summary?.tab) selectAgent(summary.tab.agentId);
      setDialog(which);
    };
    const headerActions: ChatHeaderAction[] = [{
      id: "approvals",
      label: count ? `其他 Agent 有 ${count} 个请求待处理` : "其他 Agent 的请求",
      icon: <Inbox className="size-4" />,
      badge: count,
      renderPanel: (close) => <ApprovalInboxContent waiting={waiting} onRespond={inbox.onRespond} onOpen={inbox.onOpen} onClose={close} />,
    }];
    if (profilePending > 0) {
      headerActions.push({
        id: "profile-proposals",
        label: `用户资料有 ${profilePending} 个提议待确认`,
        icon: <UserRound className="size-4" />,
        badge: profilePending,
        onClick: () => openProfile("proposals"),
      });
    }
    if (!member && !taskOf) {
      // With one tab, a button for another; with several, the tab row has "+".
      if (agentTabs.length === 1) {
        headerActions.push({
          id: "new-tab",
          label: "新标签页：同时开始另一个对话",
          icon: <SquarePlus className="size-4" />,
          onClick: () => openTab(),
          disabled: !agent.connected || agentTabs.length >= tabLimit,
        });
      }
      if (profile?.memory?.enabled) {
        headerActions.push({
          id: "memory",
          label: "记忆",
          icon: <Brain className="size-4" />,
          onClick: () => openMemory("active"),
        });
      }
      headerActions.push({
        id: "test",
        label: testing ? "正在测试这个 Agent" : "测试 Agent",
        icon: <FlaskConical className={`size-4 ${testing ? "animate-pulse text-sky-300" : ""}`} />,
        onClick: () => openAgentDialog("test"),
        disabled: !profile,
      }, {
        id: "settings",
        label: "Agent 设置",
        icon: <Settings2 className="size-4" />,
        onClick: () => openAgentDialog("settings"),
        disabled: !profile,
      });
    }
    chat = (
      <PathLabelContext.Provider value={pathLabel}>
      <MemoryUndoContext.Provider value={undoMemory}>
      <OpenTabContext.Provider value={member || taskOf ? null : (id: string) => {
        // A session_spawn or session_wait card opens the sub-session's tab, while it is open.
        if (agentTabs.some((tab) => tab.id === id)) selectAgent(id);
        else setTabError("这个子会话已经关闭了。");
      }}>
      <RunReportContext.Provider value={openReport}>
      <ChatPanel
        agent={agent}
        providers={hub}
        onCheckUndo={async (workspaceId, commit) => (await hub.request<{ later: LaterChange[] }>({ type: "undo_check", workspaceId, commit })).later}
        onUndoRun={hub.versions ? async (workspaceId, commit) => {
          await hub.request({ type: "undo_run", workspaceId, commit });
        } : undefined}
        upload={upload}
        onOpenSessions={member || taskOf || subTab ? undefined : () => setDialog("sessions")}
        canStartOver={!subTab}
        title={taskOf ? (
          <span className="flex min-w-0 items-center gap-1.5">
            <IconButton title="返回" className="shrink-0" onClick={() => selectAgent(taskOf.agentId)}>
              <ArrowLeft className="size-4" />
            </IconButton>
            {summary && <AgentAvatar name={summary.name} avatar={summary.avatar} size="sm" />}
            <span className="min-w-0">
              <span data-chat-title className="block truncate text-sm font-semibold leading-tight">{summary?.name}</span>
              <span data-chat-title className="block truncate text-[11px] leading-tight text-zinc-500">任务「{taskOf.name}」</span>
            </span>
          </span>
        ) : member ? (
          <span className="flex min-w-0 items-center gap-1.5">
            <IconButton title="返回群聊" className="shrink-0" onClick={() => setMemberView(null)}>
              <ArrowLeft className="size-4" />
            </IconButton>
            {summary && <AgentAvatar name={summary.name} avatar={summary.avatar} size="sm" />}
            <span className="min-w-0">
              <span data-chat-title className="block truncate text-sm font-semibold leading-tight">{summary?.name}</span>
              <span data-chat-title className="block truncate text-[11px] leading-tight text-zinc-500">群「{member.name}」</span>
            </span>
          </span>
        ) : switcher}
        headerActions={headerActions}
        banner={!member && !taskOf && baseId && profile?.memory?.enabled ? (
          <DreamBanner
            dream={baseSummary?.dream}
            onOpen={() => openMemory("dreams")}
            onDismiss={(reportId) => void hub.request({ type: "dream_seen", agentId: baseId, reportId }).catch(() => {})}
          />
        ) : undefined}
        tabs={!member && !taskOf && (agentTabs.length > 1 || tabError) ? (
          <SessionTabs
            tabs={agentTabs}
            selectedId={selectedId}
            canAdd={agent.connected && userTabs < tabLimit}
            onSelect={selectAgent}
            onNew={() => openTab()}
            onClose={closeTab}
            error={tabError}
            onDismissError={() => setTabError(null)}
          />
        ) : undefined}
      />
      </RunReportContext.Provider>
      </OpenTabContext.Provider>
      </MemoryUndoContext.Provider>
      </PathLabelContext.Provider>
    );
  }

  return (
    <WorkspaceLayout
      mobileView={mobileView}
      rail={(
        <AgentRail
          agents={agents}
          selectedId={selectedId}
          resources={hub.resources}
          onSelect={chooseAgent}
          onCreate={() => setDialog("create")}
          {...pages}
          profilePending={profilePending}
          runningTasks={hub.tasks.filter((task) => task.running).length}
          groups={hub.groups}
          selectedGroupId={hub.group?.id ?? null}
          unread={unread}
          onSelectGroup={openGroup}
          onCreateGroup={() => setDialog("create-group")}
        />
      )}
      nav={(
        <MobileNav
          {...pages}
          current={mobileView === "chat" ? "chat" : rightTab}
          onPick={(tab) => {
            setMobileView(tab === "chat" ? "chat" : "desktop");
            if (tab !== "chat") setRightTab(tab);
          }}
          requests={(agents ?? []).reduce((sum, item) => sum + item.requests.length, 0)}
          profilePending={profilePending}
        />
      )}
      chat={(
        <>
          {!hub.sandbox && bounded && <SandboxBanner group={inGroup && !showingMember} />}
          <FileLinkContext.Provider value={fileLinks}>
            <VoiceContext.Provider value={voice}>
              <div className="min-h-0 flex-1">{chat}</div>
            </VoiceContext.Provider>
          </FileLinkContext.Provider>
        </>
      )}
      rightTabs={<RightTabs current={rightTab} onPick={setRightTab} />}
      right={(
        <>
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
            />
          </div>
          {rightTab === "files" && (
            <div className="min-h-0 flex-1">
              <FilePanel
                key={inGroup && !showingMember ? `group:${hub.group?.id}` : selectedId}
                workspaces={panelWorkspaces}
                request={hub.request}
                agents={own}
                ticks={hub.fileTicks}
                  reveal={reveal}
                onRevealed={clearReveal}
              />
            </div>
          )}
        </>
      )}
    >
      {dialog === "settings" && profile && !summary?.group && !summary?.tab && (
        <AgentSettingsDialog
          key={profile.id}
          profile={profile}
          pendingRestart={Boolean(summary?.pendingRestart)}
          skills={hub.skills}
          knowledge={hub.knowledge}
          maxDesktops={hub.resources?.maxDesktops ?? 0}
          workspaces={hub.workspaces}
          sandbox={hub.sandbox}
          usage={summary?.usage}
          spent={spent}
          onOpenSkills={() => setDialog("skills")}
          onOpenKnowledge={() => setDialog("knowledge")}
          onOpenWorkspaces={() => setDialog("workspaces")}
          onOpenProfile={() => openProfile("basics")}
          onSave={(input) => {
            if (hub.sendRaw({ type: "update_agent", agentId: profile.id, profile: input })) setDialog(null);
          }}
          onDuplicate={() => {
            if (hub.duplicateAgent(profile.id)) setDialog(null);
          }}
          ownWorkspace={hub.workspaces.find((item) => item.createdFor?.id === profile.id
            && item.usedBy.every((user) => user.kind === "agent" && user.id === profile.id))?.name}
          onDelete={(deleteWorkspace) => {
            if (hub.sendRaw({ type: "delete_agent", agentId: profile.id, ...(deleteWorkspace ? { deleteWorkspace } : {}) })) setDialog(null);
          }}
          listMcpServers={listMcpServers}
          onTest={() => setDialog("test")}
          browserGate={summary?.browserGate}
          onBrowserGate={(op) => hub.request({ type: "browser_gate", agentId: profile.id, op })}
          models={state?.models}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === "sessions" && summary && !summary.group && (
        <SessionsDialog
          key={summary.id}
          agentId={summary.id}
          agentName={summary.name}
          request={hub.request}
          busy={summary.status === "running" || summary.requests.length > 0}
          tabNames={Object.fromEntries(agentTabs.map((tab) => [tab.id, `${tabName(tab)} · ${tabTitle(tab)}`]))}
          canOpenTab={userTabs < tabLimit}
          onOpened={(tab) => {
            if (tab && tab !== summary.id) selectAgent(tab);
            else agent.returnToLatest();
          }}
          onOpenInTab={(sessionId) => openTab(sessionId)}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === "memory" && summary && profile && baseId && (
        <MemoryDialog
          key={baseId}
          agentId={summary.id}
          agentName={profile.name}
          coreTokens={profile.memory?.coreTokens ?? MEMORY_LIMITS.coreTokens.default}
          workspaces={(summary.workspaces ?? []).flatMap((grant) => {
            const workspace = hub.workspaces.find((item) => item.id === grant.id);
            return workspace ? [{ id: workspace.id, name: workspace.name }] : [];
          })}
          tick={hub.memoryTicks[baseId] ?? 0}
          request={hub.request}
          onOpenSettings={() => {
            if (summary.tab) selectAgent(summary.tab.agentId);
            setDialog("settings");
          }}
          onOpenProfile={() => openProfile("entries")}
          initialView={memoryView}
          dream={baseSummary?.dream}
          onSuggest={(suggestion) => openSuggestion(baseId, suggestion)}
          onOpenProposals={() => openProfile("proposals")}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === "profile" && (
        <ProfileDialog
          initialView={profileView}
          tick={hub.profileTick}
          identity={hub.knowledgeIdentity}
          request={hub.request}
          onOpenKnowledge={() => setDialog("knowledge")}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === "tasks" && (
        <TasksDialog
          tasks={hub.tasks}
          agents={own}
          workspaces={hub.workspaces}
          request={hub.request}
          onOpenReport={setReportTarget}
          onOpenInstance={(instanceId) => {
            if (!agents?.some((item) => item.id === instanceId)) return;
            setDialog(null);
            selectAgent(instanceId);
          }}
          prefill={taskPrefill ?? undefined}
          onClose={() => {
            setTaskPrefill(null);
            setDialog(null);
          }}
        />
      )}
      {dialog === "board" && (
        <BoardDialog
          cards={hub.boardCards}
          tasks={hub.tasks}
          agents={own}
          connected={agent.connected}
          request={hub.request}
          reportOpen={reportTarget !== null}
          onOpenReport={setReportTarget}
          onOpenTasks={() => setDialog("tasks")}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === "usage" && (
        <UsageDialog
          request={hub.request}
          onClose={() => setDialog(null)}
          onEditAgent={(agentId) => {
            if (!agents?.some((item) => item.id === agentId && isOwnAgent(item))) return;
            selectAgent(agentId);
            setDialog("settings");
          }}
        />
      )}
      {dialog === "test" && profile && !summary?.group && !summary?.tab && (
        <AgentTestDialog
          key={profile.id}
          agentName={profile.name}
          model={summary?.model ?? null}
          report={hub.agentTests[profile.id]}
          onStart={(options) => hub.testAgent(profile.id, options)}
          onCancel={() => hub.cancelAgentTest(profile.id)}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === "create" && (
        <CreateAgentDialog
          skills={hub.skills}
          knowledge={hub.knowledge}
          maxDesktops={hub.resources?.maxDesktops ?? 0}
          workspaces={hub.workspaces}
          sandbox={hub.sandbox}
          onCreate={(input) => {
            if (hub.createAgent(input)) {
              setDialog(null);
              hub.openGroup(null);
              setMemberView(null);
            }
          }}
          listMcpServers={listMcpServers}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === "create-group" && (
        <GroupSettingsDialog
          creating
          initial={defaultGroupInput()}
          agents={own}
          workspaces={hub.workspaces}
          skills={hub.skills}
          knowledge={hub.knowledge}
          sandbox={hub.sandbox}
          onSave={async (group, newMembers) => {
            const { groupId } = await hub.request<{ groupId: string }>({ type: "create_group", group, ...(newMembers.length ? { newMembers } : {}) });
            setDialog(null);
            openGroup(groupId);
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === "group" && groupSummary && (
        <GroupSettingsDialog
          key={groupSummary.id}
          initial={groupInputOf(groupSummary)}
          agents={own}
          workspaces={hub.workspaces}
          skills={hub.skills}
          knowledge={hub.knowledge}
          sandbox={hub.sandbox}
          canDeleteWorkspace={Boolean(groupSummary.workspaceCreated && hub.workspaces.find((item) => item.id === groupSummary.workspace)?.usedBy
            .every((user) => user.kind === "group" && user.id === groupSummary.id))}
          onSave={async (group) => {
            await hub.request({ type: "update_group", groupId: groupSummary.id, group });
            setDialog(null);
          }}
          usage={<GroupUsage agents={(agents ?? []).filter((item) => item.group?.id === groupSummary.id)} />}
          onDelete={async (deleteWorkspace) => {
            await hub.request({ type: "delete_group", groupId: groupSummary.id, ...(deleteWorkspace ? { deleteWorkspace } : {}) });
            setDialog(null);
            hub.openGroup(null);
            setMemberView(null);
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === "skills" && (
        <SkillLibraryDialog
          skills={hub.skills}
          agents={own}
          request={hub.request}
          prefill={skillPrefill ?? undefined}
          onClose={() => {
            setSkillPrefill(null);
            setDialog(null);
          }}
        />
      )}
      {dialog === "knowledge" && (
        <KnowledgeDialog
          bases={hub.knowledge}
          identity={hub.knowledgeIdentity}
          ticks={hub.knowledgeTicks}
          request={hub.request}
          onClose={() => setDialog(null)}
          onAskAgent={(agentId, text) => {
            // A busy agent gets it after its current run.
            if (!hub.sendRaw({ type: "prompt", agentId, text, behavior: "followUp" })) return;
            setDialog(null);
            selectAgent(agentId);
          }}
        />
      )}
      {dialog === "workspaces" && (
        <WorkspacesDialog workspaces={hub.workspaces} request={hub.request} showSnapshots={hub.versions} onClose={() => setDialog(null)} />
      )}
      {/* Last: it can open from another dialog (a task's runs) and must stay on top. */}
      {reportTarget && (
        <RunReportDialog request={hub.request} target={reportTarget} onClose={() => setReportTarget(null)} />
      )}
    </WorkspaceLayout>
  );
}

/** bubblewrap can't run on this server: shell commands of bounded agents aren't confined. */
function SandboxBanner({ group }: { group: boolean }) {
  return (
    <details className="shrink-0 border-b border-amber-400/30 bg-amber-400/10 px-3 py-1.5 text-xs text-amber-100">
      <summary className="cursor-pointer">
        沙箱不可用：{group ? "成员的" : "这个 agent 的"}终端命令不受工作区限制，能读到 API Key 和其他 agent 的会话。文件工具的边界仍然有效。
      </summary>
      <div className="mt-1.5 space-y-1 text-amber-100/80">
        <p>终端命令靠 bubblewrap（bwrap）隔离。在服务器上运行 <code>npm run desktop:doctor</code> 查看原因：</p>
        <ul className="list-disc space-y-0.5 pl-4">
          <li>没有安装：<code>sudo apt-get install bubblewrap</code></li>
          <li>在 Docker 里：容器需要 <code>--security-opt seccomp=unconfined</code>（有 AppArmor 时再加 <code>--security-opt apparmor=unconfined</code>）</li>
          <li>Ubuntu 23.10 以后的主机默认限制用户命名空间，见 README 的“Sandbox”一节</li>
        </ul>
        <p>改好后重启 CapyDesk 服务。严格模式下，没有沙箱时每条命令都需要你批准。</p>
      </div>
    </details>
  );
}

const SEEN_KEY = "capydesk:group-seen";

/**
 * Unread messages per group, for this browser: messages after the last one
 * seen while the group was open. A group seen for the first time counts as read.
 */
function useUnread(groups: GroupSummary[], open: { id: string; messages: { seq: number }[]; loaded: boolean } | null) {
  const [seen, setSeen] = useState<Record<string, number>>(() => {
    try {
      return JSON.parse(window.localStorage.getItem(SEEN_KEY) ?? "{}");
    } catch {
      return {};
    }
  });
  // Adjusted during render: new groups count as read, the open one as read up to its last message.
  const openLast = open?.loaded ? open.messages.at(-1)?.seq ?? 0 : null;
  let next: Record<string, number> | null = null;
  for (const group of groups) {
    const known = seen[group.id];
    const value = group.id === open?.id && openLast !== null ? Math.max(openLast, known ?? 0) : known ?? group.lastSeq;
    if (value !== known) (next ??= { ...seen })[group.id] = value;
  }
  if (next) setSeen(next);
  useEffect(() => {
    try {
      window.localStorage.setItem(SEEN_KEY, JSON.stringify(seen));
    } catch {
      /* a convenience only */
    }
  }, [seen]);
  return Object.fromEntries(groups.map((group) => [group.id, Math.max(0, group.lastSeq - (seen[group.id] ?? group.lastSeq))]));
}

/** Tokens and cost of all members' work in a group. */
function GroupUsage({ agents }: { agents: AgentSummary[] }) {
  const tokens = agents.reduce((sum, agent) => sum + (agent.usage?.tokens ?? 0), 0);
  const cost = agents.reduce((sum, agent) => sum + (agent.usage?.cost ?? 0), 0);
  if (!tokens && !cost) return null;
  const shown = tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(tokens);
  const money = cost > 0 ? ` · US$${cost.toFixed(cost < 1 ? 3 : 2)}` : "";
  return (
    <p className="text-xs text-zinc-500">
      成员在群里的用量合计：{shown} tokens{money}（各成员当前会话，每轮结束后更新）
    </p>
  );
}

/** A group's editable settings, from its summary. */
function groupInputOf(group: GroupSummary): GroupInput {
  return {
    name: group.name,
    ...(group.goal ? { goal: group.goal } : {}),
    members: group.members,
    host: group.host,
    replyMode: group.replyMode,
    limits: group.limits,
    ...(group.boundary ? { boundary: group.boundary } : {}),
    ...(group.workspace ? { workspace: group.workspace } : {}),
    ...(group.extraWorkspaces ? { extraWorkspaces: group.extraWorkspaces } : {}),
    ...(group.memberWorkspaces ? { memberWorkspaces: true } : {}),
    ...(group.skills ? { skills: group.skills } : {}),
    ...(group.knowledge ? { knowledge: group.knowledge } : {}),
  };
}

/** One tab per dedicated desktop (an agent and its member instances share one). */
function uniqueDesktops(agents: AgentSummary[]): AgentSummary[] {
  const seen = new Set<string>();
  return agents
    .filter(isOwnAgent)
    .filter((agent) => agent.desktop.id && !seen.has(agent.desktop.id) && seen.add(agent.desktop.id));
}

const SHARED_DESKTOP = "main";

/** "工作区名 / 相对路径" for a tool's path argument: relative paths start in the primary workspace. */
function workspacePathLabel(grants: AgentSummary["workspaces"], all: WorkspaceSummary[]) {
  const roots = grants.flatMap((grant) => {
    const workspace = all.find((item) => item.id === grant.id);
    return workspace ? [{ name: workspace.name, path: workspace.path.replace(/\/+$/, ""), primary: grant.primary }] : [];
  });
  const primary = roots.find((root) => root.primary);
  return (input: string) => {
    if (!input.startsWith("/") && !input.startsWith("~")) {
      const relative = input.replace(/^\.\/+/, "");
      return primary && !relative.startsWith("..") ? `${primary.name} / ${relative}` : input;
    }
    const match = roots
      .filter((root) => input === root.path || input.startsWith(`${root.path}/`))
      .sort((a, b) => b.path.length - a.path.length)[0];
    if (!match) return input;
    const relative = input.slice(match.path.length + 1);
    return relative ? `${match.name} / ${relative}` : match.name;
  };
}

/** Workspaces as the file panel offers them: each once, the widest access wins, the first primary one first. */
function panelOf(grants: AgentSummary["workspaces"], all: WorkspaceSummary[], versions: boolean): PanelWorkspace[] {
  const result = new Map<string, PanelWorkspace>();
  for (const grant of grants) {
    const workspace = all.find((item) => item.id === grant.id);
    if (!workspace) continue;
    const existing = result.get(grant.id);
    if (existing) {
      if (grant.access === "write") existing.access = "write";
      continue;
    }
    result.set(grant.id, {
      id: workspace.id,
      name: workspace.name,
      access: grant.access,
      primary: grant.primary && !result.size ? true : undefined,
      snapshots: versions && workspace.snapshots,
    });
  }
  return [...result.values()];
}

/** Desktop or files, on the right. */
function RightTabs({ current, onPick }: { current: "desktop" | "files"; onPick: (tab: "desktop" | "files") => void }) {
  const tab = (active: boolean) =>
    `flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs ${active ? "bg-white/10 text-white" : "text-zinc-400 hover:bg-white/5 hover:text-zinc-200"}`;
  return (
    <div role="tablist" aria-label="右侧视图" className="flex items-center gap-1">
      <button type="button" role="tab" aria-selected={current === "desktop"} onClick={() => onPick("desktop")} className={tab(current === "desktop")}>
        <Monitor className="size-3.5" /> 桌面
      </button>
      <button type="button" role="tab" aria-selected={current === "files"} onClick={() => onPick("files")} className={tab(current === "files")}>
        <FolderTree className="size-3.5" /> 文件
      </button>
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
        <button key={agent.id} type="button" role="tab" aria-selected={current === agent.desktop.id} onClick={() => onPick(agent.desktop.id!)} className={tab(current === agent.desktop.id)}>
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
    return agent && { name: agentLabel(agent), emoji: agent.avatar.emoji, color: agent.avatar.color };
  };

  const marks: OverlayMark[] = shared.flatMap((agent) => {
    const step = agent.step;
    if (!step) return [];
    const running = agent.status === "running" && step.status === "running";
    return [{
      id: step.toolCallId,
      agentName: agentLabel(agent),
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
      name: agentLabel(agent),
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

/** What an agent used today and this month (all its work), while its settings are open. */
function useAgentSpent(request: ReturnType<typeof useAgents>["request"], agentId: string | null) {
  const [spent, setSpent] = useState<{ id: string; today: { tokens: number; cost: number }; month: { tokens: number; cost: number } } | null>(null);
  useEffect(() => {
    if (!agentId) return;
    let cancelled = false;
    const today = localDay();
    request<UsageReport>({ type: "usage_report", from: `${today.slice(0, 7)}-01`, to: today })
      .then((report) => {
        if (cancelled) return;
        const sum = { id: agentId, today: { tokens: 0, cost: 0 }, month: { tokens: 0, cost: 0 } };
        for (const bucket of report.buckets) {
          if (bucket.agentId !== agentId) continue;
          sum.month.tokens += bucket.tokens;
          sum.month.cost += bucket.cost;
          if (bucket.day === today) {
            sum.today.tokens += bucket.tokens;
            sum.today.cost += bucket.cost;
          }
        }
        setSpent(sum);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [request, agentId]);
  return spent && spent.id === agentId ? spent : null;
}

/** When a dream ended, in words: 今天、昨晚 or the date. */
function dreamWhen(iso: string): string {
  const date = new Date(iso);
  const today = new Date();
  const days = Math.round((new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()
    - new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()) / 86_400_000);
  if (days <= 0) return date.getHours() < 6 ? "今天凌晨" : "今天";
  if (days === 1) return date.getHours() >= 18 ? "昨晚" : "昨天";
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

/** The latest dream's wake report, until the user has looked at it: "昨晚整理了记忆：新增 3 条…  [查看]". */
function DreamBanner({ dream, onOpen, onDismiss }: { dream?: DreamState; onOpen: () => void; onDismiss: (reportId: string) => void }) {
  const last = dream?.last;
  if (!last || last.seen || dream?.running) return null;
  const failed = last.status === "error" || last.status === "aborted";
  const text = failed
    ? `${dreamWhen(last.finished)}的梦境没有完成${last.added + last.changed + last.archived ? `（${dreamCountsText(last)}）` : ""}`
    : `${dreamWhen(last.finished)}整理了记忆：${dreamCountsText(last)}`;
  return (
    <div className={`flex items-center gap-2 border-b border-white/10 px-3 py-1.5 text-xs ${failed ? "bg-amber-500/10 text-amber-100" : "bg-indigo-500/10 text-indigo-100"}`}>
      <Moon className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1 truncate">{text}</span>
      <button type="button" onClick={onOpen} className="shrink-0 underline hover:text-white">查看</button>
      <button type="button" aria-label="知道了" title="知道了" onClick={() => onDismiss(last.id)} className="shrink-0 opacity-70 hover:opacity-100">
        <X className="size-3.5" />
      </button>
    </div>
  );
}
