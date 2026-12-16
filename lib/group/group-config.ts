/**
 * Agent Team groups, shared by the browser, the server and CapySpark:
 * types, validation, member instance ids and @mention parsing. Client-safe.
 * See docs/agent-team-design.md.
 */
import { isAgentId, isSkillName, parseTabInstanceId } from "../agent/agent-config";
import { isKnowledgeId, KNOWLEDGE_LIMITS } from "../knowledge/knowledge-config";
import {
  BOUNDARY_MODES,
  isWorkspaceId,
  normalizeWorkspaceGrants,
  type BoundaryMode,
  type WorkspaceGrant,
} from "../workspace/workspace-config";

const GROUP_ID = /^[0-9a-f]{8}$/;
/** `g-<group id>-<agent id>`: one agent's working identity in one group. */
const MEMBER_INSTANCE = /^g-([0-9a-f]{8})-([a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?)$/;

/** Who answers a message that mentions nobody. */
export const GROUP_REPLY_MODES = ["host", "all", "mentioned"] as const;
export type GroupReplyMode = (typeof GROUP_REPLY_MODES)[number];

export const GROUP_LIMITS = {
  name: 40,
  goal: 2000,
  members: 12,
  /** Member replies one user message may cause. */
  perRound: { min: 1, max: 30, default: 6 },
  /** How long a chain of members mentioning members may get. */
  depth: { min: 1, max: 10, default: 4 },
  /** Optional per-round budget: tokens and US dollars the members' runs may use (0: no budget). */
  tokens: { max: 1_000_000_000 },
  cost: { max: 10_000 },
};

export interface GroupProfile {
  id: string;
  name: string;
  /** What the group is for; part of every member's instructions. */
  goal?: string;
  /** Agent ids, in order. */
  members: string[];
  /** Answers messages that mention nobody (replyMode "host"); default the first member. */
  host?: string;
  replyMode: GroupReplyMode;
  /**
   * `tokens`/`cost`: the round's budget. Once the runs of one user message
   * have used this much, no new answers start (running ones finish).
   */
  limits: { perRound: number; depth: number; tokens?: number; cost?: number };
  /**
   * The group workspace: every member instance's working directory, writable
   * by all. Created with the group (a managed workspace) unless one is chosen.
   */
  workspace?: string;
  /** The server created the group workspace with the group (deleting the group may delete it too). */
  workspaceCreated?: boolean;
  /** More workspaces every member can use in the group, read-only or writable. */
  extraWorkspaces?: WorkspaceGrant[];
  /** Members also get their own workspaces in the group (default: no, so private files stay out). */
  memberWorkspaces?: boolean;
  /** Skills from the library every member loads in this group, on top of its own. */
  skills?: string[];
  /** Knowledge bases every member can read in this group, on top of its own (ids). */
  knowledge?: string[];
  /**
   * The members' boundary mode in this group. Unset: at least `confirm` (each
   * agent's own mode if stricter), since group messages can carry text
   * injected from pages and files; "inherit": each agent's own mode.
   */
  boundary?: GroupBoundary;
  /**
   * The "新话题" message that started the current topic (a seq): members get
   * only what comes after it, and their sessions started over there.
   */
  topicSince?: number;
  createdAt: number;
}

export type GroupBoundary = BoundaryMode | "inherit";

const BOUNDARY_RANK: Record<BoundaryMode, number> = { off: 0, confirm: 1, strict: 2 };

/** The boundary mode an agent works under in a group. */
export function memberBoundary(group: Pick<GroupProfile, "boundary">, own: BoundaryMode | undefined): BoundaryMode {
  const agent = own ?? "off";
  if (group.boundary === "inherit") return agent;
  if (group.boundary) return group.boundary;
  return BOUNDARY_RANK[agent] >= BOUNDARY_RANK.confirm ? agent : "confirm";
}

/** A group as edited in the browser (the server keeps `workspaceCreated` and `topicSince`). */
export type GroupInput = Omit<GroupProfile, "id" | "createdAt" | "workspaceCreated" | "topicSince">;

export interface GroupImage {
  url: string;
  mimeType: string;
}

/** One message in a group: from the user, a member (agent id) or CapyDesk itself ("system"). */
export interface GroupMessage {
  /** Position in the group, from 1. */
  seq: number;
  from: "user" | "system" | string;
  text: string;
  images?: GroupImage[];
  /** Members this message asks to answer (agent ids). */
  mentions?: string[];
  at: number;
  /** The user message (seq) whose discussion this belongs to. */
  round: number;
  /** For member messages: how far down a chain of mentions it is (1: answering the user). */
  depth?: number;
  /** For member messages: the member instance whose work produced it ("查看工作过程"). */
  instance?: string;
  /** For member messages: what the run that produced it used. */
  usage?: RunUsage;
  /** A system message that starts a new topic ("新话题"). */
  topic?: boolean;
}

/** Tokens and US dollars one run (or one round) used, from the session stats. */
export interface RunUsage {
  tokens: number;
  cost: number;
}

/** "12.3k tokens · US$0.040" */
export function usageText({ tokens, cost }: RunUsage): string {
  const count = tokens >= 1_000_000 ? `${(tokens / 1_000_000).toFixed(2)}M`
    : tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(tokens);
  return `${count} tokens${cost > 0 ? ` · US$${cost.toFixed(cost < 1 ? 3 : 2)}` : ""}`;
}

/** The round budget in words, or null without one. */
export function budgetText({ tokens, cost }: Pick<GroupProfile["limits"], "tokens" | "cost">): string | null {
  const parts = [
    ...(tokens ? [usageText({ tokens, cost: 0 })] : []),
    ...(cost ? [`US$${cost}`] : []),
  ];
  return parts.length ? parts.join(" / ") : null;
}

/** What every tab knows about each group. */
export interface GroupSummary {
  id: string;
  name: string;
  goal?: string;
  members: string[];
  host: string;
  replyMode: GroupReplyMode;
  limits: GroupProfile["limits"];
  /** Latest message, for unread counts and ordering. */
  lastSeq: number;
  lastAt: number;
  /** Members working on an answer right now (agent ids). */
  working: string[];
  /** Members waiting for a free run slot (agent ids). */
  queued: string[];
  /** Requests waiting for a member to finish its current answer, per member. */
  backlog: Record<string, number>;
  workspace?: string;
  workspaceCreated?: boolean;
  extraWorkspaces?: WorkspaceGrant[];
  memberWorkspaces?: boolean;
  skills?: string[];
  knowledge?: string[];
  boundary?: GroupBoundary;
}

export function isGroupId(id: unknown): id is string {
  return typeof id === "string" && GROUP_ID.test(id);
}

export function memberInstanceId(groupId: string, agentId: string): string {
  return `g-${groupId}-${agentId}`;
}

export function parseMemberInstanceId(id: string): { groupId: string; agentId: string } | null {
  const match = MEMBER_INSTANCE.exec(id);
  return match ? { groupId: match[1], agentId: match[2] } : null;
}

/** An agent id or a member instance id: anything an agent command may address. */
export function isInstanceId(id: unknown): id is string {
  return typeof id === "string" && (isAgentId(id) || MEMBER_INSTANCE.test(id) || parseTabInstanceId(id) !== null);
}

export function hostOf(group: Pick<GroupProfile, "host" | "members">): string {
  return group.host && group.members.includes(group.host) ? group.host : group.members[0];
}

const hasControl = (text: string, allowNewlines = false) => [...text].some((char) => {
  const code = char.charCodeAt(0);
  return (code < 32 && !(allowNewlines && (char === "\n" || char === "\t"))) || code === 127;
});

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** An optional budget: missing or 0 means none. */
function budget(value: unknown, max: number, field: string, integer: boolean): number {
  if (value === undefined || value === null || value === 0) return 0;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > max || (integer && !Number.isInteger(value))) {
    throw new Error(`${field}需在 0 到 ${max} 之间（0 表示不限）。`);
  }
  return value;
}

function bounded(value: unknown, { min, max, default: fallback }: { min: number; max: number; default: number }, field: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${field}需在 ${min} 到 ${max} 之间。`);
  }
  return value;
}

/** Validate a group from the browser or from disk; throws a message the UI can show. */
export function normalizeGroup(input: unknown, id: string): GroupProfile {
  if (!isGroupId(id)) throw new Error("群组标识无效。");
  if (!isObject(input)) throw new Error("群组设置无效。");
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name) throw new Error("请填写群名。");
  if ([...name].length > GROUP_LIMITS.name || hasControl(name)) throw new Error(`群名最多 ${GROUP_LIMITS.name} 个字符，且不能换行。`);

  let goal: string | undefined;
  if (input.goal !== undefined && input.goal !== null && input.goal !== "") {
    if (typeof input.goal !== "string" || input.goal.length > GROUP_LIMITS.goal || hasControl(input.goal, true)) {
      throw new Error(`目标说明最多 ${GROUP_LIMITS.goal} 个字符。`);
    }
    goal = input.goal.replace(/\r\n/g, "\n").trim() || undefined;
  }

  if (!Array.isArray(input.members) || input.members.length > GROUP_LIMITS.members) {
    throw new Error(`成员最多 ${GROUP_LIMITS.members} 个。`);
  }
  const members = [...new Set(input.members)];
  for (const member of members) {
    if (typeof member !== "string" || !isAgentId(member)) throw new Error("成员无效。");
  }
  if (!members.length) throw new Error("请至少选择一个成员。");

  let host: string | undefined;
  if (input.host !== undefined && input.host !== null && input.host !== "") {
    if (typeof input.host !== "string" || !members.includes(input.host)) throw new Error("主持人必须是群成员。");
    host = input.host;
  }

  const replyMode = input.replyMode === undefined ? "host" : input.replyMode;
  if (!GROUP_REPLY_MODES.includes(replyMode as GroupReplyMode)) throw new Error("回答方式无效。");

  let workspace: string | undefined;
  if (input.workspace !== undefined && input.workspace !== null && input.workspace !== "") {
    if (!isWorkspaceId(input.workspace)) throw new Error("群工作区无效。");
    workspace = input.workspace;
  }
  const extraWorkspaces = input.extraWorkspaces === undefined || input.extraWorkspaces === null
    ? []
    : normalizeWorkspaceGrants(input.extraWorkspaces, "其他群工作区").filter((grant) => grant.id !== workspace);
  if (input.memberWorkspaces !== undefined && typeof input.memberWorkspaces !== "boolean") throw new Error("成员工作区设置无效。");
  let skills: string[] = [];
  if (input.skills !== undefined && input.skills !== null) {
    if (!Array.isArray(input.skills) || input.skills.length > 64) throw new Error("群技能无效。");
    skills = [...new Set(input.skills)];
    for (const name of skills) {
      if (typeof name !== "string" || !isSkillName(name)) throw new Error(`技能名“${String(name)}”无效。`);
    }
  }

  let knowledge: string[] = [];
  if (input.knowledge !== undefined && input.knowledge !== null) {
    if (!Array.isArray(input.knowledge) || input.knowledge.length > KNOWLEDGE_LIMITS.mounts) throw new Error("群知识库无效。");
    knowledge = [...new Set(input.knowledge)];
    if (!knowledge.every(isKnowledgeId)) throw new Error("群知识库无效。");
  }

  if (input.boundary !== undefined && input.boundary !== null && input.boundary !== ""
    && input.boundary !== "inherit" && !BOUNDARY_MODES.includes(input.boundary as BoundaryMode)) {
    throw new Error("边界模式无效。");
  }

  const limits = isObject(input.limits) ? input.limits : {};
  const tokens = budget(limits.tokens, GROUP_LIMITS.tokens.max, "每轮 token 预算", true);
  const cost = budget(limits.cost, GROUP_LIMITS.cost.max, "每轮费用预算", false);
  return {
    id,
    name,
    ...(goal ? { goal } : {}),
    members: members as string[],
    ...(host ? { host } : {}),
    replyMode: replyMode as GroupReplyMode,
    limits: {
      perRound: bounded(limits.perRound, GROUP_LIMITS.perRound, "每轮上限"),
      depth: bounded(limits.depth, GROUP_LIMITS.depth, "@ 链的层数"),
      ...(tokens ? { tokens } : {}),
      ...(cost ? { cost } : {}),
    },
    ...(workspace ? { workspace } : {}),
    ...(workspace && input.workspaceCreated === true ? { workspaceCreated: true } : {}),
    ...(extraWorkspaces.length ? { extraWorkspaces } : {}),
    ...(input.memberWorkspaces === true ? { memberWorkspaces: true } : {}),
    ...(skills.length ? { skills } : {}),
    ...(knowledge.length ? { knowledge } : {}),
    ...(input.boundary ? { boundary: input.boundary as GroupBoundary } : {}),
    ...(Number.isInteger(input.topicSince) && (input.topicSince as number) > 0 ? { topicSince: input.topicSince as number } : {}),
    createdAt: typeof input.createdAt === "number" && Number.isFinite(input.createdAt) ? input.createdAt : Date.now(),
  };
}

const WORD = /[A-Za-z0-9_]/;

/**
 * Text where a mention counts: without code (fenced blocks, inline code) and
 * quoted lines, where "@名称" is an example or a citation, not a request.
 */
export function mentionableText(text: string): string {
  return text
    .replace(/(^|\n)[ \t]*(```|~~~)[^\n]*\n[\s\S]*?(\n[ \t]*\2[^\n]*(?=\n|$)|$)/g, "$1")
    .replace(/`[^`\n]*`/g, " ")
    .split("\n")
    .filter((line) => !/^[ \t]*>/.test(line))
    .join("\n");
}

/** How member names are compared: two members a mention can't tell apart count as the same. */
export const nameKey = (name: string) => name.trim().toLowerCase();

/** The first name two of these members share, if any. */
export function duplicateName(members: { name: string }[]): string | null {
  const seen = new Set<string>();
  for (const member of members) {
    const key = nameKey(member.name);
    if (seen.has(key)) return member.name;
    seen.add(key);
  }
  return null;
}

/**
 * The members a text mentions with "@名称", in order of appearance. Longer
 * names win ("@Ann Lee" over "@Ann"); a name ending in a letter or digit must
 * not run into more letters ("@Ann" doesn't match "@Anna"). CJK names may be
 * followed directly by text ("@研究员请看"). Code and quoted lines don't count.
 */
export function findMentions(source: string, members: { id: string; name: string }[]): string[] {
  const text = mentionableText(source);
  const candidates = members.filter((member) => member.name).sort((a, b) => b.name.length - a.name.length);
  const found: string[] = [];
  let index = text.indexOf("@");
  while (index !== -1) {
    const rest = text.slice(index + 1);
    const match = candidates.find((member) => {
      if (!rest.startsWith(member.name)) return false;
      const next = rest[member.name.length];
      return next === undefined || !(WORD.test(member.name.at(-1)!) && WORD.test(next));
    });
    if (match && !found.includes(match.id)) found.push(match.id);
    index = text.indexOf("@", index + 1 + (match ? match.name.length : 0));
  }
  return found;
}
