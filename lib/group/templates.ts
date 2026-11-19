/**
 * Starting points for a new group: its goal, how unaddressed messages are
 * answered, and new agents made for it in the same step. Client-safe. Only
 * pre-filled settings: everything can be changed before the group is created.
 */
import { AGENT_COLORS, type AgentProfileInput } from "../agent/agent-config";
import type { GroupReplyMode } from "./group-config";

export interface GroupTemplate {
  id: string;
  label: string;
  description: string;
  name: string;
  goal: string;
  replyMode: GroupReplyMode;
  /** New agents for the group, in member order. */
  members: AgentProfileInput[];
  /** Index (in `members`) of the host, for replyMode "host". */
  host?: number;
}

/** Placeholder member id for the n-th new agent of a group being created ("+0", "+1", …). */
export const newMemberId = (index: number) => `+${index}`;

export function isNewMemberId(id: unknown): id is string {
  return typeof id === "string" && /^\+\d{1,2}$/.test(id);
}

const instructions = (text: string) => ({ mode: "append" as const, text });

export const GROUP_TEMPLATES: GroupTemplate[] = [
  {
    id: "research-writing",
    label: "调研写作",
    description: "研究员查资料并分工，写手成文，审校把关。",
    name: "调研写作",
    goal: "围绕用户给的题目查资料、写成文档并审校。资料来源、结论和待办写进 NOTES.md，成稿放在群工作区。",
    replyMode: "host",
    host: 0,
    members: [
      {
        name: "研究员",
        description: "查资料、分工",
        avatar: { emoji: "🔍", color: AGENT_COLORS[1] },
        instructions: instructions("你是研究员，也负责分工：先查资料、交叉核对来源，再用 @名字 请负责写作的成员成文、负责审校的成员复查（成员和分工见群成员列表）。回答时列出参考的网页链接。"),
        tools: { preset: "full" },
        desktop: { mode: "shared" },
      },
      {
        name: "写手",
        description: "把资料写成文档",
        avatar: { emoji: "✍️", color: AGENT_COLORS[2] },
        instructions: instructions("你是写手：根据群里的资料和 NOTES.md 写成结构清楚的文档，保存在群工作区，并说明文件名。"),
        tools: { preset: "terminal" },
        desktop: { mode: "none" },
      },
      {
        name: "审校",
        description: "检查事实和表述",
        avatar: { emoji: "🧐", color: AGENT_COLORS[4] },
        instructions: instructions("你是审校：只阅读和检查，不修改文件。逐条指出事实错误、缺少来源和表述不清的地方，给出修改建议。"),
        tools: { preset: "readonly" },
        desktop: { mode: "none" },
      },
    ],
  },
  {
    id: "dev-team",
    label: "开发小组",
    description: "产品经理拆需求并分工，开发者写代码，测试者跑测试和复查。",
    name: "开发小组",
    goal: "按用户的需求修改群工作区里的代码：先拆成小任务写进 NOTES.md，开发完成后由测试者验证。",
    replyMode: "host",
    host: 0,
    members: [
      {
        name: "产品经理",
        description: "拆需求、分工、验收",
        avatar: { emoji: "📋", color: AGENT_COLORS[0] },
        instructions: instructions("你是产品经理：把用户的需求拆成小任务写进 NOTES.md，用 @名字 请负责开发的成员实现、负责测试的成员验证，最后向用户汇报结果。你不写代码。"),
        tools: { preset: "terminal" },
        desktop: { mode: "none" },
      },
      {
        name: "开发者",
        description: "写代码",
        avatar: { emoji: "💻", color: AGENT_COLORS[3] },
        instructions: instructions("你是软件开发者：在群工作区里阅读和修改代码，修改后运行相关测试，简要说明改了哪些文件。"),
        tools: { preset: "terminal" },
        desktop: { mode: "none" },
      },
      {
        name: "测试",
        description: "跑测试、复查改动",
        avatar: { emoji: "🧪", color: AGENT_COLORS[5] },
        instructions: instructions("你是测试工程师：运行测试、检查开发者的改动，发现问题时说明复现步骤，并用 @名字 告诉负责开发的成员。不要自己修改业务代码。"),
        tools: { preset: "terminal" },
        desktop: { mode: "none" },
      },
    ],
  },
  {
    id: "review",
    label: "方案评审",
    description: "三位评审从不同角度看同一个方案，依次回答。",
    name: "方案评审",
    goal: "评审用户给的方案或文档，各自从自己的角度指出问题和改进建议，最后给出是否通过的意见。",
    replyMode: "all",
    members: [
      {
        name: "架构评审",
        description: "结构、扩展性、成本",
        avatar: { emoji: "🏛️", color: AGENT_COLORS[3] },
        instructions: instructions("你是架构评审：从结构、扩展性、性能和成本角度评审方案。只阅读，不修改文件。"),
        tools: { preset: "readonly" },
        desktop: { mode: "none" },
      },
      {
        name: "安全评审",
        description: "安全、隐私、合规",
        avatar: { emoji: "🛡️", color: AGENT_COLORS[1] },
        instructions: instructions("你是安全评审：从安全、隐私和合规角度评审方案。只阅读，不修改文件。"),
        tools: { preset: "readonly" },
        desktop: { mode: "none" },
      },
      {
        name: "体验评审",
        description: "用户体验、易用性",
        avatar: { emoji: "🎯", color: AGENT_COLORS[2] },
        instructions: instructions("你是用户体验评审：从用户的角度评审方案的易用性和完整性。只阅读，不修改文件。"),
        tools: { preset: "readonly" },
        desktop: { mode: "none" },
      },
    ],
  },
];
