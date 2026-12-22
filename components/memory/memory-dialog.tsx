"use client";

import {
  Archive,
  ArchiveRestore,
  Check,
  Download,
  Eraser,
  History,
  Loader2,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Trash2,
  TriangleAlert,
  UserRound,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";

import { Button, inputClass, Modal } from "@/components/agents/agent-settings";
import { shortTime } from "@/components/chat/sessions-dialog";
import type { AgentsConnection } from "@/components/use-agents";
import { DreamsPanel } from "@/components/memory/dreams";
import type { MemoryOverview } from "@/lib/agent/protocol";
import {
  AUTHOR_TEXT,
  KIND_TEXT,
  MEMORY_KINDS,
  MEMORY_LIMITS,
  OUTCOME_TEXT,
  TRUST_TEXT,
  type MemoryEntry,
  type MemoryEntryInput,
  type DreamState,
  type DreamSuggestion,
  type MemoryKind,
  type SessionSummary,
} from "@/lib/memory/memory-config";
import type { VersionInfo } from "@/lib/workspace/versions";

export type MemoryView = "active" | "pending" | "archived" | "sessions" | "dreams";
type View = MemoryView;

const KIND_TONE: Record<MemoryKind, string> = {
  preference: "bg-violet-500/15 text-violet-200",
  fact: "bg-sky-500/15 text-sky-200",
  lesson: "bg-emerald-500/15 text-emerald-200",
  todo: "bg-amber-500/15 text-amber-200",
};

const LEVEL_TEXT: Record<SessionSummary["level"], string> = { light: "简要", compaction: "压缩摘要", dream: "梦境整理" };

/** The settings' input style without its full width, for selects and dates on a row. */
const fieldClass = inputClass.replace("w-full", "w-auto");

const time = (iso: string | null | undefined) => (iso ? shortTime(Date.parse(iso)) : "");

/** An entry being added (no id) or changed. */
interface Draft {
  id?: string;
  revision?: number;
  kind: MemoryKind;
  title: string;
  body: string;
  pinned: boolean;
  scope: string;
  expires: string;
}

const emptyDraft = (): Draft => ({ kind: "fact", title: "", body: "", pinned: false, scope: "agent", expires: "" });

function draftOf(entry: MemoryEntry): Draft {
  return { id: entry.id, revision: entry.revision, kind: entry.kind, title: entry.title, body: entry.body, pinned: entry.pinned, scope: entry.scope, expires: entry.expires ?? "" };
}

function EntryForm({ draft, workspaces, saving, onChange, onSave, onCancel }: {
  draft: Draft;
  workspaces: { id: string; name: string }[];
  saving: boolean;
  onChange: (draft: Draft) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  const scopes = [{ value: "agent", label: "所有对话" }, ...workspaces.map((workspace) => ({ value: `workspace:${workspace.id}`, label: `只在用到「${workspace.name}」时` }))];
  if (!scopes.some((scope) => scope.value === draft.scope)) scopes.push({ value: draft.scope, label: draft.scope });
  return (
    <form
      className="space-y-3 rounded-lg border border-sky-500/30 bg-sky-500/5 p-3"
      onSubmit={(event) => {
        event.preventDefault();
        onSave();
      }}
    >
      <div className="flex flex-wrap gap-2">
        <select className={fieldClass} value={draft.kind} onChange={(e) => onChange({ ...draft, kind: e.target.value as MemoryKind })} aria-label="类型">
          {MEMORY_KINDS.map((kind) => <option key={kind} value={kind}>{KIND_TEXT[kind]}</option>)}
        </select>
        <input
          className={`${inputClass} min-w-0 flex-1`}
          placeholder="标题：几个字说清是什么"
          value={draft.title}
          maxLength={MEMORY_LIMITS.title}
          autoFocus
          onChange={(e) => onChange({ ...draft, title: e.target.value })}
        />
      </div>
      <div className="relative">
        <textarea
          className={`${inputClass} min-h-20 resize-y`}
          placeholder="内容：一条只记一件事，简短。不要写密码和密钥。"
          value={draft.body}
          maxLength={MEMORY_LIMITS.body}
          onChange={(e) => onChange({ ...draft, body: e.target.value })}
        />
        <span className="pointer-events-none absolute bottom-2 right-2 text-[10px] text-zinc-500">{[...draft.body].length}/{MEMORY_LIMITS.body}</span>
      </div>
      <div className="flex flex-wrap items-center gap-3 text-xs text-zinc-300">
        <label className="flex items-center gap-1.5 whitespace-nowrap">
          <input type="checkbox" checked={draft.pinned} onChange={(e) => onChange({ ...draft, pinned: e.target.checked })} />
          置顶（总是放在最前面）
        </label>
        <label className="flex items-center gap-1.5 whitespace-nowrap">
          范围
          <select className={`${fieldClass} py-1 text-xs`} value={draft.scope} onChange={(e) => onChange({ ...draft, scope: e.target.value })}>
            {scopes.map((scope) => <option key={scope.value} value={scope.value}>{scope.label}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-1.5 whitespace-nowrap">
          {draft.kind === "todo" ? "截止" : "有效至"}
          <input type="date" className={`${fieldClass} py-1 text-xs`} value={draft.expires} onChange={(e) => onChange({ ...draft, expires: e.target.value })} />
        </label>
      </div>
      <div className="flex justify-end gap-2">
        <Button onClick={onCancel}>取消</Button>
        <button type="submit" disabled={saving} className="inline-flex items-center gap-1.5 rounded-md bg-sky-500 px-3 py-1.5 text-sm text-zinc-950 hover:bg-sky-400 disabled:opacity-50">
          {saving && <Loader2 className="size-3.5 animate-spin" />}
          保存
        </button>
      </div>
    </form>
  );
}

/** An entry file's title and text, without its YAML header (shown as is when it has none). */
function readable(text: string): string {
  const end = text.startsWith("---\n") ? text.indexOf("\n---\n", 4) : -1;
  if (end === -1) return text;
  const title = /^title: (.*)$/m.exec(text.slice(4, end))?.[1]?.replace(/^(['"])(.*)\1$/, "$2");
  const body = text.slice(end + 5).trim();
  return title ? `${title}\n\n${body}` : body;
}

/** One entry's versions: view one, restore it. */
function EntryHistory({ agentId, entry, request, onClose }: {
  agentId: string;
  entry: MemoryEntry;
  request: AgentsConnection["request"];
  onClose: () => void;
}) {
  const [versions, setVersions] = useState<VersionInfo[] | null>(null);
  const [shown, setShown] = useState<{ commit: string; text: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);

  useEffect(() => {
    let cancelled = false;
    request<{ versions: VersionInfo[] }>({ type: "memory_history", agentId, id: entry.id })
      .then((data) => !cancelled && setVersions(data.versions))
      .catch((err: Error) => !cancelled && setError(err.message));
    return () => {
      cancelled = true;
    };
  }, [request, agentId, entry.id, entry.revision]);

  const view = (commit: string) => {
    setError(null);
    request<{ text: string | null }>({ type: "memory_read_version", agentId, id: entry.id, commit })
      .then((data) => setShown({ commit, text: data.text }), (err: Error) => setError(err.message));
  };
  const restore = (commit: string) => {
    setWorking(true);
    setError(null);
    request({ type: "memory_restore_version", agentId, id: entry.id, commit })
      .then(() => setShown(null), (err: Error) => setError(err.message))
      .finally(() => setWorking(false));
  };

  return (
    <div className="space-y-2 rounded-lg border border-white/10 bg-black/20 p-3">
      <div className="flex items-center gap-2 text-xs text-zinc-400">
        <History className="size-3.5" />
        <span className="min-w-0 flex-1 truncate">「{entry.title}」的历史版本</span>
        <button type="button" aria-label="收起" onClick={onClose} className="text-zinc-500 hover:text-white"><X className="size-3.5" /></button>
      </div>
      {error && <p className="text-xs text-red-300">{error}</p>}
      {!versions ? (
        <Loader2 className="size-4 animate-spin text-zinc-500" />
      ) : versions.length === 0 ? (
        <p className="text-xs text-zinc-500">还没有版本记录。</p>
      ) : (
        <ul className="space-y-1">
          {versions.map((version, index) => (
            <li key={version.commit} className="flex items-center gap-2 text-xs">
              <button type="button" onClick={() => view(version.commit)} className={`min-w-0 flex-1 truncate text-left hover:text-white ${shown?.commit === version.commit ? "text-sky-200" : "text-zinc-300"}`}>
                {version.message}
              </button>
              <span className="shrink-0 text-zinc-500">{version.author} · {shortTime(version.at)}</span>
              {index > 0 && version.files.some((file) => file.status !== "D") && (
                <button type="button" disabled={working} onClick={() => restore(version.commit)} className="shrink-0 rounded px-1.5 py-0.5 text-zinc-400 hover:bg-white/10 hover:text-white disabled:opacity-50">
                  恢复成这个版本
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {shown && (
        <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded border border-white/10 bg-zinc-950 p-2 font-sans text-xs text-zinc-300">
          {shown.text === null ? "这个版本里没有这条记忆。" : readable(shown.text)}
        </pre>
      )}
    </div>
  );
}

function SummaryItem({ summary }: { summary: SessionSummary }) {
  const [open, setOpen] = useState(false);
  return (
    <li className="px-3 py-2">
      <button type="button" onClick={() => setOpen(!open)} className="w-full text-left">
        <span className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-sm text-zinc-100">{summary.title}</span>
          <span className="shrink-0 text-[11px] text-zinc-500">{OUTCOME_TEXT[summary.outcome]} · {LEVEL_TEXT[summary.level]} · {time(summary.updated)}</span>
        </span>
        {summary.lastRequest && <span className="block truncate text-xs text-zinc-400">你：{summary.lastRequest}</span>}
      </button>
      {open && (
        <div className="mt-2 space-y-1.5 text-xs text-zinc-400">
          {summary.trust !== "private" && <p className="text-amber-200/80">来自{TRUST_TEXT[summary.trust]}</p>}
          {summary.lastAnswer && <p>Agent：{summary.lastAnswer}</p>}
          {summary.files.length > 0 && <p>改过的文件：{summary.files.slice(0, 12).join("、")}{summary.files.length > 12 ? ` 等 ${summary.files.length} 个` : ""}</p>}
          {summary.summary && <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words rounded border border-white/10 bg-zinc-950 p-2 font-mono text-[11px] text-zinc-300">{summary.summary}</pre>}
          <p className="font-mono text-[10px] text-zinc-600">{summary.session}</p>
        </div>
      )}
    </li>
  );
}

/**
 * An agent's memory: what it keeps across conversations (entries), the
 * summaries of its conversations, and the versions of each entry. The user
 * adds, edits, pins, archives and deletes entries, confirms pending ones,
 * restores old versions, exports everything as Markdown or clears it.
 */
export function MemoryDialog({ agentId, agentName, coreTokens, workspaces, tick, request, onOpenSettings, onOpenProfile, onClose, initialView = "active", dream, onSuggest, onOpenProposals }: {
  /** The agent, or one of its tabs: the memory is the agent's. */
  agentId: string;
  agentName: string;
  /** The budget of the system prompt's memory section. */
  coreTokens: number;
  /** The agent's workspaces, for scopes. */
  workspaces: { id: string; name: string }[];
  /** Changes with every `memory_changed` for the agent. */
  tick: number;
  request: AgentsConnection["request"];
  onOpenSettings?: () => void;
  /** Open the user profile, after a note was moved there. */
  onOpenProfile?: () => void;
  onClose: () => void;
  /** The page it opens on (梦境 from the chat's banner). */
  initialView?: View;
  /** The agent's dreams as the agent list has them (live). */
  dream?: DreamState;
  /** Set up a dream's suggestion (the task or skill dialog, prefilled). */
  onSuggest?: (suggestion: DreamSuggestion) => void;
  /** The user profile's proposals (a dream's went there). */
  onOpenProposals?: () => void;
}) {
  const [overview, setOverview] = useState<MemoryOverview | null>(null);
  const [moved, setMoved] = useState<string | null>(null);
  const [view, setView] = useState<View>(initialView);
  const [kind, setKind] = useState<MemoryKind | "all">("all");
  const [query, setQuery] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [historyOf, setHistoryOf] = useState<string | null>(null);
  const [working, setWorking] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const dreamError = useCallback((message: string | null) => setError(message), []);

  useEffect(() => {
    let cancelled = false;
    request<MemoryOverview>({ type: "memory_list", agentId })
      .then((data) => !cancelled && setOverview(data))
      .catch((err: Error) => !cancelled && setError(err.message));
    return () => {
      cancelled = true;
    };
  }, [request, agentId, tick, reload]);

  const act = async (key: string, task: () => Promise<unknown>) => {
    setWorking(key);
    setError(null);
    try {
      await task();
      return true;
    } catch (err) {
      setError((err as Error).message);
      // A conflict: show what is there now.
      setReload((value) => value + 1);
      return false;
    } finally {
      setWorking(null);
    }
  };

  const save = (current: Draft) => void act("save", async () => {
    const entry: MemoryEntryInput = {
      kind: current.kind,
      title: current.title,
      body: current.body,
      pinned: current.pinned,
      scope: current.scope,
      expires: current.expires || null,
    };
    await request({ type: "memory_edit", agentId, ...(current.id ? { id: current.id, revision: current.revision } : {}), entry });
    setDraft(null);
  });

  const download = () => void act("export", async () => {
    const { markdown } = await request<{ markdown: string }>({ type: "memory_export", agentId });
    const url = URL.createObjectURL(new Blob([markdown], { type: "text/markdown;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `${agentName}-记忆-${new Date().toISOString().slice(0, 10)}.md`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  const workspaceName = useMemo(() => new Map(workspaces.map((workspace) => [workspace.id, workspace.name])), [workspaces]);
  const entries = overview?.entries ?? [];
  const counts = {
    active: entries.filter((entry) => entry.status === "active").length,
    pending: entries.filter((entry) => entry.status === "pending").length,
    archived: entries.filter((entry) => entry.status === "archived").length,
    sessions: overview?.summaries.length ?? 0,
    dreams: dream?.last && !dream.last.seen ? 1 : 0,
  };
  const needle = query.trim().toLowerCase();
  const shown = entries
    .filter((entry) => entry.status === view && (kind === "all" || entry.kind === kind))
    .filter((entry) => !needle || `${entry.title}\n${entry.body}`.toLowerCase().includes(needle))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updated.localeCompare(a.updated));
  const summaries = (overview?.summaries ?? []).filter((summary) => !needle
    || `${summary.title}\n${summary.lastRequest ?? ""}\n${summary.lastAnswer ?? ""}\n${summary.summary ?? ""}`.toLowerCase().includes(needle));

  const tabs: { id: View; label: string }[] = [
    { id: "active", label: "记忆" },
    { id: "pending", label: "待确认" },
    { id: "archived", label: "已归档" },
    { id: "sessions", label: "会话摘要" },
    { id: "dreams", label: "梦境" },
  ];

  const entryItem = (entry: MemoryEntry) => {
    const busy = working === entry.id;
    const scope = entry.scope.startsWith("workspace:") ? entry.scope.slice("workspace:".length) : null;
    const status = (status: MemoryEntry["status"]) => void act(entry.id, () => request({ type: "memory_set_status", agentId, id: entry.id, status, revision: entry.revision }));
    const iconButton = (label: string, icon: ReactNode, onClick: () => void, tone = "text-zinc-400 hover:text-white") => (
      <button type="button" aria-label={label} title={label} disabled={working !== null} onClick={onClick} className={`rounded p-1 hover:bg-white/10 disabled:opacity-50 ${tone}`}>
        {icon}
      </button>
    );
    if (draft?.id === entry.id) {
      return (
        <li key={entry.id} className="p-2">
          <EntryForm draft={draft} workspaces={workspaces} saving={working === "save"} onChange={setDraft} onSave={() => save(draft)} onCancel={() => setDraft(null)} />
        </li>
      );
    }
    return (
      <li key={entry.id} className="group px-3 py-2">
        <div className="flex items-start gap-2 phone:flex-wrap">
          <span className={`mt-0.5 shrink-0 rounded px-1.5 text-[11px] ${KIND_TONE[entry.kind]}`}>{KIND_TEXT[entry.kind]}</span>
          <div className="min-w-0 flex-1 phone:basis-2/3">
            <div className="flex items-center gap-1.5">
              {entry.pinned && <Pin className="size-3 shrink-0 text-sky-300" />}
              <span className="min-w-0 truncate text-sm text-zinc-100">{entry.title}</span>
            </div>
            <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-zinc-300">{entry.body}</p>
            <p className="mt-0.5 flex flex-wrap gap-x-2 text-[11px] text-zinc-500">
              <span>{AUTHOR_TEXT[entry.by]} · {time(entry.updated)}</span>
              {entry.uses > 0 && <span>用过 {entry.uses} 次</span>}
              {scope && <span className="text-violet-300/80">只在「{workspaceName.get(scope) ?? scope}」</span>}
              {entry.expires && <span className="text-amber-200/80">{entry.kind === "todo" ? "截止" : "有效至"} {entry.expires}</span>}
              {entry.source.trust !== "private" && <span className="text-amber-200/80">来自{TRUST_TEXT[entry.source.trust]}</span>}
            </p>
          </div>
          {busy && <Loader2 className="mt-1 size-3.5 shrink-0 animate-spin text-zinc-400" />}
          <span className="flex shrink-0 items-center gap-0.5 opacity-60 group-hover:opacity-100 phone:w-full phone:justify-end pointer-coarse:opacity-100">
            {entry.status === "pending" && (
              <>
                {iconButton("确认：放进记忆", <Check className="size-3.5" />, () => status("active"), "text-emerald-300 hover:text-emerald-200")}
                {iconButton("丢弃", <X className="size-3.5" />, () => status("archived"))}
              </>
            )}
            {entry.status === "archived" && iconButton("恢复", <ArchiveRestore className="size-3.5" />, () => status("active"))}
            {entry.status === "active" && iconButton(entry.pinned ? "取消置顶" : "置顶", entry.pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />,
              () => void act(entry.id, () => request({ type: "memory_pin", agentId, id: entry.id, pinned: !entry.pinned })))}
            {iconButton("编辑", <Pencil className="size-3.5" />, () => setDraft(draftOf(entry)))}
            {overview?.versions && iconButton("历史版本", <History className="size-3.5" />, () => setHistoryOf(historyOf === entry.id ? null : entry.id))}
            {entry.status === "active" && entry.kind !== "todo" && iconButton(
              confirm === `move:${entry.id}` ? "再点一次：移到用户资料（所有 agent 都会看到，这条记忆归档）" : "移到用户资料",
              <UserRound className="size-3.5" />,
              () => {
                if (confirm !== `move:${entry.id}`) {
                  setConfirm(`move:${entry.id}`);
                  return;
                }
                setConfirm(null);
                void act(entry.id, async () => {
                  // A lesson about the user is a preference in the profile.
                  const kind = entry.kind === "fact" ? "fact" : "preference";
                  await request({ type: "memory_to_profile", agentId, id: entry.id, revision: entry.revision, kind, visibility: "always" });
                  setMoved(entry.title);
                });
              },
              confirm === `move:${entry.id}` ? "text-sky-300" : "text-zinc-400 hover:text-white",
            )}
            {entry.status === "active" && iconButton("忘记（归档）", <Archive className="size-3.5" />, () => status("archived"))}
            {entry.status === "archived" && iconButton(confirm === entry.id ? "再点一次永久删除" : "永久删除", <Trash2 className="size-3.5" />, () => {
              if (confirm !== entry.id) {
                setConfirm(entry.id);
                return;
              }
              setConfirm(null);
              void act(entry.id, () => request({ type: "memory_delete", agentId, id: entry.id }));
            }, confirm === entry.id ? "text-red-300" : "text-zinc-400 hover:text-white")}
          </span>
        </div>
        {historyOf === entry.id && (
          <div className="mt-2">
            <EntryHistory agentId={agentId} entry={entry} request={request} onClose={() => setHistoryOf(null)} />
          </div>
        )}
      </li>
    );
  };

  return (
    <Modal
      title={`记忆 · ${agentName}`}
      wide
      onClose={onClose}
      footer={
        <>
          {error && <span className="min-w-0 flex-1 text-xs text-red-300">{error}</span>}
          <span className="ml-auto" />
          <Button disabled={!overview || working !== null} onClick={download}>
            <Download className="size-3.5" />导出
          </Button>
          <Button
            danger
            disabled={!overview || working !== null || (!entries.length && !counts.sessions)}
            onClick={() => {
              if (confirm !== "clear") {
                setConfirm("clear");
                return;
              }
              setConfirm(null);
              void act("clear", () => request({ type: "memory_clear", agentId }));
            }}
          >
            <Eraser className="size-3.5" />{confirm === "clear" ? "再点一次：全部清空" : "清空"}
          </Button>
          <Button onClick={onClose}>关闭</Button>
        </>
      }
    >
      {overview && !overview.enabled && (
        <p className="rounded-lg border border-amber-400/30 bg-amber-400/10 px-3 py-2 text-xs text-amber-100">
          这个 agent 没有打开记忆：它看不到这些内容，也不会再记新的。
          {onOpenSettings && <button type="button" onClick={onOpenSettings} className="ml-1 underline hover:text-white">在 Agent 设置里打开</button>}
        </p>
      )}

      {moved && (
        <p className="flex items-center gap-2 rounded-lg border border-sky-400/30 bg-sky-400/10 px-3 py-2 text-xs text-sky-100">
          <span className="min-w-0 flex-1">「{moved}」已移到用户资料，所有 agent 都会用到；这条记忆已归档。</span>
          {onOpenProfile && <button type="button" onClick={onOpenProfile} className="shrink-0 underline hover:text-white">打开用户资料</button>}
          <button type="button" aria-label="关闭" onClick={() => setMoved(null)} className="shrink-0 text-sky-200/70 hover:text-white"><X className="size-3.5" /></button>
        </p>
      )}

      {view !== "dreams" && <div className="flex flex-wrap items-center gap-2">
        <label className="relative min-w-40 flex-1 phone:basis-full">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-zinc-500" />
          <input className={`${inputClass} pl-8`} placeholder="筛选" value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
        {view !== "sessions" && (
          <select className={`${fieldClass} phone:flex-1`} value={kind} onChange={(e) => setKind(e.target.value as MemoryKind | "all")} aria-label="类型">
            <option value="all">全部类型</option>
            {MEMORY_KINDS.map((item) => <option key={item} value={item}>{KIND_TEXT[item]}</option>)}
          </select>
        )}
        <Button primary disabled={!overview || draft !== null} onClick={() => {
          setView("active");
          setDraft(emptyDraft());
        }}>
          <Plus className="size-3.5" />新记忆
        </Button>
      </div>}

      <div className="flex gap-1 border-b border-white/10 phone:overflow-x-auto">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setView(tab.id)}
            className={`shrink-0 border-b-2 px-3 py-1.5 text-xs wide:-mb-px ${view === tab.id ? "border-sky-400 text-white" : "border-transparent text-zinc-400 hover:text-zinc-200"}`}
          >
            {tab.label}
            {counts[tab.id] > 0 && (tab.id === "dreams"
              ? <span className="ml-1 inline-block size-1.5 rounded-full bg-sky-400 align-middle" />
              : <span className={`ml-1 ${tab.id === "pending" ? "text-amber-300" : "text-zinc-500"}`}>{counts[tab.id]}</span>)}
          </button>
        ))}
      </div>

      {view === "dreams" ? (
        <DreamsPanel
          agentId={agentId}
          state={dream}
          tick={tick}
          request={request}
          onOpenSettings={onOpenSettings}
          onOpenProfile={onOpenProposals}
          onSuggest={onSuggest}
          onError={dreamError}
        />
      ) : !overview ? (
        <div className="flex justify-center py-6"><Loader2 className="size-5 animate-spin text-zinc-500" /></div>
      ) : view === "sessions" ? (
        summaries.length === 0 ? (
          <p className="py-6 text-center text-xs text-zinc-500">{needle ? "没有符合的会话摘要。" : "还没有会话摘要：打开记忆后，每轮对话结束时会记下这次做了什么。"}</p>
        ) : (
          <ul className="divide-y divide-white/5 rounded-lg border border-white/10">
            {summaries.map((summary) => <SummaryItem key={summary.session} summary={summary} />)}
          </ul>
        )
      ) : (
        <>
          {view === "active" && (
            <p className="text-xs text-zinc-500">
              新对话开始时，agent 的提示词里放 {overview.shown} 条（约 {coreTokens} tokens 以内，置顶和偏好优先）；其余它可以用 memory_search 找到。
            </p>
          )}
          {view === "pending" && <p className="text-xs text-zinc-500">待确认的记忆不会放进提示词，确认后才会用到。</p>}
          {view === "archived" && <p className="text-xs text-zinc-500">归档的记忆不放进提示词，agent 搜索时仍能找到。</p>}
          {draft && !draft.id && view === "active" && (
            <EntryForm draft={draft} workspaces={workspaces} saving={working === "save"} onChange={setDraft} onSave={() => save(draft)} onCancel={() => setDraft(null)} />
          )}
          {shown.length === 0 ? (
            <p className="py-6 text-center text-xs text-zinc-500">
              {needle || kind !== "all" ? "没有符合的记忆。" : view === "active" ? "还没有记忆。对 agent 说“记住……”，或者点“新记忆”。" : "没有。"}
            </p>
          ) : (
            <ul className="divide-y divide-white/5 rounded-lg border border-white/10">{shown.map(entryItem)}</ul>
          )}
          {overview.broken.length > 0 && view === "active" && (
            <div className="space-y-1 rounded-lg border border-red-500/30 bg-red-500/5 px-3 py-2 text-xs text-red-200">
              <p className="flex items-center gap-1.5"><TriangleAlert className="size-3.5" />这些记忆文件读不了，已跳过：</p>
              {overview.broken.map((item) => <p key={item.file} className="font-mono text-[11px] text-red-200/80">{item.file}：{item.error}</p>)}
            </div>
          )}
        </>
      )}
      <p className="text-xs text-zinc-500">
        记忆是这个 agent 跨对话记住的东西，它的所有标签页共用；群组和定时任务里只读。每次修改都有版本，可以在历史版本里恢复。
      </p>
    </Modal>
  );
}
