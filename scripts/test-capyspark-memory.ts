/**
 * CapySpark's memory module (capyspark/modules/memory.ts): the
 * `<agent_memory>` and `<recent_sessions>` sections, the tools a chat gets
 * and the ones a group member or task gets, the revisions it remembers so
 * the model names only ids, the limit on changes per run and the web flag.
 */
import assert from "node:assert/strict";
import { before, test } from "node:test";

import type { ModuleContext } from "../capyspark/modules/types";
import { selectTools } from "../capyspark/tools/select";
import type { ToolDef } from "../capyspark/tools/types";
import type { MemoryReply, MemoryRequest } from "../lib/agent/approval-shared";
import { MEMORY_TOOLS, RECALL_TOOLS } from "../lib/agent/agent-config";

// pi-ai (under capyspark/prompt.ts) is ES modules only and this file runs as CommonJS.
let CHANGES_PER_RUN: typeof import("../capyspark/modules/memory").CHANGES_PER_RUN;
let memoryModule: typeof import("../capyspark/modules/memory").memoryModule;
let systemUpdate: typeof import("../capyspark/prompt").systemUpdate;

before(async () => {
  ({ CHANGES_PER_RUN, memoryModule } = await import("../capyspark/modules/memory"));
  ({ systemUpdate } = await import("../capyspark/prompt"));
});

function context(answer: (request: MemoryRequest) => MemoryReply | null, writable = true) {
  const requests: MemoryRequest[] = [];
  const session = { id: "0190a6f0-0000-7000-8000-000000000001", messages: [] as unknown[] };
  const host = {
    request: async () => ({}),
    server: async (request: MemoryRequest, fallback: unknown) => {
      requests.push(request);
      return answer(request) ?? fallback;
    },
  };
  const config = { agent: { id: "dev", name: "开发者" }, memory: { writable } };
  return { requests, session, context: { config, host, session } as unknown as ModuleContext };
}

const run = (tool: ToolDef, args: Record<string, unknown>) => tool.execute("call-1", args, { signal: new AbortController().signal } as never);
const named = (tools: ToolDef[], name: string) => tools.find((tool) => tool.name === name)!;
const textOf = (result: { content: { type: string; text?: string }[] }) => result.content.map((part) => part.text ?? "").join("");

const memoryReply = (memory: string | null, recent: string | null, revisions: Record<string, number> = {}): MemoryReply =>
  ({ ok: true, memory, recent, writable: true, revisions });

test("no module without memory in the configuration", () => {
  const ctx = context(() => null).context;
  (ctx.config as { memory?: unknown }).memory = undefined;
  assert.equal(memoryModule(ctx), null);
});

test("a chat writes, a group member or task reads; every tool is unattended and observes", () => {
  const chat = memoryModule(context(() => null).context)!;
  assert.deepEqual(chat.tools!().map((tool) => tool.name), ["memory_save", "memory_forget", "memory_search", "session_search", "session_read"]);
  assert.ok(chat.tools!().every((tool) => tool.approval === "never" && tool.access === "observe"));
  const member = memoryModule(context(() => null, false).context)!;
  assert.deepEqual(member.tools!().map((tool) => tool.name), ["memory_search", "session_search", "session_read"]);
  assert.deepEqual([...MEMORY_TOOLS, ...RECALL_TOOLS].sort(), chat.tools!().map((tool) => tool.name).sort());
  // The presets that pick tools by name include them.
  for (const preset of ["terminal", "readonly"] as const) {
    assert.deepEqual(selectTools(chat.tools!(), { preset }).map((tool) => tool.name).sort(), chat.tools!().map((tool) => tool.name).sort(), preset);
  }
});

test("the sections: memory asked as each run starts; earlier conversations kept as the conversation first got them", async () => {
  let memory = "Notes.\n\n- [m-aaaaaa, fact] 测试命令: npm test";
  let recent: string | null = "- 2026-12-13 \"整理发票\": done (session x)";
  const { context: ctx, session, requests } = context((request) => (request.op === "memory_context" ? memoryReply(memory, recent, { "m-aaaaaa": 2 }) : null));
  const mod = memoryModule(ctx)!;
  const first = await mod.promptSections!();
  assert.deepEqual(first, { agent_memory: memory, recent_sessions: recent });
  assert.deepEqual(requests, [{ op: "memory_context", session: session.id }]);

  // The conversation now has both sections; the next run gets new memory but the same list.
  session.messages.push(systemUpdate([], { agent_memory: `<agent_memory>\n${first.agent_memory}\n</agent_memory>`, recent_sessions: `<recent_sessions>\n${first.recent_sessions}\n</recent_sessions>` }, [])!);
  memory = "Notes.\n\n- [m-aaaaaa, fact] 测试命令: npm run test";
  recent = "- 2026-12-14 \"另一个\": done (session y)";
  assert.deepEqual(await mod.promptSections!(), { agent_memory: memory, recent_sessions: "- 2026-12-13 \"整理发票\": done (session x)" });

  // Without an answer from the server, the conversation keeps what it has.
  const silent = memoryModule(Object.assign(context(() => ({ ok: false, error: "down" })).context, { session }))!;
  assert.deepEqual(await silent.promptSections!(), { agent_memory: first.agent_memory, recent_sessions: first.recent_sessions });
});

test("changes: by id with the revision seen; an unseen id is refused; at most ten a run", async () => {
  const { context: ctx, requests } = context((request) => {
    if (request.op === "memory_context") return memoryReply("…", null, { "m-aaaaaa": 3 });
    if (request.op === "memory_search") return { ok: true, text: "Memory entries…", details: { revisions: { "m-bbbbbb": 1 } } };
    if (request.op === "memory_save") return { ok: true, text: "Saved", details: { id: request.id ?? "m-cccccc", revision: (request.revision ?? 0) + 1, revisions: { [request.id ?? "m-cccccc"]: (request.revision ?? 0) + 1 } } };
    if (request.op === "memory_forget") return { ok: true, text: "Archived", details: { revisions: { [request.id]: (request.revision ?? 0) + 1 } } };
    return null;
  });
  const mod = memoryModule(ctx)!;
  const tools = mod.tools!();
  mod.beforeRun?.();
  await assert.rejects(run(named(tools, "memory_save"), { id: "m-aaaaaa", kind: "fact", title: "t", text: "x" }), /Read entry m-aaaaaa first/);
  await mod.promptSections!();
  await run(named(tools, "memory_save"), { id: "m-aaaaaa", kind: "fact", title: "t", text: "x" });
  assert.deepEqual(requests.at(-1), { op: "memory_save", session: ctx.session.id, id: "m-aaaaaa", revision: 3, kind: "fact", title: "t", body: "x" });
  // Its own change is the revision it knows now.
  await run(named(tools, "memory_save"), { id: "m-aaaaaa", kind: "fact", title: "t", text: "y", pinned: true, scope: "workspace:ws-1", expires: "2026-12-31" });
  assert.deepEqual(requests.at(-1), { op: "memory_save", session: ctx.session.id, id: "m-aaaaaa", revision: 4, kind: "fact", title: "t", body: "y", pinned: true, scope: "workspace:ws-1", expires: "2026-12-31" });
  // A search shows others.
  await run(named(tools, "memory_search"), { query: "发票", kind: "todo" });
  assert.deepEqual(requests.at(-1), { op: "memory_search", session: ctx.session.id, query: "发票", kinds: ["todo"] });
  await run(named(tools, "memory_forget"), { id: "m-bbbbbb", reason: "done" });
  assert.deepEqual(requests.at(-1), { op: "memory_forget", session: ctx.session.id, id: "m-bbbbbb", revision: 1, reason: "done" });
  // A new entry needs no id; the limit counts every change.
  for (let i = 3; i < CHANGES_PER_RUN; i++) await run(named(tools, "memory_save"), { kind: "fact", title: `n${i}`, text: "x" });
  await assert.rejects(run(named(tools, "memory_save"), { kind: "fact", title: "one too many", text: "x" }), /already changed memory 10 times/);
  mod.beforeRun?.();
  await run(named(tools, "memory_save"), { kind: "fact", title: "next run", text: "x" });
});

test("a refusal from the server is the tool's error; a conversation that read web pages says so", async () => {
  const { context: ctx, session, requests } = context((request) =>
    request.op === "memory_save" ? (request.title === "secret" ? { ok: false, error: "Memory never keeps passwords, keys or tokens." } : { ok: true, text: "Saved" }) : null);
  const mod = memoryModule(ctx)!;
  const save = named(mod.tools!(), "memory_save");
  await assert.rejects(run(save, { kind: "fact", title: "secret", text: "token: x" }), /never keeps passwords/);
  session.messages.push({ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "browser_navigate", arguments: { url: "https://example.com" } }] });
  assert.equal(textOf(await run(save, { kind: "fact", title: "from the web", text: "x" })), "Saved");
  assert.equal((requests.at(-1) as { web?: boolean }).web, true);
});

test("recall tools: session_search and session_read", async () => {
  const { context: ctx, requests } = context((request) => ({ ok: true, text: request.op }));
  const tools = memoryModule(ctx)!.tools!();
  await assert.rejects(run(named(tools, "session_search"), { query: " " }), /Give words/);
  assert.equal(textOf(await run(named(tools, "session_search"), { query: "发票" })), "session_search");
  await run(named(tools, "session_read"), { session: " abc ", turn: 3, from: "start" });
  assert.deepEqual(requests.at(-1), { op: "session_read", session: ctx.session.id, target: "abc", turn: 3, from: "start" });
});

test("a dream's tidying run: saves cite conversations and never pin, no earlier-conversations list, more changes a run", async () => {
  const { context: ctx, requests } = context((request) => {
    if (request.op === "memory_context") return memoryReply("…", "- recent", { "m-aaaaaa": 2 });
    if (request.op === "memory_save") return { ok: true, text: "Saved" };
    return null;
  });
  (ctx.config as { memory: unknown }).memory = { writable: true, dream: { changes: 12 } };
  const mod = memoryModule(ctx)!;
  const save = named(mod.tools!(), "memory_save");
  const schema = save.parameters as { required: string[]; properties: Record<string, unknown> };
  assert.deepEqual(schema.required, ["kind", "title", "text", "sessions"]);
  assert.ok(schema.properties.sessions && !schema.properties.pinned);
  assert.match(save.description, /Cite the conversations/);
  // The run starts with the memory; earlier conversations come in its first message instead.
  assert.deepEqual(await mod.promptSections!(), { agent_memory: "…", recent_sessions: null });
  mod.beforeRun?.();
  await run(save, { id: "m-aaaaaa", kind: "fact", title: "t", text: "x", pinned: true, sessions: ["s1", 3, "s2"] });
  assert.deepEqual(requests.at(-1), { op: "memory_save", session: ctx.session.id, id: "m-aaaaaa", revision: 2, kind: "fact", title: "t", body: "x", pinned: true, sessions: ["s1", "s2"] });
  for (let i = 1; i < 12; i++) await run(save, { kind: "fact", title: `n${i}`, text: "x", sessions: ["s1"] });
  await assert.rejects(run(save, { kind: "fact", title: "one too many", text: "x", sessions: ["s1"] }), /already changed memory 12 times/);
});

test("dream_suggest: only in a dream; a task or a skill for the wake report, at most five a run", async () => {
  const { dreamModule, SUGGESTIONS_PER_RUN } = await import("../capyspark/modules/dream");
  const plain = context(() => null);
  assert.equal(dreamModule(plain.context), null);
  const { context: ctx, requests } = context((request) => (String(request.op) === "dream_suggest" ? ({ ok: true, text: "Suggested" } as unknown as MemoryReply) : null));
  (ctx.config as { memory: unknown }).memory = { writable: true, dream: { changes: 40 } };
  const mod = dreamModule(ctx)!;
  const [suggest] = mod.tools!();
  assert.equal(suggest.name, "dream_suggest");
  assert.equal(suggest.approval, "never");
  await assert.rejects(run(suggest, { kind: "agent", title: "x", reason: "y" }), /kind must be task or skill/);
  await assert.rejects(run(suggest, { kind: "task", title: " ", reason: "y" }), /title and a reason/);
  mod.beforeRun?.();
  assert.equal(textOf(await run(suggest, { kind: "task", title: " 周报 ", reason: "每周一都要", prompt: "写周报", schedule: "0 9 * * 1" })), "Suggested");
  assert.deepEqual(requests.at(-1), { op: "dream_suggest", session: ctx.session.id, kind: "task", title: "周报", reason: "每周一都要", prompt: "写周报", schedule: "0 9 * * 1" });
  for (let i = 1; i < SUGGESTIONS_PER_RUN; i++) await run(suggest, { kind: "skill", title: `s${i}`, reason: "r" });
  await assert.rejects(run(suggest, { kind: "skill", title: "one more", reason: "r" }), /At most 5 suggestions/);
  // A refusal from the server is the tool's error.
  const refused = context(() => ({ ok: false, error: "\"x\" is not a five-field cron schedule." }));
  (refused.context.config as { memory: unknown }).memory = { writable: true, dream: { changes: 40 } };
  await assert.rejects(run(dreamModule(refused.context)!.tools!()[0], { kind: "task", title: "t", reason: "r", schedule: "x" }), /cron/);
});
