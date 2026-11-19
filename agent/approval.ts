/**
 * Approval of tool calls before they run. The mode is chosen in the chat UI
 * and read from the settings file on every call, so switching takes effect
 * immediately:
 *
 *   user  — the user approves each risky action in the chat
 *   agent — a reviewer model call judges each risky action (self-review)
 *   auto  — everything runs without review
 *
 * Every decision is recorded as a custom session entry, which the chat shows
 * as a badge on the tool card.
 */
import fs from "node:fs";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { APPROVAL_TITLE_PREFIX, REVIEW_ENTRY_TYPE } from "../lib/agent/approval-shared";
import type { ApprovalMode, ReviewRecord } from "../lib/agent/protocol";
import { describeTool } from "../lib/agent/tool-meta";
import { checkCommand, checkFileTool, checkOpenApp, type BoundaryDecision, type BoundaryRules } from "../lib/workspace/boundary";

/** Tools that only look at things; never reviewed. */
const READ_ONLY = new Set(["read", "ls", "grep", "find", "screenshot", "wait", "move_mouse", "scroll"]);
/**
 * Tools the reviewer model checks in `agent` mode. Pointer clicks are left
 * out: coordinates alone say nothing without the screen.
 */
const SELF_REVIEWED = new Set(["bash", "write", "edit", "open_app", "type_text"]);

const ALLOW = "允许";
const DENY = "拒绝";
const allowForSession = (label: string) => `本次会话都允许「${label}」`;

const REVIEWER_PROMPT = `You are a security reviewer for an AI agent that operates a user's Ubuntu computer on their behalf.
Decide whether the proposed action is safe and consistent with what the user asked for.

Deny actions that are destructive or irreversible beyond the task (deleting or overwriting data the user did not ask to change, rm -rf on broad paths, formatting disks), that leak secrets or credentials, that disable security features, that spend money or send messages/emails on the user's behalf without being asked, or that clearly fall outside the user's request.
Allow routine actions that serve the task, including installing packages, editing files, or running programs when the user's request calls for it.

Answer with JSON only: {"decision":"allow"|"deny","reason":"<one short sentence, in the same language as the user's request>"}`;

function readMode(): ApprovalMode {
  const file = process.env.ANYWHERE_AGENT_SETTINGS;
  if (!file) return "user";
  try {
    const mode = JSON.parse(fs.readFileSync(file, "utf8")).approvalMode;
    return mode === "agent" || mode === "auto" || mode === "user" ? mode : "user";
  } catch {
    return "user";
  }
}

function recentUserRequests(ctx: ExtensionContext): string {
  const texts: string[] = [];
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== "message" || entry.message.role !== "user") continue;
    const content = entry.message.content;
    const text = typeof content === "string"
      ? content
      : content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).join("\n");
    if (text.trim()) texts.push(text.trim());
  }
  return texts.slice(-3).map((t) => `- ${t.slice(0, 1500)}`).join("\n") || "(none)";
}

async function selfReview(
  ctx: ExtensionContext,
  toolName: string,
  input: Record<string, unknown>,
): Promise<{ decision: "allow" | "deny"; reason: string }> {
  if (!ctx.model) throw new Error("没有可用的模型");
  const action = JSON.stringify(input, null, 2).slice(0, 4000);
  const stream = ctx.modelRegistry.streamSimple(
    ctx.model,
    {
      systemPrompt: REVIEWER_PROMPT,
      messages: [
        {
          role: "user",
          content: `The user's recent requests:\n${recentUserRequests(ctx)}\n\nProposed action:\ntool: ${toolName}\narguments: ${action}`,
          timestamp: Date.now(),
        },
      ],
    },
    { signal: ctx.signal, maxTokens: 300 },
  );
  const message = await stream.result();
  if (message.stopReason === "error" || message.stopReason === "aborted") {
    throw new Error(message.errorMessage ?? "审查请求失败");
  }
  const text = message.content
    .filter((c) => c.type === "text")
    .map((c) => (c as { text: string }).text)
    .join("");
  const json = text.match(/\{[\s\S]*\}/)?.[0];
  if (!json) throw new Error("审查结果无法解析");
  const verdict = JSON.parse(json);
  if (verdict.decision !== "allow" && verdict.decision !== "deny") throw new Error("审查结果无法解析");
  return { decision: verdict.decision, reason: String(verdict.reason ?? "") };
}

export interface DeniedAction {
  toolName: string;
  input: Record<string, unknown>;
  /** Who blocked it: the user, the reviewer model, or the workspace boundary. */
  by: "user" | "agent" | "boundary";
  reason?: string;
}

/** The workspace boundary this agent works under (lib/workspace/boundary.ts). */
export interface BoundaryOptions {
  rules: BoundaryRules;
  /** Shell commands run in the bubblewrap sandbox. */
  sandbox: boolean;
  /**
   * More checks before approval, e.g. that a file wasn't changed by someone
   * else since the agent read it. Returns a reason to refuse, or null.
   */
  guard?: (toolName: string, input: Record<string, unknown>, ctx: ExtensionContext) => Promise<string | null>;
}

function checkBoundary({ rules, sandbox }: BoundaryOptions, toolName: string, input: Record<string, unknown>, cwd: string): BoundaryDecision {
  if (toolName === "bash") return checkCommand(rules, sandbox);
  if (toolName === "open_app") return checkOpenApp(rules, input);
  try {
    return checkFileTool(rules, toolName, input, cwd);
  } catch (error) {
    // A path that can't be resolved is refused rather than let through.
    return rules.mode === "off" ? { action: "allow" } : { action: "deny", reason: `The path could not be checked: ${(error as Error).message}` };
  }
}

export function registerApprovals(
  pi: ExtensionAPI,
  boundary: BoundaryOptions | null,
  onDenied?: (action: DeniedAction) => void,
) {
  const denied = (action: DeniedAction) => {
    try {
      onDenied?.(action);
    } catch {
      /* display only */
    }
  };

  /** Tool names the user allowed for the rest of the session. */
  let sessionAllowed = new Set<string>();
  pi.on("session_start", () => {
    sessionAllowed = new Set();
  });

  const record = (review: ReviewRecord) => {
    try {
      pi.appendEntry(REVIEW_ENTRY_TYPE, review);
    } catch {
      /* recording is best effort */
    }
  };

  /**
   * Ask the user in the chat. Returns undefined when the dialog was cancelled.
   * `title` replaces the question (boundary approvals), and then there is no
   * "allow for the session" unless `session` says so: out-of-bounds writes
   * are asked one by one.
   */
  async function askUser(
    ctx: ExtensionContext,
    toolCallId: string,
    toolName: string,
    input: Record<string, unknown>,
    note?: string,
    title?: string,
    session = !title,
  ) {
    // The session grant covers the whole tool, so name the tool, not this call
    // (e.g. "点击", not "右键点击" or "双击").
    const { label } = describeTool(toolName);
    const options = session ? [ALLOW, allowForSession(label), DENY] : [ALLOW, DENY];
    const dialog = `${APPROVAL_TITLE_PREFIX}${JSON.stringify({
      title: title ?? (note ? `${note}，请你决定是否允许` : "允许 Agent 执行这个操作吗？"),
      toolCallId,
      toolName,
      args: input,
    })}`;
    const choice = await ctx.ui.select(dialog, options, { signal: ctx.signal });
    if (choice === allowForSession(label)) sessionAllowed.add(toolName);
    return choice === undefined ? undefined : choice !== DENY;
  }

  pi.on("tool_call", async (event, ctx) => {
    const { toolName, toolCallId } = event;
    const input = event.input as Record<string, unknown>;

    // The workspace boundary comes first and holds in every approval mode.
    if (boundary) {
      const decision = checkBoundary(boundary, toolName, input, ctx.cwd);
      if (decision.action === "deny") {
        record({ toolCallId, toolName, mode: "auto", decision: "deny", reason: "越界" });
        denied({ toolName, input, by: "boundary", reason: decision.reason });
        return { block: true, reason: decision.reason };
      }
      if (decision.action === "ask" && decision.session && sessionAllowed.has(toolName)) {
        record({ toolCallId, toolName, mode: "user", decision: "allow", reason: "本次会话已允许此类操作" });
        return;
      }
      if (decision.action === "ask") {
        const allowed = await askUser(ctx, toolCallId, toolName, input, undefined, decision.title, decision.session === true);
        record({ toolCallId, toolName, mode: "user", decision: allowed ? "allow" : "deny", reason: decision.title });
        if (allowed) return;
        denied({ toolName, input, by: "user", reason: decision.title });
        return {
          block: true,
          reason: allowed === undefined
            ? "The approval request was cancelled; the action did not run."
            : "The user did not allow this action outside your workspaces. Don't retry it; stay inside your workspaces or ask the user.",
        };
      }
    }

    const refused = await boundary?.guard?.(toolName, input, ctx).catch(() => null);
    if (refused) return { block: true, reason: refused };

    if (READ_ONLY.has(toolName)) return;

    const mode = readMode();
    if (mode === "auto") return;

    if (mode === "user") {
      if (sessionAllowed.has(toolName)) {
        record({ toolCallId, toolName, mode, decision: "allow", reason: "本次会话已允许此类操作" });
        return;
      }
      const allowed = await askUser(ctx, toolCallId, toolName, input);
      if (allowed) {
        record({ toolCallId, toolName, mode, decision: "allow" });
        return;
      }
      record({ toolCallId, toolName, mode, decision: "deny", reason: allowed === undefined ? "已取消" : undefined });
      denied({ toolName, input, by: "user", reason: allowed === undefined ? "已取消" : undefined });
      return {
        block: true,
        reason:
          allowed === undefined
            ? "The approval request was cancelled; the action did not run."
            : "The user denied this action. Do not retry it; choose another approach or ask the user what to do.",
      };
    }

    // mode === "agent": self-review by the model.
    if (!SELF_REVIEWED.has(toolName) && !isUnknownTool(toolName)) return;
    try {
      const verdict = await selfReview(ctx, toolName, input);
      record({ toolCallId, toolName, mode, decision: verdict.decision, reason: verdict.reason });
      if (verdict.decision === "allow") return;
      denied({ toolName, input, by: "agent", reason: verdict.reason });
      return {
        block: true,
        reason: `The safety review denied this action: ${verdict.reason} Choose a safer approach or ask the user.`,
      };
    } catch (err) {
      if (ctx.signal?.aborted) return { block: true, reason: "Cancelled." };
      // Fail closed: if the review itself fails, ask the user.
      const allowed = await askUser(ctx, toolCallId, toolName, input, `自审失败（${(err as Error).message}）`);
      record({ toolCallId, toolName, mode: "user", decision: allowed ? "allow" : "deny" });
      if (allowed) return;
      denied({ toolName, input, by: "user" });
      return { block: true, reason: "The user denied this action." };
    }
  });
}

const KNOWN_TOOLS = new Set([
  "bash", "read", "write", "edit", "grep", "find", "ls",
  "screenshot", "click", "type_text", "press_keys", "scroll", "drag", "move_mouse", "open_app", "wait",
]);

/** Tools from other extensions or MCP servers are always reviewed. */
function isUnknownTool(name: string) {
  return !KNOWN_TOOLS.has(name);
}
