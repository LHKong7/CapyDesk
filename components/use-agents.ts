"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { DEFAULT_AGENT_ID, parseTabInstanceId, type AgentProfileInput } from "@/lib/agent/agent-config";
import { createHistoryController, EMPTY_HISTORY_VIEW, type HistoryView } from "@/lib/agent/history-controller";
import { createAgentMessageBatcher } from "@/lib/agent/message-batcher";
import {
  AGENT_WEBSOCKET_PATH,
  type AgentCommand,
  type AgentSnapshot,
  type AgentSummary,
  type ClientMessage,
  type DesktopWindowInfo,
  type ResourceInfo,
  type ServerMessage,
  type SkillSummary,
  type WorkspaceRequest,
} from "@/lib/agent/protocol";
import type { AgentTestOptions, AgentTestReport } from "@/lib/agent/agent-test-shared";
import type { WorkspaceSummary } from "@/lib/workspace/workspace-config";
import type { BoardRequest, DreamRequest, KnowledgeRequest, MemoryRequest, ProfileRequest, ReportRequest, SessionRequest, TabRequest, TaskRequest } from "@/lib/agent/protocol";
import type { UserProfileSummary } from "@/lib/profile/profile-config";
import type { KnowledgeSummary } from "@/lib/knowledge/knowledge-config";
import type { GroupMessage, GroupSummary } from "@/lib/group/group-config";
import type { BoardCard } from "@/lib/tasks/board-types";
import type { TaskSummary } from "@/lib/tasks/task-config";
import { DEFAULT_VOICE, type VoiceSettings } from "@/lib/agent/voice";
import type { ImageContent } from "@earendil-works/pi-ai";

import { redirectIfSignedOut } from "@/components/access";

/** Client messages that get a `reply`; their requestId is filled in by `request`. */
export type RequestMessage =
  | Extract<ClientMessage, { type: "get_skill" | "save_skill" | "delete_skill" | "upload_skill" }>
  | Extract<ClientMessage, { type: "create_group" | "update_group" | "delete_group" | "group_new_topic" | "load_group_history" }>
  | Extract<ClientMessage, { type: "list_providers" | "provider_login" | "provider_logout" }>
  | Extract<ClientMessage, { type: "list_mcp_servers" | "save_mcp_server" | "mcp_login" | "mcp_logout" | "test_mcp_server" }>
  | Extract<ClientMessage, { type: "test_agent" }>
  | Extract<ClientMessage, { type: "get_voice" | "save_voice" | "transcribe" }>
  | Extract<ClientMessage, { type: "usage_report" }>
  | Extract<ClientMessage, { type: "browser_gate" }>
  | SessionRequest
  | TabRequest
  | ReportRequest
  | TaskRequest
  | BoardRequest
  | WorkspaceRequest
  | KnowledgeRequest
  | MemoryRequest
  | DreamRequest
  | ProfileRequest;

/** What a provider or MCP sign-in started in this tab asks or tells (lib/agent/protocol.ts). */
export type LoginMessage = Extract<ServerMessage, { type: "provider_login_prompt" | "provider_login_prompt_closed" | "provider_login_event" }>;

/** The group open in this tab. */
export interface GroupView {
  id: string;
  messages: GroupMessage[];
  /** Older messages exist on the server. */
  hasEarlier: boolean;
  /** The first snapshot arrived. */
  loaded: boolean;
}
export type WithoutRequestId<T> = T extends unknown ? Omit<T, "requestId"> : never;

/** The selected agent, as the chat panel uses it. */
export interface AgentConnection {
  state: AgentSnapshot | null;
  connected: boolean;
  /** "connecting" until the first attempt succeeds or fails; "lost" while reconnecting. */
  connection: "connecting" | "open" | "lost";
  /** Last error reported for a command sent from this tab. */
  error: string | null;
  clearError(): void;
  /** Send a command to this agent. */
  send(message: AgentCommand | { type: "take_over" } | { type: "hand_back"; note?: string }): boolean;
  history: HistoryView;
  browseHistory(): void;
  loadEarlierHistory(): void;
  loadNewerHistory(): void;
  retryHistory(): void;
  returnToLatest(): void;
}

export interface AgentsConnection {
  /** The agent shown in the chat. */
  agent: AgentConnection;
  selectedId: string;
  select(agentId: string): void;
  /** Every agent's summary; null until the server sent it. */
  agents: AgentSummary[] | null;
  resources: ResourceInfo | null;
  /** Windows on the shared desktop and the agents they belong to. */
  windows: DesktopWindowInfo[];
  /** The skill library. */
  skills: SkillSummary[];
  /** Every workspace on the server. */
  workspaces: WorkspaceSummary[];
  /** Shell commands of agents with a workspace boundary run in a sandbox (bubblewrap works here). */
  sandbox: boolean;
  /** Workspaces can keep version snapshots (git is installed on the server). */
  versions: boolean;
  /** Voice input settings (lib/agent/voice.ts), as the server last sent them. */
  voice: VoiceSettings;
  /** Counts file changes per workspace, so open file panels know to refresh. */
  fileTicks: Record<string, number>;
  /** Every knowledge base on the server. */
  knowledge: KnowledgeSummary[];
  /** The user's OKF identity (`human:<id>`), which what they write in knowledge bases is recorded under; null: not set. */
  knowledgeIdentity: string | null;
  /** Counts changes per knowledge base, so open knowledge pages know to refresh. */
  knowledgeTicks: Record<string, number>;
  /** Counts `memory_changed` by agent (its own id, never a tab's): an open memory panel reloads. */
  memoryTicks: Record<string, number>;
  /** The user profile's summary (pending proposals, entries). */
  userProfile: UserProfileSummary;
  /** Counts `user_profile` messages: an open profile page reloads. */
  profileTick: number;
  /** Every group's summary. */
  groups: GroupSummary[];
  /** Every scheduled task's summary. */
  tasks: TaskSummary[];
  /** The board snapshot, or null before the first one arrives. */
  boardCards: BoardCard[] | null;
  /** The group open in this tab, if any. */
  group: GroupView | null;
  /** Open a group (null: close it). */
  openGroup(groupId: string | null): void;
  postToGroup(text: string, images: ImageContent[]): boolean;
  /** Load the page of messages before the oldest one shown. */
  loadEarlierGroupMessages(): Promise<void>;
  /** Send a request that gets a reply (skill library, workspaces, files); rejects with the server's message. */
  request<T = unknown>(message: WithoutRequestId<RequestMessage>): Promise<T>;
  /** Send any message, e.g. an approval for another agent or an agent change. */
  sendRaw(message: ClientMessage): boolean;
  /** Receive the prompts and notices of provider logins started in this tab. */
  onLogin(listener: (message: LoginMessage) => void): () => void;
  /** Create an agent and select it once the server confirms. */
  createAgent(profile: AgentProfileInput): boolean;
  duplicateAgent(agentId: string): boolean;
  /** Each agent's latest test report (running or done), from any tab. */
  agentTests: Record<string, AgentTestReport>;
  /** Test an agent; resolves with the report when the test is done. */
  testAgent(agentId: string, options: AgentTestOptions): Promise<AgentTestReport>;
  cancelAgentTest(agentId: string): boolean;
}

const SELECTED_KEY = "capydesk:selected-agent";
const GROUP_KEY = "capydesk:open-group";
/** The desktop agents share (lib/desktop/config.ts DEFAULT_DESKTOP_ID). */
const SHARED_DESKTOP_ID = "main";
/** Group messages kept as they arrive; beyond that the oldest go (and can be loaded again). */
const LIVE_GROUP_MESSAGES = 500;

/** The desktop's windows are watched (the server polls them every second) only while someone can see this tab. */
const desktopWatch = (): ClientMessage => ({
  type: "watch_desktop",
  desktopId: document.visibilityState === "hidden" ? null : SHARED_DESKTOP_ID,
});

function savedSelection(): string {
  try {
    return window.localStorage.getItem(SELECTED_KEY) || DEFAULT_AGENT_ID;
  } catch {
    return DEFAULT_AGENT_ID;
  }
}

/**
 * One `/agent` connection for every agent: the summary of all agents, plus
 * snapshots and live events of the selected one. Incoming messages update one
 * latest state; React renders at most once per animation frame, with a
 * background-tab timer. Reconnects with backoff.
 */
export function useAgents(): AgentsConnection {
  const [selectedId, setSelectedId] = useState(DEFAULT_AGENT_ID);
  const [state, setState] = useState<AgentSnapshot | null>(null);
  const [agents, setAgents] = useState<AgentSummary[] | null>(null);
  const [resources, setResources] = useState<ResourceInfo | null>(null);
  const [windows, setWindows] = useState<DesktopWindowInfo[]>([]);
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [sandbox, setSandbox] = useState(true);
  const [versions, setVersions] = useState(false);
  const [voice, setVoice] = useState<VoiceSettings>(DEFAULT_VOICE);
  const [fileTicks, setFileTicks] = useState<Record<string, number>>({});
  const [knowledge, setKnowledge] = useState<KnowledgeSummary[]>([]);
  const [knowledgeIdentity, setKnowledgeIdentity] = useState<string | null>(null);
  const [knowledgeTicks, setKnowledgeTicks] = useState<Record<string, number>>({});
  const [memoryTicks, setMemoryTicks] = useState<Record<string, number>>({});
  const [userProfile, setUserProfile] = useState<UserProfileSummary>({ pending: 0, entries: 0, basics: false });
  const [profileTick, setProfileTick] = useState(0);
  const [groups, setGroups] = useState<GroupSummary[]>([]);
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [boardCards, setBoardCards] = useState<BoardCard[] | null>(null);
  const [group, setGroup] = useState<GroupView | null>(null);
  const [agentTests, setAgentTests] = useState<Record<string, AgentTestReport>>({});
  const groupRef = useRef<string | null>(null);
  /** Requests waiting for their reply, by request id. */
  const replies = useRef(new Map<string, { resolve: (data: unknown) => void; reject: (error: Error) => void }>());
  const loginListeners = useRef(new Set<(message: LoginMessage) => void>());
  const [connection, setConnection] = useState<"connecting" | "open" | "lost">("connecting");
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<HistoryView>(EMPTY_HISTORY_VIEW);
  const socketRef = useRef<WebSocket | null>(null);
  const selectedRef = useRef(DEFAULT_AGENT_ID);
  const historyRef = useRef<ReturnType<typeof createHistoryController> | null>(null);
  const batcherRef = useRef<ReturnType<typeof createAgentMessageBatcher> | null>(null);
  /** Agent ids this tab asked to create, by request id; selected when they arrive. */
  const pendingCreates = useRef(new Set<string>());

  const sendRaw = useCallback((message: ClientMessage) => {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      setError("未连接到服务器，请稍后再试。");
      return false;
    }
    socket.send(JSON.stringify(message));
    return true;
  }, []);

  /** Fresh per-agent state: the batcher and history browser belong to one agent. */
  const resetAgentState = useCallback(() => {
    batcherRef.current?.dispose();
    historyRef.current?.dispose();
    setState(null);
    setHistory(EMPTY_HISTORY_VIEW);
    batcherRef.current = createAgentMessageBatcher(setState, {
      frame(callback) {
        const frame = requestAnimationFrame(callback);
        return () => cancelAnimationFrame(frame);
      },
      fallback(callback) {
        const timer = setTimeout(callback, 100);
        return () => clearTimeout(timer);
      },
    });
    historyRef.current = createHistoryController(setHistory, (request) => {
      const socket = socketRef.current;
      if (!socket || socket.readyState !== WebSocket.OPEN) return false;
      socket.send(JSON.stringify({ ...request, agentId: selectedRef.current }));
      return true;
    });
  }, []);

  const select = useCallback((agentId: string) => {
    if (agentId === selectedRef.current) return;
    selectedRef.current = agentId;
    setSelectedId(agentId);
    setError(null);
    try {
      window.localStorage.setItem(SELECTED_KEY, agentId);
    } catch {
      /* a convenience only */
    }
    resetAgentState();
    const socket = socketRef.current;
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "subscribe", agentIds: [agentId] } satisfies ClientMessage));
    }
  }, [resetAgentState]);

  useEffect(() => {
    let disposed = false;
    let retry = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    // Restore the saved selection before the first connection subscribes.
    selectedRef.current = savedSelection();
    setSelectedId(selectedRef.current);
    resetAgentState();
    try {
      const saved = window.localStorage.getItem(GROUP_KEY);
      if (saved) {
        groupRef.current = saved;
        setGroup({ id: saved, messages: [], hasEarlier: false, loaded: false });
      }
    } catch {
      /* a convenience only */
    }

    const connect = () => {
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(`${protocol}//${window.location.host}${AGENT_WEBSOCKET_PATH}`);
      socketRef.current = socket;

      socket.onopen = () => {
        if (disposed || socketRef.current !== socket) return;
        retry = 0;
        setConnection("open");
        socket.send(JSON.stringify({ type: "subscribe", agentIds: [selectedRef.current] } satisfies ClientMessage));
        socket.send(JSON.stringify(desktopWatch()));
        if (groupRef.current) socket.send(JSON.stringify({ type: "subscribe_group", groupId: groupRef.current } satisfies ClientMessage));
      };
      socket.onmessage = (event) => {
        if (disposed || socketRef.current !== socket) return;
        let message: ServerMessage;
        try {
          message = JSON.parse(event.data);
        } catch {
          return;
        }
        switch (message.type) {
          case "agents":
            setAgents(message.agents);
            setResources(message.resources);
            // The selected agent was deleted (here or in another tab): fall back to the default one;
            // a closed chat tab to its agent.
            if (!message.agents.some((agent) => agent.id === selectedRef.current)) {
              const base = parseTabInstanceId(selectedRef.current)?.agentId;
              select(base && message.agents.some((agent) => agent.id === base) ? base : DEFAULT_AGENT_ID);
            }
            return;
          case "agent_created":
            if (pendingCreates.current.delete(message.requestId)) select(message.agentId);
            return;
          case "desktop_windows":
            setWindows(message.windows);
            return;
          case "skills":
            setSkills(message.skills);
            return;
          case "workspaces":
            setWorkspaces(message.workspaces);
            setSandbox(message.sandbox);
            setVersions(message.versions);
            return;
          case "voice":
            setVoice(message.settings);
            return;
          case "files_changed":
            setFileTicks((ticks) => ({ ...ticks, [message.workspaceId]: (ticks[message.workspaceId] ?? 0) + 1 }));
            return;
          case "knowledge":
            setKnowledge(message.bases);
            setKnowledgeIdentity(message.identity);
            return;
          case "knowledge_changed":
            setKnowledgeTicks((ticks) => ({ ...ticks, [message.knowledgeId]: (ticks[message.knowledgeId] ?? 0) + 1 }));
            return;
          case "memory_changed":
            setMemoryTicks((ticks) => ({ ...ticks, [message.agentId]: (ticks[message.agentId] ?? 0) + 1 }));
            return;
          case "user_profile":
            setUserProfile(message.summary);
            setProfileTick((tick) => tick + 1);
            return;
          case "groups":
            setGroups(message.groups);
            // The open group was deleted (here or in another tab).
            if (groupRef.current && !message.groups.some((item) => item.id === groupRef.current)) {
              groupRef.current = null;
              setGroup(null);
              try {
                window.localStorage.removeItem(GROUP_KEY);
              } catch {
                /* a convenience only */
              }
            }
            return;
          case "tasks":
            setTasks(message.tasks);
            return;
          case "board_cards":
            setBoardCards(message.cards);
            return;
          case "group_snapshot":
            if (message.groupId !== groupRef.current) return;
            setGroup({ id: message.groupId, messages: message.messages, hasEarlier: message.hasEarlier, loaded: true });
            return;
          case "group_message":
            if (message.groupId !== groupRef.current) return;
            setGroup((current) => {
              if (!current || current.id !== message.groupId || current.messages.some((m) => m.seq === message.message.seq)) return current;
              const messages = [...current.messages, message.message];
              return messages.length > LIVE_GROUP_MESSAGES
                ? { ...current, messages: messages.slice(-LIVE_GROUP_MESSAGES), hasEarlier: true }
                : { ...current, messages };
            });
            return;
          case "agent_test": {
            const { agentId, report } = message;
            setAgentTests((tests) => {
              const next = { ...tests };
              if (report) next[agentId] = report;
              else delete next[agentId];
              return next;
            });
            return;
          }
          case "reply": {
            const pending = replies.current.get(message.requestId);
            replies.current.delete(message.requestId);
            if (message.error) pending?.reject(new Error(message.error));
            else pending?.resolve(message.data);
            return;
          }
          case "error":
            if (!message.agentId || message.agentId === selectedRef.current) setError(message.message);
            return;
          case "provider_login_prompt":
          case "provider_login_prompt_closed":
          case "provider_login_event":
            for (const listener of loginListeners.current) listener(message);
            return;
        }
        // Everything else belongs to one agent; drop late messages from a previously selected one.
        if ((message.agentId ?? DEFAULT_AGENT_ID) !== selectedRef.current) return;
        const historyController = historyRef.current;
        if (message.type === "history_page" || message.type === "history_error") {
          historyController?.receive(message);
          return;
        }
        if (message.type === "snapshot") historyController?.setEpoch(message.snapshot.history?.epoch);
        else if (message.type === "meta" && message.meta.history) {
          historyController?.setEpoch(message.meta.history.epoch);
        }
        batcherRef.current?.push(message);
      };
      socket.onclose = () => {
        if (disposed || socketRef.current !== socket) return;
        socketRef.current = null;
        for (const pending of replies.current.values()) pending.reject(new Error("与服务器的连接断开了，请重试。"));
        replies.current.clear();
        historyRef.current?.disconnect();
        setConnection("lost");
        const delay = Math.min(10_000, 500 * 2 ** retry++);
        retryTimer = setTimeout(connect, delay);
        // The session may have ended (expired, signed out in another tab): then the login page, not retries.
        void redirectIfSignedOut().then((left) => {
          if (left) clearTimeout(retryTimer);
        });
      };
    };

    connect();
    const onVisibility = () => {
      const socket = socketRef.current;
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(desktopWatch()));
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", onVisibility);
      clearTimeout(retryTimer);
      batcherRef.current?.dispose();
      historyRef.current?.dispose();
      batcherRef.current = null;
      historyRef.current = null;
      const socket = socketRef.current;
      socketRef.current = null;
      socket?.close();
    };
  }, [resetAgentState, select]);

  const send = useCallback<AgentConnection["send"]>((message) => {
    const sent = sendRaw({ ...message, agentId: selectedRef.current } as ClientMessage);
    if (sent && (message.type === "prompt" || message.type === "new_session")) historyRef.current?.returnToLatest();
    return sent;
  }, [sendRaw]);

  const createAgent = useCallback((profile: AgentProfileInput) => {
    const requestId = crypto.randomUUID();
    pendingCreates.current.add(requestId);
    return sendRaw({ type: "create_agent", requestId, profile });
  }, [sendRaw]);

  const duplicateAgent = useCallback((agentId: string) => {
    const requestId = crypto.randomUUID();
    pendingCreates.current.add(requestId);
    return sendRaw({ type: "duplicate_agent", requestId, agentId });
  }, [sendRaw]);

  const request = useCallback(<T,>(message: WithoutRequestId<RequestMessage>) => new Promise<T>((resolve, reject) => {
    const requestId = crypto.randomUUID();
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      reject(new Error("未连接到服务器，请稍后再试。"));
      return;
    }
    replies.current.set(requestId, { resolve: resolve as (data: unknown) => void, reject });
    socket.send(JSON.stringify({ ...message, requestId }));
  }), []);

  const testAgent = useCallback(
    (agentId: string, options: AgentTestOptions) => request<AgentTestReport>({ type: "test_agent", agentId, options }),
    [request],
  );

  const cancelAgentTest = useCallback((agentId: string) => sendRaw({ type: "cancel_agent_test", agentId }), [sendRaw]);

  const openGroup = useCallback((groupId: string | null) => {
    if (groupRef.current === groupId) return;
    groupRef.current = groupId;
    setGroup(groupId ? { id: groupId, messages: [], hasEarlier: false, loaded: false } : null);
    try {
      if (groupId) window.localStorage.setItem(GROUP_KEY, groupId);
      else window.localStorage.removeItem(GROUP_KEY);
    } catch {
      /* a convenience only */
    }
    const socket = socketRef.current;
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "subscribe_group", groupId } satisfies ClientMessage));
    }
  }, []);

  const postToGroup = useCallback((text: string, images: ImageContent[]) => {
    const groupId = groupRef.current;
    if (!groupId) return false;
    return sendRaw({ type: "group_post", groupId, text, ...(images.length ? { images } : {}) });
  }, [sendRaw]);

  const loadEarlierGroupMessages = useCallback(async () => {
    const current = group;
    if (!current || !current.hasEarlier || !current.messages.length) return;
    const page = await request<{ messages: GroupMessage[]; hasEarlier: boolean }>({
      type: "load_group_history", groupId: current.id, before: current.messages[0].seq,
    });
    setGroup((latest) => latest && latest.id === current.id
      ? {
          ...latest,
          messages: [...page.messages.filter((m) => m.seq < (latest.messages[0]?.seq ?? Infinity)), ...latest.messages],
          hasEarlier: page.hasEarlier,
        }
      : latest);
  }, [group, request]);

  const onLogin = useCallback((listener: (message: LoginMessage) => void) => {
    loginListeners.current.add(listener);
    return () => {
      loginListeners.current.delete(listener);
    };
  }, []);

  const clearError = useCallback(() => setError(null), []);
  const browseHistory = useCallback(() => historyRef.current?.browse(), []);
  const loadEarlierHistory = useCallback(() => historyRef.current?.earlier(), []);
  const loadNewerHistory = useCallback(() => historyRef.current?.newer(), []);
  const retryHistory = useCallback(() => historyRef.current?.retry(), []);
  const returnToLatest = useCallback(() => historyRef.current?.returnToLatest(), []);

  return {
    agent: {
      state, connected: connection === "open", connection, error, clearError, send,
      history, browseHistory, loadEarlierHistory, loadNewerHistory, retryHistory, returnToLatest,
    },
    selectedId,
    select,
    agents,
    resources,
    windows,
    skills,
    workspaces,
    sandbox,
    versions,
    voice,
    fileTicks,
    knowledge,
    knowledgeIdentity,
    knowledgeTicks,
    memoryTicks,
    userProfile,
    profileTick,
    groups,
    tasks,
    boardCards,
    group,
    openGroup,
    postToGroup,
    loadEarlierGroupMessages,
    request,
    sendRaw,
    onLogin,
    createAgent,
    duplicateAgent,
    agentTests,
    testAgent,
    cancelAgentTest,
  };
}
