"use client";

import { ArrowUp, Folder, FolderPlus, HardDrive, Link2, Loader2, Pencil, Trash2 } from "lucide-react";
import { useState } from "react";

import { Button, Field, inputClass, Modal } from "@/components/agents/agent-settings";
import type { AgentsConnection } from "@/components/use-agents";
import { KEEP_DAYS, MIN_VERSIONS, WORKSPACE_LIMITS, type WorkspaceSummary } from "@/lib/workspace/workspace-config";

type Browse = { path: string | null; parent: string | null; entries: { name: string; path: string }[] };

function formatSize(bytes: number | null): string {
  if (bytes === null) return "";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

type View =
  | { kind: "list" }
  | { kind: "create"; name: string; description: string }
  | { kind: "attach"; name: string; browse: Browse | null }
  | { kind: "edit"; workspace: WorkspaceSummary; name: string; description: string; snapshots: boolean; keepDays: number };

const keepLabel = (days: number) => (days === 0 ? "永久保留" : days === 365 ? "1 年" : `${days} 天`);

/** The workspace page: every workspace, who uses it; create, attach, rename, delete. */
export function WorkspacesDialog({
  workspaces,
  request,
  onClose,
  showSnapshots = false,
}: {
  workspaces: WorkspaceSummary[];
  request: AgentsConnection["request"];
  onClose: () => void;
  /** Version snapshots can be switched (needs git on the server). */
  showSnapshots?: boolean;
}) {
  const [view, setView] = useState<View>({ kind: "list" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);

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

  const browse = (target?: string) => run(async () => {
    const result = await request<Browse>({ type: "browse_roots", ...(target ? { path: target } : {}) });
    setView((current) => (current.kind === "attach" ? { ...current, browse: result } : current));
  });

  const footerError = error && <span className="min-w-0 flex-1 text-xs text-red-300">{error}</span>;
  const back = () => {
    setError(null);
    setView({ kind: "list" });
  };

  if (view.kind === "create") {
    return (
      <Modal
        title="新建托管工作区"
        onClose={back}
        footer={
          <>
            {footerError}
            <span className="ml-auto" />
            <Button onClick={back}>返回</Button>
            <Button primary disabled={busy || !view.name.trim()} onClick={() => run(async () => {
              await request({ type: "create_workspace", name: view.name, description: view.description || undefined });
              back();
            })}>创建</Button>
          </>
        }
      >
        <p className="text-xs text-zinc-500">CapyDesk 会在服务器的状态目录里新建一个空文件夹。</p>
        <Field label="名称"><input className={inputClass} value={view.name} maxLength={WORKSPACE_LIMITS.name} onChange={(e) => setView({ ...view, name: e.target.value })} /></Field>
        <Field label="描述"><input className={inputClass} value={view.description} maxLength={WORKSPACE_LIMITS.description} onChange={(e) => setView({ ...view, description: e.target.value })} /></Field>
      </Modal>
    );
  }

  if (view.kind === "attach") {
    const current = view.browse?.path ?? null;
    return (
      <Modal
        wide
        title="关联已有目录"
        onClose={back}
        footer={
          <>
            {footerError}
            <span className="ml-auto" />
            <Button onClick={back}>返回</Button>
            <Button primary disabled={busy || !current} onClick={() => run(async () => {
              await request({ type: "attach_workspace", path: current!, name: view.name.trim() || undefined });
              back();
            })}>关联这个目录</Button>
          </>
        }
      >
        <p className="text-xs text-zinc-500">只能选择允许的根目录之下的文件夹。关联只是登记，删除工作区时不会动这个目录。</p>
        <div className="rounded-lg border border-white/10">
          <div className="flex items-center gap-2 border-b border-white/10 px-3 py-2 text-xs">
            <button
              type="button"
              disabled={busy || !view.browse?.path}
              onClick={() => void browse(view.browse?.parent ?? undefined)}
              className="inline-flex items-center gap-1 rounded px-1.5 py-1 text-zinc-300 hover:bg-white/10 disabled:opacity-40"
            >
              <ArrowUp className="size-3.5" /> 上一级
            </button>
            <span className="min-w-0 truncate font-mono text-zinc-300">{current ?? "允许的根目录"}</span>
            {busy && <Loader2 className="ml-auto size-3.5 animate-spin text-zinc-500" />}
          </div>
          <ul className="max-h-72 overflow-y-auto p-1">
            {(view.browse?.entries ?? []).map((entry) => (
              <li key={entry.path}>
                <button type="button" onClick={() => void browse(entry.path)} className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm text-zinc-200 hover:bg-white/5">
                  <Folder className="size-4 shrink-0 text-sky-300" /> <span className="truncate">{entry.name}</span>
                </button>
              </li>
            ))}
            {view.browse && !view.browse.entries.length && <li className="px-2 py-1.5 text-xs text-zinc-500">没有子文件夹。</li>}
          </ul>
        </div>
        <Field label="名称" hint="留空则用文件夹名。">
          <input className={inputClass} value={view.name} maxLength={WORKSPACE_LIMITS.name} onChange={(e) => setView({ ...view, name: e.target.value })} />
        </Field>
      </Modal>
    );
  }

  if (view.kind === "edit") {
    return (
      <Modal
        title={`编辑工作区 ${view.workspace.name}`}
        onClose={back}
        footer={
          <>
            {footerError}
            <span className="ml-auto" />
            <Button onClick={back}>返回</Button>
            <Button primary disabled={busy || !view.name.trim()} onClick={() => run(async () => {
              await request({
                type: "update_workspace",
                workspaceId: view.workspace.id,
                name: view.name,
                description: view.description,
                ...(showSnapshots ? { snapshots: view.snapshots, keepDays: view.keepDays } : {}),
              });
              back();
            })}>保存</Button>
          </>
        }
      >
        <Field label="名称"><input className={inputClass} value={view.name} maxLength={WORKSPACE_LIMITS.name} onChange={(e) => setView({ ...view, name: e.target.value })} /></Field>
        <Field label="描述"><input className={inputClass} value={view.description} maxLength={WORKSPACE_LIMITS.description} onChange={(e) => setView({ ...view, description: e.target.value })} /></Field>
        {showSnapshots && (
          <label className="flex items-start gap-2">
            <input type="checkbox" className="mt-0.5 accent-sky-500" checked={view.snapshots} onChange={(e) => setView({ ...view, snapshots: e.target.checked })} />
            <span>
              <span className="block text-zinc-200">记录版本快照</span>
              <span className="block text-xs text-zinc-500">每一轮 agent 工作后记录改过的文件，可以查看历史版本、撤销一轮的修改。大于 10 MiB 的文件和 .gitignore 里的文件不记录。</span>
            </span>
          </label>
        )}
        {showSnapshots && view.snapshots && (
          <Field
            label="版本保留"
            hint={`更早的版本会被清理以节省空间，最近 ${MIN_VERSIONS} 个版本始终保留。${view.workspace.historySize !== null ? `版本记录目前占用 ${formatSize(view.workspace.historySize)}。` : ""}改短后会马上清理。`}
          >
            <select className={inputClass} value={view.keepDays} onChange={(e) => setView({ ...view, keepDays: Number(e.target.value) })}>
              {[...new Set([...KEEP_DAYS.choices, view.keepDays])].map((days) => <option key={days} value={days}>{keepLabel(days)}</option>)}
            </select>
          </Field>
        )}
      </Modal>
    );
  }

  return (
    <Modal
      wide
      title="工作区"
      onClose={onClose}
      footer={
        <>
          {footerError}
          <Button onClick={() => setView({ kind: "create", name: "", description: "" })}><FolderPlus className="size-3.5" /> 新建托管工作区</Button>
          <Button onClick={() => {
            setView({ kind: "attach", name: "", browse: null });
            void browse();
          }}><Link2 className="size-3.5" /> 关联已有目录</Button>
          <span className="ml-auto" />
          <Button onClick={onClose}>关闭</Button>
        </>
      }
    >
      <p className="text-xs leading-relaxed text-zinc-500">
        工作区是服务器上的文件夹，agent 在里面读写文件。托管工作区由 CapyDesk 创建；关联工作区是服务器上已有的目录。一个工作区可以给多个 agent 和群组用。
      </p>
      <ul className="space-y-2">
        {workspaces.map((workspace) => (
          <li key={workspace.id} className="rounded-lg border border-white/10 px-3 py-2">
            <div className="flex items-start gap-2">
              {workspace.kind === "managed" ? <HardDrive className="mt-0.5 size-4 shrink-0 text-sky-300" /> : <Link2 className="mt-0.5 size-4 shrink-0 text-violet-300" />}
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline gap-x-2">
                  <span className="font-medium text-zinc-100">{workspace.name}</span>
                  <span className="text-[11px] text-zinc-500">
                    {workspace.builtin ? "默认" : workspace.kind === "managed" ? "托管" : "关联"}
                    {workspace.size !== null && ` · ${formatSize(workspace.size)}`}
                    {showSnapshots && workspace.snapshots && ` · 版本快照（${keepLabel(workspace.keepDays ?? KEEP_DAYS.default)}${workspace.historySize !== null ? `，占用 ${formatSize(workspace.historySize)}` : ""}）`}
                  </span>
                </div>
                {workspace.description && <div className="text-xs text-zinc-400">{workspace.description}</div>}
                <div className="truncate font-mono text-[11px] text-zinc-500" title={workspace.path}>{workspace.path}</div>
                <div className="mt-0.5 text-[11px] text-zinc-500">
                  {workspace.usedBy.length
                    ? `使用者：${workspace.usedBy.map((user) => `${user.kind === "group" ? "群「" : ""}${user.name}${user.kind === "group" ? "」" : ""}${user.access === "read" ? "（只读）" : ""}`).join("、")}`
                    : "没有 agent 或群组在用"}
                </div>
              </div>
              {!workspace.builtin && (
                <div className="flex shrink-0 gap-1">
                  <button
                    type="button"
                    title="编辑"
                    aria-label="编辑"
                    onClick={() => setView({ kind: "edit", workspace, name: workspace.name, description: workspace.description ?? "", snapshots: workspace.snapshots, keepDays: workspace.keepDays ?? KEEP_DAYS.default })}
                    className="inline-flex size-7 items-center justify-center rounded text-zinc-400 hover:bg-white/10 hover:text-white"
                  >
                    <Pencil className="size-3.5" />
                  </button>
                  <button
                    type="button"
                    title="删除"
                    aria-label="删除"
                    disabled={busy}
                    onClick={() => (confirmDelete === workspace.id
                      ? run(async () => {
                        await request({ type: "delete_workspace", workspaceId: workspace.id });
                        setConfirmDelete(null);
                      })
                      : setConfirmDelete(workspace.id))}
                    className={`inline-flex h-7 min-w-7 pointer-coarse:min-w-9 items-center justify-center rounded px-1 text-xs ${confirmDelete === workspace.id ? "text-red-200 hover:bg-red-500/15" : "text-zinc-400 hover:bg-white/10 hover:text-white"}`}
                  >
                    {confirmDelete === workspace.id ? "确认删除" : <Trash2 className="size-3.5" />}
                  </button>
                </div>
              )}
            </div>
            {confirmDelete === workspace.id && (
              <p className="mt-1 text-xs text-red-200">
                {workspace.kind === "managed" ? "里面的文件会移到 .capydesk/trash/。" : "只取消关联，不会动这个目录。"}
              </p>
            )}
          </li>
        ))}
      </ul>
    </Modal>
  );
}
