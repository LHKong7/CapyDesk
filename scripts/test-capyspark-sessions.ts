/**
 * CapySpark's sessions module (capyspark/modules/sessions.ts): the
 * `<parallel_sessions>` section and the sessions_list / session_send tools,
 * offered only while the agent has other chat tabs open.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { describeSibling, NOTES_PER_RUN, parallelSessionsGuide, sessionsModule } from "../capyspark/modules/sessions";
import type { ModuleContext } from "../capyspark/modules/types";
import { selectTools } from "../capyspark/tools/select";
import type { ToolDef } from "../capyspark/tools/types";
import type { SessionsReply, SessionsRequest, SiblingSession } from "../lib/agent/approval-shared";

const sibling = (fields: Partial<SiblingSession> = {}): SiblingSession => ({
  id: "dev",
  label: "会话 1",
  title: "整理发票",
  status: "running",
  files: [],
  ...fields,
});

function context(answer: (request: SessionsRequest) => SessionsReply | null, groupId?: string, parallelSessions = true) {
  const requests: SessionsRequest[] = [];
  const host = {
    request: async () => ({}),
    server: async (request: SessionsRequest, fallback: unknown) => {
      requests.push(request);
      return answer(request) ?? fallback;
    },
  };
  const config = { agent: { id: "c-1-dev", name: "开发者", ...(groupId ? { groupId } : {}) }, ...(parallelSessions ? { parallelSessions } : {}) };
  return { requests, context: { config, host } as unknown as ModuleContext };
}

const run = (tool: ToolDef, args: Record<string, unknown>) =>
  tool.execute("call-1", args, { signal: new AbortController().signal } as never);
const textOf = (result: { content: { type: string; text?: string }[] }) => result.content.map((part) => part.text ?? "").join("");

test("describeSibling: status, step, the files of its run and when it was last active", () => {
  assert.equal(describeSibling(sibling()), '- id "dev" (会话 1, "整理发票"): working');
  assert.equal(
    describeSibling(sibling({ status: "waiting", step: "终端命令: npm test", files: ["项目/a.ts", "项目/b.ts"] })),
    '- id "dev" (会话 1, "整理发票"): working, waiting for the user to approve something\n  current step: 终端命令: npm test\n  changed in this run so far: 项目/a.ts, 项目/b.ts',
  );
  const now = Date.now();
  assert.equal(
    describeSibling(sibling({ id: "c-2-dev", label: "会话 3", title: null, status: "idle", files: ["项目/c.md"], activeAt: now - 5 * 60_000 }), now),
    '- id "c-2-dev" (会话 3, no conversation yet): idle\n  changed in its latest run: 项目/c.md\n  last active 5 min ago',
  );
  assert.match(describeSibling(sibling({ status: "stopped", activeAt: now - 3 * 3600_000 }), now), /idle \(not running\)\n {2}last active 3 h ago/);
});

test("the section: only with other tabs; says notes are not the user's requests", () => {
  assert.equal(parallelSessionsGuide({ ok: true, self: { id: "dev", label: "会话 1" }, siblings: [] }), null);
  const guide = parallelSessionsGuide({ ok: true, self: { id: "c-1-dev", label: "会话 2" }, siblings: [sibling()] })!;
  assert.match(guide, /This one is 会话 2\./);
  assert.match(guide, /- id "dev" \(会话 1, "整理发票"\): working/);
  assert.match(guide, /\[来自「…」的留言\]/);
  assert.match(guide, /not as new requests from the user/);
});

test("the module: no section and no tools without other tabs, none at all for group members", async () => {
  assert.equal(sessionsModule(context(() => null, "g1").context), null);

  let siblings: SiblingSession[] = [];
  const { context: ctx, requests } = context((request) => (request.op === "sessions_context" ? { ok: true, self: { id: "c-1-dev", label: "会话 2" }, siblings } : null));
  const mod = sessionsModule(ctx)!;
  assert.deepEqual(mod.tools!(), [], "nothing before the first run");
  assert.deepEqual(await mod.promptSections!(), { parallel_sessions: null });
  assert.deepEqual(mod.tools!(), []);

  siblings = [sibling()];
  const sections = await mod.promptSections!();
  assert.match(String(sections.parallel_sessions), /This one is 会话 2/);
  assert.deepEqual(mod.tools!().map((tool) => tool.name), ["sessions_list", "session_send"]);
  assert.ok(mod.tools!().every((tool) => tool.approval === "never" && tool.access === "observe"));
  assert.deepEqual(requests.map((request) => request.op), ["sessions_context", "sessions_context"]);

  // The read-only and terminal presets keep them; a custom list must name them.
  for (const preset of ["readonly", "terminal"] as const) {
    assert.deepEqual(selectTools(mod.tools!(), { preset }).map((tool) => tool.name), ["sessions_list", "session_send"], preset);
  }
  assert.deepEqual(selectTools(mod.tools!(), { custom: ["read"] }), []);

  // A server that doesn't know the request (an agent test's host): no section.
  const unknown = sessionsModule(context(() => ({ ok: false, error: "unknown request" })).context)!;
  assert.deepEqual(await unknown.promptSections!(), { parallel_sessions: null });
  assert.deepEqual(unknown.tools!(), []);
});

test("the server is asked only while the agent has other tabs (configure turns it on and off)", async () => {
  const { context: ctx, requests } = context(() => ({ ok: true, self: { id: "dev", label: "会话 1" }, siblings: [sibling({ id: "c-1-dev", label: "会话 2" })] }), undefined, false);
  const mod = sessionsModule(ctx)!;
  assert.deepEqual(await mod.promptSections!(), { parallel_sessions: null });
  assert.deepEqual(requests, [], "a lone tab's runs ask nothing");
  mod.onConfigure!({ model: { provider: "x", id: "y" } } as never);
  assert.deepEqual(await mod.promptSections!(), { parallel_sessions: null });
  assert.deepEqual(requests, []);

  mod.onConfigure!({ parallelSessions: true });
  assert.match(String((await mod.promptSections!()).parallel_sessions), /- id "c-1-dev" \(会话 2/);
  assert.equal(requests.length, 1);
  assert.deepEqual(mod.tools!().map((tool) => tool.name), ["sessions_list", "session_send"]);

  // The other tabs closed: the tools go at once, the section with the next run.
  mod.onConfigure!({ parallelSessions: false });
  assert.deepEqual(mod.tools!(), []);
  assert.deepEqual(await mod.promptSections!(), { parallel_sessions: null });
  assert.equal(requests.length, 1);
});

test("sessions_list asks again; session_send passes the note on and keeps to the limit per run", async () => {
  let siblings: SiblingSession[] = [sibling()];
  const replies: Record<string, SessionsReply> = { "dev": { ok: true, delivered: "now" }, "c-2-dev": { ok: true, delivered: "queued" } };
  const { context: ctx, requests } = context((request) => {
    if (request.op === "sessions_context") return { ok: true, self: { id: "c-1-dev", label: "会话 2" }, siblings };
    return (request.op === "session_send" && replies[request.to]) || { ok: false, error: "No other session has the id \"x\"" };
  });
  const mod = sessionsModule(ctx)!;
  await mod.promptSections!();
  const [list, send] = mod.tools!();

  siblings = [sibling({ status: "idle" }), sibling({ id: "c-2-dev", label: "会话 3", title: null, status: "stopped" })];
  const listed = await run(list, {});
  assert.match(textOf(listed), /^This is 会话 2\. Other sessions:\n- id "dev" \(会话 1, "整理发票"\): idle\n- id "c-2-dev" \(会话 3, no conversation yet\): idle \(not running\)$/);
  assert.deepEqual((listed.details as { siblings: SiblingSession[] }).siblings.length, 2);

  assert.equal(textOf(await run(send, { to: "dev", text: "我在改 a.ts" })), "Note delivered.");
  assert.match(textOf(await run(send, { to: "c-2-dev", text: "看一下 b.ts" })), /isn't running; it will read the note when it next starts/);
  await assert.rejects(run(send, { to: "x", text: "hi" }), /No other session has the id/);
  await assert.rejects(run(send, { to: "dev" }), /Give `to` and `text`/);
  assert.deepEqual(requests.filter((request) => request.op === "session_send")[0], { op: "session_send", to: "dev", text: "我在改 a.ts" });

  for (let i = 2; i < NOTES_PER_RUN; i++) await run(send, { to: "dev", text: `${i}` });
  await assert.rejects(run(send, { to: "dev", text: "one more" }), new RegExp(`already sent ${NOTES_PER_RUN} notes`));
  await mod.beforeRun!();
  assert.equal(textOf(await run(send, { to: "dev", text: "next run" })), "Note delivered.");

  // Once the other tabs are closed, the tools go with the next look.
  siblings = [];
  assert.equal(textOf(await run(list, {})), "No other sessions are open now.");
  assert.deepEqual(mod.tools!(), []);
});
