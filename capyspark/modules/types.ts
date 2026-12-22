/**
 * CapySpark's modules (docs/agent-runtime-design.md, "模块"): what pi did with
 * CapyDesk's extension — the permission pipeline, the Agent Terminal echo,
 * desktop tools, workspaces, groups, MCP — compiled in, with only the hooks
 * they use. A module that throws in `beforeToolCall` blocks the call.
 */
import type { HostReply, HostRequest, CapySparkConfig, CapySparkConfigPatch, RunBudget } from "../../lib/agent/capyspark-protocol";
import type { ServerReply, ServerRequest } from "../../lib/agent/approval-shared";
import type { LoopEvent, ToolCallInfo } from "../loop";
import type { AgentMessage } from "../messages";
import type { ToolDef, ToolResult } from "../tools/types";

/** Requests from CapySpark to the CapyDesk server. */
export interface HostClient {
  request(request: HostRequest, signal?: AbortSignal): Promise<HostReply>;
  /** A server request (desktop lease, file activity, group context); `fallback` when no server answers. */
  server<T extends ServerReply>(request: ServerRequest, fallback: T, signal?: AbortSignal): Promise<T>;
}

/** What modules may use of the session. */
export interface ModuleSession {
  readonly id: string;
  /** The conversation the model sees. */
  readonly messages: readonly AgentMessage[];
  /** Record an app entry (e.g. an approval decision); announced as `entry_appended`. */
  appendCustomEntry(customType: string, data: unknown): void;
  /** Ask the current model once, outside the conversation (the reviewer). */
  complete(request: { systemPrompt: string; prompt: string; maxTokens?: number; signal?: AbortSignal }): Promise<string>;
  /** The current model's context window in tokens, when there is a model. */
  readonly contextWindow?: number;
  /** Tell the user something (a chat notice). */
  notify(level: "info" | "warning" | "error", message: string): void;
  /** The current run's budget and what it used so far (sub-sessions' work included); null between runs. */
  runBudget?(): { budget: RunBudget | null; used: { tokens: number; cost: number } } | null;
  /** Work done for the current run elsewhere (a sub-session's): it counts toward the run's budget. */
  addRunUsage?(tokens: number, cost: number): void;
}

export interface ModuleContext {
  config: CapySparkConfig;
  host: HostClient;
  session: ModuleSession;
  log(message: string): void;
  /** Requests to the model gateway other than model calls (mcp.config, mcp.authorize). */
  gateway?: { request<T>(record: { type: string; [key: string]: unknown }): Promise<T> };
}

export interface CapySparkModule {
  name: string;
  /** Tools this module provides; asked before every model request (MCP's change). */
  tools?(): ToolDef[];
  /** System prompt sections; asked when a run starts. */
  promptSections?(): Promise<Record<string, string | null>> | Record<string, string | null>;
  beforeRun?(): Promise<void> | void;
  beforeToolCall?(call: ToolCallInfo, signal: AbortSignal): Promise<{ block: true; reason: string; terminate?: boolean } | undefined>;
  afterToolCall?(call: ToolCallInfo, result: ToolResult, isError: boolean): Promise<(Partial<ToolResult> & { isError?: boolean }) | undefined>;
  /** A new session started (or the first one opened). */
  onSessionStart?(): void;
  /** `configure` changed these fields (`context.config` keeps the values the process started with). */
  onConfigure?(patch: CapySparkConfigPatch): void;
  onEvent?(event: LoopEvent): void;
  dispose?(): Promise<void> | void;
}

export type ModuleFactory = (context: ModuleContext) => CapySparkModule | null;
