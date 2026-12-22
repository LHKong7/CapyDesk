/**
 * Voice input through the model gateway (lib/agent/voice.ts): a recording
 * (WAV, made by the browser) goes to a multimodal model that takes audio and
 * comes back as text. pi-ai has no audio content, so the request is made
 * here with the provider's stored credential: OpenAI-style providers get a
 * Chat Completions request with an `input_audio` part (streamed, as some
 * omni models require), Gemini its own `generateContent` with inline data,
 * and speech-to-text models (Whisper, SenseVoice, …) the provider's
 * `/audio/transcriptions`. A chat model that hears through another API
 * (Responses, Mistral, Vertex, a subscription) is asked like in a chat
 * (capyspark/gateway/audio.ts). Requests use the gateway's HTTP client (proxies).
 */
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

import { BUILTIN_PROVIDER_IDS } from "../../lib/agent/providers";
import { inputAudio, textOnlyAnswer } from "./audio";

import {
  AUDIO_MODEL_HINT,
  AUDIO_MODELS,
  cleanTranscript,
  isTranscriptionModel,
  OTHER_AUDIO_MODELS,
  transcriptionPrompt,
  type VoiceApi,
  type VoiceLanguage,
  type VoiceProvider,
} from "../../lib/agent/voice";

const TIMEOUT_MS = 120_000;

function apiOf(api: string | undefined): VoiceApi | null {
  if (api === "openai-completions" || api === "openai-responses") return "openai";
  if (api === "google-generative-ai") return "google";
  return null;
}

/** Providers with a credential (or a custom endpoint) whose API can take audio. */
export function voiceProviders(runtime: ModelRuntime): VoiceProvider[] {
  const providers: VoiceProvider[] = [];
  for (const provider of runtime.getProviders()) {
    const models = runtime.getModels(provider.id);
    const api = apiOf(models[0]?.api);
    // A custom endpoint (models.json, the settings' 自定义接口) may take audio whatever its models are called.
    const custom = !BUILTIN_PROVIDER_IDS.includes(provider.id);
    // Subscriptions signed in with OAuth (ChatGPT, …) don't open the provider's public API.
    if (!api || runtime.isUsingOAuth(provider.id) || !(custom || runtime.hasConfiguredAuth(provider.id))) continue;
    const own = models.map((model) => model.id).filter((id) => AUDIO_MODEL_HINT.test(id)).slice(0, 30);
    const known = AUDIO_MODELS[provider.id] ?? [];
    // A built-in provider without a model known to hear (DeepSeek, …) is no use here; a custom endpoint may be.
    if (!custom && !known.length && !own.length) continue;
    const suggested = [...known, ...own, ...(known.length ? [] : OTHER_AUDIO_MODELS)];
    providers.push({ id: provider.id, name: provider.name, api, models: [...new Set(suggested)] });
  }
  return providers.sort((a, b) => a.name.localeCompare(b.name));
}

export interface TranscribeRequest {
  provider: string;
  model: string;
  language: VoiceLanguage;
  /** Base64 WAV. */
  data: string;
}

async function failure(response: Response, provider: string): Promise<Error> {
  const body = await response.text().catch(() => "");
  let message = body.trim().slice(0, 300);
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string } | string; message?: string };
    message = (typeof parsed.error === "string" ? parsed.error : parsed.error?.message) ?? parsed.message ?? message;
  } catch {
    /* not JSON */
  }
  return new Error(`${provider} 返回 ${response.status}${message ? `：${message}` : ""}`);
}

/** The text of a Chat Completions reply, streamed (SSE) or whole. */
async function chatText(response: Response): Promise<string> {
  if (!(response.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const json = await response.json() as { choices?: { message?: { content?: unknown } }[] };
    const content = json.choices?.[0]?.message?.content;
    return typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => (part as { text?: string }).text ?? "").join("") : "";
  }
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let text = "";
  const take = (line: string) => {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return;
    try {
      const event = JSON.parse(data) as { choices?: { delta?: { content?: unknown } }[]; error?: { message?: string } };
      if (event.error) throw new Error(event.error.message ?? "the model reported an error");
      const content = event.choices?.[0]?.delta?.content;
      if (typeof content === "string") text += content;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    lines.forEach(take);
  }
  take(buffer);
  return text;
}

export interface TranscribeWith {
  runtime: ModelRuntime;
  /** Asks a chat model that hears about a recording; null for other models. */
  ask: (provider: string, model: string) => ((question: string, wav: string, signal: AbortSignal) => Promise<string>) | null;
}

export async function transcribe({ runtime, ask }: TranscribeWith, request: TranscribeRequest, userAgent: string): Promise<string> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const prompt = transcriptionPrompt(request.language);
  const chatApi = runtime.getModel(request.provider, request.model)?.api;
  if (chatApi && ((chatApi !== "openai-completions" && chatApi !== "google-generative-ai") || runtime.isUsingOAuth(request.provider))) {
    const question = ask(request.provider, request.model);
    if (question) return cleanTranscript(await question(prompt, request.data, signal));
  }
  const models = runtime.getModels(request.provider);
  const api = apiOf(models[0]?.api);
  if (!api) throw new Error(`模型服务 ${request.provider} 不可用，或者不能接收语音。`);
  const auth = (await runtime.getAuth(request.provider))?.auth ?? {};
  const baseUrl = (auth.baseUrl ?? models.find((model) => model.id === request.model)?.baseUrl ?? models[0].baseUrl ?? "").replace(/\/+$/, "");
  if (!baseUrl) throw new Error(`模型服务 ${request.provider} 没有接口地址。`);
  const headers: Record<string, string> = { "user-agent": userAgent };
  for (const [name, value] of Object.entries(auth.headers ?? {})) if (typeof value === "string") headers[name] = value;

  if (api === "google") {
    if (auth.apiKey) headers["x-goog-api-key"] = auth.apiKey;
    headers["content-type"] = "application/json";
    const response = await fetch(`${baseUrl}/models/${encodeURIComponent(request.model)}:generateContent`, {
      method: "POST",
      headers,
      signal,
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }, { inline_data: { mime_type: "audio/wav", data: request.data } }] }],
        generationConfig: { temperature: 0 },
      }),
    });
    if (!response.ok) throw await failure(response, request.provider);
    const json = await response.json() as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
    return cleanTranscript((json.candidates?.[0]?.content?.parts ?? []).map((part) => part.text ?? "").join(""));
  }

  if (auth.apiKey) headers.authorization = `Bearer ${auth.apiKey}`;
  if (isTranscriptionModel(request.model)) {
    const form = new FormData();
    form.append("file", new Blob([Buffer.from(request.data, "base64")], { type: "audio/wav" }), "speech.wav");
    form.append("model", request.model);
    form.append("response_format", "json");
    const code = request.language === "zh" || request.language === "en" || request.language === "ja" ? request.language : "";
    if (code) form.append("language", code);
    // Whisper writes Mandarin in traditional characters unless the prompt is in simplified ones.
    if (request.language === "zh") form.append("prompt", "以下是普通话的句子，使用简体中文。");
    const response = await fetch(`${baseUrl}/audio/transcriptions`, { method: "POST", headers, body: form, signal });
    if (!response.ok) throw await failure(response, request.provider);
    const json = await response.json() as { text?: string };
    return cleanTranscript(json.text ?? "");
  }

  headers["content-type"] = "application/json";
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers,
    signal,
    body: JSON.stringify({
      model: request.model,
      stream: true,
      // Omni models answer with speech too unless asked for text only.
      ...(textOnlyAnswer(request.model) ? { modalities: ["text"] } : {}),
      messages: [{
        role: "user",
        content: [{ type: "text", text: prompt }, { type: "input_audio", input_audio: inputAudio(baseUrl, { data: request.data }) }],
      }],
    }),
  });
  if (!response.ok) throw await failure(response, request.provider);
  return cleanTranscript(await chatText(response));
}

