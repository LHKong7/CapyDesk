/**
 * CapySpark's profile module (capyspark/modules/profile.ts): the
 * `<user_profile>` section, the tools for each access, the approval card a
 * read of an on-request entry raises in every approval mode (once, for the
 * conversation, refused), the limit on proposals per run and the web flag.
 */
import assert from "node:assert/strict";
import { before, test } from "node:test";

import type { ModuleContext } from "../capyspark/modules/types";
import { selectTools } from "../capyspark/tools/select";
import type { ToolDef } from "../capyspark/tools/types";
import type { ProfileReply, ProfileRequest } from "../lib/agent/approval-shared";
import { PROFILE_TOOLS } from "../lib/agent/agent-config";
import { REVIEW_ENTRY_TYPE } from "../lib/agent/approval-shared";
import type { HostReply, HostRequest } from "../lib/agent/capyspark-protocol";

// pi-ai (under capyspark/prompt.ts) is ES modules only and this file runs as CommonJS.
let profileModule: typeof import("../capyspark/modules/profile").profileModule;
let systemUpdate: typeof import("../capyspark/prompt").systemUpdate;

before(async () => {
  ({ profileModule } = await import("../capyspark/modules/profile"));
  ({ systemUpdate } = await import("../capyspark/prompt"));
});

type Permission = Extract<HostRequest, { kind: "permission" }>;

function context(answer: (request: ProfileRequest) => ProfileReply | null, options: { access?: "full" | "basic"; choice?: HostReply } = {}) {
  const requests: ProfileRequest[] = [];
  const cards: Permission[] = [];
  const entries: { type: string; data: unknown }[] = [];
  const session = {
    id: "0190a6f0-0000-7000-8000-000000000001",
    messages: [] as unknown[],
    appendCustomEntry: (type: string, data: unknown) => entries.push({ type, data }),
  };
  const host = {
    request: async (request: HostRequest) => {
      cards.push(request as Permission);
      return options.choice ?? { choice: "allow" };
    },
    server: async (request: ProfileRequest, fallback: unknown) => {
      requests.push(request);
      return answer(request) ?? fallback;
    },
  };
  const config = { agent: { id: "dev", name: "开发者" }, userProfile: options.access ?? "full" };
  return { requests, cards, entries, session, context: { config, host, session } as unknown as ModuleContext };
}

const run = (tool: ToolDef, args: Record<string, unknown>, id = "call-1") => tool.execute(id, args, { signal: new AbortController().signal } as never);
const named = (tools: ToolDef[], name: string) => tools.find((tool) => tool.name === name)!;
const textOf = (result: { content: { type: string; text?: string }[] }) => result.content.map((part) => part.text ?? "").join("");

test("no module when the access is off (or unset)", () => {
  const ctx = context(() => null).context;
  (ctx.config as { userProfile?: unknown }).userProfile = undefined;
  assert.equal(profileModule(ctx), null);
});

test("full gets read and propose, basic only propose; both unattended observers; the presets include them", () => {
  const full = profileModule(context(() => null).context)!;
  assert.deepEqual(full.tools!().map((tool) => tool.name), ["user_profile_read", "user_profile_propose"]);
  assert.deepEqual(full.tools!().map((tool) => tool.name).sort(), [...PROFILE_TOOLS].sort());
  assert.ok(full.tools!().every((tool) => tool.approval === "never" && tool.access === "observe"));
  const basic = profileModule(context(() => null, { access: "basic" }).context)!;
  assert.deepEqual(basic.tools!().map((tool) => tool.name), ["user_profile_propose"]);
  for (const preset of ["terminal", "readonly"] as const) {
    assert.deepEqual(selectTools(full.tools!(), { preset }).map((tool) => tool.name).sort(), [...PROFILE_TOOLS].sort(), preset);
  }
});

test("the section is asked as each run starts; without an answer the conversation keeps what it has", async () => {
  let text: string | null = "About the user…\n- Address the user as: 小孔";
  const { context: ctx, session, requests } = context((request) => (request.op === "profile_context" ? { ok: true, section: text, access: "full" } : null));
  const mod = profileModule(ctx)!;
  const first = await mod.promptSections!();
  assert.deepEqual(first, { user_profile: text });
  assert.deepEqual(requests, [{ op: "profile_context", session: session.id }]);
  session.messages.push(systemUpdate([], { user_profile: `<user_profile>\n${first.user_profile}\n</user_profile>` }, [])!);
  text = null;
  assert.deepEqual(await mod.promptSections!(), { user_profile: null });

  const silent = profileModule(Object.assign(context(() => ({ ok: false, error: "down" })).context, { session }))!;
  assert.deepEqual(await silent.promptSections!(), { user_profile: first.user_profile });
});

test("reading: an always-shown entry at once; an on-request one after the user's approval card, once or for the conversation", async () => {
  const answer = (request: ProfileRequest): ProfileReply | null => {
    if (request.op !== "profile_read") return null;
    if (request.entry === "报告格式") return { ok: true, text: "- [p-aaaaa1] 报告默认交 Word", details: { id: "p-aaaaa1" } };
    if (!request.approved) return { ok: true, approval: { id: "p-aaaaa2", title: "收件地址" } };
    return { ok: true, text: "- [p-aaaaa2] 收件地址: 北京市…", details: { id: "p-aaaaa2" } };
  };
  const once = context(answer);
  const read = named(profileModule(once.context)!.tools!(), "user_profile_read");
  assert.match(textOf(await run(read, { entry: "报告格式" })), /Word/);
  assert.equal(once.cards.length, 0);
  assert.match(textOf(await run(read, { entry: "收件地址" })), /北京市/);
  assert.equal(once.cards.length, 1);
  assert.equal(once.cards[0].title, "允许 开发者 读取你的「收件地址」吗？");
  assert.deepEqual(once.cards[0].choices, ["allow", "allow_session", "deny"]);
  assert.deepEqual(once.cards[0].labels, { allow: "允许一次", allow_session: "本次会话都允许", deny: "拒绝" });
  assert.deepEqual(once.requests.filter((request) => request.op === "profile_read").at(-1), { op: "profile_read", session: once.session.id, entry: "p-aaaaa2", approved: true });
  assert.deepEqual(once.entries.at(-1), { type: REVIEW_ENTRY_TYPE, data: { toolCallId: "call-1", toolName: "user_profile_read", mode: "user", decision: "allow", reason: "读取用户资料「收件地址」" } });
  // "允许一次": the next read asks again.
  await run(read, { entry: "收件地址" }, "call-2");
  assert.equal(once.cards.length, 2);

  // "本次会话都允许": not asked again until a new conversation starts.
  const always = context(answer, { choice: { choice: "allow_session" } });
  const mod = profileModule(always.context)!;
  const readAlways = named(mod.tools!(), "user_profile_read");
  await run(readAlways, { entry: "收件地址" });
  await run(readAlways, { entry: "收件地址" }, "call-2");
  assert.equal(always.cards.length, 1);
  mod.onSessionStart?.();
  await run(readAlways, { entry: "收件地址" }, "call-3");
  assert.equal(always.cards.length, 2);

  // Refused (or an unattended task, which the bridge answers "deny"), or cancelled.
  const denied = context(answer, { choice: { choice: "deny" } });
  await assert.rejects(run(named(profileModule(denied.context)!.tools!(), "user_profile_read"), { entry: "收件地址" }), /did not allow reading "收件地址"/);
  assert.equal(denied.requests.filter((request) => request.op === "profile_read" && request.approved).length, 0);
  assert.equal((denied.entries.at(-1)?.data as { decision: string }).decision, "deny");
  const cancelled = context(answer, { choice: { cancelled: true } });
  await assert.rejects(run(named(profileModule(cancelled.context)!.tools!(), "user_profile_read"), { entry: "收件地址" }), /cancelled/);
});

test("proposals: sent as given, at most three a run, marked when the conversation read web pages; refusals are errors", async () => {
  const { context: ctx, session, requests } = context((request) =>
    request.op === "profile_propose" ? (request.text === "bad" ? { ok: false, error: "This looks like a password." } : { ok: true, text: "Proposed (pp-aaaaaa). It is NOT saved yet." }) : null);
  const mod = profileModule(ctx)!;
  const propose = named(mod.tools!(), "user_profile_propose");
  mod.beforeRun?.();
  assert.match(textOf(await run(propose, { kind: "preference", title: "报告格式", text: "报告默认交 Word", quote: "以后都给我 Word", replaces: "p-aaaaa1", visibility: "always" })), /NOT saved/);
  assert.deepEqual(requests.at(-1), {
    op: "profile_propose", session: session.id, kind: "preference", text: "报告默认交 Word", title: "报告格式", replaces: "p-aaaaa1", quote: "以后都给我 Word", visibility: "always",
  });
  await assert.rejects(run(propose, { kind: "fact", text: "bad", quote: "x" }), /password/);
  session.messages.push({ role: "assistant", content: [{ type: "toolCall", id: "c", name: "browser_navigate", arguments: {} }] });
  await run(propose, { kind: "fact", text: "用户住在杭州", quote: "我在杭州" });
  assert.equal((requests.at(-1) as { web?: boolean }).web, true);
  await assert.rejects(run(propose, { kind: "fact", text: "第四条", quote: "x" }), /already made 3 proposals/);
  mod.beforeRun?.();
  await run(propose, { kind: "fact", text: "下一轮", quote: "x" });
});
