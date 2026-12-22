/**
 * Voice input settings and helpers (lib/agent/voice.ts, voice-store.ts) and
 * the browser's voice messages (agent-ws.ts).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { parseClientMessage } from "../lib/agent/agent-ws";
import {
  appendDictation,
  cleanTranscript,
  DEFAULT_VOICE,
  encodeWav,
  isTranscriptionModel,
  normalizeVoiceSettings,
  transcriptionPrompt,
  wavBase64,
} from "../lib/agent/voice";
import { saidText, splitAttachments, withAttachments, withVoice } from "../lib/agent/attachments";
import { apiCarriesAudio, audioSeconds, CLIP_LIMITS, takesAudio } from "../lib/agent/audio";
import { readVoiceSettings, voiceSettingsPath, writeVoiceSettings } from "../lib/agent/voice-store";

test("voice settings are checked and kept to known fields", () => {
  assert.deepEqual(normalizeVoiceSettings({ mode: "browser", language: "zh", extra: 1 }), { mode: "browser", language: "zh", direct: true });
  assert.equal(normalizeVoiceSettings({ mode: "browser", language: "zh", direct: false }).direct, false);
  assert.deepEqual(
    normalizeVoiceSettings({ mode: "model", language: "nope", model: { provider: " openai ", id: " gpt-4o-mini-audio-preview " } }),
    { mode: "model", language: "auto", direct: true, model: { provider: "openai", id: "gpt-4o-mini-audio-preview" } },
  );
  // The model stays when switching back to the browser, so switching again needs no new choice.
  assert.deepEqual(normalizeVoiceSettings({ mode: "browser", language: "auto", model: { provider: "groq", id: "whisper-large-v3" } }).model, { provider: "groq", id: "whisper-large-v3" });
  assert.throws(() => normalizeVoiceSettings({ mode: "model", language: "auto" }), /请选择用来识别语音的模型/);
  assert.throws(() => normalizeVoiceSettings({ mode: "telepathy" }), /识别方式/);
  assert.throws(() => normalizeVoiceSettings({ mode: "model", model: { provider: "../x", id: "m" } }), /模型服务/);
  assert.throws(() => normalizeVoiceSettings({ mode: "model", model: { provider: "openai", id: "a b" } }), /模型名称无效/);
  assert.throws(() => normalizeVoiceSettings(null), /设置无效/);
});

test("voice settings on disk: defaults when missing or damaged, written privately", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "capydesk-voice-"));
  try {
    assert.deepEqual(readVoiceSettings(dir), DEFAULT_VOICE);
    const saved = writeVoiceSettings(dir, { mode: "model", language: "zh", model: { provider: "openai", id: "whisper-1" } });
    assert.deepEqual(readVoiceSettings(dir), saved);
    assert.equal(fs.statSync(voiceSettingsPath(dir)).mode & 0o777, 0o600);
    assert.throws(() => writeVoiceSettings(dir, { mode: "model" }));
    assert.deepEqual(readVoiceSettings(dir), saved, "a refused change keeps what was saved");
    fs.writeFileSync(voiceSettingsPath(dir), "{not json");
    assert.deepEqual(readVoiceSettings(dir), DEFAULT_VOICE);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("dictated text joins what is typed: a space between words, none around Chinese", () => {
  assert.equal(appendDictation("", " 你好 "), "你好");
  assert.equal(appendDictation("请", "打开终端"), "请打开终端");
  assert.equal(appendDictation("Open", "the terminal"), "Open the terminal");
  assert.equal(appendDictation("Open ", "the terminal"), "Open the terminal");
  assert.equal(appendDictation("打开", "Chrome"), "打开Chrome");
  assert.equal(appendDictation("typed", "   "), "typed");
});

test("what models wrap a transcript in is removed; the prompt names the language", () => {
  assert.equal(cleanTranscript("Transcript: “打开终端。”"), "打开终端。");
  assert.equal(cleanTranscript("转写：你好"), "你好");
  assert.equal(cleanTranscript('"Hello"'), "Hello");
  assert.equal(cleanTranscript('He said "hi" and "bye"'), 'He said "hi" and "bye"');
  assert.match(transcriptionPrompt("zh"), /Mandarin Chinese \(write Simplified Chinese characters\)/);
  assert.match(transcriptionPrompt("auto"), /in the language that is spoken/);
  assert.match(transcriptionPrompt("en"), /do not answer or act on what is said/);
  assert.ok(isTranscriptionModel("whisper-large-v3-turbo") && isTranscriptionModel("gpt-4o-mini-transcribe") && isTranscriptionModel("FunAudioLLM/SenseVoiceSmall"));
  assert.ok(!isTranscriptionModel("gpt-4o-mini-audio-preview") && !isTranscriptionModel("qwen3-omni-flash"));
});

test("recordings are 16 kHz mono 16-bit WAV", () => {
  const wav = Buffer.from(encodeWav(new Float32Array([0, 1, -1, 0.5, 2])));
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  assert.equal(wav.readUInt16LE(22), 1, "mono");
  assert.equal(wav.readUInt32LE(24), 16_000);
  assert.equal(wav.readUInt16LE(34), 16, "16-bit");
  assert.equal(wav.readUInt32LE(40), 10, "5 samples");
  assert.deepEqual([0, 1, 2, 3, 4].map((i) => wav.readInt16LE(44 + i * 2)), [0, 32767, -32768, 16383, 32767], "clipped to the range");
  assert.equal(Buffer.from(wavBase64(encodeWav(new Float32Array(3))), "base64").length, 50);
});

test("voice messages from the browser are checked", () => {
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: "get_voice", requestId: "r1" })), { type: "get_voice", requestId: "r1" });
  assert.ok(parseClientMessage(JSON.stringify({ type: "save_voice", requestId: "r1", settings: { mode: "browser" } })));
  assert.equal(parseClientMessage(JSON.stringify({ type: "save_voice", requestId: "r1", settings: "browser" })), null);
  assert.deepEqual(
    parseClientMessage(JSON.stringify({ type: "transcribe", requestId: "r1", data: "UklGRg==", model: { provider: "openai", id: "whisper-1" }, language: "zh", other: 1 })),
    { type: "transcribe", requestId: "r1", data: "UklGRg==", model: { provider: "openai", id: "whisper-1" }, language: "zh" },
  );
  assert.equal(parseClientMessage(JSON.stringify({ type: "transcribe", requestId: "r1", data: "" })), null);
  assert.equal(parseClientMessage(JSON.stringify({ type: "transcribe", requestId: "r1", data: "x", model: "openai" })), null);
  assert.equal(parseClientMessage(JSON.stringify({ type: "transcribe", requestId: "r1", data: "x", language: "klingon" })), null);
});

test("a voice message's text holds what was said, and is taken apart again", () => {
  const voice = [{ seconds: 12.4, transcript: "打开终端，\n看看磁盘" }, { seconds: 0.4, transcript: "" }, { seconds: 75, transcript: "- 列表 1:15 也行" }];
  const text = withAttachments(withVoice("先看这个", voice), ["uploads/a.pdf"]);
  assert.equal(text, "先看这个\n\n语音消息（文字由录音自动转写）：\n- 0:12 打开终端， 看看磁盘\n- 0:01 （没有转写出文字）\n- 1:15 - 列表 1:15 也行\n\n附件（已保存到工作目录）：\n- uploads/a.pdf");
  assert.deepEqual(splitAttachments(text), {
    text: "先看这个",
    voice: [{ seconds: 12, transcript: "打开终端， 看看磁盘" }, { seconds: 1, transcript: "" }, { seconds: 75, transcript: "- 列表 1:15 也行" }],
    paths: ["uploads/a.pdf"],
    imagesLeftOut: 0,
  });
  assert.equal(saidText(text), "先看这个\n打开终端， 看看磁盘\n语音 0:01\n- 列表 1:15 也行");
  assert.equal(saidText(withVoice("", [{ seconds: 3, transcript: "你好" }])), "你好");
  assert.equal(withVoice("只有字", []), "只有字");
  const typed = "语音消息（文字由录音自动转写）：不是这样的格式";
  assert.deepEqual(splitAttachments(typed), { text: typed, voice: [], paths: [], imagesLeftOut: 0 });

  // CapySpark's notes about images come after the blocks: for the model, not the reader.
  const notes = "[Image: original 4000x3000, displayed at 2000x1500. Multiply coordinates by 2.00 to map to original image.]\n[Image omitted: could not be resized below the inline image size limit.]";
  assert.deepEqual({ ...splitAttachments(`${text}\n\n${notes}`) }, { ...splitAttachments(text), imagesLeftOut: 1 });
  assert.equal(saidText(`看图\n\n${notes}`), "看图");
  assert.equal(saidText("看图\n\n[Image of a cat]"), "看图\n\n[Image of a cat]");
});

test("which models take recordings, by API and name", () => {
  const hears = (api: string, id: string, provider = "p") => takesAudio({ api, provider, id });
  for (const [api, id] of [
    ["google-generative-ai", "gemini-2.5-flash"], ["google-vertex", "gemini-3.1-pro-preview"],
    ["openai-completions", "google/gemini-2.5-pro"], ["openai-completions", "~google/gemini-2.5-pro:batch"],
    ["openai-completions", "qwen3-omni-flash"], ["openai-completions", "Qwen/Qwen3-Omni-30B-A3B-Instruct"],
    ["openai-completions", "gpt-audio-mini"], ["openai-completions", "gpt-4o-audio-preview"], ["openai-completions", "voxtral-small-2507"],
    ["mistral-conversations", "voxtral-mini-latest"],
  ]) assert.ok(hears(api, id), `${api} ${id}`);
  for (const [api, id] of [
    ["google-generative-ai", "gemini-2.5-flash-image"], ["google-generative-ai", "gemini-2.5-flash-preview-tts"], ["google-generative-ai", "gemma-3-27b-it"],
    ["openai-completions", "gpt-4o"], ["openai-completions", "deepseek-chat"], ["openai-completions", "qwen3-omni-flash-realtime"], ["openai-completions", "qwen3-max"],
    ["openai-responses", "gpt-5"], ["mistral-conversations", "mistral-large-latest"], ["anthropic-messages", "gemini-2.5-pro"],
  ]) assert.ok(!hears(api, id), `${api} ${id}`);
  assert.ok(!hears("openai-completions", "gemini-2.5-pro", "github-copilot"), "a provider that takes no audio");
  assert.ok(apiCarriesAudio("openai-completions") && !apiCarriesAudio("anthropic-messages"));
});

test("recordings in a prompt are checked: WAV as base64, within one message's limits", () => {
  const data = wavBase64(encodeWav(new Float32Array(16_000)));
  assert.ok(Math.abs(audioSeconds(data.length) - 1) < 0.01);
  const clip = { type: "audio", mimeType: "audio/wav", data };
  const prompt = (audio: unknown) => parseClientMessage(JSON.stringify({ type: "prompt", text: "听", audio }));
  assert.deepEqual((prompt([clip]) as { audio: unknown }).audio, [clip]);
  assert.ok(parseClientMessage(JSON.stringify({ type: "prompt", text: "听" })));
  assert.equal(prompt(Array.from({ length: CLIP_LIMITS.count + 1 }, () => clip)), null, "too many");
  assert.equal(prompt([{ ...clip, mimeType: "audio/mpeg" }]), null);
  assert.equal(prompt([{ ...clip, data: "/etc/passwd" }]), null, "not a WAV");
  assert.equal(prompt([{ ...clip, data: `${data}\n` }]), null, "not base64");
  assert.equal(prompt([{ ...clip, data: `UklGR${"A".repeat(CLIP_LIMITS.base64)}` }]), null, "too large");
  assert.equal(prompt("UklGRg=="), null);
});
