/**
 * Voice messages (lib/agent/audio.ts): a recording in a user message sent to a
 * chat model that hears, through the model gateway as a real process. A server
 * that records what it gets answers like each provider API; one model refuses
 * audio. Then a CapySpark process with a recording in its conversation, and
 * what leaves the context when recordings pile up.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import type { Context } from "@earendil-works/pi-ai";

import { prepareAudio, withoutAudio } from "../capyspark/gateway/audio";
import { type LlmEvent, SocketGateway } from "../capyspark/llm";
import type { AgentMessage } from "../capyspark/messages";
import { KEEP_RECORDINGS, MAX_RECORDINGS, PRUNED_RECORDING, releaseOldRecordings } from "../capyspark/pruning";
import { type AudioContent, isAudio } from "../lib/agent/audio";
import { withVoice } from "../lib/agent/attachments";
import { CapySparkProcess } from "../lib/agent/capyspark-process";
import { ModelGateway } from "../lib/agent/model-gateway";
import { agentPaths, buildCapySparkConfig, defaultAgentProfile } from "../lib/agent/profile";
import { encodeWav, wavBase64 } from "../lib/agent/voice";

type Json = Record<string, unknown>;

/** Half a second of silence, as the browser would send it. */
const WAV = wavBase64(encodeWav(new Float32Array(8_000)));
const CLIP: AudioContent = { type: "audio", data: WAV, mimeType: "audio/wav" };
const SAID = withVoice("看一下", [{ seconds: 1, transcript: "打开终端" }]);

let root: string;
let server: http.Server;
let gateway: ModelGateway;
const seen: { url: string; body: Json }[] = [];

const sse = (res: http.ServerResponse, records: Json[], done = false) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const record of records) res.write(`${record.type ? `event: ${String(record.type)}\n` : ""}data: ${JSON.stringify(record)}\n\n`);
  res.end(done ? "data: [DONE]\n\n" : undefined);
};

/** A reply "听到了" in the format of the API the path belongs to. */
function reply(url: string, res: http.ServerResponse) {
  if (url.includes("streamGenerateContent")) {
    sse(res, [{ candidates: [{ content: { role: "model", parts: [{ text: "听到了" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 } }]);
  } else if (url.endsWith("/responses")) {
    const item = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "听到了", annotations: [] }] };
    sse(res, [
      { type: "response.created", response: { id: "resp_1", status: "in_progress", output: [] } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
      { type: "response.content_part.added", output_index: 0, content_index: 0, item_id: "msg_1", part: { type: "output_text", text: "", annotations: [] } },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: "msg_1", delta: "听到了" },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: "resp_1", status: "completed", output: [item], usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } } },
    ]);
  } else {
    const chunk = (delta: Json, finish: string | null) => ({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] });
    sse(res, [chunk({ role: "assistant", content: "听到了" }, null), { ...chunk({}, "stop"), usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }], true);
  }
}

before(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "capyspark-audio-")));
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const request = JSON.parse(body) as Json;
      seen.push({ url: req.url ?? "", body: request });
      if (request.model === "gpt-audio-refusing" && body.includes('"input_audio"')) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Invalid content type: input_audio is not supported by this model.", type: "invalid_request_error" } }));
        return;
      }
      if (request.model === "gpt-audio-busy") {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "This key may not use the model." } }));
        return;
      }
      reply(req.url ?? "", res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  const provider = (api: string, base: string, ...models: (string | { id: string; audio: boolean })[]) => ({
    baseUrl: `http://127.0.0.1:${port}${base}`, api, apiKey: "test-key",
    models: models.map((model) => ({
      input: ["text", "image"], contextWindow: 32000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      ...(typeof model === "string" ? { id: model } : model),
    })),
  });
  const capySparkDir = path.join(root, "capyspark");
  fs.mkdirSync(capySparkDir, { recursive: true });
  fs.writeFileSync(path.join(capySparkDir, "models.json"), JSON.stringify({
    providers: {
      chat: provider("openai-completions", "/v1", "qwen3-omni-flash", "gpt-5", "gpt-audio-refusing", "gpt-audio-busy", { id: "my-model", audio: true }, { id: "gpt-audio-off", audio: false }),
      gem: provider("google-generative-ai", "/v1beta", "gemini-2.5-flash"),
      resp: provider("openai-responses", "/v1", "gpt-6.3-astra"),
      voxtral: provider("mistral-conversations", "", "voxtral-small-latest"),
    },
  }));
  fs.writeFileSync(path.join(capySparkDir, "settings.json"), JSON.stringify({ retry: { enabled: false } }));
  gateway = new ModelGateway({ stateDir: root, capySparkDir });
});

after(async () => {
  await gateway?.stop();
  server?.closeAllConnections();
  server?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const context = (content: unknown = [{ type: "text", text: SAID }, CLIP]) => ({ messages: [{ role: "user", content, timestamp: 1 }] }) as unknown as Context;

async function ask(client: SocketGateway, provider: string, id: string, asked = context()) {
  seen.length = 0;
  const { model } = await client.getModel(provider, id);
  assert.ok(model, `${provider}/${id} is known`);
  const events: LlmEvent[] = [];
  const stream = client.stream(model, asked, {}, new AbortController().signal);
  for await (const event of stream) events.push(event);
  const message = await stream.result();
  return { message, events, text: message.content.map((block) => (block.type === "text" ? block.text : "")).join("") };
}

async function withClient(run: (client: SocketGateway) => Promise<void>) {
  const client = new SocketGateway(gateway.socket, await gateway.issueToken("tester"));
  try {
    await run(client);
  } finally {
    client.close();
  }
}

test("models that hear are marked: known ones, and custom ones as the user says", { timeout: 120_000 }, () => withClient(async (client) => {
  const hears = new Map((await client.listModels(true)).map((model) => [`${model.provider}/${model.id}`, model.audio]));
  for (const id of ["chat/qwen3-omni-flash", "chat/my-model", "gem/gemini-2.5-flash", "resp/gpt-6.3-astra", "voxtral/voxtral-small-latest"]) assert.equal(hears.get(id), true, id);
  for (const id of ["chat/gpt-5", "chat/gpt-audio-off"]) assert.equal(hears.get(id), false, id);
  const listed = (await gateway.availableModels()).find((model) => model.id === "my-model") as Json | undefined;
  assert.equal(listed?.audio, true, "the settings page's list says so too");
}));

test("each provider API gets the recording in its own format, after the transcript", { timeout: 60_000 }, () => withClient(async (client) => {
  const chat = await ask(client, "chat", "qwen3-omni-flash");
  assert.equal(chat.text, "听到了");
  assert.equal(chat.events[0].type, "start");
  assert.equal(seen.length, 1);
  const chatBody = seen[0].body as { messages: { role: string; content: Json[] }[]; modalities?: string[] };
  assert.deepEqual(chatBody.modalities, ["text"], "omni models are asked for text only");
  const parts = chatBody.messages.at(-1)!.content;
  assert.equal(parts[0].text, SAID);
  assert.match(String(parts[1].text), /^\[The recording of the voice message above follows/);
  assert.deepEqual(parts[2], { type: "input_audio", input_audio: { data: WAV, format: "wav" } });
  assert.equal(parts.length, 3);

  assert.equal((await ask(client, "chat", "my-model")).text, "听到了");
  assert.equal((seen[0].body as typeof chatBody).modalities, undefined);
  assert.equal((seen[0].body as typeof chatBody).messages.at(-1)!.content[2].type, "input_audio");

  assert.equal((await ask(client, "gem", "gemini-2.5-flash")).text, "听到了");
  const turns = (seen[0].body as { contents: { role: string; parts: Json[] }[] }).contents;
  assert.deepEqual(turns[0].parts[2], { inlineData: { mimeType: "audio/wav", data: WAV } });

  assert.equal((await ask(client, "resp", "gpt-6.3-astra")).text, "听到了");
  const input = (seen[0].body as { input: { role: string; content: Json[] }[] }).input.find((item) => item.role === "user")!;
  assert.deepEqual(input.content.map((part) => part.type), ["input_text", "input_text", "input_audio"]);
  assert.equal(input.content[2].audio_url, `data:audio/wav;base64,${WAV}`);

  assert.equal((await ask(client, "voxtral", "voxtral-small-latest")).text, "听到了");
  const mistral = (seen[0].body as { messages: { role: string; content: Json[] }[] }).messages.find((item) => item.role === "user")!;
  assert.deepEqual(mistral.content.at(-1), { type: "input_audio", input_audio: WAV });
}));

test("a model that doesn't hear gets the transcript and a note, never the recording", { timeout: 60_000 }, () => withClient(async (client) => {
  assert.equal((await ask(client, "chat", "gpt-5")).text, "听到了");
  const sent = JSON.stringify(seen[0].body);
  assert.ok(sent.includes("打开终端"));
  assert.match(sent, /You can't hear the recording/);
  assert.ok(!sent.includes(WAV.slice(0, 200)) && !sent.includes("capydesk-recording"));
}));

test("a provider that refuses a recording is asked again without it, and not sent another", { timeout: 60_000 }, () => withClient(async (client) => {
  const refused: string[] = [];
  client.onAudioRefused = (model) => refused.push(`${model.provider}/${model.id}`);
  const first = await ask(client, "chat", "gpt-audio-refusing");
  assert.equal(first.text, "听到了");
  assert.equal(first.message.stopReason, "stop");
  assert.equal(first.events.filter((event) => event.type === "start").length, 1, "the refused request leaves no trace");
  assert.equal(first.events.some((event) => event.type === "error"), false);
  assert.equal(seen.length, 2);
  assert.deepEqual(refused, ["chat/gpt-audio-refusing"]);
  await ask(client, "chat", "gpt-audio-refusing");
  assert.equal(seen.length, 1, "it counts as a model that doesn't hear from now on");
  assert.equal((await client.listModels(true)).find((model) => model.id === "gpt-audio-refusing")?.audio, false);

  const busy = await ask(client, "chat", "gpt-audio-busy");
  assert.equal(busy.message.stopReason, "error", "other errors are passed on");
  assert.match(busy.message.errorMessage ?? "", /may not use the model/);
  assert.equal(seen.length, 1);
}));

test("a chat model writes a recording down through its own API", { timeout: 60_000 }, async () => {
  seen.length = 0;
  assert.equal(await gateway.transcribe({ provider: "resp", model: "gpt-6.3-astra", language: "zh", data: WAV }), "听到了");
  const [request] = seen;
  assert.ok(request.url.endsWith("/responses"));
  const content = (request.body as { input: { role: string; content: Json[] }[] }).input.find((item) => item.role === "user")!.content;
  assert.match(String(content[0].text), /Transcribe this voice recording word for word/);
  assert.equal(content.at(-1)!.type, "input_audio");
  assert.ok(!JSON.stringify(content).includes("The recording of the voice message above"));
});

test("audio parts by host, and several recordings between other content", () => {
  const place = (baseUrl: string, content?: unknown) => {
    const prepared = prepareAudio({ api: "openai-completions", provider: "p", id: "m", baseUrl }, context(content))!;
    const marked = prepared.context.messages[0].content;
    const request = prepared.onPayload({ messages: [{ role: "user", content: marked }] }) as { messages: { content: Json[] }[] };
    return request.messages[0].content;
  };
  assert.deepEqual(place("https://dashscope.aliyuncs.com/compatible-mode/v1").at(-1)!.input_audio, { data: `data:;base64,${WAV}`, format: "wav" });
  assert.deepEqual(place("https://api.xiaomimimo.com/v1").at(-1)!.input_audio, { data: `data:audio/wav;base64,${WAV}`, format: "wav" });
  assert.deepEqual(place("not a url").at(-1)!.input_audio, { data: WAV, format: "wav" });
  const second = { ...CLIP, data: "UklGRg==" };
  const mixed = place("https://api.example.com/v1", [{ type: "text", text: "" }, CLIP, { type: "text", text: "然后" }, second]);
  assert.deepEqual(mixed.map((part) => part.type), ["text", "input_audio", "text", "text", "input_audio"], "an empty text part is left out");
  assert.equal((mixed.at(-1)!.input_audio as Json).data, "UklGRg==");
  const plain = context("只有文字");
  assert.equal(prepareAudio({ api: "openai-completions", provider: "p", id: "m" }, plain), null);
  assert.equal(withoutAudio(plain), plain, "a context without recordings is left alone");
});

test("old recordings leave the context in batches; the newest message keeps its own", () => {
  const message = (count: number, size = 1000): AgentMessage =>
    ({ role: "user", content: [{ type: "text", text: "话" }, ...Array.from({ length: count }, () => ({ ...CLIP, data: "A".repeat(size) }))], timestamp: 1 }) as unknown as AgentMessage;
  const blocks = (item: AgentMessage) => (item as unknown as { content: Json[] }).content;
  const counts = (messages: AgentMessage[]) => messages.map((item) => blocks(item).filter(isAudio).length);

  const few = Array.from({ length: MAX_RECORDINGS }, () => message(1));
  assert.deepEqual(counts(releaseOldRecordings(few)), few.map(() => 1), "up to the limit nothing changes");
  const many = [...few, message(1)];
  releaseOldRecordings(many);
  assert.deepEqual(counts(many), [0, 0, 0, 0, 1, 1, 1]);
  assert.equal(KEEP_RECORDINGS.count, 3);
  assert.equal(blocks(many[0])[1].text, PRUNED_RECORDING);

  const large = [message(1, 6_000_000), message(1, 6_000_000)];
  releaseOldRecordings(large);
  assert.deepEqual(counts(large), [0, 1], "by size too, but never the newest");
});

test("a voice message through a CapySpark process: sent, kept in the session file, and in the next request", { timeout: 120_000 }, async (t) => {
  const work = fs.mkdtempSync(path.join(root, "work-"));
  const paths = { ...agentPaths(root, "main"), settingsFile: path.join(work, "agent.json"), tmuxSocket: `capyspark-audio-${process.pid}` };
  fs.writeFileSync(paths.settingsFile, JSON.stringify({ approvalMode: "auto" }));
  const start = async (sessionFile?: string) => {
    const config = buildCapySparkConfig({
      profile: { ...defaultAgentProfile(), desktop: { mode: "none" } },
      paths, stateDir: root, capySparkDir: path.join(root, "capyspark"), skillsDir: path.join(root, "skills"), cwd: work, workspaces: [], sandbox: false,
      gateway: { socket: gateway.socket, token: await gateway.issueToken("main") },
      terminalRunner: path.join(process.cwd(), "capyspark", "terminal-runner.sh"),
    });
    config.model = { provider: "chat", id: "my-model" };
    if (sessionFile) config.session = { mode: "open", file: sessionFile };
    const capySpark = new CapySparkProcess({ cwd: work, env: { ...process.env, NODE_ENV: undefined }, config });
    capySpark.on("host_request", (record) => {
      if (record.request.kind === "server") capySpark.respondHost(record.id, { server: { ok: true } });
    });
    await capySpark.start();
    t.after(() => capySpark.stop());
    const say = async (record: Json) => {
      const settled = new Promise<Json>((resolve) => capySpark.on("event", (event: Json) => event.type === "agent_settled" && resolve(event)));
      seen.length = 0;
      await capySpark.send({ type: "prompt", ...record });
      return (await settled).report as Json;
    };
    return { capySpark, say };
  };
  const audioParts = (request: { body: Json }) =>
    (request.body.messages as { content: unknown }[]).flatMap((message) => Array.isArray(message.content) ? (message.content as Json[]).filter((part) => part.type === "input_audio") : []);

  const first = await start();
  assert.equal((await first.say({ message: SAID, audio: [CLIP] })).lastAssistantText, "听到了");
  assert.equal(audioParts(seen[0]).length, 1);
  assert.equal((await first.say({ message: "继续" })).lastAssistantText, "听到了");
  assert.equal(audioParts(seen[0]).length, 1, "the recording is still in the conversation");
  const { sessionFile } = await first.capySpark.send<{ sessionFile: string }>({ type: "get_state" });
  await first.capySpark.stop();
  const entries = fs.readFileSync(sessionFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Json);
  const said = entries.find((entry) => (entry.message as Json | undefined)?.role === "user")!.message as { content: unknown[] };
  assert.deepEqual(said.content, [{ type: "text", text: SAID }, CLIP], "the session file keeps the recording");

  const again = await start(sessionFile);
  await again.say({ message: "再来" });
  assert.equal(audioParts(seen[0]).length, 1, "and so does the conversation opened again");
});
