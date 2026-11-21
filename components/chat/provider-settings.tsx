"use client";

import {
  Check,
  ChevronRight,
  Copy,
  ExternalLink,
  KeyRound,
  Loader2,
  LogIn,
  LogOut,
  RotateCcw,
  Search,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import type { AgentsConnection, LoginMessage } from "@/components/use-agents";
import type { LoginEvent, LoginPrompt, ProviderInfo } from "@/lib/agent/capyspark-protocol";

export const inputClass =
  "w-full min-w-0 rounded-md border border-white/10 bg-zinc-950 px-2.5 py-2 text-xs text-zinc-100 outline-none focus:border-sky-500 disabled:opacity-50";

/** What the provider list needs from the `/agent` connection (useAgents). */
export type ProviderAccess = Pick<AgentsConnection, "request" | "sendRaw" | "onLogin">;

type AuthType = "api_key" | "oauth";

/** A setup or sign-in flow running on the server (a provider's or an MCP server's), started in this tab. */
export interface LoginProgress {
  id: string;
  /** Questions waiting for an answer, oldest first. */
  prompts: { id: string; prompt: LoginPrompt }[];
  /** The latest events (at most 20). */
  events: LoginEvent[];
  /** Events received so far, and how many there were at the last answer (-1: none yet). */
  seen: number;
  answeredAt: number;
}

interface ActiveLogin extends LoginProgress {
  provider: ProviderInfo;
  authType: AuthType;
}

/** The result of the last login or logout, shown above the list. */
interface Outcome {
  name: string;
  ok: boolean;
  text: string;
}

const SOURCE_LABELS: Record<string, string> = {
  stored: "已保存",
  environment: "环境变量",
  models_json_key: "models.json",
  models_json_command: "models.json",
  runtime: "运行时",
  fallback: "扩展",
};

function sourceLabel(provider: ProviderInfo): string | null {
  if (provider.oauthActive) return "订阅登录";
  if (!provider.source) return null;
  return SOURCE_LABELS[provider.source] ?? provider.source;
}

/** A stored key or a subscription sign-in that can be removed here. */
function removable(provider: ProviderInfo): boolean {
  return (provider.configured && provider.source === "stored") || provider.oauthActive;
}

export function applyLoginMessage<T extends LoginProgress>(login: T, message: LoginMessage): T {
  switch (message.type) {
    case "provider_login_prompt":
      if (login.prompts.some((item) => item.id === message.promptId)) return login;
      return { ...login, prompts: [...login.prompts, { id: message.promptId, prompt: message.prompt }] };
    case "provider_login_prompt_closed":
      return { ...login, prompts: login.prompts.filter((item) => item.id !== message.promptId) };
    case "provider_login_event":
      return { ...login, events: [...login.events, message.event].slice(-20), seen: login.seen + 1 };
  }
}

function lastEvent<T extends LoginEvent["type"]>(events: LoginEvent[], type: T) {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].type === type) return events[i] as Extract<LoginEvent, { type: T }>;
  }
  return undefined;
}

/** Only web links become clickable; anything else is shown as text. */
function isWebUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (window.isSecureContext && navigator.clipboard) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall back below */
  }
  // Plain http on another machine has no clipboard API.
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    area.remove();
  }
}

/**
 * Every model provider the model gateway knows, with its own setup (API key,
 * extra fields) or subscription sign-in. Credentials are shared by all agents;
 * the server restarts them to pick up the new models.
 */
export function ProviderSettings({ request, sendRaw, onLogin }: ProviderAccess) {
  const [providers, setProviders] = useState<ProviderInfo[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [login, setLogin] = useState<ActiveLogin | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  /** The login in progress: cancelled when this closes. */
  const active = useRef<{ id: string; stop: () => void } | null>(null);
  /** Logins the user cancelled: their error is not shown. */
  const cancelled = useRef(new Set<string>());

  const fetchProviders = useCallback(
    () => request<{ providers: ProviderInfo[] }>({ type: "list_providers" }),
    [request],
  );

  useEffect(() => {
    let live = true;
    fetchProviders().then(
      (data) => {
        if (live) setProviders(data.providers);
      },
      (error: Error) => {
        if (live) setLoadError(error.message);
      },
    );
    return () => {
      live = false;
    };
  }, [fetchProviders]);

  // A login nobody can answer any more is cancelled on the server too.
  useEffect(() => {
    const cancelledIds = cancelled.current;
    return () => {
      const current = active.current;
      if (!current) return;
      active.current = null;
      cancelledIds.add(current.id);
      current.stop();
      sendRaw({ type: "provider_login_cancel", loginId: current.id });
    };
  }, [sendRaw]);

  const shown = useMemo(() => {
    const words = query.trim().toLowerCase();
    return (providers ?? [])
      .filter((p) => !words || p.name.toLowerCase().includes(words) || p.id.toLowerCase().includes(words))
      .sort((a, b) => Number(b.configured) - Number(a.configured) || a.name.localeCompare(b.name));
  }, [providers, query]);

  const retry = () => {
    setLoadError(null);
    fetchProviders().then(
      (data) => setProviders(data.providers),
      (error: Error) => setLoadError(error.message),
    );
  };

  const startLogin = (provider: ProviderInfo, authType: AuthType) => {
    if (active.current) return;
    const id = crypto.randomUUID();
    // Listen before asking, so no prompt is missed.
    const stop = onLogin((message) => {
      if (message.loginId !== id) return;
      setLogin((current) => (current?.id === id ? applyLoginMessage(current, message) : current));
    });
    active.current = { id, stop };
    setOutcome(null);
    setConfirmRemove(null);
    setOpenId(provider.id);
    setLogin({ id, provider, authType, prompts: [], events: [], seen: 0, answeredAt: -1 });
    request<{ providers: ProviderInfo[] }>({ type: "provider_login", loginId: id, providerId: provider.id, authType })
      .then(
        (data) => {
          setProviders(data.providers);
          setOutcome({
            name: provider.name,
            ok: true,
            text: `${authType === "oauth" ? "已登录" : "已保存"}，它的模型已经可以在模型列表里选用。`,
          });
        },
        (error: Error) => {
          if (cancelled.current.has(id)) return;
          setOutcome({
            name: provider.name,
            ok: false,
            text: `${authType === "oauth" ? "登录失败" : "保存失败"}：${error.message}`,
          });
        },
      )
      .finally(() => {
        stop();
        cancelled.current.delete(id);
        if (active.current?.id === id) active.current = null;
        setLogin((current) => (current?.id === id ? null : current));
      });
  };

  const cancelLogin = () => {
    const current = active.current;
    if (!current) return;
    active.current = null;
    cancelled.current.add(current.id);
    current.stop();
    sendRaw({ type: "provider_login_cancel", loginId: current.id });
    setLogin(null);
  };

  const answer = (loginId: string, promptId: string, value: string) => {
    if (!sendRaw({ type: "provider_login_answer", loginId, promptId, value })) return;
    // Answered prompts are not closed by the server.
    setLogin((current) =>
      current?.id === loginId
        ? { ...current, prompts: current.prompts.filter((item) => item.id !== promptId), answeredAt: current.seen }
        : current,
    );
  };

  const remove = async (provider: ProviderInfo) => {
    setRemoving(provider.id);
    setOutcome(null);
    try {
      const data = await request<{ providers: ProviderInfo[] }>({ type: "provider_logout", providerId: provider.id });
      setProviders(data.providers);
      setOutcome({ name: provider.name, ok: true, text: provider.oauthActive ? "已退出登录。" : "已移除。" });
    } catch (error) {
      setOutcome({ name: provider.name, ok: false, text: `操作失败：${(error as Error).message}` });
    } finally {
      setRemoving(null);
      setConfirmRemove(null);
    }
  };

  if (login) {
    return (
      <LoginPanel
        login={login}
        title={`${login.authType === "oauth" ? "订阅登录" : "设置 Key"} · ${login.provider.name}`}
        subtitle={login.authType === "oauth" ? login.provider.oauth?.name : undefined}
        onAnswer={(promptId, value) => answer(login.id, promptId, value)}
        onCancel={cancelLogin}
      />
    );
  }

  return (
    <div className="space-y-2 text-xs">
      {outcome && (
        <p role="status" className={`break-words leading-relaxed ${outcome.ok ? "text-emerald-300" : "text-red-300"}`}>
          {outcome.name}：{outcome.text}
        </p>
      )}
      <label className="relative block">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-zinc-500" />
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={providers ? `搜索 ${providers.length} 个服务商` : "搜索服务商"}
          aria-label="搜索服务商"
          autoCapitalize="none"
          spellCheck={false}
          className={`${inputClass} pl-8`}
        />
      </label>

      {loadError ? (
        <div className="flex items-center gap-2 py-2 text-red-300">
          <span className="min-w-0 flex-1 break-words">{loadError}</span>
          <button
            type="button"
            onClick={retry}
            className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-1 text-zinc-300 hover:bg-white/10 hover:text-white"
          >
            <RotateCcw className="size-3" /> 重试
          </button>
        </div>
      ) : !providers ? (
        <p className="flex items-center gap-2 py-2 text-zinc-500">
          <Loader2 className="size-3.5 animate-spin" /> 正在读取服务商…
        </p>
      ) : shown.length === 0 ? (
        <p className="py-2 text-zinc-500">没有匹配的服务商。</p>
      ) : (
        <ul className="-mx-1 max-h-72 space-y-0.5 overflow-y-auto">
          {shown.map((provider) => {
            const open = openId === provider.id;
            const label = sourceLabel(provider);
            const confirming = confirmRemove === provider.id;
            return (
              <li key={provider.id} className={open ? "rounded-md bg-white/[0.03]" : undefined}>
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() => {
                    setOpenId(open ? null : provider.id);
                    setConfirmRemove(null);
                  }}
                  className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1.5 text-left hover:bg-white/5"
                >
                  <ChevronRight className={`size-3 shrink-0 text-zinc-500 transition-transform ${open ? "rotate-90" : ""}`} />
                  <span className="min-w-0 flex-1 truncate text-zinc-200" title={provider.id}>
                    {provider.name}
                  </span>
                  {provider.configured && (
                    <span className="shrink-0 rounded-full bg-emerald-500/10 px-1.5 py-0.5 text-[10px] text-emerald-300">
                      已配置{label ? `（${label}）` : ""}
                    </span>
                  )}
                </button>
                {open && (
                  <div className="space-y-2 pb-2 pl-6 pr-1.5">
                    {provider.models > 0 && <p className="text-zinc-500">提供 {provider.models} 个模型</p>}
                    {provider.apiKey && !provider.apiKey.setup && (
                      <p className="leading-relaxed text-zinc-500">使用服务器上的环境变量或云凭据，无需在这里设置。</p>
                    )}
                    {!provider.apiKey && !provider.oauth && (
                      <p className="leading-relaxed text-zinc-500">无需在这里设置凭据。</p>
                    )}
                    <div className="flex flex-wrap gap-1.5">
                      {provider.apiKey?.setup && (
                        <ActionButton disabled={removing !== null} onClick={() => startLogin(provider, "api_key")}>
                          <KeyRound className="size-3" /> 设置 Key
                        </ActionButton>
                      )}
                      {provider.oauth && (
                        <ActionButton
                          title={provider.oauth.name}
                          disabled={removing !== null}
                          onClick={() => startLogin(provider, "oauth")}
                        >
                          <LogIn className="size-3" /> {provider.oauthActive ? "重新登录" : "订阅登录"}
                        </ActionButton>
                      )}
                      {removable(provider) && (
                        <ActionButton
                          danger={confirming}
                          disabled={removing !== null}
                          onClick={() => (confirming ? void remove(provider) : setConfirmRemove(provider.id))}
                        >
                          {removing === provider.id ? (
                            <Loader2 className="size-3 animate-spin" />
                          ) : (
                            <LogOut className="size-3" />
                          )}
                          {confirming ? "再点一次确认" : provider.oauthActive ? "退出登录" : "移除"}
                        </ActionButton>
                      )}
                    </div>
                    {confirming && (
                      <p className="leading-relaxed text-red-200">
                        {provider.oauthActive ? "会退出订阅登录" : "会删除保存的 Key"}，Agent 之后不能再用它的模型。
                      </p>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export function ActionButton({
  onClick,
  disabled,
  danger,
  title,
  children,
}: {
  onClick: () => void;
  disabled?: boolean;
  danger?: boolean;
  title?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={title}
      disabled={disabled}
      onClick={onClick}
      className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 disabled:opacity-50 ${
        danger
          ? "border-red-500/40 bg-red-500/10 text-red-200 hover:bg-red-500/20"
          : "border-white/10 text-zinc-200 hover:border-sky-500/40 hover:bg-sky-500/5"
      }`}
    >
      {children}
    </button>
  );
}

/** A running setup or sign-in: its links, codes and questions, and 取消. */
export function LoginPanel({
  login,
  title,
  subtitle,
  onAnswer,
  onCancel,
}: {
  login: LoginProgress;
  title: string;
  subtitle?: string;
  onAnswer: (promptId: string, value: string) => void;
  onCancel: () => void;
}) {
  const authUrl = lastEvent(login.events, "auth_url");
  const device = lastEvent(login.events, "device_code");
  const infos = login.events.filter((event) => event.type === "info").slice(-3);
  const latest = login.events.at(-1);
  const waiting = login.prompts.length === 0;
  const answered = login.answeredAt >= 0;
  const status = !waiting
    ? null
    : login.answeredAt === login.seen
      ? "正在处理…"
      : latest?.type === "progress"
        ? latest.message
        : device
          ? "在验证页面输入代码后，这里会自动继续。"
          : authUrl
            ? "在打开的页面里完成登录后，这里会自动继续。"
            : answered
              ? "正在处理…"
              : "正在开始…";

  return (
    <div className="space-y-3 rounded-md border border-sky-500/30 bg-sky-500/5 p-3 text-xs">
      <div className="min-w-0">
        <p className="break-words font-medium text-zinc-100">{title}</p>
        {subtitle && <p className="mt-0.5 text-zinc-500">{subtitle}</p>}
      </div>

      {device && (
        <div className="space-y-2">
          <p className="leading-relaxed text-zinc-300">
            打开验证页面，输入这个代码
            {device.expiresInSeconds ? `（${Math.max(1, Math.round(device.expiresInSeconds / 60))} 分钟内有效）` : ""}：
          </p>
          <div className="flex items-center gap-1.5">
            <code className="select-all rounded-md border border-white/10 bg-zinc-950 px-3 py-1.5 font-mono text-base font-semibold tracking-[0.2em] text-zinc-100">
              {device.userCode}
            </code>
            <CopyButton text={device.userCode} label="复制代码" />
          </div>
          <LinkButton url={device.verificationUri}>打开验证页面</LinkButton>
        </div>
      )}

      {authUrl && (
        <div className="space-y-2">
          {authUrl.instructions && <p className="whitespace-pre-wrap break-words text-zinc-400">{authUrl.instructions}</p>}
          <LinkButton url={authUrl.url}>打开登录页面</LinkButton>
        </div>
      )}

      {infos.map((info, i) => (
        <div key={i} className="space-y-1">
          <p className="whitespace-pre-wrap break-words text-zinc-300">{info.message}</p>
          {info.links?.map((link) =>
            isWebUrl(link.url) ? (
              <a
                key={link.url}
                href={link.url}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-1 break-all text-sky-300 hover:text-sky-200"
              >
                <ExternalLink className="size-3 shrink-0" /> {link.label || link.url}
              </a>
            ) : (
              <p key={link.url} className="break-all font-mono text-zinc-400">
                {link.label ? `${link.label}：` : ""}
                {link.url}
              </p>
            ),
          )}
        </div>
      ))}

      {login.prompts.map(({ id, prompt }, i) => (
        <PromptForm
          key={id}
          prompt={prompt}
          autoFocus={i === 0}
          hint={
            prompt.type === "manual_code" && authUrl
              ? "浏览器在另一台电脑上、登录后跳到打不开的 localhost 页面时，把地址栏里的完整网址粘贴到这里。"
              : undefined
          }
          onAnswer={(value) => onAnswer(id, value)}
        />
      ))}

      {status && (
        <p className="flex items-center gap-2 text-zinc-400">
          <Loader2 className="size-3.5 shrink-0 animate-spin" />
          <span className="min-w-0 break-words">{status}</span>
        </p>
      )}

      <button
        type="button"
        onClick={onCancel}
        className="rounded-md border border-white/10 px-2.5 py-1 text-zinc-300 hover:bg-white/10 hover:text-white"
      >
        取消
      </button>
    </div>
  );
}

function PromptForm({
  prompt,
  hint,
  autoFocus,
  onAnswer,
}: {
  prompt: LoginPrompt;
  hint?: string;
  autoFocus?: boolean;
  onAnswer: (value: string) => void;
}) {
  const [value, setValue] = useState("");

  if (prompt.type === "select") {
    return (
      <div className="space-y-1.5">
        <p className="whitespace-pre-wrap break-words text-zinc-300">{prompt.message}</p>
        <div className="max-h-60 space-y-1 overflow-y-auto">
          {prompt.options.map((option) => (
            <button
              key={option.id}
              type="button"
              onClick={() => onAnswer(option.id)}
              className="block w-full rounded-md border border-white/10 bg-zinc-950 px-2.5 py-1.5 text-left hover:border-sky-500/40 hover:bg-sky-500/5"
            >
              <span className="block text-zinc-100">{option.label}</span>
              {option.description && <span className="mt-0.5 block text-zinc-500">{option.description}</span>}
            </button>
          ))}
        </div>
      </div>
    );
  }

  // A blank text answer can mean "the default" (e.g. github.com for Copilot).
  const required = prompt.type !== "text";
  return (
    <form
      className="space-y-1.5"
      onSubmit={(e) => {
        e.preventDefault();
        if (required && !value.trim()) return;
        onAnswer(value.trim());
      }}
    >
      <label className="block space-y-1">
        <span className="block whitespace-pre-wrap break-words text-zinc-300">{prompt.message}</span>
        <input
          type={prompt.type === "secret" ? "password" : "text"}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder={prompt.placeholder ?? (prompt.type === "manual_code" ? "粘贴网址或授权码" : undefined)}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          autoFocus={autoFocus}
          className={`${inputClass} ${prompt.type === "text" ? "" : "font-mono"}`}
        />
      </label>
      {hint && <p className="leading-relaxed text-zinc-500">{hint}</p>}
      <button
        type="submit"
        disabled={required && !value.trim()}
        className="rounded-md bg-sky-500 px-2.5 py-1 font-medium text-zinc-950 hover:bg-sky-400 disabled:opacity-50"
      >
        提交
      </button>
    </form>
  );
}

/** A link to open in a new tab (only http/https), with a copy button for another machine. */
function LinkButton({ url, children }: { url: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      {isWebUrl(url) ? (
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          title={url}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-sky-500 px-2.5 py-1.5 font-medium text-zinc-950 hover:bg-sky-400"
        >
          <ExternalLink className="size-3.5" /> {children}
        </a>
      ) : (
        <span className="min-w-0 break-all font-mono text-zinc-300">{url}</span>
      )}
      <CopyButton text={url} label="复制链接" />
    </div>
  );
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  return (
    <button
      type="button"
      title={copied ? "已复制" : label}
      aria-label={label}
      onClick={() => void copyText(text).then((ok) => setCopied(ok))}
      className="shrink-0 rounded p-1.5 text-zinc-400 hover:bg-white/10 hover:text-white"
    >
      {copied ? <Check className="size-3.5 text-emerald-300" /> : <Copy className="size-3.5" />}
    </button>
  );
}
