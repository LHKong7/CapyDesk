/**
 * Run reports: what one run of an agent did (its prompt, each step, the
 * screenshots, the files it wrote, what it cost and its answer), built from
 * the session file (lib/report/build.ts) and shown in the app, exported as
 * HTML or Markdown, or shared as a read-only page (lib/report/shares.ts).
 * Client-safe types.
 */

/** An image of a step: a `/agent-images/` URL in the app, the data itself in an export. */
export interface ReportImage {
  mimeType: string;
  url?: string;
  data?: string;
}

export type ReportStep =
  | { kind: "text"; at?: number; text: string }
  | {
      kind: "tool";
      at?: number;
      id: string;
      name: string;
      /** describeTool's label and one-line summary. */
      label: string;
      summary: string;
      /** Arguments with long strings shortened. */
      args: Record<string, unknown>;
      /** The result's text, shortened; absent while it never finished. */
      result?: string;
      isError?: boolean;
      durationMs?: number;
      images: ReportImage[];
      /** The approval decision, when the call was reviewed. */
      review?: { decision: "allow" | "deny"; mode: string; reason?: string };
    }
  /** Something said to the agent during the run (a group message, a queued message). */
  | { kind: "message"; at?: number; text: string; from: "user" | "group" }
  | { kind: "note"; at?: number; text: string };

export type ReportStatus = "done" | "error" | "aborted" | "unfinished";

export interface RunReportData {
  agent: { id: string; name: string };
  sessionId: string;
  /** The entry the run starts with (its prompt). */
  startEntryId: string;
  /** The prompt, shortened to one line. */
  title: string;
  prompt: string;
  attachments: string[];
  startedAt: number;
  endedAt: number;
  model: string | null;
  usage: { tokens: number; input: number; output: number; cost: number };
  steps: ReportStep[];
  /** The agent's last answer. */
  answer: string | null;
  status: ReportStatus;
  error?: string;
  /** Files the agent's file and document tools wrote. */
  files: { path: string; tool: string }[];
  counts: { tools: number; errors: number; images: number; omittedImages: number };
  /** Where the run came from, when it is a scheduled task's. */
  task?: { name: string; trigger: string };
}

/** Which run of a conversation: the one an entry belongs to, the first after a time, or the latest. */
export interface RunSelector {
  entryId?: string;
  after?: number;
}

/** A report shared as a read-only page at `/share/<id>`. */
export interface ShareInfo {
  id: string;
  title: string;
  agentName: string;
  createdAt: number;
  expiresAt: number;
  size: number;
}

export const SHARE_DAYS = [1, 7, 30] as const;

/** "3 分 12 秒" */
export function durationText(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

export const REPORT_STATUS_TEXT: Record<ReportStatus, string> = {
  done: "已完成",
  error: "出错",
  aborted: "已停止",
  unfinished: "未完成",
};
