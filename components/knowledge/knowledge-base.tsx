"use client";

import {
  ArrowLeft,
  BadgeCheck,
  CalendarClock,
  ChevronRight,
  Download,
  FileCode2,
  FileText,
  Folder,
  FolderPlus,
  History,
  Loader2,
  Network,
  Pencil,
  Play,
  Plus,
  Settings2,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { backdropClass, Button, dialogSheetClass, Field, inputClass } from "@/components/agents/agent-settings";
import { fileIcon, formatSize, toBase64 } from "@/components/chat/attachments";
import { Markdown } from "@/components/chat/markdown";
import { formatAge } from "@/components/files/later-changes";
import { FileView, fromBase64 } from "@/components/files/file-panel";
import type { AgentsConnection } from "@/components/use-agents";
import type { ConceptDetail, ResolvedRef } from "@/lib/knowledge/bundle";
import { KNOWLEDGE_LIMITS, type KnowledgeCounts, type KnowledgeInfo, type KnowledgeSummary } from "@/lib/knowledge/knowledge-config";
import { conceptId, resolveTarget, type TrustTier } from "@/lib/knowledge/okf";
import type { Finding, ValidationReport } from "@/lib/knowledge/validate";
import type { ComputeOutcome } from "@/lib/knowledge/compute";
import type { FileContent, FileEntry } from "@/lib/workspace/files";
import type { VersionInfo } from "@/lib/workspace/versions";
import { KEEP_DAYS } from "@/lib/workspace/workspace-config";

import { formatWhen, StaleBadge, StatusBadge, TrustBadge } from "./badges";
import { ConceptEditor, draftOf, newDraft } from "./concept-editor";
import { GraphView } from "./graph";
import { MaintainView } from "./maintain";

type ListEntry = FileEntry & { concept?: { type: string; title: string; tier: TrustTier; local: boolean; status: string; current: boolean; stale: boolean } };
type Listing = { path: string; entries: ListEntry[]; truncated: boolean } | { error: string } | "loading";
type Detail = ConceptDetail & { stale: boolean; findings: Finding[] };

type View =
  | { kind: "overview" }
  | { kind: "open"; path: string }
  | { kind: "new" }
  | { kind: "edit"; detail: Detail }
  | { kind: "source"; path: string }
  | { kind: "history"; path: string }
  | { kind: "upload" }
  | { kind: "validate" }
  | { kind: "graph" }
  | { kind: "maintain" }
  | { kind: "settings" };

const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);
const parentOf = (target: string) => target.split("/").slice(0, -1).join("/");

async function saveDownload(reply: { name: string; mimeType: string; data: string }) {
  const url = URL.createObjectURL(new Blob([fromBase64(reply.data)], { type: reply.mimeType }));
  const link = document.createElement("a");
  link.href = url;
  link.download = reply.name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function CountsLine({ counts }: { counts: KnowledgeCounts }) {
  const parts = [
    `${counts.concepts} 个概念`,
    counts.unverified ? `${counts.unverified} 个未确认` : "",
    counts.stale ? `${counts.stale} 个已过期` : "",
    counts.deprecated ? `${counts.deprecated} 个已废弃` : "",
    counts.draft ? `${counts.draft} 个草稿` : "",
  ].filter(Boolean);
  return <span>{parts.join(" · ")}</span>;
}

/** One knowledge base: browse its folders, read concepts with their trust signals, edit, upload, check, set up. */
export function KnowledgeBaseView({ base, identity, tick, request, onBack, onClose, onAskAgent }: {
  base: KnowledgeSummary;
  identity: string | null;
  /** Changes when the base changed on the server (another tab, an upload): reload. */
  tick: number;
  request: AgentsConnection["request"];
  onBack: () => void;
  onClose: () => void;
  /** Send a prompt to an agent and show its chat (the maintenance view's "让 agent 整理"). */
  onAskAgent?: (agentId: string, text: string) => void;
}) {
  const id = base.id;
  const [dir, setDir] = useState("");
  const [listing, setListing] = useState<Listing>("loading");
  const [view, setView] = useState<View>({ kind: "overview" });
  const [types, setTypes] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    request<Exclude<Listing, string | { error: string }>>({ type: "kb_list_dir", knowledgeId: id, path: dir })
      .then((result) => !cancelled && setListing(result))
      .catch((err: Error) => !cancelled && setListing({ error: err.message }));
    return () => {
      cancelled = true;
    };
  }, [request, id, dir, tick]);

  useEffect(() => {
    request<{ types: string[] }>({ type: "kb_overview", knowledgeId: id }).then((result) => setTypes(result.types)).catch(() => {});
  }, [request, id, tick]);

  const open = useCallback((bundlePath: string) => {
    setError(null);
    setView({ kind: "open", path: bundlePath });
  }, []);

  const act = async (task: () => Promise<unknown>) => {
    setError(null);
    try {
      await task();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const remove = (bundlePath: string) => act(async () => {
    if (!window.confirm(`删除 ${bundlePath}？文件会移到知识库的回收站，版本记录里也能找回。`)) return;
    await request({ type: "kb_delete_path", knowledgeId: id, path: bundlePath });
    setView({ kind: "overview" });
  });

  const makeFolder = () => act(async () => {
    const name = window.prompt("新文件夹的名称", "");
    if (!name?.trim()) return;
    const result = await request<{ path: string }>({ type: "kb_make_dir", knowledgeId: id, path: dir, name: name.trim() });
    setDir(result.path);
  });

  // Phones show the list of files or one page: "overview" is the list there, and back leads to it.
  const inPage = view.kind !== "overview";
  const crumbs = dir ? dir.split("/") : [];
  const errorNote = error && <p className="m-3 rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-200">{error}</p>;
  const toolbar: { label: string; icon: ReactNode; onClick: () => void }[] = [
    { label: "新建概念", icon: <Plus className="size-3.5" />, onClick: () => setView({ kind: "new" }) },
    { label: "上传", icon: <Upload className="size-3.5" />, onClick: () => setView({ kind: "upload" }) },
    { label: "新建文件夹", icon: <FolderPlus className="size-3.5" />, onClick: () => void makeFolder() },
    { label: "关系图", icon: <Network className="size-3.5" />, onClick: () => setView({ kind: "graph" }) },
    { label: "校验", icon: <ShieldCheck className="size-3.5" />, onClick: () => setView({ kind: "validate" }) },
    { label: "维护", icon: <Sparkles className="size-3.5" />, onClick: () => setView({ kind: "maintain" }) },
    { label: "设置", icon: <Settings2 className="size-3.5" />, onClick: () => setView({ kind: "settings" }) },
  ];

  return (
    <div className={`${backdropClass} bg-black/60 wide:p-4`} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-label={base.name} className={`flex w-full flex-col overflow-hidden border-white/10 bg-zinc-900 shadow-2xl phone:h-full wide:h-[94dvh] wide:max-w-6xl wide:rounded-xl wide:border ${dialogSheetClass}`}>
        <div className="flex items-center gap-2 border-b border-white/10 px-4 py-3 phone:flex-wrap phone:gap-y-1 phone:px-2 phone:py-1.5">
          <button type="button" onClick={onBack} aria-label="返回知识库列表" className={`rounded p-1 text-zinc-400 hover:bg-white/10 hover:text-white ${inPage ? "phone:hidden" : ""}`}>
            <ArrowLeft className="size-4" />
          </button>
          {inPage && (
            <button type="button" onClick={() => setView({ kind: "overview" })} aria-label="返回文件列表" className="rounded p-1 text-zinc-400 wide:hidden">
              <ArrowLeft className="size-4" />
            </button>
          )}
          <div className="min-w-0 flex-1">
            <h2 className="truncate font-semibold text-zinc-100">{base.name}</h2>
            <div className="truncate text-xs text-zinc-500"><CountsLine counts={base.counts} /></div>
          </div>
          {/* On phones a row of its own that scrolls sideways, with the list only. */}
          <div className={`flex shrink-0 items-center gap-2 phone:order-last phone:w-full phone:overflow-x-auto phone:px-2 phone:pb-1 ${inPage ? "phone:hidden" : ""}`}>
            {toolbar.map((item) => (
              <button key={item.label} type="button" onClick={item.onClick} className="inline-flex shrink-0 items-center gap-1 rounded-md border border-white/10 px-2 py-1 text-xs text-zinc-200 hover:bg-white/10">
                {item.icon} {item.label}
              </button>
            ))}
          </div>
          <button type="button" aria-label="关闭" onClick={onClose} className="ml-1 text-zinc-400 hover:text-white pointer-coarse:size-11">
            <X className="size-4 pointer-coarse:size-5" />
          </button>
        </div>
        <div className="flex min-h-0 flex-1 phone:pb-[env(safe-area-inset-bottom)]">
          <nav className={`flex min-h-0 flex-col border-white/10 phone:flex-1 wide:w-72 wide:shrink-0 wide:border-r ${inPage ? "phone:hidden" : ""}`}>
            <div className="flex flex-wrap items-center gap-0.5 border-b border-white/5 px-3 py-2 text-xs text-zinc-400">
              <button type="button" onClick={() => setDir("")} className="hover:text-white">根目录</button>
              {crumbs.map((part, index) => (
                <span key={index} className="inline-flex items-center gap-0.5">
                  <ChevronRight className="size-3 text-zinc-600" />
                  <button type="button" onClick={() => setDir(crumbs.slice(0, index + 1).join("/"))} className="hover:text-white">{part}</button>
                </span>
              ))}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5">
              {!inPage && <div className="wide:hidden">{errorNote}</div>}
              {listing === "loading" ? (
                <div className="flex justify-center p-4 text-zinc-500"><Loader2 className="size-4 animate-spin" /></div>
              ) : "error" in listing ? (
                <p className="p-3 text-xs text-red-300">{listing.error}</p>
              ) : listing.entries.length === 0 ? (
                <p className="p-3 text-xs text-zinc-500">这个文件夹是空的。</p>
              ) : (
                <ul>
                  {dir && (
                    <li>
                      <button type="button" onClick={() => setDir(parentOf(dir))} className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-zinc-400 hover:bg-white/5">
                        <ArrowLeft className="size-3.5" /> 上一级
                      </button>
                    </li>
                  )}
                  {listing.entries.map((entry) => {
                    const bundlePath = join(listing.path, entry.name);
                    const selected = view.kind === "open" && view.path === bundlePath;
                    return (
                      <li key={entry.name}>
                        <button
                          type="button"
                          onClick={() => (entry.type === "dir" ? setDir(bundlePath) : open(bundlePath))}
                          className={`flex w-full items-start gap-2 rounded px-2 py-1.5 text-left hover:bg-white/5 ${selected ? "bg-sky-500/10" : ""}`}
                        >
                          {entry.type === "dir" ? <Folder className="mt-0.5 size-3.5 shrink-0 text-sky-300" />
                            : entry.concept ? <FileText className="mt-0.5 size-3.5 shrink-0 text-zinc-300" />
                            : <span className="mt-0.5 shrink-0 text-zinc-500">{fileIcon(entry.name)}</span>}
                          <span className="min-w-0 flex-1">
                            <span className={`block truncate text-xs ${entry.concept?.status === "deprecated" ? "text-zinc-500 line-through" : "text-zinc-200"}`}>
                              {entry.concept?.title ?? entry.name}
                            </span>
                            {entry.concept && (
                              <span className="mt-0.5 flex flex-wrap items-center gap-1">
                                <span className="truncate text-[10px] text-zinc-500">{entry.concept.type}</span>
                                {(entry.concept.tier !== "human-reviewed" || !entry.concept.local) && <TrustBadge tier={entry.concept.tier} local={entry.concept.local} />}
                                <StatusBadge status={entry.concept.status} />
                                <StaleBadge stale={entry.concept.stale} />
                              </span>
                            )}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
              {listing !== "loading" && !("error" in listing) && listing.truncated && <p className="p-2 text-[11px] text-zinc-500">文件太多，只列出了一部分。</p>}
            </div>
          </nav>
          <main className={`min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain ${inPage ? "" : "phone:hidden"}`}>
            {errorNote}
            {view.kind === "overview" && <Overview base={base} types={types} />}
            {view.kind === "open" && (
              <OpenView
                key={`${view.path}:${tick}`}
                knowledgeId={id}
                path={view.path}
                request={request}
                onOpen={open}
                onEdit={(detail) => setView({ kind: "edit", detail })}
                onSource={(bundlePath) => setView({ kind: "source", path: bundlePath })}
                onHistory={(bundlePath) => setView({ kind: "history", path: bundlePath })}
                onDelete={(bundlePath) => void remove(bundlePath)}
                identity={identity}
              />
            )}
            {view.kind === "new" && (
              <ConceptEditor
                knowledgeId={id}
                initial={newDraft(dir)}
                types={types}
                identity={identity}
                request={request}
                onSaved={open}
                onCancel={() => setView({ kind: "overview" })}
              />
            )}
            {view.kind === "edit" && (
              <ConceptEditor
                key={view.detail.summary.path}
                knowledgeId={id}
                initial={draftOf(view.detail)}
                editing={view.detail.summary.path}
                types={types}
                identity={identity}
                request={request}
                onSaved={open}
                onCancel={() => open(view.detail.summary.path)}
              />
            )}
            {view.kind === "source" && <SourceEditor knowledgeId={id} path={view.path} request={request} onDone={() => open(view.path)} />}
            {view.kind === "history" && <HistoryView knowledgeId={id} path={view.path} request={request} onDone={() => open(view.path)} />}
            {view.kind === "upload" && <UploadView knowledgeId={id} folder={dir} request={request} onOpen={open} />}
            {view.kind === "validate" && <ValidateView knowledgeId={id} request={request} onOpen={open} tick={tick} />}
            {view.kind === "graph" && <GraphView knowledgeId={id} request={request} tick={tick} onOpen={open} />}
            {view.kind === "maintain" && <MaintainView base={base} request={request} onAskAgent={onAskAgent} />}
            {view.kind === "settings" && <SettingsView base={base} request={request} />}
          </main>
        </div>
      </div>
    </div>
  );
}

function Overview({ base, types }: { base: KnowledgeSummary; types: string[] }) {
  return (
    <div className="space-y-3 p-5 text-sm">
      <h3 className="text-base font-semibold text-zinc-100">{base.name}</h3>
      {base.description ? <p className="text-zinc-300">{base.description}</p> : <p className="text-amber-200">还没有说明。agent 按说明决定什么时候用这个知识库：在“设置”里写一句它管什么、什么时候用。</p>}
      <p className="text-xs text-zinc-500"><CountsLine counts={base.counts} />{base.counts.computations ? ` · ${base.counts.computations} 个计算证明` : ""}</p>
      {types.length > 0 && <p className="text-xs text-zinc-500">类型：{types.join("、")}</p>}
      <p className="text-xs text-zinc-500">
        OKF {base.okfVersion ?? "（未声明版本）"} · {base.origin === "imported" ? "导入" : "新建"}于 {formatWhen(base.createdAt)}
        {base.usedBy.length ? ` · 挂载在：${base.usedBy.map((user) => (user.kind === "group" ? `群「${user.name}」` : user.name)).join("、")}` : " · 还没有挂载到 agent"}
      </p>
      <p className="text-xs leading-relaxed text-zinc-500">在左边选择概念查看内容、信任等级和来源；也可以新建概念，或上传文档（Word、PowerPoint、Excel、PDF 会转成文字版的参考资料）。</p>
    </div>
  );
}

/** A path, concept or file: a concept with its signals, or a file's preview. */
function OpenView({ knowledgeId, path, request, onOpen, onEdit, onSource, onHistory, onDelete, identity }: {
  knowledgeId: string;
  path: string;
  identity: string | null;
  request: AgentsConnection["request"];
  onOpen: (path: string) => void;
  onEdit: (detail: Detail) => void;
  onSource: (path: string) => void;
  onHistory: (path: string) => void;
  onDelete: (path: string) => void;
}) {
  const [state, setState] = useState<{ concept: Detail } | { file: FileContent | { path: string; error: string } } | "loading">("loading");
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const concept = await request<Detail>({ type: "kb_concept", knowledgeId, path });
        if (!cancelled) setState({ concept });
      } catch {
        try {
          const file = await request<FileContent>({ type: "kb_read_file", knowledgeId, path });
          if (!cancelled) setState({ file });
        } catch (err) {
          if (!cancelled) setState({ file: { path, error: (err as Error).message } });
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [request, knowledgeId, path]);

  if (state === "loading") return <div className="flex justify-center p-8 text-zinc-500"><Loader2 className="size-5 animate-spin" /></div>;
  const actions = (
    <div className="flex flex-wrap items-center gap-1.5">
      {"concept" in state && <Button onClick={() => onEdit(state.concept)}><Pencil className="size-3.5" /> 编辑</Button>}
      {"concept" in state && <ConfirmActions knowledgeId={knowledgeId} detail={state.concept} identity={identity} request={request} />}
      {(path.toLowerCase().endsWith(".md") || ("file" in state && "kind" in state.file && state.file.kind === "text")) && (
        <Button onClick={() => onSource(path)}><FileCode2 className="size-3.5" /> 源文件</Button>
      )}
      <Button onClick={() => onHistory(path)}><History className="size-3.5" /> 版本</Button>
      <Button onClick={() => void request<{ name: string; mimeType: string; data: string }>({ type: "kb_download", knowledgeId, path }).then(saveDownload)}>
        <Download className="size-3.5" /> 下载
      </Button>
      <Button danger onClick={() => onDelete(path)}><Trash2 className="size-3.5" /> 删除</Button>
    </div>
  );
  if ("file" in state) {
    return (
      <div>
        <div className="border-b border-white/10 p-3">{actions}</div>
        <FileView content={state.file} onBack={() => {}} />
      </div>
    );
  }
  return (
    <ConceptView
      detail={state.concept}
      actions={actions}
      onOpen={onOpen}
      runner={state.concept.computation ? <ComputeRunner knowledgeId={knowledgeId} detail={state.concept} request={request} /> : undefined}
    />
  );
}

/** Run an Attested Computation from its page, as an agent would: parameter values only. */
function ComputeRunner({ knowledgeId, detail, request }: { knowledgeId: string; detail: Detail; request: AgentsConnection["request"] }) {
  const parameters = detail.computation?.parameters ?? [];
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<ComputeOutcome | { error: string } | null>(null);
  const run = async () => {
    setBusy(true);
    setOutcome(null);
    try {
      const params = Object.fromEntries(Object.entries(values).filter(([, value]) => value.trim() !== ""));
      setOutcome(await request<ComputeOutcome>({ type: "kb_compute", knowledgeId, path: detail.summary.path, params }));
    } catch (err) {
      setOutcome({ error: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2 border-t border-violet-400/20 pt-2">
      <div className="flex flex-wrap items-end gap-2">
        {parameters.map((parameter) => (
          <label key={parameter.name} className="space-y-0.5">
            <span className="block text-[11px] text-zinc-400">{parameter.name}（{parameter.type}{parameter.required ? "，必填" : ""}）</span>
            <input
              className={`${inputClass} w-40 py-1 font-mono text-xs`}
              type={parameter.type === "date" ? "date" : "text"}
              value={values[parameter.name] ?? ""}
              onChange={(e) => setValues({ ...values, [parameter.name]: e.target.value })}
            />
          </label>
        ))}
        <Button primary disabled={busy} onClick={() => void run()}>{busy ? <Loader2 className="size-3.5 animate-spin" /> : <Play className="size-3.5" />} 运行</Button>
      </div>
      {outcome && ("concept" in outcome ? <ComputeResult outcome={outcome} /> : <p className="text-xs text-red-300">{outcome.error}</p>)}
    </div>
  );
}

function ComputeResult({ outcome }: { outcome: ComputeOutcome }) {
  return (
    <div className="space-y-1.5 text-xs">
      {outcome.error ? (
        <p className="text-red-300">{outcome.error}</p>
      ) : (
        <p className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-base text-zinc-100">{JSON.stringify(outcome.value)}</span>
          {outcome.attested
            ? <span className="rounded border border-emerald-400/30 bg-emerald-400/10 px-1.5 py-px text-emerald-200">已证明（{outcome.verdict?.attester === "builtin" ? "CapyDesk 的校验代码" : `沙箱里的 ${outcome.verdict?.file}`}）</span>
            : <span className="rounded border border-amber-400/30 bg-amber-400/10 px-1.5 py-px text-amber-200">未证明：{outcome.notAttested}</span>}
        </p>
      )}
      {outcome.receipt && <p className="text-zinc-500">运行 {outcome.receipt.run_id} · {outcome.receipt.database} · {formatWhen(outcome.receipt.ran_at)} · {outcome.receipt.row_count} 行</p>}
      {outcome.columns && outcome.columns.length > 0 && (
        <div className="overflow-x-auto">
          <table className="text-left font-mono text-[11px]">
            <thead><tr>{outcome.columns.map((column) => <th key={column} className="border-b border-white/10 px-2 py-1 text-zinc-400">{column}</th>)}</tr></thead>
            <tbody>{(outcome.rows ?? []).map((row, index) => <tr key={index}>{row.map((cell, i) => <td key={i} className="px-2 py-0.5 text-zinc-300">{cell === null ? "" : String(cell)}</td>)}</tr>)}</tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function refLabel(ref: ResolvedRef | undefined, onOpen: (path: string) => void): ReactNode {
  if (!ref) return null;
  switch (ref.kind) {
    case "url":
      return <a href={ref.url} target="_blank" rel="noreferrer" className="break-all text-sky-300 hover:text-sky-200">{ref.url}</a>;
    case "concept":
      return (
        <button type="button" onClick={() => onOpen(ref.path)} className="inline-flex flex-wrap items-center gap-1 text-left text-sky-300 hover:text-sky-200">
          {ref.title} <TrustBadge tier={ref.tier} /> <StatusBadge status={ref.status.value} />
        </button>
      );
    case "file":
      return <button type="button" onClick={() => onOpen(ref.path)} className="font-mono text-sky-300 hover:text-sky-200">{ref.path}</button>;
    case "dir":
      return <span className="font-mono text-zinc-400">{ref.path || "/"}</span>;
    case "missing":
      return <span className="text-amber-300">{ref.path}（还没有这个文件）</span>;
    case "outside":
      return <span className="text-zinc-500">知识库以外（不读取）</span>;
    case "scope":
      return <span className="text-zinc-400">（一个范围，不是文件）</span>;
    case "invalid":
      return <span className="text-red-300">路径无效</span>;
  }
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[6.5rem_1fr] gap-2 text-xs">
      <div className="text-zinc-500">{label}</div>
      <div className="min-w-0 text-zinc-300">{children}</div>
    </div>
  );
}

/** A concept: its type, trust tier, status, freshness, sources, links and computation, then its text. */
function ConceptView({ detail, actions, onOpen, runner }: { detail: Detail; actions: ReactNode; onOpen: (path: string) => void; runner?: ReactNode }) {
  const { summary, trust, freshness } = detail;
  const current = trust.events.filter((event) => event.current);
  const earlier = trust.events.filter((event) => !event.current);
  const path = summary.path;
  const canOpenFile = useCallback((target: string) => resolveTarget(target, path).kind === "bundle", [path]);
  const openLink = useCallback((target: string) => {
    const resolved = resolveTarget(target, path);
    if (resolved.kind === "bundle" && resolved.path !== path) onOpen(resolved.path);
  }, [path, onOpen]);
  return (
    <article className="space-y-4 p-5">
      <header className="space-y-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="rounded bg-white/5 px-1.5 py-px text-[10px] text-zinc-400">{summary.type}</span>
          <TrustBadge tier={summary.tier} local={summary.confirmedHere} />
          <StatusBadge status={summary.status.value} />
          <StaleBadge stale={detail.stale} title={freshness.malformed ? `复核日期写得不对（${freshness.raw}），当作已过期` : undefined} />
        </div>
        <h3 className="text-lg font-semibold text-zinc-100">{summary.title}</h3>
        {summary.description && <p className="text-sm text-zinc-300">{summary.description}</p>}
        {actions}
      </header>
      <section className="space-y-1.5 rounded-lg border border-white/10 p-3">
        <Row label="ID"><span className="font-mono">{conceptId(path)}</span></Row>
        {summary.resource && <Row label="描述的资源">{/^[a-z][a-z0-9+.-]*:/i.test(summary.resource) ? <a href={summary.resource} target="_blank" rel="noreferrer" className="break-all text-sky-300">{summary.resource}</a> : <span className="font-mono">{summary.resource}</span>}</Row>}
        {summary.tags.length > 0 && <Row label="标签">{summary.tags.join("、")}</Row>}
        <Row label="内容最后修改">{trust.generatedAt === undefined ? "（没有记录）" : `${formatWhen(trust.generatedAt)}${trust.generatedBy ? ` · ${trust.generatedBy}` : ""}`}</Row>
        <Row label="确认">
          {current.length ? current.map((event) => `${event.by}（${formatWhen(event.at)}${event.declaredHuman ? (event.confirmed ? "，本机确认" : "，文件声明") : ""}）`).join("；") : <span className="text-amber-200">最后一次修改之后没有确认</span>}
          {current.some((event) => event.declaredHuman && !event.human) && (
            <div className="text-amber-200">这个知识库只把在 CapyDesk 里确认的算作人工确认；文件里写的人工确认按机器确认算（可在“设置”里改）。</div>
          )}
          {earlier.length > 0 && <div className="text-zinc-500">修改之前的确认（不再算数）：{earlier.map((event) => `${event.by}（${formatWhen(event.at)}）`).join("；")}</div>}
        </Row>
        <Row label="复核日期">
          {freshness.malformed ? <span className="text-red-300">写得不对：{freshness.raw}（当作已过期）</span>
            : freshness.staleAfter === null ? "没有设置"
            : <span className={freshness.stale ? "text-red-200" : ""}>{formatWhen(freshness.staleAfter)}{freshness.stale ? "（已过期，需要重新核对）" : ""}</span>}
        </Row>
        {summary.status.value === "deprecated" && (
          <Row label="替代者">{detail.supersededBy ? refLabel(detail.supersededBy, onOpen) : "没有写明"}</Row>
        )}
      </section>
      {detail.sources.length > 0 && (
        <section className="space-y-1.5">
          <h4 className="text-xs font-medium text-zinc-400">来源</h4>
          <ul className="space-y-1.5">
            {detail.sources.map((source, index) => (
              <li key={index} className="rounded-lg border border-white/10 px-3 py-2 text-xs">
                <div className="flex flex-wrap items-center gap-1.5">
                  {source.id && <span className="rounded bg-white/5 px-1 font-mono text-[10px] text-zinc-400">[^{source.id}]</span>}
                  <span className="text-zinc-200">{source.title ?? source.resource}</span>
                </div>
                <div className="mt-0.5">{source.scope ? <span className="text-zinc-400">{source.resource}</span> : refLabel(source.ref, onOpen)}</div>
                <div className="mt-0.5 text-zinc-500">
                  {[source.author && `作者 ${source.author}`, source.usageCount !== undefined && `使用 ${source.usageCount} 次${source.usageWindow ? `（${formatWhen(source.usageWindow.from)}—${formatWhen(source.usageWindow.to)}）` : ""}`, source.lastModified && `最后修改 ${formatWhen(source.lastModified)}`].filter(Boolean).join(" · ")}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
      {detail.links.some((link) => link.ref.kind !== "url") && (
        <section className="space-y-1">
          <h4 className="text-xs font-medium text-zinc-400">链接到</h4>
          <ul className="space-y-0.5 text-xs">
            {detail.links.filter((link) => link.ref.kind !== "url").map((link) => (
              <li key={link.target} className="flex flex-wrap items-center gap-1.5"><span className="text-zinc-500">{link.text || link.target}</span> → {refLabel(link.ref, onOpen)}</li>
            ))}
          </ul>
        </section>
      )}
      {detail.backlinks.length > 0 && (
        <section className="space-y-1">
          <h4 className="text-xs font-medium text-zinc-400">被引用</h4>
          <ul className="flex flex-wrap gap-1.5 text-xs">
            {detail.backlinks.map((link) => (
              <li key={link.path}>
                <button type="button" onClick={() => onOpen(link.path)} className="rounded border border-white/10 px-1.5 py-0.5 text-sky-300 hover:bg-white/5">
                  {link.title} <span className="text-zinc-500">{link.type}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {detail.computation && (
        <section className="space-y-1 rounded-lg border border-violet-400/20 bg-violet-400/5 p-3 text-xs">
          <h4 className="font-medium text-violet-200">计算证明</h4>
          <Row label="运行环境">{detail.computation.runtime ?? <span className="text-amber-300">没有写 runtime</span>}</Row>
          <Row label="参数">{detail.computation.parameters.length ? detail.computation.parameters.map((parameter) => `${parameter.name}: ${parameter.type}${parameter.required ? "（必填）" : ""}`).join("、") : "无"}</Row>
          <Row label="计算">{detail.computation.location === "file" ? refLabel(detail.computation.file, onOpen) : detail.computation.location === "inline" ? "正文 Computation 一节的代码块" : <span className="text-amber-300">没有，无法证明</span>}</Row>
          <Row label="校验代码">{detail.computation.attester ? refLabel(detail.computation.attester, onOpen) : <span className="text-amber-300">没有，结果不能显示为“已证明”</span>}</Row>
          {detail.computation.runtime !== "sqlite" && <p className="text-amber-200">CapyDesk 只能运行 sqlite 的计算；这个计算 agent 只能读，不能运行。</p>}
          {runner}
        </section>
      )}
      {detail.findings.length > 0 && <FindingList findings={detail.findings} />}
      <section className="border-t border-white/10 pt-4 text-sm text-zinc-200">
        <Markdown text={detail.body} canOpenFile={canOpenFile} onOpenFile={openLink} />
      </section>
    </article>
  );
}

/** "确认无误" and the review date of a concept. */
function ConfirmActions({ knowledgeId, detail, identity, request }: {
  knowledgeId: string;
  detail: Detail;
  identity: string | null;
  request: AgentsConnection["request"];
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [review, setReview] = useState<string | null>(null);
  const path = detail.summary.path;
  const confirmed = detail.summary.tier === "human-reviewed" && detail.summary.confirmedHere;
  const run = async (task: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await task();
      setReview(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Button
        primary={!confirmed}
        disabled={busy || !identity}
        onClick={() => void run(() => request({ type: "kb_verify", knowledgeId, path }))}
      >
        <BadgeCheck className="size-3.5" /> {confirmed ? "再次确认" : "确认无误"}
      </Button>
      <Button disabled={busy} onClick={() => setReview(review === null ? (detail.freshness.raw?.slice(0, 10) ?? "") : null)}>
        <CalendarClock className="size-3.5" /> 复核日期
      </Button>
      {!identity && <span className="text-xs text-amber-200">先在知识库列表里设置你的 OKF 身份，才能确认。</span>}
      {review !== null && (
        <span className="inline-flex items-center gap-1.5">
          <input type="date" className={`${inputClass} w-40 py-1`} value={review} onChange={(e) => setReview(e.target.value)} />
          <Button primary disabled={busy || !review} onClick={() => void run(() => request({ type: "kb_set_review", knowledgeId, path, staleAfter: review }))}>保存</Button>
          {detail.freshness.raw && <Button disabled={busy} onClick={() => void run(() => request({ type: "kb_set_review", knowledgeId, path, staleAfter: null }))}>清除</Button>}
        </span>
      )}
      {error && <span className="text-xs text-red-300">{error}</span>}
    </>
  );
}

function FindingList({ findings, onOpen }: { findings: Finding[]; onOpen?: (path: string) => void }) {
  const tone = { error: "text-red-300", warning: "text-amber-200", info: "text-zinc-400" } as const;
  const label = { error: "错误", warning: "警告", info: "提示" } as const;
  return (
    <ul className="space-y-1 text-xs">
      {findings.map((finding, index) => (
        <li key={index} className="flex gap-2">
          <span className={`shrink-0 ${tone[finding.level]}`}>{label[finding.level]}</span>
          <span className="shrink-0 font-mono text-zinc-500">{finding.code}</span>
          <span className="min-w-0">
            {onOpen && finding.path !== "." ? (
              <button type="button" onClick={() => onOpen(finding.path)} className="mr-1 font-mono text-sky-300 hover:text-sky-200">
                {finding.path}{finding.line ? `:${finding.line}` : ""}
              </button>
            ) : null}
            <span className="text-zinc-300">{finding.message}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}

function ValidateView({ knowledgeId, request, onOpen, tick }: { knowledgeId: string; request: AgentsConnection["request"]; onOpen: (path: string) => void; tick: number }) {
  const [report, setReport] = useState<ValidationReport | { error: string } | null>(null);
  useEffect(() => {
    let cancelled = false;
    request<ValidationReport>({ type: "kb_validate", knowledgeId }).then((result) => !cancelled && setReport(result)).catch((err: Error) => !cancelled && setReport({ error: err.message }));
    return () => {
      cancelled = true;
    };
  }, [request, knowledgeId, tick]);
  if (!report) return <div className="flex justify-center p-8 text-zinc-500"><Loader2 className="size-5 animate-spin" /></div>;
  if ("error" in report) return <p className="p-4 text-sm text-red-300">{report.error}</p>;
  return (
    <div className="space-y-3 p-5">
      <h3 className="font-semibold text-zinc-100">校验</h3>
      <p className="text-sm text-zinc-300">
        检查了 {report.filesChecked} 个文件：{report.errors} 个错误、{report.warnings} 个警告、{report.info} 个提示。
        {report.errors === 0 ? "符合 OKF 规范。" : "有错误的文件读取方可能读不了。"}
      </p>
      <p className="text-xs text-zinc-500">编号和 OKF 官方校验工具（validate.py）一致。警告是写法不规范；提示只是需要知道的情况，例如已过期的概念。</p>
      {report.findings.length > 0 && <FindingList findings={report.findings} onOpen={onOpen} />}
    </div>
  );
}

function SourceEditor({ knowledgeId, path, request, onDone }: { knowledgeId: string; path: string; request: AgentsConnection["request"]; onDone: () => void }) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    request<{ text: string }>({ type: "kb_read_source", knowledgeId, path }).then((result) => setText(result.text)).catch((err: Error) => setError(err.message));
  }, [request, knowledgeId, path]);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await request({ type: "kb_write_file", knowledgeId, path, text: text ?? "" });
      onDone();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex h-full flex-col gap-3 p-4">
      <h3 className="font-mono text-sm text-zinc-200">{path}</h3>
      <p className="text-xs text-zinc-500">直接编辑整个文件，包括 frontmatter。保存前会检查 frontmatter 能不能读；这样保存不会自动更新作者和时间（generated）。</p>
      {text === null && !error ? <Loader2 className="size-5 animate-spin text-zinc-500" /> : (
        <textarea className={`${inputClass} min-h-96 flex-1 font-mono text-xs leading-relaxed`} value={text ?? ""} onChange={(e) => setText(e.target.value)} />
      )}
      {error && <p className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-200">{error}</p>}
      <div className="flex gap-2">
        <span className="ml-auto" />
        <Button onClick={onDone}>取消</Button>
        <Button primary disabled={busy || text === null} onClick={() => void save()}>{busy && <Loader2 className="size-3.5 animate-spin" />} 保存</Button>
      </div>
    </div>
  );
}

const KIND_LABELS: Record<VersionInfo["kind"], string> = { base: "初始版本", run: "agent 的一轮", user: "你的修改", undo: "撤销", restore: "恢复" };

function HistoryView({ knowledgeId, path, request, onDone }: { knowledgeId: string; path: string; request: AgentsConnection["request"]; onDone: () => void }) {
  const [versions, setVersions] = useState<VersionInfo[] | null>(null);
  const [preview, setPreview] = useState<FileContent | { path: string; error: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    request<{ versions: VersionInfo[] }>({ type: "kb_history", knowledgeId, path }).then((result) => setVersions(result.versions)).catch((err: Error) => setError(err.message));
  }, [request, knowledgeId, path]);
  const restore = async (commit: string) => {
    if (!window.confirm("把这个文件恢复到这个版本？当前内容会先存成一个版本，可以再恢复回来。")) return;
    try {
      await request({ type: "kb_restore", knowledgeId, path, commit });
      onDone();
    } catch (err) {
      setError((err as Error).message);
    }
  };
  const show = async (commit: string) => {
    try {
      setPreview(await request<FileContent>({ type: "kb_read_version", knowledgeId, path, commit }));
    } catch (err) {
      setPreview({ path, error: (err as Error).message });
    }
  };
  if (preview) return <div><div className="border-b border-white/10 p-3"><Button onClick={() => setPreview(null)}><ArrowLeft className="size-3.5" /> 返回版本列表</Button></div><FileView content={preview} onBack={() => setPreview(null)} /></div>;
  return (
    <div className="space-y-3 p-5">
      <div className="flex items-center gap-2">
        <h3 className="min-w-0 flex-1 truncate font-mono text-sm text-zinc-200">{path} 的版本</h3>
        <Button onClick={onDone}>返回</Button>
      </div>
      {error && <p className="text-xs text-red-300">{error}</p>}
      {versions === null ? <Loader2 className="size-5 animate-spin text-zinc-500" /> : versions.length === 0 ? <p className="text-sm text-zinc-500">还没有版本记录（服务器上需要 git）。</p> : (
        <ul className="space-y-1.5">
          {versions.map((version) => (
            <li key={version.commit} className="rounded-lg border border-white/10 px-3 py-2 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-zinc-200">{version.author}</span>
                <span className="text-zinc-500">{KIND_LABELS[version.kind]} · {formatAge(version.at)}</span>
                <span className="font-mono text-[10px] text-zinc-600">{version.commit.slice(0, 8)}</span>
                <span className="ml-auto" />
                <button type="button" onClick={() => void show(version.commit)} className="text-sky-300 hover:text-sky-200">查看</button>
                <button type="button" onClick={() => void restore(version.commit)} className="text-sky-300 hover:text-sky-200">恢复</button>
              </div>
              <div className="mt-0.5 truncate text-zinc-400" title={version.message}>{version.message}</div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function UploadView({ knowledgeId, folder, request, onOpen }: { knowledgeId: string; folder: string; request: AgentsConnection["request"]; onOpen: (path: string) => void }) {
  const files = useRef<HTMLInputElement>(null);
  const zip = useRef<HTMLInputElement>(null);
  const [asReference, setAsReference] = useState(true);
  const [overwrite, setOverwrite] = useState(false);
  const [log, setLog] = useState<{ name: string; result?: { written: string[]; references: string[]; notes: string[] }; error?: string; busy?: boolean }[]>([]);
  const update = (index: number, patch: Partial<(typeof log)[number]>) => setLog((items) => items.map((item, i) => (i === index ? { ...item, ...patch } : item)));

  const upload = async (list: File[]) => {
    const start = log.length;
    setLog((items) => [...items, ...list.map((file) => ({ name: file.name, busy: true }))]);
    for (const [offset, file] of list.entries()) {
      const index = start + offset;
      try {
        if (file.size > KNOWLEDGE_LIMITS.upload) throw new Error("文件太大（最多 25 MiB）。");
        const data = toBase64(await file.arrayBuffer());
        const result = await request<{ written: string[]; references: string[]; notes: string[] }>({ type: "kb_upload", knowledgeId, path: folder, name: file.name, data, asReference });
        update(index, { result, busy: false });
      } catch (err) {
        update(index, { error: (err as Error).message, busy: false });
      }
    }
  };

  const importZip = async (file: File) => {
    const index = log.length;
    setLog((items) => [...items, { name: file.name, busy: true }]);
    try {
      if (file.size > KNOWLEDGE_LIMITS.zipUpload) throw new Error("压缩包太大（最多 25 MiB）。");
      const data = toBase64(await file.arrayBuffer());
      const result = await request<{ written: number }>({ type: "import_knowledge", filename: file.name, data, into: knowledgeId, overwrite });
      update(index, { result: { written: [`${result.written} 个文件`], references: [], notes: [] }, busy: false });
    } catch (err) {
      update(index, { error: (err as Error).message, busy: false });
    }
  };

  return (
    <div className="space-y-4 p-5 text-sm">
      <h3 className="font-semibold text-zinc-100">上传到 {folder ? `${folder}/` : "根目录"}</h3>
      <ul className="list-disc space-y-1 pl-5 text-xs leading-relaxed text-zinc-400">
        <li>带 frontmatter 和 type 的 Markdown 就是概念，原样保存。</li>
        <li>Word、PowerPoint、Excel、PDF：原件存进 <code>files/</code>，同时转出文字，生成一篇“参考资料”（Reference，草稿状态），来源指向原件。在根目录上传时放进 <code>references/</code>。</li>
        <li>图片和其他文件原样保存，可以在正文里引用。重名的文件会自动改名。</li>
      </ul>
      <label className="flex cursor-pointer items-start gap-2 text-xs text-zinc-300">
        <input type="checkbox" className="mt-0.5 accent-sky-500" checked={asReference} onChange={(e) => setAsReference(e.target.checked)} />
        <span>没有 frontmatter 的 Markdown 和文本文件也作为参考资料导入（否则原样保存为普通文件）</span>
      </label>
      <input ref={files} type="file" multiple className="hidden" onChange={(e) => {
        const list = [...(e.target.files ?? [])];
        e.target.value = "";
        if (list.length) void upload(list);
      }} />
      <Button primary onClick={() => files.current?.click()}><Upload className="size-3.5" /> 选择文件</Button>
      <div className="space-y-2 border-t border-white/10 pt-4">
        <div className="text-xs text-zinc-400">合并一个 OKF 知识库压缩包（.zip）到这个库：</div>
        <label className="flex cursor-pointer items-center gap-2 text-xs text-zinc-300">
          <input type="checkbox" className="accent-sky-500" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} /> 覆盖同名文件
        </label>
        <input ref={zip} type="file" accept=".zip,application/zip" className="hidden" onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void importZip(file);
        }} />
        <Button onClick={() => zip.current?.click()}><Upload className="size-3.5" /> 选择压缩包</Button>
      </div>
      {log.length > 0 && (
        <ul className="space-y-1.5 border-t border-white/10 pt-4 text-xs">
          {log.map((item, index) => (
            <li key={index} className="rounded-lg border border-white/10 px-3 py-2">
              <div className="flex items-center gap-2">
                {item.busy && <Loader2 className="size-3.5 animate-spin text-zinc-400" />}
                <span className="text-zinc-200">{item.name}</span>
                {item.error && <span className="text-red-300">{item.error}</span>}
              </div>
              {item.result && (
                <div className="mt-1 space-y-0.5 text-zinc-400">
                  {item.result.written.map((written) => (
                    <div key={written}>
                      {item.result!.references.includes(written) ? "参考资料：" : "已保存："}
                      {written.includes("/") || written.includes(".") ? <button type="button" onClick={() => onOpen(written)} className="font-mono text-sky-300 hover:text-sky-200">{written}</button> : written}
                    </div>
                  ))}
                  {item.result.notes.map((note) => <div key={note} className="text-amber-200">{note}</div>)}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function SettingsView({ base, request }: { base: KnowledgeSummary; request: AgentsConnection["request"] }) {
  const [name, setName] = useState(base.name);
  const [description, setDescription] = useState(base.description ?? "");
  const [license, setLicense] = useState(base.license ?? "");
  const [autoIndex, setAutoIndex] = useState(base.settings.autoIndex);
  const [autoLog, setAutoLog] = useState(base.settings.autoLog);
  const [trustDeclared, setTrustDeclared] = useState(base.settings.trustDeclared);
  const [keepDays, setKeepDays] = useState(base.settings.keepDays ?? KEEP_DAYS.default);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ error?: string; ok?: string } | null>(null);
  const save = async () => {
    setBusy(true);
    setMessage(null);
    try {
      await request<KnowledgeInfo>({
        type: "update_knowledge",
        knowledgeId: base.id,
        ...(name !== base.name ? { name } : {}),
        ...(description !== (base.description ?? "") ? { description } : {}),
        ...(license !== (base.license ?? "") ? { license } : {}),
        settings: { autoIndex, autoLog, keepDays, trustDeclared },
      });
      setMessage({ ok: "已保存。" });
    } catch (err) {
      setMessage({ error: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-4 p-5 text-sm">
      <h3 className="font-semibold text-zinc-100">设置</h3>
      <Field label="名称"><input className={inputClass} value={name} maxLength={KNOWLEDGE_LIMITS.name} onChange={(e) => setName(e.target.value)} /></Field>
      <Field label="说明" hint="写清楚这个知识库管什么、什么时候用。agent 只看到名称和这句说明，靠它决定要不要加载。保存在根目录 index.md 的 frontmatter 里。">
        <textarea className={`${inputClass} min-h-16`} value={description} maxLength={KNOWLEDGE_LIMITS.description} onChange={(e) => setDescription(e.target.value)} />
      </Field>
      <Field label="许可证（可选）" hint="SPDX 写法，例如 CC-BY-4.0；或库里许可证文件的路径。">
        <input className={inputClass} value={license} onChange={(e) => setLicense(e.target.value)} />
      </Field>
      <label className="flex cursor-pointer items-start gap-2">
        <input type="checkbox" className="mt-0.5 accent-sky-500" checked={autoIndex} onChange={(e) => setAutoIndex(e.target.checked)} />
        <span><span className="block text-zinc-200">自动维护目录（index.md）</span><span className="block text-xs text-zinc-500">每次修改后重新生成各文件夹的 index.md。手写过目录的库（例如导入的）最好关掉。</span></span>
      </label>
      <label className="flex cursor-pointer items-start gap-2">
        <input type="checkbox" className="mt-0.5 accent-sky-500" checked={autoLog} onChange={(e) => setAutoLog(e.target.checked)} />
        <span><span className="block text-zinc-200">记录修改日志（log.md）</span><span className="block text-xs text-zinc-500">在这里做的新建、修改、上传、删除按日期记进根目录的 log.md。</span></span>
      </label>
      <label className="flex cursor-pointer items-start gap-2">
        <input type="checkbox" className="mt-0.5 accent-sky-500" checked={trustDeclared} onChange={(e) => setTrustDeclared(e.target.checked)} />
        <span>
          <span className="block text-zinc-200">文件里写的人工确认也算数</span>
          <span className="block text-xs text-zinc-500">
            OKF 的确认只是文件里的一行字，谁都能写。关闭时（新建的知识库默认关闭），只有在这里点“确认无误”、而且之后内容没有改动的，才算人工确认；
            文件里写的按机器确认算。导入别人维护的知识库、相信他们的评审流程时可以打开。
          </span>
        </span>
      </label>
      <Field label="版本保留">
        <select className={inputClass} value={keepDays} onChange={(e) => setKeepDays(Number(e.target.value))}>
          {KEEP_DAYS.choices.map((days) => <option key={days} value={days}>{days ? `${days} 天` : "一直保留"}</option>)}
        </select>
      </Field>
      {message?.error && <p className="text-xs text-red-300">{message.error}</p>}
      {message?.ok && <p className="text-xs text-emerald-300">{message.ok}</p>}
      <div className="flex justify-end"><Button primary disabled={busy || !name.trim()} onClick={() => void save()}>{busy && <Loader2 className="size-3.5 animate-spin" />} 保存</Button></div>
      <p className="text-xs text-zinc-500">占用：{base.historySize !== null ? `版本记录 ${formatSize(base.historySize)}` : "没有版本记录"} · {base.counts.files} 个文件</p>
    </div>
  );
}
