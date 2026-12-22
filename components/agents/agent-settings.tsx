"use client";

import { Copy, FlaskConical, Globe, Trash2, TriangleAlert, X } from "lucide-react";
import { Fragment, useEffect, useState, type ReactNode } from "react";

import {
  AGENT_COLORS,
  AGENT_TEMPLATES,
  agentColor,
  allowsSudoTool,
  BROWSER_TOOLS,
  BUILTIN_TOOLS,
  DOCUMENT_TOOLS,
  DEFAULT_AGENT_ID,
  DESKTOP_TOOLS,
  MEMORY_TOOLS,
  PROFILE_LIMITS,
  PROFILE_TOOLS,
  RECALL_TOOLS,
  SESSION_TOOLS,
  SUBSESSION_LIMITS,
  SUBSESSION_TOOLS,
  THINKING_LEVELS,
  type AgentProfile,
  type AgentProfileInput,
  type BrowserMode,
  type DesktopMode,
  type ThinkingLevel,
  type ToolPreset,
} from "@/lib/agent/agent-config";
import type { AgentUsage, BrowserGateState, McpServerList, ModelRef, SkillSummary } from "@/lib/agent/protocol";
import { describeTool } from "@/lib/agent/tool-meta";
import { HOME_WORKSPACE_ID, type BoundaryMode, type WorkspaceGrant, type WorkspaceSummary } from "@/lib/workspace/workspace-config";
import { BUDGET_FIELDS, formatCost, formatTokens, normalizeBudget, type AgentBudget } from "@/lib/usage/usage-config";
import type { KnowledgeSummary } from "@/lib/knowledge/knowledge-config";
import { defaultDreamSchedule, DREAM_LIMITS, MEMORY_LIMITS, normalizeMemorySettings, type DreamApply, type DreamingSettings } from "@/lib/memory/memory-config";
import { describeCron, isValidCron } from "@/lib/tasks/cron";
import { ACCESS_TEXT, USER_PROFILE_ACCESS, type UserProfileAccess } from "@/lib/profile/profile-config";
import { sudoDevicePublicKey } from "@/components/sudo-device-key";

import { AgentAvatar } from "./agent-avatar";

const TOOL_CHOICES: { value: ToolPreset | "custom"; label: string; description: string }[] = [
  { value: "full", label: "完整", description: "终端、文件、Office 文档和浏览器，有桌面时还有截图、点击和输入" },
  { value: "terminal", label: "终端和文件", description: "读写文件和 Office 文档、运行命令、用浏览器，不操作桌面" },
  { value: "readonly", label: "只读", description: "只能查看文件、文档、网页和截图，不能修改任何东西" },
  { value: "custom", label: "自定义", description: "自己挑选这个 agent 能用的工具" },
];

/** The custom tool picker's groups; the desktop's tools need a desktop. */
const TOOL_GROUPS: { label: string; tools: readonly string[]; desktop?: boolean }[] = [
  { label: "文件和终端", tools: BUILTIN_TOOLS },
  { label: "Office 文档", tools: DOCUMENT_TOOLS },
  { label: "浏览器", tools: BROWSER_TOOLS },
  // Offered only while the agent has several chat tabs open.
  { label: "并行会话", tools: SESSION_TOOLS },
  // Offered only with sub-sessions on (below the turn limit).
  { label: "子会话", tools: SUBSESSION_TOOLS },
  // Offered only with memory on.
  { label: "记忆", tools: [...MEMORY_TOOLS, ...RECALL_TOOLS] },
  // Offered unless the user profile is off for the agent.
  { label: "用户资料", tools: PROFILE_TOOLS },
  { label: "桌面", tools: DESKTOP_TOOLS, desktop: true },
];

const MCP_CHOICES: { value: Draft["mcpMode"]; label: string; description: string }[] = [
  { value: "all", label: "全部", description: "使用 MCP 设置里所有启用的服务器（默认）" },
  { value: "none", label: "不使用", description: "这个 agent 不连接任何 MCP 服务器" },
  { value: "pick", label: "选择", description: "只用下面勾选的服务器" },
];

/** The servers of CapySpark's mcp.json, for picking; null while loading. */
function useMcpServers(list?: () => Promise<McpServerList>) {
  const [servers, setServers] = useState<{ name: string; enabled: boolean; description?: string }[] | null>(null);
  useEffect(() => {
    if (!list) return;
    let live = true;
    list().then(
      (data) => {
        if (live) setServers(data.servers.filter((server) => server.transport).map(({ name, enabled, description }) => ({ name, enabled, description })));
      },
      () => {
        if (live) setServers([]);
      },
    );
    return () => {
      live = false;
    };
  }, [list]);
  return servers;
}

/** Why the draft can't be saved, if it can't. */
function draftError(draft: Draft): string | null {
  if (!draft.name.trim()) return "请填写名称。";
  if (draft.browser === "harness" && draft.boundary === "off") return "使用 browser-harness 需要工作区边界：在“边界”里选择越界写需确认或严格。";
  if (draft.maxTurns.trim()) {
    const turns = Number(draft.maxTurns);
    if (!Number.isInteger(turns) || turns < 1 || turns > 10_000) return "每次运行最多轮数需为 1 到 10000 的整数。";
  }
  try {
    draftBudget(draft);
    normalizeMemorySettings(draftMemory(draft));
  } catch (error) {
    return (error as Error).message;
  }
  return null;
}

const THINKING_LABELS: Record<ThinkingLevel, string> = {
  off: "关闭", minimal: "最少", low: "低", medium: "中", high: "高", xhigh: "很高", max: "最高",
};

function desktopChoices(maxDesktops: number): { value: DesktopMode; label: string; description: string; disabled?: boolean }[] {
  return [
    { value: "shared", label: "共享桌面", description: "和其他 agent 共用右边的桌面，图形操作轮流进行" },
    {
      value: "dedicated",
      label: "独占桌面",
      description: maxDesktops > 0
        ? `有自己的桌面（较小的 1280×800），可以和其他 agent 同时操作图形界面。这台机器最多同时开 ${maxDesktops} 个。`
        : "这台机器的内存不够开独占桌面（每个约需 512 MiB）。",
      disabled: maxDesktops === 0,
    },
    { value: "none", label: "无桌面", description: "只用终端和文件，命令输出显示在聊天里" },
  ];
}

function browserChoices(isDefault: boolean, boundary: BoundaryMode): { value: BrowserMode; label: string; description: string; disabled?: boolean }[] {
  return [
    { value: "tools", label: "CapyDesk 浏览器工具", description: "browser_* 工具：读网页的文字，按编号点击和输入；审批和审查看得到它要点什么（默认）" },
    {
      value: "harness",
      label: "browser-harness",
      description: isDefault
        ? "默认 agent 不能使用。"
        : boundary === "off"
          ? "需要工作区边界：先在上面选择越界写需确认或严格。"
          : "agent 用 bh 命令写 Python 脚本操作自己的 Chrome（经过浏览器网关，只有它的沙箱命令连得上）。群聊和定时任务里仍用浏览器工具",
      disabled: isDefault || boundary === "off",
    },
  ];
}

export const BOUNDARY_CHOICES: { value: BoundaryMode; label: string; description: string }[] = [
  { value: "confirm", label: "越界写需确认", description: "写到可写工作区以外要你批准；读不到 CapyDesk 的状态目录（API Key、其他 agent 的会话）；终端命令在沙箱里运行" },
  { value: "strict", label: "严格", description: "只能读写授权的工作区，其他一律拒绝；终端命令看不到主目录" },
  { value: "off", label: "不限制", description: "不检查路径，终端命令直接运行（默认 agent 和以前的 agent 的行为）" },
];

/** Shown when bubblewrap can't run here: the boundary covers file tools only. */
export function SandboxNotice() {
  return (
    <span className="flex items-start gap-1.5 text-amber-200">
      <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
      沙箱不可用（没有安装 bubblewrap，或不允许用户命名空间），终端命令不受工作区限制；严格模式下每条命令都需要你批准。
    </span>
  );
}

function formatUsage(usage: AgentUsage): string {
  const tokens = usage.tokens >= 1000 ? `${(usage.tokens / 1000).toFixed(1)}k` : String(usage.tokens);
  const parts = [`${tokens} tokens`];
  if (usage.cost > 0) parts.push(`$${usage.cost.toFixed(usage.cost < 1 ? 3 : 2)}`);
  if (usage.contextPercent !== null) parts.push(`上下文 ${Math.round(usage.contextPercent)}%`);
  return parts.join(" · ");
}

/** Behind a dialog: it sits in the middle, or on phones at the bottom, above the keyboard. */
export const backdropClass = "fixed inset-x-0 top-(--app-top) z-50 flex h-(--app-height) items-end justify-center wide:items-center";
/** A dialog on phones: a sheet up to just under the top of the screen. */
export const dialogSheetClass = "phone:max-h-[calc(100%-env(safe-area-inset-top)-1.5rem)] phone:rounded-t-2xl phone:border-t phone:transition-[translate] phone:duration-200 phone:starting:translate-y-full motion-reduce:transition-none";

export function Modal({ title, onClose, children, footer, wide }: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer: ReactNode;
  /** Wider dialog, e.g. for an editor. */
  wide?: boolean;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && onClose();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className={`${backdropClass} bg-black/60 wide:p-4`} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-label={title} className={`flex w-full flex-col border-white/10 bg-zinc-900 shadow-2xl wide:max-h-[90dvh] wide:rounded-xl wide:border ${wide ? "wide:max-w-3xl" : "wide:max-w-lg"} ${dialogSheetClass}`}>
        <div className="flex items-center justify-between gap-3 border-b border-white/10 px-4 py-3 phone:py-1.5 phone:pr-2">
          <h2 className="min-w-0 wrap-anywhere font-semibold text-zinc-100">{title}</h2>
          <button type="button" aria-label="关闭" onClick={onClose} className="shrink-0 text-zinc-400 hover:text-white pointer-coarse:size-11">
            <X className="size-4 pointer-coarse:size-5" />
          </button>
        </div>
        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain px-4 py-4 text-sm">{children}</div>
        {/* On phones the buttons share the width; the span that pushes them to the right has nothing to do. */}
        <div className="flex flex-wrap items-center gap-2 border-t border-white/10 px-4 py-3 phone:pb-[max(0.75rem,env(safe-area-inset-bottom))] phone:[&>button]:grow phone:[&>button]:justify-center phone:[&>span:empty]:hidden">{footer}</div>
      </div>
    </div>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <div className="text-xs font-medium text-zinc-400">{label}</div>
      {children}
      {hint && <div className="text-xs leading-relaxed text-zinc-500">{hint}</div>}
    </div>
  );
}

function Choice<T extends string>({ value, choices, onChange }: {
  value: T;
  choices: { value: T; label: string; description: string; disabled?: boolean }[];
  onChange: (value: T) => void;
}) {
  return (
    <div className="space-y-1.5">
      {choices.map((choice) => (
        <label
          key={choice.value}
          className={`flex items-start gap-2.5 rounded-lg border px-3 py-2 ${
            value === choice.value ? "border-sky-500/50 bg-sky-500/10" : "border-white/10 hover:bg-white/5"
          } ${choice.disabled && value !== choice.value ? "cursor-not-allowed opacity-50" : "cursor-pointer"}`}
        >
          <input
            type="radio"
            className="mt-1 accent-sky-500"
            checked={value === choice.value}
            disabled={choice.disabled && value !== choice.value}
            onChange={() => onChange(choice.value)}
          />
          <span>
            <span className="block text-zinc-100">{choice.label}</span>
            <span className="block text-xs text-zinc-500">{choice.description}</span>
          </span>
        </label>
      ))}
    </div>
  );
}

export const inputClass =
  "w-full rounded-md border border-white/10 bg-zinc-950 px-2.5 py-1.5 text-zinc-100 outline-none focus:border-sky-500";

export function Button({ primary, danger, disabled, onClick, children }: {
  primary?: boolean;
  danger?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  const tone = primary
    ? "bg-sky-500 text-zinc-950 hover:bg-sky-400"
    : danger
      ? "border border-red-500/40 text-red-200 hover:bg-red-500/10"
      : "border border-white/10 text-zinc-200 hover:bg-white/10";
  return (
    <button type="button" disabled={disabled} onClick={onClick} className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm disabled:opacity-50 pointer-coarse:min-h-10 ${tone}`}>
      {children}
    </button>
  );
}

/** The editable part of a profile, as form state. */
interface Draft {
  name: string;
  description: string;
  emoji: string;
  color: string;
  instructionsMode: "append" | "replace";
  instructions: string;
  tools: ToolPreset | "custom";
  customTools: string[];
  sudo: boolean;
  desktop: DesktopMode;
  skills: string[];
  installedSkills: boolean;
  /** Mounted knowledge base ids. */
  knowledge: string[];
  /** Those the agent may maintain (write mounts). */
  knowledgeWrite: string[];
  thinking: ThinkingLevel | "";
  contextFiles: boolean;
  /** Primary workspace id; "" creates a new managed workspace (new agents only). */
  primary: string;
  extra: WorkspaceGrant[];
  boundary: BoundaryMode;
  /** Apps it may open without asking, comma-separated. */
  allowedApps: string;
  browser: BrowserMode;
  /** MCP servers: every enabled one, none, or the ones in `mcpServers`. */
  mcpMode: "all" | "none" | "pick";
  mcpServers: string[];
  /** Turns per run at most; "" for no limit. */
  maxTurns: string;
  /** Its chats may hand tasks to sub-sessions (session_spawn). */
  subSessions: boolean;
  /** The usage budget's fields as typed; "" for no limit. */
  budget: Record<(typeof BUDGET_FIELDS)[number], string>;
  memory: boolean;
  /** The memory section's budget and the earlier conversations listed, as typed; "" for the default. */
  memoryTokens: string;
  memoryRecent: string;
  memoryInGroups: boolean;
  /** Dreaming: on, its schedule ("" for the default), idle minutes and limits as typed ("" for the default or none). */
  dreaming: boolean;
  dreamSchedule: string;
  dreamIdle: string;
  dreamApply: DreamApply;
  /** "provider/id", or "" for the agent's own model. */
  dreamModel: string;
  dreamTokens: string;
  dreamCost: string;
  dreamGroups: boolean;
  dreamTasks: boolean;
  /** How much of the user profile the agent sees. */
  userProfile: UserProfileAccess;
}

const USER_PROFILE_CHOICES = USER_PROFILE_ACCESS.map((value) => ({ value, ...ACCESS_TEXT[value] }));

const BUDGET_LABELS: Record<(typeof BUDGET_FIELDS)[number], { label: string; placeholder: string; step: number }> = {
  dailyCost: { label: "每天费用（美元）", placeholder: "不限", step: 0.01 },
  monthlyCost: { label: "每月费用（美元）", placeholder: "不限", step: 0.01 },
  dailyTokens: { label: "每天 token", placeholder: "不限", step: 1000 },
  monthlyTokens: { label: "每月 token", placeholder: "不限", step: 1000 },
};

/** The draft's budget as a profile field (undefined: no limits); throws when a value is invalid. */
function draftBudget(draft: Draft): AgentBudget | undefined {
  const values = Object.fromEntries(BUDGET_FIELDS.map((field) => {
    const text = draft.budget[field].trim();
    return [field, text ? Number(text) : undefined];
  }));
  return normalizeBudget(values) ?? undefined;
}

function toDraft(profile: AgentProfileInput & { id?: string }): Draft {
  return {
    name: profile.name,
    description: profile.description ?? "",
    emoji: profile.avatar?.emoji ?? "",
    color: profile.avatar?.color ?? agentColor({ id: profile.id ?? "", avatar: profile.avatar }),
    instructionsMode: profile.instructions?.mode ?? "append",
    instructions: profile.instructions?.text ?? "",
    tools: !profile.tools ? "full" : "preset" in profile.tools ? profile.tools.preset : "custom",
    customTools: profile.tools && "custom" in profile.tools ? profile.tools.custom : ["read", "bash", "edit", "write"],
    sudo: profile.sudo === true,
    desktop: profile.desktop?.mode ?? "shared",
    skills: profile.skills ?? [],
    installedSkills: profile.installedSkills ?? true,
    knowledge: (profile.knowledge ?? []).map((grant) => grant.id),
    knowledgeWrite: (profile.knowledge ?? []).filter((grant) => grant.access === "write").map((grant) => grant.id),
    thinking: profile.thinking ?? "",
    contextFiles: profile.contextFiles ?? true,
    primary: profile.workspaces?.primary ?? (profile.id ? HOME_WORKSPACE_ID : ""),
    extra: profile.workspaces?.extra ?? [],
    // New agents are kept to their workspaces; existing ones keep what they have.
    boundary: profile.boundary ?? (profile.id ? "off" : "confirm"),
    allowedApps: (profile.allowedApps ?? []).join(", "),
    browser: profile.browser?.mode ?? "tools",
    mcpMode: !profile.mcp?.servers ? "all" : profile.mcp.servers.length ? "pick" : "none",
    mcpServers: profile.mcp?.servers ?? [],
    maxTurns: profile.limits?.maxTurnsPerRun ? String(profile.limits.maxTurnsPerRun) : "",
    subSessions: profile.subSessions === true,
    budget: Object.fromEntries(BUDGET_FIELDS.map((field) => [field, profile.budget?.[field] ? String(profile.budget[field]) : ""])) as Draft["budget"],
    memory: profile.memory?.enabled === true,
    memoryTokens: profile.memory?.coreTokens !== undefined ? String(profile.memory.coreTokens) : "",
    memoryRecent: profile.memory?.recentSessions !== undefined ? String(profile.memory.recentSessions) : "",
    memoryInGroups: profile.memory?.inGroups !== false,
    ...dreamDraft(profile.memory?.dreaming),
    userProfile: profile.userProfile ?? "full",
  };
}

function dreamDraft(dreaming: DreamingSettings | undefined) {
  return {
    dreaming: dreaming?.enabled === true,
    dreamSchedule: dreaming?.schedule ?? "",
    dreamIdle: dreaming?.idleMinutes !== undefined ? String(dreaming.idleMinutes) : "",
    dreamApply: dreaming?.apply ?? "auto",
    dreamModel: dreaming?.model ? `${dreaming.model.provider}/${dreaming.model.id}` : "",
    dreamTokens: dreaming?.budget?.tokens !== undefined ? String(dreaming.budget.tokens) : "",
    dreamCost: dreaming?.budget?.cost !== undefined ? String(dreaming.budget.cost) : "",
    dreamGroups: dreaming?.sources?.groups !== false,
    dreamTasks: dreaming?.sources?.tasks !== false,
  };
}

/** The draft's dreaming setting (undefined: never set); turned off, the other choices are kept. */
function draftDreaming(draft: Draft): DreamingSettings | undefined {
  const idle = draft.dreamIdle.trim();
  const tokens = draft.dreamTokens.trim();
  const cost = draft.dreamCost.trim();
  const slash = draft.dreamModel.indexOf("/");
  const settings: DreamingSettings = {
    enabled: draft.dreaming,
    ...(draft.dreamSchedule.trim() ? { schedule: draft.dreamSchedule.trim() } : {}),
    ...(idle ? { idleMinutes: Number(idle) } : {}),
    ...(draft.dreamApply !== "auto" ? { apply: draft.dreamApply } : {}),
    ...(slash > 0 ? { model: { provider: draft.dreamModel.slice(0, slash), id: draft.dreamModel.slice(slash + 1) } } : {}),
    ...(tokens || cost ? { budget: { ...(tokens ? { tokens: Number(tokens) } : {}), ...(cost ? { cost: Number(cost) } : {}) } } : {}),
    ...(!draft.dreamGroups || !draft.dreamTasks
      ? { sources: { ...(draft.dreamGroups ? {} : { groups: false }), ...(draft.dreamTasks ? {} : { tasks: false }) } }
      : {}),
  };
  return settings.enabled || Object.keys(settings).length > 1 ? settings : undefined;
}

/** The draft's memory setting; turned off, the other choices are kept for when it is on again. */
function draftMemory(draft: Draft): AgentProfileInput["memory"] {
  const tokens = draft.memoryTokens.trim();
  const recent = draft.memoryRecent.trim();
  const dreaming = draftDreaming(draft);
  const settings = {
    enabled: draft.memory,
    ...(tokens ? { coreTokens: Number(tokens) } : {}),
    ...(recent ? { recentSessions: Number(recent) } : {}),
    ...(draft.memoryInGroups ? {} : { inGroups: false }),
    // Memory off turns dreaming off too (it needs memory); the other choices stay.
    ...(dreaming ? { dreaming: draft.memory ? dreaming : { ...dreaming, enabled: false } } : {}),
  };
  return settings.enabled || Object.keys(settings).length > 1 ? settings : undefined;
}

/** The profile's limits with the form's turn limit (others, such as maxSessions, kept). */
function draftLimits(draft: Draft, base: AgentProfileInput): AgentProfileInput["limits"] {
  const limits = { ...base.limits, maxTurnsPerRun: draft.maxTurns.trim() ? Number(draft.maxTurns) : undefined };
  return Object.values(limits).some((value) => value !== undefined) ? limits : undefined;
}

function draftTools(draft: Draft): NonNullable<AgentProfileInput["tools"]> {
  return draft.tools === "custom" ? { custom: draft.customTools } : { preset: draft.tools };
}

/** Apply the form onto the profile. Defaults are left out, so the stored profile stays minimal. */
function fromDraft(draft: Draft, base: AgentProfileInput): AgentProfileInput {
  const tools = draftTools(draft);
  return {
    ...base,
    name: draft.name.trim(),
    description: draft.description.trim() || undefined,
    avatar: { emoji: draft.emoji.trim() || undefined, color: draft.color },
    instructions: draft.instructions.trim() ? { mode: draft.instructionsMode, text: draft.instructions } : undefined,
    tools,
    sudo: draft.sudo && allowsSudoTool(tools) ? true : undefined,
    desktop: { mode: draft.desktop },
    skills: draft.skills.length ? draft.skills : undefined,
    installedSkills: draft.installedSkills ? undefined : false,
    knowledge: draft.knowledge.length
      ? draft.knowledge.map((id) => ({ id, access: draft.knowledgeWrite.includes(id) && draft.boundary !== "off" ? "write" as const : "read" as const }))
      : undefined,
    thinking: draft.thinking || undefined,
    contextFiles: draft.contextFiles ? undefined : false,
    workspaces: draftWorkspaces(draft, base),
    // Always explicit: a new agent without a choice would get "confirm".
    boundary: draft.boundary,
    allowedApps: draft.allowedApps.split(/[,，\s]+/).map((app) => app.trim()).filter(Boolean),
    browser: draft.browser === "harness" ? { mode: "harness" } : undefined,
    mcp: draft.mcpMode === "all" ? undefined : { servers: draft.mcpMode === "none" ? [] : draft.mcpServers },
    limits: draftLimits(draft, base),
    subSessions: draft.subSessions ? true : undefined,
    budget: draftBudget(draft),
    memory: draftMemory(draft),
    userProfile: draft.userProfile === "full" ? undefined : draft.userProfile,
  };
}

/** The draft's workspaces; an agent that never chose any keeps none while it stays in the home workspace. */
function draftWorkspaces(draft: Draft, base: AgentProfileInput): AgentProfileInput["workspaces"] {
  if (!draft.primary) return undefined;
  const extra = draft.extra.filter((grant) => grant.id !== draft.primary);
  if (!base.workspaces && draft.primary === HOME_WORKSPACE_ID && !extra.length && !base.cwd) return undefined;
  return { primary: draft.primary, ...(extra.length ? { extra } : {}) };
}

function Check({ checked, onChange, label, hint, disabled }: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: ReactNode;
  hint?: ReactNode;
  disabled?: boolean;
}) {
  return (
    <label className={`flex items-start gap-2 ${disabled ? "opacity-50" : "cursor-pointer"}`}>
      <input type="checkbox" className="mt-0.5 accent-sky-500" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className="min-w-0">
        <span className="block text-zinc-200">{label}</span>
        {hint && <span className="block text-xs text-zinc-500">{hint}</span>}
      </span>
    </label>
  );
}

const DREAM_TIMES = [
  { label: "每天 2:00", cron: "0 2 * * *" },
  { label: "每天 3:00", cron: "0 3 * * *" },
  { label: "每天 5:00", cron: "0 5 * * *" },
  { label: "每天 23:00", cron: "0 23 * * *" },
  { label: "工作日 3:00", cron: "0 3 * * 1-5" },
  { label: "每周日 3:00", cron: "0 3 * * 0" },
];

const DREAM_APPLY_CHOICES: { value: DreamApply; label: string; description: string }[] = [
  { value: "auto", label: "私聊得出的直接生效", description: "群组、定时任务和读过网页的对话得出的仍等你确认；醒来报告里每一处都可以撤销" },
  { value: "review", label: "每一处改动都等我确认", description: "梦境写下的都先放进“待确认”" },
];

/** The memory section's 梦境 part. */
function DreamingFields({ draft, set, models, agentId }: {
  draft: Draft;
  set: <K extends keyof Draft>(key: K, value: Draft[K]) => void;
  models: ModelRef[];
  agentId?: string;
}) {
  const schedule = draft.dreamSchedule.trim();
  const custom = schedule !== "" && !DREAM_TIMES.some((item) => item.cron === schedule);
  const [editing, setEditing] = useState(custom);
  const modelKnown = !draft.dreamModel || models.some((model) => `${model.provider}/${model.id}` === draft.dreamModel);
  const defaultTime = agentId ? describeCron(defaultDreamSchedule(agentId)) : "凌晨 3 点左右";
  return (
    <div className="space-y-2 border-t border-white/10 pt-3">
      <Check
        checked={draft.dreaming}
        onChange={(on) => set("dreaming", on)}
        label="梦境：空闲时整理记忆"
        hint="到了设定的时间、agent 也空闲时，用模型回顾最近的对话，把值得记住的记下来，合并重复的，纠正或归档过时的。醒来后聊天顶部有一份报告，每一处改动都能撤销。会用掉一些 token，计入这个 agent 的用量。"
      />
      {draft.dreaming && (
        <div className="space-y-3 pl-6">
          <label className="block space-y-1">
            <span className="block text-[11px] text-zinc-500">什么时候整理</span>
            <select
              className={inputClass}
              value={editing ? "custom" : schedule}
              onChange={(e) => {
                if (e.target.value === "custom") {
                  setEditing(true);
                  if (!schedule) set("dreamSchedule", agentId ? defaultDreamSchedule(agentId) : "0 3 * * *");
                } else {
                  setEditing(false);
                  set("dreamSchedule", e.target.value);
                }
              }}
            >
              <option value="">默认（{defaultTime}）</option>
              {DREAM_TIMES.map((item) => <option key={item.cron} value={item.cron}>{item.label}</option>)}
              <option value="custom">自定义（cron）</option>
            </select>
            {editing && (
              <>
                <input
                  className={`${inputClass} font-mono`}
                  value={draft.dreamSchedule}
                  placeholder="0 3 * * *"
                  onChange={(e) => set("dreamSchedule", e.target.value)}
                />
                <span className="block text-[11px] text-zinc-500">
                  {schedule && isValidCron(schedule) ? describeCron(schedule) : "五段 cron：分 时 日 月 星期，按本机时间"}
                </span>
              </>
            )}
          </label>
          <div className="grid grid-cols-3 gap-2">
            <label className="space-y-1">
              <span className="block text-[11px] text-zinc-500">空闲多久后（分钟）</span>
              <input
                type="number"
                className={inputClass}
                value={draft.dreamIdle}
                min={0}
                max={DREAM_LIMITS.idleMinutes.max}
                step={5}
                placeholder={String(DREAM_LIMITS.idleMinutes.default)}
                onChange={(e) => set("dreamIdle", e.target.value)}
              />
            </label>
            <label className="space-y-1">
              <span className="block text-[11px] text-zinc-500">每次最多 token</span>
              <input type="number" className={inputClass} value={draft.dreamTokens} min={1000} step={10000} placeholder="不限" onChange={(e) => set("dreamTokens", e.target.value)} />
            </label>
            <label className="space-y-1">
              <span className="block text-[11px] text-zinc-500">每次最多费用（美元）</span>
              <input type="number" className={inputClass} value={draft.dreamCost} min={0} step={0.01} placeholder="不限" onChange={(e) => set("dreamCost", e.target.value)} />
            </label>
          </div>
          <label className="block space-y-1">
            <span className="block text-[11px] text-zinc-500">用哪个模型</span>
            <select className={inputClass} value={draft.dreamModel} onChange={(e) => set("dreamModel", e.target.value)}>
              <option value="">和 agent 一样</option>
              {models.map((model) => {
                const key = `${model.provider}/${model.id}`;
                return <option key={key} value={key}>{key}</option>;
              })}
              {!modelKnown && <option value={draft.dreamModel}>{draft.dreamModel}（现在不可用）</option>}
            </select>
          </label>
          <Choice value={draft.dreamApply} choices={DREAM_APPLY_CHOICES} onChange={(value) => set("dreamApply", value)} />
          <div className="space-y-1.5">
            <Check checked={draft.dreamGroups} onChange={(on) => set("dreamGroups", on)} label="也回顾它在群组里的对话" hint="得出的条目等你确认。" />
            <Check checked={draft.dreamTasks} onChange={(on) => set("dreamTasks", on)} label="也回顾定时任务的运行" hint="得出的条目等你确认；webhook 和文件夹触发的不回顾。" />
          </div>
        </div>
      )}
    </div>
  );
}

/** The primary workspace and the extra ones (read-only or writable). */
export function WorkspacePicker({ primary, extra, workspaces, onChange, newOption, primaryLabel = "主工作区", onOpenWorkspaces }: {
  primary: string;
  extra: WorkspaceGrant[];
  workspaces: WorkspaceSummary[];
  onChange: (primary: string, extra: WorkspaceGrant[]) => void;
  /** Label of the "create a new managed workspace" choice ("" as the primary id); omitted: not offered. */
  newOption?: string;
  primaryLabel?: string;
  onOpenWorkspaces?: () => void;
}) {
  const name = (id: string) => workspaces.find((workspace) => workspace.id === id)?.name ?? "（已删除的工作区）";
  const addable = workspaces.filter((workspace) => workspace.id !== primary && !extra.some((grant) => grant.id === workspace.id));
  return (
    <div className="space-y-2 rounded-lg border border-white/10 p-3">
      <label className="block space-y-1">
        <span className="text-xs text-zinc-400">{primaryLabel}（工作目录，可写）</span>
        <select className={inputClass} value={primary} onChange={(e) => onChange(e.target.value, extra)}>
          {newOption !== undefined && <option value="">{newOption}</option>}
          {workspaces.map((workspace) => (
            <option key={workspace.id} value={workspace.id}>
              {workspace.name}（{workspace.builtin ? "默认" : workspace.kind === "managed" ? "托管" : "关联"}）
            </option>
          ))}
          {primary && !workspaces.some((workspace) => workspace.id === primary) && <option value={primary}>{name(primary)}</option>}
        </select>
      </label>
      {extra.length > 0 && (
        <ul className="space-y-1">
          {extra.map((grant) => (
            <li key={grant.id} className="flex items-center gap-2 text-sm">
              <span className="min-w-0 flex-1 truncate text-zinc-200">{name(grant.id)}</span>
              <select
                aria-label={`${name(grant.id)} 的权限`}
                className="rounded border border-white/10 bg-zinc-950 px-1.5 py-1 text-xs text-zinc-200"
                value={grant.access}
                onChange={(e) => onChange(primary, extra.map((item) => (item.id === grant.id ? { ...item, access: e.target.value as WorkspaceGrant["access"] } : item)))}
              >
                <option value="read">只读</option>
                <option value="write">可写</option>
              </select>
              <button
                type="button"
                aria-label={`移除 ${name(grant.id)}`}
                onClick={() => onChange(primary, extra.filter((item) => item.id !== grant.id))}
                className="text-zinc-500 hover:text-white"
              >
                <X className="size-3.5" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex items-center gap-2">
        {addable.length > 0 && (
          <select
            aria-label="添加附加工作区"
            className="min-w-0 flex-1 rounded border border-white/10 bg-zinc-950 px-1.5 py-1 text-xs text-zinc-300"
            value=""
            onChange={(e) => e.target.value && onChange(primary, [...extra, { id: e.target.value, access: "read" }])}
          >
            <option value="">添加附加工作区…</option>
            {addable.map((workspace) => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}
          </select>
        )}
        {onOpenWorkspaces && (
          <button type="button" onClick={onOpenWorkspaces} className="shrink-0 text-xs text-sky-300 hover:text-sky-200">管理工作区</button>
        )}
      </div>
    </div>
  );
}

function ProfileForm({ draft, onChange, skills, knowledge, maxDesktops, onOpenSkills, onOpenKnowledge, onOpenProfile, workspaces, creating, legacyCwd, onOpenWorkspaces, sandbox, mcpServers, isDefault, browserGate, models, agentId }: {
  draft: Draft;
  /** The models to choose a dream's from (the agent's chat offers the same). */
  models?: ModelRef[];
  /** An existing agent's id (its default dream time). */
  agentId?: string;
  /** The browser gate's state and sign-in, shown when browser-harness is chosen (an existing agent). */
  browserGate?: ReactNode;
  /** The default agent: it never maintains knowledge bases. */
  isDefault?: boolean;
  onChange: (draft: Draft) => void;
  /** The skill library to choose from. */
  skills: SkillSummary[];
  /** The knowledge bases to mount. */
  knowledge: KnowledgeSummary[];
  onOpenKnowledge?: () => void;
  /** Open the user profile page. */
  onOpenProfile?: () => void;
  /** How many dedicated desktops this machine allows (0: none). */
  maxDesktops: number;
  onOpenSkills?: () => void;
  workspaces: WorkspaceSummary[];
  /** A new agent: it may get a new managed workspace. */
  creating?: boolean;
  /** A working directory from before workspaces that could not be turned into one. */
  legacyCwd?: string;
  onOpenWorkspaces?: () => void;
  /** bubblewrap works on the server. */
  sandbox: boolean;
  /** The MCP servers to pick from; null while loading. */
  mcpServers: { name: string; enabled: boolean; description?: string }[] | null;
}) {
  const sudoAllowed = allowsSudoTool(draftTools(draft));
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => {
    const next = { ...draft, [key]: value };
    if (!allowsSudoTool(draftTools(next))) next.sudo = false;
    onChange(next);
  };
  // Servers picked earlier but since removed from mcp.json stay listed so they can be unticked.
  const mcpNames = [...new Set([...(mcpServers ?? []).map((server) => server.name), ...draft.mcpServers])];
  const toggle = (list: string[], name: string, on: boolean) => (on ? [...list, name] : list.filter((item) => item !== name));
  // Skills selected earlier but since deleted from the library stay listed so they can be removed.
  const skillNames = [...new Set([...skills.map((skill) => skill.name), ...draft.skills])];
  // Mounted bases since deleted stay listed so they can be unticked.
  const knowledgeIds = [...new Set([...knowledge.map((base) => base.id), ...draft.knowledge])];
  return (
    <>
      <div className="flex items-start gap-3">
        <AgentAvatar name={draft.name || "?"} avatar={{ emoji: draft.emoji, color: draft.color }} size="lg" />
        <div className="min-w-0 flex-1 space-y-3">
          <Field label="名称">
            <input className={inputClass} value={draft.name} maxLength={PROFILE_LIMITS.name} onChange={(e) => set("name", e.target.value)} />
          </Field>
          <div className="flex flex-wrap gap-3">
            <Field label="头像" hint="留空使用 CapySpark，或输入自定义 emoji。">
              <div className="flex flex-wrap items-center gap-2">
                <input
                  aria-label="自定义头像 emoji"
                  className={`${inputClass} w-20 text-center`}
                  value={draft.emoji}
                  placeholder="默认"
                  maxLength={PROFILE_LIMITS.emoji}
                  onChange={(e) => set("emoji", e.target.value)}
                />
                {draft.emoji && (
                  <button
                    type="button"
                    onClick={() => set("emoji", "")}
                    className="text-xs text-amber-300 hover:text-amber-200"
                  >
                    使用 CapySpark
                  </button>
                )}
              </div>
            </Field>
            <Field label="颜色">
              <div className="flex flex-wrap gap-1.5 pt-1">
                {AGENT_COLORS.map((color) => (
                  <button
                    key={color}
                    type="button"
                    aria-label={`颜色 ${color}`}
                    aria-pressed={draft.color === color}
                    onClick={() => set("color", color)}
                    className={`size-6 rounded-full border-2 pointer-coarse:size-8 pointer-coarse:min-h-0 ${draft.color === color ? "border-white" : "border-transparent"}`}
                    style={{ backgroundColor: color }}
                  />
                ))}
              </div>
            </Field>
          </div>
        </div>
      </div>

      <Field label="描述">
        <input
          className={inputClass}
          value={draft.description}
          maxLength={PROFILE_LIMITS.description}
          placeholder="这个 agent 负责什么"
          onChange={(e) => set("description", e.target.value)}
        />
      </Field>

      <Field
        label="指令"
        hint={
          draft.instructionsMode === "replace" ? (
            <span className="flex items-start gap-1.5 text-amber-200">
              <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
              替换会去掉 CapySpark 默认的工作方式说明（怎样使用工具、怎样回答），需要你在这里写清楚。桌面操作说明、工具和审批不受影响。
            </span>
          ) : (
            "追加在默认的系统提示词之后，用来说明这个 agent 的角色和做事方式。"
          )
        }
      >
        <div className="mb-1.5 inline-flex rounded-md border border-white/10 p-0.5 text-xs">
          {(["append", "replace"] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              aria-pressed={draft.instructionsMode === mode}
              onClick={() => set("instructionsMode", mode)}
              className={`rounded px-2.5 py-1 ${draft.instructionsMode === mode ? "bg-white/15 text-white" : "text-zinc-400 hover:text-zinc-200"}`}
            >
              {mode === "append" ? "追加到系统提示词" : "替换系统提示词"}
            </button>
          ))}
        </div>
        <textarea
          className={`${inputClass} min-h-32 font-mono text-xs leading-relaxed`}
          value={draft.instructions}
          maxLength={PROFILE_LIMITS.instructions}
          placeholder="例如：你是网页研究员，回答时列出参考的网页链接。"
          onChange={(e) => set("instructions", e.target.value)}
        />
      </Field>

      <Field label="工具">
        <Choice value={draft.tools} choices={TOOL_CHOICES} onChange={(value) => set("tools", value)} />
        {draft.tools === "custom" && (
          <div className="grid grid-cols-2 gap-1.5 rounded-lg border border-white/10 p-3 sm:grid-cols-3">
            {TOOL_GROUPS.map((group) => (
              <Fragment key={group.label}>
                <span className="col-span-full text-xs text-zinc-500 [&:not(:first-child)]:mt-1.5">{group.label}</span>
                {group.tools.map((name) => (
                  <Check
                    key={name}
                    checked={draft.customTools.includes(name)}
                    disabled={group.desktop && draft.desktop === "none"}
                    onChange={(on) => set("customTools", toggle(draft.customTools, name, on))}
                    label={describeTool(name).label}
                    hint={<span className="font-mono">{name}</span>}
                  />
                ))}
              </Fragment>
            ))}
          </div>
        )}
      </Field>

      <Field label="桌面">
        <Choice value={draft.desktop} choices={desktopChoices(maxDesktops)} onChange={(value) => set("desktop", value)} />
      </Field>

      <Field
        label="工作区"
        hint={
          legacyCwd && draft.primary === HOME_WORKSPACE_ID
            ? <span className="text-amber-200">原来的工作目录 {legacyCwd} 不存在，选择一个工作区代替它。</span>
            : "主工作区是 agent 的工作目录；附加工作区它也能访问，可以设为只读。"
        }
      >
        <WorkspacePicker
          primary={draft.primary}
          extra={draft.extra}
          workspaces={workspaces}
          newOption={creating ? `新建托管工作区“${draft.name.trim() || "新 Agent"} 的工作区”` : undefined}
          onChange={(primary, extra) => onChange({ ...draft, primary, extra })}
          onOpenWorkspaces={onOpenWorkspaces}
        />
      </Field>

      <Field label="边界" hint={!sandbox && draft.boundary !== "off" ? <SandboxNotice /> : "打开的应用不在沙箱里，开启边界后打开应用需要你批准（可以选“本次会话都允许”）。"}>
        <Choice value={draft.boundary} choices={BOUNDARY_CHOICES} onChange={(value) => set("boundary", value)} />
        {draft.boundary !== "off" && draft.desktop !== "none" && (
          <label className="block space-y-1">
            <span className="text-xs text-zinc-400">不用批准就能打开的应用</span>
            <input
              className={`${inputClass} font-mono`}
              value={draft.allowedApps}
              placeholder="firefox, thunar"
              onChange={(e) => set("allowedApps", e.target.value)}
            />
            <span className="block text-xs text-zinc-500">只填程序名，用逗号分隔。只有不带分号、管道等 shell 语法的简单命令才算数；这些应用打开后能读写任何地方。</span>
          </label>
        )}
      </Field>

      <Field label="sudo">
        <Check
          checked={sudoAllowed && draft.sudo}
          disabled={!sudoAllowed}
          onChange={(value) => set("sudo", value)}
          label="允许此 Agent 申请执行 sudo 命令"
          hint={sudoAllowed ? "每条命令都要在浏览器签名批准一次，包括「完全放行」模式。获准的命令在服务器上以 root 身份从 / 运行，不受工作区限制。Shell 为非交互式，输出会交给模型。" : "请先在工具设置中启用终端命令。"}
        />
        {sudoAllowed && draft.sudo && <SudoDeviceSetup />}
      </Field>

      <Field
        label="浏览器"
        hint={draft.browser === "harness"
          ? "它的浏览器无窗口运行，登录状态一直保留；需要登录的网站由你在“登录网站”里登录。agent 会自动加载 browser-harness 技能。"
          : undefined}
      >
        <Choice value={draft.browser} choices={browserChoices(Boolean(isDefault), draft.boundary)} onChange={(value) => set("browser", value)} />
        {draft.browser === "harness" && browserGate}
      </Field>

      <Field
        label="技能"
        hint={
          <>
            agent 启动时只看到技能的名称和描述，任务需要时才读取全文。
            {onOpenSkills && (
              <button type="button" onClick={onOpenSkills} className="ml-1 min-h-0 text-sky-300 hover:text-sky-200">
                管理技能库
              </button>
            )}
          </>
        }
      >
        {skillNames.length === 0 ? (
          <p className="rounded-lg border border-white/10 px-3 py-2 text-xs text-zinc-500">技能库还是空的。</p>
        ) : (
          <div className="space-y-1.5 rounded-lg border border-white/10 p-3">
            {skillNames.map((name) => {
              const skill = skills.find((item) => item.name === name);
              return (
                <Check
                  key={name}
                  checked={draft.skills.includes(name)}
                  onChange={(on) => set("skills", toggle(draft.skills, name, on))}
                  label={<span className="font-mono">{name}</span>}
                  hint={skill ? <span className="line-clamp-2">{skill.description}</span> : <span className="text-amber-300">已从技能库删除</span>}
                />
              );
            })}
          </div>
        )}
        <Check
          checked={draft.installedSkills}
          onChange={(on) => set("installedSkills", on)}
          label="也加载本机已安装的技能"
          hint="CapySpark 目录里的技能（.capydesk/capyspark/skills）和 ~/.agents/skills 里的技能。关闭后只加载上面勾选的。"
        />
      </Field>

      <Field
        label="知识库"
        hint={
          <>
            agent 平时只看到知识库的名称和说明，需要时用 knowledge_load 加载，再查阅里面的概念和它们的可信度。
            “可维护”让它用写文件和编辑工具修改知识库：它不能确认内容、不能改复核日期和计算证明，改动会记在它名下、留版本。
            {onOpenKnowledge && (
              <button type="button" onClick={onOpenKnowledge} className="ml-1 min-h-0 text-sky-300 hover:text-sky-200">
                管理知识库
              </button>
            )}
          </>
        }
      >
        {knowledgeIds.length === 0 ? (
          <p className="rounded-lg border border-white/10 px-3 py-2 text-xs text-zinc-500">还没有知识库。</p>
        ) : (
          <div className="space-y-1.5 rounded-lg border border-white/10 p-3">
            {knowledgeIds.map((id) => {
              const base = knowledge.find((item) => item.id === id);
              const mounted = draft.knowledge.includes(id);
              const writable = draft.knowledgeWrite.includes(id);
              const cannotWrite = isDefault ? "默认 agent 只能只读挂载知识库。" : draft.boundary === "off" ? "要维护知识库，先在上面打开工作区边界。" : null;
              return (
                <div key={id} className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <Check
                      checked={mounted}
                      onChange={(on) => onChange({ ...draft, knowledge: toggle(draft.knowledge, id, on), knowledgeWrite: on ? draft.knowledgeWrite : draft.knowledgeWrite.filter((item) => item !== id) })}
                      label={base?.name ?? id}
                      hint={base ? <span className="line-clamp-2">{base.description ?? `${base.counts.concepts} 个概念`}</span> : <span className="text-amber-300">已删除</span>}
                    />
                  </div>
                  {mounted && (
                    <label title={cannotWrite ?? "让它修改这个知识库"} className={`flex shrink-0 items-center gap-1 text-xs ${cannotWrite ? "cursor-not-allowed text-zinc-600" : "cursor-pointer text-zinc-300"}`}>
                      <input
                        type="checkbox"
                        className="accent-sky-500"
                        disabled={cannotWrite !== null}
                        checked={writable && !cannotWrite}
                        onChange={(e) => set("knowledgeWrite", toggle(draft.knowledgeWrite, id, e.target.checked))}
                      />
                      可维护
                    </label>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </Field>

      <Field
        label="记忆"
        hint="打开后，agent 会把值得长期记住的东西（你的偏好、项目里的事实、经验教训、答应过的待办）记下来，以后的新对话都会带上；还能查找和阅读以前的对话。在聊天顶部的“记忆”里查看、修改和撤销。关掉后已有的记忆仍然保留。"
      >
        <Check checked={draft.memory} onChange={(on) => set("memory", on)} label="打开记忆" />
        {draft.memory && (
          <div className="mt-2 space-y-3 rounded-lg border border-white/10 px-3 py-2">
            <div className="grid grid-cols-2 gap-2">
              <label className="space-y-1">
                <span className="block text-[11px] text-zinc-500">提示词里的记忆（tokens）</span>
                <input
                  type="number"
                  className={inputClass}
                  value={draft.memoryTokens}
                  min={0}
                  max={MEMORY_LIMITS.coreTokens.max}
                  step={100}
                  placeholder={String(MEMORY_LIMITS.coreTokens.default)}
                  onChange={(e) => set("memoryTokens", e.target.value)}
                />
              </label>
              <label className="space-y-1">
                <span className="block text-[11px] text-zinc-500">新对话里列出最近几次对话</span>
                <input
                  type="number"
                  className={inputClass}
                  value={draft.memoryRecent}
                  min={0}
                  max={MEMORY_LIMITS.recentSessions.max}
                  step={1}
                  placeholder={String(MEMORY_LIMITS.recentSessions.default)}
                  onChange={(e) => set("memoryRecent", e.target.value)}
                />
              </label>
            </div>
            <Check
              checked={draft.memoryInGroups}
              onChange={(on) => set("memoryInGroups", on)}
              label="在群组里也用记忆"
              hint="群组和定时任务里只读：agent 能查看和搜索记忆，但不会改动它。"
            />
            <DreamingFields draft={draft} set={set} models={models ?? []} agentId={agentId} />
          </div>
        )}
      </Field>

      <Field
        label="用户资料"
        hint={
          <>
            用户资料是你写下或确认过的关于你自己的信息（称呼、语言、习惯、偏好），所有 agent 共用，会随提示词发给这个 agent 用的模型服务商。agent 发现新的偏好只能提议，由你在“待确认”里决定。
            {onOpenProfile && (
              <button type="button" onClick={onOpenProfile} className="ml-1 min-h-0 text-sky-300 hover:text-sky-200">
                编辑用户资料
              </button>
            )}
          </>
        }
      >
        <Choice value={draft.userProfile} choices={USER_PROFILE_CHOICES} onChange={(value) => set("userProfile", value)} />
      </Field>

      <Field label="MCP 服务器" hint="使用 CapySpark 运行时时生效。服务器在“模型服务 → MCP 服务器”里添加和登录。">
        <Choice value={draft.mcpMode} choices={MCP_CHOICES} onChange={(value) => set("mcpMode", value)} />
        {draft.mcpMode === "pick" && (
          mcpServers === null ? (
            <p className="rounded-lg border border-white/10 px-3 py-2 text-xs text-zinc-500">正在读取 MCP 服务器…</p>
          ) : mcpNames.length === 0 ? (
            <p className="rounded-lg border border-white/10 px-3 py-2 text-xs text-zinc-500">还没有 MCP 服务器。</p>
          ) : (
            <div className="space-y-1.5 rounded-lg border border-white/10 p-3">
              {mcpNames.map((name) => {
                const server = mcpServers.find((item) => item.name === name);
                return (
                  <Check
                    key={name}
                    checked={draft.mcpServers.includes(name)}
                    onChange={(on) => set("mcpServers", toggle(draft.mcpServers, name, on))}
                    label={<span className="font-mono">{name}</span>}
                    hint={!server
                      ? <span className="text-amber-300">已不在 MCP 设置里</span>
                      : !server.enabled
                        ? "已停用"
                        : server.description && <span className="line-clamp-2">{server.description}</span>}
                  />
                );
              })}
            </div>
          )
        )}
      </Field>

      <details className="rounded-lg border border-white/10 px-3 py-2">
        <summary className="cursor-pointer text-xs font-medium text-zinc-400">高级</summary>
        <div className="mt-3 space-y-4">
          <Field label="思考级别" hint="模型不支持的级别会自动调低。">
            <select
              className={inputClass}
              value={draft.thinking}
              onChange={(e) => set("thinking", e.target.value as ThinkingLevel | "")}
            >
              <option value="">默认</option>
              {THINKING_LEVELS.map((level) => (
                <option key={level} value={level}>
                  {THINKING_LABELS[level]}（{level}）
                </option>
              ))}
            </select>
          </Field>
          <Check
            checked={draft.contextFiles}
            onChange={(on) => set("contextFiles", on)}
            label="读取工作区里的 AGENTS.md / CLAUDE.md"
          />
          <Field
            label="用量预算（留空不限）"
            hint="按服务器的本地日期统计这个 agent 所有的工作（私聊、群组、定时任务）。用完后不再开始新的工作；正在进行的一次运行做完用到预算的那一轮就停下。模型没有价格时只能按 token 计。"
          >
            <div className="grid grid-cols-2 gap-2">
              {BUDGET_FIELDS.map((field) => (
                <label key={field} className="space-y-1">
                  <span className="block text-[11px] text-zinc-500">{BUDGET_LABELS[field].label}</span>
                  <input
                    type="number"
                    className={inputClass}
                    value={draft.budget[field]}
                    min={0}
                    step={BUDGET_LABELS[field].step}
                    placeholder={BUDGET_LABELS[field].placeholder}
                    onChange={(e) => set("budget", { ...draft.budget, [field]: e.target.value })}
                  />
                </label>
              ))}
            </div>
          </Field>
          <Check
            checked={draft.subSessions}
            onChange={(checked) => set("subSessions", checked)}
            label="允许开子会话"
            hint={`对话时可以把独立的任务交给子会话同时去做，再取回结果（每次运行最多 ${SUBSESSION_LIMITS.perRun} 个，花费算在这次运行的预算里，默认不用桌面）。子会话显示在对话标签页下面，可以单独查看和停止；机器没有空闲的运行名额时开不了。`}
          />
          <Field label="每次运行最多轮数（留空不限）" hint="一轮是模型回复一次（和它调用的工具）。到了上限，这次运行就停下（使用 CapySpark 运行时时生效）。">
            <input
              type="number"
              className={`${inputClass} w-32`}
              value={draft.maxTurns}
              min={1}
              max={10_000}
              step={1}
              placeholder="不限"
              onChange={(e) => set("maxTurns", e.target.value)}
            />
          </Field>
        </div>
      </details>
    </>
  );
}

function SudoDeviceSetup() {
  const [state, setState] = useState<{ publicKey?: string; error?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [serviceUser, setServiceUser] = useState("anywhere");
  const [copyNote, setCopyNote] = useState("");

  useEffect(() => {
    let cancelled = false;
    sudoDevicePublicKey().then(
      (publicKey) => { if (!cancelled) setState({ publicKey }); },
      (error: Error) => { if (!cancelled) setState({ error: error.message }); },
    );
    return () => { cancelled = true; };
  }, []);

  const generate = async () => {
    setBusy(true);
    try {
      setState({ publicKey: await sudoDevicePublicKey(true) });
    } catch (error) {
      setState({ error: (error as Error).message });
    } finally {
      setBusy(false);
    }
  };
  const account = serviceUser.trim();
  const command = state?.publicKey && /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(account)
    ? `sudo bash scripts/install-sudo.sh --user ${account} --public-key ${state.publicKey}`
    : undefined;
  const copy = async () => {
    if (!command) return;
    try {
      await navigator.clipboard.writeText(command);
      setCopyNote("已复制。");
    } catch {
      setCopyNote("请从上方文本框手动复制。");
    }
  };

  return (
    <div className="space-y-2 rounded-lg border border-white/10 p-3 text-xs text-zinc-400">
      <p>请用 Agent 无法操作的本机浏览器，通过 HTTPS 或 localhost 连接。私钥保存在此浏览器，不可导出。同一站点下各 Agent 共用这个设备密钥。</p>
      {state === null ? <p role="status">正在读取设备密钥…</p> : state.error ? (
        <p role="alert" className="text-amber-200">{state.error}</p>
      ) : !state.publicKey ? (
        <Button disabled={busy} onClick={() => void generate()}>生成设备密钥</Button>
      ) : (
        <>
          <p>请让管理员在服务器上进入 Agent 无法修改的可信 CapyDesk 发布目录，核对并运行以下命令，保存输出的服务器标识。每台服务器只登记一个浏览器，重新登记会替换之前的公钥并停止现有 sudo 命令。</p>
          <label className="block space-y-1">
            <span>CapyDesk 服务账号</span>
            <input className={`${inputClass} font-mono`} value={serviceUser} onChange={(event) => {
              setServiceUser(event.target.value);
              setCopyNote("");
            }} />
          </label>
          {command ? (
            <>
              <textarea className={`${inputClass} min-h-20 font-mono`} aria-label="管理员安装命令" value={command} readOnly />
              <div className="flex flex-wrap items-center gap-2">
                <Button onClick={() => void copy()}><Copy className="size-3.5" /> 复制安装命令</Button>
                <span role="status">{copyNote}</span>
              </div>
            </>
          ) : <p className="text-amber-200">请输入有效的 Linux 服务账号名称。</p>}
        </>
      )}
    </div>
  );
}

function ago(at: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (seconds < 60) return "刚刚";
  if (seconds < 3600) return `${Math.round(seconds / 60)} 分钟前`;
  return `${Math.round(seconds / 3600)} 小时前`;
}

const GATE_STATES: Record<BrowserGateState["state"], string> = { starting: "正在启动", running: "运行中", failed: "无法运行", stopped: "已停止" };

/** Where the sign-in window opened (the gate's reply to `login`). */
function loginWhere(where: unknown): string {
  const place = where as { display?: string; headless?: boolean } | null;
  if (place?.headless) return "浏览器已切换到登录模式（无窗口）。";
  if (place?.display) return `登录窗口开在桌面 ${place.display} 上：在右侧的桌面里登录网站，完成后关掉窗口或点“登录完成”。`;
  return "登录窗口开在服务器的屏幕上：登录网站后关掉窗口或点“登录完成”。";
}

/** The agent's browser gate: whether it runs, its Chrome, and signing in to sites. */
function BrowserGatePanel({ gate, saved, onRequest }: {
  gate?: BrowserGateState;
  /** browser-harness is the saved setting (not only chosen in the form). */
  saved: boolean;
  onRequest?: (op: "login" | "login_done") => Promise<unknown>;
}) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; error?: boolean } | null>(null);
  if (!saved) return <p className="rounded-lg border border-white/10 px-3 py-2 text-xs text-zinc-400">保存后启动这个 agent 的浏览器网关。</p>;
  if (!gate) return <p className="rounded-lg border border-white/10 px-3 py-2 text-xs text-zinc-400">浏览器网关的状态还没有收到。</p>;
  const signingIn = gate.chrome === "login";
  const run = (op: "login" | "login_done") => {
    if (!onRequest) return;
    setBusy(true);
    setNote(null);
    onRequest(op).then(
      (where) => setNote(op === "login" ? { text: loginWhere(where) } : { text: "登录完成，agent 又可以使用它的浏览器了。" }),
      (error: Error) => setNote({ text: error.message, error: true }),
    ).finally(() => setBusy(false));
  };
  const chrome = signingIn
    ? "Chrome 开着登录窗口，agent 暂时不能使用"
    : gate.chrome === "agent"
      ? `Chrome 运行中（无窗口）${gate.client ? "，browser-harness 已连接" : ""}`
      : "Chrome 未运行（agent 用到时启动，空闲一段时间后关闭）";
  return (
    <div className="space-y-2 rounded-lg border border-white/10 p-3">
      <div className="flex items-center gap-2 text-sm">
        <Globe className="size-3.5 shrink-0 text-zinc-400" />
        <span className="text-zinc-200">浏览器网关：{GATE_STATES[gate.state]}</span>
      </div>
      {gate.state === "running" && (
        <p className="text-xs text-zinc-400">
          {chrome}
          {gate.lastActivity ? `；上次使用 ${ago(gate.lastActivity)}` : ""}。
        </p>
      )}
      {gate.error && <p className="text-xs text-amber-200 wrap-anywhere">{gate.error}</p>}
      {!gate.harnessInstalled && (
        <p className="text-xs text-amber-200">
          这台服务器还没有安装 browser-harness：在 CapyDesk 目录里运行 <code className="font-mono">sudo ./scripts/install-browser-gate.sh</code>。
        </p>
      )}
      {gate.state === "running" && onRequest && (
        <div className="flex flex-wrap items-center gap-2">
          {signingIn ? (
            <Button disabled={busy} onClick={() => run("login_done")}>登录完成</Button>
          ) : (
            <Button disabled={busy} onClick={() => run("login")}>登录网站</Button>
          )}
          <span className="text-xs text-zinc-500">在这个浏览器里登录的账号，agent 都能使用。</span>
        </div>
      )}
      {note && <p className={`text-xs wrap-anywhere ${note.error ? "text-red-300" : "text-zinc-300"}`}>{note.text}</p>}
    </div>
  );
}

/** Edit the selected agent: name, avatar, instructions, tools, desktop; copy or delete it. */
export function AgentSettingsDialog({
  profile,
  pendingRestart,
  skills,
  knowledge,
  onOpenKnowledge,
  onOpenProfile,
  maxDesktops,
  workspaces,
  sandbox,
  usage,
  spent,
  onOpenSkills,
  onOpenWorkspaces,
  onSave,
  onDuplicate,
  onDelete,
  ownWorkspace,
  listMcpServers,
  onTest,
  browserGate,
  onBrowserGate,
  models,
  onClose,
}: {
  profile: AgentProfile;
  /** The models the agent can use (a dream's model is one of them). */
  models?: ModelRef[];
  pendingRestart: boolean;
  skills: SkillSummary[];
  knowledge: KnowledgeSummary[];
  onOpenKnowledge: () => void;
  /** Open the user profile page. */
  onOpenProfile?: () => void;
  maxDesktops: number;
  workspaces: WorkspaceSummary[];
  sandbox: boolean;
  onOpenWorkspaces: () => void;
  /** Tokens and cost of its current conversation. */
  usage?: AgentUsage;
  /** What it used today and this month (all its work), when known. */
  spent?: { today: { tokens: number; cost: number }; month: { tokens: number; cost: number } } | null;
  onOpenSkills: () => void;
  onSave: (profile: AgentProfileInput) => void;
  onDuplicate: () => void;
  /** Delete the agent; `deleteWorkspace`: also the workspace created for it. */
  onDelete: (deleteWorkspace: boolean) => void;
  /** The workspace created for this agent, when nothing else uses it: deleting the agent may take it along. */
  ownWorkspace?: string;
  /** CapySpark's MCP servers, to pick from (keep the function stable). */
  listMcpServers?: () => Promise<McpServerList>;
  /** Open the agent test (it tests the saved settings). */
  onTest?: () => void;
  /** Its browser gate, when it uses browser-harness. */
  browserGate?: BrowserGateState;
  /** Sign the gated browser in to sites (`browser_gate`). */
  onBrowserGate?: (op: "login" | "login_done") => Promise<unknown>;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState(() => toDraft(profile));
  const mcpServers = useMcpServers(listMcpServers);
  const invalid = draftError(draft);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteWorkspace, setDeleteWorkspace] = useState(false);
  const isDefault = profile.id === DEFAULT_AGENT_ID;
  const { id: _id, ...base } = profile;
  void _id;

  return (
    <Modal
      title="Agent 设置"
      onClose={onClose}
      footer={
        <>
          {!isDefault && (
            <Button danger onClick={() => (confirmDelete ? onDelete(deleteWorkspace) : setConfirmDelete(true))}>
              <Trash2 className="size-3.5" /> {confirmDelete ? "再点一次确认删除" : "删除"}
            </Button>
          )}
          <Button onClick={onDuplicate}>
            <Copy className="size-3.5" /> 复制
          </Button>
          {onTest && (
            <Button onClick={onTest}>
              <FlaskConical className="size-3.5" /> 测试
            </Button>
          )}
          <span className="ml-auto" />
          <Button onClick={onClose}>取消</Button>
          <Button primary disabled={invalid !== null} onClick={() => onSave(fromDraft(draft, base))}>
            保存
          </Button>
        </>
      }
    >
      <ProfileForm
        draft={draft}
        onChange={setDraft}
        skills={skills}
        knowledge={knowledge}
        onOpenKnowledge={onOpenKnowledge}
        onOpenProfile={onOpenProfile}
        maxDesktops={maxDesktops}
        onOpenSkills={onOpenSkills}
        workspaces={workspaces}
        legacyCwd={profile.workspaces ? undefined : profile.cwd}
        isDefault={isDefault}
        onOpenWorkspaces={onOpenWorkspaces}
        sandbox={sandbox}
        mcpServers={mcpServers}
        browserGate={<BrowserGatePanel gate={browserGate} saved={profile.browser?.mode === "harness"} onRequest={onBrowserGate} />}
        models={models}
        agentId={profile.id}
      />
      {invalid && draft.name.trim() && <p className="text-xs text-amber-300">{invalid}</p>}
      {usage && <p className="text-xs text-zinc-500">当前对话：{formatUsage(usage)}</p>}
      {spent && (
        <p className="text-xs text-zinc-500">
          今天已用 {formatTokens(spent.today.tokens)} tokens · {formatCost(spent.today.cost)}；本月 {formatTokens(spent.month.tokens)} tokens · {formatCost(spent.month.cost)}
        </p>
      )}
      <p className="text-xs leading-relaxed text-zinc-500">
        修改指令、工具、桌面、工作区、边界、浏览器、技能、知识库、MCP 服务器或高级设置后，agent 会重新启动，对话保留；如果它正在工作，会等这一轮结束再重启。
        {pendingRestart && <span className="text-amber-200"> 上次的修改正等待重启生效。</span>}
        {confirmDelete && <span className="text-red-200"> 删除后，它的会话记录会移到 .capydesk/trash/。</span>}
      </p>
      {confirmDelete && ownWorkspace && (
        <label className="flex cursor-pointer items-center gap-2 text-xs text-zinc-300">
          <input type="checkbox" className="accent-red-400" checked={deleteWorkspace} onChange={(e) => setDeleteWorkspace(e.target.checked)} />
          也删除为它新建的工作区「{ownWorkspace}」（文件移到 .capydesk/trash/）
        </label>
      )}
    </Modal>
  );
}

/** Pick a template, adjust it, create the agent. */
export function CreateAgentDialog({
  skills,
  knowledge,
  maxDesktops,
  workspaces,
  sandbox,
  onCreate,
  listMcpServers,
  onClose,
}: {
  skills: SkillSummary[];
  knowledge: KnowledgeSummary[];
  maxDesktops: number;
  workspaces: WorkspaceSummary[];
  sandbox: boolean;
  onCreate: (profile: AgentProfileInput) => void;
  /** CapySpark's MCP servers, to pick from (keep the function stable). */
  listMcpServers?: () => Promise<McpServerList>;
  onClose: () => void;
}) {
  const [templateId, setTemplateId] = useState(AGENT_TEMPLATES[0].id);
  const template = AGENT_TEMPLATES.find((item) => item.id === templateId) ?? AGENT_TEMPLATES[0];
  const [draft, setDraft] = useState(() => toDraft(template.profile));
  const mcpServers = useMcpServers(listMcpServers);
  const invalid = draftError(draft);

  const pick = (id: string) => {
    const next = AGENT_TEMPLATES.find((item) => item.id === id);
    if (!next) return;
    setTemplateId(id);
    setDraft(toDraft(next.profile));
  };

  return (
    <Modal
      title="新建 Agent"
      onClose={onClose}
      footer={
        <>
          <span className="ml-auto" />
          <Button onClick={onClose}>取消</Button>
          <Button primary disabled={invalid !== null} onClick={() => onCreate(fromDraft(draft, template.profile))}>
            创建
          </Button>
        </>
      }
    >
      <Field label="从模板开始">
        <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
          {AGENT_TEMPLATES.map((item) => (
            <button
              key={item.id}
              type="button"
              aria-pressed={item.id === templateId}
              onClick={() => pick(item.id)}
              className={`flex items-start gap-2 rounded-lg border px-2.5 py-2 text-left ${
                item.id === templateId ? "border-sky-500/50 bg-sky-500/10" : "border-white/10 hover:bg-white/5"
              }`}
            >
              <AgentAvatar name={item.profile.name} avatar={{ emoji: item.profile.avatar?.emoji, color: item.profile.avatar?.color ?? AGENT_COLORS[0] }} size="sm" />
              <span className="min-w-0">
                <span className="block text-zinc-100">{item.label}</span>
                <span className="block text-xs text-zinc-500">{item.description}</span>
              </span>
            </button>
          ))}
        </div>
      </Field>
      <ProfileForm
        draft={draft}
        onChange={setDraft}
        skills={skills}
        knowledge={knowledge}
        maxDesktops={maxDesktops}
        workspaces={workspaces}
        sandbox={sandbox}
        mcpServers={mcpServers}
        creating
      />
      {invalid && draft.name.trim() && <p className="text-xs text-amber-300">{invalid}</p>}
    </Modal>
  );
}
