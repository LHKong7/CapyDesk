"use client";

import { Loader2, Mic, Square, X } from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { clock } from "@/lib/agent/attachments";
import { appendDictation, encodeWav, VOICE_LANGUAGES, VOICE_LIMITS, wavBase64, type VoiceLanguage, type VoiceSettings } from "@/lib/agent/voice";

/** Voice input for the composers: the settings, and a recording (base64 WAV) written down by a model (the settings' by default). */
export const VoiceContext = createContext<{
  settings: VoiceSettings;
  transcribe: (data: string, model?: { provider: string; id: string }) => Promise<string>;
} | null>(null);

// --- the browser's speech recognition (not in TypeScript's DOM types) ---------------

interface RecognitionResult {
  isFinal: boolean;
  0: { transcript: string };
}
interface Recognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: { results: ArrayLike<RecognitionResult> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type RecognitionConstructor = new () => Recognition;

function recognitionClass(): RecognitionConstructor | null {
  if (typeof window === "undefined") return null;
  const scope = window as unknown as { SpeechRecognition?: RecognitionConstructor; webkitSpeechRecognition?: RecognitionConstructor };
  return scope.SpeechRecognition ?? scope.webkitSpeechRecognition ?? null;
}

const RECOGNITION_ERRORS: Record<string, string> = {
  "not-allowed": "浏览器没有允许使用麦克风。",
  "service-not-allowed": "浏览器不允许使用语音识别服务。",
  "audio-capture": "找不到麦克风。",
  "no-speech": "没有听到说话。",
  network: "浏览器的语音识别服务连不上（Chrome 要用 Google 的服务）。可以在「模型服务 → 语音输入」里改用多模态大模型。",
  "language-not-supported": "浏览器不支持识别这种语言。",
};

/** Whether this browser can record at all (HTTPS or localhost, a microphone API). */
export function canRecord(): boolean {
  return typeof window !== "undefined" && window.isSecureContext && Boolean(navigator.mediaDevices?.getUserMedia) && typeof MediaRecorder !== "undefined";
}

/** What the button can do here, or why not. */
export function voiceSupport(settings: VoiceSettings): { ok: true } | { ok: false; reason: string } {
  if (typeof window === "undefined") return { ok: false, reason: "" };
  if (!window.isSecureContext) return { ok: false, reason: "语音输入要用麦克风，需要通过 HTTPS 或 localhost 打开 CapyDesk。" };
  if (settings.mode === "browser") {
    return recognitionClass()
      ? { ok: true }
      : { ok: false, reason: "这个浏览器没有语音识别（Chrome、Edge、Safari 有）。可以在「模型服务 → 语音输入」里改用多模态大模型。" };
  }
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") return { ok: false, reason: "这个浏览器不能录音。" };
  if (!settings.model) return { ok: false, reason: "还没有选择识别语音的模型：在「模型服务 → 语音输入」里设置。" };
  return { ok: true };
}

// --- recordings as 16 kHz mono WAV ----------------------------------------------------

const SAMPLE_RATE = 16_000;
/** Under 0.3 s: a tap, not something said. */
const MIN_WAV_BYTES = SAMPLE_RATE * 2 * 0.3;

/** A recording in whatever the browser recorded (WebM, MP4) as 16 kHz mono WAV, which every model API takes. */
async function toWav(recording: Blob): Promise<ArrayBuffer> {
  const context = new AudioContext();
  let decoded: AudioBuffer;
  try {
    decoded = await context.decodeAudioData(await recording.arrayBuffer());
  } finally {
    void context.close();
  }
  const offline = new OfflineAudioContext(1, Math.max(1, Math.ceil(decoded.duration * SAMPLE_RATE)), SAMPLE_RATE);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start();
  return encodeWav((await offline.startRendering()).getChannelData(0));
}

const browserLanguage = (language: VoiceLanguage) => VOICE_LANGUAGES.find((item) => item.value === language)?.browser || navigator.language || "zh-CN";

const subscribeNothing = () => () => {};

type VoiceState = "idle" | "listening" | "recording" | "transcribing";

/**
 * The microphone button of a composer. Browser recognition writes into the
 * text box while you speak; a model gets the recording when you stop.
 * Spoken text goes after what is typed. With `message`, the chat's model
 * hears: the recording itself becomes part of the message.
 */
export function VoiceButton({ text, setText, message, disabled, onBusyChange, onNotice }: {
  text: string;
  setText: (text: string) => void;
  message?: { add: (wav: ArrayBuffer) => void; secondsLeft: number };
  disabled?: boolean;
  /** Listening, recording or waiting for the transcript: the message shouldn't be sent yet. */
  onBusyChange: (busy: boolean) => void;
  onNotice: (message: string | null) => void;
}) {
  const voice = useContext(VoiceContext);
  // What this browser can do is only known after hydration (the server renders it as able).
  const hydrated = useSyncExternalStore(subscribeNothing, () => true, () => false);
  const [state, setState] = useState<VoiceState>("idle");
  const [seconds, setSeconds] = useState(0);
  const textRef = useRef(text);
  useEffect(() => {
    textRef.current = text;
  }, [text]);
  const stopRef = useRef<{ stop: () => void; cancel: () => void } | null>(null);

  useEffect(() => {
    onBusyChange(state !== "idle");
  }, [state, onBusyChange]);
  // Leaving the page (or this chat) ends a recording without sending it.
  useEffect(() => () => stopRef.current?.cancel(), []);

  const listen = useCallback((settings: VoiceSettings) => {
    const Recognition = recognitionClass()!;
    const recognition = new Recognition();
    recognition.lang = browserLanguage(settings.language);
    recognition.continuous = true;
    recognition.interimResults = true;
    const base = textRef.current;
    let spoken = "";
    let cancelled = false;
    recognition.onresult = (event) => {
      const results = Array.from(event.results);
      spoken = results.filter((result) => result.isFinal).map((result) => result[0].transcript).join("");
      const pending = results.filter((result) => !result.isFinal).map((result) => result[0].transcript).join("");
      setText(appendDictation(base, spoken + pending));
    };
    recognition.onerror = (event) => {
      if (event.error !== "aborted") onNotice(RECOGNITION_ERRORS[event.error] ?? `语音识别出错（${event.error}）。`);
    };
    recognition.onend = () => {
      setText(cancelled ? base : appendDictation(base, spoken));
      stopRef.current = null;
      setState("idle");
    };
    stopRef.current = {
      stop: () => recognition.stop(),
      cancel: () => {
        cancelled = true;
        recognition.abort();
      },
    };
    recognition.start();
    setState("listening");
  }, [setText, onNotice]);

  const record = useCallback(async (deliver: (wav: ArrayBuffer) => Promise<void> | void, maxSeconds: number) => {
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
    } catch (error) {
      const name = (error as DOMException).name;
      onNotice(name === "NotAllowedError" ? "浏览器没有允许使用麦克风。" : name === "NotFoundError" ? "找不到麦克风。" : `不能录音：${(error as Error).message}`);
      return;
    }
    const recorder = new MediaRecorder(stream);
    const chunks: Blob[] = [];
    let cancelled = false;
    const started = Date.now();
    const timer = setInterval(() => {
      const elapsed = Math.floor((Date.now() - started) / 1000);
      setSeconds(elapsed);
      if (elapsed >= maxSeconds && recorder.state === "recording") recorder.stop();
    }, 250);
    recorder.ondataavailable = (event) => {
      if (event.data.size) chunks.push(event.data);
    };
    recorder.onstop = async () => {
      clearInterval(timer);
      stream.getTracks().forEach((track) => track.stop());
      stopRef.current = null;
      if (cancelled || !chunks.length) {
        setState("idle");
        return;
      }
      setState("transcribing");
      try {
        const wav = await toWav(new Blob(chunks, { type: recorder.mimeType }));
        if (wav.byteLength > VOICE_LIMITS.bytes) throw new Error("录音太长了。");
        if (wav.byteLength < MIN_WAV_BYTES) throw new Error("录音太短了。");
        await deliver(wav);
      } catch (error) {
        onNotice(`语音没有录成：${(error as Error).message}`);
      } finally {
        setState("idle");
      }
    };
    stopRef.current = {
      stop: () => recorder.state === "recording" && recorder.stop(),
      cancel: () => {
        cancelled = true;
        if (recorder.state === "recording") recorder.stop();
      },
    };
    setSeconds(0);
    recorder.start(1000);
    setState("recording");
  }, [onNotice]);

  if (!voice) return null;
  const asMessage = hydrated && message && canRecord() ? message : null;
  const support = hydrated && !asMessage ? voiceSupport(voice.settings) : { ok: true as const };

  const dictate = async (wav: ArrayBuffer) => {
    const spoken = await voice.transcribe(wavBase64(wav)).catch((error: Error) => {
      throw new Error(`识别失败，${error.message}`);
    });
    if (spoken.trim()) setText(appendDictation(textRef.current, spoken));
    else onNotice("没有识别出文字。");
  };

  const toggle = () => {
    onNotice(null);
    if (state === "listening" || state === "recording") {
      stopRef.current?.stop();
      return;
    }
    if (state !== "idle") return;
    if (!support.ok) {
      onNotice(support.reason);
      return;
    }
    if (asMessage) {
      if (asMessage.secondsLeft < 1) onNotice("这条消息的语音已经够多了，先发出去，或者删掉一段。");
      else void record(asMessage.add, asMessage.secondsLeft);
    } else if (voice.settings.mode === "browser") listen(voice.settings);
    else void record(dictate, VOICE_LIMITS.seconds);
  };

  const active = state === "listening" || state === "recording";
  const title = !support.ok
    ? support.reason
    : state === "listening" ? "正在听写，点击结束"
      : state === "recording" ? (asMessage ? "正在录音，点击结束" : "正在录音，点击结束并识别")
        : state === "transcribing" ? "正在处理录音…"
          : asMessage ? "发语音：当前模型能直接听录音"
          : voice.settings.mode === "browser" ? "语音输入（浏览器识别）" : `语音输入（${voice.settings.model?.id ?? "多模态大模型"}）`;

  return (
    <span className="inline-flex items-center gap-1">
      <button
        type="button"
        title={title}
        aria-label={active ? "结束语音输入" : "语音输入"}
        aria-pressed={active}
        onClick={toggle}
        disabled={disabled || state === "transcribing"}
        className={`rounded-md p-1.5 disabled:opacity-40 ${
          active ? "bg-red-500/20 text-red-300 hover:bg-red-500/30" : support.ok ? "text-zinc-400 hover:bg-white/10 hover:text-zinc-200" : "text-zinc-600 hover:bg-white/5"
        }`}
      >
        {state === "transcribing" ? <Loader2 className="size-4 animate-spin" /> : active ? <Square className="size-4 fill-current" /> : <Mic className="size-4" />}
      </button>
      {active && (
        <>
          <span className="inline-flex items-center gap-1 text-xs text-red-300">
            <span className="size-1.5 animate-pulse rounded-full bg-red-400" />
            {state === "recording" ? clock(seconds) : "听写中"}
          </span>
          <button type="button" title="取消，不要这段语音" aria-label="取消语音输入" onClick={() => stopRef.current?.cancel()} className="rounded p-0.5 text-zinc-500 hover:bg-white/10 hover:text-zinc-200">
            <X className="size-3.5" />
          </button>
        </>
      )}
      {state === "transcribing" && <span className="text-xs text-zinc-400">{asMessage ? "处理中…" : "识别中…"}</span>}
    </span>
  );
}
