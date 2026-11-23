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
import { readVoiceSettings, voiceSettingsPath, writeVoiceSettings } from "../lib/agent/voice-store";

test("voice settings are checked and kept to known fields", () => {
  assert.deepEqual(normalizeVoiceSettings({ mode: "browser", language: "zh", extra: 1 }), { mode: "browser", language: "zh" });
  assert.deepEqual(
    normalizeVoiceSettings({ mode: "model", language: "nope", model: { provider: " openai ", id: " gpt-4o-mini-audio-preview " } }),
    { mode: "model", language: "auto", model: { provider: "openai", id: "gpt-4o-mini-audio-preview" } },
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
