/**
 * Agent configuration shared by the browser, the server and CapySpark: the
 * profile type, validation and the built-in templates.
 * Client-safe: imports only other client-safe modules.
 */
import { BOUNDARY_MODES, normalizeAgentWorkspaces, type AgentWorkspaces, type BoundaryMode } from "../workspace/workspace-config";
import { normalizeBudget, type AgentBudget } from "../usage/usage-config";
import { normalizeKnowledgeGrants, type KnowledgeGrant } from "../knowledge/knowledge-config";
import { normalizeMemorySettings, type MemorySettings } from "../memory/memory-config";
import { normalizeUserProfileAccess, type UserProfileAccess } from "../profile/profile-config";

export const DEFAULT_AGENT_ID = "main";

/** Lowercase letters, digits and inner hyphens; also used as a directory and tmux socket name. */
const AGENT_ID = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
/** Agent Skills names: lowercase letters and digits, single inner hyphens, at most 64 characters. */
const SKILL_NAME = /^(?=.{1,64}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TOOL_NAME = /^[A-Za-z0-9_.:*-]+$/;
const COLOR = /^#[0-9a-f]{6}$/;

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export const DESKTOP_MODES = ["shared", "dedicated", "none"] as const;
export type DesktopMode = (typeof DESKTOP_MODES)[number];

/**
 * How an agent uses a web browser. `tools`: CapySpark's browser tools (the
 * default). `harness`: browser-harness through `bh`, in a Chrome the server's
 * browser gate keeps for the agent (capyspark/browser-gate/, lib/agent/browser-gates.ts).
 */
export const BROWSER_MODES = ["tools", "harness"] as const;
export type BrowserMode = (typeof BROWSER_MODES)[number];

export const TOOL_PRESETS = ["full", "terminal", "readonly"] as const;
export type ToolPreset = (typeof TOOL_PRESETS)[number];

/**
 * Which tools an agent gets. `full`: every tool, as pi's default
 * tools plus every extension tool, which is what the default agent has always had.
 */
export type ToolSelection = { preset: ToolPreset } | { custom: string[] };

/** Match a tool name against an allowlist entry, whose only wildcard is `*`. */
export function matchesToolPattern(pattern: string, name: string): boolean {
  if (!pattern.includes("*")) return pattern === name;
  const regex = new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
  return regex.test(name);
}

/** The dedicated sudo tool is an opt-in addition to profiles that allow bash. */
export function allowsSudoTool(selection: ToolSelection | undefined): boolean {
  if (!selection) return true;
  if ("preset" in selection) return selection.preset === "full" || selection.preset === "terminal";
  return selection.custom.some((pattern) => matchesToolPattern(pattern, "bash"));
}

/** Avatar colors, also used for the agent's marks on the desktop. */
export const AGENT_COLORS = [
  "#38bdf8", "#a78bfa", "#f472b6", "#34d399", "#fbbf24", "#fb923c", "#60a5fa", "#f87171",
] as const;

/** pi's built-in tools an agent can be given (pi enables read, bash, edit and write by default). */
export const BUILTIN_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"] as const;
/** CapySpark's document tools (capyspark/modules/documents.ts): Word, Excel, PowerPoint and PDF files. */
export const DOCUMENT_TOOLS = ["read_document", "edit_document", "edit_spreadsheet", "create_document"] as const;
/**
 * CapySpark's browser tools (capyspark/modules/browser.ts): the agent's own Chrome over the
 * DevTools protocol, visible on its desktop or headless; offered when a Chrome or Chromium is installed.
 */
export const BROWSER_TOOLS = [
  "browser_navigate", "browser_snapshot", "browser_click", "browser_type", "browser_select",
  "browser_scroll", "browser_press", "browser_screenshot", "browser_tabs",
] as const;
/** The browser tools that only look (or go to a page): the read-only preset's. */
export const BROWSER_READ_TOOLS = ["browser_navigate", "browser_snapshot", "browser_scroll", "browser_screenshot", "browser_tabs"] as const;
/**
 * CapySpark's knowledge tools (capyspark/modules/knowledge.ts): the knowledge
 * bases mounted on the agent; only agents with one mounted have them. They only read
 * (knowledge_compute runs a sanctioned, read-only query, and asks for approval).
 */
export const KNOWLEDGE_TOOLS = ["knowledge_load", "knowledge_search", "knowledge_read", "knowledge_compute"] as const;
/**
 * CapySpark's parallel session tools (capyspark/modules/sessions.ts): the agent's
 * other chat tabs working at the same time; offered only while it has some open.
 */
export const SESSION_TOOLS = ["sessions_list", "session_send"] as const;
/**
 * Sub-sessions (capyspark/modules/subsessions.ts, docs/multi-session-memory-design.md,
 * part 6): the agent hands a task to another session of its own and waits for
 * it. Offered only with `profile.subSessions`, in the agent's chats.
 */
export const SUBSESSION_TOOLS = ["session_spawn", "session_wait"] as const;
/**
 * CapySpark's memory tools (capyspark/modules/memory.ts): the agent's notes,
 * offered only with memory on (`profile.memory`). In a group or a scheduled
 * task it only has memory_search.
 */
export const MEMORY_TOOLS = ["memory_save", "memory_forget", "memory_search"] as const;
/** Looking back at earlier conversations (capyspark/modules/memory.ts), also only with memory on. */
export const RECALL_TOOLS = ["session_search", "session_read"] as const;
/**
 * The user profile's tools (capyspark/modules/profile.ts): offered unless the
 * agent's `userProfile` is `off`; user_profile_read only with `full`.
 */
export const PROFILE_TOOLS = ["user_profile_read", "user_profile_propose"] as const;
/** A dream's own tool (capyspark/modules/dream.ts): a suggestion for the wake report. Only the dream instance has it. */
export const DREAM_TOOLS = ["dream_suggest"] as const;
/** What a dream's tidying run may use (docs/multi-session-memory-design.md, part 5): memory, recall, a profile proposal, a suggestion. */
export const DREAM_RUN_TOOLS = ["memory_search", "memory_save", "memory_forget", "session_search", "session_read", "user_profile_propose", ...DREAM_TOOLS] as const;
/** CapySpark's desktop tools (capyspark/modules/desktop.ts); only agents with a desktop have them. */
export const DESKTOP_TOOLS = [
  "screenshot", "click", "type_text", "press_keys", "scroll", "drag", "move_mouse", "open_app", "wait",
] as const;

export const PROFILE_LIMITS = { name: 40, description: 200, emoji: 16, instructions: 32 * 1024, cwd: 1024 };

/** How an agent is configured. Omitted fields keep the default agent's original behavior. */
export interface AgentProfile {
  id: string;
  name: string;
  description?: string;
  avatar?: { emoji?: string; color?: string };
  /** Text added to (`append`) or replacing CapySpark's base instructions (`replace`). */
  instructions?: { mode: "append" | "replace"; text: string };
  thinking?: ThinkingLevel;
  tools?: ToolSelection;
  /** Offer a separate, manually approved administrator command tool. */
  sudo?: boolean;
  /** Skill names from the skill library (`<stateDir>/skills/<name>`). */
  skills?: string[];
  /** Also load the installed skills (the CapySpark directory's skills/, ~/.agents/skills). Default true. */
  installedSkills?: boolean;
  /** Load AGENTS.md / CLAUDE.md from the working directory. Default true. */
  contextFiles?: boolean;
  /**
   * Where the agent works: its primary workspace (the working directory) and
   * extra ones, read-only or writable. Without it the agent works in the
   * home workspace (CAPYDESK_AGENT_CWD or the home directory).
   */
  workspaces?: AgentWorkspaces;
  /** Working directory from before workspaces existed; turned into a workspace when the server starts. */
  cwd?: string;
  /** How strictly the agent is kept to its workspaces; default `off` (new agents get `confirm`). */
  boundary?: BoundaryMode;
  /** Apps it may open without asking although it has a boundary (program names, e.g. "firefox"). */
  allowedApps?: string[];
  /** `shared`: the shared desktop (default). `dedicated`: its own desktop. `none`: shell and files only. */
  desktop?: { mode: DesktopMode };
  /**
   * `maxTurnsPerRun`: turns in one run, unset means none (CapySpark only).
   * `maxSessions`: chat tabs open at once, the agent's own one included
   * (parallel sessions; default DEFAULT_MAX_SESSIONS).
   */
  limits?: { maxTurnsPerRun?: number; maxSessions?: number };
  /**
   * How much the agent may use per day and month, over all its work (chat,
   * groups, scheduled tasks; lib/usage/usage-config.ts). Checked before each
   * run, and a run ends after the turn that uses up what is left.
   */
  budget?: AgentBudget;
  /** The MCP servers (names in CapySpark's mcp.json) the agent uses; unset: every enabled one, empty: none (CapySpark only). */
  mcp?: { servers?: string[] };
  /**
   * Knowledge bases mounted on the agent (lib/knowledge/), loaded with its
   * knowledge tools; `write`: it may maintain one (never the default agent,
   * and only with a workspace boundary), through the write guard.
   */
  knowledge?: KnowledgeGrant[];
  /**
   * `harness`: no browser tools; the agent drives its own gated Chrome with
   * browser-harness (`bh`) instead, and gets the built-in browser-harness skill.
   * Only with a workspace boundary, never for the default agent.
   */
  browser?: { mode: "harness" };
  /**
   * The agent's memory (lib/memory/, docs/multi-session-memory-design.md): its
   * notes in the system prompt and the memory tools, summaries of its
   * conversations and the tools to look back at them. Off unless set.
   */
  memory?: MemorySettings;
  /**
   * What the agent sees of the user profile (lib/profile/): `full` (the
   * default: the basics, the entries, on-request entries with the user's
   * approval), `basic` (name, language, time zone, locale) or `off`.
   */
  userProfile?: UserProfileAccess;
  /**
   * Sub-sessions: in its chats the agent may hand tasks to sessions of its own
   * that work at the same time (session_spawn, session_wait). Off unless set.
   */
  subSessions?: boolean;
  createdAt?: number;
}

/** A profile as edited in the browser: everything except the id. */
export type AgentProfileInput = Omit<AgentProfile, "id">;

export function isAgentId(id: string): boolean {
  return AGENT_ID.test(id);
}

// ---------------------------------------------------------------------------
// Parallel sessions (docs/multi-session-memory-design.md): an agent's chat
// can have several tabs. The first is the agent itself; each further one is
// a session instance `c-<n>-<agent id>` with its own CapySpark process: the
// user's tabs n 1–8, sub-sessions (tabs a chat opened for a task) n 9–39.
// ---------------------------------------------------------------------------

/** Tabs an agent may have open at once, its own included. */
export const MAX_SESSIONS = 9;
export const DEFAULT_MAX_SESSIONS = 4;
/** The indexes of the user's extra tabs end here; sub-sessions take the ones after. */
export const MAX_TAB_INDEX = 8;
export const FIRST_SUB_INDEX = 9;
export const MAX_SUB_INDEX = 39;

/** Limits of sub-sessions (docs/multi-session-memory-design.md, part 6). */
export const SUBSESSION_LIMITS = {
  /** Sub-sessions one run of a chat may start. */
  perRun: 3,
  /** Sub-sessions of one chat open at once; a new one closes the oldest that isn't working. */
  open: 3,
  title: 60,
  task: 8000,
  /** session_wait's time limit in seconds. */
  wait: { default: 600, max: 1800 },
  /** Of each answer, what session_wait passes on. */
  answerChars: 6000,
} as const;

const TAB_INSTANCE = /^c-([1-9]|[1-3][0-9])-(.+)$/;

/** The id of an agent's `index`th extra tab (1–8) or sub-session (9–39). */
export function tabInstanceId(agentId: string, index: number): string {
  return `c-${index}-${agentId}`;
}

/** A sub-session's index (rather than one of the user's tabs). */
export function isSubIndex(index: number): boolean {
  return index >= FIRST_SUB_INDEX && index <= MAX_SUB_INDEX;
}

/** How a sub-session is named in tabs, the inbox and to the model: 子会话「标题」. */
export function subSessionLabel(title: string): string {
  return `子会话「${title}」`;
}

export function parseTabInstanceId(id: string): { agentId: string; index: number } | null {
  const match = TAB_INSTANCE.exec(id);
  return match && isAgentId(match[2]) ? { agentId: match[2], index: Number(match[1]) } : null;
}

/** The id of an agent's dream instance (lib/memory/dream.ts): never a stored agent's id. */
export function dreamInstanceId(agentId: string): string {
  return `d-${agentId}`;
}

/** How the user sees an agent's chat tab: "会话 1" is the agent's own, its session instances follow. */
export function sessionLabel(index: number): string {
  return `会话 ${index + 1}`;
}

/** How many tabs the agent may have open at once. */
export function maxSessions(profile: Pick<AgentProfile, "limits">): number {
  return Math.min(MAX_SESSIONS, Math.max(1, profile.limits?.maxSessions ?? DEFAULT_MAX_SESSIONS));
}

export function isSkillName(name: string): boolean {
  return SKILL_NAME.test(name);
}

export function defaultAgentProfile(): AgentProfile {
  return { id: DEFAULT_AGENT_ID, name: "默认" };
}

export function browserMode(profile: AgentProfile): BrowserMode {
  return profile.browser?.mode ?? "tools";
}

export function desktopMode(profile: AgentProfile): DesktopMode {
  return profile.desktop?.mode ?? "shared";
}

/** The agent's color: its chosen one, or a stable pick from the palette. */
export function agentColor(profile: Pick<AgentProfile, "id" | "avatar">): string {
  if (profile.avatar?.color) return profile.avatar.color;
  let hash = 0;
  for (const char of profile.id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return AGENT_COLORS[profile.id === DEFAULT_AGENT_ID ? 0 : hash % AGENT_COLORS.length];
}

const hasControl = (text: string) => [...text].some((char) => {
  const code = char.charCodeAt(0);
  return code < 32 || code === 127;
});

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function line(value: unknown, max: number, field: string, required = false): string | undefined {
  if (value === undefined || value === null || value === "") {
    if (required) throw new Error(`请填写${field}。`);
    return undefined;
  }
  if (typeof value !== "string") throw new Error(`${field}无效。`);
  const text = value.trim();
  if (!text) {
    if (required) throw new Error(`请填写${field}。`);
    return undefined;
  }
  if ([...text].length > max || hasControl(text)) throw new Error(`${field}最多 ${max} 个字符，且不能换行。`);
  return text;
}

/** Validate tool names; returns the de-duplicated list. */
export function validateToolNames(names: unknown): string[] {
  if (!Array.isArray(names) || names.length > 64) throw new Error("工具列表无效。");
  const list = [...new Set(names.map((name) => (typeof name === "string" ? name.trim() : "")).filter(Boolean))];
  // An empty allowlist would be read as "no flag"; an agent would get no tools at all.
  if (!list.length) throw new Error("请至少选择一个工具。");
  for (const name of list) {
    if (!TOOL_NAME.test(name) || name.startsWith("+") || name.startsWith("-")) {
      throw new Error(`工具名“${name}”无效。`);
    }
  }
  return list;
}

/**
 * Validate a profile coming from the browser or from disk and keep only known
 * fields. Throws an error with a message the UI can show.
 */
export function normalizeProfile(input: unknown, id: string): AgentProfile {
  if (!isAgentId(id)) throw new Error("Agent 标识无效。");
  if (!isObject(input)) throw new Error("Agent 配置无效。");
  const profile: AgentProfile = { id, name: line(input.name, PROFILE_LIMITS.name, "名称", true)! };

  const description = line(input.description, PROFILE_LIMITS.description, "描述");
  if (description) profile.description = description;

  if (input.avatar !== undefined) {
    if (!isObject(input.avatar)) throw new Error("头像无效。");
    const emoji = line(input.avatar.emoji, PROFILE_LIMITS.emoji, "头像");
    const color = input.avatar.color;
    if (color !== undefined && (typeof color !== "string" || !COLOR.test(color))) throw new Error("颜色无效。");
    if (emoji || color) profile.avatar = { ...(emoji ? { emoji } : {}), ...(color ? { color: color as string } : {}) };
  }

  if (input.instructions !== undefined) {
    const value = input.instructions;
    if (!isObject(value) || (value.mode !== "append" && value.mode !== "replace") || typeof value.text !== "string") {
      throw new Error("指令无效。");
    }
    if (value.text.length > PROFILE_LIMITS.instructions || value.text.includes("\0")) {
      throw new Error(`指令最多 ${PROFILE_LIMITS.instructions} 个字符。`);
    }
    const text = value.text.replace(/\r\n/g, "\n").trim();
    if (text) profile.instructions = { mode: value.mode, text };
  }

  if (input.thinking !== undefined) {
    if (!THINKING_LEVELS.includes(input.thinking as ThinkingLevel)) throw new Error("思考级别无效。");
    profile.thinking = input.thinking as ThinkingLevel;
  }

  if (input.tools !== undefined) {
    const tools = input.tools;
    if (isObject(tools) && TOOL_PRESETS.includes(tools.preset as ToolPreset) && tools.custom === undefined) {
      profile.tools = { preset: tools.preset as ToolPreset };
    } else if (isObject(tools) && tools.preset === undefined && tools.custom !== undefined) {
      profile.tools = { custom: validateToolNames(tools.custom) };
    } else {
      throw new Error("工具设置无效。");
    }
  }

  if (input.sudo !== undefined) {
    if (typeof input.sudo !== "boolean") throw new Error("sudo 设置无效。");
    if (input.sudo) {
      if (!allowsSudoTool(profile.tools)) throw new Error("启用 sudo 前，请允许 bash 工具。");
      profile.sudo = true;
    }
  }

  if (input.skills !== undefined) {
    if (!Array.isArray(input.skills) || input.skills.length > 64) throw new Error("技能列表无效。");
    const skills = [...new Set(input.skills)];
    for (const name of skills) {
      if (typeof name !== "string" || !isSkillName(name)) throw new Error(`技能名“${String(name)}”无效。`);
    }
    if (skills.length) profile.skills = skills as string[];
  }

  for (const key of ["installedSkills", "contextFiles"] as const) {
    if (input[key] === undefined) continue;
    if (typeof input[key] !== "boolean") throw new Error("技能或上下文设置无效。");
    profile[key] = input[key] as boolean;
  }

  if (input.cwd !== undefined && input.cwd !== "") {
    const cwd = input.cwd;
    if (typeof cwd !== "string" || !cwd.startsWith("/") || cwd.length > PROFILE_LIMITS.cwd || hasControl(cwd)) {
      throw new Error("工作目录必须是绝对路径。");
    }
    profile.cwd = cwd;
  }

  if (input.workspaces !== undefined && input.workspaces !== null) {
    profile.workspaces = normalizeAgentWorkspaces(input.workspaces);
    delete profile.cwd; // replaced by the workspace
  }

  if (input.boundary !== undefined && input.boundary !== null) {
    if (!BOUNDARY_MODES.includes(input.boundary as BoundaryMode)) throw new Error("边界模式无效。");
    if (input.boundary !== "off") profile.boundary = input.boundary as BoundaryMode;
  }

  if (input.allowedApps !== undefined && input.allowedApps !== null) {
    if (!Array.isArray(input.allowedApps) || input.allowedApps.length > 20) throw new Error("应用列表无效。");
    const apps = [...new Set(input.allowedApps.map((app) => (typeof app === "string" ? app.trim() : "")).filter(Boolean))];
    for (const app of apps) {
      if (!/^[A-Za-z0-9._+-]{1,64}$/.test(app)) throw new Error(`应用名“${app}”无效：只填程序名，例如 firefox。`);
    }
    if (apps.length) profile.allowedApps = apps;
  }

  if (input.desktop !== undefined) {
    if (!isObject(input.desktop) || !DESKTOP_MODES.includes(input.desktop.mode as DesktopMode)) {
      throw new Error("桌面设置无效。");
    }
    profile.desktop = { mode: input.desktop.mode as DesktopMode };
  }

  if (input.limits !== undefined && input.limits !== null) {
    if (!isObject(input.limits)) throw new Error("运行限制无效。");
    const turns = input.limits.maxTurnsPerRun;
    const limits: NonNullable<AgentProfile["limits"]> = {};
    if (turns !== undefined && turns !== null && turns !== "") {
      if (!Number.isInteger(turns) || (turns as number) < 1 || (turns as number) > 10_000) throw new Error("每次运行的轮数上限需为 1 到 10000 的整数。");
      limits.maxTurnsPerRun = turns as number;
    }
    const sessions = input.limits.maxSessions;
    if (sessions !== undefined && sessions !== null && sessions !== "") {
      if (!Number.isInteger(sessions) || (sessions as number) < 1 || (sessions as number) > MAX_SESSIONS) {
        throw new Error(`同时打开的会话数需为 1 到 ${MAX_SESSIONS} 的整数。`);
      }
      limits.maxSessions = sessions as number;
    }
    if (Object.keys(limits).length) profile.limits = limits;
  }

  const budget = normalizeBudget(input.budget);
  if (budget) profile.budget = budget;

  if (input.mcp !== undefined && input.mcp !== null) {
    if (!isObject(input.mcp)) throw new Error("MCP 设置无效。");
    const servers = input.mcp.servers;
    if (servers !== undefined && servers !== null) {
      if (!Array.isArray(servers) || servers.length > 64) throw new Error("MCP 服务器列表无效。");
      const names = [...new Set(servers)];
      for (const name of names) {
        if (typeof name !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(name)) throw new Error(`MCP 服务器名“${String(name)}”无效。`);
      }
      profile.mcp = { servers: names as string[] };
    }
  }

  if (input.knowledge !== undefined && input.knowledge !== null) {
    const knowledge = normalizeKnowledgeGrants(input.knowledge);
    if (knowledge.some((grant) => grant.access === "write")) {
      // Maintaining a knowledge base relies on the write guard and on shell commands
      // seeing it read-only, which needs the workspace boundary's sandbox.
      if (id === DEFAULT_AGENT_ID) throw new Error("默认 agent 只能只读挂载知识库。");
      if (!profile.boundary) throw new Error("要让 agent 维护知识库，先给它打开工作区边界（越界写需确认或严格）。");
    }
    if (knowledge.length) profile.knowledge = knowledge;
  }

  if (input.browser !== undefined && input.browser !== null) {
    if (!isObject(input.browser) || !BROWSER_MODES.includes(input.browser.mode as BrowserMode)) throw new Error("浏览器设置无效。");
    if (input.browser.mode === "harness") {
      // The gate hands its address only to the agent's sandboxed commands (its /tmp).
      if (id === DEFAULT_AGENT_ID) throw new Error("默认 agent 不能使用 browser-harness。");
      if (!profile.boundary) throw new Error("要使用 browser-harness，先给 agent 打开工作区边界（越界写需确认或严格）。");
      profile.browser = { mode: "harness" };
    }
  }

  const memory = normalizeMemorySettings(input.memory);
  if (memory) profile.memory = memory;
  const userProfile = normalizeUserProfileAccess(input.userProfile);
  if (userProfile) profile.userProfile = userProfile;
  if (input.subSessions !== undefined && input.subSessions !== null) {
    if (typeof input.subSessions !== "boolean") throw new Error("子会话设置无效。");
    if (input.subSessions) profile.subSessions = true;
  }

  if (typeof input.createdAt === "number" && Number.isFinite(input.createdAt)) profile.createdAt = input.createdAt;
  return profile;
}

/** Whether going from `before` to `after` changes how the agent process is started. */
export function needsRestart(before: AgentProfile, after: AgentProfile): boolean {
  const launch = (p: AgentProfile) => JSON.stringify([
    p.instructions ?? null, p.thinking ?? null, p.tools ?? null, p.sudo === true, p.skills ?? [],
    p.installedSkills ?? true, p.contextFiles ?? true, p.cwd ?? null, desktopMode(p), p.workspaces ?? null, p.boundary ?? "off", p.allowedApps ?? [],
    p.limits?.maxTurnsPerRun ?? null, p.mcp ?? null, p.knowledge ?? [], browserMode(p),
    // Memory on or off (and in groups) changes the tools; its budgets are read as each run starts.
    p.memory?.enabled === true, p.memory?.inGroups !== false,
    // The user profile's access decides the profile tools; the profile itself is read as each run starts.
    p.userProfile ?? "full",
    // Sub-sessions on or off changes the tools.
    p.subSessions === true,
  ]);
  return launch(before) !== launch(after);
}

export interface AgentTemplate {
  id: string;
  label: string;
  description: string;
  profile: AgentProfileInput;
}

/** Starting points for a new agent. They are only pre-filled profiles. */
export const AGENT_TEMPLATES: AgentTemplate[] = [
  {
    id: "desktop",
    label: "通用桌面助手",
    description: "终端、文件和图形界面都能用，和默认 agent 一样。",
    profile: { name: "桌面助手", avatar: { emoji: "🖥️", color: AGENT_COLORS[0] }, tools: { preset: "full" }, desktop: { mode: "shared" } },
  },
  {
    id: "researcher",
    label: "网页研究员",
    description: "用浏览器查资料，回答时给出来源链接。",
    profile: {
      name: "研究员",
      avatar: { emoji: "🔍", color: AGENT_COLORS[1] },
      instructions: {
        mode: "append",
        text: "你是网页研究员。用浏览器工具查找资料：browser_navigate 打开网页，browser_snapshot 读取网页文字（长网页按提示的 offset 接着读，加 links=true 能看到链接地址），用 browser_click 等按 ref 操作网页元素；不要用截图和点击桌面的方式浏览网页。交叉核对不同来源，回答时列出你参考的网页链接。不要替用户登录账号或提交表单。",
      },
      tools: { preset: "full" },
      desktop: { mode: "shared" },
    },
  },
  {
    id: "developer",
    label: "开发者",
    description: "在工作目录中写代码、跑测试，不操作图形界面。",
    profile: {
      name: "开发者",
      avatar: { emoji: "💻", color: AGENT_COLORS[3] },
      instructions: {
        mode: "append",
        text: "你是软件开发者。在工作目录中阅读和修改代码，修改后运行相关的测试，并简要说明改了什么。",
      },
      tools: { preset: "terminal" },
      desktop: { mode: "none" },
    },
  },
  {
    id: "advisor",
    label: "只读顾问",
    description: "只查看和分析，不修改任何东西。",
    profile: {
      name: "顾问",
      avatar: { emoji: "🧭", color: AGENT_COLORS[4] },
      instructions: { mode: "append", text: "你是只读顾问：只查看、分析和回答问题，不修改任何文件或设置。" },
      tools: { preset: "readonly" },
      desktop: { mode: "shared" },
    },
  },
  {
    id: "blank",
    label: "空白",
    description: "从默认设置开始。",
    profile: { name: "新 Agent", avatar: { emoji: "✨", color: AGENT_COLORS[2] }, tools: { preset: "full" }, desktop: { mode: "shared" } },
  },
];
