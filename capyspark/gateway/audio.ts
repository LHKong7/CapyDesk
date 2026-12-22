/**
 * Voice messages in model requests (lib/agent/audio.ts). pi-ai's messages
 * hold text and images, so a recording goes through it as a marker in the
 * text, and pi-ai's `onPayload` hook puts the provider's own audio part in
 * its place just before the request is sent:
 *
 * - Chat Completions: `input_audio` with base64 and `format`; DashScope and
 *   Xiaomi want the base64 as a data URL (their SDK and docs).
 * - Responses: `input_audio` with a data URL in `audio_url`.
 * - Gemini (API and Vertex): `inlineData`.
 * - Mistral: `input_audio` with the base64 itself.
 *
 * Models that don't hear get a note instead; what was said is in the
 * message's text.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";

import type { Context } from "@earendil-works/pi-ai";

import { type AudioContent, isAudio, takesAudio } from "../../lib/agent/audio";

type Json = Record<string, unknown>;

/** The model fields that decide how audio is sent. */
export interface AudioModel {
  api: string;
  provider: string;
  id: string;
  baseUrl?: string;
}

const RECORDING_NOTE = "[The recording of the voice message above follows. Where the transcript differs from it, go by the recording.]";
export const UNHEARD_NOTE = "[You can't hear the recording of the voice message above; go by its transcript.]";

/** `audio` of the models in models.json: what the user said about a custom endpoint's model. */
export class AudioFlags {
  private stamp = "";
  private flags = new Map<string, boolean>();

  constructor(private readonly file: string) {}

  get(model: AudioModel): boolean | undefined {
    try {
      const { mtimeMs, size } = fs.statSync(this.file);
      const stamp = `${mtimeMs}:${size}`;
      if (stamp !== this.stamp) {
        this.flags = this.read();
        this.stamp = stamp;
      }
    } catch {
      this.flags = new Map();
      this.stamp = "";
    }
    return this.flags.get(`${model.provider}\n${model.id}`);
  }

  private read() {
    const flags = new Map<string, boolean>();
    const config = JSON.parse(fs.readFileSync(this.file, "utf8")) as { providers?: Record<string, { models?: { id?: unknown; audio?: unknown }[] }> };
    for (const [provider, entry] of Object.entries(config.providers ?? {})) {
      for (const model of Array.isArray(entry?.models) ? entry.models : []) {
        if (typeof model?.id === "string" && typeof model.audio === "boolean") flags.set(`${provider}\n${model.id}`, model.audio);
      }
    }
    return flags;
  }
}

/** Which models hear: the user's word, else what is known; not one whose provider refused a recording. */
export class Hearing {
  private readonly refused = new Set<string>();

  constructor(private readonly flags: AudioFlags) {}

  hears(model: AudioModel): boolean {
    if (this.refused.has(`${model.provider}\n${model.id}`)) return false;
    return this.flags.get(model) ?? takesAudio(model);
  }

  refuse(model: AudioModel) {
    this.refused.add(`${model.provider}\n${model.id}`);
  }

  /** Try again: the model's settings changed. */
  forget(provider?: string) {
    for (const key of this.refused) if (!provider || key.startsWith(`${provider}\n`)) this.refused.delete(key);
  }
}

/** An `input_audio` value for Chat Completions. */
export function inputAudio(baseUrl: string | undefined, audio: Pick<AudioContent, "data">): { data: string; format: "wav" } {
  let host = "";
  try {
    host = new URL(baseUrl ?? "").hostname;
  } catch {
    /* no address: the plain form */
  }
  if (/(^|\.)aliyuncs\.com$/.test(host)) return { data: `data:;base64,${audio.data}`, format: "wav" };
  if (/(^|\.)(xiaomimimo\.com|mi\.com)$/.test(host)) return { data: `data:audio/wav;base64,${audio.data}`, format: "wav" };
  return { data: audio.data, format: "wav" };
}

/** Omni models of Qwen answer with speech too unless asked for text only. */
export function textOnlyAnswer(modelId: string): boolean {
  return /qwen.*omni/i.test(modelId);
}

function audioPart(model: AudioModel, audio: AudioContent): Json {
  switch (model.api) {
    case "google-generative-ai":
    case "google-vertex":
      return { inlineData: { mimeType: audio.mimeType, data: audio.data } };
    case "openai-responses":
    case "openai-codex-responses":
      return { type: "input_audio", audio_url: `data:${audio.mimeType};base64,${audio.data}` };
    case "mistral-conversations":
      return { type: "input_audio", input_audio: audio.data };
    default:
      return { type: "input_audio", input_audio: inputAudio(model.baseUrl, audio) };
  }
}

function textPart(api: string, text: string): Json {
  if (api.startsWith("google")) return { text };
  return { type: api.startsWith("openai-") && api.endsWith("responses") ? "input_text" : "text", text };
}

/** The context with every recording replaced; `context` itself when it has none. */
function replaceAudio(context: Context, replace: (audio: AudioContent) => string): Context {
  let changed = false;
  const messages = context.messages.map((message) => {
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content) || !content.some(isAudio)) return message;
    changed = true;
    return { ...message, content: content.map((block) => isAudio(block) ? { type: "text", text: replace(block) } : block) } as typeof message;
  });
  return changed ? { ...context, messages } : context;
}

export function withoutAudio(context: Context): Context {
  return replaceAudio(context, () => UNHEARD_NOTE);
}

const MARKER = /\[\[capydesk-recording:([0-9a-f-]{36})\]\]/;

/**
 * The context pi-ai can take, and the hook that puts the recordings into the
 * request; null when the context has none.
 */
export function prepareAudio(model: AudioModel, context: Context, note = RECORDING_NOTE): { context: Context; onPayload: (payload: unknown) => unknown } | null {
  const recordings = new Map<string, AudioContent>();
  const marked = replaceAudio(context, (audio) => {
    const id = randomUUID();
    recordings.set(id, audio);
    return `${note}[[capydesk-recording:${id}]]`;
  });
  if (!recordings.size) return null;

  /** `text` as parts around its recordings; `like` is the part it came from. */
  const parts = (text: string, like?: Json): Json[] => {
    const pieces = text.split(MARKER); // text, id, text, id, …, text
    const result: Json[] = [];
    pieces.forEach((piece, index) => {
      if (index % 2 === 1) {
        const audio = recordings.get(piece);
        if (audio) result.push(audioPart(model, audio));
      } else if (piece) {
        result.push(like ? { ...like, text: piece } : textPart(model.api, piece));
      }
    });
    return result;
  };
  const place = (content: unknown): unknown => {
    if (typeof content === "string") return MARKER.test(content) ? parts(content) : content;
    if (!Array.isArray(content) || !content.some((part) => MARKER.test(String((part as Json)?.text ?? "")))) return content;
    return content.flatMap((part: Json) => {
      if (typeof part?.text !== "string") return [part];
      if (MARKER.test(part.text)) return parts(part.text, part);
      // A message that is only a recording has an empty text, which some providers refuse.
      return part.text ? [part] : [];
    });
  };
  return {
    context: marked,
    onPayload: (payload) => {
      const request = { ...(payload as Json) };
      for (const [list, field] of [["messages", "content"], ["input", "content"], ["contents", "parts"]] as const) {
        if (!Array.isArray(request[list])) continue;
        request[list] = (request[list] as Json[]).map((message) => {
          const content = message?.[field];
          const placed = place(content);
          return placed === content ? message : { ...message, [field]: placed };
        });
      }
      if (model.api === "openai-completions" && textOnlyAnswer(model.id)) request.modalities ??= ["text"];
      return request;
    },
  };
}

/** Whether an error reply can mean that the provider doesn't take this audio (a bad request, not a limit or a login). */
export function mayRefuseAudio(errorMessage: string | undefined): boolean {
  const text = errorMessage ?? "";
  if (/\b(401|402|403|408|429|5\d\d)\b/.test(text) && !/audio/i.test(text)) return false;
  return /\b4(00|04|13|15|22)\b|audio|modalit|mime|unsupported|not support|INVALID_ARGUMENT/i.test(text);
}
