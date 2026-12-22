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
import { realpathDeep, toolTarget } from "../../lib/workspace/paths";
import type { ToolCallInfo } from "../loop";
import type { CapySparkModule, ModuleContext, ModuleSession } from "./types";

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

/** What a review request holds besides the action, in tokens: the instructions, the user's requests, an outline, the answer. */
const REVIEW_OVERHEAD_TOKENS = 8000;
/** The fewest and the most characters of an action one review reads. */
const MIN_PART_CHARS = 4000;
const MAX_PART_CHARS = 60_000;
/** Neighboring parts share this many characters, so a short passage cut at a boundary is whole in one of them. */
const PART_OVERLAP = 500;
/** Parts of one action reviewed at the same time. */
const PART_CONCURRENCY = 3;
/** A long action's outline shows strings longer than this by their length, and stops after OUTLINE_CHARS. */
const OUTLINE_STRING = 200;
const OUTLINE_CHARS = 2000;

type Verdict = { decision: "allow" | "deny"; reason: string };

/**
 * How many characters of an action one review reads: a third of what the
 * model's context window leaves (a character can take more than one token).
 */
export function reviewPartChars(contextWindow: number | undefined): number {
  const room = contextWindow && Number.isFinite(contextWindow) ? contextWindow : 32_000;
  return Math.max(MIN_PART_CHARS, Math.min(MAX_PART_CHARS, Math.floor((room - REVIEW_OVERHEAD_TOKENS) / 3)));
}

export interface ActionPart {
  text: string;
  start: number;
  end: number;
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/**
 * Split an action into parts of at most `size` characters that together hold
 * every character of it, overlapping by PART_OVERLAP; a part ends at a line
 * break when there is one in its last fifth, and never inside a surrogate pair.
 */
export function splitAction(action: string, size: number): ActionPart[] {
  const parts: ActionPart[] = [];
  let start = 0;
  for (;;) {
    let end = Math.min(action.length, start + size);
    if (end < action.length) {
      const lineBreak = action.lastIndexOf("\n", end - 1);
      if (lineBreak + 1 > start + size * 0.8) end = lineBreak + 1;
      else if (isHighSurrogate(action.charCodeAt(end - 1))) end -= 1;
    }
    parts.push({ text: action.slice(start, end), start, end });
    if (end >= action.length) return parts;
    start = end - PART_OVERLAP;
    if (isLowSurrogate(action.charCodeAt(start))) start -= 1;
  }
}

/** The arguments with long strings replaced by their length: what every part's review is told about the whole action. */
function outline(input: Record<string, unknown>): string {
  const text = JSON.stringify(input, (_key, value: unknown) => (typeof value === "string" && value.length > OUTLINE_STRING ? `<text of ${value.length} characters>` : value), 2);
  return text.length > OUTLINE_CHARS ? `${text.slice(0, OUTLINE_CHARS)}\n… (the outline stops here; the parts hold everything)` : text;
}

/**
 * The reviewer's prompts for an action: one with the whole action when it fits
 * the reviewer, else one per part. A reviewer that saw only the start could be
 * shown a harmless start and miss the rest, so every character is reviewed.
 */
export function reviewPrompts(requests: string, toolName: string, input: Record<string, unknown>, contextWindow: number | undefined): string[] {
  const action = JSON.stringify(input, null, 2);
  const head = `The user's recent requests:\n${requests}\n\nProposed action:\ntool: ${toolName}`;
  const size = reviewPartChars(contextWindow);
  if (action.length <= size) return [`${head}\narguments: ${action}`];
  const parts = splitAction(action, size);
  const shape = outline(input);
  return parts.map((part, index) => [
    head,
    `The arguments are too long to review at once (${action.length} characters of JSON), so they are split into ${parts.length} parts that are reviewed separately; the action runs only if every part is allowed.`,
    "Outline of the arguments, long texts left out:",
    shape,
    "",
    `Part ${index + 1} of ${parts.length} of the arguments as JSON (characters ${part.start + 1}-${part.end}; neighboring parts overlap a little, and a part may start or end mid-text):`,
    part.text,
    "",
    "Judge the action by what this part shows: deny if anything in it should not be allowed, but don't deny just because the rest of the action is not shown here.",
  ].join("\n"));
}

async function reviewOnce(context: ModuleContext, prompt: string, signal: AbortSignal): Promise<Verdict> {
  const text = await context.session.complete({ systemPrompt: REVIEWER_PROMPT, prompt, maxTokens: 300, signal });
  const json = text.match(/\{[\s\S]*\}/)?.[0];
  if (!json) throw new Error("审查结果无法解析");
  const verdict = JSON.parse(json);
  if (verdict.decision !== "allow" && verdict.decision !== "deny") throw new Error("审查结果无法解析");
  return { decision: verdict.decision as "allow" | "deny", reason: String(verdict.reason ?? "") };
}

async function selfReview(context: ModuleContext, toolName: string, input: Record<string, unknown>, signal: AbortSignal): Promise<Verdict> {
  const prompts = reviewPrompts(recentUserRequests(context), toolName, input, context.session.contextWindow);
  if (prompts.length === 1) return reviewOnce(context, prompts[0], signal);

  // The action is allowed only if every part is; the first denial or failure stops the other reviews.
  const stop = new AbortController();
  const onAbort = () => stop.abort();
  if (signal.aborted) stop.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  const verdicts: Verdict[] = [];
  let denial: Verdict | undefined;
  let failure: { error: unknown } | undefined;
  let next = 0;
  const worker = async () => {
    while (!stop.signal.aborted && next < prompts.length) {
      const index = next++;
      try {
        const verdict = await reviewOnce(context, prompts[index], stop.signal);
        verdicts[index] = verdict;
        if (verdict.decision === "deny") {
          denial ??= verdict;
          stop.abort();
        }
      } catch (error) {
        failure ??= { error };
        stop.abort();
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(PART_CONCURRENCY, prompts.length) }, worker));
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
  if (denial) return denial;
  if (failure) throw failure.error;
  if (stop.signal.aborted) throw new Error("审查已取消");
  return { decision: "allow", reason: verdicts[0].reason };
}

export interface PermissionOptions {
  rules: BoundaryRules;
  /** Shell commands run in the bubblewrap sandbox. */
  sandbox: boolean;
  onDenied?(action: DeniedAction): void;
}

export function recordReview(session: ModuleSession, review: ReviewRecord) {
  try {
    session.appendCustomEntry(REVIEW_ENTRY_TYPE, review);
  } catch {
    /* recording is best effort */
  }
}

export function permissionModule(context: ModuleContext, options: PermissionOptions): CapySparkModule {
  const { config, host, session } = context;
  /** Tool names the user allowed for the rest of the session. */
  let sessionAllowed = new Set<string>();
  const record = (review: ReviewRecord) => recordReview(session, review);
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
    const target = realpathDeep(toolTarget(call.tool.name, call.args.path, config.cwd));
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

      // Signed actions are checked by the host on each call, independently of session grants.
      if (call.tool.approval === "signed" || call.tool.approval === "never") return undefined;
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
