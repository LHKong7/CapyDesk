/**
 * AgentBridge — owns one agent's CapySpark process and fans its state out to every
 * connected browser tab.
 *
 *   browser ⇄ /agent WebSocket ⇄ AgentBridge ⇄ CapySpark (capyspark/worker.ts) ⇄ model gateway
 *
 * The bridge keeps a transcript built from the agent's events (the same
 * reducer the browser uses), so a tab that connects mid-run gets a consistent
 * snapshot.
 *
 * Each bridge runs the agent described by its profile (lib/agent/profile.ts);
 * without one it runs the default agent with CapyDesk's original file layout.
 */
import fs from "node:fs";
import os from "node:os";

import type { ImageContent } from "@earendil-works/pi-ai";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { resolveStateDir } from "../desktop/config";
import { startDesktop, withUtf8Locale, type DesktopStatus } from "../desktop/manager";
import {
  REVIEW_ENTRY_TYPE,
  type ServerReply,
  type ServerRequest,
} from "./approval-shared";
import type { AgentProcess } from "./agent-process";
import { saidText } from "./attachments";
import type { AudioContent } from "./audio";
import {
  GROUP_MESSAGE_TYPE,
  SESSION_NOTE_TYPE,
  SUBSESSION_TASK_TYPE,
  type GroupReply,
  type SessionNoteDetails,
  type SubSessionTaskDetails,
} from "./approval-shared";
import type { CapySparkCapabilities, HostRequest, HostRequestRecord, InjectedMessage, PermissionChoice, RunBudget, RunReport } from "./capyspark-protocol";
import { CapySparkProcess } from "./capyspark-process";
import type { ModelGateway } from "./model-gateway";
import { describeTool } from "./tool-meta";
import { HistoryMedia } from "./history-media";
import { SessionHistory } from "./history-store";
import { agentColor, allowsSudoTool, desktopMode, needsRestart, sessionLabel, subSessionLabel } from "./agent-config";
import { requestSudo, sudoDenied, sudoUnconfirmed } from "./sudo";
import { validateSudoInput } from "./sudo-shared";
import {
  agentPaths,
  buildCapySparkConfig,
  defaultAgentProfile,
  defaultSessionDir,
  skillsDir,
  type AgentPaths,
  type AgentProfile,
} from "./profile";
import type {
  AgentEvent,
  AgentMeta,
  AgentSnapshot,
  AgentStep,
  AgentSummary,
  BridgeCommand,
  ChatMessage,
  HistoryPage,
  ModelRef,
  ReviewRecord,
  ServerMessage,
  ToolRun,
  UIRequest,
} from "./protocol";
import {
  capySparkDir,
  readAgentSettings,
  readCustomProviders,
  saveApiKey,
  saveCustomProvider,
  writeAgentSettings,
} from "./settings";
import { applyEvent, emptyTranscript, messageText, transcriptFromMessages } from "./transcript";
import { findSession, listSessions, searchSessions, sessionTitle, setSessionTitle, titleOf, type SessionInfo, type SessionMatch } from "./session-list";
import { HOME_WORKSPACE_ID, type LaunchWorkspace } from "../workspace/workspace-config";
import type { LaunchKnowledge } from "../knowledge/knowledge-config";
import { isWebTool } from "../memory/memory-config";
import type { RunUsage } from "../group/group-config";
import { sandboxAvailable } from "../workspace/sandbox";
import { AdmitCancelled } from "../system/memory";
import { amountOf, type UsageAmount } from "../usage/usage-config";
import { toUiEvent } from "./ui-event";

type Json = Record<string, unknown>;

export interface AgentClient {
  send(message: ServerMessage): void;
}

const HAND_BACK_PROMPT =
  "我刚才接管了桌面并手动操作过。请先截图查看桌面的当前状态，然后继续完成之前的任务。";

interface BridgeOptions {
  log?: (message: string) => void;
  /** Host-owned socket. Never read an execution endpoint from an Agent profile or worker. */
  sudoSocket?: string;
  /** The agent to run; defaults to the default agent ("main"). */
  profile?: AgentProfile;
  /** Called before the agent process starts; throws when the machine can't run another agent now. */
  admit?: () => Promise<void> | void;
  /** Called whenever the agent's summary may have changed. */
  onChange?: () => void;
  /** Defaults to CAPYDESK_STATE_DIR / ./.capydesk. */
  stateDir?: string;
  /** Answers the agent's requests to the server: the shared desktop (its turn, screenshots, launches) and its group. */
  /** A server request from the agent; `signal` aborts when the agent withdraws it (host_cancel). */
  onServerRequest?: (request: ServerRequest, signal?: AbortSignal) => Promise<ServerReply>;
  /**
   * The agent stopped working (its run ended, or its process stopped): it gives
   * up its desktop turn. `report`: CapySpark's report when a run settled.
   */
  onRunEnded?: (report?: RunReport) => void;
  /** The conversation was compacted into this summary (docs/multi-session-memory-design.md, "压缩摘要"). */
  onCompacted?: (summary: string) => void;
  /** Start the desktop this agent works on (null: it has none). Default: the shared desktop. */
  prepareDesktop?: (profile: AgentProfile) => Promise<DesktopStatus | null>;
  /**
   * The workspaces the agent works with; the primary one is the agent's working
   * directory. Without it the agent works in `profile.cwd`, CAPYDESK_AGENT_CWD
   * or the home directory.
   */
  launchWorkspaces?: (profile: AgentProfile) => LaunchWorkspace[];
  /** The knowledge bases mounted on the agent (those that exist), for its knowledge tools. */
  launchKnowledge?: (profile: AgentProfile) => LaunchKnowledge[];
  /** File locations; default from the profile id (a member instance passes its own, see memberPaths). */
  paths?: AgentPaths;
  /** For a member instance: the group it works in and the agent it is. */
  group?: BridgeGroup;
  /** For a task instance: the scheduled task it runs and the agent it is. */
  task?: BridgeTask;
  /** For a session instance (one of an agent's extra chat tabs): the agent and the tab. */
  tab?: BridgeTab;
  /**
   * Which session to start in when none is set yet (useSession, an earlier
   * start): a file, a new session (`fresh`), or undefined to continue the
   * newest one as before. The registry answers for agents with several tabs.
   */
  chooseSession?: () => { file?: string; fresh?: boolean } | undefined;
  /** The agent has other chat tabs open now (capyspark/modules/sessions.ts). */
  parallelSessions?: () => boolean;
  /** The session the agent works in changed (it started, or opened or began another one). */
  onSessionChanged?: (file: string | undefined) => void;
  /**
   * The agent finished working (its run settled), with its last answer and what
   * the run used (null when unknown); for group replies and round budgets.
   */
  onSettled?: (result: SettledResult) => void;
  /** The agent started working (a run began). */
  onRunStarted?: () => void;
  /** An API key or custom provider was saved from this agent's chat (auth.json / models.json changed). */
  onCredentialsSaved?: () => void | Promise<void>;
  /** CapySpark's model gateway (needed when the agent runs on CapySpark). */
  gateway?: ModelGateway;
  /** An agent test's instance (lib/agent/agent-test.ts): its process also offers the scripted test model. */
  selfTest?: boolean;
  /** A dream's tidying run (lib/memory/dream.ts): its process has the dream's memory tools, at most this many changes a run. */
  dream?: { changes: number };
  /** A model reply ended: what it used (for the usage ledger). */
  onUsage?: (usage: { provider: string; model: string; amount: UsageAmount }) => void;
  /**
   * The agent's own budget (profile.budget) as it stands now: what is left for
   * a run starting now, or why none may start. Checked before every prompt.
   */
  agentBudget?: () => AgentBudgetCheck;
}

/** What is left of an agent's budget (lib/usage/usage-config.ts). */
export interface AgentBudgetCheck {
  /** Why no run may start now (a limit is used up). */
  exceeded: string | null;
  /** The most a run may use; null without limits. */
  remainder: RunBudget | null;
}

export interface BridgeGroup {
  id: string;
  name: string;
  agentId: string;
}

export interface BridgeTask {
  id: string;
  name: string;
  agentId: string;
}

/** One of an agent's extra chat tabs (`c-<index>-<agent id>`); the agent's own is tab 0. */
export interface BridgeTab {
  agentId: string;
  index: number;
  openedAt: number;
  /** A sub-session: the chat that started it (its instance id and how it is named), its task's title, and whether it has the desktop. */
  sub?: { parent: string; parentLabel: string; title: string; desktop?: boolean };
}

/** How a run ended: its last answer and what it used (null when unknown). */
export interface SettledResult {
  aborted: boolean;
  text: string | null;
  usage: RunUsage | null;
  error?: string;
  /** CapySpark's stop reason (`max_turns`, `budget`, …), when the run settled normally. */
  stopReason?: string;
}

/** The agent's own budget is used up: no run may start (lib/usage/usage-config.ts). */
export class BudgetExceededError extends Error {
  override name = "BudgetExceededError";
}

/** An approval refused because nobody watches (a scheduled task's `approvals: "skip"`). */
export type UnattendedApproval = (approval: { toolName: string; title: string }) => void;

/** Longest string kept in a step's arguments for the agent list and desktop marks. */
const STEP_ARG_CHARS = 200;
/** Notes kept for a tab that isn't running (the newest). */
const MAX_PENDING_NOTES = 20;
const APPROVE_SUDO = "仅允许这一次";

interface SudoCall {
  agent: AgentProcess;
  rpcId: string;
  controller: AbortController;
  cardId?: string;
  submitted?: boolean;
  submit?: (signature?: string) => void;
}

export class AgentBridge {
  private _profile: AgentProfile;
  private readonly stateDir: string;
  private readonly sudoSocket?: string;
  private sudoCall?: SudoCall;
  private readonly paths: AgentPaths;
  private readonly admit?: () => Promise<void> | void;
  private readonly onChange?: () => void;
  private readonly onServerRequest?: BridgeOptions["onServerRequest"];
  private readonly onRunEnded?: (report?: RunReport) => void;
  private readonly onCompacted?: (summary: string) => void;
  /** Conversations (session ids) in which the agent used a tool that reads the web, since the server started. */
  private readonly webSessions = new Set<string>();
  private readonly prepareDesktop: (profile: AgentProfile) => Promise<DesktopStatus | null>;
  private readonly launchWorkspaces?: (profile: AgentProfile) => LaunchWorkspace[];
  private readonly launchKnowledge?: (profile: AgentProfile) => LaunchKnowledge[];
  private readonly onSettled?: BridgeOptions["onSettled"];
  private readonly onRunStarted?: () => void;
  private readonly onCredentialsSaved?: () => void | Promise<void>;
  private readonly gateway?: ModelGateway;
  private readonly selfTest: boolean;
  private readonly dream?: { changes: number };
  private readonly onUsage?: BridgeOptions["onUsage"];
  private readonly agentBudget?: () => AgentBudgetCheck;
  /** The latest run was limited by the agent's own budget (not a group round's): say so if it stops for it. */
  private budgetFromAgent = false;
  /** This agent's token at the model gateway (CapySpark), revoked when the process ends. */
  private gatewayToken: string | null = null;
  private _group: BridgeGroup | undefined;
  private _task: BridgeTask | undefined;
  private readonly _tab: BridgeTab | undefined;
  private readonly chooseSession?: BridgeOptions["chooseSession"];
  private readonly onSessionChanged?: BridgeOptions["onSessionChanged"];
  private readonly parallelSessions?: BridgeOptions["parallelSessions"];
  /** What the running process was last told about other tabs (syncParallelSessions). */
  private processParallel = false;
  /** While set, permission requests are refused at once and reported here (unattended task runs). */
  private unattended: UnattendedApproval | null = null;
  /** Waiting for the current run to settle (waitSettled). */
  private settledWaiters: ((result: SettledResult) => void)[] = [];
  /** The session's totals when last read: a run's usage is the difference. */
  private usageMark: { sessionId: string; tokens: number; cost: number } | null = null;
  /** Last prompt or agent event; the least recently active idle agent is stopped first. */
  lastActiveAt = Date.now();
  /** Notes from the agent's other tabs waiting for this one to start (deliverNote). */
  private pendingNotes: InjectedMessage[] = [];
  private agentProcess: AgentProcess | null = null;
  private starting: Promise<AgentProcess> | null = null;
  /** A detached process being stopped (an idle stop, a new topic): a start waits for it (stopDetached). */
  private stopping: Promise<void> | null = null;
  /** Deleted (or the server stopping): no start may finish. */
  private disposed = false;
  /** Runs settled so far: a prompt's "started" counts only if its run hasn't already settled. */
  private settledRuns = 0;
  /** Server requests being answered, by request id, so the agent can withdraw one. */
  private readonly serverRequests = new Map<string, AbortController>();
  /** Browser card ids map to one worker's RPC request; worker ids repeat after a restart. */
  private permissionOptions = new Map<string, {
    rpcId: string;
    agent: AgentProcess;
    labels: string[];
    choices: PermissionChoice[];
  }>();
  private transcript = emptyTranscript();
  private clients = new Set<AgentClient>();
  private sessionFile: string | undefined;
  private history: SessionHistory | null = null;
  private readonly media: HistoryMedia;
  private readonly historyRequests = new WeakSet<AgentClient>();
  private eventRevision = 0;
  private refreshRevision = 0;
  private interruptedByTakeOver = false;
  private readonly log: (message: string) => void;
  private meta: AgentMeta;

  constructor(options: BridgeOptions = {}) {
    this.log = options.log ?? (() => {});
    this.sudoSocket = options.sudoSocket;
    this.stateDir = options.stateDir ?? resolveStateDir();
    this.media = new HistoryMedia(this.stateDir);
    this._profile = options.profile ?? defaultAgentProfile();
    this.paths = options.paths ?? agentPaths(this.stateDir, this._profile.id);
    this._group = options.group;
    this._task = options.task;
    this._tab = options.tab;
    this.chooseSession = options.chooseSession;
    this.onSessionChanged = options.onSessionChanged;
    this.parallelSessions = options.parallelSessions;
    this.onSettled = options.onSettled;
    this.onRunStarted = options.onRunStarted;
    this.onCredentialsSaved = options.onCredentialsSaved;
    this.gateway = options.gateway;
    this.selfTest = options.selfTest === true;
    this.dream = options.dream;
    this.onUsage = options.onUsage;
    this.agentBudget = options.agentBudget;
    this.admit = options.admit;
    this.onChange = options.onChange;
    this.onServerRequest = options.onServerRequest;
    this.onRunEnded = options.onRunEnded;
    this.onCompacted = options.onCompacted;
    this.prepareDesktop = options.prepareDesktop
      ?? ((profile) => (desktopMode(profile) === "none" ? Promise.resolve(null) : startDesktop({ stateDir: this.stateDir })));
    this.launchWorkspaces = options.launchWorkspaces;
    this.launchKnowledge = options.launchKnowledge;
    this.meta = {
      profile: this._profile,
      status: "stopped",
      model: null,
      models: [],
      approvalMode: readAgentSettings(this.paths.settingsFile).approvalMode,
      queue: { steering: [], followUp: [] },
      pendingRequests: [],
      reviews: {},
      userControl: false,
      configuredProviders: [],
      customProviders: readCustomProviders(),
    };
  }

  // -------------------------------------------------------------------------
  // Clients
  // -------------------------------------------------------------------------

  addClient(client: AgentClient): () => void {
    this.clients.add(client);
    client.send({ type: "snapshot", snapshot: this.snapshot() });
    // Start the agent process in the background so the model list is ready for the UI.
    this.ensureStarted().catch(() => {
      /* reported through meta.status/error */
    });
    return () => this.clients.delete(client);
  }

  /** Everything a newly connected tab gets: the agent's state and its live transcript. */
  snapshot(): AgentSnapshot {
    return { ...this.meta, transcript: this.transcript };
  }

  /** Start the agent's process now (an agent test waits for it); rejects when it can't start. */
  async start(): Promise<void> {
    await this.ensureStarted();
  }

  /** The tools and skills the running agent has (an agent test asks). */
  async capabilities(): Promise<CapySparkCapabilities> {
    const agent = await this.ensureStarted();
    return agent.send<CapySparkCapabilities>({ type: "get_capabilities" });
  }

  get id(): string {
    return this._profile.id;
  }

  get profile(): AgentProfile {
    return this._profile;
  }

  /** For a member instance: its group and agent. */
  get group(): BridgeGroup | undefined {
    return this._group;
  }

  /** The group was renamed. */
  setGroup(group: BridgeGroup) {
    this._group = group;
    this.onChange?.();
  }

  /** For a task instance: its task and agent. */
  get task(): BridgeTask | undefined {
    return this._task;
  }

  /** The task was renamed. */
  setTask(task: BridgeTask) {
    this._task = task;
    this.onChange?.();
  }

  /** For a session instance: its agent and tab. */
  get tab(): BridgeTab | undefined {
    return this._tab;
  }

  /** The agent this bridge works as: itself, or the agent of a member, task or session instance. */
  get baseAgentId(): string {
    return this._group?.agentId ?? this._task?.agentId ?? this._tab?.agentId ?? this._profile.id;
  }

  /** A member, task or session instance rather than one of the user's agents. */
  get isInstance(): boolean {
    return Boolean(this._group || this._task || this._tab);
  }

  /** Works without the user watching (a group member or a scheduled task), unlike the agent's own chat tabs. */
  get isBackground(): boolean {
    return Boolean(this._group || this._task);
  }

  /**
   * The name its Agent Terminal shows: a member instance says which group it
   * works for, a task instance which task, a session instance which tab.
   */
  get displayName(): string {
    if (this._group) return `${this._profile.name} · ${this._group.name}`;
    if (this._task) return `${this._profile.name} · 任务「${this._task.name}」`;
    if (this._tab?.sub) return `${this._profile.name} · ${subSessionLabel(this._tab.sub.title)}`;
    if (this._tab) return `${this._profile.name} · ${sessionLabel(this._tab.index)}`;
    return this._profile.name;
  }

  /** The id of the dedicated desktop it would use: an instance uses its agent's. */
  get desktopOwner(): string {
    return this.baseAgentId;
  }

  /** Refuse permission requests at once and report them (null: ask the user again). */
  setUnattended(handler: UnattendedApproval | null) {
    this.unattended = handler;
    if (handler) this.cancelSudo();
  }

  /** Resolves when the current (or next) run settles, however it ends. */
  waitSettled(): Promise<SettledResult> {
    return new Promise((resolve) => this.settledWaiters.push(resolve));
  }

  private settled(result: SettledResult) {
    const waiters = this.settledWaiters;
    this.settledWaiters = [];
    for (const resolve of waiters) resolve(result);
    this.onSettled?.(result);
  }

  /** The agent process is running or starting (and holding memory). */
  get processAlive(): boolean {
    return Boolean(this.agentProcess?.alive || this.starting);
  }

  get status() {
    return this.meta.status;
  }

  get hasPendingRequests(): boolean {
    return this.meta.pendingRequests.length > 0;
  }

  /** What the agent list shows for this agent. */
  summary(): AgentSummary {
    const { profile, meta } = this;
    return {
      id: profile.id,
      name: profile.name,
      description: profile.description,
      avatar: { emoji: profile.avatar?.emoji, color: agentColor(profile) },
      status: meta.status,
      error: meta.error,
      model: meta.model,
      approvalMode: meta.approvalMode,
      desktop: {
        mode: desktopMode(profile),
        id: desktopMode(profile) === "shared" ? "main" : desktopMode(profile) === "dedicated" ? this.desktopOwner : undefined,
      },
      ...(this._group ? { group: { ...this._group } } : {}),
      ...(this._task ? { task: { ...this._task } } : {}),
      ...(this._tab ? { tab: { agentId: this._tab.agentId, index: this._tab.index, ...(this._tab.sub ? { parent: this._tab.sub.parent, title: this._tab.sub.title } : {}) } } : {}),
      ...(meta.sessionTitle ? { sessionTitle: meta.sessionTitle } : {}),
      workspaces: profile.workspaces
        ? [{ id: profile.workspaces.primary, access: "write" as const, primary: true }, ...(profile.workspaces.extra ?? [])]
        : profile.cwd ? [] : [{ id: HOME_WORKSPACE_ID, access: "write" as const, primary: true }],
      boundary: profile.boundary ?? "off",
      usage: meta.usage,
      running: this.processAlive,
      pendingRestart: Boolean(meta.pendingRestart),
      userControl: meta.userControl,
      requests: meta.pendingRequests.map(shortenRequest),
      step: this.currentStep(),
    };
  }

  /** The latest tool call of the transcript, with long argument strings shortened. */
  private currentStep(): AgentStep | null {
    let latest: ToolRun | null = null;
    for (const run of Object.values(this.transcript.tools)) {
      if (!latest || run.startedAt >= latest.startedAt) latest = run;
    }
    if (!latest) return null;
    const args = Object.fromEntries(Object.entries(latest.args ?? {}).map(([key, value]) => [
      key,
      typeof value === "string" && value.length > STEP_ARG_CHARS ? `${value.slice(0, STEP_ARG_CHARS)}…` : value,
    ]));
    return {
      toolCallId: latest.toolCallId,
      toolName: latest.toolName,
      args,
      status: latest.status,
      startedAt: latest.startedAt,
      durationMs: latest.durationMs,
    };
  }

  /**
   * Apply an edited profile. Changes to how the agent starts restart it right away
   * when idle (keeping the conversation), or once the current run ends.
   */
  async updateProfile(profile: AgentProfile) {
    if (profile.id !== this._profile.id) throw new Error("Agent 标识不能修改。");
    const restart = needsRestart(this._profile, profile);
    this._profile = profile;
    if (!this.sudoEnabled()) this.cancelSudo();
    this.setMeta({ profile });
    if (restart) await this.requestRestart();
  }

  /**
   * Restart the agent process so it picks up changed settings or skills, keeping the
   * conversation: right away when idle, otherwise once the current run ends.
   */
  async requestRestart() {
    if (!this.processAlive) return; // the next start uses the new settings anyway
    if (this.meta.status === "running" || this.hasPendingRequests) {
      this.setMeta({ pendingRestart: true });
    } else {
      await this.restartAgent();
    }
  }

  /**
   * Stored credentials changed (a provider login, a saved key): pick up the
   * new model list; a stopped agent gets it when it starts.
   */
  async credentialsChanged() {
    // CapySpark asks the gateway for models on every request: refresh the list, no restart needed.
    // A start in progress (perhaps waiting for a run slot) is not waited for: it refreshes once up.
    if (this.starting) {
      void this.starting.then((agent) => this.refreshModels(agent)).catch(() => {});
      return;
    }
    const agent = this.agentProcess;
    if (agent?.alive) await this.refreshModels(agent);
  }

  private async refreshModels(agent: AgentProcess) {
    const { models } = await agent.send<{ models: Json[] }>({ type: "get_available_models" });
    if (this.agentProcess !== agent) return;
    const modelRefs = (models ?? []).map(toModelRef);
    this.setMeta({ models: modelRefs, configuredProviders: [...new Set(modelRefs.map((m) => m.provider))] });
    if (!this.meta.model) await this.applySavedModel(agent);
  }

  /** Stop the agent process to free memory if the agent is idle. The conversation resumes on the next message. */
  async stopIfIdle(): Promise<boolean> {
    if (!this.agentProcess || this.starting || this.stopping || this.meta.status !== "idle" || this.hasPendingRequests) return false;
    const agent = this.agentProcess;
    this.agentProcess = null;
    await this.stopDetached(agent);
    this.onRunEnded?.();
    // A start asked for meanwhile waited for the stop and has the status now.
    if (!this.agentProcess && !this.starting) this.setMeta({ status: "stopped" });
    this.log(`agent ${this.id} stopped to free memory`);
    return true;
  }

  /**
   * Stop a process already detached from the bridge, and revoke its token.
   * A start asked for meanwhile waits until it has stopped (ensureStarted),
   * so the two processes never overlap and the token revoked is never the
   * new process's.
   */
  private stopDetached(agent: AgentProcess): Promise<void> {
    const token = this.gatewayToken;
    this.gatewayToken = null;
    const gate: Promise<void> = agent.stop()
      .catch(() => {})
      .finally(() => {
        if (token) this.gateway?.revokeToken(token);
        if (this.stopping === gate) this.stopping = null;
      });
    this.stopping = gate;
    return gate;
  }

  private broadcast(message: ServerMessage) {
    for (const client of this.clients) {
      try {
        client.send(message);
      } catch {
        /* a broken client is removed by its socket's close handler */
      }
    }
  }

  private setMeta(patch: Partial<AgentMeta>) {
    this.meta = { ...this.meta, ...patch };
    this.broadcast({ type: "meta", meta: patch });
    this.onChange?.();
  }

  private notify(level: "info" | "warning" | "error", message: string) {
    this.setMeta({ notice: { level, message, at: Date.now() } });
  }

  // -------------------------------------------------------------------------
  // Agent process lifecycle
  // -------------------------------------------------------------------------

  private ensureStarted(): Promise<AgentProcess> {
    if (this.disposed) return Promise.reject(new AdmitCancelled("这个 agent 已不存在。"));
    if (this.starting) return this.starting;
    if (this.stopping) return this.stopping.then(() => this.ensureStarted());
    if (this.agentProcess?.alive) return Promise.resolve(this.agentProcess);
    if (!this.starting) {
      this.starting = this.startAgent().finally(() => {
        this.starting = null;
      });
    }
    return this.starting;
  }

  private async startAgent(): Promise<AgentProcess> {
    this.setMeta({ status: "starting", error: undefined, pendingRestart: undefined });
    // The agent may be deleted (shutdown) while it starts: then nothing more starts.
    const stillWanted = () => {
      if (this.disposed) throw new AdmitCancelled("这个 agent 已不存在。");
    };
    try {
      await this.admit?.();
      stillWanted();
      const { stateDir, paths, profile } = this;
      // The desktop the agent works on (shared or its own) must be up first.
      const desktop = await this.prepareDesktop(profile);
      stillWanted();
      const display = desktop?.state?.display;
      if (desktopMode(profile) !== "none" && display === undefined) throw new Error("桌面没有启动。");

      const workspaces = this.launchWorkspaces?.(profile);
      const cwd = this.cwdOf(workspaces);
      const boundary = profile.boundary ?? "off";
      const baseEnv = {
        // UTF-8 so the Agent Terminal (tmux) and commands handle non-ASCII text.
        ...withUtf8Locale({ ...process.env }),
        NODE_ENV: undefined,
        // No DISPLAY at all without a desktop, not even one inherited from the server.
        DISPLAY: display === undefined ? undefined : `:${display}`,
      };

      // With several tabs the server says which session to open, so two never continue the same file.
      let newSession = false;
      if (!this.sessionFile) {
        const choice = this.chooseSession?.();
        if (choice?.file) this.sessionFile = choice.file;
        else newSession = choice?.fresh === true;
      }

      const parallel = this.parallelSessions?.() ?? false;
      if (!this.gateway) throw new Error("模型网关不可用。");
      this.revokeToken();
      const token = await this.gateway.issueToken(profile.id, this._group?.id, profile.mcp?.servers);
      this.gatewayToken = token;
      stillWanted();
      const agent: AgentProcess = new CapySparkProcess({
        cwd,
        env: baseEnv,
        config: buildCapySparkConfig({
          profile,
          paths,
          stateDir,
          capySparkDir: capySparkDir(stateDir),
          skillsDir: skillsDir(stateDir),
          cwd,
          workspaces: workspaces ?? [],
          knowledge: this.launchKnowledge?.(profile) ?? [],
          sandbox: boundary !== "off" && sandboxAvailable(),
          display,
          group: this._group,
          sessionFile: this.sessionFile,
          newSession,
          parallelSessions: parallel,
          gateway: { socket: this.gateway.socket, token },
          terminalRunner: path.join(process.cwd(), "capyspark", "terminal-runner.sh"),
          selfTest: this.selfTest,
          ...(this.dream ? { dream: this.dream } : {}),
          ...(this._tab?.sub ? { subSession: { parent: this._tab.sub.parent, parentLabel: this._tab.sub.parentLabel, title: this._tab.sub.title } } : {}),
        }),
      });
      agent.on("event", (event) => { if (this.agentProcess === agent) this.onAgentEvent(event); });
      agent.on("host_request", (record) => { if (this.agentProcess === agent) this.onHostRequest(record); });
      agent.on("exit", (exit) => this.onAgentExit(agent, exit.stderr, exit.code));
      this.agentProcess = agent;
      await agent.start();
      stillWanted();

      await this.refreshFromAgent(agent);
      await this.applySavedModel(agent);
      // Tabs opened or closed while it started.
      this.processParallel = parallel;
      await this.sendParallelSessions(agent);
      stillWanted();
      // Notes left while it wasn't running (deliverNote).
      while (this.pendingNotes.length) {
        const notes = this.pendingNotes;
        this.pendingNotes = [];
        await agent.send({ type: "inject", messages: notes, deliver: "context" });
        stillWanted();
      }
      void this.refreshUsage();
      this.setMeta({ status: "idle" });
      this.log(`agent ${profile.id} started (${display === undefined ? "no desktop" : `display :${display}`})`);
      return agent;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const failed = this.agentProcess;
      // Detach first so onAgentExit doesn't replace this error with "exited unexpectedly".
      this.agentProcess = null;
      this.cancelSudo();
      this.permissionOptions.clear();
      const stderr = failed?.getStderr();
      // Waiting for a run slot was cancelled (its group was stopped): not an error.
      const cancelled = err instanceof Error && err.name === "AdmitCancelled";
      this.setMeta({
        ...(cancelled ? { status: "stopped" as const, error: undefined } : { status: "error" as const, error: stderr ? `${message}\n${stderr}` : message }),
        pendingRequests: [],
      });
      await failed?.stop();
      this.revokeToken();
      throw err;
    }
  }

  /**
   * Tokens and cost of the current conversation, for the agent list. Returns
   * what was used since the last read (one run, when read as it settles):
   * the agent's totals cover the whole session, so a new session counts from zero.
   */
  private async refreshUsage(): Promise<RunUsage | null> {
    const agent = this.agentProcess;
    if (!agent) return null;
    try {
      const stats = await agent.send<Json>({ type: "get_session_stats" });
      if (this.agentProcess !== agent) return null;
      const total = (stats.tokens as Json | undefined)?.total;
      const percent = (stats.contextUsage as Json | undefined)?.percent;
      const tokens = typeof total === "number" ? total : 0;
      const cost = typeof stats.cost === "number" ? stats.cost : 0;
      const sessionId = typeof stats.sessionId === "string" ? stats.sessionId : "";
      const mark = this.usageMark;
      this.usageMark = { sessionId, tokens, cost };
      this.setMeta({ usage: { tokens, cost, contextPercent: typeof percent === "number" ? percent : null } });
      if (!mark) return null;
      return mark.sessionId === sessionId
        ? { tokens: Math.max(0, tokens - mark.tokens), cost: Math.max(0, cost - mark.cost) }
        : { tokens, cost };
    } catch {
      return null; // stats are informational
    }
  }

  /** The working directory: the primary workspace, or the profile's (or the server's) directory. */
  private cwdOf(workspaces: LaunchWorkspace[] | undefined): string {
    const primary = workspaces?.find((workspace) => workspace.primary);
    return primary?.path ?? this.profile.cwd ?? process.env.CAPYDESK_AGENT_CWD ?? os.homedir();
  }

  // -------------------------------------------------------------------------
  // Conversations (session files)
  // -------------------------------------------------------------------------

  /** Where this agent's sessions are, as CapySpark keeps them. */
  sessionDirectory(): string {
    if (this.sessionFile) return path.dirname(this.sessionFile);
    if (this.paths.sessionDir) return this.paths.sessionDir;
    return defaultSessionDir(capySparkDir(this.stateDir), this.cwdOf(this.launchWorkspaces?.(this.profile)));
  }

  /** The session file the agent works in (once it has started, or chosen for its next start), for run reports and tabs. */
  get currentSessionFile(): string | undefined {
    return this.sessionFile;
  }

  /**
   * Start in this session (a tab restored after a server restart, or opened
   * on a conversation): only before the process has started; later, use
   * openSession.
   */
  useSession(file: string) {
    if (this.agentProcess || this.starting) throw new Error("Agent 已经启动。");
    this.sessionFile = file;
    // Its tab is named after the conversation before it starts.
    void this.refreshSessionTitle();
  }

  /** Every conversation of the agent, newest first, and which one is open. */
  async listSessions(): Promise<{ sessions: SessionInfo[]; current: string | null }> {
    return { sessions: await listSessions(this.sessionDirectory()), current: this.meta.sessionId ?? null };
  }

  async searchSessions(query: string): Promise<SessionMatch[]> {
    return searchSessions(this.sessionDirectory(), query);
  }

  renameSession(sessionId: string, title: string) {
    setSessionTitle(this.sessionDirectory(), sessionId, title);
    if (sessionId === this.meta.sessionId) void this.refreshSessionTitle();
  }

  /** Move a conversation (not the open one) to the trash. */
  async deleteSession(sessionId: string) {
    if (sessionId === this.meta.sessionId) throw new Error("不能删除正在进行的会话，请先切换到别的会话。");
    const dir = this.sessionDirectory();
    const file = await findSession(dir, sessionId);
    if (!file) throw new Error("这个会话已不存在。");
    const trash = path.join(this.stateDir, "trash", "sessions");
    fs.mkdirSync(trash, { recursive: true, mode: 0o700 });
    fs.renameSync(file, path.join(trash, `${this.id}-${new Date().toISOString().replace(/[:.]/g, "-")}-${path.basename(file)}`));
    setSessionTitle(dir, sessionId, "");
    this.log(`agent ${this.id}: session ${sessionId} moved to the trash`);
  }

  /** Continue an earlier conversation; the current one stays in the list. */
  async openSession(sessionId: string) {
    if (this.meta.status === "running" || this.hasPendingRequests) throw new Error("Agent 正在工作，请先停止当前任务再切换会话。");
    if (sessionId === this.meta.sessionId) return;
    const file = await findSession(this.sessionDirectory(), sessionId);
    if (!file) throw new Error("这个会话已不存在。");
    while (this.starting) await this.starting.catch(() => {});
    if (this.stopping) await this.stopping;
    const agent = this.agentProcess;
    if (!agent?.alive) {
      // The process opens it when it starts.
      this.sessionFile = file;
      this.setMeta({ lastRun: undefined });
      await this.ensureStarted();
      return;
    }
    this.setMeta({ status: "starting" });
    this.starting = (async () => {
      this.cancelPendingRequests();
      await agent.send({ type: "switch_session", sessionPath: file });
      this.setMeta({ lastRun: undefined });
      await this.refreshFromAgent(agent);
      await this.applySavedModel(agent);
      void this.refreshUsage();
      this.setMeta({ status: "idle" });
      return agent;
    })().catch((error) => {
      this.setMeta({ status: "error", error: (error as Error).message });
      throw error;
    }).finally(() => { this.starting = null; });
    await this.starting;
  }

  /** Give up this agent's gateway token (its CapySpark process ended). */
  private revokeToken() {
    if (this.gatewayToken) this.gateway?.revokeToken(this.gatewayToken);
    this.gatewayToken = null;
  }

  private onAgentExit(agent: AgentProcess, stderr: string, code: number | null) {
    if (this.agentProcess !== agent) return; // An intentional restart.
    this.agentProcess = null;
    this.cancelSudo();
    this.permissionOptions.clear();
    this.revokeToken();
    const running = this.meta.status === "running";
    this.log(`agent ${this.id} exited (code ${code})`);
    this.setMeta({
      status: "error",
      error: `Agent 进程意外退出。${stderr ? `\n${stderr}` : ""}`,
      pendingRequests: [],
    });
    // Last: a group may start this member's next request right away.
    this.endInterruptedRun(running, "Agent 进程意外退出");
  }

  /**
   * The process went away during a run (it exited, or was restarted or
   * stopped): the run is over, though no `agent_settled` will say so. Its
   * changes become a version, and a group hears that no answer is coming.
   */
  private endInterruptedRun(running: boolean, error: string) {
    this.onRunEnded?.();
    if (running) this.settled({ aborted: true, text: null, usage: null, error });
  }

  private async restartAgent() {
    while (this.starting) await this.starting;
    if (this.stopping) await this.stopping;
    this.cancelPendingRequests();
    const old = this.agentProcess;
    const running = Boolean(old) && this.meta.status === "running";
    this.agentProcess = null;
    // Mark the whole restart busy, including the time spent stopping the old process.
    this.setMeta({ status: "starting", error: undefined });
    this.starting = (async () => {
      await old?.stop();
      return this.startAgent();
    })().finally(() => { this.starting = null; });
    // After the restart holds `starting`, so a group's next request waits for it instead of starting another process.
    if (old) this.endInterruptedRun(running, "Agent 被重新启动");
    await this.starting;
  }

  /** Pull state, models and messages from agent and push a fresh snapshot. */
  private async refreshFromAgent(agent: AgentProcess) {
    const refresh = ++this.refreshRevision;
    const revision = this.eventRevision;
    const state = await agent.send<Json>({ type: "get_state" }, 30_000);
    const { models } = await agent.send<{ models: Json[] }>({ type: "get_available_models" });

    const sessionFile = typeof state.sessionFile === "string" ? state.sessionFile : undefined;
    const sessionId = typeof state.sessionId === "string" ? state.sessionId : undefined;
    const history = sessionFile && sessionId ? new SessionHistory(sessionFile, sessionId) : null;
    const page = history ? await this.latestHistoryPage(agent, history) : emptyHistoryPage();
    if (this.agentProcess !== agent || this.refreshRevision !== refresh) return;
    const sessionChanged = this.sessionFile !== sessionFile;
    this.sessionFile = sessionFile;
    this.history = history;
    const modelRefs = (models ?? []).map(toModelRef);
    const changed = revision !== this.eventRevision;
    if (!changed) this.transcript = transcriptFromMessages(page.messages);
    this.meta = {
      ...this.meta,
      model: usableModel(state.model as Json | undefined, modelRefs),
      models: modelRefs,
      configuredProviders: [...new Set(modelRefs.map((m) => m.provider))],
      customProviders: readCustomProviders(),
      sessionId,
      history: history ? { epoch: history.epoch, hasEarlier: changed || Boolean(page.olderCursor) } : undefined,
      reviews: changed ? { ...page.reviews, ...this.meta.reviews } : page.reviews,
      queue: { steering: [], followUp: [] },
      pendingRequests: [],
    };
    this.pruneReviews();
    this.broadcast({ type: "snapshot", snapshot: this.snapshot() });
    if (sessionChanged) this.onSessionChanged?.(sessionFile);
    void this.refreshSessionTitle();
  }

  /** The open session's title, for the chat's tabs. */
  private async refreshSessionTitle() {
    const file = this.sessionFile;
    const title = file ? await sessionTitle(file).catch(() => null) : null;
    if (this.sessionFile !== file) return;
    if (title !== (this.meta.sessionTitle ?? null)) this.setMeta({ sessionTitle: title });
  }

  private projectPage(page: HistoryPage): HistoryPage {
    return { ...page, messages: page.messages.map((message) => this.media.projectMessage(message)) };
  }

  private async latestHistoryPage(agent: AgentProcess, history: SessionHistory): Promise<HistoryPage> {
    const since = await history.lastEntryId();
    // A durable cursor avoids serializing all prior messages/images just to
    // discover the current branch. This RPC is also a persistence barrier.
    const result = await agent.send<{ entries: Json[]; leafId: string | null }>({
      type: "get_entries", ...(since ? { since } : {}),
    });
    if (!since && !result.entries.some((entry) => entry.type === "message" || entry.type === "custom_message")) {
      return emptyHistoryPage(); // New sessions have only in-memory setup entries.
    }
    return this.projectPage(await history.page({ leafId: result.leafId }));
  }

  private async refreshSettledHistory() {
    const agent = this.agentProcess;
    const history = this.history;
    const revision = this.eventRevision;
    if (!agent || !history || this.starting || this.meta.status !== "idle") return;
    try {
      const page = await this.latestHistoryPage(agent, history);
      // A new prompt/session can start while disk I/O is pending. Never replace
      // its live deltas with a snapshot from an earlier revision.
      if (this.agentProcess !== agent || this.history !== history || revision !== this.eventRevision || this.meta.status !== "idle") return;
      this.transcript = transcriptFromMessages(page.messages);
      this.meta = { ...this.meta, reviews: page.reviews, history: { epoch: history.epoch, hasEarlier: Boolean(page.olderCursor) } };
      this.broadcast({ type: "snapshot", snapshot: this.snapshot() });
    } catch (error) {
      this.log(`could not refresh history: ${(error as Error).message}`);
      // The live transcript and task result remain available if history fails.
      this.notify("warning", "历史记录暂时无法读取，当前聊天仍可继续。");
    }
  }

  private pruneReviews() {
    const keep = new Set(Object.keys(this.transcript.tools));
    for (const message of this.transcript.messages) {
      if (message.toolCallId) keep.add(message.toolCallId);
      if (Array.isArray(message.content)) {
        for (const block of message.content) if (block.type === "toolCall") keep.add(block.id);
      }
    }
    for (const request of this.meta.pendingRequests) if (request.approval) keep.add(request.approval.toolCallId);
    const entries = Object.entries(this.meta.reviews).filter(([id]) => keep.has(id));
    if (entries.length !== Object.keys(this.meta.reviews).length) this.setMeta({ reviews: Object.fromEntries(entries) });
  }

  private async applySavedModel(agent: AgentProcess) {
    const saved = readAgentSettings(this.paths.settingsFile).model;
    if (!saved) return;
    if (this.meta.model?.provider === saved.provider && this.meta.model.id === saved.id) return;
    if (!this.meta.models.some((m) => m.provider === saved.provider && m.id === saved.id)) return;
    try {
      const model = await agent.send<Json>({
        type: "set_model",
        provider: saved.provider,
        modelId: saved.id,
      });
      this.meta = { ...this.meta, model: toModelRef(model) };
      this.broadcast({ type: "meta", meta: { model: this.meta.model } });
    } catch (err) {
      this.log(`could not restore model ${saved.provider}/${saved.id}: ${(err as Error).message}`);
    }
  }

  // -------------------------------------------------------------------------
  // Events from agent
  // -------------------------------------------------------------------------

  private onAgentEvent(event: Json) {
    this.eventRevision++;
    this.lastActiveAt = Date.now();
    const type = event.type as string;
    let uiEvent = toUiEvent(event);
    if (uiEvent) {
      try {
        uiEvent = this.media.projectEvent(uiEvent);
      } catch {
        uiEvent = withoutImages(uiEvent);
        this.notify("warning", "图片暂时无法缓存，原图仍保存在会话记录中。");
      }
      if (uiEvent.type === "message_start") {
        uiEvent = { ...uiEvent, message: { ...uiEvent.message, id: `live-${randomUUID()}` } };
      } else if (uiEvent.type === "message_end") {
        const id = this.transcript.openIndex === null ? undefined : this.transcript.messages[this.transcript.openIndex]?.id;
        uiEvent = { ...uiEvent, message: { ...uiEvent.message, id: id ?? `live-${randomUUID()}` } };
      }
    }
    if (uiEvent) this.transcript = applyEvent(this.transcript, uiEvent);
    if (type === "message_end") this.reportUsage(event.message as Json | undefined);

    switch (type) {
      case "agent_start":
        if (!this.starting && this.meta.status !== "running") {
          this.setMeta({ status: "running" });
          this.onRunStarted?.();
        }
        break;
      case "agent_settled":
        this.settledRuns++;
        this.cancelSudo();
        this.permissionOptions.clear();
        this.setMeta({ ...(!this.starting ? { status: "idle" as const } : {}), pendingRequests: [] });
        break;
      case "queue_update":
        this.setMeta({
          queue: {
            steering: [...((event.steering as string[]) ?? [])],
            followUp: [...((event.followUp as string[]) ?? [])],
          },
        });
        break;
      case "entry_appended": {
        const review = reviewFromEntry(event.entry as Json);
        if (review) this.setMeta({ reviews: { ...this.meta.reviews, [review.toolCallId]: review } });
        break;
      }
      case "audio_refused": {
        // The composer stops offering recordings to it.
        const deaf = (model: ModelRef) => model.provider === event.provider && model.id === event.id ? { ...model, audio: false } : model;
        this.setMeta({ model: this.meta.model && deaf(this.meta.model), models: this.meta.models.map(deaf) });
        break;
      }
      case "module_error":
        this.notify("error", `CapySpark 模块出错（${event.mod}）：${event.error}`);
        break;
      case "host_request_cancelled":
        if (this.sudoCall?.rpcId === String(event.id)) this.cancelSudo(false);
        for (const [id, permission] of this.permissionOptions) {
          if (permission.agent === this.agentProcess && permission.rpcId === String(event.id)) this.dropRequest(id);
        }
        // A server request it no longer waits for (e.g. a desktop turn a note gave up on).
        this.serverRequests.get(String(event.id))?.abort();
        break;
      case "notice": {
        const level = event.level === "error" || event.level === "warning" ? event.level : "info";
        this.notify(level, String(event.message ?? ""));
        break;
      }
      case "auto_retry_start":
        this.notify("warning", `模型请求失败，正在重试：${event.errorMessage}`);
        break;
      case "tool_execution_start":
        if (typeof event.toolName === "string" && isWebTool(event.toolName) && this.meta.sessionId) this.webSessions.add(this.meta.sessionId);
        break;
      case "compaction_end": {
        const summary = (event.result as Json | undefined)?.summary;
        if (typeof summary === "string" && summary.trim()) this.onCompacted?.(summary);
        break;
      }
    }

    if (uiEvent) this.broadcast({ type: "event", event: uiEvent });
    this.pruneReviews();
    if (type.startsWith("tool_execution_")) this.onChange?.(); // the agent list shows the current step
    if (type === "agent_settled") {
      this.onRunEnded?.(event.report as RunReport | undefined);
      const stopReason = (event.report as RunReport | undefined)?.stopReason;
      if (stopReason === "max_turns") {
        const limit = this.profile.limits?.maxTurnsPerRun;
        this.notify("warning", `已达到每次运行最多 ${limit ?? ""} 轮的上限，Agent 先停下了。发一句“继续”可以让它接着做。`);
      } else if (stopReason === "budget" && this.budgetFromAgent) {
        this.notify("warning", `${this.agentBudget?.().exceeded ?? "这个 Agent 的用量预算快用完了"}，Agent 先停下了。可以在 Agent 设置里调整预算。`);
      }
      const report = event.report as RunReport | undefined;
      this.reportSettled(Boolean(event.aborted), stopReason, report?.errorMessage);
      if (this.meta.pendingRestart) {
        this.restartAgent().catch((error) => this.log(`restart after profile change failed: ${(error as Error).message}`));
      } else {
        void this.refreshSettledHistory();
      }
    }
  }

  /** What the latest run was asked: the last user message (or delivered group message), shortened. */
  lastPrompt(): string {
    for (let i = this.transcript.messages.length - 1; i >= 0; i--) {
      const message = this.transcript.messages[i];
      // Notes from other tabs came in along the way; they asked for nothing.
      if (message.role !== "user" && !(message.role === "custom" && message.display && message.customType !== SESSION_NOTE_TYPE)) continue;
      const text = saidText(messageText(message)).replace(/\s+/g, " ").trim();
      if (text) return [...text].length > 80 ? `${[...text].slice(0, 80).join("")}…` : text;
    }
    return "";
  }

  /** Whether the agent used a tool that reads the web in this conversation (since the server started). */
  readWeb(sessionId: string | undefined): boolean {
    return Boolean(sessionId && this.webSessions.has(sessionId));
  }

  /** The latest run's changes as version snapshots, for "撤销这一轮的修改". */
  setLastRun(lastRun: AgentMeta["lastRun"]) {
    this.setMeta({ lastRun });
  }

  /**
   * Update the usage, and tell the group what the agent answered and what the
   * run used. Both asked right away, before any later prompt can start a new run.
   */
  private reportSettled(aborted: boolean, stopReason?: string, errorMessage?: string) {
    const { agentProcess: agent } = this;
    const usage = this.refreshUsage();
    if ((!this.onSettled && !this.settledWaiters.length) || !agent) return;
    const text = agent.send<{ text?: string | null }>({ type: "get_last_assistant_text" })
      .then((data) => (typeof data?.text === "string" ? data.text : null))
      .catch(() => lastAssistantText(this.transcript.messages));
    void Promise.all([text, usage]).then(([text, usage]) => this.settled({
      aborted,
      text,
      usage,
      ...(stopReason ? { stopReason } : {}),
      ...(stopReason === "error" && errorMessage ? { error: errorMessage } : {}),
    }));
  }

  /** The agent's tabs changed: tell a running process whether it has other tabs now (the next run asks about them). */
  syncParallelSessions() {
    const agent = this.agentProcess;
    // A start in progress sends it when done.
    if (!agent?.alive || this.starting) return;
    void this.sendParallelSessions(agent).catch(() => {});
  }

  private async sendParallelSessions(agent: AgentProcess) {
    const value = this.parallelSessions?.() ?? false;
    if (value === this.processParallel) return;
    this.processParallel = value;
    await agent.send({ type: "configure", config: { parallelSessions: value } });
  }

  /**
   * A note from another tab of the same agent (session_send): into the
   * conversation as context, steered in before the next model call when it is
   * working. A note never starts an agent: while it isn't running the note
   * waits (in memory) and goes in when it next starts.
   */
  async deliverNote(content: string, details: SessionNoteDetails): Promise<"now" | "queued"> {
    const message: InjectedMessage = { customType: SESSION_NOTE_TYPE, content, display: true, details };
    // Starting, or switching sessions: into the session it has once that is done.
    while (this.starting) await this.starting.catch(() => {});
    const agent = this.agentProcess;
    if (!agent?.alive || this.stopping) {
      this.pendingNotes = [...this.pendingNotes, message].slice(-MAX_PENDING_NOTES);
      return "queued";
    }
    await agent.send({ type: "inject", messages: [message], deliver: "context" });
    return "now";
  }

  /**
   * A sub-session's task (docs/multi-session-memory-design.md, part 6): into
   * the conversation as a message from the chat that started it, not the
   * user's, starting a run with `budget` (what that chat's run has left,
   * merged with the agent's own). The process starts first: on a full
   * machine this throws at once.
   */
  async deliverTask(content: string, details: SubSessionTaskDetails, budget?: RunBudget) {
    this.lastActiveAt = Date.now();
    const merged = this.runBudget(budget);
    const agent = await this.ensureStarted();
    if (!this.meta.sessionTitle) this.setMeta({ sessionTitle: details.title });
    await agent.send({
      type: "inject",
      messages: [{ customType: SUBSESSION_TASK_TYPE, content, display: true, details }],
      deliver: "followUp",
      ...(merged ? { budget: merged } : {}),
    });
  }

  /**
   * Group delivery: the group messages waiting for this member go into its
   * session (as context, or asking it to answer: `inject`), then the user's
   * own message follows as a real prompt, after any current work.
   */
  async deliverGroup(prompt?: { text: string; images?: ImageContent[] }, roundBudget?: RunBudget, current: () => boolean = () => true) {
    this.lastActiveAt = Date.now();
    const budget = this.runBudget(roundBudget);
    const agent = await this.ensureStarted();
    // The group may have been stopped (or this member removed) while it started: nothing to deliver then.
    if (!current()) return;
    const reply = (await this.onServerRequest?.({ op: "group_sync" })) as GroupReply | undefined;
    if (!current()) return;
    if (reply?.ok && "content" in reply && reply.content) {
      await agent.send({
        type: "inject",
        messages: [{ customType: GROUP_MESSAGE_TYPE, content: reply.content, display: true, details: reply.details }],
        deliver: reply.trigger ? "followUp" : "context",
        ...(budget ? { budget } : {}),
      });
    }
    if (prompt) await this.sendPrompt(prompt.text, prompt.images, "followUp", budget);
  }

  /**
   * A user prompt: steered into or queued after current work (`behavior`).
   * A budget (a group round's remainder) only reaches CapySpark; agent has none.
   */
  private async sendPrompt(
    rawText: string,
    images: ImageContent[] | undefined,
    behavior: "steer" | "followUp",
    roundBudget?: RunBudget,
    audio?: AudioContent[],
  ) {
    const text = rawText.trim();
    if (!text && !images?.length && !audio?.length) return;
    const budget = this.runBudget(roundBudget);
    const agent = await this.ensureStarted();
    // A new conversation is named after its first message, as the conversation list names it.
    if (!this.meta.sessionTitle && text && !this._group) this.setMeta({ sessionTitle: titleOf(text) });
    if (this.meta.userControl) {
      this.interruptedByTakeOver = false;
      this.setMeta({ userControl: false });
    }
    const settled = this.settledRuns;
    // Always say how to queue it: the agent may already be working before this side has heard
    // (agent_start comes after compaction and setup); CapySpark ignores it when idle.
    const reply = await agent.send<{ disposition?: string }>({
      type: "prompt",
      message: text,
      images,
      ...(audio?.length ? { audio } : {}),
      streamingBehavior: behavior,
      ...(budget ? { budget } : {}),
    });
    // A run started: working from now on, not from its first event (unless it already settled).
    if (reply?.disposition === "started" && this.agentProcess === agent && !this.starting
      && this.settledRuns === settled && this.meta.status !== "running") {
      this.setMeta({ status: "running" });
      this.onRunStarted?.();
    }
  }

  /**
   * The budget for a run starting now: a group round's remainder and the
   * agent's own, whichever is smaller. Throws when the agent's budget is used up.
   */
  private runBudget(roundBudget?: RunBudget): RunBudget | undefined {
    const check = this.agentBudget?.();
    if (check?.exceeded) throw new BudgetExceededError(`${check.exceeded}，暂时不能开始新的工作。可以在 Agent 设置里调整预算。`);
    const own = check?.remainder ?? null;
    const merged: RunBudget = { ...roundBudget };
    let fromAgent = false;
    if (own?.maxCost !== undefined && (merged.maxCost === undefined || own.maxCost < merged.maxCost)) {
      merged.maxCost = own.maxCost;
      fromAgent = true;
    }
    if (own?.maxTokens !== undefined && (merged.maxTokens === undefined || own.maxTokens < merged.maxTokens)) {
      merged.maxTokens = own.maxTokens;
      fromAgent = true;
    }
    // Queued messages join the current run, which keeps the budget it started with.
    if (this.meta.status !== "running") this.budgetFromAgent = fromAgent;
    return merged.maxCost === undefined && merged.maxTokens === undefined ? undefined : merged;
  }

  /** An assistant message ended: count what it used. */
  private reportUsage(message: Json | undefined) {
    if (!this.onUsage || message?.role !== "assistant") return;
    const amount = amountOf(message.usage);
    if (!amount) return;
    try {
      this.onUsage({ provider: String(message.provider ?? "unknown"), model: String(message.model ?? "unknown"), amount });
    } catch (error) {
      this.log(`could not record usage: ${(error as Error).message}`);
    }
  }

  /** Stop the current work and drop queued messages (the group was stopped). */
  async stopWork() {
    this.cancelPendingRequests();
    const agent = this.agentProcess;
    if (!agent?.alive) return;
    await agent.send({ type: "clear_queue" }).catch(() => {});
    if (this.meta.status === "running") await agent.send({ type: "abort" }).catch(() => {});
  }

  /** A request from the agent: a permission card, or a question for the registry. */
  private onHostRequest({ id, request }: HostRequestRecord) {
    if (request.kind === "sudo") {
      void this.askForSudo(id, request);
      return;
    }
    if (request.kind === "server") {
      void this.answerServerRequest(id, request.request);
      return;
    }
    if (request.kind === "permission") {
      const agent = this.agentProcess;
      if (!agent) return;
      if (this.unattended) {
        // Nobody is there to answer: refuse, and the run's record says so.
        agent.respondHost(id, { choice: "deny" });
        this.unattended({ toolName: request.toolName, title: request.title });
        return;
      }
      // The session grant covers the whole tool, so name the tool, not this call ("点击", not "双击").
      const { label } = describeTool(request.toolName);
      const labels = request.choices.map((choice) => request.labels?.[choice]
        ?? (choice === "allow" ? "允许" : choice === "deny" ? "拒绝" : `本次会话都允许「${label}」`));
      const cardId = `approval-${randomUUID()}`;
      this.permissionOptions.set(cardId, { rpcId: id, agent, labels, choices: request.choices });
      const ui: UIRequest = {
        id: cardId,
        method: "select",
        title: request.title,
        options: labels,
        approval: {
          toolCallId: request.toolCallId,
          toolName: request.toolName,
          args: this.transcript.tools[request.toolCallId]?.args ?? request.args ?? {},
        },
      };
      this.setMeta({ pendingRequests: [...this.meta.pendingRequests, ui] });
    }
  }

  private sudoEnabled() {
    return this.profile.sudo === true && allowsSudoTool(this.profile.tools)
      && !this.isInstance && !this.unattended && !this.selfTest && !this.disposed && !this.meta.userControl;
  }

  /** The signed command is independent of the ordinary permission choices and session grants. */
  private async askForSudo(rpcId: string, request: Extract<HostRequest, { kind: "sudo" }>) {
    const agent = this.agentProcess;
    if (!agent) return;
    const { command, reason, toolCallId } = request;
    const error = validateSudoInput(command, reason);
    if (error || !this.sudoEnabled() || this.sudoCall || this.meta.status !== "running") {
      agent.respondHost(rpcId, { sudo: sudoDenied(error ?? "当前 Agent 无法申请 sudo，或已有请求正在处理。") });
      return;
    }
    const call: SudoCall = { agent, rpcId, controller: new AbortController() };
    this.sudoCall = call;
    const result = await requestSudo({ agentId: this.id, command, reason }, call.controller.signal, (sudo, submit) => {
      call.cardId = `sudo-${sudo.id}`;
      call.submit = submit;
      const card: UIRequest = {
        id: call.cardId,
        title: "允许 Agent 在服务器上以 root 身份执行这条命令吗？",
        method: "select",
        options: [APPROVE_SUDO, "拒绝"],
        approval: { toolName: "sudo", toolCallId, args: {}, sudo },
      };
      this.setMeta({ pendingRequests: [...this.meta.pendingRequests, card] });
    }, this.sudoSocket).catch(() => sudoDenied("sudo 授权服务不可用。"));
    if (this.sudoCall !== call) return;
    this.sudoCall = undefined;
    if (call.cardId) this.dropRequest(call.cardId);
    if (this.agentProcess === agent && agent.alive) agent.respondHost(rpcId, { sudo: result });
  }

  private cancelSudo(reply = true) {
    const call = this.sudoCall;
    if (!call) return;
    this.sudoCall = undefined;
    call.controller.abort();
    if (call.cardId) this.dropRequest(call.cardId);
    if (reply && call.agent === this.agentProcess && call.agent.alive) {
      call.agent.respondHost(call.rpcId, call.submitted ? { sudo: sudoUnconfirmed() } : { cancelled: true });
    }
  }

  /** The agent's request to the server: answered by the registry, never shown to the user. */
  private async answerServerRequest(id: string, request: ServerRequest) {
    const agent = this.agentProcess;
    const withdrawn = new AbortController();
    this.serverRequests.set(id, withdrawn);
    let reply: ServerReply;
    try {
      reply = this.onServerRequest ? await this.onServerRequest(request, withdrawn.signal) : { ok: true };
    } catch (error) {
      reply = { ok: false, error: (error as Error).message };
    } finally {
      this.serverRequests.delete(id);
    }
    if (withdrawn.signal.aborted) return; // the agent stopped waiting for it
    if (this.agentProcess !== agent) return; // the agent restarted meanwhile; nobody is waiting for this answer
    try {
      agent?.respondHost(id, { server: reply });
    } catch {
      /* already gone */
    }
  }

  /** Answer an open request from the browser's response. */
  private answerRequest(message: { id: string; value?: string; confirmed?: boolean; cancelled?: boolean }) {
    const permission = this.permissionOptions.get(message.id);
    this.permissionOptions.delete(message.id);
    if (!permission || permission.agent !== this.agentProcess) return;
    if (message.cancelled) {
      permission.agent.respondHost(permission.rpcId, { cancelled: true });
    } else {
      // Every card is a permission request; an answer that is none of its choices dismisses it.
      const index = message.value === undefined ? -1 : permission.labels.indexOf(message.value);
      permission.agent.respondHost(permission.rpcId, index === -1 ? { cancelled: true } : { choice: permission.choices[index] });
    }
  }

  private dropRequest(id: string) {
    this.permissionOptions.delete(id);
    if (!this.meta.pendingRequests.some((r) => r.id === id)) return;
    this.setMeta({ pendingRequests: this.meta.pendingRequests.filter((r) => r.id !== id) });
  }

  /** Cancel every open dialog so blocked tool calls can unwind. */
  private cancelPendingRequests() {
    this.cancelSudo();
    for (const permission of this.permissionOptions.values()) {
      if (permission.agent !== this.agentProcess) continue;
      try {
        permission.agent.respondHost(permission.rpcId, { cancelled: true });
      } catch {
        /* already gone */
      }
    }
    this.permissionOptions.clear();
    if (this.meta.pendingRequests.length) this.setMeta({ pendingRequests: [] });
  }

  // -------------------------------------------------------------------------
  // Commands from the browser
  // -------------------------------------------------------------------------

  async handle(message: BridgeCommand, client?: AgentClient): Promise<void> {
    if (message.type === "prompt") this.lastActiveAt = Date.now();
    switch (message.type) {
      case "load_history": {
        if (!client) throw new Error("历史分页需要聊天连接。");
        const history = this.history;
        const agent = this.agentProcess;
        const fail = (error: string) => client.send({ type: "history_error", requestId: message.requestId, epoch: message.epoch, message: error });
        if (!history || !agent || history.epoch !== message.epoch) return fail("聊天已切换，请重新打开历史记录。");
        if (this.historyRequests.has(client)) return fail("历史记录正在加载，请稍后重试。");
        this.historyRequests.add(client);
        try {
          const page = message.cursor
            ? this.projectPage(await history.page({ cursor: message.cursor }))
            : await this.latestHistoryPage(agent, history);
          if (this.history !== history || this.agentProcess !== agent) return fail("聊天已切换，请重新打开历史记录。");
          client.send({ type: "history_page", requestId: message.requestId, epoch: history.epoch, page });
        } catch (error) {
          this.log(`could not load history page: ${error instanceof Error ? error.message : String(error)}`);
          fail("无法读取历史记录，请返回最新后重新浏览历史。");
        } finally {
          this.historyRequests.delete(client);
        }
        return;
      }
      case "prompt":
        await this.sendPrompt(message.text, message.images, message.behavior ?? "steer", undefined, message.audio);
        return;
      case "abort": {
        this.cancelPendingRequests();
        await this.agentProcess?.send({ type: "abort" });
        return;
      }
      case "restart": {
        this.cancelPendingRequests();
        await this.restartAgent();
        return;
      }
      case "new_session": {
        let agent = await this.ensureStarted();
        while (this.starting) agent = await this.starting;
        const wasRunning = this.meta.status === "running";
        this.setMeta({ status: "starting" });
        this.starting = (async () => {
          this.cancelPendingRequests();
          if (wasRunning) await agent.send({ type: "abort" });
          await agent.send({ type: "new_session" });
          this.setMeta({ lastRun: undefined });
          await this.refreshFromAgent(agent);
          // A new session starts on agent's default model; keep the selected model.
          await this.applySavedModel(agent);
          void this.refreshUsage();
          this.setMeta({ status: "idle" });
          return agent;
        })().catch((error) => {
          this.setMeta({ status: "error", error: (error as Error).message });
          throw error;
        }).finally(() => { this.starting = null; });
        await this.starting;
        return;
      }
      case "set_model": {
        const agent = await this.ensureStarted();
        const model = await agent.send<Json>({
          type: "set_model",
          provider: message.provider,
          modelId: message.id,
        });
        writeAgentSettings({ model: { provider: message.provider, id: message.id } }, this.paths.settingsFile);
        this.setMeta({ model: toModelRef(model) });
        return;
      }
      case "set_approval_mode": {
        const settings = writeAgentSettings({ approvalMode: message.mode }, this.paths.settingsFile);
        this.setMeta({ approvalMode: settings.approvalMode });
        return;
      }
      case "set_api_key": {
        if (this.meta.status === "running" || this.meta.status === "starting") {
          throw new Error("请先等待 Agent 空闲再修改 API Key。");
        }
        saveApiKey(message.provider, message.key);
        // The gateway reads the new key; every agent's model list is refreshed, no restart.
        await this.onCredentialsSaved?.();
        this.notify("info", `已保存 ${message.provider} 的 API Key。`);
        return;
      }
      case "set_custom_provider": {
        if (this.meta.status === "running" || this.meta.status === "starting") {
          throw new Error("请先等待 Agent 空闲再修改服务商。");
        }
        const config = saveCustomProvider(message.config);
        writeAgentSettings({ model: { provider: config.provider, id: config.modelId } }, this.paths.settingsFile);
        this.setMeta({ customProviders: readCustomProviders() });
        await this.onCredentialsSaved?.();
        // Switch to the saved model now; a stopped agent starts on it.
        if (this.agentProcess?.alive && !this.starting) await this.applySavedModel(this.agentProcess);
        this.notify("info", `已保存 ${config.provider} 的模型配置。`);
        return;
      }
      case "ui_response": {
        if (!this.meta.pendingRequests.some((r) => r.id === message.id)) return;
        const call = this.sudoCall;
        if (call && call.cardId === message.id) {
          this.dropRequest(message.id);
          if (!this.sudoEnabled() || call.agent !== this.agentProcess || this.meta.status !== "running") {
            this.cancelSudo();
            return;
          }
          const signature = !message.cancelled && message.value === APPROVE_SUDO ? message.sudoSignature : undefined;
          call.submitted = Boolean(signature);
          call.submit?.(signature);
          return;
        }
        this.answerRequest(message);
        this.dropRequest(message.id);
        return;
      }
      case "take_over": {
        if (this.meta.userControl) return;
        const wasRunning = this.meta.status === "running";
        this.interruptedByTakeOver = wasRunning;
        this.setMeta({ userControl: true });
        if (wasRunning) {
          this.cancelPendingRequests();
          await this.agentProcess?.send({ type: "abort" });
        }
        return;
      }
      case "hand_back": {
        if (!this.meta.userControl) return;
        this.setMeta({ userControl: false });
        if (this.interruptedByTakeOver || message.note) {
          this.interruptedByTakeOver = false;
          const note = message.note?.trim();
          await this.handle({
            type: "prompt",
            text: note ? `${HAND_BACK_PROMPT}\n\n补充说明：${note}` : HAND_BACK_PROMPT,
          });
        }
        return;
      }
    }
  }

  /**
   * Begin an empty conversation without starting agent for it (a group's
   * "新话题"): agent stops, `clear` takes the old session files out of the
   * session directory, and the next start begins a new session (also after
   * a server restart, since agent continues the latest one it finds).
   */
  async startOver(clear: () => void) {
    while (this.starting) await this.starting.catch(() => {});
    if (this.stopping) await this.stopping;
    this.cancelPendingRequests();
    const agent = this.agentProcess;
    this.agentProcess = null;
    if (agent) {
      // A start asked for meanwhile waits for the stop; this continues first, so it finds the old session gone.
      await this.stopDetached(agent);
      this.onRunEnded?.();
    }
    clear();
    this.sessionFile = undefined;
    this.history = null;
    this.transcript = emptyTranscript();
    this.usageMark = null;
    this.eventRevision++;
    this.meta = {
      ...this.meta,
      status: "stopped",
      error: undefined,
      sessionId: undefined,
      history: undefined,
      reviews: {},
      queue: { steering: [], followUp: [] },
      pendingRequests: [],
      lastRun: undefined,
      usage: undefined,
      pendingRestart: false,
    };
    this.broadcast({ type: "snapshot", snapshot: this.snapshot() });
    this.onChange?.();
  }

  /** The agent is deleted or the server stops: its process ends, and no start finishes after this. */
  async shutdown() {
    this.disposed = true;
    this.cancelPendingRequests();
    // A start in progress sees `disposed` at its next step and stops what it started.
    await this.starting?.catch(() => {});
    await this.stopping;
    const agent = this.agentProcess;
    this.agentProcess = null;
    await agent?.stop();
    this.revokeToken();
  }
}

/** Longest string argument of an approval request kept in agent summaries (sent to every tab, repeatedly). */
const REQUEST_ARG_CHARS = 4000;

/** An open request as the agent list sends it: long arguments shortened and marked. */
function shortenRequest(request: UIRequest): UIRequest {
  if (!request.approval) return request;
  if (request.approval.sudo && request.approval.sudo.command.length > REQUEST_ARG_CHARS) {
    // Only a complete, unmodified challenge can be signed from the agent's chat.
    return { ...request, approval: { ...request.approval, sudo: undefined, truncated: true } };
  }
  let truncated = false;
  const args = Object.fromEntries(Object.entries(request.approval.args).map(([key, value]) => {
    if (typeof value === "string" && value.length > REQUEST_ARG_CHARS) {
      truncated = true;
      return [key, `${value.slice(0, REQUEST_ARG_CHARS)}…`];
    }
    if (typeof value === "object" && value !== null && JSON.stringify(value).length > REQUEST_ARG_CHARS) {
      truncated = true;
      return [key, "…"];
    }
    return [key, value];
  }));
  return truncated ? { ...request, approval: { ...request.approval, args, truncated } } : request;
}

function toModelRef(model: Json): ModelRef {
  const input = model.input;
  return {
    provider: String(model.provider),
    id: String(model.id),
    images: Array.isArray(input) ? input.includes("image") : undefined,
    audio: model.audio === true,
  };
}

/**
 * The session's model, if it can actually be used. Without credentials agent
 * reports a placeholder ({ provider: "unknown" }); treat any model that is not
 * among the available (credentialed) ones as none, so the UI asks for a key.
 */
function usableModel(model: Json | undefined, available: ModelRef[]): ModelRef | null {
  if (!model) return null;
  const ref = toModelRef(model);
  return available.some((m) => m.provider === ref.provider && m.id === ref.id) ? ref : null;
}

function reviewFromEntry(entry: Json | undefined): ReviewRecord | null {
  if (!entry || entry.type !== "custom" || entry.customType !== REVIEW_ENTRY_TYPE) return null;
  const data = entry.data as ReviewRecord | undefined;
  return data && typeof data.toolCallId === "string" ? data : null;
}

/** Text of the last assistant message (what agent's get_last_assistant_text returns). */
function lastAssistantText(messages: ChatMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role !== "assistant") continue;
    const text = messageText(messages[i]).trim();
    return text || null;
  }
  return null;
}

function emptyHistoryPage(): HistoryPage {
  return { messages: [], reviews: {}, olderCursor: null };
}

function withoutImages(event: AgentEvent): AgentEvent {
  const content = (blocks: ChatMessage["content"]): ChatMessage["content"] => typeof blocks === "string" ? blocks
    : blocks.map((block) => block.type === "image" ? { type: "text" as const, text: "[图片暂时无法加载]" }
      : block.type === "audio" ? { type: "text" as const, text: "[录音暂时无法加载]" } : block);
  if (event.type === "message_start" || event.type === "message_end") return { ...event, message: { ...event.message, content: content(event.message.content) } };
  if (event.type === "tool_execution_end") return { ...event, result: event.result && { ...event.result, content: content(event.result.content ?? []) as Exclude<ChatMessage["content"], string> } };
  if (event.type === "tool_execution_update") return { ...event, partialResult: event.partialResult && { ...event.partialResult, content: content(event.partialResult.content ?? []) as Exclude<ChatMessage["content"], string> } };
  return event;
}
