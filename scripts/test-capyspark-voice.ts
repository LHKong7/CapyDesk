/**
 * Voice input through the model gateway (capyspark/gateway/voice.ts) as a real
 * process: which providers can take audio, and the requests sent for a
 * recording — Chat Completions with `input_audio` (streamed), Gemini's
 * `generateContent`, and `/audio/transcriptions` for speech-to-text models —
 * against scripts/mock-llm.mjs and a server that records what it gets.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { ModelGateway } from "../lib/agent/model-gateway";
import { encodeWav, wavBase64 } from "../lib/agent/voice";

let root: string;
let mock: ChildProcess;
let recorder: http.Server;
let gateway: ModelGateway;
const seen: { url: string; headers: http.IncomingHttpHeaders; body: string }[] = [];

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

const model = (id: string) => ({ id, input: ["text"], contextWindow: 32000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });

/** One second of silence, as the browser would send it. */
const SILENCE = wavBase64(encodeWav(new Float32Array(16_000)));

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "capyspark-voice-"));
  const mockPort = await freePort();
  mock = spawn(process.execPath, [path.join(import.meta.dirname, "mock-llm.mjs"), "--port", String(mockPort), "--delay", "0"], { stdio: "pipe" });
  await new Promise<void>((resolve) => mock.stdout!.on("data", (chunk) => String(chunk).includes("listening") && resolve()));

  // Answers like Gemini and like an OpenAI-compatible omni model, and keeps every request.
  recorder = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      seen.push({ url: req.url ?? "", headers: req.headers, body });
      if (req.url?.includes(":generateContent")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: "“你好，世界。”" }] } }] }));
        return;
      }
      const request = JSON.parse(body) as { model: string };
      if (request.model === "no-audio") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "This model does not support audio input." } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const piece of ["Transcript: 打开", "终端", "。"]) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => recorder.listen(0, "127.0.0.1", resolve));
  const recorderPort = (recorder.address() as net.AddressInfo).port;

  const capySparkDir = path.join(root, "capyspark");
  fs.mkdirSync(capySparkDir, { recursive: true });
  fs.writeFileSync(path.join(capySparkDir, "models.json"), JSON.stringify({
    providers: {
      mock: { baseUrl: `http://127.0.0.1:${mockPort}/v1`, api: "openai-completions", apiKey: "mock-key", models: [model("mock-agent")] },
      omni: { baseUrl: `http://127.0.0.1:${recorderPort}/v1`, api: "openai-completions", apiKey: "omni-key", models: [model("qwen3-omni-flash")] },
      gem: { baseUrl: `http://127.0.0.1:${recorderPort}/v1beta`, api: "google-generative-ai", apiKey: "gem-key", models: [model("gemini-2.5-flash")] },
    },
  }));
  gateway = new ModelGateway({ stateDir: root, capySparkDir, version: "9.9.9" });
});

after(async () => {
  await gateway?.stop();
  mock?.kill();
  recorder?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test("providers that can take audio: custom endpoints with their API kind and suggestions", { timeout: 120_000 }, async () => {
  const providers = await gateway.voiceProviders();
  const byId = new Map(providers.map((provider) => [provider.id, provider]));
  assert.equal(byId.get("mock")?.api, "openai");
  assert.equal(byId.get("gem")?.api, "google");
  // A provider's own model that looks like it hears comes first, then common audio models.
  assert.deepEqual(byId.get("omni")?.models.slice(0, 2), ["qwen3-omni-flash", "qwen-omni-turbo"]);
  // Providers without a credential, and those whose API takes no audio (Anthropic's), are left out.
  assert.equal(byId.has("anthropic"), false);
});

test("a chat model gets the recording as input_audio and its reply is the transcript", { timeout: 60_000 }, async () => {
  assert.equal(await gateway.transcribe({ provider: "mock", model: "mock-agent", language: "auto", data: SILENCE }), "（mock 语音识别）收到 1.0 秒的录音。");

  seen.length = 0;
  const text = await gateway.transcribe({ provider: "omni", model: "qwen3-omni-flash", language: "zh", data: SILENCE });
  assert.equal(text, "打开终端。", "streamed, with the label models like to add removed");
  const [request] = seen;
  assert.equal(request.url, "/v1/chat/completions");
  assert.equal(request.headers.authorization, "Bearer omni-key");
  assert.match(String(request.headers["user-agent"]), /^CapySpark\/9\.9\.9/);
  const body = JSON.parse(request.body);
  assert.equal(body.stream, true);
  assert.deepEqual(body.modalities, ["text"], "omni models are asked for text only");
  const [prompt, audio] = body.messages[0].content;
  assert.equal(prompt.type, "text");
  assert.match(prompt.text, /Transcribe this voice recording word for word.*Mandarin Chinese \(write Simplified Chinese characters\)/);
  assert.deepEqual(audio, { type: "input_audio", input_audio: { data: SILENCE, format: "wav" } });
});

test("Gemini gets the recording as inline data with its own key header", { timeout: 60_000 }, async () => {
  seen.length = 0;
  assert.equal(await gateway.transcribe({ provider: "gem", model: "gemini-2.5-flash", language: "en", data: SILENCE }), "你好，世界。");
  const [request] = seen;
  assert.equal(request.url, "/v1beta/models/gemini-2.5-flash:generateContent");
  assert.equal(request.headers["x-goog-api-key"], "gem-key");
  assert.equal(request.headers.authorization, undefined);
  const parts = JSON.parse(request.body).contents[0].parts;
  assert.match(parts[0].text, /The speaker uses English\./);
  assert.deepEqual(parts[1], { inline_data: { mime_type: "audio/wav", data: SILENCE } });
});

test("speech-to-text models go to /audio/transcriptions; a provider's refusal is passed on", { timeout: 60_000 }, async () => {
  assert.equal(await gateway.transcribe({ provider: "mock", model: "whisper-1", language: "zh", data: SILENCE }), "（mock 转写）模型 whisper-1，语言 zh，带提示");
  assert.equal(await gateway.transcribe({ provider: "mock", model: "FunAudioLLM/SenseVoiceSmall", language: "auto", data: SILENCE }), "（mock 转写）模型 FunAudioLLM/SenseVoiceSmall");
  await assert.rejects(
    gateway.transcribe({ provider: "omni", model: "no-audio", language: "auto", data: SILENCE }),
    /omni 返回 400：This model does not support audio input\./,
  );
  await assert.rejects(gateway.transcribe({ provider: "anthropic", model: "claude", language: "auto", data: SILENCE }), /不能接收语音/);
});
