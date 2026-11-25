/**
 * The usage ledger and agent budgets (lib/usage/): recording, querying across
 * months, persistence, and the budget checks a run starts with.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { normalizeProfile } from "../lib/agent/agent-config";
import { UsageLedger } from "../lib/usage/ledger";
import {
  amountOf,
  budgetExceeded,
  budgetRemainder,
  isDay,
  localDay,
  normalizeBudget,
  shiftDay,
} from "../lib/usage/usage-config";

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "capydesk-usage-"));
}

const amount = (tokens: number, cost: number) => ({ tokens, input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, cost });

test("amountOf reads pi-ai's Usage", () => {
  assert.deepEqual(
    amountOf({ input: 10, output: 5, cacheRead: 3, cacheWrite: 2, totalTokens: 20, cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 } }),
    { tokens: 20, input: 10, output: 5, cacheRead: 3, cacheWrite: 2, cost: 0.3 },
  );
  assert.equal(amountOf({ input: 0, output: 0, totalTokens: 0, cost: { total: 0 } }), null);
  assert.equal(amountOf(undefined), null);
  // Without totalTokens the parts add up.
  assert.equal(amountOf({ input: 4, output: 6 })?.tokens, 10);
});

test("days and months", () => {
  assert.ok(isDay("2026-02-28"));
  assert.ok(!isDay("2026-02-30"));
  assert.ok(!isDay("2026-2-3"));
  assert.equal(shiftDay("2026-03-01", -1), "2026-02-28");
  assert.equal(shiftDay("2026-12-31", 1), "2027-01-01");
});

test("the ledger adds replies into buckets and keeps them across restarts", () => {
  const dir = tempDir();
  const ledger = new UsageLedger(dir);
  const now = new Date(2026, 10, 25, 12).getTime();
  ledger.record({ agentId: "main", agentName: "默认", provider: "anthropic", model: "m1", source: "chat", amount: amount(100, 0.01), at: now });
  ledger.record({ agentId: "main", provider: "anthropic", model: "m1", source: "chat", amount: amount(50, 0.02), at: now });
  ledger.record({ agentId: "main", provider: "anthropic", model: "m1", source: "task", amount: amount(10, 0.001), at: now });
  ledger.record({ agentId: "agent-1", provider: "openai", model: "m2", source: "group", amount: amount(7, 0), at: new Date(2026, 9, 30).getTime() });
  ledger.flush();

  const reloaded = new UsageLedger(dir);
  const { buckets, names } = reloaded.query("2026-10-01", "2026-11-30");
  assert.equal(buckets.length, 3);
  const chat = buckets.find((bucket) => bucket.source === "chat")!;
  assert.equal(chat.tokens, 150);
  assert.equal(chat.requests, 2);
  assert.ok(Math.abs(chat.cost - 0.03) < 1e-9);
  assert.equal(names.get("main"), "默认");
  assert.ok(fs.existsSync(path.join(dir, "usage", "2026-11.json")));
  assert.ok(fs.existsSync(path.join(dir, "usage", "2026-10.json")));

  // Only November's day for the narrow range.
  assert.equal(reloaded.query("2026-11-25", "2026-11-25").buckets.length, 2);
  const spent = reloaded.spent("main", now);
  assert.equal(spent.today.tokens, 160);
  assert.equal(spent.month.tokens, 160);
  assert.equal(reloaded.spent("agent-1", now).month.tokens, 0); // October's usage is not November's
  assert.throws(() => reloaded.query("2026-11-30", "2026-11-01"), /日期范围/);
});

test("budgets: validation, what is used up and what is left", () => {
  assert.equal(normalizeBudget(undefined), null);
  assert.equal(normalizeBudget({ dailyCost: "" }), null);
  assert.deepEqual(normalizeBudget({ dailyCost: 1.5, monthlyTokens: 1_000_000, extra: 1 }), { dailyCost: 1.5, monthlyTokens: 1_000_000 });
  assert.throws(() => normalizeBudget({ dailyCost: -1 }), /费用预算/);
  assert.throws(() => normalizeBudget({ dailyTokens: 1.5 }), /整数/);
  assert.throws(() => normalizeBudget("x"), /预算设置无效/);

  const budget = { dailyCost: 1, monthlyCost: 10, dailyTokens: 1000 };
  assert.equal(budgetExceeded({ budget, today: { tokens: 10, cost: 0.5 }, month: { tokens: 10, cost: 0.5 } }), null);
  assert.match(budgetExceeded({ budget, today: { tokens: 10, cost: 1 }, month: { tokens: 10, cost: 1 } })!, /今天的费用预算/);
  assert.match(budgetExceeded({ budget, today: { tokens: 1000, cost: 0 }, month: { tokens: 1000, cost: 0 } })!, /token 预算/);
  assert.match(budgetExceeded({ budget, today: { tokens: 0, cost: 0 }, month: { tokens: 0, cost: 10 } })!, /本月/);
  const left = budgetRemainder({ budget, today: { tokens: 400, cost: 0.25 }, month: { tokens: 400, cost: 9.9 } })!;
  assert.ok(Math.abs(left.maxCost! - 0.1) < 1e-9); // the month's remainder is the smaller one
  assert.equal(left.maxTokens, 600);
  assert.equal(budgetRemainder({ budget: {}, today: { tokens: 0, cost: 0 }, month: { tokens: 0, cost: 0 } }), null);
});

test("profiles keep a valid budget and drop an empty one", () => {
  assert.deepEqual(normalizeProfile({ name: "a", budget: { dailyCost: 2 } }, "agent-x").budget, { dailyCost: 2 });
  assert.equal(normalizeProfile({ name: "a", budget: { dailyCost: 0 } }, "agent-x").budget, undefined);
  assert.throws(() => normalizeProfile({ name: "a", budget: { monthlyCost: "x" } }, "agent-x"), /费用预算/);
});

test("localDay is the server's local date", () => {
  const date = new Date(2026, 0, 2, 23, 59);
  assert.equal(localDay(date), "2026-01-02");
});
