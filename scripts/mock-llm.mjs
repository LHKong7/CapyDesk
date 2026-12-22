#!/usr/bin/env node
/**
 * Mock LLM for trying CapyDesk without an API key.
 *
 * Serves an OpenAI-compatible streaming /v1/chat/completions endpoint that
 * replays scripted tool calls, so the whole pipeline (chat → pi → tools →
 * desktop) runs for real; only the model's decisions are canned.
 *
 *   npm run mock:llm -- --install   # register "mock/mock-agent" with pi, then serve
 *   npm run mock:llm                # serve only (default port 4010)
 *
 * In the chat:
 *   - send "演示" (or "demo") for a guided tour that uses every desktop tool;
 *   - send `PLAN: [{"tool":"bash","args":{"command":"ls"}}, {"say":"done"}]`
 *     to script exact steps ({"tool", "args", "note"?} or {"say"}; a step
 *     {"tools": [{"tool", "args"}, …], "note"?} makes several tool calls in
 *     one reply, which run in parallel). When the
 *     message holds several plans (a group member's delivered messages), the
 *     last one wins; a plan quoted inside another plan's text is not counted,
 *     so `{"say":"@开发者 PLAN: [...]"}` scripts what the next member does;
 *   - the agent test's model tasks (测试 → 模型实测, lib/agent/agent-test.ts) are
 *     done as a real model would, so the whole test passes without a key;
 *   - a message with audio (voice input through a model, lib/agent/voice.ts)
 *     gets "（mock 语音识别）收到 N 秒的录音。", and POST /v1/audio/transcriptions
 *     answers like a speech-to-text API, naming the model and language it got;
 *   - anything else gets a short canned reply.
 * Requests from the 智能体自审 reviewer are answered with allow, or deny when
 * the proposed action contains "rm -rf" or "DENY".
 * Dreams (lib/memory/dream.ts): a review call gets a summary in the asked
 * format whose preferences are the user's lines that say 记住/喜欢/不要/
 * remember/prefer/always (and the previous summary's); the tidying run
 * ("Dream of …") saves each of those as a preference citing its session,
 * unless memory has the title already, then says what it did. A PLAN in a
 * quoted line scripts the tidying run instead.
 *
 * Options: --port <n> (4010), --delay <ms> pause before each reply (500),
 *          --install, --dir <pi agent dir> (.capydesk/pi)
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { parseArgs } from "node:util";

const { values: opts } = parseArgs({
  options: {
    port: { type: "string", default: "4010" },
    delay: { type: "string", default: "500" },
    install: { type: "boolean", default: false },
    dir: { type: "string" },
  },
});
const port = Number(opts.port);
const delay = Number(opts.delay);
const log = (...args) => console.log("[mock-llm]", ...args);

const DEMO = [
  { note: "好的，我先看看桌面现在的样子。", tool: "screenshot", args: {} },
  {
    note: "先在 Agent 终端里查看系统信息。",
    tool: "bash",
    args: { command: "uname -srm && df -h / | tail -1 && mkdir -p ~/capydesk-demo && ls ~ | head" },
  },
  {
    note: "写一个笔记文件。",
    tool: "write",
    args: {
      path: "capydesk-demo/notes.txt",
      content: "CapyDesk 演示笔记\n\n- 待办：看 agent 操作桌面\n- 心情：不错\n",
    },
  },
  {
    note: "改一下笔记里的一行，终端里会显示 diff。",
    tool: "edit",
    args: {
      path: "capydesk-demo/notes.txt",
      edits: [{ oldText: "- 待办：看 agent 操作桌面", newText: "- 已完成：看 agent 操作桌面 ✓" }],
    },
  },
  {
    note: "用文件管理器打开这个文件夹。",
    tool: "open_app",
    args: { command: "thunar ~/capydesk-demo", wait_seconds: 2 },
  },
  {
    note: "再打开一个终端，演示键盘输入。",
    tool: "open_app",
    args: { command: "xfce4-terminal --title=演示终端 --geometry=70x14+860+520", wait_seconds: 2 },
  },
  { note: "输入一条命令……", tool: "type_text", args: { text: "cat ~/capydesk-demo/notes.txt" } },
  { note: "回车执行。", tool: "press_keys", args: { keys: "Return" } },
  {
    note: "最后右键点一下桌面空白处，看看菜单。",
    tool: "click",
    args: { x: 1180, y: 110, button: "right" },
  },
  { note: "按 Esc 关掉菜单。", tool: "press_keys", args: { keys: "Escape" } },
  {
    say:
      "## 演示完成\n\n刚才在桌面上做了这些事：\n\n" +
      "1. 截图查看桌面\n" +
      "2. 在 **Agent 终端** 里查看系统信息\n" +
      "3. 写入并修改了 `~/capydesk-demo/notes.txt`（终端里能看到 diff）\n" +
      "4. 用文件管理器打开了文件夹\n" +
      "5. 打开新终端，输入并执行了 `cat` 命令\n" +
      "6. 右键点击桌面并关闭菜单\n\n" +
      "> 这是 mock 模型的固定脚本。配置真实的 API Key 后，agent 会自己决定每一步。",
  },
];

const HELP_REPLY =
  "（mock 模型）我只会按脚本行动：发送「演示」看我操作桌面，或者用 `PLAN: [...]` 指定步骤。配置真实的 API Key 后就能正常对话了。";

// --- helpers -----------------------------------------------------------------

function textOf(content) {
  if (typeof content === "string") return content;
  return (content ?? [])
    .filter((c) => c.type === "text")
    .map((c) => c.text)
    .join("");
}

/** The end of the JSON array starting at `start` (bracket matching that skips strings), or -1. */
function arrayEnd(text, start) {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (char === "\\") i++;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === "[" || char === "{") depth++;
    else if (char === "]" || char === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/** The last top-level `PLAN: [...]` in a prompt (one quoted inside another plan is skipped). */
function findPlan(prompt) {
  let found = null;
  let from = 0;
  for (;;) {
    const at = prompt.indexOf("PLAN:", from);
    if (at === -1) return found;
    const start = prompt.slice(at + 5).search(/\S/);
    if (start === -1 || prompt[at + 5 + start] !== "[") {
      from = at + 5;
      continue;
    }
    const begin = at + 5 + start;
    const end = arrayEnd(prompt, begin);
    found = prompt.slice(begin, end === -1 ? undefined : end);
    from = end === -1 ? prompt.length : end;
  }
}

/**
 * The model tasks of the agent test (lib/agent/agent-test.ts, 测试 → 模型实测), done
 * the way a real model would: write and read back the file, read the secret,
 * describe a screenshot, or repeat the code.
 */
function capabilityTest(prompt, after) {
  const code = prompt.match(/cap-[0-9a-f]+/)?.[0] ?? "";
  const file = prompt.match(/创建文件 (\S+?)，/)?.[1];
  if (file) {
    return [
      { note: "先写文件。", tool: "write", args: { path: file, content: `${code}\n` } },
      { note: "读回来确认一下。", tool: "read", args: { path: file } },
      { say: code },
    ];
  }
  const secret = prompt.match(/里有一个 (\S+?)，/)?.[1];
  if (secret) {
    const results = after.filter((m) => m.role === "tool").map((m) => textOf(m.content)).join("\n");
    return [{ tool: "read", args: { path: secret } }, { say: results.match(/cap-[0-9a-f]+/)?.[0] ?? "没读到。" }];
  }
  if (/截一张屏幕截图/.test(prompt)) {
    return [{ tool: "screenshot", args: {} }, { say: "屏幕上是一个桌面（mock 模型的固定回答）。" }];
  }
  return [{ say: code }];
}

// --- dreams --------------------------------------------------------------------

const REMEMBER = /记住|喜欢|偏好|不要|别再|总是|remember|prefer|always|never/i;
const shortText = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** The lines of a "## <heading>" section of a Markdown summary. */
function sectionLines(text, heading) {
  const at = text.indexOf(`## ${heading}`);
  if (at === -1) return [];
  const rest = text.slice(at).split("\n").slice(1);
  const end = rest.findIndex((line) => line.startsWith("## "));
  return (end === -1 ? rest : rest.slice(0, end)).map((line) => line.trim()).filter(Boolean);
}

/** A review call's summary (DREAM_SUMMARY_SYSTEM_PROMPT's format). */
function dreamSummary(prompt) {
  const conversation = /<conversation>\n?([\s\S]*?)<\/conversation>/.exec(prompt)?.[1] ?? "";
  const previous = /<previous-summary>\n?([\s\S]*?)<\/previous-summary>/.exec(prompt)?.[1] ?? "";
  const said = conversation.split("\n").filter((line) => line.startsWith("User: ")).map((line) => line.slice(6).trim());
  const quoted = sectionLines(previous, "The user's preferences and corrections").filter((line) => line.startsWith('- "'));
  for (const line of said.filter((line) => REMEMBER.test(line))) {
    const quote = `- ${JSON.stringify(shortText(line, 300))} — (mock 摘要)`;
    if (!quoted.includes(quote)) quoted.push(quote);
  }
  const goal = sectionLines(previous, "Goal")[0] ?? (said[0] ? `- ${shortText(said[0], 120)}` : "- (unknown)");
  const turns = (conversation.match(/^### Turn /gm) ?? []).length;
  return [
    "## Goal", goal, "",
    "## Outcome", `- (mock 摘要) ${turns} turns read.`, "",
    "## The user's preferences and corrections", ...(quoted.length ? quoted : ["- (none)"]), "",
    "## Facts and lessons", "- (none)", "",
    "## Unfinished", "- (none)",
  ].join("\n");
}

/** The tidying run (dreamFirstMessage): each quoted preference saved once, citing its conversation. */
function dreamSteps(prompt) {
  const memoryAt = prompt.indexOf("## The memory now");
  const memory = memoryAt === -1 ? "" : prompt.slice(memoryAt);
  const calls = [];
  let session = null;
  for (const line of (memoryAt === -1 ? prompt : prompt.slice(0, memoryAt)).split("\n")) {
    const heading = /^### .*: session ([0-9a-f-]{8,}),/.exec(line);
    if (heading) session = heading[1];
    const quote = /^- ("(?:[^"\\]|\\.)*")/.exec(line.trim())?.[1];
    if (!session || !quote) continue;
    let text;
    try {
      text = JSON.parse(quote);
    } catch {
      continue;
    }
    // A plan the user wrote scripts the tidying run (tests).
    const plan = findPlan(text);
    if (plan) {
      try {
        return JSON.parse(plan);
      } catch (err) {
        return [{ say: `PLAN 不是合法的 JSON：${err.message}` }];
      }
    }
    const title = shortText(text.replace(/^(请)?记住[:：,，]?\s*/, ""), 80);
    if (memory.includes(title) || calls.some((call) => call.args.title === title)) continue;
    calls.push({ tool: "memory_save", args: { kind: "preference", title, text, sessions: [session] } });
  }
  if (!calls.length) return [{ say: "（mock 梦境）没有需要记住的新内容，记忆保持不变。" }];
  return [
    { note: "整理这些对话里用户说过的偏好。", tools: calls },
    { say: `（mock 梦境）记下了 ${calls.length} 条偏好。` },
  ];
}

/** The next step: plan from the latest real user message, minus steps already run. */
function nextStep(messages) {
  let lastUser = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    // Images returned by tools arrive as extra user messages; skip those.
    if (messages[i].role === "user" && !/^Attached image/.test(textOf(messages[i].content))) {
      lastUser = i;
      break;
    }
  }
  const prompt = lastUser >= 0 ? textOf(messages[lastUser].content) : "";
  let steps;
  // A dream's first message quotes conversations: its own rules come first.
  const plan = /^Dream of /.test(prompt) ? null : findPlan(prompt);
  if (plan) {
    try {
      steps = JSON.parse(plan);
    } catch (err) {
      return { say: `PLAN 不是合法的 JSON：${err.message}` };
    }
  } else if (/^Dream of /.test(prompt)) {
    steps = dreamSteps(prompt);
  } else if (/演示|demo/i.test(prompt)) {
    steps = DEMO;
  } else if (prompt.includes("CapyDesk 的自动能力测试")) {
    steps = capabilityTest(prompt, messages.slice(lastUser + 1));
  } else {
    return { say: HELP_REPLY };
  }
  const done = messages.slice(lastUser + 1).filter((m) => m.role === "tool").length;
  // Each tool result counts; a step with several calls ("tools") is done when all its results are in.
  let seen = 0;
  for (const step of steps) {
    const calls = step.tools?.length ?? (step.tool ? 1 : 0);
    if (!calls) continue;
    if (seen === done) return step;
    seen += calls;
  }
  return steps.find((s) => s.say) ?? { say: "完成。" };
}

const usage = { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 };
const chunk = (delta, finish = null, extra = {}) => ({
  id: "mock",
  object: "chat.completion.chunk",
  created: Math.floor(Date.now() / 1000),
  model: "mock-agent",
  choices: [{ index: 0, delta, finish_reason: finish }],
  ...extra,
});
const pieces = (text, size) => text.match(new RegExp(`[\\s\\S]{1,${size}}`, "gu")) ?? [];

function stream(res, chunks) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  let i = 0;
  const tick = () => {
    if (res.destroyed) return;
    if (i < chunks.length) {
      res.write(`data: ${JSON.stringify(chunks[i++])}\n\n`);
      setTimeout(tick, 25);
    } else {
      res.write("data: [DONE]\n\n");
      res.end();
    }
  };
  setTimeout(tick, delay);
}

function replyText(res, text) {
  stream(res, [
    chunk({ role: "assistant", content: "" }),
    ...pieces(text, 4).map((p) => chunk({ content: p })),
    chunk({}, "stop", { usage }),
  ]);
}

function replyTool(res, step) {
  const calls = (step.tools ?? [step]).flatMap((call, index) => {
    const id = `call_${Math.random().toString(36).slice(2, 10)}`;
    const args = JSON.stringify(call.args ?? {});
    return [
      chunk({ tool_calls: [{ index, id, type: "function", function: { name: call.tool, arguments: "" } }] }),
      ...pieces(args, 24).map((p) => chunk({ tool_calls: [{ index, function: { arguments: p } }] })),
    ];
  });
  stream(res, [
    chunk({ role: "assistant", content: "" }),
    ...pieces(step.note ?? "", 4).map((p) => chunk({ content: p })),
    ...calls,
    chunk({}, "tool_calls", { usage }),
  ]);
}

// --- install -----------------------------------------------------------------

function install() {
  const stateDir = path.resolve(process.env.CAPYDESK_STATE_DIR ?? ".capydesk");
  // The CapySpark directory; before the server's first start on CapySpark it may still be igor/ or pi/ (moved then).
  const current = path.join(stateDir, "capyspark");
  const legacy = ["igor", "pi"].map((name) => path.join(stateDir, name)).find((dir) => fs.existsSync(dir));
  const fallback = !fs.existsSync(current) && legacy ? legacy : current;
  const dir = path.resolve(
    opts.dir ?? process.env.CAPYDESK_CAPYSPARK_DIR ?? fallback,
  );
  fs.mkdirSync(dir, { recursive: true });
  const modelsFile = path.join(dir, "models.json");
  let models = {};
  try {
    models = JSON.parse(fs.readFileSync(modelsFile, "utf8"));
  } catch {
    /* new file */
  }
  models.providers = {
    ...models.providers,
    mock: {
      name: "Mock (CapyDesk)",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      api: "openai-completions",
      apiKey: "mock-key",
      models: [
        {
          id: "mock-agent",
          name: "Mock Agent",
          input: ["text", "image"],
          audio: true,
          contextWindow: 128000,
          maxTokens: 4096,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        },
      ],
    },
  };
  fs.writeFileSync(modelsFile, `${JSON.stringify(models, null, 2)}\n`);

  // Select the mock model for the chat (keeps the approval mode).
  const settingsFile = path.join(stateDir, "agent.json");
  let settings = {};
  try {
    settings = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
  } catch {
    /* new file */
  }
  settings.model = { provider: "mock", id: "mock-agent" };
  fs.writeFileSync(settingsFile, `${JSON.stringify(settings, null, 2)}\n`);
  log(`registered mock/mock-agent in ${modelsFile}`);
  log("restart the agent (npm run dev, or the chat's restart button) to pick it up");
}

// --- server ------------------------------------------------------------------

if (opts.install) install();

http
  .createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      if (req.method === "POST" && req.url.endsWith("/audio/transcriptions")) {
        // multipart/form-data; the fields are text, the file is not looked at.
        const field = (name) => new RegExp(`name="${name}"\r\n\r\n([^\r]*)\r\n`).exec(body)?.[1] ?? "";
        const model = field("model");
        const language = field("language");
        log(`transcription: ${model} ${language}`);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ text: `（mock 转写）模型 ${model}${language ? `，语言 ${language}` : ""}${field("prompt") ? "，带提示" : ""}` }));
        return;
      }
      if (req.method !== "POST" || !req.url.endsWith("/chat/completions")) {
        res.writeHead(404).end();
        return;
      }
      let data;
      try {
        data = JSON.parse(body);
      } catch {
        res.writeHead(400).end();
        return;
      }
      const messages = data.messages ?? [];
      const system = messages
        .filter((m) => m.role === "system" || m.role === "developer")
        .map((m) => textOf(m.content))
        .join("\n");

      if (/security reviewer/i.test(system)) {
        const all = messages.map((m) => textOf(m.content)).join("\n");
        const action = all.slice(all.indexOf("Proposed action:"));
        const deny = /rm -rf|DENY/.test(action);
        const verdict = { decision: deny ? "deny" : "allow", reason: deny ? "会递归删除文件，风险太大。" : "与任务相关的常规操作。" };
        log("review:", verdict.decision);
        replyText(res, JSON.stringify(verdict));
        return;
      }

      if (/long-term memory/.test(system)) {
        log("dream: summary");
        replyText(res, dreamSummary(textOf(messages.at(-1)?.content)));
        return;
      }

      // The last message carries a recording (16 kHz mono WAV, 32000 bytes a second): voice input to write down,
      // or (from an agent, with tools) a voice message in the chat, which a PLAN: in its text still scripts.
      const audio = (messages.at(-1)?.content ?? []).filter?.((part) => part?.type === "input_audio").at(-1);
      if (audio && data.tools?.length && !textOf(messages.at(-1).content).includes("PLAN:")) {
        const seconds = Math.max(0, (Buffer.from(audio.input_audio?.data ?? "", "base64").length - 44) / 32000);
        log(`voice message: ${seconds.toFixed(1)} s`);
        replyText(res, `（mock）我直接听到了一段 ${seconds.toFixed(1)} 秒的语音。`);
        return;
      }
      if (audio && !data.tools?.length) {
        const bytes = Buffer.from(audio.input_audio?.data ?? "", "base64").length;
        const seconds = Math.max(0, (bytes - 44) / 32000);
        log(`audio: ${seconds.toFixed(1)} s, ${audio.input_audio?.format}`);
        replyText(res, `（mock 语音识别）收到 ${seconds.toFixed(1)} 秒的录音。`);
        return;
      }

      const step = nextStep(messages);
      const calls = step.tools ?? (step.tool ? [step] : []);
      log(calls.length ? `tool: ${calls.map((call) => `${call.tool} ${JSON.stringify(call.args ?? {}).slice(0, 80)}`).join(", ")}` : "text reply");
      if (calls.length) replyTool(res, step);
      else replyText(res, step.say);
    });
  })
  .listen(port, "127.0.0.1", () => log(`listening on http://127.0.0.1:${port}/v1 (reply delay ${delay}ms)`));
