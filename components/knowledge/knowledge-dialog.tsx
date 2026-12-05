"use client";

import { Database, Download, FolderOpen, Library, Loader2, Plus, Trash2, Upload } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button, Field, inputClass, Modal } from "@/components/agents/agent-settings";
import { toBase64 } from "@/components/chat/attachments";
import { fromBase64 } from "@/components/files/file-panel";
import type { AgentsConnection } from "@/components/use-agents";
import { KNOWLEDGE_LIMITS, type KnowledgeInfo, type KnowledgeSummary } from "@/lib/knowledge/knowledge-config";

import { IdentityField } from "./concept-editor";
import { CountsLine, KnowledgeBaseView } from "./knowledge-base";

/**
 * The knowledge bases (lib/knowledge/): OKF bundles of Markdown concepts with
 * provenance, trust and freshness. Create, import and export them, open one to
 * browse and edit it; agents mount them in their settings.
 */
export function KnowledgeDialog({ bases, identity, ticks, request, onClose, onAskAgent }: {
  bases: KnowledgeSummary[];
  identity: string | null;
  ticks: Record<string, number>;
  request: AgentsConnection["request"];
  onClose: () => void;
  /** Send a prompt to an agent and show its chat. */
  onAskAgent?: (agentId: string, text: string) => void;
}) {
  const [openId, setOpenId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [editIdentity, setEditIdentity] = useState(false);
  const [showSources, setShowSources] = useState(false);
  const zipInput = useRef<HTMLInputElement>(null);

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

  const create = () => run(async () => {
    const info = await request<KnowledgeInfo>({ type: "create_knowledge", name, ...(description.trim() ? { description } : {}) });
    setCreating(false);
    setName("");
    setDescription("");
    setOpenId(info.id);
  });

  const importZip = (file: File) => run(async () => {
    if (file.size > KNOWLEDGE_LIMITS.zipUpload) throw new Error("压缩包太大（最多 25 MiB）。");
    const data = toBase64(await file.arrayBuffer());
    const result = await request<{ info: KnowledgeInfo; written: number }>({ type: "import_knowledge", filename: file.name, data });
    setNotice(`已导入「${result.info.name}」（${result.written} 个文件）。在 agent 设置里挂载它即可使用。`);
  });

  const exportZip = (id: string) => run(async () => {
    const reply = await request<{ name: string; mimeType: string; data: string }>({ type: "export_knowledge", knowledgeId: id });
    const url = URL.createObjectURL(new Blob([fromBase64(reply.data)], { type: reply.mimeType }));
    const link = document.createElement("a");
    link.href = url;
    link.download = reply.name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  });

  const remove = (base: KnowledgeSummary) => run(async () => {
    await request({ type: "delete_knowledge", knowledgeId: base.id });
    setConfirmDelete(null);
    setNotice(`已删除「${base.name}」，文件移到了 .capydesk/trash/。`);
  });

  const open = openId ? bases.find((base) => base.id === openId) : undefined;
  if (open) {
    return (
      <KnowledgeBaseView
        key={open.id}
        base={open}
        identity={identity}
        tick={ticks[open.id] ?? 0}
        request={request}
        onBack={() => setOpenId(null)}
        onClose={onClose}
        onAskAgent={onAskAgent}
      />
    );
  }

  return (
    <Modal
      title="知识库"
      onClose={onClose}
      footer={
        <>
          <input
            ref={zipInput}
            type="file"
            accept=".zip,application/zip"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void importZip(file);
            }}
          />
          <Button disabled={busy} onClick={() => zipInput.current?.click()}>
            <Upload className="size-3.5" /> 导入 .zip
          </Button>
          <Button disabled={busy} onClick={() => setCreating(true)}>
            <Plus className="size-3.5" /> 新建
          </Button>
          <Button disabled={busy} onClick={() => setShowSources(!showSources)}>
            <Database className="size-3.5" /> 数据源
          </Button>
          <span className="ml-auto" />
          {busy && <Loader2 className="size-4 animate-spin text-zinc-400" />}
          <Button onClick={onClose}>关闭</Button>
        </>
      }
    >
      <p className="text-xs leading-relaxed text-zinc-500">
        知识库是一组 Markdown 文档（OKF 格式），每篇记录一个概念：指标、表、流程、政策……并写明来源、谁确认过、什么时候该复核。
        在 agent 设置里挂载后，agent 平时只看到知识库的名称和说明，需要时用 knowledge_load 加载，再查阅里面的概念。
      </p>
      <div className="text-xs text-zinc-400">
        {identity && !editIdentity ? (
          <span>
            我的 OKF 身份：<code className="text-zinc-200">{identity}</code>
            <button type="button" onClick={() => setEditIdentity(true)} className="ml-2 text-sky-300 hover:text-sky-200">修改</button>
          </span>
        ) : (
          <IdentityField request={request} onSaved={() => setEditIdentity(false)} />
        )}
      </div>
      {error && <p className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-200">{error}</p>}
      {notice && <p className="rounded-md border border-sky-500/30 bg-sky-500/10 px-3 py-2 text-xs text-sky-100">{notice}</p>}
      {showSources && <DataSources request={request} />}
      {creating && (
        <div className="space-y-3 rounded-lg border border-sky-500/30 p-3">
          <Field label="名称">
            <input className={inputClass} value={name} maxLength={KNOWLEDGE_LIMITS.name} onChange={(e) => setName(e.target.value)} autoFocus />
          </Field>
          <Field label="说明" hint="一句话写清楚它管什么、什么时候用，例如“销售和毛利指标的定义与口径。回答收入、毛利问题时使用。”agent 靠这句话决定要不要加载它。">
            <textarea className={`${inputClass} min-h-16`} value={description} maxLength={KNOWLEDGE_LIMITS.description} onChange={(e) => setDescription(e.target.value)} />
          </Field>
          <div className="flex justify-end gap-2">
            <Button onClick={() => setCreating(false)}>取消</Button>
            <Button primary disabled={busy || !name.trim()} onClick={() => void create()}>创建</Button>
          </div>
        </div>
      )}
      {bases.length === 0 && !creating ? (
        <div className="flex flex-col items-center gap-2 py-8 text-center text-sm text-zinc-500">
          <Library className="size-6 text-zinc-600" />
          还没有知识库。新建一个，或导入一个 OKF 知识库压缩包。
        </div>
      ) : (
        <ul className="space-y-1.5">
          {bases.map((base) => (
            <li key={base.id} className="rounded-lg border border-white/10 px-3 py-2">
              <div className="flex items-start gap-2">
                <button type="button" onClick={() => setOpenId(base.id)} className="min-w-0 flex-1 text-left">
                  <div className="text-sm text-zinc-100">{base.name}</div>
                  {base.description && <div className="mt-0.5 line-clamp-2 text-xs text-zinc-400">{base.description}</div>}
                  <div className="mt-1 text-[11px] text-zinc-500">
                    <CountsLine counts={base.counts} />
                    {base.usedBy.length > 0 && ` · 挂载在：${base.usedBy.map((user) => (user.kind === "group" ? `群「${user.name}」` : user.name)).join("、")}`}
                  </div>
                </button>
                <button type="button" title="打开" aria-label={`打开 ${base.name}`} onClick={() => setOpenId(base.id)} className="rounded p-1.5 text-zinc-400 hover:bg-white/10 hover:text-white">
                  <FolderOpen className="size-3.5" />
                </button>
                <button type="button" title="导出为 .zip" aria-label={`导出 ${base.name}`} disabled={busy} onClick={() => void exportZip(base.id)} className="rounded p-1.5 text-zinc-400 hover:bg-white/10 hover:text-white">
                  <Download className="size-3.5" />
                </button>
                <button
                  type="button"
                  title={confirmDelete === base.id ? "再点一次确认删除" : "删除"}
                  aria-label={`删除 ${base.name}`}
                  disabled={busy}
                  onClick={() => (confirmDelete === base.id ? void remove(base) : setConfirmDelete(base.id))}
                  className={`rounded p-1.5 hover:bg-red-500/10 ${confirmDelete === base.id ? "text-red-300" : "text-zinc-400 hover:text-red-200"}`}
                >
                  <Trash2 className="size-3.5" />
                </button>
              </div>
              {confirmDelete === base.id && (
                <p className="mt-1.5 text-xs text-red-200">
                  再点一次删除。{base.usedBy.length > 0 ? "挂载它的 agent 和群组会去掉它并重新启动。" : ""}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}

/** Databases computations name as `source:<name>` (sqlite files on this server). */
function DataSources({ request }: { request: AgentsConnection["request"] }) {
  const [sources, setSources] = useState<{ name: string; path: string }[] | null>(null);
  const [sandbox, setSandbox] = useState(true);
  const [name, setName] = useState("");
  const [file, setFile] = useState("");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    request<{ sources: { name: string; path: string }[]; sandbox: boolean }>({ type: "kb_data_sources" })
      .then((result) => {
        setSources(result.sources);
        setSandbox(result.sandbox);
      })
      .catch((err: Error) => setError(err.message));
  }, [request]);
  const save = async (target: string, value: string | null) => {
    setError(null);
    try {
      const result = await request<{ sources: { name: string; path: string }[] }>({ type: "kb_set_data_source", name: target, path: value });
      setSources(result.sources);
      if (value) {
        setName("");
        setFile("");
      }
    } catch (err) {
      setError((err as Error).message);
    }
  };
  return (
    <div className="space-y-2 rounded-lg border border-white/10 p-3 text-xs">
      <div className="font-medium text-zinc-300">数据源</div>
      <p className="text-zinc-500">
        计算证明用 <code>source:名称</code> 指向这里的 sqlite 数据库（服务器上的文件，只读打开）；也可以把数据库文件直接放进知识库，用 <code>/data/x.db</code> 指向它。
        {!sandbox && " 这台服务器没有 bubblewrap 或 python3：知识库自带的校验代码不会运行，用 CapyDesk 校验代码的计算不受影响。"}
      </p>
      {sources === null ? <Loader2 className="size-4 animate-spin text-zinc-500" /> : sources.length === 0 ? <p className="text-zinc-500">还没有数据源。</p> : (
        <ul className="space-y-1">
          {sources.map((source) => (
            <li key={source.name} className="flex items-center gap-2">
              <code className="text-zinc-200">source:{source.name}</code>
              <span className="min-w-0 flex-1 truncate font-mono text-zinc-500">{source.path}</span>
              <button type="button" aria-label={`删除数据源 ${source.name}`} onClick={() => void save(source.name, null)} className="rounded p-1 text-zinc-400 hover:bg-red-500/10 hover:text-red-200">
                <Trash2 className="size-3.5" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap gap-1.5">
        <input className={`${inputClass} w-32 font-mono text-xs`} placeholder="名称" value={name} onChange={(e) => setName(e.target.value)} />
        <input className={`${inputClass} min-w-48 flex-1 font-mono text-xs`} placeholder="/srv/data/sales.sqlite" value={file} onChange={(e) => setFile(e.target.value)} />
        <Button disabled={!name.trim() || !file.trim()} onClick={() => void save(name.trim(), file.trim())}>添加</Button>
      </div>
      {error && <p className="text-red-300">{error}</p>}
    </div>
  );
}
