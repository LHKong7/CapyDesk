/**
 * The user profile (docs/multi-session-memory-design.md, part 4): a small
 * amount of information about the user that every agent shares, written or
 * confirmed by the user. Agents only propose changes. Client-safe types,
 * limits and validation; the store is lib/profile/store.ts.
 */

/** Basic information, each optional and short. */
export const PROFILE_FIELDS = ["name", "language", "timezone", "locale", "about", "style"] as const;
export type ProfileField = (typeof PROFILE_FIELDS)[number];
export type ProfileBasics = Partial<Record<ProfileField, string>>;

/** What `basic` access shows: only how to address the user, in which language, where and when. */
export const BASIC_FIELDS: readonly ProfileField[] = ["name", "language", "timezone", "locale"];

export const FIELD_TEXT: Record<ProfileField, { label: string; hint: string }> = {
  name: { label: "称呼", hint: "agent 怎么称呼你，例如：小孔" },
  language: { label: "回复语言", hint: "例如：中文" },
  timezone: { label: "时区", hint: "例如：Asia/Shanghai" },
  locale: { label: "地区习惯", hint: "日期、数字和单位的写法，例如：中国大陆，公制" },
  about: { label: "关于你", hint: "一两句背景，例如职业、所在单位" },
  style: { label: "回复风格", hint: "例如：简短，先说结论" },
};

export const PROFILE_KINDS = ["preference", "fact"] as const;
export type ProfileKind = (typeof PROFILE_KINDS)[number];

/** `always`: in every agent's prompt; `on_request`: only its title, read with the user's approval. */
export const PROFILE_VISIBILITIES = ["always", "on_request"] as const;
export type ProfileVisibility = (typeof PROFILE_VISIBILITIES)[number];

export interface ProfileEntry {
  /** `p-` and six lowercase letters or digits. */
  id: string;
  kind: ProfileKind;
  title: string;
  body: string;
  visibility: ProfileVisibility;
  /** ISO times. */
  created: string;
  updated: string;
  /** Counts the entry's changes; a change must name the revision it read. */
  revision: number;
  /** Accepted from (or merged with) agents' proposals. */
  source?: { proposals: string[]; agents: string[] };
}

/** An entry file that didn't parse: shown on the profile page, never in a prompt. */
export interface BrokenProfileEntry {
  id: string;
  error: string;
}

/**
 * How far what a proposal came from can be trusted (as for memory): a private
 * chat, a group, a scheduled task, or a chat that read web pages.
 */
export const PROPOSAL_TRUSTS = ["private", "group", "task", "web"] as const;
export type ProposalTrust = (typeof PROPOSAL_TRUSTS)[number];

/** Who proposed it, where, and what the user said. */
export interface ProposalEvidence {
  agentId: string;
  agentName: string;
  session?: string;
  /** The user's own words the proposal rests on. */
  quote?: string;
  trust: ProposalTrust;
  at: string;
}

export const PROPOSAL_STATUSES = ["pending", "accepted", "rejected", "merged"] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

export interface ProfileProposal {
  /** `pp-` and six lowercase letters or digits. */
  id: string;
  kind: ProfileKind;
  title: string;
  text: string;
  /** The entry it would change; absent for a new entry. */
  replaces?: string;
  /** What the agent suggests; the user decides when accepting. */
  visibility: ProfileVisibility;
  /** Every agent (and conversation) that proposed it, oldest first. */
  evidence: ProposalEvidence[];
  status: ProposalStatus;
  created: string;
  updated: string;
  /** The entry it became (accepted) or went into (merged). */
  entry?: string;
}

/** What an agent sees of the profile (the profile's `userProfile` setting). */
export const USER_PROFILE_ACCESS = ["full", "basic", "off"] as const;
export type UserProfileAccess = (typeof USER_PROFILE_ACCESS)[number];

export const ACCESS_TEXT: Record<UserProfileAccess, { label: string; description: string }> = {
  full: { label: "完整", description: "基本信息和常驻条目；按需条目只看到标题，读取要你同意" },
  basic: { label: "基本", description: "只有称呼、回复语言、时区和地区习惯" },
  off: { label: "不给", description: "什么都看不到，也没有资料工具" },
};

export const PROFILE_LIMITS = {
  field: 200,
  title: 80,
  body: 600,
  entries: 100,
  /** Tokens for the `<user_profile>` section's entries. */
  tokens: 600,
  /** Proposals one run may make. */
  proposalsPerRun: 3,
  quote: 300,
  /** Pending proposals kept; past this a new one is refused until the user decides. */
  pending: 50,
} as const;

export const KIND_TEXT: Record<ProfileKind, string> = { preference: "偏好", fact: "事实" };
export const VISIBILITY_TEXT: Record<ProfileVisibility, string> = { always: "常驻", on_request: "按需" };
export const PROPOSAL_STATUS_TEXT: Record<ProposalStatus, string> = { pending: "待确认", accepted: "已接受", rejected: "已拒绝", merged: "已合并" };
export const PROPOSAL_TRUST_TEXT: Record<ProposalTrust, string> = { private: "私聊", group: "群组", task: "定时任务", web: "含网页内容的会话" };

/** What every tab gets (`user_profile`): enough for the badge and the settings button. */
export interface UserProfileSummary {
  pending: number;
  entries: number;
  /** Any basic field filled in. */
  basics: boolean;
}

/** The profile page's data. */
export interface UserProfileOverview {
  basics: ProfileBasics;
  /** profile.json's revision; a change must name it. */
  basicsRevision: number;
  entries: ProfileEntry[];
  broken: BrokenProfileEntry[];
  /** Pending first, then decided ones, newest first (at most 50 decided). */
  proposals: ProfileProposal[];
  versions: boolean;
  /** The knowledge bases' OKF identity (`human:<id>`), when set. */
  identity?: string;
}

const ENTRY_ID = /^p-[a-z0-9]{6}$/;
const PROPOSAL_ID = /^pp-[a-z0-9]{6}$/;

export function isProfileEntryId(id: unknown): id is string {
  return typeof id === "string" && ENTRY_ID.test(id);
}

export function isProposalId(id: unknown): id is string {
  return typeof id === "string" && PROPOSAL_ID.test(id);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const hasControl = (text: string, newlines: boolean) => [...text].some((char) => {
  const code = char.charCodeAt(0);
  return (code < 32 && !(newlines && (char === "\n" || char === "\t"))) || code === 127;
});

/** The profile's `userProfile` setting: undefined for the default (`full`). */
export function normalizeUserProfileAccess(input: unknown): UserProfileAccess | undefined {
  if (input === undefined || input === null || input === "" || input === "full") return undefined;
  if (!USER_PROFILE_ACCESS.includes(input as UserProfileAccess)) throw new Error("用户资料的权限无效。");
  return input as UserProfileAccess;
}

export function userProfileAccess(profile: { userProfile?: UserProfileAccess }): UserProfileAccess {
  return profile.userProfile ?? "full";
}

/** Check the basic fields; returns them cleaned up (empty ones left out). */
export function checkBasics(input: unknown): ProfileBasics {
  if (!isObject(input)) throw new Error("基本信息无效。");
  const basics: ProfileBasics = {};
  for (const field of PROFILE_FIELDS) {
    const value = input[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string") throw new Error(`「${FIELD_TEXT[field].label}」无效。`);
    const text = value.replace(/\s+/g, " ").trim();
    if (!text) continue;
    if ([...text].length > PROFILE_LIMITS.field) throw new Error(`「${FIELD_TEXT[field].label}」最多 ${PROFILE_LIMITS.field} 个字。`);
    if (hasControl(text, false)) throw new Error(`「${FIELD_TEXT[field].label}」里有无效字符。`);
    basics[field] = text;
  }
  return basics;
}

/** What the user (or an accepted proposal) writes into an entry. */
export interface ProfileEntryInput {
  kind: ProfileKind;
  title: string;
  body: string;
  visibility: ProfileVisibility;
}

/**
 * Check an entry's fields (from the profile page or a proposal); returns
 * them cleaned up, or throws an error to show (in English for the agent).
 */
export function checkProfileEntryInput(input: unknown, english = false): ProfileEntryInput {
  const say = (zh: string, en: string) => new Error(english ? en : zh);
  if (!isObject(input)) throw say("条目无效。", "Invalid entry.");
  if (!PROFILE_KINDS.includes(input.kind as ProfileKind)) throw say("请选择类型。", `kind must be one of ${PROFILE_KINDS.join(", ")}.`);
  const visibility = input.visibility === undefined || input.visibility === null ? "always" : input.visibility;
  if (!PROFILE_VISIBILITIES.includes(visibility as ProfileVisibility)) throw say("请选择常驻或按需。", "visibility must be always or on_request.");
  const title = typeof input.title === "string" ? input.title.replace(/\s+/g, " ").trim() : "";
  if (!title) throw say("请填写标题。", "Give it a short title.");
  if ([...title].length > PROFILE_LIMITS.title) throw say(`标题最多 ${PROFILE_LIMITS.title} 个字。`, `The title is at most ${PROFILE_LIMITS.title} characters.`);
  const body = typeof input.body === "string" ? input.body.replace(/\r\n/g, "\n").trim() : "";
  if (!body) throw say("请填写内容。", "Give the text.");
  if ([...body].length > PROFILE_LIMITS.body) {
    throw say(`内容最多 ${PROFILE_LIMITS.body} 个字。`, `The text is at most ${PROFILE_LIMITS.body} characters: one point, short.`);
  }
  if (hasControl(title, false) || hasControl(body, true)) throw say("内容里有无效字符。", "The text contains control characters.");
  return { kind: input.kind as ProfileKind, title, body, visibility: visibility as ProfileVisibility };
}

/** A title from the start of a text (a proposal without one). */
export function titleFrom(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  const chars = [...line];
  return chars.length <= 24 ? line : `${chars.slice(0, 24).join("")}…`;
}
