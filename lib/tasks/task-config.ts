/**
 * Scheduled tasks: an agent runs a prompt on a schedule, when a webhook is
 * called, when a file lands in a workspace folder, or when the user says so.
 * Each task works in a task instance (`s-<task id>`): another AgentBridge
 * with the agent's profile and settings but its own sessions, like a group's
 * member instance. Types and validation, client-safe. See lib/tasks/manager.ts.
 */
import { isAgentId } from "../agent/agent-config";
import { isWorkspaceId, workspaceRelativePath } from "../workspace/workspace-config";
import { describeCron, parseCron } from "./cron";

const TASK_ID = /^[0-9a-f]{8}$/;
const TASK_INSTANCE = /^s-([0-9a-f]{8})(?:-board)?$/;

export const TASK_LIMITS = { name: 60, prompt: 16 * 1024, tasks: 100, runsKept: 100, queue: 10 };

export type TaskTrigger =
  /** Five-field cron in the server's local time (lib/tasks/cron.ts). */
  | { kind: "schedule"; cron: string }
  /** POST /api/hooks/<task id> with the task's token; the body is passed along as data. */
  | { kind: "webhook" }
  /** A new file in this folder of a workspace ("" is its root); each file is one run. */
  | { kind: "folder"; workspaceId: string; path: string }
  /** Only when the user runs it. */
  | { kind: "manual" };

export type TriggerKind = TaskTrigger["kind"];

export interface TaskProfile {
  id: string;
  name: string;
  /** The agent that does it. */
  agentId: string;
  prompt: string;
  enabled: boolean;
  trigger: TaskTrigger;
  /** `new`: every run starts a new conversation; `continue`: runs go on in one conversation. */
  session: "new" | "continue";
  /**
   * What happens when the agent would ask the user to approve something while
   * nobody watches: `skip` refuses it (recorded with the run, the agent is told),
   * `wait` shows the approval card and waits.
   */
  approvals: "skip" | "wait";
  createdAt: number;
  updatedAt?: number;
  /** SHA-256 of the webhook token, hex (the token itself is shown once). Server only. */
  webhookTokenHash?: string;
}

export type TaskInput = Pick<TaskProfile, "name" | "agentId" | "prompt" | "enabled" | "trigger" | "session" | "approvals">;

export type RunStatus = "running" | "done" | "error" | "aborted" | "budget" | "max_turns" | "skipped";

export interface TaskRun {
  id: string;
  taskId: string;
  cardId?: string;
  /** Agent used for a card run, even if the task is later reassigned. */
  agentId?: string;
  trigger: TriggerKind;
  /** What started it: a card title, the webhook body (shortened), or the new file. */
  input?: string;
  startedAt: number;
  endedAt?: number;
  status: RunStatus;
  /** The conversation it ran in (its report reads it). */
  sessionId?: string;
  /** The agent's answer, shortened. */
  summary?: string;
  error?: string;
  usage?: { tokens: number; cost: number };
  /** Approvals refused because nobody was there (`approvals: "skip"`). */
  skippedApprovals?: { toolName: string; title: string }[];
}

/** What every tab knows about each task. */
export interface TaskSummary extends Omit<TaskProfile, "webhookTokenHash"> {
  instanceId: string;
  /** Where its webhook is, and whether it has a token. */
  webhook?: { path: string; hasToken: boolean };
  nextRunAt?: number;
  running: boolean;
  /** Triggers waiting for the current run to end. */
  queued: number;
  lastRun?: TaskRun;
}

export const RUN_STATUS_TEXT: Record<RunStatus, string> = {
  running: "运行中",
  done: "完成",
  error: "出错",
  aborted: "已停止",
  budget: "预算用完",
  max_turns: "达到轮数上限",
  skipped: "已跳过",
};

export const TRIGGER_KIND_TEXT: Record<TriggerKind, string> = {
  schedule: "定时",
  webhook: "Webhook",
  folder: "新文件",
  manual: "手动",
};

export function isTaskId(id: unknown): id is string {
  return typeof id === "string" && TASK_ID.test(id);
}

export function taskInstanceId(taskId: string, board = false): string {
  return `s-${taskId}${board ? "-board" : ""}`;
}

export function parseTaskInstanceId(id: string): string | null {
  return TASK_INSTANCE.exec(id)?.[1] ?? null;
}

export function webhookPath(taskId: string): string {
  return `/api/hooks/${taskId}`;
}

/** How a task is started, in words ("工作日 9:00", "Webhook", "新文件：收件箱 / inbox"). */
export function triggerText(trigger: TaskTrigger, workspaceName?: (id: string) => string | undefined): string {
  switch (trigger.kind) {
    case "schedule":
      return describeCron(trigger.cron);
    case "webhook":
      return "Webhook";
    case "folder": {
      const name = workspaceName?.(trigger.workspaceId) ?? "工作区";
      return `新文件：${name}${trigger.path ? ` / ${trigger.path}` : ""}`;
    }
    case "manual":
      return "手动运行";
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const hasControl = (text: string) => [...text].some((char) => {
  const code = char.charCodeAt(0);
  return code < 32 || code === 127;
});

function normalizeTrigger(input: unknown): TaskTrigger {
  if (!isObject(input)) throw new Error("触发方式无效。");
  switch (input.kind) {
    case "schedule": {
      if (typeof input.cron !== "string" || input.cron.length > 120) throw new Error("请填写定时表达式。");
      parseCron(input.cron);
      return { kind: "schedule", cron: input.cron.trim().replace(/\s+/g, " ") };
    }
    case "webhook":
      return { kind: "webhook" };
    case "folder": {
      if (!isWorkspaceId(input.workspaceId)) throw new Error("请选择要监视的工作区。");
      const raw = typeof input.path === "string" ? input.path.trim().replace(/^\/+|\/+$/g, "") : "";
      const segments = raw ? workspaceRelativePath(raw) : [];
      if (!segments) throw new Error("文件夹路径无效：填工作区里的相对路径，例如 inbox。");
      return { kind: "folder", workspaceId: input.workspaceId, path: segments.join("/") };
    }
    case "manual":
      return { kind: "manual" };
    default:
      throw new Error("触发方式无效。");
  }
}

/** Validate a task from the browser or disk; throws a message the UI can show. */
export function normalizeTask(input: unknown, id: string, createdAt: number): TaskProfile {
  if (!isTaskId(id)) throw new Error("任务标识无效。");
  if (!isObject(input)) throw new Error("任务设置无效。");
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name) throw new Error("请填写任务名称。");
  if ([...name].length > TASK_LIMITS.name || hasControl(name)) throw new Error(`名称最多 ${TASK_LIMITS.name} 个字符，且不能换行。`);
  if (typeof input.agentId !== "string" || !isAgentId(input.agentId) || parseTaskInstanceId(input.agentId)) throw new Error("请选择执行任务的 agent。");
  const prompt = typeof input.prompt === "string" ? input.prompt.replace(/\r\n/g, "\n").trim() : "";
  if (!prompt) throw new Error("请写下要 agent 做什么。");
  if (prompt.length > TASK_LIMITS.prompt || prompt.includes("\0")) throw new Error(`任务内容最多 ${TASK_LIMITS.prompt} 个字符。`);
  const task: TaskProfile = {
    id,
    name,
    agentId: input.agentId,
    prompt,
    enabled: input.enabled !== false,
    trigger: normalizeTrigger(input.trigger),
    session: input.session === "continue" ? "continue" : "new",
    approvals: input.approvals === "wait" ? "wait" : "skip",
    createdAt,
  };
  if (typeof input.updatedAt === "number" && Number.isFinite(input.updatedAt)) task.updatedAt = input.updatedAt;
  if (typeof input.webhookTokenHash === "string" && /^[0-9a-f]{64}$/.test(input.webhookTokenHash)) task.webhookTokenHash = input.webhookTokenHash;
  return task;
}
