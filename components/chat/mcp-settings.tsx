"use client";

import {
  ChevronRight,
  Loader2,
  LogIn,
  LogOut,
  Pencil,
  Plug,
  Plus,
  RotateCcw,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import type { LoginMessage } from "@/components/use-agents";
import {
  MCP_MASKED_VALUE,
  type McpApproval,
  type McpExposure,
  type McpServerInfo,
  type McpServerList,
  type McpTestResult,
} from "@/lib/agent/protocol";

import { ActionButton, applyLoginMessage, inputClass, LoginPanel, type LoginProgress, type ProviderAccess } from "./provider-settings";

/** The exposures the settings page offers; pi's `codemode` is shown as 按需加载 (CapySpark finds those tools with tool_search too). */
const EXPOSURE_CHOICES: { value: Exclude<McpExposure, "codemode">; label: string; hint: string }[] = [
  { value: "direct", label: "直接提供", hint: "工具一开始就交给模型" },
  { value: "deferred", label: "按需加载", hint: "模型用 tool_search 找到后才能用（默认）" },
  { value: "hidden", label: "隐藏", hint: "模型用不了这个服务器的工具" },
];
const EXPOSURE_LABELS: Record<McpExposure, string> = { direct: "直接提供", deferred: "按需加载", codemode: "按需加载", hidden: "隐藏" };
const shownExposure = (exposure: McpExposure) => (exposure === "codemode" ? "deferred" : exposure);
const SERVER_NAME = /^[A-Za-z0-9_-]{1,64}$/;

interface Outcome {
  name: string;
  ok: boolean;
  text: string;
}

interface McpLogin extends LoginProgress {
  server: string;
}

type Entry = Record<string, unknown>;

/**
 * CapySpark's MCP servers (the model gateway's mcp.json): enable, how their tools
 * reach the model, approval, add / edit / delete, OAuth sign-in and a test
 * connection. Agents that use a changed server restart.
 */
export function McpSettings({ request, sendRaw, onLogin }: ProviderAccess) {
  const [list, setList] = useState<McpServerList | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [openName, setOpenName] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ server: McpServerInfo | null } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [tests, setTests] = useState<Record<string, McpTestResult | "running">>({});
  const [login, setLogin] = useState<McpLogin | null>(null);
  const active = useRef<{ id: string; stop: () => void } | null>(null);
  const cancelled = useRef(new Set<string>());

  const fetchList = useCallback(() => request<McpServerList>({ type: "list_mcp_servers" }), [request]);

  useEffect(() => {
    let live = true;
    fetchList().then(
      (data) => {
        if (live) setList(data);
      },
      (error: Error) => {
        if (live) setLoadError(error.message);
      },
    );
    return () => {
      live = false;
    };
  }, [fetchList]);

  // A sign-in nobody can answer any more is cancelled on the server too.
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

  const retry = () => {
    setLoadError(null);
    fetchList().then(setList, (error: Error) => setLoadError(error.message));
  };

  /** Save one entry (null: delete); `done` is shown on success. Resolves to the error, if any. */
  const save = async (name: string, entry: Entry | null, done: string): Promise<string | null> => {
    setBusy(name);
    setOutcome(null);
    try {
      const data = await request<McpServerList>({ type: "save_mcp_server", name, entry });
      setList(data);
      setOutcome({ name, ok: true, text: done });
      return null;
    } catch (error) {
      setOutcome({ name, ok: false, text: `保存失败：${(error as Error).message}` });
      return (error as Error).message;
    } finally {
      setBusy(null);
    }
  };

  const test = async (server: McpServerInfo) => {
    setTests((current) => ({ ...current, [server.name]: "running" }));
    try {
      const result = await request<McpTestResult>({ type: "test_mcp_server", server: server.name });
      setTests((current) => ({ ...current, [server.name]: result }));
    } catch (error) {
      setTests((current) => ({ ...current, [server.name]: { ok: false, tools: [], resources: false, error: (error as Error).message, sandboxed: false } }));
    }
  };

  const startLogin = (server: McpServerInfo) => {
    if (active.current) return;
    const id = crypto.randomUUID();
    // Listen before asking, so no prompt is missed.
    const stop = onLogin((message: LoginMessage) => {
      if (message.loginId !== id) return;
      setLogin((current) => (current?.id === id ? applyLoginMessage(current, message) : current));
    });
    active.current = { id, stop };
    setOutcome(null);
    setLogin({ id, server: server.name, prompts: [], events: [], seen: 0, answeredAt: -1 });
    request<McpServerList>({ type: "mcp_login", loginId: id, server: server.name })
      .then(
        (data) => {
          setList(data);
          setOutcome({ name: server.name, ok: true, text: "已登录，用到它的 Agent 会重新启动。" });
          setTests((current) => {
            const next = { ...current };
            delete next[server.name];
            return next;
          });
        },
        (error: Error) => {
          if (cancelled.current.has(id)) return;
          setOutcome({ name: server.name, ok: false, text: `登录失败：${error.message}` });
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
    setLogin((current) =>
      current?.id === loginId
        ? { ...current, prompts: current.prompts.filter((item) => item.id !== promptId), answeredAt: current.seen }
        : current,
    );
  };

  const logout = async (server: McpServerInfo) => {
    setBusy(server.name);
    setOutcome(null);
    try {
      const data = await request<McpServerList & { removed: boolean }>({ type: "mcp_logout", server: server.name });
      setList(data);
      setOutcome({ name: server.name, ok: true, text: data.removed ? "已退出登录。" : "没有保存的登录信息。" });
    } catch (error) {
      setOutcome({ name: server.name, ok: false, text: `操作失败：${(error as Error).message}` });
    } finally {
      setBusy(null);
    }
  };

  if (login) {
    return (
      <LoginPanel
        login={login}
        title={`登录 MCP 服务器 · ${login.server}`}
        onAnswer={(promptId, value) => answer(login.id, promptId, value)}
        onCancel={cancelLogin}
      />
    );
  }

  if (editing) {
    return (
      <ServerForm
        server={editing.server}
        taken={(list?.servers ?? []).map((server) => server.name)}
        saving={busy !== null}
        onCancel={() => setEditing(null)}
        onSave={async (name, entry) => {
          const error = await save(name, entry, editing.server ? "已保存，用到它的 Agent 会重新启动。" : "已添加。");
          if (!error) {
            setEditing(null);
            setOpenName(name);
          }
          return error;
        }}
      />
    );
  }

  const servers = list?.servers ?? [];
  return (
    <div className="space-y-2 text-xs">
      {outcome && (
        <p role="status" className={`break-words leading-relaxed ${outcome.ok ? "text-emerald-300" : "text-red-300"}`}>
          {outcome.name}：{outcome.text}
        </p>
      )}
      {list?.errors.map((error) => (
        <p key={error} className="break-words text-red-300">{error}</p>
      ))}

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
      ) : !list ? (
        <p className="flex items-center gap-2 py-2 text-zinc-500">
          <Loader2 className="size-3.5 animate-spin" /> 正在读取 MCP 服务器…
        </p>
      ) : servers.length === 0 ? (
        <p className="py-2 leading-relaxed text-zinc-500">还没有 MCP 服务器。添加以后，agent 就能用它们提供的工具。</p>
      ) : (
        <ul className="-mx-1 max-h-80 space-y-0.5 overflow-y-auto">
          {servers.map((server) => {
            const open = openName === server.name;
            const result = tests[server.name];
            const confirming = confirmDelete === server.name;
            const disabled = busy !== null;
            return (
              <li key={server.name} className={open ? "rounded-md bg-white/[0.03]" : undefined}>
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() => {
                    setOpenName(open ? null : server.name);
                    setConfirmDelete(null);
                  }}
                  className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1.5 text-left hover:bg-white/5"
                >
                  <ChevronRight className={`size-3 shrink-0 text-zinc-500 transition-transform ${open ? "rotate-90" : ""}`} />
                  <span className={`min-w-0 flex-1 truncate font-mono ${server.enabled ? "text-zinc-200" : "text-zinc-500"}`}>{server.name}</span>
                  <StatusBadge server={server} />
                </button>
                {open && (
                  <div className="space-y-2 pb-2 pl-6 pr-1.5">
                    {server.summary && <p className="break-all font-mono text-zinc-500">{server.summary}</p>}
                    {server.description && <p className="leading-relaxed text-zinc-400">{server.description}</p>}
                    {server.error && <p className="whitespace-pre-wrap break-words text-red-300">{server.error}</p>}
                    {server.transport && (
                      <div className="space-y-1.5">
                        <label className="flex items-center gap-2 text-zinc-300">
                          <input
                            type="checkbox"
                            className="accent-sky-500"
                            checked={server.enabled}
                            disabled={disabled}
                            onChange={(e) => {
                              const entry = { ...server.entry };
                              if (e.target.checked) delete entry.enabled;
                              else entry.enabled = false;
                              void save(server.name, entry, e.target.checked ? "已启用。" : "已停用。");
                            }}
                          />
                          启用
                        </label>
                        <label className="flex items-center gap-2 text-zinc-300">
                          <span className="shrink-0">工具提供方式</span>
                          <select
                            className={`${inputClass} py-1`}
                            value={shownExposure(server.exposure)}
                            disabled={disabled}
                            title={EXPOSURE_CHOICES.find((choice) => choice.value === shownExposure(server.exposure))?.hint}
                            onChange={(e) => {
                              const value = e.target.value as McpExposure;
                              if (value === shownExposure(server.exposure)) return;
                              void save(server.name, { ...server.entry, exposure: value }, `改为${EXPOSURE_LABELS[value]}。`);
                            }}
                          >
                            {EXPOSURE_CHOICES.map((choice) => (
                              <option key={choice.value} value={choice.value}>{choice.label}</option>
                            ))}
                          </select>
                        </label>
                        <label className="flex items-start gap-2 text-zinc-300">
                          <input
                            type="checkbox"
                            className="mt-0.5 accent-sky-500"
                            checked={server.approval === "never"}
                            disabled={disabled}
                            onChange={(e) => {
                              const entry = { ...server.entry };
                              if (e.target.checked) entry.approval = "never";
                              else delete entry.approval;
                              void save(server.name, entry, e.target.checked ? "它的工具不再需要批准。" : "它的工具按审批方式批准。");
                            }}
                          />
                          <span>
                            免审批
                            <span className="block text-zinc-500">调用它的工具不用批准，也不经过自审。只给信得过的服务器打开。</span>
                          </span>
                        </label>
                        {overrides(server) && <p className="break-words text-zinc-500">{overrides(server)}</p>}
                      </div>
                    )}
                    <div className="flex flex-wrap gap-1.5">
                      {server.transport && server.enabled && (
                        <ActionButton disabled={result === "running"} onClick={() => void test(server)}>
                          {result === "running" ? <Loader2 className="size-3 animate-spin" /> : <Plug className="size-3" />} 测试连接
                        </ActionButton>
                      )}
                      {server.oauth && (
                        <ActionButton disabled={disabled} onClick={() => startLogin(server)}>
                          <LogIn className="size-3" /> {server.signedIn ? "重新登录" : "登录"}
                        </ActionButton>
                      )}
                      {server.oauth && server.signedIn && (
                        <ActionButton disabled={disabled} onClick={() => void logout(server)}>
                          <LogOut className="size-3" /> 退出登录
                        </ActionButton>
                      )}
                      <ActionButton disabled={disabled} onClick={() => setEditing({ server })}>
                        <Pencil className="size-3" /> 编辑
                      </ActionButton>
                      <ActionButton
                        danger={confirming}
                        disabled={disabled}
                        onClick={() => {
                          if (!confirming) {
                            setConfirmDelete(server.name);
                            return;
                          }
                          setConfirmDelete(null);
                          void save(server.name, null, "已删除。");
                        }}
                      >
                        {busy === server.name ? <Loader2 className="size-3 animate-spin" /> : <Trash2 className="size-3" />}
                        {confirming ? "再点一次确认" : "删除"}
                      </ActionButton>
                    </div>
                    {result && result !== "running" && <TestResult result={result} stdio={server.transport === "stdio"} />}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <button
        type="button"
        disabled={!list}
        onClick={() => {
          setOutcome(null);
          setEditing({ server: null });
        }}
        className="inline-flex items-center gap-1 rounded-md border border-white/10 px-2 py-1 text-zinc-200 hover:border-sky-500/40 hover:bg-sky-500/5 disabled:opacity-50"
      >
        <Plus className="size-3" /> 添加服务器
      </button>
      {list && <p className="break-all leading-relaxed text-zinc-600">保存在 {list.path}，和 pi、Claude Code 的 mcpServers 格式相同。</p>}
    </div>
  );
}

/** Per-tool settings from mcp.json, in one line. */
function overrides(server: McpServerInfo): string | null {
  const parts = [
    ...Object.entries(server.toolExposure ?? {}).map(([tool, exposure]) => `${tool}：${EXPOSURE_LABELS[exposure]}`),
    ...Object.entries(server.toolApproval ?? {}).map(([tool, approval]) => `${tool}：${approval === "never" ? "免审批" : "需审批"}`),
  ];
  return parts.length ? `按工具：${parts.join("，")}` : null;
}

function StatusBadge({ server }: { server: McpServerInfo }) {
  const [text, tone] = server.error
    ? ["配置有误", "bg-red-500/10 text-red-300"]
    : !server.enabled
      ? ["已停用", "bg-white/5 text-zinc-500"]
      : server.signedIn
        ? ["已登录", "bg-emerald-500/10 text-emerald-300"]
        : [server.transport === "http" ? "远程" : "本地", "bg-white/5 text-zinc-400"];
  return <span className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] ${tone}`}>{text}</span>;
}

function TestResult({ result, stdio }: { result: McpTestResult; stdio: boolean }) {
  return (
    <div className="space-y-1.5 rounded-md border border-white/10 bg-zinc-950 p-2">
      {result.ok ? (
        <p className="text-emerald-300">
          连接成功：{result.tools.length} 个工具{result.resources ? "，提供资源" : ""}
        </p>
      ) : (
        <p className="whitespace-pre-wrap break-words text-red-300">
          {result.signIn ? "需要先登录这个服务器。" : `连接失败：${result.error ?? "未知错误"}`}
        </p>
      )}
      {result.instructions && <p className="break-words text-zinc-400">{result.instructions}</p>}
      {result.tools.length > 0 && (
        <ul className="max-h-40 space-y-0.5 overflow-y-auto">
          {result.tools.map((tool) => (
            <li key={tool.name} className="min-w-0">
              <span className="font-mono text-zinc-200">{tool.name}</span>
              <span className="text-zinc-500">
                {" "}· {tool.undeclarable ? "用不了：参数名里有模型服务不接受的字符" : `${EXPOSURE_LABELS[tool.exposure]}${tool.approval === "never" ? " · 免审批" : ""}`}
              </span>
              {tool.description && <span className="block truncate text-zinc-500" title={tool.description}>{tool.description}</span>}
            </li>
          ))}
        </ul>
      )}
      {stdio && (
        <p className="leading-relaxed text-zinc-600">
          {result.sandboxed
            ? "测试在一个临时沙箱里启动服务器（主目录只读，没有工作区）；agent 用它时在自己的沙箱和主工作区里运行。"
            : "这台机器没有沙箱，测试直接在模型网关里启动服务器；agent 用它时在主工作区里运行。"}
        </p>
      )}
    </div>
  );
}

// --- the add / edit form ----------------------------------------------------------------------------------

interface Draft {
  name: string;
  kind: "stdio" | "http";
  command: string;
  args: string;
  env: string;
  cwd: string;
  url: string;
  headers: string;
  description: string;
  exposure: McpExposure;
  approval: McpApproval;
  timeout: string;
  toolExposure: string;
  toolApproval: string;
}

const str = (value: unknown) => (typeof value === "string" ? value : "");
const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const pairs = (value: unknown, separator: string) =>
  Object.entries(record(value)).map(([key, item]) => `${key}${separator}${str(item)}`).join("\n");

function toDraft(server: McpServerInfo | null): Draft {
  const entry = server?.entry ?? {};
  return {
    name: server?.name ?? "",
    kind: server?.transport ?? (typeof entry.url === "string" ? "http" : "stdio"),
    command: str(entry.command),
    args: Array.isArray(entry.args) ? entry.args.map(str).join("\n") : "",
    env: pairs(entry.env, "="),
    cwd: str(entry.cwd),
    url: str(entry.url),
    headers: pairs(entry.headers, ": "),
    description: str(entry.description),
    exposure: server?.exposure ?? "codemode",
    approval: server?.approval ?? "review",
    timeout: typeof entry.timeout === "number" ? String(entry.timeout) : "",
    toolExposure: pairs(entry.toolExposure, " = "),
    toolApproval: pairs(entry.toolApproval, " = "),
  };
}

function lines(text: string): string[] {
  return text.split("\n").map((line) => line.trim()).filter(Boolean);
}

/** `KEY<separator>VALUE` lines as an object; throws on a line without the separator. */
function parsePairs(text: string, separator: string, label: string): Record<string, string> | undefined {
  const result: Record<string, string> = {};
  for (const line of lines(text)) {
    const at = line.indexOf(separator);
    if (at <= 0) throw new Error(`${label}的每一行应写成“名称${separator.trim()}值”：${line}`);
    result[line.slice(0, at).trim()] = line.slice(at + separator.length).trim();
  }
  return Object.keys(result).length ? result : undefined;
}

function parseChoices<T extends string>(text: string, allowed: readonly T[], label: string): Record<string, T> | undefined {
  const parsed = parsePairs(text, "=", label);
  if (!parsed) return undefined;
  for (const [key, value] of Object.entries(parsed)) {
    if (!allowed.includes(value as T)) throw new Error(`${label}“${key}”的值只能是 ${allowed.join("、")}。`);
  }
  return parsed as Record<string, T>;
}

/** The draft onto the entry: fields the form shows are replaced, everything else (oauth, auth, enabled, …) is kept. */
function fromDraft(draft: Draft, base: Entry): Entry {
  const entry: Entry = { ...base };
  for (const key of ["type", "command", "args", "env", "cwd", "url", "headers", "description", "exposure", "approval", "timeout", "toolExposure", "toolApproval"]) {
    delete entry[key];
  }
  if (typeof base.type === "string" && (base.type === "stdio") === (draft.kind === "stdio")) entry.type = base.type;
  if (draft.kind === "stdio") {
    entry.command = draft.command.trim();
    const args = lines(draft.args);
    if (args.length) entry.args = args;
    const env = parsePairs(draft.env, "=", "环境变量");
    if (env) entry.env = env;
    if (draft.cwd.trim()) entry.cwd = draft.cwd.trim();
    delete entry.oauth;
    delete entry.auth;
  } else {
    entry.url = draft.url.trim();
    const headers = parsePairs(draft.headers, ":", "请求头");
    if (headers) entry.headers = headers;
  }
  if (draft.description.trim()) entry.description = draft.description.trim();
  if (draft.exposure !== "codemode") entry.exposure = draft.exposure;
  if (draft.approval === "never") entry.approval = "never";
  if (draft.timeout.trim()) {
    const timeout = Number(draft.timeout);
    if (!Number.isFinite(timeout) || timeout <= 0) throw new Error("超时需为正数（秒）。");
    entry.timeout = timeout;
  }
  const toolExposure = parseChoices(draft.toolExposure, ["direct", "deferred", "codemode", "hidden"] as const, "按工具的提供方式");
  if (toolExposure) entry.toolExposure = toolExposure;
  const toolApproval = parseChoices(draft.toolApproval, ["never", "review"] as const, "按工具的审批");
  if (toolApproval) entry.toolApproval = toolApproval;
  return entry;
}

function ServerForm({ server, taken, saving, onSave, onCancel }: {
  server: McpServerInfo | null;
  taken: string[];
  saving: boolean;
  /** Resolves to the server's error, or null when saved. */
  onSave: (name: string, entry: Entry) => Promise<string | null>;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(() => toDraft(server));
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((current) => ({ ...current, [key]: value }));
  const hasMasked = [draft.env, draft.headers].some((text) => text.includes(MCP_MASKED_VALUE));
  const nameError = !server && draft.name && (!SERVER_NAME.test(draft.name) ? "只能包含字母、数字、_ 和 -。" : taken.includes(draft.name) ? "已经有这个名称的服务器。" : null);
  const ready = Boolean(draft.name && !nameError && (draft.kind === "stdio" ? draft.command.trim() : draft.url.trim()));

  return (
    <form
      className="space-y-2.5 text-xs"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready || saving) return;
        let entry: Entry;
        try {
          entry = fromDraft(draft, server?.entry ?? {});
        } catch (failure) {
          setError((failure as Error).message);
          return;
        }
        setError(null);
        void onSave(draft.name, entry).then(setError);
      }}
    >
      <p className="font-medium text-zinc-100">{server ? `编辑 · ${server.name}` : "添加 MCP 服务器"}</p>
      <label className="block space-y-1">
        <span className="text-zinc-300">名称</span>
        <input
          className={`${inputClass} font-mono`}
          value={draft.name}
          disabled={Boolean(server)}
          maxLength={64}
          placeholder="例如 github"
          autoCapitalize="none"
          spellCheck={false}
          onChange={(e) => set("name", e.target.value.trim())}
        />
        {nameError && <span className="block text-amber-300">{nameError}</span>}
      </label>
      <div className="flex rounded-md bg-zinc-950 p-1" role="group" aria-label="连接方式">
        {([
          ["stdio", "本地命令"],
          ["http", "远程地址"],
        ] as const).map(([value, label]) => (
          <button
            key={value}
            type="button"
            aria-pressed={draft.kind === value}
            onClick={() => set("kind", value)}
            className={`flex-1 rounded px-2 py-1 ${draft.kind === value ? "bg-zinc-800 text-zinc-100" : "text-zinc-400 hover:text-zinc-200"}`}
          >
            {label}
          </button>
        ))}
      </div>
      {draft.kind === "stdio" ? (
        <>
          <Text label="命令" value={draft.command} placeholder="npx" onChange={(value) => set("command", value)} mono />
          <Area label="参数（每行一个）" value={draft.args} placeholder={"-y\n@modelcontextprotocol/server-filesystem\n."} onChange={(value) => set("args", value)} />
          <Area label="环境变量（每行 名称=值）" value={draft.env} placeholder="API_KEY=${MY_API_KEY}" onChange={(value) => set("env", value)} />
          <Text label="工作目录" value={draft.cwd} placeholder="留空为 agent 的主工作区" onChange={(value) => set("cwd", value)} mono />
          <p className="leading-relaxed text-zinc-500">有边界的 agent 在自己的沙箱里启动它；相对路径按主工作区解析。</p>
        </>
      ) : (
        <>
          <Text label="网址（Streamable HTTP）" value={draft.url} placeholder="https://example.com/mcp" onChange={(value) => set("url", value)} mono />
          <Area label="请求头（每行 名称: 值）" value={draft.headers} placeholder="Authorization: Bearer ${DOCS_TOKEN}" onChange={(value) => set("headers", value)} />
          <p className="leading-relaxed text-zinc-500">没有 Authorization 请求头时，需要登录的服务器保存后点“登录”。</p>
        </>
      )}
      <p className="leading-relaxed text-zinc-500">
        值里可以用 {"${变量名}"} 引用服务器的环境变量。
        {hasMasked && ` 显示为 ${MCP_MASKED_VALUE} 的值已保存，保留原样就不变。`}
      </p>
      <Text label="描述（可选）" value={draft.description} placeholder="一句话说明它提供什么，模型据此找工具" onChange={(value) => set("description", value)} />
      <label className="block space-y-1">
        <span className="text-zinc-300">工具提供方式</span>
        <select
          className={inputClass}
          value={shownExposure(draft.exposure)}
          onChange={(e) => set("exposure", e.target.value === shownExposure(draft.exposure) ? draft.exposure : (e.target.value as McpExposure))}
        >
          {EXPOSURE_CHOICES.map((choice) => (
            <option key={choice.value} value={choice.value}>{choice.label} — {choice.hint}</option>
          ))}
        </select>
      </label>
      <label className="flex items-center gap-2 text-zinc-300">
        <input type="checkbox" className="accent-sky-500" checked={draft.approval === "never"} onChange={(e) => set("approval", e.target.checked ? "never" : "review")} />
        免审批（调用它的工具不用批准）
      </label>
      <details className="rounded-md border border-white/10 px-2.5 py-2">
        <summary className="cursor-pointer text-zinc-400">高级设置</summary>
        <div className="mt-2.5 space-y-2.5">
          <Text label="每次请求的超时（秒，默认 60）" value={draft.timeout} placeholder="60" onChange={(value) => set("timeout", value)} />
          <Area
            label="按工具的提供方式（每行 工具名或 * 模式 = direct / deferred / hidden）"
            value={draft.toolExposure}
            placeholder={"search_code = direct\ndelete_* = hidden"}
            onChange={(value) => set("toolExposure", value)}
          />
          <Area
            label="按工具的审批（每行 工具名或 * 模式 = never / review）"
            value={draft.toolApproval}
            placeholder={"get_* = never"}
            onChange={(value) => set("toolApproval", value)}
          />
        </div>
      </details>
      {error && <p role="alert" className="whitespace-pre-wrap break-words text-red-300">{error}</p>}
      <div className="flex gap-1.5">
        <button
          type="submit"
          disabled={!ready || saving}
          className="inline-flex items-center gap-1.5 rounded-md bg-sky-500 px-2.5 py-1 font-medium text-zinc-950 hover:bg-sky-400 disabled:opacity-50"
        >
          {saving && <Loader2 className="size-3 animate-spin" />} 保存
        </button>
        <button type="button" onClick={onCancel} className="rounded-md border border-white/10 px-2.5 py-1 text-zinc-300 hover:bg-white/10 hover:text-white">
          取消
        </button>
      </div>
    </form>
  );
}

function Text({ label, value, placeholder, onChange, mono }: {
  label: string;
  value: string;
  placeholder?: string;
  onChange: (value: string) => void;
  mono?: boolean;
}) {
  return (
    <label className="block space-y-1">
      <span className="text-zinc-300">{label}</span>
      <input
        className={`${inputClass} ${mono ? "font-mono" : ""}`}
        value={value}
        placeholder={placeholder}
        autoCapitalize="none"
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}

function Area({ label, value, placeholder, onChange }: {
  label: string;
  value: string;
  placeholder?: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="block space-y-1">
      <span className="text-zinc-300">{label}</span>
      <textarea
        className={`${inputClass} min-h-14 font-mono`}
        value={value}
        placeholder={placeholder}
        autoCapitalize="none"
        spellCheck={false}
        rows={Math.min(6, Math.max(2, value.split("\n").length))}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}
