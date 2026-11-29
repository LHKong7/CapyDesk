import { isTaskId, type TaskRun } from "./task-config";

export const BOARD_LIMITS = { title: 120, description: 8192 };

export interface BoardCardInput {
  title: string;
  description: string;
  taskId: string;
}

export type BoardCardStatus = "todo" | "queued" | "running" | "review" | "done";

export interface BoardCard extends BoardCardInput {
  id: string;
  createdAt: number;
  status: BoardCardStatus;
  completedAt?: number;
  lastRun?: TaskRun;
}

export function isBoardCardId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{16}$/.test(value);
}

export function normalizeBoardCardInput(input: BoardCardInput): BoardCardInput {
  const title = typeof input.title === "string" ? input.title.trim() : "";
  if (!title) throw new Error("请填写卡片标题。");
  if (title.length > BOARD_LIMITS.title || /[\r\n]/.test(title) || title.includes("\0")) {
    throw new Error(`标题最多 ${BOARD_LIMITS.title} 个字符，且不能换行。`);
  }
  const description = typeof input.description === "string" ? input.description.replace(/\r\n?/g, "\n").trim() : "";
  if (description.length > BOARD_LIMITS.description || description.includes("\0")) {
    throw new Error(`卡片说明最多 ${BOARD_LIMITS.description} 个字符。`);
  }
  if (!isTaskId(input.taskId)) throw new Error("请选择执行配置。");
  return { title, description, taskId: input.taskId };
}
