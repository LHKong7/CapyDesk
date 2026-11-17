"use client";

import { KeyRound, Loader2 } from "lucide-react";
import { useState } from "react";

/** Providers with a single API key, as named in pi (see pi's providers docs). */
const PROVIDERS = [
  { id: "anthropic", name: "Anthropic (Claude)", env: "ANTHROPIC_API_KEY" },
  { id: "openai", name: "OpenAI", env: "OPENAI_API_KEY" },
  { id: "google", name: "Google Gemini", env: "GEMINI_API_KEY" },
  { id: "openrouter", name: "OpenRouter", env: "OPENROUTER_API_KEY" },
  { id: "deepseek", name: "DeepSeek", env: "DEEPSEEK_API_KEY" },
  { id: "xai", name: "xAI", env: "XAI_API_KEY" },
  { id: "mistral", name: "Mistral", env: "MISTRAL_API_KEY" },
  { id: "groq", name: "Groq", env: "GROQ_API_KEY" },
];

export function ApiKeyForm({
  configured,
  busy,
  onSave,
}: {
  configured: string[];
  busy: boolean;
  onSave: (provider: string, key: string) => void;
}) {
  const [provider, setProvider] = useState(PROVIDERS[0].id);
  const [key, setKey] = useState("");
  const env = PROVIDERS.find((p) => p.id === provider)?.env;

  return (
    <form
      className="space-y-3 text-sm"
      onSubmit={(e) => {
        e.preventDefault();
        if (key.trim()) {
          onSave(provider, key.trim());
          setKey("");
        }
      }}
    >
      <div className="flex items-center gap-2 font-medium text-zinc-100">
        <KeyRound className="size-4 text-sky-400" /> 配置模型 API Key
      </div>
      <p className="text-xs leading-relaxed text-zinc-400">
        密钥保存在本项目的 <code className="text-zinc-300">.anywhere/pi/auth.json</code>（权限 600，不会提交到
        git）。也可以在启动前设置环境变量{env ? <code className="text-zinc-300"> {env}</code> : null}。
        操作桌面需要支持图片输入的模型，推荐 Claude。
      </p>
      <select
        value={provider}
        onChange={(e) => setProvider(e.target.value)}
        className="w-full rounded-md border border-white/10 bg-zinc-950 px-2.5 py-2 outline-none focus:border-sky-500"
      >
        {PROVIDERS.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
            {configured.includes(p.id) ? "（已配置）" : ""}
          </option>
        ))}
      </select>
      <input
        type="password"
        value={key}
        onChange={(e) => setKey(e.target.value)}
        placeholder="粘贴 API Key"
        autoComplete="off"
        className="w-full rounded-md border border-white/10 bg-zinc-950 px-2.5 py-2 font-mono text-xs outline-none focus:border-sky-500"
      />
      <button
        type="submit"
        disabled={busy || !key.trim()}
        className="inline-flex w-full items-center justify-center gap-2 rounded-md bg-sky-500 px-3 py-2 text-sm font-medium text-zinc-950 hover:bg-sky-400 disabled:opacity-50"
      >
        {busy && <Loader2 className="size-4 animate-spin" />}
        保存并重启 Agent
      </button>
    </form>
  );
}
