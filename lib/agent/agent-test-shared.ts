/**
 * The agent test's report (lib/agent/agent-test.ts runs it; the settings'
 * 测试 dialog shows it). Client-safe and dependency-free.
 */

export type TestCheckStatus = "pending" | "running" | "pass" | "warn" | "fail" | "skip";

/** Groups in the order the test runs them. */
export const TEST_GROUPS = ["config", "runtime", "tools", "model"] as const;
export type TestGroup = (typeof TEST_GROUPS)[number];

export const TEST_GROUP_LABELS: Record<TestGroup, string> = {
  config: "配置",
  runtime: "运行环境",
  tools: "工具实测",
  model: "模型实测",
};

export interface TestCheck {
  id: string;
  group: TestGroup;
  label: string;
  status: TestCheckStatus;
  /** What was found, in a sentence (or why it was skipped). */
  detail?: string;
  durationMs?: number;
}

export interface AgentTestOptions {
  /** Also give the agent's real model a small task (spends tokens). */
  model: boolean;
}

export interface AgentTestReport {
  agentId: string;
  /** The agent's name when the test ran. */
  agentName: string;
  options: AgentTestOptions;
  state: "running" | "done" | "cancelled" | "error";
  startedAt: number;
  endedAt?: number;
  checks: TestCheck[];
  /** The model the agent uses, as `provider/id` (when known). */
  model?: string;
  /** What the model test used. */
  usage?: { tokens: number; cost: number };
  /** Why the test could not finish. */
  error?: string;
}

/** Checks per status, for the summary line. */
export function testCounts(report: Pick<AgentTestReport, "checks">): Record<TestCheckStatus, number> {
  const counts: Record<TestCheckStatus, number> = { pending: 0, running: 0, pass: 0, warn: 0, fail: 0, skip: 0 };
  for (const check of report.checks) counts[check.status]++;
  return counts;
}
