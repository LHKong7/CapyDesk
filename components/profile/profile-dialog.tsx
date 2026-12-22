"use client";

import { Check, Download, GitMerge, History, Loader2, Pencil, Plus, Trash2, TriangleAlert, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { Button, inputClass, Modal } from "@/components/agents/agent-settings";
import { shortTime } from "@/components/chat/sessions-dialog";
import type { AgentsConnection } from "@/components/use-agents";
import {
  FIELD_TEXT,
  KIND_TEXT,
  PROFILE_FIELDS,
  PROFILE_KINDS,
  PROFILE_LIMITS,
  PROFILE_VISIBILITIES,
  PROPOSAL_STATUS_TEXT,
  PROPOSAL_TRUST_TEXT,
  VISIBILITY_TEXT,
  type ProfileBasics,
  type ProfileEntry,
  type ProfileEntryInput,
  type ProfileKind,
  type ProfileProposal,
  type UserProfileOverview,
} from "@/lib/profile/profile-config";
import type { VersionInfo } from "@/lib/workspace/versions";

export type ProfileView = "basics" | "entries" | "proposals" | "versions";

const fieldClass = inputClass.replace("w-full", "w-auto");
const time = (iso: string) => shortTime(Date.parse(iso));

const KIND_TONE: Record<ProfileKind, string> = {
  preference: "bg-violet-500/15 text-violet-200",
  fact: "bg-sky-500/15 text-sky-200",
};

/** An entry being added (no id), changed, or written from a proposal. */
interface Draft extends ProfileEntryInput {
  id?: string;
  revision?: number;
}

const emptyDraft = (): Draft => ({ kind: "preference", title: "", body: "", visibility: "always" });
const draftOf = (entry: ProfileEntry): Draft => ({ id: entry.id, revision: entry.revision, kind: entry.kind, title: entry.title, body: entry.body, visibility: entry.visibility });

function EntryForm({ draft, saving, submit = "保存", onChange, onSave, onCancel, children }: {
  draft: Draft;
  saving: boolean;
  submit?: string;
  onChange: (draft: Draft) => void;
  onSave: () => void;
  onCancel: () => void;
  children?: ReactNode;
}) {
  return (
    <form
      className="space-y-3 rounded-lg border border-sky-500/30 bg-sky-500/5 p-3"
      onSubmit={(event) => {
        event.preventDefault();
        onSave();
      }}
    >
      {children}
      <div className="flex flex-wrap gap-2">
        <select className={fieldClass} value={draft.kind} onChange={(e) => onChange({ ...draft, kind: e.target.value as ProfileKind })} aria-label="类型">
          {PROFILE_KINDS.map((kind) => <option key={kind} value={kind}>{KIND_TEXT[kind]}</option>)}
        </select>
        <input
          className={`${inputClass} min-w-0 flex-1`}
          placeholder="标题：几个字说清是什么"
          value={draft.title}
          maxLength={PROFILE_LIMITS.title}
          autoFocus
          onChange={(e) => onChange({ ...draft, title: e.target.value })}
        />
      </div>
      <div className="relative">
        <textarea
          className={`${inputClass} min-h-20 resize-y`}
          placeholder="内容：一条只写一件事。不要写密码和密钥。"
          value={draft.body}
          maxLength={PROFILE_LIMITS.body}
          onChange={(e) => onChange({ ...draft, body: e.target.value })}
        />
        <span className="pointer-events-none absolute bottom-2 right-2 text-[10px] text-zinc-500">{[...draft.body].length}/{PROFILE_LIMITS.body}</span>
      </div>
      <div className="flex flex-wrap items-center gap-3 text-xs text-zinc-300">
        {PROFILE_VISIBILITIES.map((visibility) => (
          <label key={visibility} className="flex items-center gap-1.5 whitespace-nowrap">
            <input type="radio" name="visibility" checked={draft.visibility === visibility} onChange={() => onChange({ ...draft, visibility })} />
            {visibility === "always" ? "常驻：每个 agent 的提示词里都有" : "按需：只给标题，agent 读取时要你同意"}
          </label>
        ))}
      </div>
      <div className="flex justify-end gap-2">
        <Button onClick={onCancel}>取消</Button>
        <button type="submit" disabled={saving} className="inline-flex items-center gap-1.5 rounded-md bg-sky-500 px-3 py-1.5 text-sm text-zinc-950 hover:bg-sky-400 disabled:opacity-50">
          {saving && <Loader2 className="size-3.5 animate-spin" />}
          {submit}
        </button>
      </div>
    </form>
  );
}

/** A file's text in a version, for reading: an entry without its YAML header, the basics as lines. */
function readable(file: string, text: string): string {
  if (file === "profile.json") {
    try {
      const value = JSON.parse(text) as Record<string, unknown>;
      return PROFILE_FIELDS.filter((field) => typeof value[field] === "string").map((field) => `${FIELD_TEXT[field].label}：${String(value[field])}`).join("\n") || "（空）";
    } catch {
      return text;
    }
  }
  const end = text.startsWith("---\n") ? text.indexOf("\n---\n", 4) : -1;
  if (end === -1) return text;
  const title = /^title: (.*)$/m.exec(text.slice(4, end))?.[1]?.replace(/^(['"])(.*)\1$/, "$2");
  const body = text.slice(end + 5).trim();
  return title ? `${title}\n\n${body}` : body;
}

/** Versions of the whole profile, or of one file: view one, restore it. */
function Versions({ file, request, tick, onClose }: {
  file?: string;
  request: AgentsConnection["request"];
  tick: number;
  onClose?: () => void;
}) {
  const [versions, setVersions] = useState<VersionInfo[] | null>(null);
  const [shown, setShown] = useState<{ commit: string; file: string; text: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);

  useEffect(() => {
    let cancelled = false;
    request<{ versions: VersionInfo[] }>({ type: "profile_history", ...(file ? { file } : {}) })
      .then((data) => !cancelled && setVersions(data.versions))
      .catch((err: Error) => !cancelled && setError(err.message));
    return () => {
      cancelled = true;
    };
  }, [request, file, tick]);

  const fileOf = (version: VersionInfo) => file ?? version.files.find((item) => item.status !== "D")?.path ?? version.files[0]?.path;
  const view = (version: VersionInfo) => {
    const target = fileOf(version);
    if (!target) return;
    setError(null);
    request<{ text: string | null }>({ type: "profile_read_version", file: target, commit: version.commit })
      .then((data) => setShown({ commit: version.commit, file: target, text: data.text }), (err: Error) => setError(err.message));
  };
  const restore = (version: VersionInfo) => {
    const target = fileOf(version);
    if (!target) return;
    setWorking(true);
    setError(null);
    request({ type: "profile_restore_version", file: target, commit: version.commit })
      .then(() => setShown(null), (err: Error) => setError(err.message))
      .finally(() => setWorking(false));
  };

  return (
    <div className="space-y-2 rounded-lg border border-white/10 bg-black/20 p-3">
      {onClose && (
        <div className="flex items-center gap-2 text-xs text-zinc-400">
          <History className="size-3.5" />
          <span className="min-w-0 flex-1 truncate">历史版本</span>
          <button type="button" aria-label="收起" onClick={onClose} className="text-zinc-500 hover:text-white"><X className="size-3.5" /></button>
        </div>
      )}
      {error && <p className="text-xs text-red-300">{error}</p>}
      {!versions ? (
        <Loader2 className="size-4 animate-spin text-zinc-500" />
      ) : versions.length === 0 ? (
        <p className="text-xs text-zinc-500">还没有版本记录。</p>
      ) : (
        <ul className="max-h-72 space-y-1 overflow-auto">
          {versions.map((version, index) => (
            <li key={version.commit} className="flex items-center gap-2 text-xs">
              <button type="button" onClick={() => view(version)} className={`min-w-0 flex-1 truncate text-left hover:text-white ${shown?.commit === version.commit ? "text-sky-200" : "text-zinc-300"}`}>
                {version.message}
              </button>
              <span className="shrink-0 text-zinc-500">{version.author} · {shortTime(version.at)}</span>
              {(file ? index > 0 : version.kind !== "base") && version.files.some((item) => item.status !== "D") && (
                <button type="button" disabled={working} onClick={() => restore(version)} className="shrink-0 rounded px-1.5 py-0.5 text-zinc-400 hover:bg-white/10 hover:text-white disabled:opacity-50">
                  恢复成这个版本
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {shown && (
        <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded border border-white/10 bg-zinc-950 p-2 font-sans text-xs text-zinc-300">
          {shown.text === null ? "这个版本里没有这个文件。" : readable(shown.file, shown.text)}
        </pre>
      )}
    </div>
  );
}

/** A proposal: what it says, what it would change, who proposed it and why; accept (as edited), merge or reject. */
function ProposalItem({ proposal, entries, working, onAccept, onMerge, onReject }: {
  proposal: ProfileProposal;
  entries: ProfileEntry[];
  working: string | null;
  onAccept: (draft: Draft) => Promise<boolean>;
  onMerge: (into: ProfileEntry, draft: Draft) => Promise<boolean>;
  onReject: () => void;
}) {
  const target = proposal.replaces ? entries.find((entry) => entry.id === proposal.replaces) : undefined;
  const [mode, setMode] = useState<null | "accept" | "merge">(null);
  const [into, setInto] = useState<string>(entries[0]?.id ?? "");
  const [draft, setDraft] = useState<Draft>({ kind: proposal.kind, title: proposal.title, body: proposal.text, visibility: target?.visibility ?? proposal.visibility });
  const agents = [...new Set(proposal.evidence.map((item) => item.agentName))];
  const lessTrusted = proposal.evidence.filter((item) => item.trust !== "private");
  const pending = proposal.status === "pending";
  const busy = working === proposal.id;

  const startMerge = (id: string) => {
    const entry = entries.find((item) => item.id === id);
    setInto(id);
    if (entry) setDraft({ kind: entry.kind, title: entry.title, body: `${entry.body}\n${proposal.text}`, visibility: entry.visibility });
  };

  return (
    <li className="space-y-2 px-3 py-2">
      <div className="flex items-start gap-2">
        <span className={`mt-0.5 shrink-0 rounded px-1.5 text-[11px] ${KIND_TONE[proposal.kind]}`}>{KIND_TEXT[proposal.kind]}</span>
        <div className="min-w-0 flex-1">
          <p className="text-sm text-zinc-100">
            {target ? <>修改「{target.title}」</> : proposal.replaces ? <>修改一条已删除的条目</> : <>新增「{proposal.title}」</>}
            {!pending && <span className="ml-2 text-[11px] text-zinc-500">{PROPOSAL_STATUS_TEXT[proposal.status]} · {time(proposal.updated)}</span>}
          </p>
          {target ? (
            <div className="mt-1 grid gap-1 text-xs sm:grid-cols-2">
              <div className="rounded border border-red-500/20 bg-red-500/5 p-2">
                <p className="mb-0.5 text-[10px] text-red-300/80">现在</p>
                <p className="whitespace-pre-wrap break-words text-zinc-300">{target.body}</p>
              </div>
              <div className="rounded border border-emerald-500/20 bg-emerald-500/5 p-2">
                <p className="mb-0.5 text-[10px] text-emerald-300/80">改成</p>
                <p className="whitespace-pre-wrap break-words text-zinc-200">{proposal.text}</p>
              </div>
            </div>
          ) : (
            <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-zinc-300">{proposal.text}</p>
          )}
          {proposal.visibility === "on_request" && !target && <p className="mt-0.5 text-[11px] text-zinc-500">建议设为按需（读取要你同意）</p>}
        </div>
        {busy && <Loader2 className="mt-1 size-3.5 shrink-0 animate-spin text-zinc-400" />}
      </div>
      <ul className="space-y-0.5 pl-1 text-[11px] text-zinc-400">
        {agents.length > 1 && <li className="text-sky-300/90">{agents.length} 个 agent 都提到了</li>}
        {proposal.evidence.map((item, index) => (
          <li key={`${item.agentId}-${item.session ?? ""}-${index}`}>
            <span className="text-zinc-300">{item.agentName}</span>
            {item.trust !== "private" && <span className="text-amber-200/80">（来自{PROPOSAL_TRUST_TEXT[item.trust]}）</span>}
            <span className="text-zinc-500"> · {time(item.at)}</span>
            {item.quote && <span className="ml-1">你说过：「{item.quote}」</span>}
          </li>
        ))}
      </ul>
      {lessTrusted.length > 0 && pending && (
        <p className="flex items-center gap-1 text-[11px] text-amber-200/80">
          <TriangleAlert className="size-3" />有的来自群组、定时任务或读过网页的会话，内容可能不是你本人说的，请核对。
        </p>
      )}
      {pending && mode === null && (
        <div className="flex flex-wrap gap-2">
          <Button primary disabled={working !== null} onClick={() => setMode("accept")}><Check className="size-3.5" />接受…</Button>
          {entries.length > 0 && !target && (
            <Button disabled={working !== null} onClick={() => {
              startMerge(into || entries[0].id);
              setMode("merge");
            }}><GitMerge className="size-3.5" />合并到已有条目…</Button>
          )}
          <Button disabled={working !== null} onClick={onReject}><X className="size-3.5" />拒绝</Button>
        </div>
      )}
      {pending && mode === "accept" && (
        <EntryForm
          draft={draft}
          saving={busy}
          submit={target ? "接受并修改这一条" : "接受并新增"}
          onChange={setDraft}
          onSave={() => void onAccept({ ...draft, ...(target ? { revision: target.revision } : {}) }).then((done) => done && setMode(null))}
          onCancel={() => setMode(null)}
        >
          <p className="text-xs text-zinc-400">可以先改一改再接受。</p>
        </EntryForm>
      )}
      {pending && mode === "merge" && (
        <EntryForm
          draft={draft}
          saving={busy}
          submit="合并"
          onChange={setDraft}
          onSave={() => {
            const entry = entries.find((item) => item.id === into);
            if (entry) void onMerge(entry, draft).then((done) => done && setMode(null));
          }}
          onCancel={() => setMode(null)}
        >
          <label className="flex items-center gap-2 text-xs text-zinc-300">
            合并到
            <select className={`${fieldClass} py-1 text-xs`} value={into} onChange={(e) => startMerge(e.target.value)}>
              {entries.map((entry) => <option key={entry.id} value={entry.id}>{entry.title}</option>)}
            </select>
            <span className="text-zinc-500">（下面是合并后的内容，改好再保存）</span>
          </label>
        </EntryForm>
      )}
    </li>
  );
}

/**
 * The user profile: what every agent knows about the user. Basic fields,
 * entries (always shown, or shown on request), the proposals agents made
 * (accept as edited, merge into an entry, reject), versions and export.
 */
export function ProfileDialog({ initialView = "basics", tick, identity, request, onOpenKnowledge, onClose }: {
  initialView?: ProfileView;
  /** Changes with every `user_profile` message: the page reloads. */
  tick: number;
  /** The knowledge bases' OKF identity (`human:<id>`), if set. */
  identity: string | null;
  request: AgentsConnection["request"];
  onOpenKnowledge?: () => void;
  onClose: () => void;
}) {
  const [overview, setOverview] = useState<UserProfileOverview | null>(null);
  const [view, setView] = useState<ProfileView>(initialView);
  const [basics, setBasics] = useState<ProfileBasics | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [historyOf, setHistoryOf] = useState<string | null>(null);
  const [showDecided, setShowDecided] = useState(false);
  const [working, setWorking] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  /** The basics were edited here and not saved: a reload keeps what was typed. */
  const editing = useRef(false);

  useEffect(() => {
    let cancelled = false;
    request<UserProfileOverview>({ type: "profile_get" })
      .then((data) => {
        if (cancelled) return;
        setOverview(data);
        if (!editing.current) setBasics(data.basics);
      })
      .catch((err: Error) => !cancelled && setError(err.message));
    return () => {
      cancelled = true;
    };
  }, [request, tick, reload]);

  const act = async (key: string, task: () => Promise<unknown>, done?: string) => {
    setWorking(key);
    setError(null);
    setNotice(null);
    try {
      await task();
      if (done) setNotice(done);
      return true;
    } catch (err) {
      setError((err as Error).message);
      setReload((value) => value + 1);
      return false;
    } finally {
      setWorking(null);
    }
  };

  const basicsChanged = overview && basics ? PROFILE_FIELDS.some((field) => (basics[field] ?? "") !== (overview.basics[field] ?? "")) : false;
  const saveBasics = () => {
    if (!overview || !basics) return;
    void act("basics", async () => {
      const saved = await request<{ basics: ProfileBasics }>({ type: "profile_set_basics", basics, revision: overview.basicsRevision });
      editing.current = false;
      setBasics(saved.basics);
    }, "基本信息已保存。");
  };

  const saveEntry = (current: Draft) => void act("save", async () => {
    const entry: ProfileEntryInput = { kind: current.kind, title: current.title, body: current.body, visibility: current.visibility };
    await request({ type: "profile_edit_entry", ...(current.id ? { id: current.id, revision: current.revision } : {}), entry });
    setDraft(null);
  });

  const download = () => void act("export", async () => {
    const { markdown } = await request<{ markdown: string }>({ type: "profile_export" });
    const url = URL.createObjectURL(new Blob([markdown], { type: "text/markdown;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `用户资料-${new Date().toISOString().slice(0, 10)}.md`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  const entries = overview?.entries ?? [];
  const pending = (overview?.proposals ?? []).filter((item) => item.status === "pending");
  const decided = (overview?.proposals ?? []).filter((item) => item.status !== "pending");
  const tabs: { id: ProfileView; label: string; count?: number; tone?: string }[] = [
    { id: "basics", label: "基本信息" },
    { id: "entries", label: "条目", count: entries.length },
    { id: "proposals", label: "待确认", count: pending.length, tone: "text-amber-300" },
    ...(overview?.versions ? [{ id: "versions" as const, label: "版本" }] : []),
  ];

  const entryItem = (entry: ProfileEntry) => {
    if (draft?.id === entry.id) {
      return (
        <li key={entry.id} className="p-2">
          <EntryForm draft={draft} saving={working === "save"} onChange={setDraft} onSave={() => saveEntry(draft)} onCancel={() => setDraft(null)} />
        </li>
      );
    }
    const iconButton = (label: string, icon: ReactNode, onClick: () => void, tone = "text-zinc-400 hover:text-white") => (
      <button type="button" aria-label={label} title={label} disabled={working !== null} onClick={onClick} className={`rounded p-1 hover:bg-white/10 disabled:opacity-50 ${tone}`}>
        {icon}
      </button>
    );
    return (
      <li key={entry.id} className="group px-3 py-2">
        <div className="flex items-start gap-2 phone:flex-wrap">
          <span className={`mt-0.5 shrink-0 rounded px-1.5 text-[11px] ${KIND_TONE[entry.kind]}`}>{KIND_TEXT[entry.kind]}</span>
          <div className="min-w-0 flex-1 phone:basis-2/3">
            <div className="flex items-center gap-1.5">
              <span className="min-w-0 truncate text-sm text-zinc-100">{entry.title}</span>
              <span className={`shrink-0 rounded px-1 text-[10px] ${entry.visibility === "on_request" ? "bg-amber-500/15 text-amber-200" : "bg-white/5 text-zinc-400"}`}>
                {VISIBILITY_TEXT[entry.visibility]}
              </span>
            </div>
            <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-zinc-300">{entry.body}</p>
            <p className="mt-0.5 flex flex-wrap gap-x-2 text-[11px] text-zinc-500">
              <span>{time(entry.updated)}</span>
              {entry.source?.agents.length ? <span>来自 {entry.source.agents.join("、")} 的提议</span> : null}
            </p>
          </div>
          {working === entry.id && <Loader2 className="mt-1 size-3.5 shrink-0 animate-spin text-zinc-400" />}
          <span className="flex shrink-0 items-center gap-0.5 opacity-60 group-hover:opacity-100 phone:w-full phone:justify-end pointer-coarse:opacity-100">
            {iconButton("编辑", <Pencil className="size-3.5" />, () => setDraft(draftOf(entry)))}
            {overview?.versions && iconButton("历史版本", <History className="size-3.5" />, () => setHistoryOf(historyOf === entry.id ? null : entry.id))}
            {iconButton(confirm === entry.id ? "再点一次删除" : "删除", <Trash2 className="size-3.5" />, () => {
              if (confirm !== entry.id) {
                setConfirm(entry.id);
                return;
              }
              setConfirm(null);
              void act(entry.id, () => request({ type: "profile_delete_entry", id: entry.id, revision: entry.revision }));
            }, confirm === entry.id ? "text-red-300" : "text-zinc-400 hover:text-white")}
          </span>
        </div>
        {historyOf === entry.id && (
          <div className="mt-2">
            <Versions file={`entries/${entry.id}.md`} request={request} tick={tick} onClose={() => setHistoryOf(null)} />
          </div>
        )}
      </li>
    );
  };

  return (
    <Modal
      title="用户资料"
      wide
      onClose={onClose}
      footer={
        <>
          {error ? <span className="min-w-0 flex-1 text-xs text-red-300">{error}</span> : notice && <span className="min-w-0 flex-1 text-xs text-emerald-300">{notice}</span>}
          <span className="ml-auto" />
          <Button disabled={!overview || working !== null} onClick={download}><Download className="size-3.5" />导出</Button>
          <Button onClick={onClose}>关闭</Button>
        </>
      }
    >
      <p className="text-xs leading-relaxed text-zinc-400">
        关于你的信息，所有 agent 共用：它们按各自的权限（Agent 设置 → 用户资料）在每次对话开始时看到这些内容。只有你能修改；agent 只能提议，你确认后才生效。这些内容会随提示词发给 agent 使用的模型服务商；不想让某个服务商看到的，把用它的 agent 设成“基本”或“不给”。
      </p>

      <div className="flex gap-1 border-b border-white/10">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setView(tab.id)}
            className={`-mb-px border-b-2 px-3 py-1.5 text-xs ${view === tab.id ? "border-sky-400 text-white" : "border-transparent text-zinc-400 hover:text-zinc-200"}`}
          >
            {tab.label}
            {tab.count ? <span className={`ml-1 ${tab.tone ?? "text-zinc-500"}`}>{tab.count}</span> : null}
          </button>
        ))}
      </div>

      {!overview || !basics ? (
        <div className="flex justify-center py-6"><Loader2 className="size-5 animate-spin text-zinc-500" /></div>
      ) : view === "basics" ? (
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            saveBasics();
          }}
        >
          <div className="grid gap-3 sm:grid-cols-2">
            {PROFILE_FIELDS.map((field) => (
              <label key={field} className={`block space-y-1 ${field === "about" || field === "style" ? "sm:col-span-2" : ""}`}>
                <span className="text-xs text-zinc-300">{FIELD_TEXT[field].label}</span>
                <input
                  className={inputClass}
                  value={basics[field] ?? ""}
                  maxLength={PROFILE_LIMITS.field}
                  placeholder={FIELD_TEXT[field].hint}
                  onChange={(e) => {
                    editing.current = true;
                    setBasics({ ...basics, [field]: e.target.value });
                  }}
                />
              </label>
            ))}
          </div>
          <p className="text-[11px] text-zinc-500">权限为“基本”的 agent 只看到称呼、回复语言、时区和地区习惯。</p>
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 text-[11px] text-zinc-500">
              知识库里记录你的身份：{identity ? <code className="text-zinc-300">{identity}</code> : "还没有设置"}（和称呼分开，只用来记来源）
              {onOpenKnowledge && <button type="button" onClick={onOpenKnowledge} className="ml-1 underline hover:text-white">在知识库里设置</button>}
            </span>
            {basicsChanged && (
              <Button onClick={() => {
                editing.current = false;
                setBasics(overview.basics);
              }}>还原</Button>
            )}
            <button type="submit" disabled={!basicsChanged || working !== null} className="inline-flex items-center gap-1.5 rounded-md bg-sky-500 px-3 py-1.5 text-sm text-zinc-950 hover:bg-sky-400 disabled:opacity-50">
              {working === "basics" && <Loader2 className="size-3.5 animate-spin" />}
              保存
            </button>
          </div>
        </form>
      ) : view === "entries" ? (
        <>
          <div className="flex items-center gap-2">
            <p className="min-w-0 flex-1 text-xs text-zinc-500">
              常驻条目放进每个 agent 的提示词（约 {PROFILE_LIMITS.tokens} tokens 以内，放不下的只列标题）；按需条目只给标题，agent 读取时会弹出卡片问你。最多 {PROFILE_LIMITS.entries} 条。
            </p>
            <Button primary disabled={draft !== null} onClick={() => setDraft(emptyDraft())}><Plus className="size-3.5" />新条目</Button>
          </div>
          {draft && !draft.id && <EntryForm draft={draft} saving={working === "save"} onChange={setDraft} onSave={() => saveEntry(draft)} onCancel={() => setDraft(null)} />}
          {entries.length === 0 ? (
            <p className="py-6 text-center text-xs text-zinc-500">还没有条目。例如：“报告默认交 Word”“回复简短，先说结论”，或者按需的“收件地址”。</p>
          ) : (
            <ul className="divide-y divide-white/5 rounded-lg border border-white/10">{entries.map(entryItem)}</ul>
          )}
          {overview.broken.length > 0 && (
            <div className="space-y-1 rounded-lg border border-red-500/30 bg-red-500/5 px-3 py-2 text-xs text-red-200">
              <p className="flex items-center gap-1.5"><TriangleAlert className="size-3.5" />这些条目文件读不了，已跳过：</p>
              {overview.broken.map((item) => <p key={item.id} className="font-mono text-[11px] text-red-200/80">{item.id}：{item.error}</p>)}
            </div>
          )}
        </>
      ) : view === "proposals" ? (
        <>
          <p className="text-xs text-zinc-500">agent 在对话里了解到关于你的事，会在这里提议；你接受（可以先改）、合并到已有条目或拒绝。拒绝过的同样提议不会再来。</p>
          {pending.length === 0 ? (
            <p className="py-6 text-center text-xs text-zinc-500">没有待确认的提议。</p>
          ) : (
            <ul className="divide-y divide-white/5 rounded-lg border border-amber-400/20">
              {pending.map((proposal) => (
                <ProposalItem
                  key={proposal.id}
                  proposal={proposal}
                  entries={entries}
                  working={working}
                  onAccept={(current) => act(proposal.id, () => request({
                    type: "profile_accept",
                    proposal: proposal.id,
                    entry: { kind: current.kind, title: current.title, body: current.body, visibility: current.visibility },
                    ...(current.revision !== undefined ? { revision: current.revision } : {}),
                  }), "已接受。")}
                  onMerge={(into, current) => act(proposal.id, () => request({
                    type: "profile_merge",
                    proposal: proposal.id,
                    into: into.id,
                    revision: into.revision,
                    entry: { kind: current.kind, title: current.title, body: current.body, visibility: current.visibility },
                  }), "已合并。")}
                  onReject={() => void act(proposal.id, () => request({ type: "profile_reject", proposal: proposal.id }), "已拒绝，同样的提议不会再来。")}
                />
              ))}
            </ul>
          )}
          {decided.length > 0 && (
            <div>
              <button type="button" onClick={() => setShowDecided(!showDecided)} className="text-xs text-zinc-400 hover:text-white">
                {showDecided ? "收起" : "看看"}处理过的 {decided.length} 个提议
              </button>
              {showDecided && (
                <ul className="mt-2 divide-y divide-white/5 rounded-lg border border-white/10 opacity-80">
                  {decided.map((proposal) => (
                    <ProposalItem key={proposal.id} proposal={proposal} entries={entries} working={working} onAccept={async () => false} onMerge={async () => false} onReject={() => {}} />
                  ))}
                </ul>
              )}
            </div>
          )}
        </>
      ) : (
        <Versions request={request} tick={tick} />
      )}
    </Modal>
  );
}
