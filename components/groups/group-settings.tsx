"use client";

import { ArrowDown, ArrowUp, Trash2 } from "lucide-react";
import { useState, type ReactNode } from "react";

import { AgentAvatar } from "@/components/agents/agent-avatar";
import { BOUNDARY_CHOICES, Button, Field, inputClass, Modal, SandboxNotice, WorkspacePicker } from "@/components/agents/agent-settings";
import { GROUP_LIMITS, type GroupBoundary, type GroupInput, type GroupReplyMode } from "@/lib/group/group-config";
import type { AgentSummary, SkillSummary } from "@/lib/agent/protocol";
import type { WorkspaceSummary } from "@/lib/workspace/workspace-config";

const REPLY_MODES: { value: GroupReplyMode; label: string; description: string }[] = [
  { value: "host", label: "由主持人回答", description: "主持人可以再 @ 别的成员分工" },
  { value: "all", label: "所有成员依次回答", description: "按成员顺序一个接一个回答，后面的能看到前面的回答" },
  { value: "mentioned", label: "只回答被 @ 的成员", description: "没有 @ 任何人的消息没人回答" },
];

export function defaultGroupInput(): GroupInput {
  return {
    name: "",
    members: [],
    replyMode: "host",
    limits: { perRound: GROUP_LIMITS.perRound.default, depth: GROUP_LIMITS.depth.default },
  };
}

/** Shared content: the group workspace and others, the members' own workspaces, group skills. */
function SharedFields({ draft, set, workspaces, skills, creating, sandbox }: {
  draft: GroupInput;
  set: (patch: Partial<GroupInput>) => void;
  workspaces: WorkspaceSummary[];
  skills: SkillSummary[];
  creating?: boolean;
  sandbox: boolean;
}) {
  const toggle = (name: string, on: boolean) => {
    const next = on ? [...(draft.skills ?? []), name] : (draft.skills ?? []).filter((item) => item !== name);
    set({ skills: next.length ? next : undefined });
  };
  const names = [...new Set([...skills.map((skill) => skill.name), ...(draft.skills ?? [])])];
  return (
    <>
      <Field label="群工作区" hint="所有成员在群里的工作目录，大家读写同一批文件；里面的 NOTES.md 记录结论、分工和待办。其他工作区可以设为只读。">
        <WorkspacePicker
          primary={draft.workspace ?? ""}
          extra={draft.extraWorkspaces ?? []}
          workspaces={workspaces}
          primaryLabel="群工作区"
          newOption={creating ? `新建托管工作区“${draft.name.trim() || "新群组"} 群工作区”` : undefined}
          onChange={(workspace, extra) => set({ workspace: workspace || undefined, extraWorkspaces: extra.length ? extra : undefined })}
        />
        <label className="flex cursor-pointer items-start gap-2">
          <input type="checkbox" className="mt-0.5 accent-sky-500" checked={draft.memberWorkspaces === true} onChange={(e) => set({ memberWorkspaces: e.target.checked || undefined })} />
          <span>
            <span className="block text-zinc-200">成员也能用自己的工作区</span>
            <span className="block text-xs text-zinc-500">默认关闭，免得私聊里的文件被带进群里。</span>
          </span>
        </label>
      </Field>
      <Field
        label="成员的边界"
        hint={!sandbox && draft.boundary !== "off" && draft.boundary !== "inherit"
          ? <SandboxNotice />
          : "群消息可能转述网页或文件里被注入的内容，所以默认至少“越界写需确认”：成员自己的设置更严时用它自己的。"}
      >
        <select
          aria-label="成员的边界"
          className={inputClass}
          value={draft.boundary ?? ""}
          onChange={(e) => set({ boundary: (e.target.value || undefined) as GroupBoundary | undefined })}
        >
          <option value="">至少越界写需确认（推荐）</option>
          <option value="inherit">沿用每个成员自己的设置</option>
          {BOUNDARY_CHOICES.map((choice) => <option key={choice.value} value={choice.value}>全部{choice.label}</option>)}
        </select>
      </Field>
      <Field label="群技能" hint="成员在这个群里额外加载的技能（在它自己的技能之外），只在群里生效。">
        {names.length === 0 ? (
          <p className="rounded-lg border border-white/10 px-3 py-2 text-xs text-zinc-500">技能库还是空的。</p>
        ) : (
          <div className="space-y-1.5 rounded-lg border border-white/10 p-3">
            {names.map((name) => {
              const skill = skills.find((item) => item.name === name);
              return (
                <label key={name} className="flex cursor-pointer items-start gap-2">
                  <input type="checkbox" className="mt-0.5 accent-sky-500" checked={draft.skills?.includes(name) ?? false} onChange={(e) => toggle(name, e.target.checked)} />
                  <span className="min-w-0">
                    <span className="block font-mono text-zinc-200">{name}</span>
                    <span className="block text-xs text-zinc-500">{skill ? <span className="line-clamp-2">{skill.description}</span> : <span className="text-amber-300">已从技能库删除</span>}</span>
                  </span>
                </label>
              );
            })}
          </div>
        )}
      </Field>
    </>
  );
}

/** Create or edit a group: name, goal, members and their order, host, who answers, shared content, limits. */
export function GroupSettingsDialog({
  initial,
  agents,
  workspaces,
  skills,
  sandbox = true,
  creating,
  onSave,
  onDelete,
  canDeleteWorkspace,
  onClose,
  extra,
  usage,
}: {
  initial: GroupInput;
  /** Agents that can be members (not member instances). */
  agents: AgentSummary[];
  workspaces: WorkspaceSummary[];
  skills: SkillSummary[];
  /** bubblewrap works on the server. */
  sandbox?: boolean;
  creating?: boolean;
  onSave: (group: GroupInput) => Promise<void>;
  /** Delete the group; `deleteWorkspace`: also its workspace. */
  onDelete?: (deleteWorkspace: boolean) => Promise<void>;
  /** The group workspace was created with the group and nothing else uses it: offer to delete it too. */
  canDeleteWorkspace?: boolean;
  onClose: () => void;
  /** More fields (e.g. the members' boundary), rendered after the shared content. */
  extra?: (draft: GroupInput, set: (patch: Partial<GroupInput>) => void) => ReactNode;
  /** Tokens and cost of all member instances. */
  usage?: ReactNode;
}) {
  const [draft, setDraft] = useState<GroupInput>(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteWorkspace, setDeleteWorkspace] = useState(false);
  const set = (patch: Partial<GroupInput>) => setDraft((current) => ({ ...current, ...patch }));
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  const others = agents.filter((agent) => !draft.members.includes(agent.id));

  const run = async (task: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await task();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const move = (index: number, step: number) => {
    const members = [...draft.members];
    const [item] = members.splice(index, 1);
    members.splice(index + step, 0, item);
    set({ members });
  };

  return (
    <Modal
      title={creating ? "新建群组" : "群设置"}
      onClose={onClose}
      footer={
        <>
          {onDelete && (
            <Button danger disabled={busy} onClick={() => (confirmDelete ? void run(() => onDelete(deleteWorkspace)) : setConfirmDelete(true))}>
              <Trash2 className="size-3.5" /> {confirmDelete ? "再点一次确认删除" : "删除群组"}
            </Button>
          )}
          {error && <span className="min-w-0 flex-1 text-xs text-red-300">{error}</span>}
          <span className="ml-auto" />
          <Button onClick={onClose}>取消</Button>
          <Button primary disabled={busy || !draft.name.trim() || !draft.members.length} onClick={() => void run(() => onSave(draft))}>
            {creating ? "创建" : "保存"}
          </Button>
        </>
      }
    >
      <Field label="群名">
        <input className={inputClass} value={draft.name} maxLength={GROUP_LIMITS.name} placeholder="例如：发布准备" onChange={(e) => set({ name: e.target.value })} />
      </Field>
      <Field label="目标说明" hint="写进每个成员的指令里，说明这个群要完成什么。">
        <textarea className={`${inputClass} min-h-16`} value={draft.goal ?? ""} maxLength={GROUP_LIMITS.goal} onChange={(e) => set({ goal: e.target.value })} />
      </Field>
      <Field label="成员" hint="每个成员在群里有独立的会话，和它的私聊分开；审批模式、模型、工具和桌面沿用它自己的设置。">
        <ul className="space-y-1">
          {draft.members.map((id, index) => {
            const agent = byId.get(id);
            return (
              <li key={id} className="flex items-center gap-2 rounded-lg border border-white/10 px-2 py-1.5">
                <AgentAvatar name={agent?.name ?? "?"} avatar={agent?.avatar ?? { color: "#71717a" }} size="sm" />
                <span className="min-w-0 flex-1 truncate text-sm text-zinc-100">{agent?.name ?? "已删除的 agent"}</span>
                <button type="button" aria-label="上移" disabled={index === 0} onClick={() => move(index, -1)} className="text-zinc-500 hover:text-white disabled:opacity-30"><ArrowUp className="size-3.5" /></button>
                <button type="button" aria-label="下移" disabled={index === draft.members.length - 1} onClick={() => move(index, 1)} className="text-zinc-500 hover:text-white disabled:opacity-30"><ArrowDown className="size-3.5" /></button>
                <button type="button" onClick={() => set({ members: draft.members.filter((member) => member !== id), ...(draft.host === id ? { host: undefined } : {}) })} className="text-xs text-zinc-500 hover:text-red-300">移除</button>
              </li>
            );
          })}
        </ul>
        {others.length > 0 && draft.members.length < GROUP_LIMITS.members && (
          <select
            aria-label="添加成员"
            className={inputClass}
            value=""
            onChange={(e) => e.target.value && set({ members: [...draft.members, e.target.value] })}
          >
            <option value="">添加成员…</option>
            {others.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
          </select>
        )}
      </Field>
      <Field label="没有 @ 任何人时">
        <div className="space-y-1.5">
          {REPLY_MODES.map((mode) => (
            <label key={mode.value} className={`flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2 ${draft.replyMode === mode.value ? "border-sky-500/50 bg-sky-500/10" : "border-white/10 hover:bg-white/5"}`}>
              <input type="radio" className="mt-1 accent-sky-500" checked={draft.replyMode === mode.value} onChange={() => set({ replyMode: mode.value })} />
              <span>
                <span className="block text-zinc-100">{mode.label}</span>
                <span className="block text-xs text-zinc-500">{mode.description}</span>
              </span>
            </label>
          ))}
        </div>
        {draft.replyMode === "host" && draft.members.length > 0 && (
          <select aria-label="主持人" className={inputClass} value={draft.host ?? draft.members[0]} onChange={(e) => set({ host: e.target.value })}>
            {draft.members.map((id) => <option key={id} value={id}>主持人：{byId.get(id)?.name ?? id}</option>)}
          </select>
        )}
      </Field>
      <SharedFields draft={draft} set={set} workspaces={workspaces} skills={skills} creating={creating} sandbox={sandbox} />
      {extra?.(draft, set)}
      <Field label="上限" hint="一条消息最多引发多少次成员回复，成员之间 @ 的链条最长几层。达到上限后不再触发，回复群里即可继续。">
        <div className="flex flex-wrap gap-3">
          <label className="flex items-center gap-2 whitespace-nowrap text-xs text-zinc-400">
            每轮
            <input
              type="number"
              className={`${inputClass} !w-20`}
              min={GROUP_LIMITS.perRound.min}
              max={GROUP_LIMITS.perRound.max}
              value={draft.limits.perRound}
              onChange={(e) => set({ limits: { ...draft.limits, perRound: Number(e.target.value) } })}
            />
            次回复
          </label>
          <label className="flex items-center gap-2 whitespace-nowrap text-xs text-zinc-400">
            @ 链
            <input
              type="number"
              className={`${inputClass} !w-20`}
              min={GROUP_LIMITS.depth.min}
              max={GROUP_LIMITS.depth.max}
              value={draft.limits.depth}
              onChange={(e) => set({ limits: { ...draft.limits, depth: Number(e.target.value) } })}
            />
            层
          </label>
        </div>
      </Field>
      <Field label="每轮预算" hint="一条消息引发的所有回答合计最多用多少；用完后不再开始新的回答（正在回答的会做完），回复群里即可继续。留空或 0 表示不限。费用按模型价格计算，自定义模型可能没有价格。">
        <div className="flex flex-wrap gap-3">
          <label className="flex items-center gap-2 whitespace-nowrap text-xs text-zinc-400">
            <input
              type="number"
              className={`${inputClass} !w-24`}
              min={0}
              step={100}
              placeholder="不限"
              value={draft.limits.tokens ? draft.limits.tokens / 1000 : ""}
              onChange={(e) => {
                const value = Math.round(Number(e.target.value) * 1000);
                set({ limits: { ...draft.limits, tokens: Number.isFinite(value) && value > 0 ? value : 0 } });
              }}
            />
            千 tokens
          </label>
          <label className="flex items-center gap-2 whitespace-nowrap text-xs text-zinc-400">
            US$
            <input
              type="number"
              className={`${inputClass} !w-24`}
              min={0}
              step={0.1}
              placeholder="不限"
              value={draft.limits.cost || ""}
              onChange={(e) => {
                const value = Number(e.target.value);
                set({ limits: { ...draft.limits, cost: Number.isFinite(value) && value > 0 ? value : 0 } });
              }}
            />
          </label>
        </div>
      </Field>
      {usage}
      {confirmDelete && (
        <div className="space-y-2 text-xs text-red-200">
          <p>删除后，群消息和成员在群里的会话会移到 .anywhere/trash/。</p>
          {canDeleteWorkspace ? (
            <label className="flex cursor-pointer items-center gap-2 text-zinc-300">
              <input type="checkbox" className="accent-red-400" checked={deleteWorkspace} onChange={(e) => setDeleteWorkspace(e.target.checked)} />
              也删除随群新建的群工作区（文件移到 .anywhere/trash/）
            </label>
          ) : (
            <p className="text-zinc-400">群工作区会保留。</p>
          )}
        </div>
      )}
    </Modal>
  );
}
