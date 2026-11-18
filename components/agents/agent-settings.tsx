"use client";

import { Copy, Trash2, TriangleAlert, X } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import {
  AGENT_COLORS,
  AGENT_TEMPLATES,
  agentColor,
  DEFAULT_AGENT_ID,
  PROFILE_LIMITS,
  type AgentProfile,
  type AgentProfileInput,
  type DesktopMode,
  type ToolPreset,
} from "@/lib/agent/agent-config";

import { AgentAvatar } from "./agent-avatar";

const TOOL_CHOICES: { value: ToolPreset; label: string; description: string }[] = [
  { value: "full", label: "完整", description: "终端、文件，有桌面时还有截图、点击和输入" },
  { value: "terminal", label: "终端和文件", description: "读写文件、运行命令，不操作图形界面" },
  { value: "readonly", label: "只读", description: "只能查看文件和截图，不能修改任何东西" },
];

const DESKTOP_CHOICES: { value: DesktopMode; label: string; description: string }[] = [
  { value: "shared", label: "共享桌面", description: "和其他 agent 共用右边的桌面，图形操作轮流进行" },
  { value: "none", label: "无桌面", description: "只用终端和文件，命令输出显示在聊天里" },
];

function Modal({ title, onClose, children, footer }: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer: ReactNode;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && onClose();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-label={title} className="flex max-h-[90dvh] w-full max-w-lg flex-col rounded-xl border border-white/10 bg-zinc-900 shadow-2xl">
        <div className="flex items-center justify-between border-b border-white/10 px-4 py-3">
          <h2 className="font-semibold text-zinc-100">{title}</h2>
          <button type="button" aria-label="关闭" onClick={onClose} className="text-zinc-400 hover:text-white">
            <X className="size-4" />
          </button>
        </div>
        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-4 py-4 text-sm">{children}</div>
        <div className="flex flex-wrap items-center gap-2 border-t border-white/10 px-4 py-3">{footer}</div>
      </div>
    </div>
  );
}

function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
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
  choices: { value: T; label: string; description: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <div className="space-y-1.5">
      {choices.map((choice) => (
        <label
          key={choice.value}
          className={`flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2 ${
            value === choice.value ? "border-sky-500/50 bg-sky-500/10" : "border-white/10 hover:bg-white/5"
          }`}
        >
          <input type="radio" className="mt-1 accent-sky-500" checked={value === choice.value} onChange={() => onChange(choice.value)} />
          <span>
            <span className="block text-zinc-100">{choice.label}</span>
            <span className="block text-xs text-zinc-500">{choice.description}</span>
          </span>
        </label>
      ))}
    </div>
  );
}

const inputClass =
  "w-full rounded-md border border-white/10 bg-zinc-950 px-2.5 py-1.5 text-zinc-100 outline-none focus:border-sky-500";

function Button({ primary, danger, disabled, onClick, children }: {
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
    <button type="button" disabled={disabled} onClick={onClick} className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm disabled:opacity-50 ${tone}`}>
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
  desktop: DesktopMode;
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
    desktop: profile.desktop?.mode ?? "shared",
  };
}

/** Apply the form onto the profile, keeping fields this form doesn't edit (skills, cwd, …). */
function fromDraft(draft: Draft, base: AgentProfileInput): AgentProfileInput {
  return {
    ...base,
    name: draft.name.trim(),
    description: draft.description.trim() || undefined,
    avatar: { emoji: draft.emoji.trim() || undefined, color: draft.color },
    instructions: draft.instructions.trim() ? { mode: draft.instructionsMode, text: draft.instructions } : undefined,
    tools: draft.tools === "custom" ? base.tools : { preset: draft.tools },
    desktop: { mode: draft.desktop },
  };
}

function ProfileForm({ draft, onChange }: { draft: Draft; onChange: (draft: Draft) => void }) {
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => onChange({ ...draft, [key]: value });
  return (
    <>
      <div className="flex items-start gap-3">
        <AgentAvatar name={draft.name || "?"} avatar={{ emoji: draft.emoji, color: draft.color }} size="lg" />
        <div className="min-w-0 flex-1 space-y-3">
          <Field label="名称">
            <input className={inputClass} value={draft.name} maxLength={PROFILE_LIMITS.name} onChange={(e) => set("name", e.target.value)} />
          </Field>
          <div className="flex gap-3">
            <Field label="头像">
              <input
                className={`${inputClass} w-20 text-center`}
                value={draft.emoji}
                placeholder="🙂"
                maxLength={PROFILE_LIMITS.emoji}
                onChange={(e) => set("emoji", e.target.value)}
              />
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
                    className={`size-6 rounded-full border-2 ${draft.color === color ? "border-white" : "border-transparent"}`}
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
              替换会去掉 pi 默认的工作方式说明（怎样使用工具、怎样回答），需要你在这里写清楚。桌面操作说明、工具和审批不受影响。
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
        {draft.tools === "custom" ? (
          <p className="rounded-lg border border-white/10 px-3 py-2 text-xs text-zinc-400">自定义工具列表（保持不变）。</p>
        ) : (
          <Choice value={draft.tools} choices={TOOL_CHOICES} onChange={(value) => set("tools", value)} />
        )}
      </Field>

      <Field label="桌面">
        <Choice value={draft.desktop} choices={DESKTOP_CHOICES} onChange={(value) => set("desktop", value)} />
      </Field>
    </>
  );
}

/** Edit the selected agent: name, avatar, instructions, tools, desktop; copy or delete it. */
export function AgentSettingsDialog({
  profile,
  pendingRestart,
  onSave,
  onDuplicate,
  onDelete,
  onClose,
}: {
  profile: AgentProfile;
  pendingRestart: boolean;
  onSave: (profile: AgentProfileInput) => void;
  onDuplicate: () => void;
  onDelete: () => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState(() => toDraft(profile));
  const [confirmDelete, setConfirmDelete] = useState(false);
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
            <Button danger onClick={() => (confirmDelete ? onDelete() : setConfirmDelete(true))}>
              <Trash2 className="size-3.5" /> {confirmDelete ? "再点一次确认删除" : "删除"}
            </Button>
          )}
          <Button onClick={onDuplicate}>
            <Copy className="size-3.5" /> 复制
          </Button>
          <span className="ml-auto" />
          <Button onClick={onClose}>取消</Button>
          <Button primary disabled={!draft.name.trim()} onClick={() => onSave(fromDraft(draft, base))}>
            保存
          </Button>
        </>
      }
    >
      <ProfileForm draft={draft} onChange={setDraft} />
      <p className="text-xs leading-relaxed text-zinc-500">
        修改指令、工具或桌面后，agent 会重新启动，对话保留；如果它正在工作，会等这一轮结束再重启。
        {pendingRestart && <span className="text-amber-200"> 上次的修改正等待重启生效。</span>}
        {confirmDelete && <span className="text-red-200"> 删除后，它的会话记录会移到 .anywhere/trash/。</span>}
      </p>
    </Modal>
  );
}

/** Pick a template, adjust it, create the agent. */
export function CreateAgentDialog({
  onCreate,
  onClose,
}: {
  onCreate: (profile: AgentProfileInput) => void;
  onClose: () => void;
}) {
  const [templateId, setTemplateId] = useState(AGENT_TEMPLATES[0].id);
  const template = AGENT_TEMPLATES.find((item) => item.id === templateId) ?? AGENT_TEMPLATES[0];
  const [draft, setDraft] = useState(() => toDraft(template.profile));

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
          <Button primary disabled={!draft.name.trim()} onClick={() => onCreate(fromDraft(draft, template.profile))}>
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
      <ProfileForm draft={draft} onChange={setDraft} />
    </Modal>
  );
}
