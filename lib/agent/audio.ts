/**
 * Voice messages (client-safe): a recording sent to a chat model that hears.
 *
 * pi-ai knows text and images only, so a recording travels as a block of
 * CapyDesk's own (`AudioContent`) in the user's message: the session file
 * keeps it, the model gateway puts it into the provider's request
 * (capyspark/gateway/audio.ts), and the chat plays it. Its transcript is in
 * the message's text (`withVoice` in attachments.ts), so titles, search,
 * summaries and models that don't hear have what was said.
 */

/** A recording in a user message: 16 kHz mono WAV as base64 (empty in the browser, which gets a URL). */
export interface AudioContent {
  type: "audio";
  data: string;
  mimeType: "audio/wav";
}

/** One message's recordings: how many, how long together, and as base64. */
export const CLIP_LIMITS = { count: 3, seconds: 120, base64: 6 * 1024 * 1024 } as const;

const WAV_BYTES_PER_SECOND = 32_000;

/** The length of a recording from its base64 size. */
export function audioSeconds(base64Length: number): number {
  return Math.max(0, (base64Length * 0.75 - 44) / WAV_BYTES_PER_SECOND);
}

export function isAudio(block: unknown): block is AudioContent {
  return Boolean(block) && typeof block === "object" && (block as { type?: unknown }).type === "audio";
}

/** Providers that serve models which hear elsewhere, without taking audio themselves (models.dev). */
const TEXT_ONLY_PROVIDERS = new Set(["github-copilot", "huggingface", "cloudflare-ai-gateway", "cloudflare-workers-ai", "azure"]);

const GEMINI = /^gemini-(?!.*(?:image|banana|tts|embedding|live|decision))/;
const CHAT_AUDIO = /(?:^|-)omni(?:-|$)(?!.*(?:realtime|captioner))|^gpt-audio|^gpt-4o(?:-mini)?-audio|^mimo-v2\.6-(?:flash|pro)/;
const VOXTRAL = /^voxtral-(?:small|mini)(?!.*(?:transcribe|tts|realtime))/;
const RESPONSES_AUDIO = /^gpt-6\.3-astra/;

/**
 * Whether a model takes audio in a chat request, by its API and id: pi's
 * catalog doesn't say, so this follows what models.dev lists. Errs towards
 * no; for a custom endpoint the user decides (`supportsAudio`), and the
 * gateway notices when a provider refuses a recording.
 */
export function takesAudio({ api, provider, id }: { api: string; provider: string; id: string }): boolean {
  if (TEXT_ONLY_PROVIDERS.has(provider)) return false;
  // "openrouter: google/gemini-…:batch" → "gemini-…"
  const name = id.toLowerCase().replace(/^~/, "").split("/").at(-1)!.split(":")[0];
  switch (api) {
    case "google-generative-ai":
    case "google-vertex":
      return GEMINI.test(name);
    case "openai-completions":
      return GEMINI.test(name) || CHAT_AUDIO.test(name) || VOXTRAL.test(name);
    case "mistral-conversations":
      return VOXTRAL.test(name);
    case "openai-responses":
    case "openai-codex-responses":
      return RESPONSES_AUDIO.test(name);
    default:
      return false;
  }
}

/** APIs a recording can be sent through (the custom endpoint form offers it for these). */
export function apiCarriesAudio(api: string): boolean {
  return ["google-generative-ai", "google-vertex", "openai-completions", "mistral-conversations", "openai-responses", "openai-codex-responses"].includes(api);
}
