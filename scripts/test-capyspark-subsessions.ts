/**
 * CapySpark's subsessions module (capyspark/modules/subsessions.ts): the
 * session_spawn and session_wait tools of an agent's chat, the
 * `<sub_session>` section of a sub-session, the limit per run, and the run
 * budget shared with sub-sessions (capyspark/session.ts: runBudget,
 * addRunUsage).
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { describeResult, subSessionGuide, subSessionsModule } from "../capyspark/modules/subsessions";
import type { ModuleContext } from "../capyspark/modules/types";
import { selectTools } from "../capyspark/tools/select";
import type { ToolDef } from "../capyspark/tools/types";
import { SUBSESSION_LIMITS } from "../lib/agent/agent-config";
import type { SessionsReply, SessionsRequest, SubSessionResult } from "../lib/agent/approval-shared";
import type { RunBudget } from "../lib/agent/capyspark-protocol";

interface Fake {
  requests: SessionsRequest[];
  added: { tokens: number; cost: number }[];
  context: ModuleContext;
  run: { budget: RunBudget | null; used: { tokens: number; cost: number } } | null;
}

function fake(answer: (request: SessionsRequest) => SessionsReply | null, config: Record<string, unknown> = { subSessions: true }): Fake {
  const state: Fake = { requests: [], added: [], context: null as never, run: null };
  const host = {
    request: async () => ({}),
    server: async (request: SessionsRequest, fallback: unknown) => {
      state.requests.push(request);
      return answer(request) ?? fallback;
    },
  };
  const session = {
    runBudget: () => state.run,
    addRunUsage: (tokens: number, cost: number) => { state.added.push({ tokens, cost }); },
  };
  state.context = { config: { agent: { id: "dev", name: "开发者" }, ...config }, host, session } as unknown as ModuleContext;
  return state;
}

const call = (tool: ToolDef, args: Record<string, unknown>) =>
  tool.execute("call-1", args, { signal: new AbortController().signal } as never);
const textOf = (result: { content: { type: string; text?: string }[] }) => result.content.map((part) => part.text ?? "").join("");

const result = (fields: Partial<SubSessionResult> = {}): SubSessionResult => ({
  id: "c-9-dev", title: "查资料", status: "done", answer: "找到了", files: [], usage: { tokens: 1200, cost: 0.004 }, run: 1, ...fields,
});

test("the module: tools for the agent's chats with sub-sessions on; none in groups; a sub-session gets only its section", () => {
  assert.equal(subSessionsModule(fake(() => null, {}).context), null);
  assert.equal(subSessionsModule(fake(() => null, { subSessions: true, agent: { id: "g-1-dev", name: "开发者", groupId: "g1" } }).context), null);
  const mod = subSessionsModule(fake(() => null).context)!;
  const tools = mod.tools!();
  assert.deepEqual(tools.map((tool) => tool.name), ["session_spawn", "session_wait"]);
  assert.equal(tools[0].approval, "review");
  assert.equal(tools[1].approval, "never");
  // The terminal preset keeps them; read-only doesn't (a sub-session can change files).
  assert.deepEqual(selectTools(tools, { preset: "terminal" }).map((tool) => tool.name), ["session_spawn", "session_wait"]);
  assert.deepEqual(selectTools(tools, { preset: "readonly" }), []);

  const sub = subSessionsModule(fake(() => null, { subSession: { parent: "dev", parentLabel: "会话 1 (\"整理报告\")", title: "查资料" } }).context)!;
  assert.equal(sub.tools, undefined);
  const section = String((sub.promptSections!() as Record<string, string>).sub_session);
  assert.match(section, /You are working as a sub-session: 会话 1 \("整理报告"\)/);
  assert.match(section, /"查资料"/);
  assert.match(section, /not from the user/);
  assert.match(section, /can't start sub-sessions/);
  assert.equal(subSessionGuide({ parentLabel: "会话 2", title: "x" }).split("\n").length, 5);
});

test("session_spawn: checks its input, passes the task on, keeps to the limit per run", async () => {
  let next = 9;
  const state = fake((request) => {
    if (request.op !== "subsession_spawn") return null;
    if (request.title === "满") return { ok: false, error: "No run slot is free on this machine for a sub-session now." };
    const id = `c-${next++}-dev`;
    return { ok: true, spawned: { id, label: `子会话「${request.title}」`, title: request.title } };
  });
  const mod = subSessionsModule(state.context)!;
  const [spawn] = mod.tools!();
  await assert.rejects(call(spawn, { title: "  ", task: "x" }), /title and a task/);
  await assert.rejects(call(spawn, { title: "t".repeat(SUBSESSION_LIMITS.title + 1), task: "x" }), /at most 60 characters/);
  await assert.rejects(call(spawn, { title: "t", task: "x".repeat(SUBSESSION_LIMITS.task + 1) }), /put longer material in a file/);
  // No slot: the server's reason, and it doesn't count.
  await assert.rejects(call(spawn, { title: "满", task: "x" }), /No run slot/);

  const first = await call(spawn, { title: "  查  资料 ", task: " 看看 README ", desktop: true });
  assert.match(textOf(first), /^Started sub-session "c-9-dev" \("查 资料"\)\. .*session_wait.*\(1 of 3 this run\.\)$/);
  assert.deepEqual(first.details, { id: "c-9-dev", label: "子会话「查 资料」", title: "查 资料" });
  assert.deepEqual(state.requests.at(-1), { op: "subsession_spawn", title: "查 资料", task: "看看 README", desktop: true });
  await call(spawn, { title: "二", task: "x" });
  await call(spawn, { title: "三", task: "x" });
  await assert.rejects(call(spawn, { title: "四", task: "x" }), /already started 3 sub-sessions in this run/);
  await mod.beforeRun!();
  assert.match(textOf(await call(spawn, { title: "四", task: "x" })), /\(1 of 3 this run\.\)/);
});

test("session_spawn: passes what the run's budget has left; refuses once it is used up", async () => {
  const state = fake((request) => (request.op === "subsession_spawn" ? { ok: true, spawned: { id: "c-9-dev", label: "子会话「a」", title: "a" } } : null));
  const [spawn] = subSessionsModule(state.context)!.tools!();
  state.run = { budget: { maxTokens: 10_000, maxCost: 1 }, used: { tokens: 4000, cost: 0.25 } };
  await call(spawn, { title: "a", task: "x" });
  assert.deepEqual(state.requests.at(-1), { op: "subsession_spawn", title: "a", task: "x", desktop: false, budget: { maxTokens: 6000, maxCost: 0.75 } });
  // No budget: none passed.
  state.run = { budget: null, used: { tokens: 1, cost: 0 } };
  await call(spawn, { title: "a", task: "x" });
  assert.equal("budget" in state.requests.at(-1)!, false);
  state.run = { budget: { maxCost: 0.5 }, used: { tokens: 1, cost: 0.5 } };
  await assert.rejects(call(spawn, { title: "a", task: "x" }), /budget is used up/);
});

test("session_wait: asks the server, reports each, and adds what finished ones used to the run once", async () => {
  let results: SubSessionResult[] = [result({ status: "working", answer: null, step: "终端命令: npm test", usage: null, run: 0 }), result({ id: "c-10-dev", title: "写摘要", files: ["报告/a.md"] })];
  const state = fake((request) => (request.op === "subsession_wait" ? { ok: true, results } : null));
  const [, wait] = subSessionsModule(state.context)!.tools!();
  await assert.rejects(call(wait, { ids: [] }), /Give the ids/);
  await assert.rejects(call(wait, { ids: Array.from({ length: 13 }, (_, i) => `c-${i}-dev`) }), /at most 12/);

  const first = await call(wait, { ids: ["c-9-dev", "c-10-dev", "c-9-dev"], timeout_seconds: 99_999 });
  assert.deepEqual(state.requests.at(-1), { op: "subsession_wait", ids: ["c-9-dev", "c-10-dev"], timeoutMs: SUBSESSION_LIMITS.wait.max * 1000 });
  const text = textOf(first);
  assert.match(text, /^1 of 2 still working after 1800 s\./);
  assert.match(text, /## "查资料" \(id "c-9-dev"\): still working\nCurrent step: 终端命令: npm test/);
  assert.match(text, /## "写摘要" \(id "c-10-dev"\): done\nIts answer:\n找到了\nFiles it changed: 报告\/a\.md\nIt used 1,200 tokens \(\$0\.0040\)\./);
  assert.deepEqual(state.added, [{ tokens: 1200, cost: 0.004 }]);

  // Waiting again: the one that finished now counts, the other not twice.
  results = [result(), result({ id: "c-10-dev", title: "写摘要" })];
  const second = await call(wait, { ids: ["c-9-dev", "c-10-dev"] });
  assert.match(textOf(second), /^All 2 done\./);
  assert.deepEqual(state.requests.at(-1), { op: "subsession_wait", ids: ["c-9-dev", "c-10-dev"], timeoutMs: SUBSESSION_LIMITS.wait.default * 1000 });
  assert.deepEqual(state.added, [{ tokens: 1200, cost: 0.004 }, { tokens: 1200, cost: 0.004 }]);
  // Its next run counts again.
  results = [result({ run: 2, usage: { tokens: 10, cost: 0 } })];
  await call(wait, { ids: ["c-9-dev"] });
  assert.equal(state.added.length, 3);

  const refused = fake(() => ({ ok: false, error: "Not sub-sessions you started" }));
  await assert.rejects(call(subSessionsModule(refused.context)!.tools!()[1], { ids: ["x"] }), /Not sub-sessions you started/);
});

test("describeResult: stopped, failed and closed ones say why", () => {
  assert.equal(describeResult(result({ status: "stopped", reason: "the run's budget was used up", answer: null, usage: null })), '## "查资料" (id "c-9-dev"): stopped (the run\'s budget was used up)\nIt gave no answer.');
  assert.match(describeResult(result({ status: "error", reason: "429" })), /: failed \(429\)/);
  assert.match(describeResult(result({ status: "closed", answer: null, usage: null })), /: closed before it answered\nIt gave no answer\.$/);
  assert.match(describeResult(result({ usage: { tokens: 0, cost: 0 } })), /找到了$/);
});
