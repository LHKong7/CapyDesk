/**
 * AgentRegistry — every agent the user has, one AgentBridge each, behind the
 * single `/agent` WebSocket.
 *
 *   browser ⇄ /agent ⇄ AgentRegistry ─┬─ AgentBridge("main")  ⇄ CapySpark
 *                                     ├─ AgentBridge("…")     ⇄ CapySpark
 *                                     └─ …
 *
 * - Every tab receives every agent's summary (`agents`), so the agent list,
 *   approvals and desktop marks work without subscribing.
 * - A tab subscribes to the agents it shows; only those stream snapshots and
 *   live events, tagged with `agentId`.
 * - CapySpark processes start on demand. Before one starts, the registry checks the
 *   machine's limits and stops the least recently active idle agent if needed.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { DEFAULT_DESKTOP_ID, desktopStateDir, resolveStateDir } from "../desktop/config";
import { DesktopLease, USER_ACTOR } from "../desktop/lease";
import { getDesktopStatus, startDesktop } from "../desktop/manager";
import {
  removeDedicatedDesktop,
  runningDedicatedDesktops,
  startDedicatedDesktop,
  stopDedicatedDesktop,
} from "../desktop/pool";
import { WindowTracker } from "../desktop/windows";
import { ModelGateway } from "./model-gateway";
import { BrowserGates, type BrowserGatesOptions } from "./browser-gates";
import { capySparkDir } from "./settings";
import {
  AdmitCancelled,
  availableMemory,
  CapacityError,
  hasRoomFor,
  memoryLimits,
  memoryLow,
  memoryPlentiful,
  MEMORY_BUDGET,
  type MemoryLimits,
} from "../system/memory";
import {
  DEFAULT_AGENT_ID,
  desktopMode,
  DREAM_RUN_TOOLS,
  dreamInstanceId,
  FIRST_SUB_INDEX,
  isAgentId,
  isSubIndex,
  MAX_SUB_INDEX,
  MAX_TAB_INDEX,
  maxSessions,
  normalizeProfile,
  parseTabInstanceId,
  PROFILE_LIMITS,
  sessionLabel,
  SUBSESSION_LIMITS,
  subSessionLabel,
  tabInstanceId,
  type AgentProfile,
} from "./agent-config";
import type {
  ActivityReply,
  ActivityRequest,
  BrowserReply,
  BrowserRequest,
  DesktopReply,
  DesktopRequest,
  MemoryReply,
  MemoryRequest as AgentMemoryRequest,
  ProfileReply,
  ProfileRequest as AgentProfileRequest,
  ServerReply,
  ServerRequest,
  SessionsReply,
  SessionsRequest,
  SiblingSession,
  SubSessionResult,
} from "./approval-shared";
import { AgentBridge, BudgetExceededError, type AgentClient, type BridgeGroup, type BridgeTab, type BridgeTask, type SettledResult } from "./bridge";
import { runOutcome, shortAnswer, SubSessions } from "./subsessions";
import { AgentTest, type AgentTestHost } from "./agent-test";
import type { AgentTestOptions, AgentTestReport } from "./agent-test-shared";
import { agentDir, agentPaths, dreamPaths, tabPaths, taskPaths, terminalTitle } from "./profile";
import type { RunBudget, RunReport } from "./capyspark-protocol";
import { newestFreeSession, readTabs, writeTabs } from "./tabs";
import { listProfiles, saveProfile, trashAgentFiles } from "./profile-store";
import {
  type AgentMeta,
  type AgentCommand,
  type AgentSummary,
  type BoardRequest,
  type ClientMessage,
  type DreamOverview,
  type DreamRequest,
  type LaterChange,
  type MemoryOverview,
  type MemoryRequest,
  type ProfileRequest,
  type ReportRequest,
  type ReportTarget,
  type TaskRequest,
  type ServerMessage,
  type SessionRequest,
  type SkillSummary,
  type WorkspaceRequest,
} from "./protocol";
import { deleteSkill, importSkill, listSkills, readSkill, saveSkill, skillExists } from "./skills";
import { readAgentSettings, writeAgentSettings } from "./settings";
import { HistoryMedia } from "./history-media";
import { memberPaths } from "./profile";
import {
  memberBoundary,
  memberInstanceId,
  parseMemberInstanceId,
  type GroupImage,
  type GroupProfile,
} from "../group/group-config";
import { GroupManager, type GroupHost } from "../group/manager";
import { GroupStore } from "../group/store";
import { deletePath, downloadFile, listDir, makeDir, movePath, previewOf, readFile, uploadFile, writeText, type FileScope } from "../workspace/files";
import { readVoiceSettings, writeVoiceSettings } from "./voice-store";
import { VOICE_LIMITS } from "./voice";
import { workspaceRelativePath } from "../workspace/workspace-config";
import { WorkspaceManager } from "../workspace/manager";
import { actorName, WorkspaceActivity, type ChangeActor } from "../workspace/activity";
import { versionsAvailable, WorkspaceVersions, type VersionScope } from "../workspace/versions";
import { sandboxAvailable } from "../workspace/sandbox";
import {
  HOME_WORKSPACE_ID,
  KEEP_DAYS,
  NOTES_FILE,
  type LaunchWorkspace,
  type WorkspaceAccess,
  type WorkspaceGrant,
  type WorkspaceSummary,
} from "../workspace/workspace-config";
import { notesTemplate } from "../group/prompt";
import { isNewMemberId } from "../group/templates";
import { UsageLedger } from "../usage/ledger";
import { buildRunReport, urlProjector } from "../report/build";
import { renderReportHtml, renderReportMarkdown } from "../report/render";
import type { RunReportData, RunSelector } from "../report/report-config";
import { ShareStore } from "../report/shares";
import { KnowledgeService } from "../knowledge/service";
import { answerKnowledgeTool } from "../knowledge/tools";
import { validateBundle } from "../knowledge/validate";
import type { KnowledgeSummary, LaunchKnowledge } from "../knowledge/knowledge-config";
import { findSession, listSessions, sessionIdFromName, sessionStarted, sessionTitle } from "./session-list";
import { checkEntryInput, dreamingEnabled, DREAM_LIMITS, memoryEnabled, MEMORY_LIMITS, MEMORY_STATUSES, type DreamingSettings } from "../memory/memory-config";
import { DreamManager, type DreamHost, type DreamSource, type TidyResult } from "../memory/dream";
import { dreamSystemPrompt } from "../memory/dream-prompt";
import { isValidCron } from "../tasks/cron";
import { compactionSummary, lightSummary, withSubSession } from "../memory/recall";
import { MemoryError, MemoryStore } from "../memory/store";
import { answerMemoryTool } from "../memory/tools";
import { checkBasics, checkProfileEntryInput, userProfileAccess } from "../profile/profile-config";
import { profileEntryLine } from "../profile/prompt";
import { ProfileError, ProfileStore } from "../profile/store";
import { answerProfileTool } from "../profile/tools";
import { describeTool } from "./tool-meta";
import { TaskManager, type RunOutcome } from "../tasks/manager";
import { TaskStore } from "../tasks/store";
import {
  parseTaskInstanceId,
  taskInstanceId,
  TRIGGER_KIND_TEXT,
  type TaskProfile,
} from "../tasks/task-config";
import { resolveInside } from "../workspace/paths";
import {
  budgetExceeded,
  budgetRemainder,
  isDay,
  type BudgetStatus,
  type UsageAmount,
  type UsageReport,
  type UsageSource,
} from "../usage/usage-config";

/** What the /agent WebSocket needs from the registry (a single AgentBridge fits too, for tests). */
export interface AgentHub {
  addClient(client: AgentClient): () => void;
  handle(message: ClientMessage, client?: AgentClient): Promise<void>;
}

const MAX_SUBSCRIPTIONS = 4;
const MAX_AGENTS = 64;
const ROSTER_DELAY_MS = 120;
/** The longest note session_send takes. */
const NOTE_CHARS = 4000;
/** One line, at most `max` characters. */
const shorten = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};


interface ClientState {
  /** agentId → the tagged client registered with that bridge, and how to remove it. */
  subscriptions: Map<string, () => void>;
  /** This tab shows the shared desktop and wants its windows. */
  watchingDesktop: boolean;
  /** One stable tagged client per agent, so bridges can key per-client state on it. */
  tagged: Map<string, AgentClient>;
}

interface RegistryOptions {
  log?: (message: string) => void;
  stateDir?: string;
  /** Without `maxBrowsers`, it follows from `total` as memoryLimits computes it. */
  limits?: Omit<MemoryLimits, "maxBrowsers"> & Partial<Pick<MemoryLimits, "maxBrowsers">>;
  /** Stop agents idle this long; default from the machine's memory (10 min under 4 GiB, else 30). 0 disables. */
  idleStopMs?: number;
  /** While memory is plentiful (`memoryPlentiful`), idle agents keep running up to this long instead; default 4 × idleStopMs. */
  idleKeepMs?: number;
  /** How often to look for memory running out (`relieveMemoryPressure`); default 10 s where memory can be measured (Linux), 0 disables. */
  pressureCheckMs?: number;
  /** Where existing folders may be attached as workspaces (default CAPYDESK_WORKSPACE_ROOTS or the home directory). */
  workspaceRoots?: string[];
  /** The home workspace's directory (default CAPYDESK_AGENT_CWD or the home directory). */
  homePath?: string;
  /** How often dreams' schedules are looked at (default a minute); 0: never (tests run dreams by hand). */
  dreamTickMs?: number;
  /** How browser gates run (tests); false: never (agents set to browser-harness get none). */
  browserGates?: Partial<Pick<BrowserGatesOptions, "allowUnsandboxed" | "env" | "entry" | "harnessPaths">> | false;
}

/** The browser slot of an agent's browser gate, next to the agents' own browsers (bridge ids). */
const gateSlot = (agentId: string) => `gate:${agentId}`;

const GiB = 1024 ** 3;

export class AgentRegistry implements AgentHub {
  private readonly bridges = new Map<string, AgentBridge>();
  private readonly clients = new Map<AgentClient, ClientState>();
  private readonly stateDir: string;
  private readonly limits: MemoryLimits;
  private readonly log: (message: string) => void;
  private rosterTimer: ReturnType<typeof setTimeout> | null = null;
  private boardChanged = false;
  /** Turn-taking on the shared desktop. */
  readonly lease: DesktopLease;
  /** Turn-taking on each dedicated desktop (by desktop id, its agent's id): the agent and its instances share it. */
  private readonly dedicatedLeases = new Map<string, DesktopLease>();
  /** The files each chat tab's latest finished run changed, per workspace (for its sibling tabs). */
  private readonly lastRunFiles = new Map<string, Map<string, string[]>>();
  /** Sub-sessions: which chat started each, their runs and the budget they share (docs/multi-session-memory-design.md, part 6). */
  private readonly subs = new SubSessions();
  /** The sub-session index each agent gives next (they go round, so a closed one's id isn't reused at once). */
  private readonly subCursor = new Map<string, number>();
  /** Chats whose current run started sub-sessions: if that run is stopped, so are they. */
  private readonly watchedParents = new Set<string>();
  private readonly windows: WindowTracker;
  private readonly idleStopMs: number;
  private readonly idleKeepMs: number;
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private pressureTimer: ReturnType<typeof setInterval> | null = null;
  private relieving = false;
  /** Agents (and instances, `t-` test instances too) whose browser is running, by bridge id; browser gates' as `gate:<agent id>`. */
  private readonly browsers = new Set<string>();
  /** The browser gates of agents set to use browser-harness (lib/agent/browser-gates.ts). */
  private readonly gates: BrowserGates | null;
  /** Member instances waiting for a run slot. */
  private readonly waiting = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  /** The workspaces agents work in. */
  readonly workspaces: WorkspaceManager;
  /** Who changed what in each workspace. */
  readonly activity: WorkspaceActivity;
  /** Version snapshots of workspaces that keep them. */
  readonly versions: WorkspaceVersions;
  /** Agent Team groups and their members' instances. */
  readonly groups: GroupManager;
  private readonly media: HistoryMedia;
  /** CapySpark's model gateway: pi's ModelRuntime for every agent, and the settings page's providers and logins. */
  readonly gateway: ModelGateway;
  /** Provider logins in progress and the tab that started each. */
  private readonly logins = new Map<string, AgentClient>();
  /** Agent tests in progress, by agent id (lib/agent/agent-test.ts). */
  private readonly tests = new Map<string, AgentTest>();
  /** The latest test report of each agent, sent to every tab (also kept in agents/<id>/test-report.json). */
  private readonly testReports = new Map<string, AgentTestReport>();
  /** Every model reply's usage, by day, agent and model (the usage page, budgets). */
  readonly usage: UsageLedger;
  /** Run reports shared as read-only pages (`/share/<id>`). */
  readonly shares: ShareStore;
  /** Scheduled tasks and their triggers (lib/tasks/). */
  readonly tasks: TaskManager;
  /** Knowledge bases (OKF bundles) agents mount and read (lib/knowledge/). */
  readonly knowledge: KnowledgeService;
  /** Agents' memories: their notes and the summaries of their conversations (lib/memory/). */
  readonly memory: MemoryStore;
  /** The user profile every agent shares; only the user writes it, agents propose (lib/profile/). */
  readonly userProfile: ProfileStore;
  /** Agents' dreams: when, the review, the wake reports (lib/memory/dream.ts). */
  readonly dreams: DreamManager;
  /** Dream instances tidying now, by agent id (outside `bridges`: no tab sees them). */
  private readonly dreamBridges = new Map<string, AgentBridge>();

  constructor(options: RegistryOptions = {}) {
    this.log = options.log ?? (() => {});
    this.stateDir = options.stateDir ?? resolveStateDir();
    const limits = options.limits ?? memoryLimits();
    this.limits = { ...limits, maxBrowsers: limits.maxBrowsers ?? memoryLimits(limits.total).maxBrowsers };
    this.idleStopMs = options.idleStopMs ?? (this.limits.total < 4 * GiB ? 10 : 30) * 60_000;
    this.idleKeepMs = Math.max(this.idleStopMs, options.idleKeepMs ?? 4 * this.idleStopMs);
    if (this.idleStopMs > 0) {
      this.idleTimer = setInterval(() => void this.stopIdleAgents(), Math.min(60_000, this.idleStopMs));
      this.idleTimer.unref?.();
    }
    const pressureCheckMs = options.pressureCheckMs ?? (availableMemory() === null ? 0 : 10_000);
    if (pressureCheckMs > 0) {
      this.pressureTimer = setInterval(() => void this.relieveMemoryPressure(), pressureCheckMs);
      this.pressureTimer.unref?.();
    }
    this.lease = new DesktopLease({ onChange: () => this.scheduleRoster() });
    this.windows = new WindowTracker({
      desktop: async () => {
        const state = (await getDesktopStatus(this.stateDir)).state;
        return state ? { display: state.display, width: state.width, height: state.height } : null;
      },
      terminalTitles: () => new Map([...this.bridges.values()].map((bridge) => [terminalTitle(bridge.id, bridge.displayName), bridge.id])),
      onUpdate: (windows) => this.sendToWatchers({ type: "desktop_windows", desktopId: DEFAULT_DESKTOP_ID, windows }),
      log: this.log,
    });
    this.workspaces = new WorkspaceManager({
      stateDir: this.stateDir,
      log: this.log,
      roots: options.workspaceRoots,
      homePath: options.homePath,
    });
    this.activity = new WorkspaceActivity((id) => this.workspaces.recordDir(id));
    this.versions = new WorkspaceVersions((id) => this.workspaces.recordDir(id), this.log);
    this.knowledge = new KnowledgeService({
      stateDir: this.stateDir,
      log: this.log,
      usedBy: (id) => this.knowledgeUsers(id),
      broadcast: (message) => this.broadcast(message),
    });
    this.memory = new MemoryStore({ log: this.log });
    this.userProfile = new ProfileStore(path.join(this.stateDir, "profile"), { log: this.log });
    // Before any bridge: each one is given the gateway (and the media store) when it is added.
    this.media = new HistoryMedia(this.stateDir);
    this.usage = new UsageLedger(this.stateDir, this.log);
    this.shares = new ShareStore(this.stateDir);
    this.gateway = new ModelGateway({ stateDir: this.stateDir, capySparkDir: capySparkDir(this.stateDir), version: appVersion(), log: this.log });
    this.gates = options.browserGates === false ? null : new BrowserGates({
      ...options.browserGates,
      stateDir: this.stateDir,
      log: this.log,
      browser: (agentId, request) => this.browserRequest(gateSlot(agentId), request),
      onChange: () => this.scheduleRoster(),
    });
    for (const profile of listProfiles(this.stateDir, this.log)) {
      // reserved for instances
      if (parseMemberInstanceId(profile.id) || parseTaskInstanceId(profile.id) || parseTabInstanceId(profile.id)) continue;
      // Not inside `gates?.set(…)`: without gates, optional chaining would skip adding the agent.
      const agent = this.add(this.upgrade(profile));
      this.gates?.set(agent.profile);
      const report = readTestReport(this.stateDir, profile.id);
      if (report) this.testReports.set(profile.id, report);
    }
    // The chat tabs each agent had open, each with its own conversation.
    for (const agent of this.agentBridges()) this.restoreTabs(agent);
    this.groups = new GroupManager(new GroupStore(this.stateDir, this.log), this.groupHost(), this.log);
    this.groups.upgrade();
    for (const group of this.groups.groups()) void this.syncInstances(group, []);
    // After the agents: tasks check that theirs exist.
    this.tasks = new TaskManager(new TaskStore(this.stateDir, this.log), this.taskHost());
    this.dreams = new DreamManager(this.dreamHost(), { tickMs: options.dreamTickMs });
    this.log(`agents: ${this.bridges.size}; at most ${this.limits.maxRunningAgents} running at once`);
  }

  private add(profile: AgentProfile, member?: { group: BridgeGroup }, task?: BridgeTask, board = false, tab?: BridgeTab): AgentBridge {
    const { id } = profile;
    /** The agent it works as: itself, or a member's, task's or tab's agent. */
    const base = member?.group.agentId ?? task?.agentId ?? tab?.agentId ?? id;
    /** One of the agent's own chat tabs (not a group member or task): its sessions are the agent's. */
    const chat = !member && !task;
    const bridge = new AgentBridge({
      log: this.log,
      stateDir: this.stateDir,
      profile,
      admit: () => this.admit(id),
      onChange: () => {
        this.scheduleRoster();
        this.wakeWaiting();
      },
      onServerRequest: (request, signal) => this.serverRequest(id, request, signal),
      onRunStarted: () => {
        this.activity.beginRun(id);
        // A sub-session works from its task (or a message) until it settles; a chat's new run shares a new budget with its sub-sessions.
        if (tab?.sub) this.subs.started(id);
        else if (chat) this.subs.parentRunStarted(id);
        // The run's changes need a version to go back to.
        for (const grant of this.bridges.get(id)?.summary().workspaces ?? []) {
          if (grant.access === "write") void this.ensureVersions(grant.id);
        }
      },
      onRunEnded: (report) => {
        this.releaseDesktop(id);
        void this.snapshotRun(id, report);
      },
      onCredentialsSaved: () => this.credentialsSaved(),
      gateway: this.gateway,
      onUsage: (usage) => {
        this.recordUsage(base, member ? "group" : task ? "task" : "chat", usage);
        if (tab?.sub) this.subUsed(id, usage.amount.tokens, usage.amount.cost);
      },
      agentBudget: () => this.budgetCheck(base),
      prepareDesktop: (current) => this.prepareDesktop(current, member || task || tab ? base : current.id),
      launchWorkspaces: (current) => this.launchWorkspaces(current),
      launchKnowledge: (current) => this.launchKnowledge(current),
      ...(member
        ? {
            paths: memberPaths(this.stateDir, member.group.id, member.group.agentId),
            group: member.group,
            onSettled: (result) => this.groups.onSettled(member.group.id, member.group.agentId, result),
          }
        : {}),
      ...(task ? { paths: taskPaths(this.stateDir, task.id, task.agentId, board), task } : {}),
      ...(tab
        ? {
            // A sub-session keeps its conversations in a folder of its agent's session directory.
            paths: tabPaths(this.stateDir, tab.agentId, tab.index, tab.sub ? this.bridges.get(tab.agentId)?.sessionDirectory() : undefined),
            tab,
            ...(tab.sub ? { onSettled: (result: SettledResult) => this.subSettled(id, result) } : {}),
          }
        : {}),
      ...(chat
        ? {
            chooseSession: () => this.chooseSession(id),
            onSessionChanged: () => this.saveTabs(base),
            parallelSessions: () => this.tabsOf(base).length > 1,
            onCompacted: (summary: string) => void this.summarizeCompaction(id, summary),
          }
        : {}),
    });
    this.bridges.set(id, bridge);
    return bridge;
  }

  /** The agents the user has (not member, task or session instances). */
  private agentBridges(): AgentBridge[] {
    return [...this.bridges.values()].filter((bridge) => !bridge.isInstance);
  }

  // -------------------------------------------------------------------------
  // Parallel sessions: an agent's chat tabs (docs/multi-session-memory-design.md)
  // -------------------------------------------------------------------------

  /** An agent's chat tabs: the agent's own bridge first, then its session instances by index. */
  private tabsOf(agentId: string): AgentBridge[] {
    const agent = this.bridges.get(agentId);
    if (!agent || agent.isInstance) return [];
    const tabs = [...this.bridges.values()].filter((bridge) => bridge.tab?.agentId === agentId);
    return [agent, ...tabs.sort((a, b) => a.tab!.index - b.tab!.index)];
  }

  /**
   * How a session instance works: its agent's profile with the tab's id (the
   * gated browser and sudo stay with the agent's own tab). A sub-session
   * starts none of its own, and has no desktop unless its task asked for one.
   */
  private tabProfile(agent: AgentProfile, tab: Pick<BridgeTab, "index" | "sub">): AgentProfile {
    const profile: AgentProfile = { ...agent, id: tabInstanceId(agent.id, tab.index) };
    delete profile.browser;
    delete profile.sudo;
    if (tab.sub) {
      delete profile.subSessions;
      if (!tab.sub.desktop) profile.desktop = { mode: "none" };
    }
    return profile;
  }

  /** The user's own tabs of an agent (its sub-sessions left out), the agent's own first. */
  private userTabs(agentId: string): AgentBridge[] {
    return this.tabsOf(agentId).filter((bridge) => !bridge.tab?.sub);
  }

  /** The sub-sessions a chat started that are still open. */
  private subsOf(parentId: string): AgentBridge[] {
    return [...this.bridges.values()].filter((bridge) => bridge.tab?.sub?.parent === parentId);
  }

  /** The tab of the agent that has this session file open (or will open it when it starts). */
  private holderOf(agentId: string, file: string): AgentBridge | undefined {
    const target = path.resolve(file);
    return this.tabsOf(agentId).find((bridge) => bridge.currentSessionFile && path.resolve(bridge.currentSessionFile) === target);
  }

  /**
   * The session a chat tab starts in when it has none yet. A new tab begins
   * a new one. The agent's own tab continues the newest as it always has,
   * except that with other tabs open it takes the newest none of them has.
   */
  private chooseSession(id: string): { file?: string; fresh?: boolean } | undefined {
    const bridge = this.bridges.get(id);
    if (!bridge) return undefined;
    if (bridge.tab) return { fresh: true };
    const others = this.tabsOf(bridge.baseAgentId).filter((tab) => tab !== bridge);
    if (!others.length) return undefined;
    const taken = new Set(others.flatMap((tab) => (tab.currentSessionFile ? [path.resolve(tab.currentSessionFile)] : [])));
    const file = newestFreeSession(bridge.sessionDirectory(), taken);
    return file ? { file } : { fresh: true };
  }

  /** Record the agent's tabs and their sessions (lib/agent/tabs.ts). */
  private saveTabs(agentId: string) {
    // Sub-sessions aren't brought back after a restart: the run that waited for them is gone.
    const tabs = this.userTabs(agentId);
    if (!tabs.length) return;
    try {
      writeTabs(this.stateDir, agentId, tabs.map((bridge) => ({
        instance: bridge.id,
        ...(bridge.currentSessionFile ? { file: bridge.currentSessionFile } : {}),
        openedAt: bridge.tab?.openedAt ?? 0,
      })));
    } catch (error) {
      this.log(`could not save the tabs of ${agentId}: ${(error as Error).message}`);
    }
  }

  /** After a server restart: the agent's tabs again, each to reopen its own session when it starts. */
  private restoreTabs(agent: AgentBridge) {
    // Sub-sessions open when the server stopped: their terminals and sandbox /tmp go (their conversations stay).
    const tabsDir = path.join(agentDir(this.stateDir, agent.id), "tabs");
    for (const name of fs.existsSync(tabsDir) ? fs.readdirSync(tabsDir) : []) {
      if (/^\d+$/.test(name) && isSubIndex(Number(name))) fs.rmSync(path.join(tabsDir, name), { recursive: true, force: true });
    }
    const records = readTabs(this.stateDir, agent.id);
    if (!records.length) return;
    const dir = path.resolve(agent.sessionDirectory());
    const ours = (file: string | undefined) => (file && path.dirname(path.resolve(file)) === dir ? file : undefined);
    for (const record of records) {
      const file = ours(record.file);
      if (record.instance === agent.id) {
        if (file) agent.useSession(file);
        continue;
      }
      const index = parseTabInstanceId(record.instance)?.index;
      if (!index || isSubIndex(index) || this.bridges.has(record.instance)) continue;
      const tab = this.add(this.tabProfile(agent.profile, { index }), undefined, undefined, false, { agentId: agent.id, index, openedAt: record.openedAt });
      if (file) tab.useSession(file);
    }
  }

  /**
   * Open another chat tab for the agent: a new conversation, or `sessionId`.
   * A session already open in one of its tabs is not opened twice: that tab
   * is the answer.
   */
  private async openTab(agentId: string, sessionId?: string): Promise<{ instanceId: string }> {
    const agent = this.bridges.get(agentId);
    if (!agent || agent.isInstance) throw new Error("这个 agent 已不存在。");
    let file: string | undefined;
    if (sessionId) {
      file = (await findSession(agent.sessionDirectory(), sessionId)) ?? undefined;
      if (!file) throw new Error("这个会话已不存在。");
      const holder = this.holderOf(agentId, file);
      if (holder) return { instanceId: holder.id };
    }
    // Sub-sessions don't count: the limit is the user's tabs.
    const tabs = this.userTabs(agentId);
    const limit = maxSessions(agent.profile);
    if (tabs.length >= limit) throw new Error(`这个 agent 最多同时打开 ${limit} 个会话，请先关闭一个标签页。`);
    const used = new Set(tabs.map((bridge) => bridge.tab?.index ?? 0));
    let index = 1;
    while (used.has(index)) index++;
    if (index > MAX_TAB_INDEX) throw new Error("打开的会话太多了，请先关闭一个标签页。");
    const bridge = this.add(this.tabProfile(agent.profile, { index }), undefined, undefined, false, { agentId, index, openedAt: Date.now() });
    if (file) bridge.useSession(file);
    this.saveTabs(agentId);
    this.syncParallel(agentId);
    this.log(`agent ${agentId}: opened tab ${index}${sessionId ? ` on session ${sessionId}` : ""}`);
    this.scheduleRoster();
    return { instanceId: bridge.id };
  }

  /** Tell the agent's running tabs whether they have others now (the parallel_sessions section and tools). */
  private syncParallel(agentId: string) {
    for (const tab of this.tabsOf(agentId)) tab.syncParallelSessions();
  }

  /** Close one of the agent's extra tabs: stop it; its conversation stays in the list. */
  private async closeTab(instanceId: string) {
    const bridge = this.bridges.get(instanceId);
    const tab = bridge?.tab;
    if (!bridge || !tab) throw new Error("这个标签页已经关闭了。");
    await this.dropTab(bridge);
    this.saveTabs(tab.agentId);
    this.syncParallel(tab.agentId);
    this.log(`agent ${tab.agentId}: closed tab ${tab.index}`);
    this.scheduleRoster();
  }

  private async dropTab(bridge: AgentBridge) {
    const tab = bridge.tab;
    if (!tab || this.bridges.get(bridge.id) !== bridge) return;
    const { id } = bridge;
    // A chat's sub-sessions close with it.
    for (const child of this.subsOf(id)) await this.dropTab(child);
    if (tab.sub) this.subs.closed(id);
    this.subs.parentGone(id);
    this.watchedParents.delete(id);
    for (const state of this.clients.values()) {
      state.subscriptions.get(id)?.();
      state.subscriptions.delete(id);
      state.tagged.delete(id);
    }
    this.bridges.delete(id);
    this.forgetDesktop(id);
    this.lastRunFiles.delete(id);
    await bridge.shutdown();
    this.activity.forgetReader(id);
    const paths = tabPaths(this.stateDir, tab.agentId, tab.index, tab.sub ? path.dirname(bridge.sessionDirectory()) : undefined);
    execFile("tmux", ["-L", paths.tmuxSocket, "kill-server"], () => {});
    // Its Agent Terminal, sandbox /tmp and browser profile; the sessions are the agent's and stay.
    fs.rmSync(path.dirname(paths.instructionsFile), { recursive: true, force: true });
  }

  /** How a chat tab is named to its siblings and the model: "会话 1" is the agent's own. */
  private tabLabel(bridge: AgentBridge): string {
    return bridge.tab?.sub ? subSessionLabel(bridge.tab.sub.title) : sessionLabel(bridge.tab?.index ?? 0);
  }

  /** A chat tab and the agent's other tabs, as they are now (the `<parallel_sessions>` section, sessions_list). */
  private sessionsContext(id: string): SessionsReply {
    const bridge = this.bridges.get(id);
    // Group members and tasks work in sessions of their own: no siblings.
    if (!bridge || bridge.isBackground) return { ok: true, self: { id, label: "" }, siblings: [] };
    const siblings = this.tabsOf(bridge.baseAgentId)
      .filter((tab) => tab !== bridge)
      .map((tab) => this.sibling(tab));
    return { ok: true, self: { id, label: this.tabLabel(bridge) }, siblings };
  }

  private sibling(tab: AgentBridge): SiblingSession {
    const summary = tab.summary();
    const working = summary.status === "running";
    const status: SiblingSession["status"] = working
      ? summary.requests.length ? "waiting" : "running"
      : summary.status === "error" ? "error" : summary.status === "stopped" ? "stopped" : "idle";
    const step = working && summary.step ? describeTool(summary.step.toolName, summary.step.args) : null;
    const changes = working ? this.activity.runFiles(tab.id) : this.lastRunFiles.get(tab.id) ?? new Map<string, string[]>();
    const files = this.fileNames(changes);
    return {
      id: tab.id,
      label: this.tabLabel(tab),
      title: summary.sessionTitle ?? null,
      status,
      ...(step ? { step: shorten(step.summary ? `${step.label}: ${step.summary}` : step.label, 160) } : {}),
      files,
      activeAt: tab.lastActiveAt,
      ...(tab.tab?.sub ? { sub: { parent: tab.tab.sub.parent, title: tab.tab.sub.title } } : {}),
    };
  }

  /** session_send: a note from one chat tab into another tab of the same agent. */
  private async sessionSend(id: string, request: Extract<SessionsRequest, { op: "session_send" }>): Promise<SessionsReply> {
    const bridge = this.bridges.get(id);
    if (!bridge || bridge.isBackground) return { ok: false, error: "You have no other sessions open." };
    const target = this.tabsOf(bridge.baseAgentId).find((tab) => tab.id === request.to);
    if (!target || target === bridge) return { ok: false, error: `No other session has the id ${JSON.stringify(request.to)}; sessions_list shows their ids.` };
    const text = request.text.trim();
    if (!text) return { ok: false, error: "The note is empty." };
    if (text.length > NOTE_CHARS) return { ok: false, error: `A note may be at most ${NOTE_CHARS} characters; put longer content in a file and name it.` };
    const label = this.tabLabel(bridge);
    const title = bridge.summary().sessionTitle ?? null;
    const content = `[来自「${title ? `${label} · ${title}` : label}」的留言]\n${text}`;
    const delivered = await target.deliverNote(content, { from: id, label, title });
    this.log(`agent ${bridge.baseAgentId}: note from ${id} to ${target.id} (${delivered})`);
    return { ok: true, delivered };
  }

  /** Files changed, per workspace, as "<workspace name>/<path>" (at most `max`). */
  private fileNames(changes: Map<string, string[]>, max = 20): string[] {
    const files: string[] = [];
    for (const [workspaceId, paths] of changes) {
      const name = this.workspaces.get(workspaceId)?.name ?? workspaceId;
      for (const file of paths) if (files.length < max) files.push(`${name}/${file}`);
    }
    return files;
  }

  // -------------------------------------------------------------------------
  // Sub-sessions (docs/multi-session-memory-design.md, part 6): a chat hands a
  // task to a session of its own, a tab under it, and waits for the answer.
  // -------------------------------------------------------------------------

  /** session_spawn: start a sub-session for a task under the asking chat. Fails at once without a run slot. */
  private async subSessionSpawn(parentId: string, request: Extract<SessionsRequest, { op: "subsession_spawn" }>): Promise<SessionsReply> {
    const parent = this.bridges.get(parentId);
    if (!parent || parent.isBackground || parent.tab?.sub) return { ok: false, error: "Only the agent's own chats start sub-sessions." };
    if (parent.profile.subSessions !== true) return { ok: false, error: "Sub-sessions are off for you." };
    const agent = this.bridges.get(parent.baseAgentId);
    if (!agent) return { ok: false, error: "The agent no longer exists." };
    const title = typeof request.title === "string" ? request.title.trim().replace(/\s+/g, " ") : "";
    const task = typeof request.task === "string" ? request.task.trim() : "";
    if (!title || !task) return { ok: false, error: "Give a title and a task." };
    if ([...title].length > SUBSESSION_LIMITS.title || task.length > SUBSESSION_LIMITS.task) return { ok: false, error: "The title or the task is too long." };
    // What the chat's run has left is shared by the sub-sessions it starts.
    const left = budgetOf(request.budget);
    const pool = this.subs.poolFor(parentId, left);
    const share = SubSessions.share(pool, left);
    if (pool?.exhausted || (share && ((share.maxTokens ?? 1) <= 0 || (share.maxCost ?? 1) <= 0))) {
      return { ok: false, error: "This run's budget is used up: no sub-session can start." };
    }
    // At most `open` sub-sessions of a chat are open: a new one closes the oldest that is done.
    const open = this.subsOf(parentId).sort((a, b) => a.tab!.openedAt - b.tab!.openedAt);
    if (open.length >= SUBSESSION_LIMITS.open) {
      const done = open.find((bridge) => !this.subs.get(bridge.id)?.working && bridge.status !== "running" && !bridge.hasPendingRequests);
      if (!done) return { ok: false, error: `You already have ${SUBSESSION_LIMITS.open} sub-sessions working; wait for one (session_wait) first.` };
      await this.dropTab(done);
    }
    const index = this.nextSubIndex(agent.id);
    if (!index) return { ok: false, error: "The agent has too many sub-sessions open; wait for some to finish." };
    const conversation = parent.summary().sessionTitle ?? null;
    const label = this.tabLabel(parent);
    const tab: BridgeTab = {
      agentId: agent.id,
      index,
      openedAt: Date.now(),
      sub: {
        parent: parentId,
        parentLabel: conversation ? `${label} (${JSON.stringify(conversation)})` : label,
        title,
        desktop: request.desktop === true && desktopMode(agent.profile) !== "none",
      },
    };
    const bridge = this.add(this.tabProfile(agent.profile, tab), undefined, undefined, false, tab);
    this.subs.add({ id: bridge.id, agentId: agent.id, parent: parentId, title, openedAt: tab.openedAt, pool });
    this.subs.started(bridge.id);
    this.watchParent(parent);
    this.syncParallel(agent.id);
    this.scheduleRoster();
    try {
      // The conversation's title is in the sub-session's system prompt (parentLabel) and the card's details.
      await bridge.deliverTask(`[来自「${label}」的子任务「${title}」]\n${task}`, { from: parentId, label, conversation, title }, share);
    } catch (error) {
      // It never started (no run slot, no budget left): its tab goes again.
      this.log(`agent ${agent.id}: sub-session ${bridge.id} could not start: ${(error as Error).message}`);
      this.subs.forget(bridge.id);
      await this.dropTab(bridge);
      this.syncParallel(agent.id);
      this.scheduleRoster();
      return { ok: false, error: spawnError(error) };
    }
    this.log(`agent ${agent.id}: ${parentId} started sub-session ${bridge.id} (${title})`);
    return { ok: true, spawned: { id: bridge.id, label: subSessionLabel(title), title } };
  }

  /** The next free sub-session index of the agent (they go round), or null when all are taken. */
  private nextSubIndex(agentId: string): number | null {
    const used = new Set(this.tabsOf(agentId).map((bridge) => bridge.tab?.index ?? 0));
    const span = MAX_SUB_INDEX - FIRST_SUB_INDEX + 1;
    const start = this.subCursor.get(agentId) ?? FIRST_SUB_INDEX;
    for (let step = 0; step < span; step++) {
      const index = FIRST_SUB_INDEX + ((start - FIRST_SUB_INDEX + step) % span);
      if (used.has(index)) continue;
      this.subCursor.set(agentId, index >= MAX_SUB_INDEX ? FIRST_SUB_INDEX : index + 1);
      return index;
    }
    return null;
  }

  /** If the chat's current run is stopped (or its process goes), the sub-sessions it started stop too. */
  private watchParent(parent: AgentBridge) {
    if (this.watchedParents.has(parent.id)) return;
    this.watchedParents.add(parent.id);
    void parent.waitSettled().then((result) => {
      this.watchedParents.delete(parent.id);
      if (!result.aborted) return;
      for (const child of this.subsOf(parent.id)) {
        if (this.subs.get(child.id)?.working) void child.stopWork().catch(() => {});
      }
    });
  }

  /** A sub-session's model reply ended: its share of the chat's run budget. Used up: the run's sub-sessions stop. */
  private subUsed(id: string, tokens: number, cost: number) {
    if (!this.subs.used(id, tokens, cost)) return;
    for (const record of this.subs.poolMates(id)) {
      this.log(`sub-session ${record.id}: the budget of the run that started it is used up; stopping it`);
      void this.bridges.get(record.id)?.stopWork().catch(() => {});
    }
  }

  /** A sub-session's run settled: its answer is ready for session_wait. */
  private subSettled(id: string, result: SettledResult) {
    this.subs.settled(id, {
      at: Date.now(),
      aborted: result.aborted,
      text: result.text,
      usage: result.usage,
      ...(result.stopReason ? { stopReason: result.stopReason } : {}),
      ...(result.error ? { error: result.error } : {}),
      files: this.fileNames(this.lastRunFiles.get(id) ?? new Map()),
    });
    this.scheduleRoster();
  }

  /** session_wait: until the chat's sub-sessions named are done (or the time is up), then how each stands. */
  private async subSessionWait(parentId: string, request: Extract<SessionsRequest, { op: "subsession_wait" }>, signal?: AbortSignal): Promise<SessionsReply> {
    const ids = Array.isArray(request.ids) ? [...new Set(request.ids.filter((id): id is string => typeof id === "string"))].slice(0, 12) : [];
    if (!ids.length) return { ok: false, error: "Give the ids of the sub-sessions to wait for." };
    const unknown = ids.filter((id) => this.subs.get(id)?.parent !== parentId);
    if (unknown.length) {
      return { ok: false, error: `Not sub-sessions you started (or closed long ago): ${unknown.map((id) => JSON.stringify(id)).join(", ")}. session_spawn gave you their ids.` };
    }
    const requested = typeof request.timeoutMs === "number" && Number.isFinite(request.timeoutMs) ? request.timeoutMs : SUBSESSION_LIMITS.wait.default * 1000;
    await this.subs.wait(ids, Math.min(SUBSESSION_LIMITS.wait.max * 1000, Math.max(1000, requested)), signal);
    return { ok: true, results: ids.map((id) => this.subResult(id)) };
  }

  /** How a sub-session stands, for session_wait. */
  private subResult(id: string): SubSessionResult {
    const record = this.subs.get(id);
    if (!record) return { id, title: "", status: "closed", files: [] };
    const bridge = this.bridges.get(id);
    if (record.working && bridge) {
      const step = bridge.summary().step;
      const described = step ? describeTool(step.toolName, step.args) : null;
      return {
        id,
        title: record.title,
        status: "working",
        ...(described ? { step: shorten(described.summary ? `${described.label}: ${described.summary}` : described.label, 160) } : {}),
        files: this.fileNames(this.activity.runFiles(id)),
      };
    }
    const last = record.last;
    if (!last) return { id, title: record.title, status: record.closed ? "closed" : "stopped", ...(record.closed ? {} : { reason: "it has not run" }), files: [] };
    return {
      id,
      title: record.title,
      ...runOutcome(last, record.pool?.exhausted === true),
      answer: shortAnswer(last.text, SUBSESSION_LIMITS.answerChars),
      files: last.files,
      usage: last.usage,
      run: record.runs,
    };
  }

  /** A sub-session's run goes into the summary of the conversation that started it (with memory on). */
  private async summarizeSubRun(bridge: AgentBridge, changes: Map<string, string[]>, report: RunReport) {
    const sub = bridge.tab?.sub;
    const parent = sub ? this.bridges.get(sub.parent) : undefined;
    const sessionId = parent?.snapshot().sessionId;
    if (!sub || !parent || !sessionId) return;
    const base = bridge.baseAgentId;
    const dir = this.memoryDir(base);
    try {
      const file = parent.currentSessionFile;
      const now = new Date().toISOString();
      await this.memory.writeSummary(dir, withSubSession(this.memory.summary(dir, sessionId), {
        session: sessionId,
        title: (file ? await sessionTitle(file).catch(() => null) : null) ?? "",
        started: (file && sessionStarted(file)) || now,
        now,
        workspaces: this.launchWorkspaces(bridge.profile).map((workspace) => workspace.id),
        subTitle: sub.title,
        outcome: report.stopReason === "error" ? "error" : report.stopReason === "stop" ? "done" : "stopped",
        answer: report.lastAssistantText,
        files: this.fileNames(changes, 30),
        web: bridge.readWeb(report.sessionId),
      }));
      this.memoryChanged(base);
    } catch (error) {
      this.log(`agent ${base}: could not add sub-session ${bridge.id} to the summary of ${sessionId}: ${(error as Error).message}`);
    }
  }

  // -------------------------------------------------------------------------
  // Memory (docs/multi-session-memory-design.md, parts 2 and 3): one per agent,
  // shared by its chat tabs; group members and tasks only read it.
  // -------------------------------------------------------------------------

  /** An agent's memory directory. */
  private memoryDir(agentId: string): string {
    return path.join(agentDir(this.stateDir, agentId), "memory");
  }

  private memoryChanged(agentId: string) {
    this.broadcast({ type: "memory_changed", agentId });
  }

  /** The memory module's sections and tools, for the asking instance. */
  private async memoryTool(id: string, request: AgentMemoryRequest): Promise<MemoryReply> {
    const bridge = this.bridges.get(id);
    if (!bridge || !memoryEnabled(bridge.profile)) return { ok: false, error: "Memory is off for you." };
    if (bridge.group && bridge.profile.memory?.inGroups === false) return { ok: false, error: "Memory is off in groups." };
    // Only the agent's own chats change memory and look back at its conversations.
    const chat = !bridge.group && !bridge.task;
    const base = bridge.baseAgentId;
    return answerMemoryTool({
      store: this.memory,
      dir: this.memoryDir(base),
      // A sub-session reads the agent's memory and conversations; the chat that started it writes.
      writable: chat && !bridge.tab?.sub,
      settings: bridge.profile.memory!,
      workspaces: this.launchWorkspaces(bridge.profile).map((workspace) => workspace.id),
      sessionDir: bridge.tab?.sub ? this.bridges.get(base)?.sessionDirectory() ?? bridge.sessionDirectory() : bridge.sessionDirectory(),
      summaries: chat,
      author: actorName(this.actor(id)),
      web: bridge.readWeb(request.session),
      changed: () => this.memoryChanged(base),
      // The user profile comes first: a note that repeats it is pointed out.
      profileSimilar: userProfileAccess(bridge.profile) === "full"
        ? (text) => this.userProfile.similar(text).map(profileEntryLine)
        : undefined,
    }, request);
  }

  // -------------------------------------------------------------------------
  // Dreams (docs/multi-session-memory-design.md, part 5): lib/memory/dream.ts
  // decides when and reviews; the tidying runs here, in the dream instance.
  // -------------------------------------------------------------------------

  private dreamHost(): DreamHost {
    return {
      store: this.memory,
      log: this.log,
      memoryDir: (agentId) => this.memoryDir(agentId),
      agents: () => this.agentBridges().filter((bridge) => dreamingEnabled(bridge.profile)).map((bridge) => ({
        id: bridge.id,
        name: bridge.profile.name,
        settings: bridge.profile.memory!.dreaming!,
      })),
      idleSince: (agentId) => {
        const tabs = this.tabsOf(agentId);
        if (tabs.some((tab) => tab.status === "running" || tab.status === "starting" || tab.hasPendingRequests)) return null;
        return Math.max(0, ...tabs.map((tab) => tab.lastActiveAt));
      },
      sources: (agentId, settings) => this.dreamSources(agentId, settings),
      model: (agentId, settings) => {
        if (settings.model) return settings.model;
        const bridge = this.bridges.get(agentId);
        const saved = readAgentSettings(agentPaths(this.stateDir, agentId).settingsFile).model;
        const current = bridge?.snapshot().model;
        return saved ?? (current ? { provider: current.provider, id: current.id } : null);
      },
      complete: (request) => this.gateway.complete(request),
      recordUsage: (agentId, usage) => this.recordUsage(agentId, "dream", usage),
      budgetExceeded: (agentId) => this.budgetCheck(agentId).exceeded,
      hasRoom: () => this.dreamRoom(),
      tidy: (agentId, input) => this.runDream(agentId, input),
      memoryChanged: (agentId) => this.memoryChanged(agentId),
      stateChanged: () => this.scheduleRoster(),
    };
  }

  /** The conversations an agent's dreams review: its chats and, as its settings allow, its groups' and scheduled tasks'. */
  private dreamSources(agentId: string, settings: DreamingSettings): DreamSource[] {
    const bridge = this.bridges.get(agentId);
    if (!bridge) return [];
    const sources: DreamSource[] = [{ dir: bridge.sessionDirectory(), trust: "private" }];
    if (settings.sources?.groups !== false) {
      for (const group of this.groups.groups()) {
        if (!group.members.includes(agentId)) continue;
        sources.push({ dir: memberPaths(this.stateDir, group.id, agentId).sessionDir!, trust: "group", origin: `group:${group.id}`, label: group.name });
      }
    }
    if (settings.sources?.tasks !== false) {
      for (const task of this.tasks.tasks()) {
        // A webhook's or a folder's runs work on what came in from outside: not the user's words.
        if (task.agentId !== agentId || task.trigger.kind === "webhook" || task.trigger.kind === "folder") continue;
        sources.push({ dir: taskPaths(this.stateDir, task.id, agentId).sessionDir!, trust: "task", origin: `task:${task.id}`, label: task.name });
      }
    }
    return sources;
  }

  /** A dream may start: a run slot to spare (never the last) and memory for one more process. */
  private dreamRoom(): boolean {
    const max = this.limits.maxRunningAgents;
    const limit = max > 1 ? max - 1 : max;
    const running = [...this.bridges.values()].filter((bridge) => bridge.processAlive && !this.waiting.has(bridge.id)).length;
    return running < limit && hasRoomFor(MEMORY_BUDGET.agent);
  }

  private isDreamBridge(bridge: AgentBridge): boolean {
    return [...this.dreamBridges.values()].includes(bridge);
  }

  /** Stop the dreams in progress to make room (they go on next time). Whether one was stopped. */
  private async yieldDreams(why: string): Promise<boolean> {
    const alive = [...this.dreamBridges.values()].filter((bridge) => bridge.processAlive);
    if (!this.dreams.yieldAll() && !alive.length) return false;
    for (const bridge of alive) {
      this.log(`dream ${bridge.id} gave way: ${why}`);
      await bridge.shutdown();
    }
    return alive.length > 0;
  }

  /** How a dream instance works: only the memory tools, no desktop, files, skills or MCP, under its own instructions. */
  private dreamProfile(agent: AgentProfile, work: string): AgentProfile {
    return {
      id: dreamInstanceId(agent.id),
      name: `${agent.name}（梦境）`,
      ...(agent.avatar ? { avatar: agent.avatar } : {}),
      desktop: { mode: "none" },
      tools: { custom: [...DREAM_RUN_TOOLS] },
      instructions: { mode: "replace", text: dreamSystemPrompt(agent.name) },
      skills: [],
      installedSkills: false,
      contextFiles: false,
      mcp: { servers: [] },
      boundary: "strict",
      cwd: work,
      limits: { maxTurnsPerRun: DREAM_LIMITS.turns },
      ...(agent.thinking ? { thinking: agent.thinking } : {}),
      ...(agent.memory ? { memory: agent.memory } : {}),
      ...(agent.userProfile ? { userProfile: agent.userProfile } : {}),
    };
  }

  /** A dream's tidying run in the agent's dream instance `d-<agent id>`: a new conversation, one prompt, unattended. */
  private async runDream(agentId: string, input: { prompt: string; settings: DreamingSettings; signal: AbortSignal }): Promise<TidyResult> {
    const agent = this.bridges.get(agentId);
    if (!agent) return { text: null, aborted: true, error: "这个 agent 已不存在。" };
    const paths = dreamPaths(this.stateDir, agentId);
    fs.mkdirSync(paths.work, { recursive: true, mode: 0o700 });
    const model = this.dreamHost().model(agentId, input.settings);
    writeAgentSettings({ approvalMode: "auto", ...(model ? { model } : {}) }, paths.settingsFile);
    const bridge = new AgentBridge({
      log: this.log,
      stateDir: this.stateDir,
      profile: this.dreamProfile(agent.profile, paths.work),
      paths,
      admit: () => this.admitDream(),
      onChange: () => this.wakeWaiting(),
      onServerRequest: (request) => this.dreamServerRequest(agentId, request),
      gateway: this.gateway,
      onUsage: (usage) => {
        this.recordUsage(agentId, "dream", usage);
        this.dreams.active(agentId)?.addUsage(usage.amount);
      },
      agentBudget: () => this.dreamBudget(agentId),
      launchWorkspaces: () => [],
      launchKnowledge: () => [],
      chooseSession: () => ({ fresh: true }),
      dream: { changes: DREAM_LIMITS.changes },
    });
    this.dreamBridges.set(agentId, bridge);
    // Nothing asks the user: anything that would is refused.
    bridge.setUnattended(() => {});
    const stop = () => void bridge.stopWork();
    input.signal.addEventListener("abort", stop, { once: true });
    try {
      if (input.signal.aborted) return { text: null, aborted: true };
      const settled = bridge.waitSettled();
      await bridge.handle({ type: "prompt", text: input.prompt, behavior: "followUp" });
      const result = await settled;
      const session = bridge.snapshot().sessionId;
      return {
        text: result.text,
        aborted: result.aborted,
        ...(result.error ? { error: result.error } : {}),
        ...(result.stopReason ? { stopReason: result.stopReason } : {}),
        ...(session ? { session } : {}),
      };
    } catch (error) {
      if (input.signal.aborted) return { text: null, aborted: true };
      return { text: null, aborted: false, error: (error as Error).message };
    } finally {
      input.signal.removeEventListener("abort", stop);
      await bridge.shutdown().catch(() => {});
      if (this.dreamBridges.get(agentId) === bridge) this.dreamBridges.delete(agentId);
      DreamManager.pruneRuns(paths.sessionDir!);
      this.wakeWaiting();
    }
  }

  /** A dream instance's start: only with a run slot to spare (it never stops an agent for itself). */
  private async admitDream() {
    if (!this.dreamRoom()) throw new CapacityError("机器没有空闲的运行名额，梦境下次再做。");
  }

  /** The tidying run's budget: what is left of the dream's own limit and of the agent's, whichever is smaller. */
  private dreamBudget(agentId: string) {
    const own = this.budgetCheck(agentId);
    if (own.exceeded) return own;
    const dream = this.dreams.active(agentId)?.remainder() ?? null;
    if (!dream) return own;
    const merged: RunBudget = { ...own.remainder };
    if (dream.maxTokens !== undefined && (merged.maxTokens === undefined || dream.maxTokens < merged.maxTokens)) merged.maxTokens = dream.maxTokens;
    if (dream.maxCost !== undefined && (merged.maxCost === undefined || dream.maxCost < merged.maxCost)) merged.maxCost = dream.maxCost;
    return { exceeded: null, remainder: merged };
  }

  /** The dream instance's questions: memory under the dream's write rules, a profile proposal, a suggestion. */
  private async dreamServerRequest(agentId: string, request: ServerRequest): Promise<ServerReply> {
    const agent = this.bridges.get(agentId);
    const run = this.dreams.active(agentId);
    if (!agent || !run || !memoryEnabled(agent.profile)) return { ok: false, error: "No dream is in progress." };
    const dir = this.memoryDir(agentId);
    switch (request.op) {
      case "memory_context":
      case "memory_save":
      case "memory_forget":
      case "memory_search":
      case "session_search":
      case "session_read": {
        const sources = this.dreamSources(agentId, run.settings);
        return answerMemoryTool({
          store: this.memory,
          dir,
          writable: true,
          settings: agent.profile.memory!,
          workspaces: this.launchWorkspaces(agent.profile).map((workspace) => workspace.id),
          sessionDir: sources[0]?.dir ?? agent.sessionDirectory(),
          sessionDirs: sources.slice(1).map((source) => source.dir),
          summaries: true,
          author: "梦境",
          changed: () => this.memoryChanged(agentId),
          dream: { apply: run.apply, trustOf: (session) => run.trustOf(session), record: (change) => run.record(change) },
        }, request);
      }
      case "profile_context":
      case "profile_propose": {
        const access = userProfileAccess(agent.profile);
        if (access === "off") return { ok: false, error: "The user profile is off for this agent." };
        // A proposal stands on the conversations reviewed: private only when they all are.
        const trusts = [...run.trusts.values()];
        const trust = (["task", "group", "web"] as const).find((item) => trusts.includes(item)) ?? "private";
        const reply = await answerProfileTool({
          store: this.userProfile,
          access,
          agentId,
          agentName: agent.profile.name,
          trust,
          changed: () => this.profileChanged(),
        }, request);
        if (request.op === "profile_propose" && reply.ok && "text" in reply) {
          const details = (reply.details ?? {}) as { id?: string; outcome?: string; title?: string };
          const outcome = { new: "待确认", merged: "并入已有的提议", exists: "资料里已有", unchanged: "没有变化", declined: "用户拒绝过类似的" }[details.outcome ?? ""] ?? "已提交";
          run.proposals.push({ ...(details.id ? { id: details.id } : {}), title: details.title ?? request.title ?? request.text.slice(0, 80), outcome });
        }
        return reply;
      }
      case "dream_suggest": {
        if (request.kind === "task" && request.schedule && !isValidCron(request.schedule)) {
          return { ok: false, error: `${JSON.stringify(request.schedule)} is not a five-field cron schedule.` };
        }
        run.suggestions.push({
          kind: request.kind,
          title: request.title,
          reason: request.reason,
          ...(request.prompt ? { prompt: request.prompt } : {}),
          ...(request.schedule ? { schedule: request.schedule } : {}),
        });
        return { ok: true, text: `Suggested ${request.kind} ${JSON.stringify(request.title)}: it is in the wake report for the user to set up or not.` };
      }
      default:
        return { ok: false, error: "Not available in a dream." };
    }
  }

  /** The memory panel's 梦境 page. */
  private async dreamRequest(message: DreamRequest): Promise<unknown> {
    const bridge = this.bridges.get(message.agentId);
    if (!bridge) throw new Error("这个 agent 已不存在。");
    const base = bridge.baseAgentId;
    const agent = this.bridges.get(base) ?? bridge;
    const dir = this.memoryDir(base);
    switch (message.type) {
      case "dream_list":
        return {
          enabled: dreamingEnabled(agent.profile),
          ...(this.dreams.state(base) ? { state: this.dreams.state(base) } : {}),
          reports: this.memory.dreamReports(dir),
        } satisfies DreamOverview;
      case "dream_now":
        // It goes on in the background; the agent list shows it, the page reloads when it ends.
        await this.dreams.dreamNow(base);
        return { started: true };
      case "dream_stop":
        this.dreams.stop(base);
        return {};
      case "dream_undo": {
        try {
          const { undone, conflicts } = await this.memory.undoDream(dir, message.reportId, message.ids ?? null, { by: "user", author: "用户" });
          this.dreams.refresh(base);
          this.memoryChanged(base);
          this.scheduleRoster();
          return { undone, conflicts };
        } catch (error) {
          throw error instanceof MemoryError ? new Error(error.message) : error;
        }
      }
      case "dream_seen":
        await this.memory.markDreamSeen(dir, message.reportId);
        this.dreams.refresh(base);
        this.scheduleRoster();
        return {};
    }
  }

  // -------------------------------------------------------------------------
  // The user profile (docs/multi-session-memory-design.md, part 4): one for
  // the machine; agents see it as their access allows and only propose.
  // -------------------------------------------------------------------------

  private profileChanged() {
    this.broadcast({ type: "user_profile", summary: this.userProfile.summary() });
  }

  /** The profile module's section and tools, for the asking instance (with its agent's access). */
  private async profileTool(id: string, request: AgentProfileRequest): Promise<ProfileReply> {
    const bridge = this.bridges.get(id);
    if (!bridge) return { ok: false, error: "unknown agent" };
    const access = userProfileAccess(bridge.profile);
    if (access === "off") return { ok: false, error: "The user profile is off for you." };
    const base = this.bridges.get(bridge.baseAgentId) ?? bridge;
    return answerProfileTool({
      store: this.userProfile,
      access,
      agentId: base.id,
      agentName: base.profile.name,
      trust: bridge.group ? "group" : bridge.task ? "task" : bridge.readWeb(request.session) ? "web" : "private",
      changed: () => this.profileChanged(),
    }, request);
  }

  /** The profile page's requests. */
  private async profileRequest(message: ProfileRequest): Promise<unknown> {
    const store = this.userProfile;
    let result: unknown = {};
    try {
      switch (message.type) {
        case "profile_get":
          return store.overview(this.knowledge.store.identity() ?? undefined);
        case "profile_set_basics":
          result = await store.setBasics(checkBasics(message.basics), message.revision);
          break;
        case "profile_edit_entry": {
          const input = checkProfileEntryInput(message.entry);
          result = { entry: (await store.saveEntry({ ...input, ...(message.id ? { id: message.id, revision: message.revision } : {}) })).entry };
          break;
        }
        case "profile_delete_entry":
          await store.removeEntry(message.id, message.revision);
          break;
        case "profile_accept":
          result = { entry: (await store.accept(message.proposal, checkProfileEntryInput(message.entry), message.revision)).entry };
          break;
        case "profile_merge":
          result = { entry: (await store.mergeInto(message.proposal, message.into, checkProfileEntryInput(message.entry), message.revision)).entry };
          break;
        case "profile_reject":
          await store.reject(message.proposal);
          break;
        case "profile_history":
          return { versions: await store.history(message.file) };
        case "profile_read_version":
          return { text: await store.readVersion(message.file, message.commit) };
        case "profile_restore_version":
          await store.restoreVersion(message.file, message.commit);
          break;
        case "profile_export":
          return { markdown: store.exportMarkdown() };
        case "memory_to_profile": {
          // The user moves a note of an agent's memory into the profile: their own entry, then the note is archived.
          const bridge = this.bridges.get(message.agentId);
          if (!bridge) throw new Error("这个 agent 已不存在。");
          const base = bridge.baseAgentId;
          const dir = this.memoryDir(base);
          const note = this.memory.get(dir, message.id);
          if (!note) throw new Error("这条记忆不存在了。");
          if (note.revision !== message.revision) throw new Error("这条记忆在你打开之后被改过，请重新打开后再移。");
          const input = checkProfileEntryInput({ kind: message.kind, title: note.title, body: note.body, visibility: message.visibility });
          const change = await store.saveEntry(input, `从 ${(this.bridges.get(base) ?? bridge).profile.name} 的记忆移来：${input.title}`);
          await this.memory.setStatus(dir, note.id, "archived", { by: "user", author: "用户" }, note.revision)
            .catch((error) => this.log(`agent ${base}: memory entry ${note.id} moved to the profile but not archived: ${(error as Error).message}`));
          this.memoryChanged(base);
          result = { entry: change.entry };
          break;
        }
      }
    } catch (error) {
      // The store's errors carry the user's wording; git's and the file system's are shown as they are.
      throw error instanceof ProfileError || error instanceof MemoryError ? new Error(error.message) : error;
    }
    this.profileChanged();
    return result;
  }

  /** After a chat run, the conversation's light summary: what it did, from what the server saw (no model call). */
  private async summarizeRun(bridge: AgentBridge, changes: Map<string, string[]>, report: RunReport) {
    if (bridge.group || bridge.task || !memoryEnabled(bridge.profile) || !report.sessionId) return;
    // A sub-session has no summary of its own: it goes into the starting conversation's.
    if (bridge.tab?.sub) return this.summarizeSubRun(bridge, changes, report);
    const base = bridge.baseAgentId;
    const dir = this.memoryDir(base);
    try {
      const file = bridge.currentSessionFile;
      const files: string[] = [];
      for (const [workspaceId, paths] of changes) {
        const name = this.workspaces.get(workspaceId)?.name ?? workspaceId;
        for (const item of paths) files.push(`${name}/${item}`);
      }
      const now = new Date().toISOString();
      const previous = this.memory.summary(dir, report.sessionId);
      await this.memory.writeSummary(dir, lightSummary(previous, {
        session: report.sessionId,
        title: (file ? await sessionTitle(file).catch(() => null) : null) ?? "",
        started: (file && sessionStarted(file)) || now,
        now,
        files,
        workspaces: this.launchWorkspaces(bridge.profile).map((workspace) => workspace.id),
        stopReason: report.stopReason,
        lastRequest: bridge.lastPrompt(),
        lastAnswer: report.lastAssistantText,
        web: bridge.readWeb(report.sessionId),
      }));
      this.memoryChanged(base);
    } catch (error) {
      this.log(`agent ${base}: could not write the summary of session ${report.sessionId}: ${(error as Error).message}`);
    }
  }

  /** A chat conversation was compacted: its summary becomes the conversation's. */
  private async summarizeCompaction(id: string, text: string) {
    const bridge = this.bridges.get(id);
    if (!bridge || bridge.group || bridge.task || bridge.tab?.sub || !memoryEnabled(bridge.profile)) return;
    const sessionId = bridge.snapshot().sessionId;
    if (!sessionId) return;
    const base = bridge.baseAgentId;
    const dir = this.memoryDir(base);
    try {
      const file = bridge.currentSessionFile;
      const now = new Date().toISOString();
      await this.memory.writeSummary(dir, compactionSummary(this.memory.summary(dir, sessionId), {
        session: sessionId,
        title: (file ? await sessionTitle(file).catch(() => null) : null) ?? "",
        started: (file && sessionStarted(file)) || now,
        now,
        summary: text,
      }));
      this.memoryChanged(base);
    } catch (error) {
      this.log(`agent ${base}: could not keep the compaction summary of ${sessionId}: ${(error as Error).message}`);
    }
  }

  /** The memory panel's requests (an agent's memory, whichever of its tabs or instances asks). */
  private async memoryRequest(message: MemoryRequest): Promise<unknown> {
    const bridge = this.bridges.get(message.agentId);
    if (!bridge) throw new Error("这个 agent 已不存在。");
    const base = bridge.baseAgentId;
    const agent = this.bridges.get(base) ?? bridge;
    const dir = this.memoryDir(base);
    const meta = { by: "user" as const, author: "用户" };
    let result: unknown = {};
    try {
      switch (message.type) {
        case "memory_list": {
          const { entries, broken } = this.memory.list(dir);
          return {
            enabled: memoryEnabled(agent.profile),
            entries,
            broken,
            summaries: this.memory.recentSummaries(dir, { limit: 200 }),
            shown: this.memory.shownCount(dir, {
              tokens: agent.profile.memory?.coreTokens ?? MEMORY_LIMITS.coreTokens.default,
              workspaces: this.launchWorkspaces(agent.profile).map((workspace) => workspace.id),
            }),
            versions: versionsAvailable(),
          } satisfies MemoryOverview;
        }
        case "memory_edit": {
          const input = checkEntryInput(message.entry);
          const outcome = await this.memory.save(dir, { ...input, ...(message.id ? { id: message.id, revision: message.revision } : {}) }, meta);
          result = { entry: outcome.entry, similar: outcome.similar };
          break;
        }
        case "memory_set_status": {
          if (!MEMORY_STATUSES.includes(message.status)) throw new Error("状态无效。");
          result = { entry: (await this.memory.setStatus(dir, message.id, message.status, meta, message.revision)).entry };
          break;
        }
        case "memory_pin":
          result = { entry: await this.memory.setPinned(dir, message.id, message.pinned === true, meta) };
          break;
        case "memory_delete":
          await this.memory.remove(dir, message.id, meta);
          break;
        case "memory_undo":
          result = { entry: await this.memory.undo(dir, message.id, message.commit, message.revision, meta) };
          break;
        case "memory_history":
          return { versions: await this.memory.history(dir, message.id) };
        case "memory_read_version":
          return { text: await this.memory.readVersion(dir, message.id, message.commit) };
        case "memory_restore_version":
          result = { entry: await this.memory.restoreVersion(dir, message.id, message.commit, meta) };
          break;
        case "memory_export":
          return { markdown: this.memory.exportMarkdown(dir, agent.profile.name) };
        case "memory_clear":
          this.dreams.stop(base);
          await this.memory.clear(dir);
          this.dreams.refresh(base);
          this.log(`agent ${base}: memory cleared by the user`);
          break;
      }
    } catch (error) {
      // The store's errors carry the user's wording; git's and the file system's are shown as they are.
      throw error instanceof MemoryError ? new Error(error.message) : error;
    }
    this.memoryChanged(base);
    return result;
  }

  // -------------------------------------------------------------------------
  // Groups: member instances
  // -------------------------------------------------------------------------

  /**
   * How an agent works in a group: its own profile (instructions, model,
   * tools, desktop), with the member instance's id, the group workspace as
   * its working directory, the group's other workspaces (its own only if the
   * group allows), and the group's skills on top of its own.
   */
  private instanceProfile(agent: AgentProfile, group: GroupProfile): AgentProfile {
    const { cwd: _cwd, workspaces: own, ...rest } = agent;
    void _cwd;
    const ownGrants: WorkspaceGrant[] = own
      ? [{ id: own.primary, access: "write" }, ...(own.extra ?? [])]
      : agent.cwd ? [] : [{ id: HOME_WORKSPACE_ID, access: "write" }];
    const extra = new Map<string, WorkspaceGrant>();
    for (const grant of [...(group.extraWorkspaces ?? []), ...(group.memberWorkspaces ? ownGrants : [])]) {
      if (grant.id === group.workspace) continue;
      const seen = extra.get(grant.id);
      extra.set(grant.id, seen?.access === "write" ? seen : grant);
    }
    const skills = [...new Set([...(agent.skills ?? []), ...(group.skills ?? [])])];
    const profile: AgentProfile = { ...rest, id: memberInstanceId(group.id, agent.id) };
    // The agent's gated browser serves its own chat only: members use the browser tools.
    delete profile.browser;
    delete profile.sudo;
    const boundary = memberBoundary(group, agent.boundary);
    if (boundary !== "off") profile.boundary = boundary;
    else delete profile.boundary;
    if (group.workspace) profile.workspaces = { primary: group.workspace, ...(extra.size ? { extra: [...extra.values()] } : {}) };
    else if (own) profile.workspaces = own;
    else if (agent.cwd) profile.cwd = agent.cwd;
    if (skills.length) profile.skills = skills;
    else delete profile.skills;
    // Without a boundary its commands aren't sandboxed, so a base it maintains is only read here.
    const knowledge = new Map((agent.knowledge ?? []).map((grant) => [grant.id, boundary === "off" ? { ...grant, access: "read" as const } : grant]));
    for (const id of group.knowledge ?? []) if (!knowledge.has(id)) knowledge.set(id, { id, access: "read" });
    if (knowledge.size) profile.knowledge = [...knowledge.values()];
    else delete profile.knowledge;
    return profile;
  }

  /** Create, update or remove the member instances of a group to match its members. */
  private async syncInstances(group: GroupProfile, removed: string[]) {
    for (const agentId of removed) await this.dropInstance(group.id, agentId);
    for (const agentId of group.members) {
      const agent = this.bridges.get(agentId);
      if (!agent || agent.isInstance) continue;
      const profile = this.instanceProfile(agent.profile, group);
      const info: BridgeGroup = { id: group.id, name: group.name, agentId };
      const existing = this.bridges.get(profile.id);
      if (existing) {
        if (existing.group?.name !== group.name) existing.setGroup(info);
        await existing.updateProfile(profile);
      } else {
        this.add(profile, { group: info });
      }
    }
    this.scheduleRoster();
  }

  /** A member left a group (or the group or agent was deleted): stop its instance, keep its sessions in the trash. */
  private async dropInstance(groupId: string, agentId: string) {
    const id = memberInstanceId(groupId, agentId);
    const bridge = this.bridges.get(id);
    if (!bridge) return;
    for (const state of this.clients.values()) {
      state.subscriptions.get(id)?.();
      state.subscriptions.delete(id);
      state.tagged.delete(id);
    }
    this.bridges.delete(id);
    this.forgetDesktop(id);
    // A member waiting for a run slot stops waiting, so it never starts after this.
    this.cancelWait(id);
    await bridge.shutdown();
    this.activity.forgetReader(id);
    execFile("tmux", ["-L", memberPaths(this.stateDir, groupId, agentId).tmuxSocket, "kill-server"], () => {});
    new GroupStore(this.stateDir).trashMember(groupId, agentId);
  }

  private groupHost(): GroupHost {
    return {
      agent: (id) => {
        const bridge = this.bridges.get(id);
        return bridge && !bridge.isInstance ? bridge.profile : undefined;
      },
      member: (group, agentId) => {
        let bridge = this.bridges.get(memberInstanceId(group.id, agentId));
        if (!bridge) {
          const agent = this.bridges.get(agentId);
          if (!agent || agent.isInstance) throw new Error("这个成员已不存在。");
          bridge = this.add(this.instanceProfile(agent.profile, group), { group: { id: group.id, name: group.name, agentId } });
        }
        const instance = bridge;
        return {
          deliver: (prompt, budget, current) => instance.deliverGroup(prompt, budget, current),
          stop: () => {
            this.cancelWait(instance.id);
            return instance.stopWork();
          },
        };
      },
      working: (groupId, agentId) => this.bridges.get(memberInstanceId(groupId, agentId))?.status === "running",
      queued: (groupId, agentId) => this.waiting.has(memberInstanceId(groupId, agentId)),
      membersChanged: (group, removed) => this.syncInstances(group, removed),
      changed: () => this.scheduleRoster(),
      prepare: (group) => {
        for (const name of group.skills ?? []) {
          if (!skillExists(this.stateDir, name)) throw new Error(`技能“${name}”不在技能库里。`);
        }
        for (const grant of group.extraWorkspaces ?? []) {
          if (!this.workspaces.has(grant.id)) throw new Error("所选的工作区已不存在。");
        }
        for (const id of group.knowledge ?? []) {
          if (!this.knowledge.has(id)) throw new Error("所选的知识库已不存在。");
        }
        let next = group;
        if (!group.workspace) {
          const workspace = this.workspaces.create({ name: `${group.name} 群工作区` });
          next = { ...group, workspace: workspace.id, workspaceCreated: true };
        } else if (!this.workspaces.has(group.workspace)) {
          throw new Error("群工作区已不存在。");
        }
        try {
          writeText(this.fileScope(next.workspace!), NOTES_FILE, notesTemplate(next), { overwrite: false });
        } catch (error) {
          this.log(`could not create ${NOTES_FILE} for group ${group.id}: ${(error as Error).message}`);
        }
        this.broadcastWorkspaces();
        return next;
      },
      workspaceInfo: (id) => {
        const workspace = this.workspaces.get(id);
        if (!workspace) return null;
        try {
          return { name: workspace.name, path: this.workspaces.root(id) };
        } catch {
          return { name: workspace.name, path: workspace.path };
        }
      },
      startOver: async (group, agentId) => {
        const id = memberInstanceId(group.id, agentId);
        this.cancelWait(id);
        const trash = () => {
          const trashed = new GroupStore(this.stateDir).trashSessions(group.id, agentId);
          if (trashed) this.log(`new topic in group ${group.id}: sessions of ${agentId} moved to ${trashed}`);
        };
        const bridge = this.bridges.get(id);
        if (bridge) await bridge.startOver(trash);
        else trash();
      },
      deleteGroupWorkspace: (id) => {
        const users = this.workspaceUsers(id);
        if (users.length) {
          this.log(`group workspace ${id} is still used by ${users.map((user) => user.name).join(", ")}; kept`);
          return;
        }
        this.workspaces.delete(id);
        this.activity.forget(id);
        this.broadcastWorkspaces();
      },
      storeImage: (image) => {
        try {
          const [block] = this.media.projectMessage({ role: "user", content: [image] }).content as { url?: string; mimeType?: string }[];
          return block?.url ? ({ url: block.url, mimeType: image.mimeType } satisfies GroupImage) : null;
        } catch {
          return null;
        }
      },
    };
  }

  /**
   * An agent configured with a working directory before workspaces existed:
   * that directory becomes its primary workspace (attached, or the home one).
   */
  private upgrade(profile: AgentProfile): AgentProfile {
    if (profile.workspaces || !profile.cwd) return profile;
    const workspace = this.workspaces.adopt(profile.cwd, path.basename(profile.cwd) || profile.cwd);
    if (!workspace) return profile; // keeps cwd; the agent reports a missing directory as before
    const { cwd: _cwd, ...rest } = profile;
    void _cwd;
    const next: AgentProfile = { ...rest, workspaces: { primary: workspace.id } };
    saveProfile(this.stateDir, next);
    this.log(`agent ${profile.id}: working directory ${profile.cwd} is now workspace ${workspace.id}`);
    return next;
  }

  /** The knowledge bases an agent's process starts with: those it mounts that exist. */
  private launchKnowledge(profile: AgentProfile): LaunchKnowledge[] {
    const bases: LaunchKnowledge[] = [];
    for (const grant of profile.knowledge ?? []) {
      if (!this.knowledge.has(grant.id)) continue;
      try {
        bases.push({ id: grant.id, name: this.knowledge.store.info(grant.id).name, path: this.knowledge.store.root(grant.id), access: grant.access });
      } catch (error) {
        this.log(`knowledge base ${grant.id} of ${profile.id} is not available: ${(error as Error).message}`);
      }
    }
    return bases;
  }

  /** The workspaces an agent's process starts with: its own, or the home workspace. */
  private launchWorkspaces(profile: AgentProfile): LaunchWorkspace[] {
    if (!profile.workspaces) return profile.cwd ? [] : this.workspaces.launch(HOME_WORKSPACE_ID);
    return this.workspaces.launch(profile.workspaces.primary, profile.workspaces.extra);
  }

  get(id: string): AgentBridge | undefined {
    return this.bridges.get(id);
  }

  // -------------------------------------------------------------------------
  // Clients and subscriptions
  // -------------------------------------------------------------------------

  addClient(client: AgentClient): () => void {
    const state: ClientState = { subscriptions: new Map(), watchingDesktop: false, tagged: new Map() };
    this.clients.set(client, state);
    client.send(this.roster());
    client.send(this.skillList());
    client.send(this.workspaceList());
    client.send(this.knowledge.list());
    client.send({ type: "groups", groups: this.groups.summaries() });
    client.send({ type: "tasks", tasks: this.tasks.summaries() });
    client.send({ type: "board_cards", cards: this.tasks.boardCards() });
    client.send({ type: "voice", settings: readVoiceSettings(this.stateDir) });
    client.send({ type: "user_profile", summary: this.userProfile.summary() });
    for (const report of this.testReports.values()) client.send({ type: "agent_test", agentId: report.agentId, report });
    return () => {
      // Once: a socket that fails reports both an error and its close, and the
      // desktop's watcher count must go down only once.
      if (this.clients.get(client) !== state) return;
      this.groups.unsubscribe(client);
      for (const remove of state.subscriptions.values()) remove();
      if (state.watchingDesktop) this.windows.setWatching(false);
      this.clients.delete(client);
    };
  }

  /** The client as seen by one bridge: every message it sends is tagged with the agent id. */
  private tagged(client: AgentClient, agentId: string): AgentClient {
    const state = this.clients.get(client);
    let tagged = state?.tagged.get(agentId);
    if (!tagged) {
      tagged = { send: (message: ServerMessage) => client.send({ ...message, agentId } as ServerMessage) };
      state?.tagged.set(agentId, tagged);
    }
    return tagged;
  }

  private subscribe(client: AgentClient, agentIds: string[]) {
    const state = this.clients.get(client);
    if (!state) return;
    const wanted = new Set(agentIds.filter((id) => this.bridges.has(id)).slice(0, MAX_SUBSCRIPTIONS));
    for (const [id, remove] of state.subscriptions) {
      if (!wanted.has(id)) {
        remove();
        state.subscriptions.delete(id);
      }
    }
    for (const id of wanted) {
      if (state.subscriptions.has(id)) continue;
      state.subscriptions.set(id, this.bridges.get(id)!.addClient(this.tagged(client, id)));
    }
  }

  private roster(): ServerMessage {
    const agents = [...this.bridges.values()].map((bridge): AgentSummary => {
      const gate = bridge.isInstance ? undefined : this.gates?.state(bridge.id);
      const dream = bridge.isInstance ? undefined : this.dreams.state(bridge.id);
      const summary = {
        ...bridge.summary(),
        ...(this.waiting.has(bridge.id) ? { running: false } : {}),
        ...(gate ? { browserGate: gate } : {}),
        ...(dream ? { dream } : {}),
      };
      if (summary.desktop.mode === "none") return summary;
      const lease = summary.desktop.mode === "shared" ? this.lease.info() : this.dedicatedLeases.get(bridge.desktopOwner)?.info();
      if (!lease) return summary;
      const waiting = lease.queue.indexOf(bridge.id);
      return {
        ...summary,
        lease: { holding: lease.holder === bridge.id, ...(waiting >= 0 ? { waiting: waiting + 1 } : {}) },
      };
    });
    return {
      type: "agents",
      agents,
      resources: {
        runningAgents: agents.filter((agent) => agent.running).length,
        maxRunningAgents: this.limits.maxRunningAgents,
        runningDesktops: agents.filter((agent) => agent.desktop.mode === "dedicated" && agent.running).length,
        maxDesktops: this.limits.maxDesktops,
        runningBrowsers: this.runningBrowsers().length,
        maxBrowsers: this.limits.maxBrowsers,
        availableMemory: availableMemory(),
        totalMemory: this.limits.total,
      },
    };
  }

  private watchDesktop(client: AgentClient, desktopId: string | null) {
    const state = this.clients.get(client);
    const watching = desktopId === DEFAULT_DESKTOP_ID;
    if (!state || state.watchingDesktop === watching) return;
    state.watchingDesktop = watching;
    this.windows.setWatching(watching);
    if (watching) client.send({ type: "desktop_windows", desktopId: DEFAULT_DESKTOP_ID, windows: this.windows.current() });
  }

  private sendToWatchers(message: ServerMessage) {
    for (const [client, state] of this.clients) {
      if (!state.watchingDesktop) continue;
      try {
        client.send(message);
      } catch {
        /* removed by its socket's close handler */
      }
    }
  }

  /** Coalesce bursts of changes (streaming tool updates) into one summary message. */
  private scheduleRoster() {
    if (this.rosterTimer) return;
    this.rosterTimer = setTimeout(() => {
      this.rosterTimer = null;
      const messages: ServerMessage[] = [this.roster(), { type: "groups", groups: this.groups.summaries() }, { type: "tasks", tasks: this.tasks.summaries() }];
      if (this.boardChanged) {
        this.boardChanged = false;
        messages.push({ type: "board_cards", cards: this.tasks.boardCards() });
      }
      for (const client of this.clients.keys()) {
        try {
          for (const message of messages) client.send(message);
        } catch {
          /* removed by its socket's close handler */
        }
      }
    }, ROSTER_DELAY_MS);
  }

  // -------------------------------------------------------------------------
  // Commands
  // -------------------------------------------------------------------------

  async handle(message: ClientMessage, client?: AgentClient): Promise<void> {
    switch (message.type) {
      case "subscribe":
        if (client) this.subscribe(client, message.agentIds);
        return;
      case "watch_desktop":
        if (client) this.watchDesktop(client, message.desktopId);
        return;
      case "get_skill":
      case "save_skill":
      case "delete_skill":
      case "upload_skill": {
        // Requests with a reply: errors go back to the asking tab with the request id.
        const { requestId } = message;
        try {
          const data = await this.skillRequest(message);
          client?.send({ type: "reply", requestId, data });
        } catch (error) {
          client?.send({ type: "reply", requestId, error: (error as Error).message });
        }
        return;
      }
      case "create_workspace":
      case "attach_workspace":
      case "update_workspace":
      case "delete_workspace":
      case "browse_roots":
      case "list_dir":
      case "read_file":
      case "upload_file":
      case "download_file":
      case "make_dir":
      case "move_path":
      case "delete_path":
      case "file_history":
      case "read_version":
      case "restore_file":
      case "undo_run":
      case "undo_check": {
        const { requestId } = message;
        try {
          const data = await this.workspaceRequest(message);
          client?.send({ type: "reply", requestId, data });
        } catch (error) {
          client?.send({ type: "reply", requestId, error: (error as Error).message });
        }
        return;
      }
      case "create_knowledge":
      case "update_knowledge":
      case "delete_knowledge":
      case "import_knowledge":
      case "export_knowledge":
      case "set_knowledge_identity":
      case "kb_overview":
      case "kb_validate":
      case "kb_list_dir":
      case "kb_concept":
      case "kb_read_file":
      case "kb_read_source":
      case "kb_save_concept":
      case "kb_verify":
      case "kb_set_review":
      case "kb_compute":
      case "kb_graph":
      case "kb_data_sources":
      case "kb_set_data_source":
      case "kb_write_file":
      case "kb_upload":
      case "kb_make_dir":
      case "kb_move":
      case "kb_delete_path":
      case "kb_download":
      case "kb_history":
      case "kb_read_version":
      case "kb_restore": {
        const { requestId } = message;
        try {
          const data = message.type === "delete_knowledge"
            ? await this.deleteKnowledge(message.knowledgeId)
            : await this.knowledge.request(message);
          client?.send({ type: "reply", requestId, data });
        } catch (error) {
          client?.send({ type: "reply", requestId, error: (error as Error).message });
        }
        return;
      }
      case "create_group":
      case "update_group":
      case "delete_group":
      case "group_new_topic":
      case "load_group_history": {
        const { requestId } = message;
        try {
          const data = await this.groupRequest(message);
          client?.send({ type: "reply", requestId, data });
        } catch (error) {
          client?.send({ type: "reply", requestId, error: (error as Error).message });
        }
        return;
      }
      case "subscribe_group":
        if (client) this.groups.subscribe(client, message.groupId);
        return;
      case "group_post":
        this.groups.post(message.groupId, message.text, message.images);
        return;
      case "group_stop":
        return this.groups.stop(message.groupId);
      case "create_agent": {
        const profile = this.create(message.profile);
        client?.send({ type: "agent_created", requestId: message.requestId, agentId: profile.id });
        return;
      }
      case "duplicate_agent": {
        const profile = this.duplicate(message.agentId);
        client?.send({ type: "agent_created", requestId: message.requestId, agentId: profile.id });
        return;
      }
      case "update_agent":
        return this.update(message.agentId, message.profile);
      case "delete_agent":
        return this.delete(message.agentId, { deleteWorkspace: message.deleteWorkspace === true });
      case "take_over":
      case "hand_back": {
        const desktopId = message.desktopId ?? DEFAULT_DESKTOP_ID;
        const command = message.type === "take_over" ? { type: "take_over" as const } : { type: "hand_back" as const, note: message.note };
        if (desktopId === DEFAULT_DESKTOP_ID) {
          // The shared desktop: every agent that uses it pauses and resumes together.
          if (message.type === "take_over") this.lease.pauseForUser();
          else this.lease.resumeFromUser();
          await Promise.all(
            [...this.bridges.values()]
              .filter((bridge) => desktopMode(bridge.profile) === "shared")
              .map((bridge) => bridge.handle(command)),
          );
        } else {
          // A dedicated desktop: its agent and the agent's instances (tabs, group members, tasks).
          const bridges = [...this.bridges.values()]
            .filter((bridge) => bridge.desktopOwner === desktopId && desktopMode(bridge.profile) === "dedicated");
          if (!bridges.length) throw new Error("这个桌面已不存在。");
          const lease = this.dedicatedLease(desktopId);
          if (message.type === "take_over") lease.pauseForUser();
          else lease.resumeFromUser();
          await Promise.all(bridges.map((bridge) => bridge.handle(command)));
        }
        return;
      }
      case "list_providers":
      case "provider_login":
      case "provider_logout": {
        if (!client) return;
        try {
          const data = await this.providerRequest(message, client);
          client.send({ type: "reply", requestId: message.requestId, data });
        } catch (error) {
          client.send({ type: "reply", requestId: message.requestId, error: (error as Error).message });
        }
        return;
      }
      case "provider_login_answer":
        // Only the tab that started a login may answer it.
        if (client && this.logins.get(message.loginId) === client) this.gateway.answer(message.loginId, message.promptId, message.value);
        return;
      case "provider_login_cancel":
        if (client && this.logins.get(message.loginId) === client) this.gateway.cancelLogin(message.loginId);
        return;
      case "get_voice":
      case "save_voice":
      case "transcribe": {
        if (!client) return;
        try {
          const data = await this.voiceRequest(message);
          client.send({ type: "reply", requestId: message.requestId, data });
        } catch (error) {
          client.send({ type: "reply", requestId: message.requestId, error: (error as Error).message });
        }
        return;
      }
      case "list_mcp_servers":
      case "save_mcp_server":
      case "mcp_login":
      case "mcp_logout":
      case "test_mcp_server": {
        if (!client) return;
        try {
          const data = await this.mcpRequest(message, client);
          client.send({ type: "reply", requestId: message.requestId, data });
        } catch (error) {
          client.send({ type: "reply", requestId: message.requestId, error: (error as Error).message });
        }
        return;
      }
      case "test_agent": {
        // Progress goes to every tab (`agent_test`); the reply comes when the test is done.
        try {
          const data = await this.testAgent(message.agentId, message.options ?? { model: false });
          client?.send({ type: "reply", requestId: message.requestId, data });
        } catch (error) {
          client?.send({ type: "reply", requestId: message.requestId, error: (error as Error).message });
        }
        return;
      }
      case "cancel_agent_test":
        await this.tests.get(message.agentId)?.cancel();
        return;
      case "open_tab":
      case "close_tab": {
        try {
          const data = message.type === "open_tab" ? await this.openTab(message.agentId, message.sessionId) : await this.closeTab(message.instanceId).then(() => ({}));
          client?.send({ type: "reply", requestId: message.requestId, data });
        } catch (error) {
          client?.send({ type: "reply", requestId: message.requestId, error: (error as Error).message });
        }
        return;
      }
      case "memory_list":
      case "memory_edit":
      case "memory_set_status":
      case "memory_pin":
      case "memory_delete":
      case "memory_undo":
      case "memory_history":
      case "memory_read_version":
      case "memory_restore_version":
      case "memory_export":
      case "memory_clear": {
        try {
          client?.send({ type: "reply", requestId: message.requestId, data: await this.memoryRequest(message) });
        } catch (error) {
          client?.send({ type: "reply", requestId: message.requestId, error: (error as Error).message });
        }
        return;
      }
      case "dream_list":
      case "dream_now":
      case "dream_stop":
      case "dream_undo":
      case "dream_seen": {
        try {
          client?.send({ type: "reply", requestId: message.requestId, data: await this.dreamRequest(message) });
        } catch (error) {
          client?.send({ type: "reply", requestId: message.requestId, error: (error as Error).message });
        }
        return;
      }
      case "profile_get":
      case "profile_set_basics":
      case "profile_edit_entry":
      case "profile_delete_entry":
      case "profile_accept":
      case "profile_merge":
      case "profile_reject":
      case "profile_history":
      case "profile_read_version":
      case "profile_restore_version":
      case "profile_export":
      case "memory_to_profile": {
        try {
          client?.send({ type: "reply", requestId: message.requestId, data: await this.profileRequest(message) });
        } catch (error) {
          client?.send({ type: "reply", requestId: message.requestId, error: (error as Error).message });
        }
        return;
      }
      case "list_sessions":
      case "search_sessions":
      case "open_session":
      case "rename_session":
      case "delete_session": {
        try {
          client?.send({ type: "reply", requestId: message.requestId, data: await this.sessionRequest(message) });
        } catch (error) {
          client?.send({ type: "reply", requestId: message.requestId, error: (error as Error).message });
        }
        return;
      }
      case "create_task":
      case "update_task":
      case "delete_task":
      case "run_task":
      case "stop_task":
      case "task_runs":
      case "regenerate_task_token":
      case "create_board_card":
      case "review_board_card":
      case "board_card_runs": {
        try {
          client?.send({ type: "reply", requestId: message.requestId, data: await this.taskRequest(message) });
        } catch (error) {
          client?.send({ type: "reply", requestId: message.requestId, error: (error as Error).message });
        }
        return;
      }
      case "run_report":
      case "export_run_report":
      case "share_run_report":
      case "list_shares":
      case "delete_share": {
        try {
          client?.send({ type: "reply", requestId: message.requestId, data: await this.reportRequest(message) });
        } catch (error) {
          client?.send({ type: "reply", requestId: message.requestId, error: (error as Error).message });
        }
        return;
      }
      case "usage_report": {
        try {
          client?.send({ type: "reply", requestId: message.requestId, data: this.usageReport(message.from, message.to) });
        } catch (error) {
          client?.send({ type: "reply", requestId: message.requestId, error: (error as Error).message });
        }
        return;
      }
      case "browser_gate": {
        try {
          client?.send({ type: "reply", requestId: message.requestId, data: await this.browserGateRequest(message.agentId, message.op) });
        } catch (error) {
          client?.send({ type: "reply", requestId: message.requestId, error: (error as Error).message });
        }
        return;
      }
      default: {
        const command: AgentCommand = message;
        const id = command.agentId ?? DEFAULT_AGENT_ID;
        const bridge = this.bridges.get(id);
        if (!bridge) throw new Error("这个 agent 已不存在。");
        if (bridge.tab?.sub && command.type === "new_session") throw new Error("子会话不能开始新对话，可以关掉它的标签页。");
        return bridge.handle(command, client && this.tagged(client, id));
      }
    }
  }

  /** Check what normalizeProfile can't: referenced skills and the working directory exist. */
  private checkProfile(profile: AgentProfile) {
    for (const name of profile.skills ?? []) {
      if (!skillExists(this.stateDir, name)) throw new Error(`技能“${name}”不在技能库里。`);
    }
    if (profile.workspaces) {
      for (const id of [profile.workspaces.primary, ...(profile.workspaces.extra ?? []).map((grant) => grant.id)]) {
        if (!this.workspaces.has(id)) throw new Error("所选的工作区已不存在。");
      }
    }
    if (profile.cwd && !profile.workspaces) {
      let directory = false;
      try {
        directory = fs.statSync(profile.cwd).isDirectory();
      } catch {
        /* missing */
      }
      if (!directory) throw new Error(`工作目录 ${profile.cwd} 不存在。`);
    }
  }

  private newId(): string {
    for (;;) {
      const id = `agent-${randomBytes(4).toString("hex")}`;
      if (!this.bridges.has(id)) return id;
    }
  }

  private create(input: unknown, initialSettings?: Record<string, unknown>): AgentProfile {
    if (this.agentBridges().length >= MAX_AGENTS) throw new Error(`最多只能创建 ${MAX_AGENTS} 个 agent。`);
    const id = this.newId();
    let profile = normalizeProfile({ ...(input as object), createdAt: Date.now() }, id);
    this.checkProfile(profile);
    if (!profile.workspaces) {
      // A new agent gets a workspace of its own.
      const workspace = this.workspaces.create({ name: `${profile.name} 的工作区`, createdFor: { kind: "agent", id } });
      profile = { ...profile, workspaces: { primary: workspace.id } };
    }
    // New agents are kept to their workspaces unless chosen otherwise ("off" is stored as no field).
    const fields = input as Record<string, unknown> | null;
    if (fields?.boundary === undefined) profile = { ...profile, boundary: "confirm" };
    // A new agent starts on the model the default agent uses, so it works with the same credentials.
    const main = readAgentSettings(agentPaths(this.stateDir, DEFAULT_AGENT_ID).settingsFile);
    saveProfile(this.stateDir, profile, initialSettings ?? (main.model ? { model: main.model } : {}));
    this.add(profile);
    this.gates?.set(profile);
    this.log(`created agent ${id} (${profile.name})`);
    this.scheduleRoster();
    if (profile.skills?.length) this.broadcastSkills();
    this.broadcastWorkspaces();
    if (profile.knowledge?.length) this.knowledge.broadcastList();
    return profile;
  }

  private duplicate(id: string): AgentProfile {
    const source = this.bridges.get(id);
    if (!source || source.isInstance) throw new Error("这个 agent 已不存在。");
    // create() assigns a new id and creation time.
    const name = [...`${source.profile.name} 副本`].slice(0, PROFILE_LIMITS.name).join("");
    const settings = readAgentSettings(agentPaths(this.stateDir, id).settingsFile);
    return this.create(
      // The copy works in the same workspaces.
      { ...source.profile, name, sudo: undefined, workspaces: source.profile.workspaces ?? { primary: HOME_WORKSPACE_ID }, boundary: source.profile.boundary ?? "off" },
      { approvalMode: settings.approvalMode, ...(settings.model ? { model: settings.model } : {}) },
    );
  }

  /** An agent's profile changed: its member instances follow. */
  private async refreshInstancesOf(agentId: string) {
    for (const group of this.groups.groups()) {
      if (group.members.includes(agentId)) await this.syncInstances(group, []);
    }
    const agent = this.bridges.get(agentId);
    if (!agent) return;
    for (const tab of this.tabsOf(agentId).slice(1)) await tab.updateProfile(this.tabProfile(agent.profile, tab.tab!));
    for (const task of this.tasks.tasks()) {
      if (task.agentId !== agentId) continue;
      for (const board of [false, true]) {
        const instance = this.bridges.get(taskInstanceId(task.id, board));
        if (instance) await instance.updateProfile(this.taskInstanceProfile(agent.profile, task, board));
      }
    }
  }

  private async update(id: string, input: unknown) {
    const bridge = this.bridges.get(id);
    if (!bridge || bridge.isInstance) throw new Error("这个 agent 已不存在。");
    const profile = normalizeProfile({ ...(input as object), createdAt: bridge.profile.createdAt }, id);
    this.checkProfile(profile);
    // Mentions go by name: a group can't have two members with the same one.
    const clash = this.groups.nameClash(id, profile.name);
    if (clash) throw new Error(`群「${clash.name}」里已经有成员叫“${profile.name}”，请换一个名字。`);
    const wasDedicated = desktopMode(bridge.profile) === "dedicated";
    saveProfile(this.stateDir, profile);
    await bridge.updateProfile(profile);
    // Started, stopped, or tried again after a failure.
    this.gates?.set(profile);
    await this.refreshInstancesOf(id);
    if (wasDedicated && desktopMode(profile) !== "dedicated") {
      this.dropDedicatedLease(id);
      await removeDedicatedDesktop(id, this.stateDir).catch((error) => this.log(`could not stop desktop of ${id}: ${error.message}`));
    }
    this.broadcastSkills();
    this.broadcastWorkspaces();
    this.knowledge.broadcastList();
  }

  /** Delete an agent; `deleteWorkspace`: also the workspace created for it, unless something else uses it. */
  private async delete(id: string, { deleteWorkspace = false } = {}) {
    if (id === DEFAULT_AGENT_ID) throw new Error("默认 agent 不能删除。");
    const bridge = this.bridges.get(id);
    if (!bridge || bridge.isInstance || !isAgentId(id)) throw new Error("这个 agent 已不存在。");
    // It leaves every group; its member instances' sessions go to the trash. Its tasks are switched off.
    await this.groups.agentRemoved(id);
    await this.tasks.agentRemoved(id);
    for (const tab of this.tabsOf(id).slice(1)) await this.dropTab(tab);
    for (const state of this.clients.values()) {
      state.subscriptions.get(id)?.();
      state.subscriptions.delete(id);
      state.tagged.delete(id);
    }
    this.bridges.delete(id);
    this.forgetDesktop(id);
    this.dropDedicatedLease(id);
    this.cancelWait(id);
    // A test in progress stops first: its instance works in the agent's directory. So does a dream.
    await this.tests.get(id)?.cancel();
    this.dreams.stop(id);
    await this.dreamBridges.get(id)?.shutdown();
    if (this.testReports.delete(id)) this.broadcast({ type: "agent_test", agentId: id, report: null });
    await bridge.shutdown();
    // Before its files go: the gate writes its address and Chrome profile there.
    await this.gates?.remove(id);
    this.activity.forgetReader(id);
    if (desktopMode(bridge.profile) === "dedicated") await removeDedicatedDesktop(id, this.stateDir).catch(() => {});
    // The agent's Agent Terminal (its own tmux server) outlives the agent process; close it too.
    execFile("tmux", ["-L", agentPaths(this.stateDir, id).tmuxSocket, "kill-server"], () => {});
    const trashed = trashAgentFiles(this.stateDir, id);
    this.memory.drop(this.memoryDir(id));
    this.log(`deleted agent ${id}${trashed ? `; files moved to ${trashed}` : ""}`);
    if (deleteWorkspace) {
      for (const workspace of this.workspaces.list()) {
        if (workspace.createdFor?.kind !== "agent" || workspace.createdFor.id !== id) continue;
        const users = this.workspaceUsers(workspace.id);
        if (users.length) {
          this.log(`workspace ${workspace.id} of deleted agent ${id} is still used by ${users.map((user) => user.name).join(", ")}; kept`);
          continue;
        }
        this.workspaces.delete(workspace.id);
        this.activity.forget(workspace.id);
      }
    }
    this.scheduleRoster();
    this.broadcastSkills();
    this.broadcastWorkspaces();
    this.knowledge.broadcastList();
  }

  private async groupRequest(
    message: Extract<ClientMessage, { type: "create_group" | "update_group" | "delete_group" | "group_new_topic" | "load_group_history" }>,
  ): Promise<unknown> {
    switch (message.type) {
      case "create_group": {
        const fields = message.group as unknown as Record<string, unknown>;
        const members = Array.isArray(fields.members) ? fields.members : [];
        if ((fields.replyMode ?? "host") === "host" && members.length > 1
          && (typeof fields.host !== "string" || !members.includes(fields.host))) {
          throw new Error("请选择主持人：没有 @ 任何人的消息由主持人回答。");
        }
        // New agents for the group first (e.g. from a template); "+n" in members and host names them.
        const created: string[] = [];
        try {
          for (const profile of message.newMembers ?? []) created.push(this.create(profile).id);
          const resolve = (value: unknown) => (isNewMemberId(value) ? created[Number(value.slice(1))] ?? value : value);
          const group = created.length ? { ...fields, members: members.map(resolve), host: resolve(fields.host) } : fields;
          let id: string;
          do id = randomBytes(4).toString("hex"); while (this.groups.get(id));
          const profile = await this.groups.create(group, id);
          if (profile.knowledge?.length) this.knowledge.broadcastList();
          return { groupId: profile.id, ...(created.length ? { agentIds: created } : {}) };
        } catch (error) {
          for (const id of created) await this.delete(id, { deleteWorkspace: true }).catch(() => {});
          throw error;
        }
      }
      case "update_group":
        await this.groups.update(message.groupId, message.group);
        this.knowledge.broadcastList();
        return { groupId: message.groupId };
      case "delete_group":
        await this.groups.delete(message.groupId, { deleteWorkspace: message.deleteWorkspace === true });
        this.broadcastWorkspaces();
        this.knowledge.broadcastList();
        return {};
      case "group_new_topic":
        await this.groups.newTopic(message.groupId);
        return {};
      case "load_group_history":
        return this.groups.history(message.groupId, message.before);
    }
  }

  // -------------------------------------------------------------------------
  // Workspaces and the file panel
  // -------------------------------------------------------------------------

  /** Who uses a workspace: agents (primary or extra). */
  private workspaceUsers(id: string): WorkspaceSummary["usedBy"] {
    const users: WorkspaceSummary["usedBy"] = [];
    for (const bridge of this.agentBridges()) {
      const { profile } = bridge;
      let access: WorkspaceAccess | undefined;
      if (!profile.workspaces) access = !profile.cwd && id === HOME_WORKSPACE_ID ? "write" : undefined;
      else if (profile.workspaces.primary === id) access = "write";
      else access = profile.workspaces.extra?.find((grant) => grant.id === id)?.access;
      if (access) users.push({ kind: "agent", id: profile.id, name: profile.name, access });
    }
    for (const group of this.groups.groups()) {
      const access = group.workspace === id ? "write" : group.extraWorkspaces?.find((grant) => grant.id === id)?.access;
      if (access) users.push({ kind: "group", id: group.id, name: group.name, access });
    }
    return users;
  }

  private workspaceList(): ServerMessage {
    const workspaces: WorkspaceSummary[] = this.workspaces.list().map((workspace) => ({
      ...workspace,
      size: this.workspaces.size(workspace.id),
      historySize: this.versions.size(workspace.id),
      usedBy: this.workspaceUsers(workspace.id),
    }));
    return { type: "workspaces", workspaces, sandbox: sandboxAvailable(), versions: versionsAvailable() };
  }

  private broadcastWorkspaces() {
    const message = this.workspaceList();
    for (const client of this.clients.keys()) {
      try {
        client.send(message);
      } catch {
        /* removed by its socket's close handler */
      }
    }
  }

  /** One workspace as the file operations see it. */
  private fileScope(id: string): FileScope {
    return {
      root: this.workspaces.root(id),
      stateDir: this.workspaces.realState,
      trashDir: path.join(this.workspaces.recordDir(id), "trash"),
      // The home workspace is the user's whole home directory: its dotfiles stay out of the browser.
      hideDotfiles: this.workspaces.get(id)?.builtin === true,
    };
  }

  private async workspaceRequest(message: WorkspaceRequest): Promise<unknown> {
    switch (message.type) {
      case "create_workspace": {
        const workspace = this.workspaces.create(message);
        await this.ensureVersions(workspace.id);
        this.broadcastWorkspaces();
        return workspace;
      }
      case "attach_workspace": {
        const workspace = this.workspaces.attach(message);
        this.broadcastWorkspaces();
        return workspace;
      }
      case "update_workspace": {
        const before = this.workspaces.get(message.workspaceId)?.keepDays;
        const workspace = this.workspaces.update(message.workspaceId, message);
        await this.ensureVersions(workspace.id);
        const scope = this.versionScope(workspace.id);
        if (scope && workspace.keepDays !== before) {
          // A shorter retention applies at once.
          await this.versions.prune(scope, { force: true }).catch((error) => this.log(`could not prune the versions of ${workspace.id}: ${error.message}`));
        }
        this.broadcastWorkspaces();
        return workspace;
      }
      case "delete_workspace": {
        const users = this.workspaceUsers(message.workspaceId);
        if (users.length) {
          const names = users.map((user) => (user.kind === "group" ? `群「${user.name}」` : user.name));
          throw new Error(`这个工作区正被 ${names.join("、")} 使用，请先在设置里换掉它。`);
        }
        const trashed = this.workspaces.delete(message.workspaceId);
        this.activity.forget(message.workspaceId);
        this.broadcastWorkspaces();
        return { trashed };
      }
      case "browse_roots":
        return this.workspaces.browse(message.path);
      case "list_dir": {
        const listing = listDir(this.fileScope(message.workspaceId), message.path);
        const changes = this.activity.inFolder(message.workspaceId, listing.path);
        return {
          ...listing,
          entries: listing.entries.map((entry) => {
            const change = changes.get(entry.name);
            return change ? { ...entry, change: { by: change.by, at: change.at, tool: change.tool } } : entry;
          }),
        };
      }
      case "read_file":
        return readFile(this.fileScope(message.workspaceId), message.path);
      case "upload_file": {
        await this.ensureVersions(message.workspaceId);
        const saved = uploadFile(this.fileScope(message.workspaceId), message.path, message.name, message.data, { overwrite: message.overwrite, unique: message.unique });
        await this.userChanged(message.workspaceId, [saved], "upload");
        return { path: saved };
      }
      case "download_file":
        return downloadFile(this.fileScope(message.workspaceId), message.path);
      case "make_dir": {
        await this.ensureVersions(message.workspaceId);
        const made = makeDir(this.fileScope(message.workspaceId), message.path, message.name);
        await this.userChanged(message.workspaceId, [made], "mkdir");
        return { path: made };
      }
      case "move_path": {
        await this.ensureVersions(message.workspaceId);
        const moved = movePath(this.fileScope(message.workspaceId), message.from, message.to);
        await this.userChanged(message.workspaceId, [String(message.from), moved], "move");
        return { path: moved };
      }
      case "delete_path":
        await this.ensureVersions(message.workspaceId);
        deletePath(this.fileScope(message.workspaceId), message.path);
        await this.userChanged(message.workspaceId, [String(message.path)], "delete");
        return {};
      case "file_history": {
        const scope = this.versionScope(message.workspaceId);
        if (!scope) return { versions: [] };
        const file = message.path ? listPath(message.path) : undefined;
        return { versions: await this.versions.list(scope, { path: file }) };
      }
      case "read_version": {
        const scope = this.versionScope(message.workspaceId);
        if (!scope) throw new Error("这个工作区没有版本记录。");
        const data = await this.versions.read(scope, listPath(message.path), message.commit);
        if (!data) return { path: message.path, kind: "missing" };
        return previewOf(message.path, data, data.length, 0);
      }
      case "restore_file": {
        const scope = this.versionScope(message.workspaceId);
        if (!scope) throw new Error("这个工作区没有版本记录。");
        const file = listPath(message.path);
        const version = await this.versions.restoreFile(scope, file, message.commit, "用户");
        this.activity.record(message.workspaceId, [file], { kind: "user" }, "restore");
        this.broadcast({ type: "files_changed", workspaceId: message.workspaceId, paths: [file] });
        return { version };
      }
      case "undo_check": {
        const scope = this.versionScope(message.workspaceId);
        if (!scope) throw new Error("这个工作区没有版本记录。");
        const { at, versions, pending } = await this.versions.laterChanges(scope, message.commit);
        const later = new Map<string, LaterChange>();
        const userName = (name: string) => (name === "用户" ? "你" : name);
        for (const item of versions) later.set(item.path, { path: item.path, by: item.authors.map(userName), at: item.at });
        // Not recorded as a version yet: who changed it last, from the change records, if that came after
        // the version (git keeps whole seconds); otherwise something CapyDesk doesn't see changed it.
        for (const file of pending) {
          const record = this.activity.last(message.workspaceId, file);
          const change = record && record.at >= at + 1000 ? record : undefined;
          const by = change ? (change.by.kind === "user" ? "你" : actorName(change.by)) : "未记录的修改";
          const entry = later.get(file) ?? { path: file, by: [], at: 0 };
          later.set(file, { ...entry, by: [...new Set([by, ...entry.by])], at: Math.max(entry.at, change?.at ?? 0) });
        }
        return { later: [...later.values()].sort((a, b) => b.at - a.at) };
      }
      case "undo_run": {
        const scope = this.versionScope(message.workspaceId);
        if (!scope) throw new Error("这个工作区没有版本记录。");
        const version = await this.versions.undo(scope, message.commit, "用户");
        const files = version?.files.map((file) => file.path) ?? [];
        if (files.length) {
          this.activity.record(message.workspaceId, files, { kind: "user" }, "undo");
          this.broadcast({ type: "files_changed", workspaceId: message.workspaceId, paths: files });
        }
        return { version };
      }
    }
  }

  // -------------------------------------------------------------------------
  // Knowledge bases
  // -------------------------------------------------------------------------

  /** Agents and groups that mount a knowledge base. */
  private knowledgeUsers(id: string): KnowledgeSummary["usedBy"] {
    const users: KnowledgeSummary["usedBy"] = [];
    for (const bridge of this.agentBridges()) {
      const grant = bridge.profile.knowledge?.find((item) => item.id === id);
      if (grant) users.push({ kind: "agent", id: bridge.id, name: bridge.profile.name, access: grant.access });
    }
    for (const group of this.groups?.groups() ?? []) {
      if (group.knowledge?.includes(id)) users.push({ kind: "group", id: group.id, name: group.name, access: "read" });
    }
    return users;
  }

  /** Delete a knowledge base: take it off every agent and group (restarting them), then move it to the trash. */
  private async deleteKnowledge(id: string) {
    if (!this.knowledge.has(id)) throw new Error("这个知识库已不存在。");
    for (const bridge of this.agentBridges()) {
      const knowledge = bridge.profile.knowledge ?? [];
      if (!knowledge.some((grant) => grant.id === id)) continue;
      const rest = knowledge.filter((grant) => grant.id !== id);
      const profile = { ...bridge.profile, knowledge: rest.length ? rest : undefined };
      if (!profile.knowledge) delete profile.knowledge;
      saveProfile(this.stateDir, profile);
      await bridge.updateProfile(profile);
      await this.refreshInstancesOf(bridge.id);
    }
    for (const group of this.groups.removeKnowledge(id)) await this.syncInstances(group, []);
    return this.knowledge.delete(id);
  }

  // -------------------------------------------------------------------------
  // Skill library
  // -------------------------------------------------------------------------

  private skillList(): ServerMessage {
    const skills: SkillSummary[] = listSkills(this.stateDir).map((skill) => ({
      ...skill,
      usedBy: this.agentBridges().filter((bridge) => bridge.profile.skills?.includes(skill.name)).map((bridge) => bridge.id),
    }));
    return { type: "skills", skills };
  }

  private broadcastSkills() {
    const message = this.skillList();
    for (const client of this.clients.keys()) {
      try {
        client.send(message);
      } catch {
        /* removed by its socket's close handler */
      }
    }
  }

  /** Providers and their logins, through the model gateway. */
  private async providerRequest(
    message: Extract<ClientMessage, { type: "list_providers" | "provider_login" | "provider_logout" }>,
    client: AgentClient,
  ): Promise<unknown> {
    switch (message.type) {
      case "list_providers":
        return { providers: await this.gateway.providers() };
      case "provider_login": {
        if (this.logins.has(message.loginId)) throw new Error("这个登录已经在进行中。");
        this.logins.set(message.loginId, client);
        const { loginId } = message;
        try {
          await this.gateway.login(loginId, message.providerId, message.authType, {
            prompt: (promptId, prompt) => client.send({ type: "provider_login_prompt", loginId, promptId, prompt }),
            promptClosed: (promptId) => client.send({ type: "provider_login_prompt_closed", loginId, promptId }),
            event: (event) => client.send({ type: "provider_login_event", loginId, event }),
          });
        } finally {
          this.logins.delete(loginId);
        }
        await this.credentialsChanged();
        return { providers: await this.gateway.providers() };
      }
      case "provider_logout": {
        const providers = await this.gateway.logout(message.providerId);
        await this.credentialsChanged();
        return { providers };
      }
    }
  }

  /** CapySpark's MCP servers (mcp.json and their sign-ins), through the model gateway. */
  /** Voice input (lib/agent/voice.ts): its settings, and recordings written down by a model. */
  private async voiceRequest(message: Extract<ClientMessage, { type: "get_voice" | "save_voice" | "transcribe" }>): Promise<unknown> {
    switch (message.type) {
      case "get_voice":
        return { settings: readVoiceSettings(this.stateDir), providers: await this.gateway.voiceProviders() };
      case "save_voice": {
        const settings = writeVoiceSettings(this.stateDir, message.settings);
        this.broadcast({ type: "voice", settings });
        return { settings };
      }
      case "transcribe": {
        const saved = readVoiceSettings(this.stateDir);
        const model = message.model ?? saved.model;
        if (!model) throw new Error("还没有选择用来识别语音的模型：在「模型服务 → 语音输入」里设置。");
        // base64 is 4/3 of the bytes.
        if (message.data.length * 0.75 > VOICE_LIMITS.bytes) throw new Error("录音太长了。");
        const text = await this.gateway.transcribe({ provider: model.provider, model: model.id, language: message.language ?? saved.language, data: message.data });
        return { text };
      }
    }
  }

  private async mcpRequest(
    message: Extract<ClientMessage, { type: "list_mcp_servers" | "save_mcp_server" | "mcp_login" | "mcp_logout" | "test_mcp_server" }>,
    client: AgentClient,
  ): Promise<unknown> {
    switch (message.type) {
      case "list_mcp_servers":
        return this.gateway.mcpServers();
      case "save_mcp_server": {
        const list = await this.gateway.saveMcpServer(message.name, message.entry);
        await this.mcpChanged(message.name);
        return list;
      }
      case "mcp_login": {
        // Same loginId space as provider logins: provider_login_answer and provider_login_cancel reach it.
        if (this.logins.has(message.loginId)) throw new Error("这个登录已经在进行中。");
        this.logins.set(message.loginId, client);
        const { loginId } = message;
        let list;
        try {
          list = await this.gateway.mcpLogin(loginId, message.server, {
            prompt: (promptId, prompt) => client.send({ type: "provider_login_prompt", loginId, promptId, prompt }),
            promptClosed: (promptId) => client.send({ type: "provider_login_prompt_closed", loginId, promptId }),
            event: (event) => client.send({ type: "provider_login_event", loginId, event }),
          });
        } finally {
          this.logins.delete(loginId);
        }
        await this.mcpChanged(message.server);
        return list;
      }
      case "mcp_logout": {
        const list = await this.gateway.mcpLogout(message.server);
        await this.mcpChanged(message.server);
        return list;
      }
      case "test_mcp_server":
        return this.gateway.testMcpServer(message.server);
    }
  }

  /**
   * An MCP server's entry or sign-in changed: CapySpark agents that use it read
   * mcp.json when they start, so they restart (right away when idle, else
   * after the current run). An agent with an empty server list uses none.
   */
  private async mcpChanged(server: string) {
    await Promise.all([...this.bridges.values()]
      .filter((bridge) => {
        const servers = bridge.profile.mcp?.servers;
        return !servers || servers.includes(server);
      })
      .map((bridge) => bridge.requestRestart().catch((error) => {
        this.log(`agent ${bridge.id} could not restart for the MCP change: ${(error as Error).message}`);
      })));
  }

  /** Stored credentials changed: every agent picks up the new model list. */
  /**
   * An agent's chat saved an API key or a custom model: the gateway rereads
   * auth.json and models.json, and every agent refreshes its model list.
   */
  private async credentialsSaved() {
    await this.gateway.credentialsChanged();
    await this.credentialsChanged();
  }

  private async credentialsChanged() {
    await Promise.all([...this.bridges.values()].map((bridge) => bridge.credentialsChanged().catch((error) => {
      this.log(`agent ${bridge.id} could not pick up new credentials: ${(error as Error).message}`);
    })));
  }

  private async skillRequest(
    message: Extract<ClientMessage, { type: "get_skill" | "save_skill" | "delete_skill" | "upload_skill" }>,
  ): Promise<unknown> {
    switch (message.type) {
      case "get_skill":
        return readSkill(this.stateDir, message.name);
      case "save_skill": {
        const result = saveSkill(this.stateDir, message.skill, message.previousName);
        const previous = message.previousName ?? result.name;
        await this.afterSkillChange(previous, result.name);
        return result;
      }
      case "delete_skill":
        deleteSkill(this.stateDir, message.name);
        await this.afterSkillChange(message.name, null);
        return { name: message.name };
      case "upload_skill": {
        const data = Buffer.from(message.data, "base64");
        const result = importSkill(this.stateDir, message.filename, data);
        this.log(`skill ${result.name} uploaded`);
        this.broadcastSkills();
        return result;
      }
    }
  }

  /**
   * A skill was edited (same name), renamed (`after` differs) or deleted
   * (`after` null): update the agents that use it and restart them so CapySpark
   * reloads their skills.
   */
  private async afterSkillChange(before: string, after: string | null) {
    for (const bridge of [...this.bridges.values()]) {
      const skills = bridge.profile.skills ?? [];
      if (!skills.includes(before)) continue;
      if (after === before) {
        await bridge.requestRestart();
        continue;
      }
      if (bridge.isInstance) continue; // member and task instances follow their agent and group below
      const next = after ? skills.map((name) => (name === before ? after : name)) : skills.filter((name) => name !== before);
      const profile = { ...bridge.profile, skills: next.length ? next : undefined };
      saveProfile(this.stateDir, profile);
      await bridge.updateProfile(profile);
      await this.refreshInstancesOf(bridge.id);
    }
    if (after !== before) {
      for (const group of this.groups.renameSkill(before, after)) await this.syncInstances(group, []);
    }
    this.broadcastSkills();
  }

  // -------------------------------------------------------------------------
  // Shared desktop
  // -------------------------------------------------------------------------

  /** An agent's CapySpark process asks the server something: about the shared desktop, or its group. */
  private async serverRequest(agentId: string, request: ServerRequest, signal?: AbortSignal): Promise<ServerReply> {
    switch (request.op) {
      case "acquire":
      case "saw":
      case "opened":
        return this.desktopRequest(agentId, request, signal);
      case "file_read":
      case "files_changed":
      case "check_write":
        return this.activityRequest(agentId, request);
      case "kb_changed": {
        // Only a base this agent maintains; the paths are re-checked by the service.
        const bridge = this.bridges.get(agentId);
        const mount = bridge ? this.launchKnowledge(bridge.profile).find((base) => base.id === request.kb && base.access === "write") : undefined;
        if (!mount) return { ok: false, error: "This knowledge base is not mounted for you to maintain." };
        const files = await this.knowledge.agentChanged(mount.id, request.paths.slice(0, 200), actorName(this.actor(agentId)));
        return { ok: true, text: files.join("\n") };
      }
      case "kb_load":
      case "kb_search":
      case "kb_read":
      case "kb_compute": {
        // Only the knowledge bases mounted on this agent (or instance) are read.
        const bridge = this.bridges.get(agentId);
        if (!bridge) return { ok: false, error: "unknown agent" };
        return answerKnowledgeTool(this.knowledge, this.launchKnowledge(bridge.profile), request);
      }
      case "browser_start":
      case "browser_stopped":
        return this.browserRequest(agentId, request);
      case "sessions_context":
        return this.sessionsContext(agentId);
      case "session_send":
        return this.sessionSend(agentId, request);
      case "subsession_spawn":
        return this.subSessionSpawn(agentId, request);
      case "subsession_wait":
        return this.subSessionWait(agentId, request, signal);
      case "memory_context":
      case "memory_save":
      case "memory_forget":
      case "memory_search":
      case "session_search":
      case "session_read":
        return this.memoryTool(agentId, request);
      case "profile_context":
      case "profile_read":
      case "profile_propose":
        return this.profileTool(agentId, request);
      case "group_sync":
      case "group_context": {
        // Only a member instance's own group: the CapySpark process that asks identifies it.
        const member = this.bridges.get(agentId)?.group;
        if (!member) return request.op === "group_sync" ? { ok: true } : { ok: true, prompt: null };
        return request.op === "group_sync"
          ? this.groups.sync(member.id, member.agentId)
          : { ok: true, prompt: this.groups.context(member.id, member.agentId) };
      }
      default:
        return { ok: false, error: "unknown request" };
    }
  }

  /** Who an agent (or member instance) is in change records. */
  private actor(agentId: string): ChangeActor {
    const bridge = this.bridges.get(agentId);
    if (!bridge) return { kind: "agent", id: agentId, name: agentId };
    if (bridge.group) return { kind: "agent", id: bridge.group.agentId, name: bridge.profile.name, group: bridge.group.name };
    if (bridge.task) return { kind: "agent", id: bridge.task.agentId, name: bridge.profile.name };
    // Each chat tab is an actor of its own ("名称 · 会话 2"), so the read-before-write check holds between tabs.
    return { kind: "agent", id: bridge.id, name: bridge.displayName };
  }

  /** The workspace and relative path of an absolute path, if it lies in one. */
  private locate(target: unknown) {
    if (typeof target !== "string" || !target.startsWith("/") || target.length > 4096) return null;
    try {
      return this.workspaces.locate(target);
    } catch {
      return null;
    }
  }

  /** An agent's CapySpark process reports reads and changes, or asks whether it may overwrite a file. */
  private activityRequest(agentId: string, request: ActivityRequest): ActivityReply {
    const actor = this.actor(agentId);
    switch (request.op) {
      case "file_read": {
        const found = this.locate(request.path);
        if (found) this.activity.noteRead(agentId, found.workspace.id, found.relative);
        return { ok: true };
      }
      case "files_changed": {
        if (!Array.isArray(request.paths)) return { ok: false, error: "paths" };
        const tool = typeof request.tool === "string" ? request.tool.slice(0, 40) : "unknown";
        const byWorkspace = new Map<string, string[]>();
        for (const target of request.paths.slice(0, 500)) {
          const found = this.locate(target);
          if (!found || !found.relative) continue;
          byWorkspace.set(found.workspace.id, [...(byWorkspace.get(found.workspace.id) ?? []), found.relative]);
        }
        for (const [workspaceId, paths] of byWorkspace) {
          this.activity.record(workspaceId, paths, actor, tool, Date.now(), agentId);
          // The agent knows what it just wrote.
          for (const file of paths) this.activity.noteRead(agentId, workspaceId, file);
          this.broadcast({ type: "files_changed", workspaceId, paths });
        }
        return { ok: true };
      }
      case "check_write": {
        const found = this.locate(request.path);
        if (!found) return { ok: true };
        const last = this.activity.checkWrite(agentId, actor, found.workspace.id, found.relative);
        return last ? { ok: true, stale: { by: actorName(last.by), at: last.at } } : { ok: true };
      }
      default:
        return { ok: false, error: "unknown request" };
    }
  }

  /** The user changed files in the file panel: record it (and keep a version), refresh other panels. */
  private async userChanged(workspaceId: string, paths: string[], tool: string) {
    this.activity.record(workspaceId, paths, { kind: "user" }, tool);
    this.broadcast({ type: "files_changed", workspaceId, paths });
    const scope = this.versionScope(workspaceId);
    const labels: Record<string, string> = { upload: "上传", mkdir: "新建文件夹", move: "移动", delete: "删除" };
    if (!scope) return;
    // Recorded before the reply, so a later agent change can't end up in the user's version.
    await this.versions.snapshot(scope, paths, { author: "用户", message: `${labels[tool] ?? tool} ${paths.join("、")}`, kind: "user" })
      .catch((error) => this.log(`could not record a version of ${workspaceId}: ${error.message}`));
  }

  /** Start a workspace's version history if it keeps one (best effort). */
  private async ensureVersions(workspaceId: string) {
    const scope = this.versionScope(workspaceId);
    if (!scope) return;
    await this.versions.ensure(scope).catch((error) => this.log(`could not start the versions of ${workspaceId}: ${error.message}`));
  }

  /** A workspace that keeps version snapshots (and git is here), as the version store sees it. */
  private versionScope(workspaceId: string): VersionScope | null {
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace?.snapshots || !versionsAvailable()) return null;
    try {
      return { id: workspaceId, root: this.workspaces.root(workspaceId), keepDays: workspace.keepDays ?? KEEP_DAYS.default };
    } catch {
      return null;
    }
  }

  /** An agent's run ended: the files it changed become one version per workspace ("撤销这一轮的修改"). */
  private async snapshotRun(agentId: string, report?: RunReport) {
    const changes = this.activity.endRun(agentId);
    const bridge = this.bridges.get(agentId);
    if (bridge && report) void this.summarizeRun(bridge, changes, report);
    // What the agent's other chat tabs see of this one's latest run.
    if (bridge && !bridge.isBackground) this.lastRunFiles.set(agentId, changes);
    // What a task's run wrote in a watched folder never starts that task again.
    if (bridge?.task) for (const [workspaceId, files] of changes) this.tasks.ownChanges(bridge.task.id, workspaceId, files);
    if (!bridge || !changes.size) return;
    const author = actorName(this.actor(agentId));
    const message = bridge.lastPrompt() || "（这一轮的修改）";
    const recorded: NonNullable<AgentMeta["lastRun"]>["changes"] = [];
    for (const [workspaceId, files] of changes) {
      const scope = this.versionScope(workspaceId);
      if (!scope) continue;
      try {
        const version = await this.versions.snapshot(scope, files, { author, message, kind: "run" });
        if (version) {
          recorded.push({ workspaceId, workspaceName: this.workspaces.get(workspaceId)?.name ?? workspaceId, commit: version.commit, files: version.files.map((file) => file.path) });
        }
      } catch (error) {
        this.log(`could not record a version of ${workspaceId}: ${(error as Error).message}`);
      }
    }
    if (recorded.length) bridge.setLastRun({ at: Date.now(), changes: recorded });
  }

  private broadcast(message: ServerMessage) {
    for (const client of this.clients.keys()) {
      try {
        client.send(message);
      } catch {
        /* removed by its socket's close handler */
      }
    }
  }

  /** The lease of the desktop a bridge works on: the shared desktop's, or its dedicated desktop's. */
  private leaseOf(id: string): DesktopLease {
    const bridge = this.bridges.get(id);
    return bridge && desktopMode(bridge.profile) === "dedicated" ? this.dedicatedLease(bridge.desktopOwner) : this.lease;
  }

  private dedicatedLease(desktopId: string): DesktopLease {
    let lease = this.dedicatedLeases.get(desktopId);
    if (!lease) {
      lease = new DesktopLease({ onChange: () => this.scheduleRoster() });
      this.dedicatedLeases.set(desktopId, lease);
    }
    return lease;
  }

  /** A dedicated desktop went away (its agent was deleted or now shares the desktop). */
  private dropDedicatedLease(desktopId: string) {
    this.dedicatedLeases.get(desktopId)?.dispose();
    this.dedicatedLeases.delete(desktopId);
  }

  /** Give up a bridge's turn (its run ended), on whichever desktop it was. */
  private releaseDesktop(id: string) {
    this.lease.release(id);
    for (const lease of this.dedicatedLeases.values()) lease.release(id);
  }

  /** A bridge was removed: give up its turn and forget what it saw, on every desktop. */
  private forgetDesktop(id: string) {
    this.lease.forget(id);
    for (const lease of this.dedicatedLeases.values()) lease.forget(id);
  }

  /**
   * An agent's CapySpark process asks about its desktop. The shared desktop
   * and each dedicated one have their own turn-taking: on a dedicated desktop
   * the agent takes turns with its own instances (tabs, group members, tasks),
   * and never waits when it is alone there.
   */
  private async desktopRequest(agentId: string, request: DesktopRequest, signal?: AbortSignal): Promise<DesktopReply> {
    const lease = this.leaseOf(agentId);
    const shared = lease === this.lease;
    switch (request.op) {
      case "acquire": {
        const grant = await lease.acquire(agentId, { force: request.force === true, signal });
        if (grant.stale) {
          const by = grant.lastActor === USER_ACTOR ? "用户" : this.bridges.get(grant.lastActor ?? "")?.displayName ?? "另一个 agent";
          return { ok: true, stale: true, by };
        }
        // Windows are tracked (and marked in the browser) on the shared desktop only.
        if (shared) void this.windows.acted(agentId);
        return { ok: true };
      }
      case "saw":
        lease.saw(agentId);
        return { ok: true };
      case "opened":
        if (shared && Number.isInteger(request.pid) && request.pid > 0) this.windows.opened(agentId, request.pid);
        return { ok: true };
      default:
        return { ok: false, error: "unknown desktop request" };
    }
  }

  // -------------------------------------------------------------------------
  // Memory
  // -------------------------------------------------------------------------

  /**
   * Called before an agent's process starts. A member instance that finds no room
   * waits in line ("等待运行名额") until another agent stops or goes idle,
   * since a group's answers come one after another anyway; any other agent
   * gets the error right away.
   */
  private async admit(id: string) {
    for (;;) {
      try {
        return await this.admitNow(id);
      } catch (error) {
        if (!(error instanceof CapacityError) || !this.bridges.get(id)?.isBackground) throw error;
        await new Promise<void>((resolve, reject) => {
          this.waiting.set(id, { resolve, reject });
          this.scheduleRoster();
        }).finally(() => {
          this.waiting.delete(id);
          this.scheduleRoster();
        });
        // Deleted while it waited: it must not start (nor count as an ordinary agent).
        if (!this.bridges.has(id)) throw new AdmitCancelled("这个 agent 已不存在。");
      }
    }
  }

  /** A member instance is waiting for a run slot. */
  queued(id: string): boolean {
    return this.waiting.has(id);
  }

  /** Stop waiting for a run slot (its group was stopped). */
  private cancelWait(id: string) {
    this.waiting.get(id)?.reject(new AdmitCancelled("已停止。"));
  }

  /** An agent stopped or went idle: members waiting for a slot try again (at most a few times a second). */
  private wakeWaiting() {
    if (!this.waiting.size || this.wakeTimer) return;
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null;
      for (const waiter of [...this.waiting.values()]) waiter.resolve();
    }, 250);
  }

  /**
   * Frees the least recently active idle agent when the machine is at its
   * limit; throws (CapacityError) if that is not enough.
   */
  private async admitNow(id: string) {
    const self = this.bridges.get(id);
    const dedicated = self !== undefined && desktopMode(self.profile) === "dedicated";
    // Members waiting for a slot hold no process yet. A dream in progress counts, and gives way first.
    const others = () => [...this.bridges.values(), ...this.dreamBridges.values()]
      .filter((bridge) => bridge.id !== id && bridge.processAlive && !this.waiting.has(bridge.id));
    const idleOthers = (filter: (bridge: AgentBridge) => boolean = () => true) => others()
      .filter((bridge) => bridge.status === "idle" && !bridge.hasPendingRequests && filter(bridge))
      .sort((a, b) => a.lastActiveAt - b.lastActiveAt);
    // A dedicated agent whose desktop isn't up yet also needs a desktop's worth of memory.
    const owner = self?.desktopOwner ?? id;
    const desktopUp = dedicated && (await getDesktopStatus(desktopStateDir(owner, this.stateDir))).running;
    const budget = MEMORY_BUDGET.agent + (dedicated && !desktopUp ? MEMORY_BUDGET.desktop : 0);
    // Group members, tasks and sub-sessions never take the last slot: a private chat with the user can always start.
    const max = this.limits.maxRunningAgents;
    const limit = (self?.isBackground || self?.tab?.sub) && max > 1 ? max - 1 : max;
    const full = () => others().length >= limit || !hasRoomFor(budget);
    while (full()) {
      if (await this.yieldDreams(`agent ${id} needs a run slot`)) continue;
      const idle = idleOthers((bridge) => !this.isDreamBridge(bridge));
      if (!idle.length || !(await this.stopAgent(idle[0]))) break;
    }
    if (dedicated && !desktopUp) {
      if (this.limits.maxDesktops === 0) {
        throw new Error("这台机器的内存不够开独占桌面。请把这个 agent 改成共享桌面，或换一台内存更大的机器。");
      }
      while ((await runningDedicatedDesktops(this.stateDir, owner)) >= this.limits.maxDesktops) {
        const idle = idleOthers((bridge) => desktopMode(bridge.profile) === "dedicated");
        if (!idle.length || !(await this.stopAgent(idle[0]))) {
          throw new CapacityError(`这台机器最多同时开 ${this.limits.maxDesktops} 个独占桌面。请先停止使用独占桌面的其他 agent。`);
        }
      }
    }
    if (others().length >= limit) {
      throw new CapacityError(
        `已有 ${others().length} 个 agent 在运行，这台机器最多同时运行 ${max} 个${limit < max ? "（群成员、定时任务和子会话最多用 " + limit + " 个，留一个给私聊）" : ""}。请先停止或等待其中一个完成。`,
      );
    }
    if (!hasRoomFor(MEMORY_BUDGET.agent)) {
      const available = availableMemory();
      throw new CapacityError(
        `内存不足（可用约 ${Math.round((available ?? 0) / 1024 / 1024)} MiB），无法再启动一个 agent。请先停止其他 agent 或关闭桌面上的应用。`,
      );
    }
  }

  /** Sign the agent's gated browser in to sites (browser-harness agents only). */
  private async browserGateRequest(agentId: string, op: "login" | "login_done"): Promise<unknown> {
    const bridge = this.bridges.get(agentId);
    if (!bridge || bridge.isInstance) throw new Error("这个 agent 已不存在。");
    if (!this.gates) throw new Error("这台服务器没有运行浏览器网关。");
    if (op === "login_done") {
      await this.gates.loginDone(agentId);
      return { ok: true };
    }
    return this.gates.login(agentId);
  }

  /** The browsers running now: of agents whose process is alive (an agent's browser ends with it), of browser gates that run, and of tests in progress. */
  private runningBrowsers(): string[] {
    for (const id of [...this.browsers]) {
      const alive = id.startsWith("t-") ? this.tests.has(id.slice(2))
        : id.startsWith("gate:") ? Boolean(this.gates?.alive(id.slice(5)))
        : Boolean(this.bridges.get(id)?.processAlive);
      if (!alive) this.browsers.delete(id);
    }
    return [...this.browsers];
  }

  /**
   * An agent's browser (or a browser gate's, `gate:<agent id>`) is about to start, or has stopped. A start needs room:
   * fewer browsers than the machine's limit and, where measurable, memory for
   * one. Idle agents are stopped to make it (those with a browser first, then
   * the least recently active), as for an agent's start; otherwise the
   * browser tool fails with the reason.
   */
  private async browserRequest(agentId: string, request: BrowserRequest): Promise<BrowserReply> {
    if (request.op === "browser_stopped") {
      if (this.browsers.delete(agentId)) this.scheduleRoster();
      return { ok: true };
    }
    if (this.browsers.has(agentId)) return { ok: true };
    const others = () => this.runningBrowsers().filter((id) => id !== agentId);
    const max = this.limits.maxBrowsers;
    const full = () => others().length >= max || !hasRoomFor(MEMORY_BUDGET.browser);
    while (full()) {
      const idle = [...this.bridges.values()]
        .filter((bridge) => bridge.id !== agentId && bridge.processAlive && !this.waiting.has(bridge.id)
          && bridge.status === "idle" && !bridge.hasPendingRequests)
        .sort((a, b) => Number(this.browsers.has(b.id)) - Number(this.browsers.has(a.id)) || a.lastActiveAt - b.lastActiveAt);
      if (!idle.length || !(await this.stopAgent(idle[0]))) break;
      this.log(`agent ${idle[0].id} was stopped to make room for a browser`);
    }
    // A gate's refusal ends up in a WebSocket close reason (at most 123 bytes): kept short.
    const gate = agentId.startsWith("gate:");
    if (others().length >= max) {
      if (gate) return { ok: false, error: `no room: this machine runs at most ${max} browser${max === 1 ? "" : "s"} at once, all in use` };
      return { ok: false, error: `This machine runs at most ${max} agent browser${max === 1 ? "" : "s"} at once and they are all in use by agents that are working. Try again when one of them is done, or continue without the browser tools.` };
    }
    if (!hasRoomFor(MEMORY_BUDGET.browser)) {
      const available = availableMemory();
      if (gate) return { ok: false, error: `not enough free memory for a browser (about ${Math.round((available ?? 0) / 1024 / 1024)} MiB available)` };
      return { ok: false, error: `There is not enough free memory for a browser (about ${Math.round((available ?? 0) / 1024 / 1024)} MiB available, a browser needs about ${Math.round(MEMORY_BUDGET.browser / 1024 / 1024)} MiB). Try again later, or continue without the browser tools.` };
    }
    this.browsers.add(agentId);
    this.scheduleRoster();
    return { ok: true };
  }

  /** Stop an idle agent's process (and its dedicated desktop) to free memory. */
  private async stopAgent(bridge: AgentBridge): Promise<boolean> {
    if (!(await bridge.stopIfIdle())) return false;
    // A dedicated desktop stops once neither its agent nor one of its member instances runs.
    const owner = bridge.desktopOwner;
    const inUse = [...this.bridges.values()].some((other) => other !== bridge && other.desktopOwner === owner
      && other.processAlive && desktopMode(other.profile) === "dedicated");
    if (desktopMode(bridge.profile) === "dedicated" && !inUse) await stopDedicatedDesktop(owner, this.stateDir).catch(() => {});
    return true;
  }

  /**
   * Stop agents that have been idle for a while; their conversations resume on
   * the next message. While memory is plentiful they keep running, up to
   * `idleKeepMs`, so the memory is used rather than left free; an agent's start
   * still stops the least recently active one when it needs the room (`admitNow`).
   * The least recently active go first, and memory is looked at again after each.
   */
  async stopIdleAgents(now = Date.now(), plentiful = () => memoryPlentiful(this.limits.total)) {
    const idle = [...this.bridges.values()]
      .filter((bridge) => bridge.processAlive && bridge.status === "idle" && !bridge.hasPendingRequests
        && now - bridge.lastActiveAt >= this.idleStopMs)
      .sort((a, b) => a.lastActiveAt - b.lastActiveAt);
    let roomy: boolean | undefined;
    for (const bridge of idle) {
      const idleMs = now - bridge.lastActiveAt;
      if (idleMs < this.idleKeepMs && (roomy ??= plentiful())) continue;
      if (!(await this.stopAgent(bridge))) continue;
      roomy = undefined;
      this.log(`agent ${bridge.id} was idle for ${Math.round(idleMs / 60_000)} min and was stopped`);
    }
  }

  /**
   * Memory is running out (`memoryLow`): stop idle agents, whatever their idle
   * time, until it isn't, before the kernel's OOM killer picks a process (the
   * server or the desktop, perhaps). Those with a browser go first (it frees the
   * most), then the least recently active. Working agents are left alone.
   */
  async relieveMemoryPressure(low: () => boolean = () => memoryLow()) {
    if (this.relieving || !low()) return;
    this.relieving = true;
    try {
      // A dream goes first: it can go on another time.
      if (await this.yieldDreams("memory is low")) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        if (!low()) return;
      }
      const idle = [...this.bridges.values()]
        .filter((bridge) => bridge.processAlive && bridge.status === "idle" && !bridge.hasPendingRequests && !this.waiting.has(bridge.id))
        .sort((a, b) => Number(this.browsers.has(b.id)) - Number(this.browsers.has(a.id)) || a.lastActiveAt - b.lastActiveAt);
      for (const bridge of idle) {
        if (!(await this.stopAgent(bridge))) continue;
        this.log(`memory is low: agent ${bridge.id} was idle and was stopped`);
        // Give the kernel a moment to take the memory back before looking again.
        await new Promise((resolve) => setTimeout(resolve, 500));
        if (!low()) break;
      }
    } finally {
      this.relieving = false;
    }
  }

  /** An agent's conversations: list, search, open, rename, delete. */
  private async sessionRequest(message: SessionRequest): Promise<unknown> {
    const bridge = this.bridges.get(message.agentId);
    if (!bridge) throw new Error("这个 agent 已不存在。");
    if (bridge.tab?.sub) throw new Error("子会话只有这一个对话，没有历史会话。");
    // The agent's chat tabs share its conversations; group members and tasks have their own.
    const tabs = bridge.isBackground ? [bridge] : this.tabsOf(bridge.baseAgentId);
    switch (message.type) {
      case "list_sessions": {
        const list = await bridge.listSessions();
        const open: Record<string, string> = {};
        for (const tab of tabs) {
          // A tab that hasn't started yet has its file (restored, or opened on a conversation).
          const file = tab.currentSessionFile;
          const sessionId = (file ? sessionIdFromName(path.basename(file)) : null) ?? tab.snapshot().sessionId;
          if (sessionId) open[sessionId] = tab.id;
        }
        return { ...list, open };
      }
      case "search_sessions":
        return { matches: await bridge.searchSessions(message.query) };
      case "open_session": {
        if (!bridge.isBackground) {
          const file = await findSession(bridge.sessionDirectory(), message.sessionId);
          if (!file) throw new Error("这个会话已不存在。");
          // Open in one tab only; while this tab works, in a new one.
          const holder = this.holderOf(bridge.baseAgentId, file);
          if (holder) return { tab: holder.id };
          if (bridge.status === "running" || bridge.hasPendingRequests) return { tab: (await this.openTab(bridge.baseAgentId, message.sessionId)).instanceId };
        }
        await bridge.openSession(message.sessionId);
        return {};
      }
      case "rename_session":
        bridge.renameSession(message.sessionId, message.title);
        for (const tab of tabs) if (tab !== bridge) tab.renameSession(message.sessionId, message.title);
        return {};
      case "delete_session": {
        const file = await findSession(bridge.sessionDirectory(), message.sessionId);
        const holder = file ? tabs.find((tab) => tab.currentSessionFile && path.resolve(tab.currentSessionFile) === path.resolve(file)) : undefined;
        if (holder && holder !== bridge) throw new Error(`这个会话正在「${holder.displayName}」里打开，请先关闭那个标签页或在其中切换到别的会话。`);
        await bridge.deleteSession(message.sessionId);
        // Its summary goes with it (the agent's own chats have one).
        if (!bridge.isBackground && this.memory.summary(this.memoryDir(bridge.baseAgentId), message.sessionId)) {
          await this.memory.removeSummary(this.memoryDir(bridge.baseAgentId), message.sessionId);
          this.memoryChanged(bridge.baseAgentId);
        }
        return {};
      }
    }
  }

  // -------------------------------------------------------------------------
  // Scheduled tasks: task instances
  // -------------------------------------------------------------------------

  /**
   * How an agent works on a task: its own profile with the instance's id;
   * a folder trigger's workspace is added (writable) if the agent lacks it.
   */
  private taskInstanceProfile(agent: AgentProfile, task: TaskProfile, board: boolean): AgentProfile {
    const profile: AgentProfile = { ...agent, id: taskInstanceId(task.id, board) };
    // The agent's gated browser serves its own chat only (one client at a time): tasks use the browser tools.
    delete profile.browser;
    delete profile.sudo;
    if (task.trigger.kind === "folder") {
      const watched = task.trigger.workspaceId;
      const own = agent.workspaces ?? (agent.cwd ? undefined : { primary: HOME_WORKSPACE_ID });
      const grants = own ? [{ id: own.primary, access: "write" as const }, ...(own.extra ?? [])] : [];
      const existing = grants.find((grant) => grant.id === watched);
      if (own && existing?.access !== "write") {
        const extra = (own.extra ?? []).filter((grant) => grant.id !== watched);
        profile.workspaces = { primary: own.primary, extra: [...extra, { id: watched, access: "write" }] };
      } else if (!own) {
        profile.workspaces = { primary: watched };
        delete profile.cwd;
      }
    }
    return profile;
  }

  /** The task's instance, created or brought up to date with its agent. */
  private async taskInstance(task: TaskProfile, agent: AgentBridge, board: boolean): Promise<AgentBridge> {
    const id = taskInstanceId(task.id, board);
    const info: BridgeTask = { id: task.id, name: task.name, agentId: task.agentId };
    const profile = this.taskInstanceProfile(agent.profile, task, board);
    let bridge = this.bridges.get(id);
    if (bridge && bridge.task?.agentId !== task.agentId) {
      await this.dropTaskInstance(task.id, board);
      bridge = undefined;
    }
    if (!bridge) return this.add(profile, undefined, info, board);
    if (bridge.task?.name !== task.name) bridge.setTask(info);
    await bridge.updateProfile(profile);
    return bridge;
  }

  /** Stop and forget a task's instance (its conversations stay in the task's directory). */
  private async dropTaskInstance(taskId: string, board: boolean) {
    const id = taskInstanceId(taskId, board);
    const bridge = this.bridges.get(id);
    if (!bridge) return;
    for (const state of this.clients.values()) {
      state.subscriptions.get(id)?.();
      state.subscriptions.delete(id);
      state.tagged.delete(id);
    }
    this.bridges.delete(id);
    this.forgetDesktop(id);
    this.cancelWait(id);
    await bridge.shutdown();
    this.activity.forgetReader(id);
    if (bridge.task) execFile("tmux", ["-L", taskPaths(this.stateDir, taskId, bridge.task.agentId, board).tmuxSocket, "kill-server"], () => {});
    this.scheduleRoster();
  }

  /** One run of a task in its instance; resolves when the run is over. */
  private async runTask(task: TaskProfile, prompt: string, signal: AbortSignal, cardId?: string): Promise<RunOutcome> {
    const agent = this.bridges.get(task.agentId);
    if (!agent || agent.isInstance) return { status: "error", error: "执行任务的 agent 已不存在。" };
    // A card run should never replace the conversation a recurring task continues.
    const instance = await this.taskInstance(task, agent, cardId !== undefined);
    const skipped: { toolName: string; title: string }[] = [];
    instance.setUnattended(task.approvals === "skip" ? (approval) => skipped.push(approval) : null);
    // Stopping also ends a wait for a run slot (the machine was full), as for a group member.
    const stop = () => {
      this.cancelWait(instance.id);
      void instance.stopWork();
    };
    signal.addEventListener("abort", stop, { once: true });
    try {
      if (signal.aborted) return { status: "aborted" };
      if (task.session === "new") await instance.handle({ type: "new_session" });
      if (signal.aborted) return { status: "aborted" };
      if (instance.status === "running") return { status: "skipped", error: "这个任务的 agent 实例还在忙。" };
      const settled = instance.waitSettled();
      await instance.handle({ type: "prompt", text: prompt, behavior: "followUp" });
      const result = await settled;
      const sessionId = instance.snapshot().sessionId;
      const base = {
        ...(sessionId ? { sessionId } : {}),
        ...(result.usage ? { usage: result.usage } : {}),
        ...(result.text ? { summary: result.text.length > 600 ? `${result.text.slice(0, 600)}…` : result.text } : {}),
        ...(skipped.length ? { skippedApprovals: skipped.slice(0, 20) } : {}),
      };
      if (result.error) return { ...base, status: "error", error: result.error };
      if (result.aborted) return { ...base, status: "aborted" };
      if (result.stopReason === "budget") return { ...base, status: "budget", error: "用到了 agent 的用量预算，运行先停下了。" };
      if (result.stopReason === "max_turns") return { ...base, status: "max_turns" };
      return { ...base, status: "done" };
    } catch (error) {
      if (error instanceof BudgetExceededError) return { status: "budget", error: error.message };
      return { status: "error", error: (error as Error).message };
    } finally {
      signal.removeEventListener("abort", stop);
      instance.setUnattended(null);
    }
  }

  private taskHost() {
    return {
      agentName: (agentId: string) => {
        const bridge = this.bridges.get(agentId);
        return bridge && !bridge.isInstance ? bridge.profile.name : null;
      },
      folder: (workspaceId: string, relative: string) => {
        const workspace = this.workspaces.get(workspaceId);
        if (!workspace) return null;
        try {
          const segments = workspaceRelativePath(relative || ".");
          if (!segments) return null;
          const dir = resolveInside(this.workspaces.root(workspaceId), segments);
          return fs.statSync(dir).isDirectory() ? { dir, workspaceName: workspace.name } : null;
        } catch {
          return null;
        }
      },
      run: (task: TaskProfile, prompt: string, signal: AbortSignal, cardId?: string) => this.runTask(task, prompt, signal, cardId),
      dropInstance: async (taskId: string) => {
        await Promise.all([this.dropTaskInstance(taskId, false), this.dropTaskInstance(taskId, true)]);
      },
      changed: () => this.scheduleRoster(),
      boardChanged: () => {
        this.boardChanged = true;
        this.scheduleRoster();
      },
      log: this.log,
    };
  }

  private async taskRequest(message: TaskRequest | BoardRequest): Promise<unknown> {
    switch (message.type) {
      case "create_task": {
        const { task, token } = this.tasks.create(message.task);
        return { taskId: task.id, ...(token ? { token } : {}) };
      }
      case "update_task":
        return this.tasks.update(message.taskId, message.task);
      case "delete_task":
        await this.tasks.delete(message.taskId);
        return {};
      case "run_task":
        this.tasks.runNow(message.taskId, message.cardId);
        return {};
      case "stop_task":
        this.tasks.stop(message.taskId);
        return {};
      case "task_runs":
        return { runs: this.tasks.runs(message.taskId) };
      case "regenerate_task_token":
        return { token: this.tasks.regenerateToken(message.taskId) };
      case "create_board_card":
        return { cardId: this.tasks.createBoardCard(message.card).id };
      case "review_board_card":
        this.tasks.reviewBoardCard(message.cardId);
        return {};
      case "board_card_runs":
        return { runs: this.tasks.boardCardRuns(message.cardId) };
    }
  }

  // -------------------------------------------------------------------------
  // Run reports
  // -------------------------------------------------------------------------

  /** The session file and run a report is about, and whose run it is. */
  private async reportSource(target: ReportTarget): Promise<{ file: string; selector: RunSelector; agent: { id: string; name: string }; task?: RunReportData["task"] }> {
    if ("taskId" in target) return this.taskReportSource(target.taskId, target.runId);
    const bridge = this.bridges.get(target.agentId);
    if (!bridge) throw new Error("这个 agent 已不存在。");
    const dir = bridge.sessionDirectory();
    let file: string | null | undefined = target.sessionId ? await findSession(dir, target.sessionId) : bridge.currentSessionFile;
    if (!file && !target.sessionId) {
      const [latest] = await listSessions(dir);
      file = latest ? await findSession(dir, latest.id) : null;
    }
    if (!file || !fs.existsSync(file)) throw new Error("这个会话还没有记录。");
    const agent = { id: bridge.baseAgentId, name: bridge.displayName };
    return { file, selector: target.entryId ? { entryId: target.entryId } : {}, agent };
  }

  /** A scheduled task's run: the conversation it ran in, from when it started. */
  private async taskReportSource(taskId: string, runIdValue: string): Promise<{ file: string; selector: RunSelector; agent: { id: string; name: string }; task?: RunReportData["task"] }> {
    const task = this.tasks.get(taskId);
    const run = this.tasks.run(taskId, runIdValue);
    if (!task || !run) throw new Error("这次运行已不存在。");
    if (!run.sessionId) throw new Error("这次运行没有留下对话记录。");
    const agentId = run.agentId ?? task.agentId;
    const dir = taskPaths(this.stateDir, task.id, agentId, run.cardId !== undefined).sessionDir!;
    const file = await findSession(dir, run.sessionId);
    if (!file) throw new Error("这次运行的对话记录已不存在。");
    const agent = this.bridges.get(agentId);
    return {
      file,
      selector: { after: run.startedAt - 2_000 },
      agent: { id: agentId, name: agent?.profile.name ?? agentId },
      task: { name: task.name, trigger: `${TRIGGER_KIND_TEXT[run.trigger]}${run.input ? ` · ${run.input}` : ""}` },
    };
  }

  private async report(target: ReportTarget, images: "url" | "data"): Promise<RunReportData> {
    const source = await this.reportSource(target);
    const data = await buildRunReport(source.file, source.selector, {
      agent: source.agent,
      images,
      toUrl: urlProjector((message) => this.media.projectMessage(message)),
      maxImages: images === "data" ? 60 : 200,
    });
    if (!data) throw new Error("找不到这一轮运行。");
    return source.task ? { ...data, task: source.task } : data;
  }

  private async reportRequest(message: ReportRequest): Promise<unknown> {
    switch (message.type) {
      case "run_report":
        return this.report(message.target, "url");
      case "export_run_report": {
        const data = await this.report(message.target, "data");
        const html = message.format === "html";
        const content = html ? renderReportHtml(data) : renderReportMarkdown(data);
        const stamp = new Date(data.startedAt || Date.now());
        const name = `运行报告-${data.agent.name.replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 40)}-${stamp.getFullYear()}${String(stamp.getMonth() + 1).padStart(2, "0")}${String(stamp.getDate()).padStart(2, "0")}-${String(stamp.getHours()).padStart(2, "0")}${String(stamp.getMinutes()).padStart(2, "0")}.${html ? "html" : "md"}`;
        return { name, mimeType: html ? "text/html" : "text/markdown", size: Buffer.byteLength(content), data: Buffer.from(content).toString("base64") };
      }
      case "share_run_report": {
        const data = await this.report(message.target, "data");
        return this.shares.create({ html: renderReportHtml(data), title: data.title, agentName: data.agent.name, days: message.days });
      }
      case "list_shares":
        return { shares: this.shares.list() };
      case "delete_share":
        this.shares.delete(message.id);
        return { shares: this.shares.list() };
    }
  }

  // -------------------------------------------------------------------------
  // Usage and budgets
  // -------------------------------------------------------------------------

  /** A model reply of an agent (or of its member, task or test instance) ended. */
  private recordUsage(agentId: string, source: UsageSource, usage: { provider: string; model: string; amount: UsageAmount }) {
    const agent = this.bridges.get(agentId);
    this.usage.record({
      agentId,
      agentName: agent && !agent.isInstance ? agent.profile.name : undefined,
      provider: usage.provider,
      model: usage.model,
      source,
      amount: usage.amount,
    });
  }

  /** What an agent has used today and this month, against its budget. */
  budgetStatus(agentId: string): BudgetStatus | null {
    const budget = this.bridges.get(agentId)?.profile.budget;
    if (!budget) return null;
    return { agentId, budget, ...this.usage.spent(agentId) };
  }

  /** What is left of an agent's budget for a run starting now. */
  private budgetCheck(agentId: string) {
    const status = this.budgetStatus(agentId);
    if (!status) return { exceeded: null, remainder: null };
    return { exceeded: budgetExceeded(status), remainder: budgetRemainder(status) };
  }

  /** The usage page: every bucket between two days, the agents' names and their budgets. */
  private usageReport(from: string, to: string): UsageReport {
    if (!isDay(from) || !isDay(to)) throw new Error("日期范围无效。");
    const { buckets, names } = this.usage.query(from, to);
    for (const bridge of this.agentBridges()) names.set(bridge.id, bridge.profile.name);
    const ids = new Set(buckets.map((bucket) => bucket.agentId));
    const budgets = this.agentBridges().flatMap((bridge) => {
      const status = this.budgetStatus(bridge.id);
      return status ? [status] : [];
    });
    for (const status of budgets) ids.add(status.agentId);
    return {
      from,
      to,
      buckets,
      agents: [...ids].map((id) => ({ id, name: names.get(id) ?? id })),
      budgets,
    };
  }

  // -------------------------------------------------------------------------
  // Agent tests
  // -------------------------------------------------------------------------

  /**
   * Test an agent (lib/agent/agent-test.ts) in a throwaway instance; every tab
   * sees the progress. One test per agent at a time.
   */
  private async testAgent(agentId: string, options: AgentTestOptions): Promise<AgentTestReport> {
    const bridge = this.bridges.get(agentId);
    if (!bridge || bridge.isInstance) throw new Error("这个 agent 已不存在。");
    if (this.tests.has(agentId)) throw new Error("这个 agent 正在测试中。");
    const profile = bridge.profile;
    const saved = readAgentSettings(agentPaths(this.stateDir, agentId).settingsFile).model;
    const current = bridge.snapshot().model;
    const model = current ? { provider: current.provider, id: current.id } : saved ?? null;
    const test = new AgentTest(this.testHost(), {
      profile,
      model,
      workspaces: this.launchWorkspaces(profile),
      knowledge: this.launchKnowledge(profile),
      options: { model: options.model === true },
    }, (report) => {
      this.testReports.set(agentId, report);
      this.broadcast({ type: "agent_test", agentId, report });
    });
    this.tests.set(agentId, test);
    this.log(`agent test of ${agentId} started${options.model ? " (with the model)" : ""}`);
    try {
      const report = await test.run();
      if (this.bridges.has(agentId)) writeTestReport(this.stateDir, report, this.log);
      return report;
    } finally {
      this.tests.delete(agentId);
      // A dedicated desktop the test started stops again unless the agent uses it.
      if (desktopMode(profile) === "dedicated" && !this.bridges.get(agentId)?.processAlive) {
        await stopDedicatedDesktop(agentId, this.stateDir).catch(() => {});
      }
    }
  }

  private testHost(): AgentTestHost {
    return {
      stateDir: this.stateDir,
      gateway: this.gateway,
      log: this.log,
      admit: (id) => this.admitNow(id),
      prepareDesktop: (profile) => this.prepareDesktop(profile),
      desktop: (id, request, signal) => this.desktopRequest(id, request, signal),
      releaseDesktop: (id) => this.releaseDesktop(id),
      skillExists: (name) => skillExists(this.stateDir, name),
      sandboxAvailable,
      recordUsage: (agentId, usage) => this.recordUsage(agentId, "test", usage),
      browser: (instanceId, request) => this.browserRequest(instanceId, request),
      browserGate: (agentId) => this.gates?.state(agentId),
      memory: this.memory,
      userProfile: this.userProfile,
      knowledge: {
        answer: (mounts, request) => answerKnowledgeTool(this.knowledge, mounts, request),
        check: (id) => {
          if (!this.knowledge.has(id)) return null;
          const report = validateBundle(this.knowledge.store.root(id));
          const index = this.knowledge.index(id);
          return { concepts: index.concepts.length, errors: report.errors, warnings: report.warnings, firstConcept: index.concepts[0]?.id };
        },
      },
    };
  }

  /** The desktop an agent works on: the shared one, its own (a member instance uses its agent's), or none. */
  private prepareDesktop(profile: AgentProfile, owner = profile.id) {
    switch (desktopMode(profile)) {
      case "none":
        return Promise.resolve(null);
      case "dedicated":
        return startDedicatedDesktop(owner, { stateDir: this.stateDir });
      default:
        return startDesktop({ stateDir: this.stateDir });
    }
  }

  async shutdown() {
    this.subs.dispose();
    if (this.rosterTimer) clearTimeout(this.rosterTimer);
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    for (const waiter of [...this.waiting.values()]) waiter.reject(new AdmitCancelled("服务器正在关闭。"));
    if (this.idleTimer) clearInterval(this.idleTimer);
    if (this.pressureTimer) clearInterval(this.pressureTimer);
    await Promise.all([...this.tests.values()].map((test) => test.cancel()));
    this.dreams.dispose();
    await Promise.all([...this.dreamBridges.values()].map((bridge) => bridge.shutdown()));
    this.tasks.dispose();
    this.lease.dispose();
    for (const lease of this.dedicatedLeases.values()) lease.dispose();
    this.windows.dispose();
    await Promise.all([...this.bridges.values()].map((bridge) => bridge.shutdown()));
    await this.gates?.shutdown();
    this.usage.flush();
    await this.gateway.stop();
  }
}

const TEST_REPORT_FILE = "test-report.json";

/** An agent's latest test report, if one was kept. */
function readTestReport(stateDir: string, agentId: string): AgentTestReport | null {
  try {
    const report = JSON.parse(fs.readFileSync(path.join(agentDir(stateDir, agentId), TEST_REPORT_FILE), "utf8")) as AgentTestReport;
    return report && report.agentId === agentId && Array.isArray(report.checks) ? report : null;
  } catch {
    return null;
  }
}

function writeTestReport(stateDir: string, report: AgentTestReport, log: (message: string) => void) {
  try {
    const dir = agentDir(stateDir, report.agentId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, TEST_REPORT_FILE), `${JSON.stringify(report, null, 2)}\n`);
  } catch (error) {
    log(`could not keep the test report of ${report.agentId}: ${(error as Error).message}`);
  }
}

/** CapyDesk's version (package.json), for CapySpark's User-Agent. */
function appVersion(): string {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8")).version;
    return typeof value === "string" ? value : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/** A path from the browser as git sees it: relative, "/"-separated, never leaving the workspace. */
function listPath(input: unknown): string {
  const segments = workspaceRelativePath(input);
  if (!segments?.length) throw new Error("路径无效。");
  return segments.join("/");
}

/** A spawn's budget as CapySpark sent it (what the chat's run has left); null without one. */
function budgetOf(value: unknown): RunBudget | null {
  if (!value || typeof value !== "object") return null;
  const { maxTokens, maxCost } = value as Record<string, unknown>;
  const budget: RunBudget = {};
  if (typeof maxTokens === "number" && Number.isFinite(maxTokens)) budget.maxTokens = maxTokens;
  if (typeof maxCost === "number" && Number.isFinite(maxCost)) budget.maxCost = maxCost;
  return budget.maxTokens === undefined && budget.maxCost === undefined ? null : budget;
}

/** Why a sub-session could not start, for the model. */
function spawnError(error: unknown): string {
  if (error instanceof CapacityError) return "No run slot is free on this machine for a sub-session now. Do the task yourself, or try again later.";
  if (error instanceof BudgetExceededError) return "The agent's budget is used up: no sub-session can start.";
  return `The sub-session could not start: ${(error as Error).message}`;
}
