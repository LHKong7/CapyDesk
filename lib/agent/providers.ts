/**
 * Public provider metadata from pi-ai/pi-coding-agent 1.5.2:
 * providers/all.js, providers/*.js, env-api-keys.js, and docs/models-configuration.md.
 * Keep this shared module dependency-free; credentials stay in server-side storage.
 */
export const API_KEY_PROVIDERS: { id: string; name: string; env: string }[] = [
  { id: "anthropic", name: "Anthropic (Claude)", env: "ANTHROPIC_API_KEY" },
  { id: "openai", name: "OpenAI", env: "OPENAI_API_KEY" },
  { id: "google", name: "Google Gemini", env: "GEMINI_API_KEY" },
  { id: "openrouter", name: "OpenRouter", env: "OPENROUTER_API_KEY" },
  { id: "deepseek", name: "DeepSeek", env: "DEEPSEEK_API_KEY" },
  { id: "xai", name: "xAI", env: "XAI_API_KEY" },
  { id: "mistral", name: "Mistral", env: "MISTRAL_API_KEY" },
  { id: "groq", name: "Groq", env: "GROQ_API_KEY" },
  { id: "ant-ling", name: "Ant Ling", env: "ANT_LING_API_KEY" },
  { id: "baseten", name: "Baseten", env: "BASETEN_API_KEY" },
  { id: "cerebras", name: "Cerebras", env: "CEREBRAS_API_KEY" },
  { id: "fireworks", name: "Fireworks", env: "FIREWORKS_API_KEY" },
  { id: "github-copilot", name: "GitHub Copilot", env: "COPILOT_GITHUB_TOKEN" },
  { id: "google-vertex", name: "Google Vertex AI", env: "GOOGLE_CLOUD_API_KEY" },
  { id: "huggingface", name: "Hugging Face", env: "HF_TOKEN" },
  { id: "kimi-coding", name: "Kimi For Coding", env: "KIMI_API_KEY" },
  { id: "meta", name: "Meta", env: "META_API_KEY" },
  { id: "minimax-cn", name: "MiniMax (China)", env: "MINIMAX_CN_API_KEY" },
  { id: "minimax", name: "MiniMax (Global)", env: "MINIMAX_API_KEY" },
  { id: "moonshotai-cn", name: "Moonshot AI (China)", env: "MOONSHOT_API_KEY" },
  { id: "moonshotai", name: "Moonshot AI (Global)", env: "MOONSHOT_API_KEY" },
  { id: "nvidia", name: "NVIDIA", env: "NVIDIA_API_KEY" },
  { id: "opencode-go", name: "OpenCode Go", env: "OPENCODE_API_KEY" },
  { id: "opencode", name: "OpenCode Zen", env: "OPENCODE_API_KEY" },
  { id: "qwen-token-plan-cn", name: "Qwen Token Plan (China)", env: "QWEN_TOKEN_PLAN_CN_API_KEY" },
  { id: "qwen-token-plan", name: "Qwen Token Plan (Global)", env: "QWEN_TOKEN_PLAN_API_KEY" },
  { id: "qwen-token-plan-individual-cn", name: "Qwen Token Plan Individual (China)", env: "QWEN_TOKEN_PLAN_CN_API_KEY" },
  { id: "qwen-token-plan-individual", name: "Qwen Token Plan Individual (Global)", env: "QWEN_TOKEN_PLAN_API_KEY" },
  { id: "radius", name: "Radius", env: "RADIUS_API_KEY" },
  { id: "together", name: "Together", env: "TOGETHER_API_KEY" },
  { id: "vercel-ai-gateway", name: "Vercel AI Gateway", env: "AI_GATEWAY_API_KEY" },
  { id: "xiaomi", name: "Xiaomi", env: "XIAOMI_API_KEY" },
  { id: "xiaomi-token-plan-ams", name: "Xiaomi Token Plan (Amsterdam)", env: "XIAOMI_TOKEN_PLAN_AMS_API_KEY" },
  { id: "xiaomi-token-plan-cn", name: "Xiaomi Token Plan (China)", env: "XIAOMI_TOKEN_PLAN_CN_API_KEY" },
  { id: "xiaomi-token-plan-sgp", name: "Xiaomi Token Plan (Singapore)", env: "XIAOMI_TOKEN_PLAN_SGP_API_KEY" },
  { id: "zai-coding-cn", name: "Z.AI Coding Plan (China)", env: "ZAI_CODING_CN_API_KEY" },
  { id: "zai", name: "Z.AI Coding Plan (Global)", env: "ZAI_API_KEY" },
];

// Includes OAuth-only, cloud-configured, and classifier-only providers so custom IDs cannot replace them.
export const BUILTIN_PROVIDER_IDS: readonly string[] = [
  "amazon-bedrock",
  "ant-ling",
  "anthropic",
  "azure",
  "baseten",
  "cerebras",
  "cloudflare-ai-gateway",
  "cloudflare-workers-ai",
  "deepseek",
  "fireworks",
  "github-copilot",
  "google",
  "google-vertex",
  "groq",
  "huggingface",
  "kimi-coding",
  "meta",
  "minimax",
  "minimax-cn",
  "mistral",
  "moonshotai",
  "moonshotai-cn",
  "nvidia",
  "openai",
  "openai-codex",
  "opencode",
  "opencode-go",
  "openrouter",
  "qwen-token-plan",
  "qwen-token-plan-cn",
  "qwen-token-plan-individual",
  "qwen-token-plan-individual-cn",
  "radius",
  "together",
  "typesafe",
  "vercel-ai-gateway",
  "xai",
  "xiaomi",
  "xiaomi-token-plan-ams",
  "xiaomi-token-plan-cn",
  "xiaomi-token-plan-sgp",
  "zai",
  "zai-coding-cn",
];

export const CUSTOM_PROVIDER_APIS = [
  { id: "openai-completions", name: "OpenAI Chat Completions" },
  { id: "openai-responses", name: "OpenAI Responses" },
  { id: "anthropic-messages", name: "Anthropic Messages" },
  { id: "google-generative-ai", name: "Google Gemini" },
] as const;

export type CustomProviderApi = (typeof CUSTOM_PROVIDER_APIS)[number]["id"];

export type CustomProviderConfig = {
  provider: string;
  baseUrl: string;
  api: CustomProviderApi;
  modelId: string;
  supportsImages: boolean;
  /** The model takes recordings (voice messages, lib/agent/audio.ts); unset: judged by its name. */
  supportsAudio?: boolean;
  contextWindow: number;
  maxTokens: number;
  noAuth: boolean;
};

export type CustomProviderInput = CustomProviderConfig & { key: string };
