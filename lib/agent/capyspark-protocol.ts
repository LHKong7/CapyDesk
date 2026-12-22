/**
 * The protocol between the CapyDesk server and a CapySpark process
 * (capyspark/worker.ts; docs/agent-runtime-design.md, "协议"): JSONL on stdio,
 * commands with the names and fields pi's RPC mode used, pi's event shapes,
 * plus typed requests from the agent to the server (`host_request`).
 *
 * Client-safe and dependency-free: type-only imports.
 */
import type { ImageContent, Usage } from "@earendil-works/pi-ai";

import type { DesktopMode, ThinkingLevel, ToolSelection } from "./agent-config";
import type { ServerReply, ServerRequest } from "./approval-shared";
import type { BoundaryMode, LaunchWorkspace } from "../workspace/workspace-config";
import type { LaunchKnowledge } from "../knowledge/knowledge-config";

export const CAPYSPARK_PROTOCOL = 1;

/**
 * The agent test's scripted model (capyspark/script-model.ts): it replays the
 * `PLAN: [...]` of the latest user message. Only a CapySpark process started
 * with `selfTest` has it.
 */
export const SELF_TEST_MODEL = { provider: "capydesk-test", id: "script" } as const;

// --- requests from the agent to the server ------------------------------------

/** How the user may answer a permission request. */
export type PermissionChoice = "allow" | "allow_session" | "deny";

/** Why a tool call needs the user's permission. */
export type PermissionReason = "approval" | "boundary" | "app";

export type HostRequest =
  /** A tool call needs the user's decision; shown as an approval card. */
  | {
      kind: "permission";
      toolCallId: string;
      toolName: string;
      args: Record<string, unknown>;
      reason: PermissionReason;
      title: string;
      choices: PermissionChoice[];
      /** The buttons' text, when not the usual 允许 / 本次会话都允许「工具」 / 拒绝. */
      labels?: Partial<Record<PermissionChoice, string>>;
    }
  /** Propose a root command. The server asks the user before running it. */
  | { kind: "sudo"; toolCallId: string; command: string; reason: string }
  /** The shared desktop, file activity or group context (answered by the registry, never shown). */
  | { kind: "server"; request: ServerRequest };

export type HostReply =
  | { choice: PermissionChoice }
  /** A null decision means the connection ended after submission, before the result arrived. */
  | { sudo: { approved: boolean | null; output: string; exitCode: number | null } }
  | { server: ServerReply }
  /** The request was withdrawn or the user dismissed it. */
  | { cancelled: true };

export interface HostRequestRecord {
  id: string;
  request: HostRequest;
}

// --- what a run reports when it settles ---------------------------------------

export type RunStopReason = "stop" | "aborted" | "error" | "max_turns" | "budget";

export interface RunReport {
  sessionId: string;
  turns: number;
  /** Usage of every model reply in the run, retried and aborted ones included. */
  usage: Usage;
  /** Text of the last assistant reply, if it had any. */
  lastAssistantText: string | null;
  stopReason: RunStopReason;
  errorMessage?: string;
}

/** Limits for one run (`prompt.budget`); the run ends after the turn that reaches one. */
export interface RunBudget {
  maxTokens?: number;
  maxCost?: number;
}

// --- CapySpark's configuration -------------------------------------------------------

export interface CapySparkConfig {
  protocol: typeof CAPYSPARK_PROTOCOL;
  agent: { id: string; name: string; groupId?: string };
  /** The model gateway (capyspark/gateway.ts); the token only travels over stdin. */
  gateway: { socket: string; token: string };
  paths: {
    stateDir: string;
    /** CapySpark's directory: the former pi directory (auth.json, models.json, settings.json, AGENTS.md, skills/, mcp.json). */
    capySparkDir: string;
    /** Where this agent's sessions are. */
    sessionDir: string;
    /** Approval mode, read on every tool call. */
    settingsFile: string;
    /** Agent Terminal job files. */
    terminalDir: string;
    /** capyspark/terminal-runner.sh */
    terminalRunner: string;
    tmuxSocket: string;
    /** The agent's own scratch directories (the sandbox's /tmp and, in strict mode, HOME). */
    tmp: string;
    home: string;
  };
  /** `open`: reopen `file` (a restart); `continue`: the newest session in sessionDir; `new`: start one. */
  session: { mode: "continue" | "open" | "new"; file?: string };
  cwd: string;
  workspaces: LaunchWorkspace[];
  boundary: { mode: BoundaryMode; allowedApps: string[]; sandbox: boolean };
  desktop: { mode: DesktopMode; display?: string; terminalTitle: string };
  model?: { provider: string; id: string };
  thinking?: ThinkingLevel;
  instructions?: { mode: "append" | "replace"; text: string };
  tools?: ToolSelection;
  /** The dedicated, manually approved sudo tool. */
  sudo?: boolean;
  /** Skill directories to load (the library's chosen ones), and whether installed skills load too. */
  skills: { dirs: string[]; installed: boolean };
  contextFiles: boolean;
  /** MCP servers to use (names in mcp.json); undefined: every enabled one. */
  mcp: { servers?: string[] };
  /** Knowledge bases mounted on the agent (its own and its group's), read with the knowledge tools. */
  knowledge?: LaunchKnowledge[];
  /** `harness`: no browser tools (the agent uses browser-harness through `bh`, with the built-in skill). */
  browser?: { mode: "harness" };
  limits: { maxTurnsPerRun?: number };
  /** An agent test's process (lib/agent/agent-test.ts): it also offers the scripted model SELF_TEST_MODEL. */
  selfTest?: boolean;
  /**
   * The agent has other chat tabs open (capyspark/modules/sessions.ts): ask the server
   * about them as each run starts. Changed with `configure` as tabs open and close.
   */
  parallelSessions?: boolean;
  /**
   * The agent's memory (capyspark/modules/memory.ts): its sections and tools,
   * asked from the server. `writable`: memory_save and memory_forget too (not
   * in a group or a scheduled task, which only read it). `dream`: the dream
   * instance's tidying run (lib/memory/dream.ts): memory_save cites the
   * conversations it comes from, at most `changes` changes a run, and
   * dream_suggest (capyspark/modules/dream.ts).
   */
  memory?: { writable: boolean; dream?: { changes: number } };
  /**
   * What the agent sees of the user profile (capyspark/modules/profile.ts):
   * `full` or `basic`; undefined (access `off`) gives no section and no tools.
   */
  userProfile?: "full" | "basic";
  /**
   * The agent may start sub-sessions (capyspark/modules/subsessions.ts):
   * session_spawn and session_wait, answered by the server.
   */
  subSessions?: boolean;
  /**
   * This process is a sub-session: a chat started it for one task (`parent`:
   * that chat's instance id, `parentLabel` how it is named), and its answer
   * goes back there. It starts none itself.
   */
  subSession?: { parent: string; parentLabel: string; title: string };
}

/** What `get_capabilities` reports: the tools the model is given and the skills it can load. */
export interface CapySparkCapabilities {
  tools: { name: string; label?: string }[];
  skills: { name: string; description: string }[];
  /** Problems loading skills (a missing description, a name clash, …). */
  skillWarnings: string[];
  model: { provider: string; id: string; input: string[] } | null;
}

/** Fields `configure` may change while CapySpark runs; they apply from the next turn. */
export type CapySparkConfigPatch = Partial<
  Pick<CapySparkConfig, "model" | "thinking" | "instructions" | "tools" | "skills" | "contextFiles" | "mcp" | "limits" | "parallelSessions">
>;

/** A message `inject` adds to the conversation (group messages). */
export interface InjectedMessage {
  customType: string;
  content: string | (ImageContent | { type: "text"; text: string })[];
  display: boolean;
  details?: unknown;
}

/**
 * How injected messages are delivered, as pi's `sendMessage` does it:
 * `context` — idle: stored at once; working: steered in before the next model call.
 * `followUp` — idle: starts a run; working: handled after the current run.
 */
export type InjectDelivery = "context" | "followUp";

// --- providers and logins (the model gateway, shown on the settings page) -------

/** A model provider as the settings page lists it (from pi's ModelRuntime in the model gateway). */
export interface ProviderInfo {
  id: string;
  name: string;
  /** API-key auth: its name, and whether it has a setup flow of its own (prompts for extra fields such as a region). */
  apiKey: { name: string; setup: boolean } | null;
  /** Subscription sign-in, when the provider offers it. */
  oauth: { name: string } | null;
  configured: boolean;
  /** Where the credential comes from: "stored", "environment", "models_json_key", … */
  source: string | null;
  /** Signed in with OAuth (a subscription) rather than a key. */
  oauthActive: boolean;
  /** Chat models it offers. */
  models: number;
}

/** A question a provider's setup or sign-in flow asks (pi-ai's AuthPrompt). */
export type LoginPrompt =
  | { type: "text" | "secret" | "manual_code"; message: string; placeholder?: string }
  | { type: "select"; message: string; options: { id: string; label: string; description?: string }[] };

/** What a setup or sign-in flow tells the user along the way (pi-ai's AuthEvent). */
export type LoginEvent =
  | { type: "info"; message: string; links?: { url: string; label?: string }[] }
  | { type: "auth_url"; url: string; instructions?: string }
  | { type: "device_code"; userCode: string; verificationUri: string; expiresInSeconds?: number }
  | { type: "progress"; message: string };
