/**
 * The protocol between the anywhere server and an agent process, whichever
 * engine runs it (docs/agent-runtime-design.md, "协议"):
 *
 *   - Igor (igor/worker.ts) speaks it natively: JSONL on stdio, commands with
 *     the names and fields pi's RPC mode uses, pi's event shapes, plus typed
 *     requests from the agent to the server (`host_request`).
 *   - pi is adapted to it by lib/agent/pi-process.ts, which turns pi's
 *     extension dialogs (the title-prefix channel) into the same requests.
 *
 * Client-safe and dependency-free: type-only imports.
 */
import type { ImageContent, Usage } from "@earendil-works/pi-ai";

import type { DesktopMode, ThinkingLevel, ToolSelection } from "./agent-config";
import type { ServerReply, ServerRequest } from "./approval-shared";
import type { BoundaryMode, LaunchWorkspace } from "../workspace/workspace-config";

export const IGOR_PROTOCOL = 1;

/** The engines an agent can run on. */
export type AgentEngine = "pi" | "igor";
export const AGENT_ENGINES: AgentEngine[] = ["pi", "igor"];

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
    }
  /** The shared desktop, file activity or group context (answered by the registry, never shown). */
  | { kind: "server"; request: ServerRequest }
  /** A generic dialog (pi's extensions only); shown as is. */
  | {
      kind: "dialog";
      method: "select" | "confirm" | "input" | "editor";
      title: string;
      message?: string;
      options?: string[];
      placeholder?: string;
      timeout?: number;
    };

export type HostReply =
  | { choice: PermissionChoice }
  | { server: ServerReply }
  | { value?: string; confirmed?: boolean }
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

// --- Igor's configuration -------------------------------------------------------

export interface IgorConfig {
  protocol: typeof IGOR_PROTOCOL;
  agent: { id: string; name: string; groupId?: string };
  /** The model gateway (igor/gateway.ts); the token only travels over stdin. */
  gateway: { socket: string; token: string };
  paths: {
    stateDir: string;
    /** Igor's directory: the former pi directory (auth.json, models.json, settings.json, AGENTS.md, skills/, mcp.json). */
    igorDir: string;
    /** Where this agent's sessions are. */
    sessionDir: string;
    /** Approval mode, read on every tool call. */
    settingsFile: string;
    /** Agent Terminal job files. */
    terminalDir: string;
    /** agent/terminal-runner.sh */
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
  /** Skill directories to load (the library's chosen ones), and whether installed skills load too. */
  skills: { dirs: string[]; installed: boolean };
  contextFiles: boolean;
  /** MCP servers to use (names in mcp.json); undefined: every enabled one. */
  mcp: { servers?: string[] };
  limits: { maxTurnsPerRun?: number };
}

/** Fields `configure` may change while Igor runs; they apply from the next turn. */
export type IgorConfigPatch = Partial<
  Pick<IgorConfig, "model" | "thinking" | "instructions" | "tools" | "skills" | "contextFiles" | "mcp" | "limits">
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
