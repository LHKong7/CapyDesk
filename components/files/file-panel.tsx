"use client";

import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Download,
  EllipsisVertical,
  Folder,
  FolderOpen,
  FolderPlus,
  History,
  Loader2,
  Lock,
  Pencil,
  Pin,
  RefreshCw,
  Trash2,
  Upload,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react";

import { AgentAvatar } from "@/components/agents/agent-avatar";
import { fileIcon, formatSize, toBase64 } from "@/components/chat/attachments";
import { Markdown } from "@/components/chat/markdown";
import { formatAge, LaterChanges } from "@/components/files/later-changes";
import { Popover } from "@/components/popover";
import type { AgentsConnection } from "@/components/use-agents";
import type { AgentSummary, LaterChange } from "@/lib/agent/protocol";
import type { ChangeActor } from "@/lib/workspace/activity";
import type { DirListing, FileContent, FileEntry } from "@/lib/workspace/files";
import { NOTES_FILE, WORKSPACE_LIMITS, type WorkspaceAccess } from "@/lib/workspace/workspace-config";

/** A workspace as the panel offers it: the access is the selected agent's (or group's). */
export interface PanelWorkspace {
  id: string;
  name: string;
  access: WorkspaceAccess;
  primary?: boolean;
  /** It keeps version snapshots (and git is on the server). */
  snapshots?: boolean;
}

/** Extra details the panel shows next to an entry (e.g. who changed it last). */
export type EntryDecoration = (workspaceId: string, path: string, entry: FileEntry) => ReactNode;

type Listing = { entries: FileEntry[]; truncated: boolean; hidden?: number } | { error: string } | "loading";

const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);
const parentOf = (target: string) => target.split("/").slice(0, -1).join("/");

export function fromBase64(data: string): Uint8Array<ArrayBuffer> {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Save a workspace file through the browser. */
async function saveFile(request: AgentsConnection["request"], workspaceId: string, file: string) {
  const { name, mimeType, data } = await request<{ name: string; mimeType: string; data: string }>({ type: "download_file", workspaceId, path: file });
  const url = URL.createObjectURL(new Blob([fromBase64(data)], { type: mimeType }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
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
  agents = [],
  ticks = {},
  reveal,
  onRevealed,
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
  /** A file to show (e.g. named in a group message): its workspace is opened, its folders unfolded. */
  reveal?: { workspaceId: string; path: string } | null;
  /** The file in `reveal` is shown (or can't be: not one of these workspaces). */
  onRevealed?: () => void;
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
  /** The versions view: the workspace's versions, or one file's. */
  const [versions, setVersions] = useState<{ path: string | null } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const generation = useRef(0);

  const load = useCallback(async (dir: string) => {
    if (!workspaceId) return;
    const mine = generation.current;
    setListings((previous) => new Map(previous).set(dir, previous.get(dir) ?? "loading"));
    try {
      const listing = await request<DirListing>({ type: "list_dir", workspaceId, path: dir });
      if (generation.current !== mine) return;
      setListings((previous) => new Map(previous).set(dir, { entries: listing.entries, truncated: listing.truncated, hidden: listing.hidden }));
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
    setVersions(null);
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

  // A file named elsewhere: switch to its workspace first; once there, unfold its folders and show it.
  useEffect(() => {
    if (!reveal) return;
    if (reveal.workspaceId !== workspaceId) {
      if (workspaces.some((item) => item.id === reveal.workspaceId)) setCurrent(reveal.workspaceId);
      else onRevealed?.();
      return;
    }
    const parts = reveal.path.split("/").filter(Boolean);
    const folders = parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join("/"));
    setExpanded((previous) => new Set([...previous, "", ...folders]));
    for (const dir of folders) void load(dir);
    setVersions(null);
    setSelected({ path: parts.join("/"), type: "file" });
    void open(parts.join("/"));
    onRevealed?.();
  }, [reveal, workspaceId, workspaces, load, open, onRevealed]);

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

  const download = (target: string) => {
    if (workspaceId) void run(() => saveFile(request, workspaceId, target), []);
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
      return <div className="py-1 text-xs text-zinc-600" style={{ paddingLeft: depth * 14 + 8 }}>（空{listing.hidden ? `，已隐藏 ${listing.hidden} 个配置或密钥文件` : ""}）</div>;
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
                className={`group flex items-center gap-1.5 rounded px-1 py-1 text-sm pointer-coarse:min-h-11 ${active ? "bg-sky-500/15" : "hover:bg-white/5"}`}
                style={{ paddingLeft: depth * 14 + 4 }}
                onDragOver={isDir ? (event) => event.preventDefault() : undefined}
                onDrop={isDir ? (event) => onDrop(event, entryPath) : undefined}
              >
                <button
                  type="button"
                  className="flex min-w-0 flex-1 items-center gap-1.5 self-stretch text-left"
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
                      {pinned ? <Pin className="size-4 shrink-0 text-amber-300" /> : fileIcon(entry.name)}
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
                <span className="flex shrink-0 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 pointer-coarse:hidden">
                  {entry.type === "file" && (
                    <RowButton label="下载" onClick={() => download(entryPath)}><Download className="size-3" /></RowButton>
                  )}
                  <RowButton label="重命名" onClick={() => setRenaming({ path: entryPath, name: entry.name })}><Pencil className="size-3" /></RowButton>
                  {confirmDelete === entryPath ? (
                    <RowButton label="确认删除" danger onClick={() => remove(entryPath)}>确认</RowButton>
                  ) : (
                    <RowButton label="删除" onClick={() => setConfirmDelete(entryPath)}><Trash2 className="size-3" /></RowButton>
                  )}
                </span>
                <EntryMenu
                  name={entry.name}
                  onDownload={entry.type === "file" ? () => download(entryPath) : undefined}
                  onRename={() => setRenaming({ path: entryPath, name: entry.name })}
                  onDelete={() => remove(entryPath)}
                />
              </div>
              {isDir && isOpen && renderDir(entryPath, depth + 1)}
            </div>
          );
        })}
        {listing.truncated && <div className="py-1 text-xs text-zinc-600" style={{ paddingLeft: depth * 14 + 8 }}>只显示前 2000 项。</div>}
        {listing.hidden ? (
          <div className="py-1 text-[11px] text-zinc-600" style={{ paddingLeft: depth * 14 + 8 }} title="以点开头的文件和存放密钥的文件夹（.ssh、.aws 等）不在文件面板里显示">
            已隐藏 {listing.hidden} 个配置或密钥文件
          </div>
        ) : null}
      </>
    );
  };

  const viewing = content !== null || versions !== null;

  return (
    <div
      className={`@container/files flex h-full min-h-0 flex-col bg-zinc-950 text-zinc-100 ${dragging ? "ring-2 ring-inset ring-sky-500/60" : ""}`}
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
          className="min-w-0 max-w-[60%] rounded-md border phone:max-w-none phone:flex-1 phone:basis-24 border-white/10 bg-zinc-900 px-2 py-1 text-sm text-zinc-100"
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
        <span className="ml-auto flex items-center gap-1 phone:gap-0">
          {toolbar?.(workspace.id, selected?.type === "file" ? selected.path : null)}
          {workspace.snapshots && (
            <RowButton
              label={selected?.type === "file" ? `${selected.path} 的历史版本` : "版本：每一轮的修改"}
              onClick={() => setVersions({ path: selected?.type === "file" ? selected.path : null })}
            >
              <History className="size-4" />
            </RowButton>
          )}
          <RowButton label="上传文件" onClick={() => fileInput.current?.click()} disabled={busy}><Upload className="size-4" /></RowButton>
          <RowButton label="新建文件夹" onClick={makeFolder} disabled={busy}><FolderPlus className="size-4" /></RowButton>
          <RowButton label="刷新" onClick={refresh} disabled={busy}><RefreshCw className={`size-4 ${busy ? "animate-spin" : ""}`} /></RowButton>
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
        <div className={`min-h-0 w-full overflow-y-auto p-2 wide:@min-[36rem]/files:block wide:@min-[36rem]/files:w-[min(20rem,44%)] wide:@min-[36rem]/files:shrink-0 wide:@min-[36rem]/files:border-r wide:@min-[36rem]/files:border-white/10 ${viewing ? "hidden" : ""}`}>
          <div className="mb-1 px-1 text-[11px] text-zinc-500">
            {selected?.type === "dir" ? `新文件会放进 ${selected.path}/` : <span className="pointer-coarse:hidden">拖动文件到这里即可上传</span>}
          </div>
          {renderDir("", 0)}
        </div>
        <div className={`min-h-0 min-w-0 flex-1 overflow-auto ${viewing ? "" : "hidden wide:@min-[36rem]/files:block"}`}>
          {versions ? (
            <VersionsView
              key={`${workspace.id}:${versions.path ?? ""}`}
              workspaceId={workspace.id}
              path={versions.path}
              request={request}
              tick={tick}
              onShow={(file) => {
                setVersions(null);
                setContent(file);
              }}
              onClose={() => setVersions(null)}
            />
          ) : (
            <FileView
              content={content}
              onBack={() => setContent(null)}
              backButtonClassName="wide:@min-[36rem]/files:hidden"
              onDownload={selected?.type === "file" && content !== "loading" && content !== null && content.path === selected.path
                ? () => void run(() => saveFile(request, workspace.id, selected.path), [])
                : undefined}
            />
          )}
        </div>
      </div>
    </div>
  );
}

interface Version {
  commit: string;
  at: number;
  author: string;
  message: string;
  kind: "base" | "run" | "user" | "undo" | "restore";
  files: { path: string; status: "A" | "M" | "D" }[];
}

const KIND_LABELS: Record<Version["kind"], string> = { base: "初始版本", run: "agent 的一轮", user: "你的修改", undo: "撤销", restore: "恢复" };
const STATUS_LABELS = { A: "新增", M: "修改", D: "删除" } as const;

/**
 * Version snapshots: the workspace's (each agent run, with "撤销这一轮"),
 * or one file's (view an old version, restore it).
 */
function VersionsView({ workspaceId, path: file, request, tick, onShow, onClose }: {
  workspaceId: string;
  path: string | null;
  request: AgentsConnection["request"];
  tick: number;
  onShow: (content: FileContent) => void;
  onClose: () => void;
}) {
  const [list, setList] = useState<Version[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ error?: string; notice?: string } | null>(null);
  /** A version whose files were changed after it: undoing it waits for the user's confirmation. */
  const [confirm, setConfirm] = useState<{ commit: string; later: LaterChange[] } | null>(null);

  useEffect(() => {
    let cancelled = false;
    request<{ versions: Version[] }>({ type: "file_history", workspaceId, ...(file ? { path: file } : {}) })
      .then((result) => !cancelled && setList(result.versions))
      .catch((error: Error) => !cancelled && setMessage({ error: error.message }));
    return () => {
      cancelled = true;
    };
  }, [request, workspaceId, file, tick]);

  const act = async (commit: string, task: () => Promise<string>) => {
    setBusy(commit);
    setMessage(null);
    try {
      const notice = await task();
      setMessage(notice ? { notice } : null);
      const result = await request<{ versions: Version[] }>({ type: "file_history", workspaceId, ...(file ? { path: file } : {}) });
      setList(result.versions);
    } catch (error) {
      setMessage({ error: (error as Error).message });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="p-3 text-sm">
      <div className="mb-2 flex items-center gap-2">
        <History className="size-4 text-zinc-400" />
        <span className="min-w-0 flex-1 truncate font-medium text-zinc-100">{file ? `${file} 的历史版本` : "版本：每一轮的修改"}</span>
        <RowButton label="关闭" onClick={onClose}><ArrowLeft className="size-4" /></RowButton>
      </div>
      {message && <p className={`mb-2 text-xs ${message.error ? "text-red-300" : "text-emerald-300"}`}>{message.error ?? message.notice}</p>}
      {!list ? (
        <div className="flex justify-center py-6 text-zinc-500"><Loader2 className="size-4 animate-spin" /></div>
      ) : !list.length ? (
        <p className="text-xs text-zinc-500">还没有版本记录。agent 每一轮改过文件后会记一个版本。</p>
      ) : (
        <ul className="space-y-1.5">
          {list.map((version) => (
            <li key={version.commit} className="rounded-lg border border-white/10 px-3 py-2">
              <div className="flex flex-wrap items-baseline gap-x-2 text-xs">
                <span className="font-medium text-zinc-200">{version.author}</span>
                <span className="text-zinc-500">{KIND_LABELS[version.kind]} · {formatAge(version.at)}</span>
                <span className="font-mono text-[10px] text-zinc-600">{version.commit.slice(0, 8)}</span>
              </div>
              <div className="mt-0.5 truncate text-xs text-zinc-400" title={version.message}>{version.message}</div>
              {!file && version.files.length > 0 && (
                <details className="mt-1 text-[11px] text-zinc-500">
                  <summary className="cursor-pointer">{version.files.length} 个文件</summary>
                  <ul className="mt-1 space-y-0.5 font-mono">
                    {version.files.slice(0, 50).map((item) => <li key={item.path}>{STATUS_LABELS[item.status]} {item.path}</li>)}
                  </ul>
                </details>
              )}
              <div className="mt-1.5 flex gap-1">
                {file ? (
                  <>
                    <RowButton label="查看这个版本" disabled={busy !== null} onClick={() => void act(version.commit, async () => {
                      const content = await request<FileContent | { kind: "missing" }>({ type: "read_version", workspaceId, path: file, commit: version.commit });
                      if (content.kind === "missing") return "这个版本里没有这个文件。";
                      onShow({ ...content, path: `${file} @ ${version.commit.slice(0, 8)}` } as FileContent);
                      return "";
                    })}>查看</RowButton>
                    <RowButton label="恢复到这个版本" disabled={busy !== null} onClick={() => void act(version.commit, async () => {
                      await request({ type: "restore_file", workspaceId, path: file, commit: version.commit });
                      return "已恢复；恢复本身也是一个版本，可以再撤销。";
                    })}>恢复</RowButton>
                  </>
                ) : version.kind !== "base" && (
                  <RowButton label="撤销这一轮的修改" disabled={busy !== null || confirm?.commit === version.commit} onClick={() => void act(version.commit, async () => {
                    const { later } = await request<{ later: LaterChange[] }>({ type: "undo_check", workspaceId, commit: version.commit });
                    if (later.length) {
                      setConfirm({ commit: version.commit, later });
                      return "";
                    }
                    await request({ type: "undo_run", workspaceId, commit: version.commit });
                    return "已撤销；撤销本身也是一个版本，可以再撤销。";
                  })}>{busy === version.commit ? <Loader2 className="size-3 animate-spin" /> : version.kind === "run" ? "撤销这一轮" : "撤销这次修改"}</RowButton>
                )}
              </div>
              {confirm?.commit === version.commit && (
                <div className="mt-1.5">
                  <LaterChanges
                    later={confirm.later}
                    what={version.kind === "run" ? "这一轮" : "这个版本"}
                    busy={busy !== null}
                    onCancel={() => setConfirm(null)}
                    onConfirm={() => void act(version.commit, async () => {
                      setConfirm(null);
                      await request({ type: "undo_run", workspaceId, commit: version.commit });
                      return "已撤销；撤销本身也是一个版本，可以再撤销。";
                    })}
                  />
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** By touch an entry's actions are behind a button, as nothing hovers: the same ones as beside it with a mouse. */
function EntryMenu({ name, onDownload, onRename, onDelete }: {
  name: string;
  /** Files only. */
  onDownload?: () => void;
  onRename: () => void;
  onDelete: () => void;
}) {
  const [state, setState] = useState<"closed" | "open" | "confirm">("closed");
  const item = (label: string, icon: ReactNode, action: () => void, danger = false) => (
    <button
      type="button"
      role="menuitem"
      onClick={() => {
        setState("closed");
        action();
      }}
      className={`flex min-h-12 w-full items-center gap-3 rounded-lg px-1 text-left text-base active:bg-white/5 ${danger ? "text-red-300" : "text-zinc-200"}`}
    >
      {icon} {label}
    </button>
  );
  return (
    <span className="relative shrink-0 pointer-fine:hidden">
      <RowButton label={`${name} 的操作`} onClick={() => setState(state === "closed" ? "open" : "closed")}><EllipsisVertical className="size-4" /></RowButton>
      {state !== "closed" && (
        <Popover role="menu" title={name} onClose={() => setState("closed")} className="wide:right-0 wide:w-56 wide:p-3">
          {onDownload && item("下载", <Download className="size-4" />, onDownload)}
          {item("重命名", <Pencil className="size-4" />, onRename)}
          {state === "confirm" ? item("再点一次：移到回收站", <Trash2 className="size-4" />, onDelete, true) : (
            <button
              type="button"
              role="menuitem"
              onClick={() => setState("confirm")}
              className="flex min-h-12 w-full items-center gap-3 rounded-lg px-1 text-left text-base text-zinc-200 active:bg-white/5"
            >
              <Trash2 className="size-4" /> 删除
            </button>
          )}
        </Popover>
      )}
    </span>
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
      className={`inline-flex h-7 min-w-7 pointer-coarse:min-w-9 items-center justify-center rounded px-1 text-xs disabled:opacity-40 ${
        danger ? "text-red-200 hover:bg-red-500/15" : "text-zinc-400 hover:bg-white/10 hover:text-white"
      } ${className}`}
    >
      {children}
    </button>
  );
}

const DOCUMENT_NAMES = { docx: "Word 文档", xlsx: "Excel 表格", pptx: "PowerPoint 演示文稿" } as const;

/** A PDF in the browser's own viewer. */
function PdfView({ data, title }: { data: string; title: string }) {
  const url = useMemo(() => URL.createObjectURL(new Blob([fromBase64(data)], { type: "application/pdf" })), [data]);
  useEffect(() => () => URL.revokeObjectURL(url), [url]);
  return <iframe src={url} title={title} className="h-[calc(100%-2.25rem)] min-h-96 w-full border-0 bg-white" />;
}

/** A file's preview: text, Markdown, image, PDF or an Office document (also used by the knowledge pages). */
export function FileView({ content, onBack, backButtonClassName = "wide:hidden", onDownload }: {
  content: FileContent | { path: string; error: string } | "loading" | null;
  onBack: () => void;
  backButtonClassName?: string;
  /** Save the shown file (the current version, not an old one). */
  onDownload?: () => void;
}) {
  if (content === null) {
    return <div className="flex h-full items-center justify-center p-6 text-sm text-zinc-600 phone:hidden">选择一个文件查看内容。</div>;
  }
  if (content === "loading") {
    return <div className="flex h-full items-center justify-center text-zinc-500"><Loader2 className="size-5 animate-spin" /></div>;
  }
  const header = (
    <div className="sticky top-0 z-10 flex items-center gap-2 border-b border-white/10 bg-zinc-950/95 px-3 py-2 text-xs text-zinc-400">
      <button type="button" onClick={onBack} className={backButtonClassName} aria-label="返回文件列表"><ArrowLeft className="size-4" /></button>
      <span className="truncate font-mono">{content.path}</span>
      {"kind" in content && content.kind === "document" && <span className="shrink-0 rounded bg-white/5 px-1.5 py-0.5 text-[10px] text-zinc-400">{DOCUMENT_NAMES[content.format]}预览</span>}
      {"size" in content && <span className="ml-auto shrink-0">{formatSize(content.size)}</span>}
      {onDownload && <RowButton label="下载" onClick={onDownload} className={"size" in content ? "" : "ml-auto"}><Download className="size-4" /></RowButton>}
    </div>
  );
  if ("error" in content) return <>{header}<p className="p-4 text-sm text-red-300">{content.error}</p></>;
  if (content.kind === "pdf") return <>{header}<PdfView data={content.data} title={content.path} /></>;
  if (content.kind === "document") {
    return (
      <>
        {header}
        <p className="border-b border-white/5 px-4 py-1.5 text-[11px] text-zinc-500">只显示文字和表格；字体、颜色和图片请下载后用 Office 或 WPS 查看。</p>
        <div className="p-4 text-sm text-zinc-200"><Markdown text={content.markdown} /></div>
        {content.truncated && <p className="px-4 pb-4 text-xs text-zinc-500">文档较长，只显示了前 1 MB 的文字。</p>}
      </>
    );
  }
  if (content.kind === "image") {
    return (
      <>
        {header}
        {/* eslint-disable-next-line @next/next/no-img-element -- inline data URL */}
        <img src={`data:${content.mimeType};base64,${content.data}`} alt={content.path} className="m-4 max-w-[calc(100%-2rem)] rounded border border-white/10" />
      </>
    );
  }
  if (content.kind === "binary") return <>{header}<p className="p-4 text-sm text-zinc-500">{content.note ?? "这个文件不是文本，无法预览。"}{onDownload ? "可以下载后查看。" : ""}</p></>;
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
