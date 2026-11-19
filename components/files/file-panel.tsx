"use client";

import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  File as FileIcon,
  Folder,
  FolderOpen,
  FolderPlus,
  Loader2,
  Lock,
  Pencil,
  Pin,
  RefreshCw,
  Trash2,
  Upload,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState, type DragEvent, type ReactNode } from "react";

import { AgentAvatar } from "@/components/agents/agent-avatar";
import { Markdown } from "@/components/chat/markdown";
import type { AgentsConnection } from "@/components/use-agents";
import type { AgentSummary } from "@/lib/agent/protocol";
import type { ChangeActor } from "@/lib/workspace/activity";
import type { DirListing, FileContent, FileEntry } from "@/lib/workspace/files";
import { NOTES_FILE, WORKSPACE_LIMITS, type WorkspaceAccess } from "@/lib/workspace/workspace-config";

/** A workspace as the panel offers it: the access is the selected agent's (or group's). */
export interface PanelWorkspace {
  id: string;
  name: string;
  access: WorkspaceAccess;
  primary?: boolean;
}

/** Extra details the panel shows next to an entry (e.g. who changed it last). */
export type EntryDecoration = (workspaceId: string, path: string, entry: FileEntry) => ReactNode;

type Listing = { entries: FileEntry[]; truncated: boolean } | { error: string } | "loading";

const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);
const parentOf = (target: string) => target.split("/").slice(0, -1).join("/");

function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function formatAge(at: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return "刚刚";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`;
  return new Date(at).toLocaleDateString();
}

/**
 * The "文件" tab: the workspaces an agent (or a group) uses. Browse a tree,
 * view text, Markdown and images, upload by dragging files in, create
 * folders, rename and delete (into the workspace's trash).
 */
export function FilePanel({
  workspaces,
  request,
  decorate,
  toolbar,
  onShowChat,
  agents = [],
  ticks = {},
}: {
  workspaces: PanelWorkspace[];
  request: AgentsConnection["request"];
  decorate?: EntryDecoration;
  /** To show who changed a file last. */
  agents?: AgentSummary[];
  /** Changes per workspace (from the server): the panel refreshes when its workspace's count moves. */
  ticks?: Record<string, number>;
  /** Extra buttons in the panel's header (e.g. file history). */
  toolbar?: (workspaceId: string, selected: string | null) => ReactNode;
  onShowChat?: () => void;
}) {
  const [current, setCurrent] = useState<string | null>(workspaces[0]?.id ?? null);
  const workspace = workspaces.find((item) => item.id === current) ?? workspaces[0];
  const workspaceId = workspace?.id;
  const [listings, setListings] = useState<Map<string, Listing>>(new Map());
  const [expanded, setExpanded] = useState<Set<string>>(new Set([""]));
  /** The selected entry: a folder is where uploads and new folders go; a file is shown. */
  const [selected, setSelected] = useState<{ path: string; type: FileEntry["type"] } | null>(null);
  const [content, setContent] = useState<FileContent | { path: string; error: string } | "loading" | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ error?: string; notice?: string } | null>(null);
  const [renaming, setRenaming] = useState<{ path: string; name: string } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const generation = useRef(0);

  const load = useCallback(async (dir: string) => {
    if (!workspaceId) return;
    const mine = generation.current;
    setListings((previous) => new Map(previous).set(dir, previous.get(dir) ?? "loading"));
    try {
      const listing = await request<DirListing>({ type: "list_dir", workspaceId, path: dir });
      if (generation.current !== mine) return;
      setListings((previous) => new Map(previous).set(dir, { entries: listing.entries, truncated: listing.truncated }));
    } catch (error) {
      if (generation.current !== mine) return;
      setListings((previous) => new Map(previous).set(dir, { error: (error as Error).message }));
    }
  }, [request, workspaceId]);

  // A different workspace: start over at its root.
  useEffect(() => {
    generation.current++;
    setListings(new Map());
    setExpanded(new Set([""]));
    setSelected(null);
    setContent(null);
    setMessage(null);
    if (workspaceId) void load("");
  }, [workspaceId, load]);

  const open = useCallback(async (target: string) => {
    if (!workspaceId) return;
    const mine = generation.current;
    setContent("loading");
    try {
      const file = await request<FileContent>({ type: "read_file", workspaceId, path: target });
      if (generation.current === mine) setContent(file);
    } catch (error) {
      if (generation.current === mine) setContent({ path: target, error: (error as Error).message });
    }
  }, [request, workspaceId]);

  const refresh = () => {
    for (const dir of expanded) void load(dir);
    if (selected?.type === "file") void open(selected.path);
  };

  // Someone changed files in this workspace: refresh what is shown (once things calm down).
  const tick = workspaceId ? ticks[workspaceId] ?? 0 : 0;
  const latest = useRef({ refresh });
  latest.current.refresh = refresh;
  useEffect(() => {
    if (!tick) return;
    const timer = setTimeout(() => latest.current.refresh(), 400);
    return () => clearTimeout(timer);
  }, [tick]);

  const run = async (task: () => Promise<string | void>, reload: string[]) => {
    setBusy(true);
    setMessage(null);
    try {
      const notice = await task();
      if (notice) setMessage({ notice });
    } catch (error) {
      setMessage({ error: (error as Error).message });
    } finally {
      setBusy(false);
      for (const dir of new Set(reload)) void load(dir);
    }
  };

  /** Where uploads and new folders go: the selected folder, or the selected file's folder. */
  const targetDir = selected ? (selected.type === "dir" ? selected.path : parentOf(selected.path)) : "";

  const upload = (files: FileList | File[], dir = targetDir) => {
    if (!workspaceId) return;
    const list = [...files];
    void run(async () => {
      for (const file of list) {
        if (file.size > WORKSPACE_LIMITS.upload) throw new Error(`${file.name} 太大（单个文件最多 25 MiB）。`);
        const data = toBase64(await file.arrayBuffer());
        try {
          await request({ type: "upload_file", workspaceId, path: dir, name: file.name, data });
        } catch (error) {
          if (!/已有同名文件/.test((error as Error).message) || !window.confirm(`${file.name} 已存在，要覆盖吗？`)) throw error;
          await request({ type: "upload_file", workspaceId, path: dir, name: file.name, data, overwrite: true });
        }
      }
      setExpanded((previous) => new Set(previous).add(dir));
      return `已上传 ${list.length} 个文件。`;
    }, [dir]);
  };

  const makeFolder = () => {
    if (!workspaceId) return;
    const name = window.prompt("新文件夹的名称");
    if (!name) return;
    const dir = targetDir;
    void run(async () => {
      await request({ type: "make_dir", workspaceId, path: dir, name });
      setExpanded((previous) => new Set(previous).add(dir));
    }, [dir]);
  };

  const rename = (from: string, name: string) => {
    if (!workspaceId) return;
    const to = join(parentOf(from), name);
    setRenaming(null);
    if (to === from) return;
    void run(async () => {
      await request({ type: "move_path", workspaceId, from, to });
      if (selected?.path === from) setSelected(null);
    }, [parentOf(from)]);
  };

  const remove = (target: string) => {
    if (!workspaceId) return;
    setConfirmDelete(null);
    void run(async () => {
      await request({ type: "delete_path", workspaceId, path: target });
      if (selected && (selected.path === target || selected.path.startsWith(`${target}/`))) {
        setSelected(null);
        setContent(null);
      }
      return "已移到工作区的回收站。";
    }, [parentOf(target)]);
  };

  const onDrop = (event: DragEvent, dir: string) => {
    event.preventDefault();
    event.stopPropagation();
    setDragging(false);
    if (event.dataTransfer.files.length) upload(event.dataTransfer.files, dir);
  };

  if (!workspace) {
    return <div className="flex h-full items-center justify-center p-6 text-sm text-zinc-500">没有可用的工作区。</div>;
  }

  const renderDir = (dir: string, depth: number): ReactNode => {
    const listing = listings.get(dir);
    if (!listing || listing === "loading") {
      return <div className="flex items-center gap-1.5 py-1 text-xs text-zinc-500" style={{ paddingLeft: depth * 14 + 8 }}><Loader2 className="size-3 animate-spin" /> 读取中…</div>;
    }
    if ("error" in listing) {
      return <div className="py-1 text-xs text-red-300" style={{ paddingLeft: depth * 14 + 8 }}>{listing.error}</div>;
    }
    if (!listing.entries.length) {
      return <div className="py-1 text-xs text-zinc-600" style={{ paddingLeft: depth * 14 + 8 }}>（空）</div>;
    }
    return (
      <>
        {listing.entries.map((entry) => {
          const entryPath = join(dir, entry.name);
          const isDir = entry.type === "dir";
          const isOpen = expanded.has(entryPath);
          const active = selected?.path === entryPath;
          const pinned = !dir && entry.name === NOTES_FILE;
          return (
            <div key={entryPath}>
              <div
                className={`group flex items-center gap-1.5 rounded px-1 py-1 text-sm ${active ? "bg-sky-500/15" : "hover:bg-white/5"}`}
                style={{ paddingLeft: depth * 14 + 4 }}
                onDragOver={isDir ? (event) => event.preventDefault() : undefined}
                onDrop={isDir ? (event) => onDrop(event, entryPath) : undefined}
              >
                <button
                  type="button"
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                  onClick={() => {
                    setSelected({ path: entryPath, type: entry.type });
                    if (isDir) {
                      setExpanded((previous) => {
                        const next = new Set(previous);
                        if (next.has(entryPath)) next.delete(entryPath);
                        else next.add(entryPath);
                        return next;
                      });
                      if (!isOpen) void load(entryPath);
                    } else {
                      void open(entryPath);
                    }
                  }}
                >
                  {isDir ? (
                    <>
                      {isOpen ? <ChevronDown className="size-3 shrink-0 text-zinc-500" /> : <ChevronRight className="size-3 shrink-0 text-zinc-500" />}
                      {isOpen ? <FolderOpen className="size-4 shrink-0 text-sky-300" /> : <Folder className="size-4 shrink-0 text-sky-300" />}
                    </>
                  ) : (
                    <>
                      <span className="size-3 shrink-0" />
                      {pinned ? <Pin className="size-4 shrink-0 text-amber-300" /> : <FileIcon className="size-4 shrink-0 text-zinc-400" />}
                    </>
                  )}
                  {renaming?.path === entryPath ? (
                    <input
                      autoFocus
                      className="min-w-0 flex-1 rounded border border-sky-500 bg-zinc-950 px-1 text-sm text-zinc-100 outline-none"
                      value={renaming.name}
                      onClick={(event) => event.stopPropagation()}
                      onChange={(event) => setRenaming({ path: entryPath, name: event.target.value })}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") rename(entryPath, renaming.name.trim());
                        if (event.key === "Escape") setRenaming(null);
                      }}
                      onBlur={() => setRenaming(null)}
                    />
                  ) : (
                    <span className={`truncate ${pinned ? "font-medium text-amber-100" : "text-zinc-200"}`}>{entry.name}</span>
                  )}
                </button>
                {decorate?.(workspace.id, entryPath, entry)}
                {entry.change && <ChangedBy change={entry.change} agents={agents} />}
                {entry.type === "file" && <span className="shrink-0 text-[11px] text-zinc-600 max-sm:hidden">{formatSize(entry.size)}</span>}
                <span className="flex shrink-0 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100">
                  <RowButton label="重命名" onClick={() => setRenaming({ path: entryPath, name: entry.name })}><Pencil className="size-3" /></RowButton>
                  {confirmDelete === entryPath ? (
                    <RowButton label="确认删除" danger onClick={() => remove(entryPath)}>确认</RowButton>
                  ) : (
                    <RowButton label="删除" onClick={() => setConfirmDelete(entryPath)}><Trash2 className="size-3" /></RowButton>
                  )}
                </span>
              </div>
              {isDir && isOpen && renderDir(entryPath, depth + 1)}
            </div>
          );
        })}
        {listing.truncated && <div className="py-1 text-xs text-zinc-600" style={{ paddingLeft: depth * 14 + 8 }}>只显示前 2000 项。</div>}
      </>
    );
  };

  const viewing = content !== null;

  return (
    <div
      className={`flex h-full min-h-0 flex-col bg-zinc-950 text-zinc-100 ${dragging ? "ring-2 ring-inset ring-sky-500/60" : ""}`}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(event) => {
        if (event.currentTarget === event.target) setDragging(false);
      }}
      onDrop={(event) => onDrop(event, targetDir)}
    >
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-white/10 px-3 py-2">
        <select
          aria-label="工作区"
          className="min-w-0 max-w-[60%] rounded-md border border-white/10 bg-zinc-900 px-2 py-1 text-sm text-zinc-100"
          value={workspace.id}
          onChange={(event) => setCurrent(event.target.value)}
        >
          {workspaces.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}{item.primary ? "（工作目录）" : ""}
            </option>
          ))}
        </select>
        <span className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] ${workspace.access === "write" ? "bg-emerald-500/15 text-emerald-200" : "bg-zinc-700/40 text-zinc-300"}`}>
          {workspace.access === "write" ? "可写" : <><Lock className="size-3" /> 只读</>}
        </span>
        <span className="ml-auto flex items-center gap-1">
          {toolbar?.(workspace.id, selected?.type === "file" ? selected.path : null)}
          <RowButton label="上传文件" onClick={() => fileInput.current?.click()} disabled={busy}><Upload className="size-4" /></RowButton>
          <RowButton label="新建文件夹" onClick={makeFolder} disabled={busy}><FolderPlus className="size-4" /></RowButton>
          <RowButton label="刷新" onClick={refresh} disabled={busy}><RefreshCw className={`size-4 ${busy ? "animate-spin" : ""}`} /></RowButton>
          {onShowChat && <RowButton label="聊天" onClick={onShowChat} className="md:hidden"><ArrowLeft className="size-4" /></RowButton>}
        </span>
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          onChange={(event) => {
            if (event.target.files?.length) upload(event.target.files);
            event.target.value = "";
          }}
        />
      </div>
      {message && (
        <div className={`shrink-0 border-b border-white/10 px-3 py-1.5 text-xs ${message.error ? "text-red-300" : "text-emerald-300"}`}>
          {message.error ?? message.notice}
        </div>
      )}
      <div className="flex min-h-0 flex-1">
        <div className={`min-h-0 overflow-y-auto p-2 md:w-80 md:shrink-0 md:border-r md:border-white/10 ${viewing ? "max-md:hidden" : "w-full"}`}>
          <div className="mb-1 px-1 text-[11px] text-zinc-500">
            {selected?.type === "dir" ? `新文件会放进 ${selected.path}/` : "拖动文件到这里即可上传"}
          </div>
          {renderDir("", 0)}
        </div>
        <div className={`min-h-0 min-w-0 flex-1 overflow-auto ${viewing ? "" : "max-md:hidden"}`}>
          <FileView content={content} onBack={() => setContent(null)} />
        </div>
      </div>
    </div>
  );
}

/** Who changed an entry last, and when: an avatar and a short age. */
function ChangedBy({ change, agents }: { change: { by: ChangeActor; at: number; tool: string }; agents: AgentSummary[] }) {
  const { by } = change;
  const agent = by.kind === "agent" ? agents.find((item) => item.id === by.id) : undefined;
  const name = by.kind === "user" ? "你" : `${by.name}${by.group ? ` · 群「${by.group}」` : ""}`;
  return (
    <span className="flex shrink-0 items-center gap-1 text-[11px] text-zinc-500" title={`${name} ${formatAge(change.at)}（${change.tool}）`}>
      {by.kind === "user" ? (
        <span className="inline-flex size-4 items-center justify-center rounded-full bg-zinc-700 text-[9px] text-zinc-200">你</span>
      ) : (
        <AgentAvatar name={by.name} avatar={agent?.avatar ?? { color: "#71717a" }} size="sm" className="!size-4 text-[9px]" />
      )}
      <span className="max-sm:hidden">{formatAge(change.at)}</span>
    </span>
  );
}

function RowButton({ label, onClick, children, danger, disabled, className = "" }: {
  label: string;
  onClick: () => void;
  children: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
      className={`inline-flex h-7 min-w-7 items-center justify-center rounded px-1 text-xs disabled:opacity-40 ${
        danger ? "text-red-200 hover:bg-red-500/15" : "text-zinc-400 hover:bg-white/10 hover:text-white"
      } ${className}`}
    >
      {children}
    </button>
  );
}

function FileView({ content, onBack }: { content: FileContent | { path: string; error: string } | "loading" | null; onBack: () => void }) {
  if (content === null) {
    return <div className="flex h-full items-center justify-center p-6 text-sm text-zinc-600 max-md:hidden">选择一个文件查看内容。</div>;
  }
  if (content === "loading") {
    return <div className="flex h-full items-center justify-center text-zinc-500"><Loader2 className="size-5 animate-spin" /></div>;
  }
  const header = (
    <div className="sticky top-0 z-10 flex items-center gap-2 border-b border-white/10 bg-zinc-950/95 px-3 py-2 text-xs text-zinc-400">
      <button type="button" onClick={onBack} className="md:hidden" aria-label="返回文件列表"><ArrowLeft className="size-4" /></button>
      <span className="truncate font-mono">{content.path}</span>
      {"size" in content && <span className="ml-auto shrink-0">{formatSize(content.size)}</span>}
    </div>
  );
  if ("error" in content) return <>{header}<p className="p-4 text-sm text-red-300">{content.error}</p></>;
  if (content.kind === "image") {
    return (
      <>
        {header}
        {/* eslint-disable-next-line @next/next/no-img-element -- inline data URL */}
        <img src={`data:${content.mimeType};base64,${content.data}`} alt={content.path} className="m-4 max-w-[calc(100%-2rem)] rounded border border-white/10" />
      </>
    );
  }
  if (content.kind === "binary") return <>{header}<p className="p-4 text-sm text-zinc-500">这个文件不是文本，无法预览。</p></>;
  return (
    <>
      {header}
      {content.path.toLowerCase().endsWith(".md") ? (
        <div className="p-4 text-sm text-zinc-200"><Markdown text={content.text} /></div>
      ) : (
        <pre className="whitespace-pre-wrap break-words p-4 font-mono text-xs leading-relaxed text-zinc-200">{content.text}</pre>
      )}
      {content.truncated && <p className="px-4 pb-4 text-xs text-zinc-500">文件较大，只显示了前 1 MB。</p>}
    </>
  );
}
