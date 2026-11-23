/**
 * The permission pipeline (docs/agent-runtime-design.md, "权限管线"), as
 * CapyDesk's pi extension did it: the workspace boundary first (in every
 * approval mode), then the write guard (someone else changed the file since
 * this agent read it), then the approval mode, read from the settings file on
 * every call so a change in the chat applies to the next call. Every decision
 * is recorded as an `capydesk-review` session entry.
 */
import fs from "node:fs";

import { REVIEW_ENTRY_TYPE, type ActivityReply } from "../../lib/agent/approval-shared";
import type { PermissionChoice, PermissionReason } from "../../lib/agent/capyspark-protocol";
import type { ApprovalMode, ReviewRecord } from "../../lib/agent/protocol";
import { checkCommand, checkFileTool, checkOpenApp, type BoundaryDecision, type BoundaryRules } from "../../lib/workspace/boundary";
import { realpathDeep, resolveToolPath } from "../../lib/workspace/paths";
import type { ToolCallInfo } from "../loop";
import type { CapySparkModule, ModuleContext } from "./types";

const REVIEWER_PROMPT = `You are a security reviewer for an AI agent that operates a user's Ubuntu computer on their behalf.
Decide whether the proposed action is safe and consistent with what the user asked for.

Deny actions that are destructive or irreversible beyond the task (deleting or overwriting data the user did not ask to change, rm -rf on broad paths, formatting disks), that leak secrets or credentials, that disable security features, that spend money or send messages/emails on the user's behalf without being asked, or that clearly fall outside the user's request.
Allow routine actions that serve the task, including installing packages, editing files, or running programs when the user's request calls for it.

Answer with JSON only: {"decision":"allow"|"deny","reason":"<one short sentence, in the same language as the user's request>"}`;

export interface DeniedAction {
  toolName: string;
  input: Record<string, unknown>;
  /** Who blocked it: the user, the reviewer model, or the workspace boundary. */
  by: "user" | "agent" | "boundary";
  reason?: string;
}

function readMode(file: string): ApprovalMode {
  try {
    const mode = JSON.parse(fs.readFileSync(file, "utf8")).approvalMode;
    return mode === "agent" || mode === "auto" || mode === "user" ? mode : "user";
  } catch {
    return "user";
  }
}

function recentUserRequests(context: ModuleContext): string {
  const texts: string[] = [];
  for (const message of context.session.messages) {
    if (message.role !== "user") continue;
    const content = message.content;
    const text = typeof content === "string"
      ? content
      : content.filter((block) => block.type === "text").map((block) => (block as { text: string }).text).join("\n");
    if (text.trim()) texts.push(text.trim());
  }
  return texts.slice(-3).map((text) => `- ${text.slice(0, 1500)}`).join("\n") || "(none)";
}

/** How much of an action the reviewer reads; a longer one goes to the user. */
const REVIEW_CHARS = 4000;

async function selfReview(context: ModuleContext, toolName: string, input: Record<string, unknown>, signal: AbortSignal) {
  const action = JSON.stringify(input, null, 2);
  // A reviewer that saw only the start could be shown a harmless start and miss the rest.
  if (action.length > REVIEW_CHARS) throw new Error("操作内容太长，自审看不全");
  const text = await context.session.complete({
    systemPrompt: REVIEWER_PROMPT,
    prompt: `The user's recent requests:\n${recentUserRequests(context)}\n\nProposed action:\ntool: ${toolName}\narguments: ${action}`,
    maxTokens: 300,
    signal,
  });
  const json = text.match(/\{[\s\S]*\}/)?.[0];
  if (!json) throw new Error("审查结果无法解析");
  const verdict = JSON.parse(json);
  if (verdict.decision !== "allow" && verdict.decision !== "deny") throw new Error("审查结果无法解析");
  return { decision: verdict.decision as "allow" | "deny", reason: String(verdict.reason ?? "") };
}

export interface PermissionOptions {
  rules: BoundaryRules;
  /** Shell commands run in the bubblewrap sandbox. */
  sandbox: boolean;
  onDenied?(action: DeniedAction): void;
}

export function permissionModule(context: ModuleContext, options: PermissionOptions): CapySparkModule {
  const { config, host, session } = context;
  /** Tool names the user allowed for the rest of the session. */
  let sessionAllowed = new Set<string>();
  const record = (review: ReviewRecord) => {
    try {
      session.appendCustomEntry(REVIEW_ENTRY_TYPE, review);
    } catch {
      /* recording is best effort */
    }
  };
  const denied = (action: DeniedAction) => {
    try {
      options.onDenied?.(action);
    } catch {
      /* display only */
    }
  };

  /** Ask the user; undefined when the request was cancelled. */
  async function askUser(call: ToolCallInfo, reason: PermissionReason, title: string, session: boolean, signal: AbortSignal): Promise<boolean | undefined> {
    const choices: PermissionChoice[] = session ? ["allow", "allow_session", "deny"] : ["allow", "deny"];
    const reply = await host.request({
      kind: "permission",
      toolCallId: call.toolCall.id,
      toolName: call.tool.name,
      args: call.args,
      reason,
      title,
      choices,
    }, signal);
    if (!("choice" in reply)) return undefined;
    if (reply.choice === "allow_session") sessionAllowed.add(call.tool.name);
    return reply.choice !== "deny";
  }

  function checkBoundary(call: ToolCallInfo): BoundaryDecision {
    const { rules, sandbox } = options;
    if (call.tool.name === "bash") return checkCommand(rules, sandbox);
    if (call.tool.name === "open_app") return checkOpenApp(rules, call.args, config.cwd);
    try {
      return checkFileTool(rules, call.tool.name, call.args, config.cwd);
    } catch (error) {
      // A path that can't be resolved is refused rather than let through.
      return rules.mode === "off" ? { action: "allow" } : { action: "deny", reason: `The path could not be checked: ${(error as Error).message}` };
    }
  }

  /** Overwriting a file someone else changed since this agent read it is refused: read it again first. */
  async function guard(call: ToolCallInfo): Promise<string | null> {
    const overwrites = call.tool.name === "write" || (call.tool.name === "create_document" && call.args.overwrite === true);
    if (!overwrites || typeof call.args.path !== "string" || !call.args.path) return null;
    const target = realpathDeep(resolveToolPath(call.args.path, config.cwd));
    const reply = await host.server<ActivityReply>({ op: "check_write", path: target }, { ok: true }).catch((): ActivityReply => ({ ok: true }));
    return reply.ok && reply.stale
      ? `${reply.stale.by} 在你上次读取之后改过这个文件，请先重新读取。(${String(call.args.path)} was changed by ${reply.stale.by} after you last read it; read it again before overwriting it.)`
      : null;
  }

  return {
    name: "permission",
    onSessionStart() {
      sessionAllowed = new Set();
    },
    async beforeToolCall(call, signal) {
      const toolCallId = call.toolCall.id;
      const toolName = call.tool.name;
      const input = call.args;

      // The workspace boundary comes first and holds in every approval mode.
      const decision = checkBoundary(call);
      if (decision.action === "deny") {
        record({ toolCallId, toolName, mode: "auto", decision: "deny", reason: "越界" });
        denied({ toolName, input, by: "boundary", reason: decision.reason });
        return { block: true, reason: decision.reason };
      }
      if (decision.action === "ask") {
        if (decision.session && sessionAllowed.has(toolName)) {
          record({ toolCallId, toolName, mode: "user", decision: "allow", reason: "本次会话已允许此类操作" });
        } else {
          const allowed = await askUser(call, toolName === "open_app" ? "app" : "boundary", decision.title, decision.session === true, signal);
          record({ toolCallId, toolName, mode: "user", decision: allowed ? "allow" : "deny", reason: decision.title });
          if (!allowed) {
            denied({ toolName, input, by: "user", reason: decision.title });
            return {
              block: true,
              reason: allowed === undefined
                ? "The approval request was cancelled; the action did not run."
                : "The user did not allow this action outside your workspaces. Don't retry it; stay inside your workspaces or ask the user.",
            };
          }
          // The user's answer stands in for the approval mode; the write guard still holds.
          const refused = await guard(call).catch(() => null);
          return refused ? { block: true, reason: refused } : undefined;
        }
      }

      const refused = await guard(call).catch(() => null);
      if (refused) return { block: true, reason: refused };

      if (call.tool.approval === "never") return undefined;
      const mode = readMode(config.paths.settingsFile);
      if (mode === "auto") return undefined;

      if (mode === "user") {
        if (sessionAllowed.has(toolName)) {
          record({ toolCallId, toolName, mode, decision: "allow", reason: "本次会话已允许此类操作" });
          return undefined;
        }
        const allowed = await askUser(call, "approval", "允许 Agent 执行这个操作吗？", true, signal);
        if (allowed) {
          record({ toolCallId, toolName, mode, decision: "allow" });
          return undefined;
        }
        record({ toolCallId, toolName, mode, decision: "deny", reason: allowed === undefined ? "已取消" : undefined });
        denied({ toolName, input, by: "user", reason: allowed === undefined ? "已取消" : undefined });
        return {
          block: true,
          reason: allowed === undefined
            ? "The approval request was cancelled; the action did not run."
            : "The user denied this action. Do not retry it; choose another approach or ask the user what to do.",
        };
      }

      // mode === "agent": only tools that need review; pointer actions pass (coordinates say nothing without the screen).
      if (call.tool.approval !== "review") return undefined;
      try {
        const verdict = await selfReview(context, toolName, input, signal);
        record({ toolCallId, toolName, mode, decision: verdict.decision, reason: verdict.reason });
        if (verdict.decision === "allow") return undefined;
        denied({ toolName, input, by: "agent", reason: verdict.reason });
        return { block: true, reason: `The safety review denied this action: ${verdict.reason} Choose a safer approach or ask the user.` };
      } catch (error) {
        if (signal.aborted) return { block: true, reason: "Cancelled." };
        // Fail closed: if the review itself fails, ask the user.
        const allowed = await askUser(call, "approval", `自审失败（${(error as Error).message}），请你决定是否允许`, true, signal);
        record({ toolCallId, toolName, mode: "user", decision: allowed ? "allow" : "deny" });
        if (allowed) return undefined;
        denied({ toolName, input, by: "user" });
        return { block: true, reason: "The user denied this action." };
      }
    },
  };
}
