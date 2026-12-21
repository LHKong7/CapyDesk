/**
 * Model usage across agents: what the ledger records (lib/usage/ledger.ts),
 * agent budgets and their validation. Client-safe and dependency-free.
 */

/** Where a model reply came from. */
export const USAGE_SOURCES = ["chat", "group", "task", "dream", "test"] as const;
export type UsageSource = (typeof USAGE_SOURCES)[number];

export const USAGE_SOURCE_LABELS: Record<UsageSource, string> = {
  chat: "私聊",
  group: "群组",
  task: "定时任务",
  dream: "梦境",
  test: "测试",
};

/** One model reply's usage, as an assistant message reports it (pi-ai's Usage, flattened). */
export interface UsageAmount {
  tokens: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** US dollars, from the model's prices (0 when the model has none). */
  cost: number;
}

/** A day's usage of one agent on one model from one source. */
export interface UsageBucket extends UsageAmount {
  /** Local date, YYYY-MM-DD. */
  day: string;
  agentId: string;
  provider: string;
  model: string;
  source: UsageSource;
  /** Model replies counted. */
  requests: number;
}

/**
 * How much an agent may use: per local day and per calendar month, in US
 * dollars and/or tokens. Counted over all its work (chat, groups, tasks).
 * Unset fields mean no limit.
 */
export interface AgentBudget {
  dailyCost?: number;
  monthlyCost?: number;
  dailyTokens?: number;
  monthlyTokens?: number;
}

export const BUDGET_FIELDS = ["dailyCost", "monthlyCost", "dailyTokens", "monthlyTokens"] as const;
export const BUDGET_LIMITS = { cost: 100_000, tokens: 100_000_000_000 };

/** What an agent used today and this month, with its budget. */
export interface BudgetStatus {
  agentId: string;
  budget: AgentBudget;
  today: { tokens: number; cost: number };
  month: { tokens: number; cost: number };
}

/** The usage page's data (`usage_report`). */
export interface UsageReport {
  from: string;
  to: string;
  buckets: UsageBucket[];
  /** Names of the agents in the buckets (deleted ones keep their id). */
  agents: { id: string; name: string }[];
  /** Every agent that has a budget. */
  budgets: BudgetStatus[];
}

export function emptyAmount(): UsageAmount {
  return { tokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
}

export function addAmount(total: UsageAmount, amount: UsageAmount): UsageAmount {
  return {
    tokens: total.tokens + amount.tokens,
    input: total.input + amount.input,
    output: total.output + amount.output,
    cacheRead: total.cacheRead + amount.cacheRead,
    cacheWrite: total.cacheWrite + amount.cacheWrite,
    cost: total.cost + amount.cost,
  };
}

const finite = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);

/** A message's `usage` (pi-ai's Usage) as an amount; null when there is none worth counting. */
export function amountOf(usage: unknown): UsageAmount | null {
  if (!usage || typeof usage !== "object") return null;
  const value = usage as Record<string, unknown>;
  const cost = value.cost && typeof value.cost === "object" ? (value.cost as Record<string, unknown>).total : value.cost;
  const input = finite(value.input);
  const output = finite(value.output);
  const cacheRead = finite(value.cacheRead);
  const cacheWrite = finite(value.cacheWrite);
  const tokens = finite(value.totalTokens) || input + output + cacheRead + cacheWrite;
  const amount = { tokens, input, output, cacheRead, cacheWrite, cost: finite(cost) };
  return amount.tokens > 0 || amount.cost > 0 ? amount : null;
}

const pad = (value: number) => String(value).padStart(2, "0");

/** The local date of a time, YYYY-MM-DD. */
export function localDay(time: number | Date = Date.now()): string {
  const date = new Date(time);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The month of a day, YYYY-MM. */
export function monthOf(day: string): string {
  return day.slice(0, 7);
}

/** The day `days` after `day` (negative: before). */
export function shiftDay(day: string, days: number): string {
  const [year, month, date] = day.split("-").map(Number);
  return localDay(new Date(year, month - 1, date + days));
}

export function isDay(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  return localDay(new Date(Number(value.slice(0, 4)), Number(value.slice(5, 7)) - 1, Number(value.slice(8, 10)))) === value;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate a budget from the browser or disk; null when it sets nothing. Throws a message the UI can show. */
export function normalizeBudget(input: unknown): AgentBudget | null {
  if (input === undefined || input === null) return null;
  if (!isObject(input)) throw new Error("预算设置无效。");
  const budget: AgentBudget = {};
  for (const field of BUDGET_FIELDS) {
    const value = input[field];
    if (value === undefined || value === null || value === "" || value === 0) continue;
    const max = field.endsWith("Cost") ? BUDGET_LIMITS.cost : BUDGET_LIMITS.tokens;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > max) {
      throw new Error(field.endsWith("Cost") ? `费用预算需为 0 到 ${max} 美元之间的数。` : "token 预算无效。");
    }
    if (field.endsWith("Tokens") && !Number.isInteger(value)) throw new Error("token 预算需为整数。");
    budget[field] = value;
  }
  return Object.keys(budget).length ? budget : null;
}

/** Which limit of the budget is used up, in words; null while there is room. */
export function budgetExceeded(status: Pick<BudgetStatus, "budget" | "today" | "month">): string | null {
  const { budget, today, month } = status;
  if (budget.dailyCost && today.cost >= budget.dailyCost) return `今天的费用预算（US$${budget.dailyCost}）已用完`;
  if (budget.dailyTokens && today.tokens >= budget.dailyTokens) return `今天的 token 预算（${formatTokens(budget.dailyTokens)}）已用完`;
  if (budget.monthlyCost && month.cost >= budget.monthlyCost) return `本月的费用预算（US$${budget.monthlyCost}）已用完`;
  if (budget.monthlyTokens && month.tokens >= budget.monthlyTokens) return `本月的 token 预算（${formatTokens(budget.monthlyTokens)}）已用完`;
  return null;
}

/** What is left of a budget for a run starting now (CapySpark's RunBudget); null without limits. */
export function budgetRemainder(status: Pick<BudgetStatus, "budget" | "today" | "month">): { maxTokens?: number; maxCost?: number } | null {
  const { budget, today, month } = status;
  const costs = [
    budget.dailyCost ? budget.dailyCost - today.cost : Infinity,
    budget.monthlyCost ? budget.monthlyCost - month.cost : Infinity,
  ];
  const tokens = [
    budget.dailyTokens ? budget.dailyTokens - today.tokens : Infinity,
    budget.monthlyTokens ? budget.monthlyTokens - month.tokens : Infinity,
  ];
  const maxCost = Math.min(...costs);
  const maxTokens = Math.min(...tokens);
  if (maxCost === Infinity && maxTokens === Infinity) return null;
  return {
    ...(maxCost !== Infinity ? { maxCost: Math.max(maxCost, 0.000001) } : {}),
    ...(maxTokens !== Infinity ? { maxTokens: Math.max(Math.floor(maxTokens), 1) } : {}),
  };
}

/** "12.3k", "4.56M" */
export function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(2)}B`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`;
  return String(Math.round(tokens));
}

/** "US$0.042", "US$12.30" */
export function formatCost(cost: number): string {
  if (cost === 0) return "US$0";
  if (cost < 0.01) return `US$${cost.toFixed(4)}`;
  return `US$${cost.toFixed(cost < 1 ? 3 : 2)}`;
}
