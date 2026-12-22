"use client";

import { KeyRound, Loader2, Mic, Plug } from "lucide-react";
import { useState } from "react";

import { apiCarriesAudio, takesAudio } from "@/lib/agent/audio";
import {
  CUSTOM_PROVIDER_APIS,
  type CustomProviderApi,
  type CustomProviderConfig,
  type CustomProviderInput,
} from "@/lib/agent/providers";

import { McpSettings } from "./mcp-settings";
import { inputClass, ProviderSettings, type ProviderAccess } from "./provider-settings";
import { VoiceSettingsPanel } from "./voice-settings";

const EMPTY_CUSTOM: CustomProviderConfig = {
  provider: "",
  baseUrl: "",
  api: "openai-completions",
  modelId: "",
  supportsImages: false,
  contextWindow: 128000,
  maxTokens: 16384,
  noAuth: false,
};

export function ApiKeyForm({
  customProviders,
  busy,
  saving,
  onSaveCustom,
  providers,
}: {
  customProviders: CustomProviderConfig[];
  /** Disables the custom endpoint form (saving it switches the agent's model). */
  busy: boolean;
  saving: boolean;
  onSaveCustom: (config: CustomProviderInput) => boolean;
  /** The model gateway's providers and their sign-in flows (and its MCP servers). */
  providers: ProviderAccess;
}) {
  const [mode, setMode] = useState<"builtin" | "custom" | "mcp" | "voice">("builtin");
  const [custom, setCustom] = useState<CustomProviderConfig>({ ...EMPTY_CUSTOM });
  const [customKey, setCustomKey] = useState("");
  const [savedChoice, setSavedChoice] = useState("");
  const savedProvider = customProviders.find((p) => p.provider === custom.provider.trim());
  const canKeepKey = Boolean(savedProvider && !savedProvider.noAuth);
  const validTokenLimits =
    Number.isInteger(custom.contextWindow) &&
    custom.contextWindow > 0 &&
    Number.isInteger(custom.maxTokens) &&
    custom.maxTokens > 0 &&
    custom.maxTokens <= custom.contextWindow;
  const ready = Boolean(
    custom.provider.trim() &&
      custom.baseUrl.trim() &&
      custom.modelId.trim() &&
      (custom.noAuth || customKey.trim() || canKeepKey) &&
      validTokenLimits,
  );

  return (
    <div className="space-y-3 text-sm">
      {mode === "voice" ? (
        <>
          <div className="flex items-center gap-2 font-medium text-zinc-100">
            <Mic className="size-4 text-sky-400" /> 语音输入
          </div>
          <p className="text-xs leading-relaxed text-zinc-400">
            聊天输入框里的麦克风按钮怎样把说的话变成文字。这个设置对所有 agent 和群聊生效。
          </p>
        </>
      ) : mode === "mcp" ? (
        <>
          <div className="flex items-center gap-2 font-medium text-zinc-100">
            <Plug className="size-4 text-sky-400" /> MCP 服务器
          </div>
          <p className="text-xs leading-relaxed text-zinc-400">
            MCP 服务器给使用 CapySpark 运行时的 agent 提供更多工具，所有 agent 共用这份配置；每个 agent 用哪些，在它的设置里选。登录凭据只保存在服务器上。
          </p>
        </>
      ) : (
        <>
          <div className="flex items-center gap-2 font-medium text-zinc-100">
            <KeyRound className="size-4 text-sky-400" /> 配置模型服务
          </div>
          <p className="text-xs leading-relaxed text-zinc-400">
            密钥和登录凭据仅保存在服务器，权限为 600，不会回传浏览器。操作桌面请选择支持图片输入的模型。
          </p>
        </>
      )}
      <div className="flex rounded-md bg-zinc-950 p-1" role="group" aria-label="服务类型">
        {([
          ["builtin", "内置服务商"],
          ["custom", "自定义接口"],
          ["mcp", "MCP 服务器"],
          ["voice", "语音输入"],
        ] as const).map(([value, label]) => (
          <button
            key={value}
            type="button"
            aria-pressed={mode === value}
            onClick={() => setMode(value)}
            className={`flex-1 whitespace-nowrap rounded px-1 py-1.5 text-xs ${mode === value ? "bg-zinc-800 text-zinc-100" : "text-zinc-400 hover:text-zinc-200"}`}
          >
            {label}
          </button>
        ))}
      </div>

      {mode === "builtin" ? (
        <ProviderSettings {...providers} />
      ) : mode === "voice" ? (
        <VoiceSettingsPanel request={providers.request} />
      ) : mode === "mcp" ? (
        <McpSettings {...providers} />
      ) : (
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (busy || !ready) return;
            if (
              onSaveCustom({
                ...custom,
                provider: custom.provider.trim(),
                baseUrl: custom.baseUrl.trim(),
                modelId: custom.modelId.trim(),
                key: custom.noAuth ? "" : customKey.trim(),
              })
            ) {
              setCustomKey("");
            }
          }}
        >
          <fieldset disabled={busy} className="min-w-0 space-y-3 disabled:opacity-70">
            {customProviders.length > 0 && (
              <label className="block space-y-1">
                <span className="text-xs text-zinc-300">已有配置</span>
                <select
                  value={savedChoice}
                  onChange={(e) => {
                    const value = e.target.value;
                    setSavedChoice(value);
                    const saved = customProviders.find((p) => `${p.provider}/${p.modelId}` === value);
                    setCustom(saved ? { ...saved } : { ...EMPTY_CUSTOM });
                    setCustomKey("");
                  }}
                  className={inputClass}
                >
                  <option value="">添加新服务商</option>
                  {customProviders.map((p) => (
                    <option key={`${p.provider}/${p.modelId}`} value={`${p.provider}/${p.modelId}`}>
                      {p.provider} / {p.modelId}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className="block space-y-1">
              <span className="text-xs text-zinc-300">服务商标识</span>
              <input
                value={custom.provider}
                onChange={(e) => setCustom({ ...custom, provider: e.target.value })}
                placeholder="例如 my-provider 或 ollama"
                pattern={"[a-z0-9][a-z0-9._\\-]{0,63}"}
                title="以小写字母或数字开头，可包含小写字母、数字、点、下划线和连字符，最多 64 个字符"
                maxLength={64}
                autoCapitalize="none"
                spellCheck={false}
                required
                className={inputClass}
              />
            </label>
            <label className="block space-y-1">
              <span className="text-xs text-zinc-300">服务地址（Base URL）</span>
              <input
                type="url"
                value={custom.baseUrl}
                onChange={(e) => setCustom({ ...custom, baseUrl: e.target.value })}
                placeholder="https://api.example.com/v1"
                autoCapitalize="none"
                spellCheck={false}
                required
                className={inputClass}
              />
            </label>
            <p className="text-xs leading-relaxed text-zinc-500">
              地址需能从部署服务器访问；localhost 指部署 CapyDesk 的服务器。
            </p>
            <label className="block space-y-1">
              <span className="text-xs text-zinc-300">接口协议</span>
              <select
                value={custom.api}
                onChange={(e) => setCustom({ ...custom, api: e.target.value as CustomProviderApi })}
                className={inputClass}
              >
                {CUSTOM_PROVIDER_APIS.map((api) => (
                  <option key={api.id} value={api.id}>
                    {api.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="block space-y-1">
              <span className="text-xs text-zinc-300">模型名称（Model ID）</span>
              <input
                value={custom.modelId}
                onChange={(e) => setCustom({ ...custom, modelId: e.target.value })}
                placeholder="填写接口接受的完整模型名称"
                autoCapitalize="none"
                spellCheck={false}
                required
                className={inputClass}
              />
            </label>
            {savedProvider && (
              <p className="text-xs leading-relaxed text-zinc-500">
                修改模型名称可添加模型，已有模型会保留。同一服务商的模型共用 API Key。
              </p>
            )}
            <label className="flex items-center gap-2 text-xs text-zinc-300">
              <input
                type="checkbox"
                checked={custom.noAuth}
                onChange={(e) => {
                  setCustom({ ...custom, noAuth: e.target.checked });
                  if (e.target.checked) setCustomKey("");
                }}
                className="accent-sky-500"
              />
              此服务无需 API Key
            </label>
            {!custom.noAuth && (
              <label className="block space-y-1">
                <span className="text-xs text-zinc-300">API Key</span>
                <input
                  type="password"
                  value={customKey}
                  onChange={(e) => setCustomKey(e.target.value)}
                  placeholder={canKeepKey ? "留空保留已保存的密钥" : "粘贴 API Key"}
                  autoComplete="off"
                  required={!canKeepKey}
                  className={`${inputClass} font-mono`}
                />
              </label>
            )}
            <label className="flex items-center gap-2 text-xs text-zinc-300">
              <input
                type="checkbox"
                checked={custom.supportsImages}
                onChange={(e) => setCustom({ ...custom, supportsImages: e.target.checked })}
                className="accent-sky-500"
              />
              模型支持图片输入（桌面操作需要）
            </label>
            {apiCarriesAudio(custom.api) && (
              <label className="flex items-center gap-2 text-xs text-zinc-300">
                <input
                  type="checkbox"
                  checked={custom.supportsAudio ?? takesAudio({ api: custom.api, provider: custom.provider, id: custom.modelId })}
                  onChange={(e) => setCustom({ ...custom, supportsAudio: e.target.checked })}
                  className="accent-sky-500"
                />
                模型支持语音输入（麦克风录下的话直接发给它听）
              </label>
            )}
            <details className="rounded-md border border-white/10 px-2.5 py-2">
              <summary className="cursor-pointer text-xs text-zinc-400">高级设置</summary>
              <div className="mt-3 space-y-3">
                <label className="block space-y-1">
                  <span className="text-xs text-zinc-300">上下文长度（tokens）</span>
                  <input
                    type="number"
                    value={custom.contextWindow || ""}
                    onChange={(e) => setCustom({ ...custom, contextWindow: Number(e.target.value) })}
                    min={1}
                    step={1}
                    required
                    className={inputClass}
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-xs text-zinc-300">最大输出长度（tokens）</span>
                  <input
                    type="number"
                    value={custom.maxTokens || ""}
                    onChange={(e) => setCustom({ ...custom, maxTokens: Number(e.target.value) })}
                    min={1}
                    max={custom.contextWindow || 1}
                    step={1}
                    required
                    className={inputClass}
                  />
                </label>
                <p className="text-xs leading-relaxed text-zinc-500">请按服务商公布的模型限制填写。</p>
              </div>
            </details>
            {!validTokenLimits && (
              <p role="alert" className="text-xs text-amber-300">
                长度必须为正整数，且最大输出长度不能超过上下文长度。
              </p>
            )}
          </fieldset>
          <button
            type="submit"
            disabled={busy || !ready}
            className="inline-flex w-full items-center justify-center gap-2 rounded-md bg-sky-500 px-3 py-2 text-sm font-medium text-zinc-950 hover:bg-sky-400 disabled:opacity-50"
          >
            {saving && <Loader2 className="size-4 animate-spin" />}
            保存并使用
          </button>
        </form>
      )}
    </div>
  );
}
