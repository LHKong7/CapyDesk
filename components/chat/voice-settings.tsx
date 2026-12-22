"use client";

import { CheckCircle2, Loader2, TriangleAlert } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import {
  DEFAULT_VOICE,
  encodeWav,
  isTranscriptionModel,
  VOICE_LANGUAGES,
  type VoiceLanguage,
  type VoiceMode,
  type VoiceProvider,
  type VoiceSettings,
  wavBase64,
} from "@/lib/agent/voice";

import { inputClass, type ProviderAccess } from "./provider-settings";
import { voiceSupport } from "./voice";

const MODES: { value: VoiceMode; label: string; description: string }[] = [
  {
    value: "browser",
    label: "浏览器识别",
    description: "用浏览器自带的语音识别，不用配置，边说边出字。Chrome 要连 Google 的服务（国内网络通常不行），Edge、Safari 用各自的服务。",
  },
  {
    value: "model",
    label: "多模态大模型",
    description: "浏览器录音，说完后交给一个能听语音的模型（GPT-4o 音频版、Gemini、通义千问 Omni 等）转成文字，用这里已经配置的密钥。Whisper、SenseVoice 这类语音转写模型也可以。",
  },
];

/**
 * The "语音输入" tab of the model service settings: browser recognition or a
 * multimodal model (lib/agent/voice.ts), the language, and a check that the
 * model takes audio.
 */
export function VoiceSettingsPanel({ request }: Pick<ProviderAccess, "request">) {
  const [draft, setDraft] = useState<VoiceSettings | null>(null);
  const [providers, setProviders] = useState<VoiceProvider[] | null>(null);
  const [status, setStatus] = useState<{ busy?: "save" | "check"; error?: string; notice?: string }>({});

  useEffect(() => {
    let cancelled = false;
    request<{ settings: VoiceSettings; providers: VoiceProvider[] }>({ type: "get_voice" })
      .then((reply) => {
        if (cancelled) return;
        setDraft(reply.settings);
        setProviders(reply.providers);
      })
      .catch((error: Error) => {
        if (cancelled) return;
        setDraft({ ...DEFAULT_VOICE });
        setProviders([]);
        setStatus({ error: error.message });
      });
    return () => {
      cancelled = true;
    };
  }, [request]);

  const provider = providers?.find((item) => item.id === draft?.model?.provider);
  const support = useMemo(() => (draft ? voiceSupport(draft.mode === "browser" ? draft : { ...draft, model: draft.model ?? { provider: "-", id: "-" } }) : null), [draft]);

  if (!draft || !providers) {
    return <div className="flex items-center gap-2 py-4 text-xs text-zinc-500"><Loader2 className="size-3.5 animate-spin" /> 正在读取设置…</div>;
  }

  const set = (patch: Partial<VoiceSettings>) => {
    setDraft({ ...draft, ...patch });
    setStatus({});
  };
  const pickProvider = (id: string) => {
    const next = providers.find((item) => item.id === id);
    set({ model: next ? { provider: next.id, id: next.models[0] ?? "" } : undefined });
  };
  const modelReady = Boolean(draft.model?.provider && draft.model.id.trim());

  const save = async () => {
    setStatus({ busy: "save" });
    try {
      const { settings } = await request<{ settings: VoiceSettings }>({
        type: "save_voice",
        settings: { ...draft, ...(draft.model ? { model: { provider: draft.model.provider, id: draft.model.id.trim() } } : {}) },
      });
      setDraft(settings);
      setStatus({ notice: "已保存，所有聊天的麦克风按钮都按这个设置工作。" });
    } catch (error) {
      setStatus({ error: (error as Error).message });
    }
  };

  /** One second of silence to the model: does it take this model and audio at all? */
  const check = async () => {
    if (!draft.model) return;
    setStatus({ busy: "check" });
    try {
      const { text } = await request<{ text: string }>({
        type: "transcribe",
        data: wavBase64(encodeWav(new Float32Array(16_000))),
        model: { provider: draft.model.provider, id: draft.model.id.trim() },
        language: draft.language,
      });
      setStatus({ notice: `可以使用：模型收到了录音${text ? `（对一秒静音它回答“${text.slice(0, 40)}”）` : ""}。` });
    } catch (error) {
      setStatus({ error: (error as Error).message });
    }
  };

  return (
    <div className="space-y-3">
      <label className={`flex cursor-pointer gap-2 rounded-lg border p-2.5 ${draft.direct ? "border-sky-500/60 bg-sky-500/10" : "border-white/10 hover:bg-white/5"}`}>
        <input type="checkbox" className="mt-0.5 accent-sky-500" checked={draft.direct} onChange={(event) => set({ direct: event.target.checked })} />
        <span className="min-w-0">
          <span className="block text-sm text-zinc-100">模型能听语音时，直接发录音</span>
          <span className="block text-xs leading-relaxed text-zinc-400">
            聊天用的模型支持语音输入（模型列表里标着“能听语音”，比如 Gemini、通义千问 Omni）时，麦克风录下的话作为语音发给它，同时附上转写的文字。其他模型和群聊按下面的方式先转成文字。
          </span>
        </span>
      </label>
      <p className="text-xs text-zinc-300">先转成文字时，用什么识别</p>
      <div className="space-y-1.5" role="radiogroup" aria-label="识别方式">
        {MODES.map((mode) => (
          <label key={mode.value} className={`flex cursor-pointer gap-2 rounded-lg border p-2.5 ${draft.mode === mode.value ? "border-sky-500/60 bg-sky-500/10" : "border-white/10 hover:bg-white/5"}`}>
            <input type="radio" name="voice-mode" className="mt-0.5" checked={draft.mode === mode.value} onChange={() => set({ mode: mode.value })} />
            <span className="min-w-0">
              <span className="block text-sm text-zinc-100">{mode.label}</span>
              <span className="block text-xs leading-relaxed text-zinc-400">{mode.description}</span>
            </span>
          </label>
        ))}
      </div>

      <label className="block space-y-1">
        <span className="text-xs text-zinc-300">说的语言</span>
        <select className={inputClass} value={draft.language} onChange={(event) => set({ language: event.target.value as VoiceLanguage })}>
          {VOICE_LANGUAGES.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
        </select>
      </label>

      {draft.mode === "model" && (
        providers.length === 0 ? (
          <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-xs leading-relaxed text-amber-100">
            还没有能接收语音的模型服务。先在「内置服务商」里配置 OpenAI、Google Gemini、OpenRouter 或 Groq 的密钥，或者在「自定义接口」里添加一个 OpenAI 兼容的接口（比如通义千问的 Qwen-Omni：https://dashscope.aliyuncs.com/compatible-mode/v1）。
          </p>
        ) : (
          <>
            <label className="block space-y-1">
              <span className="text-xs text-zinc-300">模型服务</span>
              <select className={inputClass} value={draft.model?.provider ?? ""} onChange={(event) => pickProvider(event.target.value)}>
                <option value="" disabled>选择…</option>
                {providers.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                {draft.model && !provider && <option value={draft.model.provider}>{draft.model.provider}（没有配置或不能接收语音）</option>}
              </select>
            </label>
            {draft.model && (
              <label className="block space-y-1">
                <span className="text-xs text-zinc-300">模型</span>
                <input
                  className={inputClass}
                  list="voice-models"
                  value={draft.model.id}
                  placeholder="例如 gpt-4o-mini-audio-preview"
                  onChange={(event) => set({ model: { provider: draft.model!.provider, id: event.target.value } })}
                />
                <datalist id="voice-models">
                  {(provider?.models ?? []).map((id) => <option key={id} value={id} />)}
                </datalist>
                <span className="block text-[11px] leading-relaxed text-zinc-500">
                  {isTranscriptionModel(draft.model.id)
                    ? "语音转写模型：录音发到这个服务的语音转写接口（/audio/transcriptions）。"
                    : provider?.api === "google"
                      ? "Gemini：录音作为音频内容发给模型，由它写出文字。"
                      : "录音作为音频内容（input_audio）发给模型，由它写出文字；模型必须支持音频输入。"}
                </span>
              </label>
            )}
          </>
        )
      )}

      {draft.mode === "browser" && support && !support.ok && (
        <p className="flex gap-1.5 text-xs text-amber-200"><TriangleAlert className="size-3.5 shrink-0" /> 当前浏览器：{support.reason}</p>
      )}
      {status.error && <p className="flex gap-1.5 text-xs text-red-300"><TriangleAlert className="size-3.5 shrink-0" /> {status.error}</p>}
      {status.notice && <p className="flex gap-1.5 text-xs text-emerald-300"><CheckCircle2 className="size-3.5 shrink-0" /> {status.notice}</p>}

      <div className="flex justify-end gap-2">
        {draft.mode === "model" && (
          <button
            type="button"
            disabled={!modelReady || status.busy !== undefined}
            onClick={() => void check()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 px-3 py-1.5 text-xs text-zinc-200 hover:bg-white/5 disabled:opacity-40"
          >
            {status.busy === "check" && <Loader2 className="size-3.5 animate-spin" />} 检查模型
          </button>
        )}
        <button
          type="button"
          disabled={(draft.mode === "model" && !modelReady) || status.busy !== undefined}
          onClick={() => void save()}
          className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-3 py-1.5 text-xs font-medium text-zinc-950 hover:bg-sky-400 disabled:opacity-40"
        >
          {status.busy === "save" && <Loader2 className="size-3.5 animate-spin" />} 保存
        </button>
      </div>
    </div>
  );
}
