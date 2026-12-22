/**
 * Messages exchanged between the browser and the agent bridge over the
 * `/agent` WebSocket. Client-safe: type-only imports from pi-ai.
 */
import type {
  ImageContent,
  TextContent,
  ThinkingContent,
  ToolCall,
  Usage,
} from "@earendil-works/pi-ai";
import type { AgentProfile, AgentProfileInput, DesktopMode } from "./agent-config";
import type { CustomProviderConfig, CustomProviderInput } from "./providers";
import type { BoundaryMode, WorkspaceSummary } from "../workspace/workspace-config";
import type { GroupInput, GroupMessage, GroupSummary } from "../group/group-config";
import type { LoginEvent, LoginPrompt } from "./capyspark-protocol";
import type { AgentTestOptions, AgentTestReport } from "./agent-test-shared";
import type { SudoChallenge } from "./sudo-shared";
import type { AudioContent } from "./audio";
import type { VoiceLanguage, VoiceSettings } from "./voice";
import type { TaskInput, TaskSummary } from "../tasks/task-config";
import type { BoardCard, BoardCardInput } from "../tasks/board-types";
import type { ConceptInput, KnowledgeSettings, KnowledgeSummary } from "../knowledge/knowledge-config";
import type { BrokenEntry, DreamReport, DreamState, MemoryEntry, MemoryEntryInput, MemoryStatus, SessionSummary } from "../memory/memory-config";
import type { ProfileBasics, ProfileEntryInput, ProfileKind, ProfileVisibility, UserProfileSummary } from "../profile/profile-config";

export const AGENT_WEBSOCKET_PATH = "/agent";

/**
 * How tool calls are approved before they run:
 * - `user`  — the user approves risky actions in the chat
 * - `agent` — a reviewer model call judges each risky action
 * - `auto`  — ordinary tools run without review
 * The sudo tool always requires a fresh device signature.
 */
export type ApprovalMode = "user" | "agent" | "auto";
export const APPROVAL_MODES: ApprovalMode[] = ["user", "agent", "auto"];

export type AgentStatus = "stopped" | "starting" | "idle" | "running" | "error";

export type ContentBlock = TextContent | ThinkingContent | (ImageContent & { url?: string }) | (AudioContent & { url?: string }) | ToolCall;

/** A transcript message as pi reports it (user, assistant, toolResult, custom, …). */
export interface ChatMessage {
  /** Stable session entry id, or a temporary id until the live message is persisted. */
  id?: string;
  role: string;
  content: string | ContentBlock[];
  timestamp?: number;
  // assistant
  stopReason?: string;
  errorMessage?: string;
  usage?: Usage;
  model?: string;
  // toolResult
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  details?: unknown;
  durationMs?: number;
  // custom
  customType?: string;
  display?: boolean;
}

export interface ToolRun {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  status: "running" | "done" | "error";
  /** Latest partial result while running, final result once finished. */
  result?: { content?: ContentBlock[]; details?: unknown };
  startedAt: number;
  durationMs?: number;
}

export interface ModelRef {
  provider: string;
  id: string;
  /** Whether the model accepts images (needed to see screenshots). */
  images?: boolean;
  /** Whether the model accepts recordings (lib/agent/audio.ts). */
  audio?: boolean;
}

export interface ReviewRecord {
  toolCallId: string;
  toolName: string;
  mode: ApprovalMode;
  decision: "allow" | "deny";
  reason?: string;
}

/** A pending question from the agent: an approval card (CapySpark's `permission` request). */
export interface UIRequest {
  id: string;
  method: "select";
  title: string;
  message?: string;
  options?: string[];
  /** The tool call it asks about. */
  approval?: {
    toolCallId: string;
    toolName: string;
    args: Record<string, unknown>;
    /** Long arguments were shortened (agent summaries); approve from the agent's chat instead. */
    truncated?: boolean;
    /** A one-use, host-issued sudo challenge. Only the enrolled browser can approve it. */
    sudo?: SudoChallenge;
  };
}

export interface AgentMeta {
  status: AgentStatus;
  error?: string;
  model: ModelRef | null;
  models: ModelRef[];
  approvalMode: ApprovalMode;
  queue: { steering: string[]; followUp: string[] };
  pendingRequests: UIRequest[];
  reviews: Record<string, ReviewRecord>;
  /** The user took over the desktop; the agent is paused. */
  userControl: boolean;
  /** Providers with a stored or environment API key. */
  configuredProviders: string[];
  /** Editable endpoint/model metadata; never includes credentials. */
  customProviders: CustomProviderConfig[];
  sessionId?: string;
  /** The open session's title (the user's, or its first message); null while it has none. */
  sessionTitle?: string | null;
  history?: { epoch: string; hasEarlier: boolean };
  notice?: { level: "info" | "warning" | "error"; message: string; at: number };
  /** The agent's configuration. */
  profile?: AgentProfile;
  /** Profile changes that take effect when the current run ends (CapySpark restarts then). */
  pendingRestart?: boolean;
  /** Tokens and cost of the current conversation (CapySpark's `get_session_stats`), updated after each run. */
  usage?: AgentUsage;
  /** The latest run's changes, recorded as version snapshots ("撤销这一轮的修改"). */
  lastRun?: { at: number; changes: { workspaceId: string; workspaceName: string; commit: string; files: string[] }[] };
}

export interface AgentUsage {
  tokens: number;
  cost: number;
  /** How full the model's context window is, in percent, when known. */
  contextPercent: number | null;
}

/** The step an agent is on (or just finished), small enough to send for every agent. */
export interface AgentStep {
  toolCallId: string;
  toolName: string;
  /** Tool arguments with long strings shortened. */
  args: Record<string, unknown>;
  status: ToolRun["status"];
  startedAt: number;
  durationMs?: number;
}

/** What the agent list shows for every agent, subscribed or not. */
export interface AgentSummary {
  id: string;
  name: string;
  description?: string;
  avatar: { emoji?: string; color: string };
  status: AgentStatus;
  error?: string;
  model: ModelRef | null;
  approvalMode: ApprovalMode;
  /** How it uses a desktop; `id` is the desktop it works on ("main" when shared, its own id when dedicated). */
  desktop: { mode: DesktopMode; id?: string };
  usage?: AgentUsage;
  /** The agent process is running (or starting) and holding memory. */
  running: boolean;
  pendingRestart: boolean;
  userControl: boolean;
  /** Open questions from this agent (approvals and dialogs), answerable without subscribing. */
  requests: UIRequest[];
  step: AgentStep | null;
  /** Its turn on the shared desktop: acting now, or its place in line (1 = next). */
  lease?: { holding: boolean; waiting?: number };
  /** A member instance: the agent `agentId` working in group `id`. */
  group?: { id: string; name: string; agentId: string };
  /** A task instance: the agent `agentId` running scheduled task `id`. */
  task?: { id: string; name: string; agentId: string };
  /**
   * A session instance: extra chat tab `index` (1–8) of the agent `agentId`; the agent's own tab has none.
   * A sub-session (index 9–39) also names the chat that started it (`parent`, an instance id) and its task's `title`.
   */
  tab?: { agentId: string; index: number; parent?: string; title?: string };
  /** The title of the conversation it has open, once it has one. */
  sessionTitle?: string;
  /** The workspaces it works with (the primary one first). */
  workspaces: { id: string; access: "read" | "write"; primary?: boolean }[];
  /** How strictly it is kept to its workspaces. */
  boundary: BoundaryMode;
  /** Its browser gate, when it uses browser-harness (lib/agent/browser-gates.ts). */
  browserGate?: BrowserGateState;
  /** The agent's dreams (lib/memory/dream.ts): one in progress, the next, the latest report. */
  dream?: DreamState;
}

/** An agent's browser gate as the server runs it (docs/browser-gate-design.md, "由 CapyDesk 管理"). */
export interface BrowserGateState {
  /** `failed`: it can't run as configured (the error says why) and isn't restarted until the agent's settings are saved again. */
  state: "starting" | "running" | "failed" | "stopped";
  error?: string;
  /** Its Chrome: not running, serving the agent, or open for the user to sign in to sites. */
  chrome: "off" | "agent" | "login";
  /** browser-harness (through `bh`) is connected. */
  client: boolean;
  /** The client's last request (ms since the epoch). */
  lastActivity: number | null;
  /** browser-harness and `bh` are installed (scripts/install-browser-gate.sh). */
  harnessInstalled: boolean;
}

/** An application window on a shared desktop, in desktop pixels, with the agents it belongs to. */
export interface DesktopWindowInfo {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  title: string;
  /** The agent whose terminal it is or who opened it. */
  owner?: string;
  /** The agent that acted on it in the last few seconds. */
  actor?: string;
  actedAt?: number;
}

/** A skill in the library, as listed for every tab. */
export interface SkillSummary {
  name: string;
  description: string;
  /** Files in the skill directory, SKILL.md included. */
  files: number;
  /** Ids of the agents that load it. */
  usedBy: string[];
}

/** What the skill editor edits. */
export interface SkillInput {
  name: string;
  description: string;
  /** SKILL.md without its frontmatter. */
  body: string;
}

export interface SkillDetail extends SkillInput {
  /** Other files of the skill (scripts, references, assets), relative paths. */
  files: string[];
}

export interface ResourceInfo {
  runningAgents: number;
  maxRunningAgents: number;
  /** Dedicated desktops in use, and how many this machine allows (0: none). */
  runningDesktops: number;
  maxDesktops: number;
  /** Agents' browsers (browser tools) running, and how many this machine allows. */
  runningBrowsers: number;
  maxBrowsers: number;
  /** Bytes available for new processes, when measurable. */
  availableMemory: number | null;
  totalMemory: number;
}

export interface TranscriptState {
  messages: ChatMessage[];
  /** Index in `messages` of the message currently streaming, if any. */
  openIndex: number | null;
  tools: Record<string, ToolRun>;
}

export interface AgentSnapshot extends AgentMeta {
  transcript: TranscriptState;
}

export interface HistoryPage {
  messages: ChatMessage[];
  reviews: Record<string, ReviewRecord>;
  olderCursor: string | null;
}

// --- browser -> server -------------------------------------------------------

/**
 * Commands for one agent. `agentId` picks the agent (default "main"); the
 * agent does not need to be subscribed, e.g. to answer an approval.
 */
export type AgentCommand = (
  | {
      type: "prompt";
      text: string;
      images?: ImageContent[];
      /** Recordings for a model that hears; their transcripts are in `text` (`withVoice`). */
      audio?: AudioContent[];
      behavior?: "steer" | "followUp";
    }
  | { type: "abort" }
  | { type: "restart" }
  | { type: "new_session" }
  | { type: "load_history"; requestId: string; epoch: string; cursor?: string }
  | { type: "set_model"; provider: string; id: string }
  | { type: "set_approval_mode"; mode: ApprovalMode }
  | { type: "set_api_key"; provider: string; key: string }
  | { type: "set_custom_provider"; config: CustomProviderInput }
  | {
      type: "ui_response";
      id: string;
      value?: string;
      sudoSignature?: string;
      confirmed?: boolean;
      cancelled?: boolean;
    }
) & { agentId?: string };

/** What one agent's bridge handles: its own commands plus the desktop take-over it takes part in. */
export type BridgeCommand = AgentCommand | { type: "take_over" } | { type: "hand_back"; note?: string };

export type ClientMessage =
  | AgentCommand
  /** Receive snapshots and live events for these agents (replaces the previous set). */
  | { type: "subscribe"; agentIds: string[] }
  | { type: "create_agent"; requestId: string; profile: AgentProfileInput }
  | { type: "update_agent"; agentId: string; profile: AgentProfileInput }
  | { type: "duplicate_agent"; requestId: string; agentId: string }
  /** `deleteWorkspace`: also delete the workspace created for the agent, if nothing else uses it. */
  | { type: "delete_agent"; agentId: string; deleteWorkspace?: boolean }
  /** Take over a desktop (default: the shared one): pauses every agent working on it. */
  | { type: "take_over"; desktopId?: string }
  | { type: "hand_back"; note?: string; desktopId?: string }
  /** Receive the windows of this desktop (null: stop). */
  | { type: "watch_desktop"; desktopId: string | null }
  /** Skill library requests; each gets a `reply` with the same requestId. */
  | { type: "get_skill"; requestId: string; name: string }
  | { type: "save_skill"; requestId: string; skill: SkillInput; previousName?: string }
  | { type: "delete_skill"; requestId: string; name: string }
  /** A .zip with one skill or a single SKILL.md, base64-encoded. */
  | { type: "upload_skill"; requestId: string; filename: string; data: string }
  /**
   * Test an agent (lib/agent/agent-test.ts): every tab gets `agent_test` with
   * the progress; this tab's `reply` carries the final AgentTestReport.
   */
  | { type: "test_agent"; requestId: string; agentId: string; options?: AgentTestOptions }
  | { type: "cancel_agent_test"; agentId: string }
  /** Model usage between two local days (YYYY-MM-DD, inclusive). Reply `UsageReport` (lib/usage/usage-config.ts). */
  | { type: "usage_report"; requestId: string; from: string; to: string }
  /**
   * An agent's browser gate (browser-harness): `login` opens its browser for the
   * user to sign in to sites (reply: where it shows, `{ display?, headless? }`),
   * `login_done` closes it again.
   */
  | { type: "browser_gate"; requestId: string; agentId: string; op: "login" | "login_done" }
  | SessionRequest
  | TabRequest
  | MemoryRequest
  | DreamRequest
  | ProfileRequest
  | ReportRequest
  | TaskRequest
  | BoardRequest
  | WorkspaceRequest
  | KnowledgeRequest
  | GroupClientMessage
  | ProviderClientMessage
  | McpClientMessage
  | VoiceClientMessage;

/** Voice input (lib/agent/voice.ts). Every request gets a `reply`; every tab gets `voice` when the settings change. */
export type VoiceClientMessage =
  /** Reply `{ settings: VoiceSettings, providers: VoiceProvider[] }`. */
  | { type: "get_voice"; requestId: string }
  /** Reply `{ settings }`. */
  | { type: "save_voice"; requestId: string; settings: VoiceSettings }
  /**
   * A recording (base64 WAV) for the model of the settings to write down.
   * Reply `{ text }`. `model` overrides the saved one (the settings' check).
   */
  | { type: "transcribe"; requestId: string; data: string; model?: { provider: string; id: string }; language?: VoiceLanguage };

/**
 * Model providers, through the model gateway (pi's ModelRuntime). Requests
 * with a requestId get a `reply`; a login's prompts and notices go to the tab
 * that started it.
 */
export type ProviderClientMessage =
  /** Reply `{ providers: ProviderInfo[] }`. */
  | { type: "list_providers"; requestId: string }
  /** Run the provider's own setup (`api_key`) or sign-in (`oauth`) flow; the reply comes when it is done. */
  | { type: "provider_login"; requestId: string; loginId: string; providerId: string; authType: "api_key" | "oauth" }
  | { type: "provider_login_answer"; loginId: string; promptId: string; value: string }
  | { type: "provider_login_cancel"; loginId: string }
  /** Remove the stored credential. Reply `{ providers }`. */
  | { type: "provider_logout"; requestId: string; providerId: string };

/**
 * MCP servers in CapySpark's mcp.json, through the model gateway. Every request gets
 * a `reply`. A sign-in's prompts and notices use the provider login messages
 * (`provider_login_prompt`, …, answered with `provider_login_answer` and
 * cancelled with `provider_login_cancel`): logins share one loginId space.
 */
export type McpClientMessage =
  /** Reply `McpServerList`. */
  | { type: "list_mcp_servers"; requestId: string }
  /**
   * Add or replace (`entry`) or remove (null) a server; other content of mcp.json
   * is kept. Values shown masked (`MCP_MASKED_VALUE`) keep what is stored. Reply `McpServerList`.
   */
  | { type: "save_mcp_server"; requestId: string; name: string; entry: Record<string, unknown> | null }
  /** OAuth sign-in to an HTTP server; the reply (`McpServerList`) comes when it is done. */
  | { type: "mcp_login"; requestId: string; loginId: string; server: string }
  /** Delete the stored OAuth credentials. Reply `McpServerList & { removed: boolean }`. */
  | { type: "mcp_logout"; requestId: string; server: string }
  /** Connect once and list the tools. Reply `McpTestResult`. */
  | { type: "test_mcp_server"; requestId: string; server: string };

/**
 * How an MCP server's tools reach the model (pi's `exposure`): `direct` like
 * built-in tools, `deferred` after `tool_search` finds them, `hidden` never.
 * pi's default `codemode` has no code mode in CapySpark and works as `deferred`.
 */
export type McpExposure = "direct" | "deferred" | "codemode" | "hidden";
/** Whether calls of an MCP tool go through the approval mode (`review`, the default) or never ask. */
export type McpApproval = "never" | "review";

/** Stored values the settings page does not get back (secrets in env, headers, oauth.clientSecret). */
export const MCP_MASKED_VALUE = "••••••";

/** An entry of CapySpark's mcp.json, as the settings page lists it (the model gateway's `mcp.list`). */
export interface McpServerInfo {
  name: string;
  /** null: the entry is invalid (see `error`). */
  transport: "stdio" | "http" | null;
  enabled: boolean;
  /** As configured; pi's default is `codemode`. */
  exposure: McpExposure;
  toolExposure?: Record<string, McpExposure>;
  approval: McpApproval;
  toolApproval?: Record<string, McpApproval>;
  description?: string;
  /** The command line, or the URL. */
  summary: string;
  /** The entry as written, with secret values masked; edit it and send it back with save_mcp_server. */
  entry: Record<string, unknown>;
  /** An HTTP server that signs in with OAuth (no Authorization header, no `auth.provider`). */
  oauth: boolean;
  /** OAuth credentials are stored for it. */
  signedIn: boolean;
  /** Uses the credentials of this model provider (`auth.provider`). */
  authProvider?: string;
  /** Why the entry is invalid. */
  error?: string;
}

export interface McpServerList {
  servers: McpServerInfo[];
  /** Problems with the file itself (not valid JSON, …). */
  errors: string[];
  /** Where mcp.json is. */
  path: string;
}

/** One connection attempt to a server from the settings page (`pi mcp list` for one server). */
export interface McpTestResult {
  ok: boolean;
  /** `undeclarable`: the model can't be given it, because providers reject its parameter names. */
  tools: { name: string; description?: string; exposure: McpExposure; approval: McpApproval; undeclarable?: boolean }[];
  resources: boolean;
  /** The first line of the server's instructions. */
  instructions?: string;
  error?: string;
  /** It needs an OAuth sign-in. */
  signIn?: boolean;
  /** A stdio server was tested in a throwaway sandbox (false without bubblewrap, and for HTTP servers). */
  sandboxed: boolean;
}

/** Agent Team groups. Requests with a requestId get a `reply`. */
export type GroupClientMessage =
  /**
   * `newMembers`: agents to create with the group (e.g. from a template);
   * `group.members` and `group.host` name them "+0", "+1", … Replies
   * `{ groupId, agentIds? }`. With replyMode "host" and several members the
   * host must be chosen.
   */
  | { type: "create_group"; requestId: string; group: GroupInput; newMembers?: AgentProfileInput[] }
  | { type: "update_group"; requestId: string; groupId: string; group: GroupInput }
  /** `deleteWorkspace`: also delete the group workspace if it was created with the group and nothing else uses it. */
  | { type: "delete_group"; requestId: string; groupId: string; deleteWorkspace?: boolean }
  /** Receive this group's messages (null: stop). */
  | { type: "subscribe_group"; groupId: string | null }
  /** The user posts to the group; "@名称" is resolved on the server. */
  | { type: "group_post"; groupId: string; text: string; images?: ImageContent[] }
  /** Stop every member's work in the group. */
  | { type: "group_stop"; groupId: string }
  /** "新话题": reset every member's group conversation; later messages only. */
  | { type: "group_new_topic"; requestId: string; groupId: string }
  /** Messages before `before` (a seq), for scrolling back. */
  | { type: "load_group_history"; requestId: string; groupId: string; before: number };

/** One conversation as the history list shows it. */
export interface SessionInfo {
  id: string;
  title: string;
  /** The title was given by the user (otherwise it is the first message). */
  named: boolean;
  createdAt: number;
  updatedAt: number;
  /** File size in bytes (screenshots make sessions large). */
  size: number;
}

export interface SessionMatch {
  sessionId: string;
  title: string;
  updatedAt: number;
  hits: { entryId: string; role: "user" | "assistant" | "custom"; snippet: string; at?: number }[];
}

/**
 * One agent's conversations (its session files; lib/agent/session-list.ts).
 * Each gets a `reply`: `list_sessions` → `{ sessions: SessionInfo[]; current: string | null; open: Record<session id, tab id> }`
 * (`open`: the sessions the agent's chat tabs have open), `search_sessions` → `{ matches: SessionMatch[] }`,
 * `open_session` → `{ tab?: string }` (the session is open in, or was opened in, that tab rather
 * than this one: in another tab already, or in a new one because this one is working),
 * the others `{}`. `agentId` may name a member, task or session instance too.
 */
export type SessionRequest =
  | { type: "list_sessions"; requestId: string; agentId: string }
  | { type: "search_sessions"; requestId: string; agentId: string; query: string }
  /** Continue that conversation here; while this tab works, in a new tab. */
  | { type: "open_session"; requestId: string; agentId: string; sessionId: string }
  /** The user's title for it ("" goes back to its first message). */
  | { type: "rename_session"; requestId: string; agentId: string; sessionId: string; title: string }
  /** Move it to the trash (not the open one). */
  | { type: "delete_session"; requestId: string; agentId: string; sessionId: string };

/**
 * An agent's chat tabs (parallel sessions; docs/multi-session-memory-design.md).
 * `open_tab` → `{ instanceId }`: a new tab (`c-<n>-<agent id>`), on a new
 * conversation or on `sessionId` (already open in a tab: that tab's id).
 * `close_tab` → `{}`: stops the tab; its conversation stays in the list.
 */
export type TabRequest =
  | { type: "open_tab"; requestId: string; agentId: string; sessionId?: string }
  | { type: "close_tab"; requestId: string; instanceId: string };

/**
 * An agent's memory, from the memory panel (lib/memory/, docs/multi-session-memory-design.md).
 * `agentId` may be one of its tabs or instances: the memory is the agent's. Replies:
 * `memory_list` → `MemoryOverview`; `memory_edit`, `memory_set_status`, `memory_pin`,
 * `memory_undo`, `memory_restore_version` → `{ entry: MemoryEntry | null }`;
 * `memory_history` → `{ versions: VersionInfo[] }`; `memory_read_version` → `{ text: string | null }`;
 * `memory_export` → `{ markdown: string }`; the others `{}`. Every change sends
 * `memory_changed` to every tab.
 */
export type MemoryRequest =
  | { type: "memory_list"; requestId: string; agentId: string }
  /** Add an entry (no `id`) or change one (`id` with the `revision` the panel shows). */
  | { type: "memory_edit"; requestId: string; agentId: string; id?: string; revision?: number; entry: MemoryEntryInput }
  /** Archive, restore, or confirm a pending entry. */
  | { type: "memory_set_status"; requestId: string; agentId: string; id: string; status: MemoryStatus; revision?: number }
  | { type: "memory_pin"; requestId: string; agentId: string; id: string; pinned: boolean }
  /** Delete an entry for good. */
  | { type: "memory_delete"; requestId: string; agentId: string; id: string }
  /** Undo the change `commit` made to entry `id` (a tool card's 撤销), if it is still at `revision`. */
  | { type: "memory_undo"; requestId: string; agentId: string; id: string; commit: string; revision: number }
  | { type: "memory_history"; requestId: string; agentId: string; id?: string }
  | { type: "memory_read_version"; requestId: string; agentId: string; id: string; commit: string }
  | { type: "memory_restore_version"; requestId: string; agentId: string; id: string; commit: string }
  | { type: "memory_export"; requestId: string; agentId: string }
  /** Delete every entry, summary and version of the agent's memory. */
  | { type: "memory_clear"; requestId: string; agentId: string };

export const MEMORY_REQUEST_TYPES = [
  "memory_list", "memory_edit", "memory_set_status", "memory_pin", "memory_delete", "memory_undo",
  "memory_history", "memory_read_version", "memory_restore_version", "memory_export", "memory_clear",
] as const satisfies readonly MemoryRequest["type"][];

/**
 * An agent's dreams (lib/memory/dream.ts, docs/multi-session-memory-design.md,
 * part 5), from the memory panel's 梦境 page. Replies: `dream_list` →
 * `DreamOverview`; `dream_now` → `{ started: true }` (the dream runs on; the
 * agent list shows it); `dream_undo` → `{ undone, conflicts }` (titles of
 * entries changed since, left as they are); the others `{}`. A change sends
 * `memory_changed`.
 */
export type DreamRequest =
  | { type: "dream_list"; requestId: string; agentId: string }
  | { type: "dream_now"; requestId: string; agentId: string }
  | { type: "dream_stop"; requestId: string; agentId: string }
  /** Undo a dream's changes: all of them, or those of the entries `ids`. */
  | { type: "dream_undo"; requestId: string; agentId: string; reportId: string; ids?: string[] }
  /** The user saw the report (the chat's banner goes away). */
  | { type: "dream_seen"; requestId: string; agentId: string; reportId: string };

export const DREAM_REQUEST_TYPES = ["dream_list", "dream_now", "dream_stop", "dream_undo", "dream_seen"] as const satisfies readonly DreamRequest["type"][];

export interface DreamOverview {
  /** Dreaming is on for the agent. */
  enabled: boolean;
  state?: DreamState;
  /** Newest first. */
  reports: DreamReport[];
}

/**
 * The user profile, from its settings page (lib/profile/, docs/multi-session-memory-design.md,
 * part 4). Replies: `profile_get` → `UserProfileOverview`; `profile_set_basics` →
 * `{ basics, revision }`; `profile_edit_entry`, `profile_accept`, `profile_merge` and
 * `memory_to_profile` → `{ entry: ProfileEntry }`; `profile_history` → `{ versions: VersionInfo[] }`;
 * `profile_read_version` → `{ text: string | null }`; `profile_export` → `{ markdown: string }`;
 * the others `{}`. Every change sends `user_profile` to every tab.
 */
export type ProfileRequest =
  | { type: "profile_get"; requestId: string }
  /** All the basic fields (an empty one is cleared), with the revision the page shows. */
  | { type: "profile_set_basics"; requestId: string; basics: ProfileBasics; revision: number }
  /** Add an entry (no `id`) or change one (`id` with the `revision` the page shows). */
  | { type: "profile_edit_entry"; requestId: string; id?: string; revision?: number; entry: ProfileEntryInput }
  | { type: "profile_delete_entry"; requestId: string; id: string; revision?: number }
  /** Accept a proposal as the user edited it; `revision`: of the entry it changes, as shown. */
  | { type: "profile_accept"; requestId: string; proposal: string; entry: ProfileEntryInput; revision?: number }
  /** Put a proposal into entry `into`, with the text the user wrote for it. */
  | { type: "profile_merge"; requestId: string; proposal: string; into: string; entry: ProfileEntryInput; revision: number }
  | { type: "profile_reject"; requestId: string; proposal: string }
  /** The versions of the profile, or of one file (`profile.json`, `entries/<id>.md`). */
  | { type: "profile_history"; requestId: string; file?: string }
  | { type: "profile_read_version"; requestId: string; file: string; commit: string }
  | { type: "profile_restore_version"; requestId: string; file: string; commit: string }
  | { type: "profile_export"; requestId: string }
  /**
   * Move an agent's memory entry into the profile: the user's own entry (no
   * confirmation); the memory entry is archived. `agentId` may be a tab or instance.
   */
  | {
      type: "memory_to_profile"; requestId: string; agentId: string; id: string; revision: number;
      kind: ProfileKind; visibility: ProfileVisibility;
    };

export const PROFILE_REQUEST_TYPES = [
  "profile_get", "profile_set_basics", "profile_edit_entry", "profile_delete_entry", "profile_accept", "profile_merge",
  "profile_reject", "profile_history", "profile_read_version", "profile_restore_version", "profile_export", "memory_to_profile",
] as const satisfies readonly ProfileRequest["type"][];

/** What the memory panel shows of an agent's memory. */
export interface MemoryOverview {
  enabled: boolean;
  entries: MemoryEntry[];
  broken: BrokenEntry[];
  summaries: SessionSummary[];
  /** How many active entries the agent's system prompt shows now (within its budget). */
  shown: number;
  /** Versions are kept (git is installed). */
  versions: boolean;
}

export const SESSION_REQUEST_TYPES = [
  "list_sessions", "search_sessions", "open_session", "rename_session", "delete_session",
] as const satisfies readonly SessionRequest["type"][];

/**
 * Which run a report is about: a run of an agent's conversation (the current
 * one unless `sessionId`; the run `entryId` belongs to, else the latest), or
 * a scheduled task's run.
 */
export type ReportTarget =
  | { agentId: string; sessionId?: string; entryId?: string }
  | { taskId: string; runId: string };

/** Run reports and their share links (lib/report/). Each gets a `reply`. */
export type ReportRequest =
  /** Reply `RunReportData` (lib/report/report-config.ts), images as `/agent-images/` URLs. */
  | { type: "run_report"; requestId: string; target: ReportTarget }
  /** Reply `{ name, mimeType, data }` (base64), like download_file. */
  | { type: "export_run_report"; requestId: string; target: ReportTarget; format: "html" | "markdown" }
  /** A read-only page at `/share/<id>` for `days` days. Reply `ShareInfo`. */
  | { type: "share_run_report"; requestId: string; target: ReportTarget; days: number }
  /** Reply `{ shares: ShareInfo[] }`. */
  | { type: "list_shares"; requestId: string }
  /** Reply `{ shares: ShareInfo[] }`. */
  | { type: "delete_share"; requestId: string; id: string };

export const REPORT_REQUEST_TYPES = [
  "run_report", "export_run_report", "share_run_report", "list_shares", "delete_share",
] as const satisfies readonly ReportRequest["type"][];

/** Scheduled tasks (lib/tasks/). Each gets a `reply`; every tab gets `tasks` when they change. */
export type TaskRequest =
  /** Reply `{ taskId, token? }`: a webhook task's token is shown only now. */
  | { type: "create_task"; requestId: string; task: TaskInput }
  /** Reply `{ token? }` (a task switched to a webhook gets one). */
  | { type: "update_task"; requestId: string; taskId: string; task: TaskInput }
  | { type: "delete_task"; requestId: string; taskId: string }
  /** Run it now (queued after a run in progress), optionally for a board card. */
  | { type: "run_task"; requestId: string; taskId: string; cardId?: string }
  /** Stop its run and drop the queued ones. */
  | { type: "stop_task"; requestId: string; taskId: string }
  /** Reply `{ runs: TaskRun[] }`, newest first. */
  | { type: "task_runs"; requestId: string; taskId: string }
  /** Reply `{ token }`; the old token stops working. */
  | { type: "regenerate_task_token"; requestId: string; taskId: string };

export const TASK_REQUEST_TYPES = [
  "create_task", "update_task", "delete_task", "run_task", "stop_task", "task_runs", "regenerate_task_token",
] as const satisfies readonly TaskRequest["type"][];

/** Board cards on the shared task board. Each gets a `reply`. */
export type BoardRequest =
  /** Reply `{ cardId }`. */
  | { type: "create_board_card"; requestId: string; card: BoardCardInput }
  | { type: "review_board_card"; requestId: string; cardId: string }
  /** Reply `{ runs: TaskRun[] }`, newest first. */
  | { type: "board_card_runs"; requestId: string; cardId: string };

/** Workspace and file panel requests; each gets a `reply` with the same requestId. */
export type WorkspaceRequest =
  | { type: "create_workspace"; requestId: string; name: string; description?: string }
  | { type: "attach_workspace"; requestId: string; path: string; name?: string; description?: string }
  /** `keepDays`: drop versions older than this (0: keep all); a change prunes right away. */
  | { type: "update_workspace"; requestId: string; workspaceId: string; name?: string; description?: string; snapshots?: boolean; keepDays?: number }
  | { type: "delete_workspace"; requestId: string; workspaceId: string }
  /** Directories under which folders can be attached (no path), or the subfolders of one. */
  | { type: "browse_roots"; requestId: string; path?: string }
  /** Paths are relative to the workspace root ("" is the root). */
  | { type: "list_dir"; requestId: string; workspaceId: string; path: string }
  | { type: "read_file"; requestId: string; workspaceId: string; path: string }
  /**
   * One file into folder `path`, base64-encoded. `unique` (chat attachments):
   * create the folder if needed and save under a free name instead of failing
   * on an existing file; the reply's `path` says where it went.
   */
  | { type: "upload_file"; requestId: string; workspaceId: string; path: string; name: string; data: string; overwrite?: boolean; unique?: boolean }
  /** A file's bytes for the browser to save (reply `{ name, mimeType, size, data }`, base64). */
  | { type: "download_file"; requestId: string; workspaceId: string; path: string }
  | { type: "make_dir"; requestId: string; workspaceId: string; path: string; name: string }
  | { type: "move_path"; requestId: string; workspaceId: string; from: string; to: string }
  | { type: "delete_path"; requestId: string; workspaceId: string; path: string }
  /** Version snapshots: of the workspace (no path) or one file, newest first. */
  | { type: "file_history"; requestId: string; workspaceId: string; path?: string }
  | { type: "read_version"; requestId: string; workspaceId: string; path: string; commit: string }
  | { type: "restore_file"; requestId: string; workspaceId: string; path: string; commit: string }
  /** Put the files a version (an agent's run) changed back as they were before it. */
  | { type: "undo_run"; requestId: string; workspaceId: string; commit: string }
  /** Before undoing: the version's files that were changed after it (reply `{ later: LaterChange[] }`). */
  | { type: "undo_check"; requestId: string; workspaceId: string; commit: string };

/** A file changed after a version: undoing the version would undo these changes too. */
export interface LaterChange {
  path: string;
  /** Who changed it ("你" for the user), newest first. */
  by: string[];
  at: number;
}

export const WORKSPACE_REQUEST_TYPES = [
  "create_workspace", "attach_workspace", "update_workspace", "delete_workspace", "browse_roots",
  "list_dir", "read_file", "upload_file", "download_file", "make_dir", "move_path", "delete_path",
  "file_history", "read_version", "restore_file", "undo_run", "undo_check",
] as const satisfies readonly WorkspaceRequest["type"][];

/**
 * Knowledge base requests (lib/knowledge/service.ts); each gets a `reply`
 * with the same requestId. Paths are bundle paths ("" is the root).
 */
export type KnowledgeRequest =
  | { type: "create_knowledge"; requestId: string; name: string; description?: string; license?: string; id?: string }
  | { type: "update_knowledge"; requestId: string; knowledgeId: string; name?: string; description?: string; license?: string; settings?: Partial<KnowledgeSettings> }
  /** Moves the base to the trash and takes it off every agent and group. */
  | { type: "delete_knowledge"; requestId: string; knowledgeId: string }
  /** An OKF bundle as a .zip (base64): a new knowledge base, or merged `into` one. Reply `{ info, written }`. */
  | { type: "import_knowledge"; requestId: string; filename: string; data: string; into?: string; name?: string; overwrite?: boolean; trustDeclared?: boolean }
  /** The whole bundle as a .zip: reply `{ name, mimeType, size, data }` (base64). */
  | { type: "export_knowledge"; requestId: string; knowledgeId: string }
  /** The user's OKF identity (`human:<id>`), which what they write is recorded under. */
  | { type: "set_knowledge_identity"; requestId: string; identity: string }
  /** Reply `{ info, counts, types, notConcepts, truncated }`. */
  | { type: "kb_overview"; requestId: string; knowledgeId: string }
  /** Reply a ValidationReport (lib/knowledge/validate.ts). */
  | { type: "kb_validate"; requestId: string; knowledgeId: string }
  /** A folder: its entries, concepts with their type, title, trust tier and status. */
  | { type: "kb_list_dir"; requestId: string; knowledgeId: string; path: string }
  /** One concept in detail (lib/knowledge/bundle.ts ConceptDetail), with its validation findings. */
  | { type: "kb_concept"; requestId: string; knowledgeId: string; path: string }
  /** A file's preview (text, image, document, PDF), as the file panel shows files. */
  | { type: "kb_read_file"; requestId: string; knowledgeId: string; path: string }
  /** A file's text for the source editor: reply `{ path, text, mtime }`. */
  | { type: "kb_read_source"; requestId: string; knowledgeId: string; path: string }
  /**
   * The concept form: `create` refuses an existing file; `previousPath` moves it (`leaveStub`: a deprecated concept
   * stays there); `verify`: "保存并确认", the user confirms what they saved.
   */
  | { type: "kb_save_concept"; requestId: string; knowledgeId: string; concept: ConceptInput; previousPath?: string; leaveStub?: boolean; create?: boolean; verify?: boolean }
  /** "确认无误": add the user's verification and record it in the ledger with the content hash. Reply `{ path, by, at }`. */
  | { type: "kb_verify"; requestId: string; knowledgeId: string; path: string }
  /** Set a concept's review date (`stale_after`); null removes it. */
  | { type: "kb_set_review"; requestId: string; knowledgeId: string; path: string; staleAfter: string | null }
  /** Run an Attested Computation (the user, from its page): reply a ComputeOutcome (lib/knowledge/compute.ts). */
  | { type: "kb_compute"; requestId: string; knowledgeId: string; path: string; params?: Record<string, unknown> }
  /** The bundle graph (§6.4): reply `{ nodes, edges }`, concepts and the links between them. */
  | { type: "kb_graph"; requestId: string; knowledgeId: string }
  /** Data sources computations can name as `source:<name>`: reply `{ sources, sandbox }`. */
  | { type: "kb_data_sources"; requestId: string }
  /** Add or replace a data source (an absolute path to a sqlite file), or remove it (`path` null). */
  | { type: "kb_set_data_source"; requestId: string; name: string; path: string | null }
  | { type: "kb_write_file"; requestId: string; knowledgeId: string; path: string; text: string }
  /** One file into folder `path` (base64). Documents become Reference concepts; `asReference`: plain Markdown and text too. */
  | { type: "kb_upload"; requestId: string; knowledgeId: string; path: string; name: string; data: string; asReference?: boolean }
  | { type: "kb_make_dir"; requestId: string; knowledgeId: string; path: string; name: string }
  | { type: "kb_move"; requestId: string; knowledgeId: string; from: string; to: string }
  | { type: "kb_delete_path"; requestId: string; knowledgeId: string; path: string }
  | { type: "kb_download"; requestId: string; knowledgeId: string; path: string }
  /** Versions of the base (no path) or of one file, newest first. */
  | { type: "kb_history"; requestId: string; knowledgeId: string; path?: string }
  | { type: "kb_read_version"; requestId: string; knowledgeId: string; path: string; commit: string }
  | { type: "kb_restore"; requestId: string; knowledgeId: string; path: string; commit: string };

export const KNOWLEDGE_REQUEST_TYPES = [
  "create_knowledge", "update_knowledge", "delete_knowledge", "import_knowledge", "export_knowledge", "set_knowledge_identity",
  "kb_overview", "kb_validate", "kb_list_dir", "kb_concept", "kb_read_file", "kb_read_source", "kb_save_concept", "kb_verify", "kb_set_review", "kb_compute", "kb_graph", "kb_data_sources", "kb_set_data_source", "kb_write_file",
  "kb_upload", "kb_make_dir", "kb_move", "kb_delete_path", "kb_download", "kb_history", "kb_read_version", "kb_restore",
] as const satisfies readonly KnowledgeRequest["type"][];

// --- server -> browser -------------------------------------------------------

/** Messages about one agent; `agentId` says which (added by the agent registry). */
export type AgentServerMessage = (
  | { type: "snapshot"; snapshot: AgentSnapshot }
  | { type: "event"; event: AgentEvent }
  | { type: "meta"; meta: Partial<AgentMeta> }
  | { type: "history_page"; requestId: string; epoch: string; page: HistoryPage }
  | { type: "history_error"; requestId: string; epoch: string; message: string }
) & { agentId?: string };

export type ServerMessage =
  | AgentServerMessage
  | { type: "error"; message: string; agentId?: string }
  /** Every agent's summary, sent on connect and whenever one changes. */
  | { type: "agents"; agents: AgentSummary[]; resources: ResourceInfo }
  /** Reply to create_agent / duplicate_agent from this tab. */
  | { type: "agent_created"; requestId: string; agentId: string }
  /** The windows of a watched desktop, whenever they change. */
  | { type: "desktop_windows"; desktopId: string; windows: DesktopWindowInfo[] }
  /** The skill library, sent on connect and whenever it changes. */
  | { type: "skills"; skills: SkillSummary[] }
  /** Every workspace, sent on connect and whenever one changes. */
  | { type: "workspaces"; workspaces: WorkspaceSummary[]; sandbox: boolean; versions: boolean }
  /** Voice input settings: on connect and when they change. */
  | { type: "voice"; settings: VoiceSettings }
  /** Files changed in a workspace (by an agent or in a file panel), so open file panels refresh. */
  | { type: "files_changed"; workspaceId: string; paths: string[] }
  /** Every knowledge base, sent on connect and whenever one changes; `identity`: the user's OKF identity (null: not set). */
  | { type: "knowledge"; bases: KnowledgeSummary[]; identity: string | null; versions: boolean }
  /** Files changed in a knowledge base, so open knowledge pages refresh. */
  | { type: "knowledge_changed"; knowledgeId: string; paths: string[] }
  /** An agent's memory changed (by the agent, the user or a dream), so open memory panels refresh. */
  | { type: "memory_changed"; agentId: string }
  /** The user profile changed (an edit, a proposal): on connect and after every change. */
  | { type: "user_profile"; summary: UserProfileSummary }
  /** Every group's summary, sent on connect and whenever one changes. */
  | { type: "groups"; groups: GroupSummary[] }
  /** Every scheduled task's summary, sent on connect and whenever one changes. */
  | { type: "tasks"; tasks: TaskSummary[] }
  /** The task board, sent on connect and whenever a card changes. */
  | { type: "board_cards"; cards: BoardCard[] }
  /** The latest messages of the group this tab opened. */
  | { type: "group_snapshot"; groupId: string; messages: GroupMessage[]; hasEarlier: boolean }
  /** A new message in the group this tab opened. */
  | { type: "group_message"; groupId: string; message: GroupMessage }
  /** A provider login asks something (answer with provider_login_answer). */
  | { type: "provider_login_prompt"; loginId: string; promptId: string; prompt: LoginPrompt }
  /** A provider login's question is no longer needed (answered another way). */
  | { type: "provider_login_prompt_closed"; loginId: string; promptId: string }
  /** A provider login tells the user something (a link to open, a device code, progress). */
  | { type: "provider_login_event"; loginId: string; event: LoginEvent }
  /** An agent's latest test report, while it runs and when it is done (null: removed with the agent). */
  | { type: "agent_test"; agentId: string; report: AgentTestReport | null }
  /** Answer to a request with a requestId (skill requests): `error`, or the result in `data`. */
  | { type: "reply"; requestId: string; error?: string; data?: unknown };

/**
 * The subset of pi's JSON session events the UI consumes. Kept structural so
 * the browser bundle doesn't depend on pi's internal types. Other event types
 * may arrive at runtime and are ignored by the transcript reducer.
 */
export type AgentEvent =
  | { type: "agent_start" }
  | { type: "agent_end" }
  | { type: "agent_settled"; aborted: boolean }
  | { type: "turn_start" }
  | { type: "turn_end" }
  | { type: "message_start"; message: ChatMessage }
  | { type: "message_update"; assistantMessageEvent: AssistantStreamEvent }
  | { type: "message_end"; message: ChatMessage }
  | { type: "tool_execution_start"; toolCallId: string; toolName: string; args: Record<string, unknown> }
  | {
      type: "tool_execution_update";
      toolCallId: string;
      toolName: string;
      args: Record<string, unknown>;
      partialResult: ToolRun["result"];
    }
  | {
      type: "tool_execution_end";
      toolCallId: string;
      toolName: string;
      result: ToolRun["result"];
      isError: boolean;
      durationMs?: number;
    }
  | { type: "queue_update"; steering: string[]; followUp: string[] };

export type AssistantStreamEvent =
  | { type: "text_start"; contentIndex: number }
  | { type: "text_delta"; contentIndex: number; delta: string }
  | { type: "text_end"; contentIndex: number; content: string }
  | { type: "thinking_start"; contentIndex: number }
  | { type: "thinking_delta"; contentIndex: number; delta: string }
  | { type: "thinking_end"; contentIndex: number; content: string }
  | { type: "toolcall_start"; contentIndex: number; id: string; toolName: string }
  | { type: "toolcall_delta"; contentIndex: number; delta: string }
  | { type: "toolcall_end"; contentIndex: number; toolCall: ToolCall };
