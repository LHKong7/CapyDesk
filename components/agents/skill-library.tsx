"use client";

import { FilePlus2, Loader2, Pencil, Trash2, Upload } from "lucide-react";
import { useRef, useState } from "react";

import type { AgentsConnection } from "@/components/use-agents";
import type { AgentSummary, SkillDetail, SkillInput, SkillSummary } from "@/lib/agent/protocol";

import { AgentAvatar } from "./agent-avatar";
import { Button, Field, inputClass, Modal } from "./agent-settings";

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

const EMPTY_SKILL: SkillInput = {
  name: "",
  description: "",
  body: "# 技能名称\n\n在这里写清楚：这个技能处理什么任务、具体步骤、要注意什么。\n",
};

function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** The skill library: list, create, edit, upload and delete skills. */
export function SkillLibraryDialog({
  skills,
  agents,
  request,
  onClose,
  prefill,
}: {
  skills: SkillSummary[];
  agents: AgentSummary[] | null;
  request: AgentsConnection["request"];
  onClose: () => void;
  /** Open on a new skill with these (a dream's suggestion). */
  prefill?: SkillInput;
}) {
  const [editing, setEditing] = useState<{ skill: SkillInput; previousName?: string; files: string[] } | null>(() => (prefill ? { skill: prefill, files: [] } : null));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const agentById = new Map((agents ?? []).map((agent) => [agent.id, agent]));

  const run = async (task: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await task();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const open = (name: string) => run(async () => {
    const detail = await request<SkillDetail>({ type: "get_skill", name });
    setEditing({ skill: { name: detail.name, description: detail.description, body: detail.body }, previousName: name, files: detail.files });
  });

  const save = () => run(async () => {
    if (!editing) return;
    const result = await request<{ name: string; removedAllowedTools: boolean }>({
      type: "save_skill",
      skill: editing.skill,
      ...(editing.previousName ? { previousName: editing.previousName } : {}),
    });
    setEditing(null);
    setNotice(
      `已保存 ${result.name}。使用它的 agent 会重新启动以加载新内容。` +
        (result.removedAllowedTools ? "已移除 allowed-tools 字段：技能不能预先批准操作。" : ""),
    );
  });

  const remove = (name: string) => run(async () => {
    await request({ type: "delete_skill", name });
    setConfirmDelete(null);
    setNotice(`已删除 ${name}，文件移到了 .capydesk/trash/。`);
  });

  const upload = (file: File) => run(async () => {
    if (file.size > MAX_UPLOAD_BYTES) throw new Error("文件太大（最多 10 MiB）。");
    const data = toBase64(await file.arrayBuffer());
    const result = await request<{ name: string; removedAllowedTools: boolean }>({ type: "upload_skill", filename: file.name, data });
    setNotice(
      `已添加技能 ${result.name}。在 agent 设置里勾选它即可使用。` +
        (result.removedAllowedTools ? "已移除 allowed-tools 字段：技能不能预先批准操作。" : ""),
    );
  });

  if (editing) {
    const set = (patch: Partial<SkillInput>) => setEditing({ ...editing, skill: { ...editing.skill, ...patch } });
    return (
      <Modal
        wide
        title={editing.previousName ? `编辑技能 ${editing.previousName}` : "新建技能"}
        onClose={() => setEditing(null)}
        footer={
          <>
            {error && <span className="min-w-0 flex-1 text-xs text-red-300">{error}</span>}
            <span className="ml-auto" />
            <Button onClick={() => setEditing(null)}>返回</Button>
            <Button primary disabled={busy || !editing.skill.name.trim() || !editing.skill.description.trim()} onClick={save}>
              {busy && <Loader2 className="size-3.5 animate-spin" />} 保存
            </Button>
          </>
        }
      >
        <Field label="名称" hint="小写字母、数字和单个连字符，例如 pdf-tools。会作为文件夹名，也能在聊天里用 /skill:名称 强制使用。">
          <input className={`${inputClass} font-mono`} value={editing.skill.name} maxLength={64} onChange={(e) => set({ name: e.target.value })} />
        </Field>
        <Field label="描述" hint="模型根据描述决定什么时候使用这个技能：写清楚它做什么、在什么情况下用。">
          <textarea className={`${inputClass} min-h-16`} value={editing.skill.description} maxLength={1024} onChange={(e) => set({ description: e.target.value })} />
        </Field>
        <Field label="内容（SKILL.md 正文）" hint={editing.files.length ? `技能文件夹里还有：${editing.files.join("、")}` : undefined}>
          <textarea
            className={`${inputClass} min-h-72 font-mono text-xs leading-relaxed`}
            value={editing.skill.body}
            onChange={(e) => set({ body: e.target.value })}
          />
        </Field>
      </Modal>
    );
  }

  return (
    <Modal
      title="技能库"
      onClose={onClose}
      footer={
        <>
          <input
            ref={fileInput}
            type="file"
            accept=".zip,.md,application/zip,text/markdown"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void upload(file);
            }}
          />
          <Button disabled={busy} onClick={() => fileInput.current?.click()}>
            <Upload className="size-3.5" /> 上传
          </Button>
          <Button disabled={busy} onClick={() => setEditing({ skill: EMPTY_SKILL, files: [] })}>
            <FilePlus2 className="size-3.5" /> 新建
          </Button>
          <span className="ml-auto" />
          {busy && <Loader2 className="size-4 animate-spin text-zinc-400" />}
          <Button onClick={onClose}>关闭</Button>
        </>
      }
    >
      <p className="text-xs leading-relaxed text-zinc-500">
        技能是一份说明（SKILL.md），可以附带脚本和参考资料。agent 只在任务需要时才读取它。上传一个包含技能文件夹的 .zip，或者单独一个
        SKILL.md；然后在 agent 设置里勾选要用的技能。
      </p>
      {error && <p className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-200">{error}</p>}
      {notice && <p className="rounded-md border border-sky-500/30 bg-sky-500/10 px-3 py-2 text-xs text-sky-100">{notice}</p>}
      {skills.length === 0 ? (
        <p className="py-8 text-center text-sm text-zinc-500">技能库还是空的。</p>
      ) : (
        <ul className="space-y-1.5">
          {skills.map((skill) => (
            <li key={skill.name} className="rounded-lg border border-white/10 px-3 py-2">
              <div className="flex items-start gap-2">
                <div className="min-w-0 flex-1">
                  <div className="font-mono text-sm text-zinc-100">{skill.name}</div>
                  <div className="mt-0.5 line-clamp-2 text-xs text-zinc-400">{skill.description}</div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-zinc-500">
                    <span>{skill.files} 个文件</span>
                    {skill.usedBy.length > 0 && <span>· 使用中：</span>}
                    {skill.usedBy.map((id) => {
                      const agent = agentById.get(id);
                      return agent ? (
                        <span key={id} className="inline-flex items-center gap-1">
                          <AgentAvatar name={agent.name} avatar={agent.avatar} size="sm" className="!size-4 text-[9px]" />
                          {agent.name}
                        </span>
                      ) : null;
                    })}
                  </div>
                </div>
                <button
                  type="button"
                  title="编辑"
                  aria-label={`编辑 ${skill.name}`}
                  disabled={busy}
                  onClick={() => void open(skill.name)}
                  className="rounded p-1.5 text-zinc-400 hover:bg-white/10 hover:text-white"
                >
                  <Pencil className="size-3.5" />
                </button>
                <button
                  type="button"
                  title={confirmDelete === skill.name ? "再点一次确认删除" : "删除"}
                  aria-label={`删除 ${skill.name}`}
                  disabled={busy}
                  onClick={() => (confirmDelete === skill.name ? void remove(skill.name) : setConfirmDelete(skill.name))}
                  className={`rounded p-1.5 hover:bg-red-500/10 ${confirmDelete === skill.name ? "text-red-300" : "text-zinc-400 hover:text-red-200"}`}
                >
                  <Trash2 className="size-3.5" />
                </button>
              </div>
              {confirmDelete === skill.name && (
                <p className="mt-1.5 text-xs text-red-200">
                  再点一次删除。{skill.usedBy.length > 0 ? "使用它的 agent 会去掉这个技能并重新启动。" : ""}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}
