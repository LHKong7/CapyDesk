"use client";

import { Check, Loader2, MessageSquare, Pencil, Search, SquareArrowOutUpRight, Trash2, X } from "lucide-react";
import { useEffect, useState } from "react";

import { Button, inputClass, Modal } from "@/components/agents/agent-settings";
import type { AgentsConnection } from "@/components/use-agents";
import { hasPhoneKeyboard } from "@/components/use-app-viewport";
import type { SessionInfo, SessionMatch } from "@/lib/agent/protocol";

/** "14:30" today, "昨天 14:30", "11月3日", "2025年11月3日". */
export function shortTime(time: number, now = Date.now()): string {
  const date = new Date(time);
  const today = new Date(now);
  const clock = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  if (time >= startOfToday) return clock;
  if (time >= startOfToday - 86_400_000) return `昨天 ${clock}`;
  if (date.getFullYear() === today.getFullYear()) return `${date.getMonth() + 1}月${date.getDate()}日`;
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
}

function sizeText(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** The query in a snippet, marked. */
function Highlight({ text, query }: { text: string; query: string }) {
  const at = text.toLowerCase().indexOf(query.toLowerCase());
  if (!query || at === -1) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <mark className="rounded bg-amber-300/30 px-0.5 text-amber-100">{text.slice(at, at + query.length)}</mark>
      {text.slice(at + query.length)}
    </>
  );
}

/**
 * An agent's earlier conversations: search, continue, rename or delete one.
 * Continuing one opens it in this tab, or, while this tab works, in a new
 * one; a conversation open in another tab switches to that tab.
 */
export function SessionsDialog({ agentId, agentName, request, busy, tabNames = {}, canOpenTab = false, onOpened, onOpenInTab, onClose }: {
  /** The agent, or the chat tab the dialog was opened from. */
  agentId: string;
  agentName: string;
  request: AgentsConnection["request"];
  /** This tab is working: a conversation opens in a new tab. */
  busy: boolean;
  /** The agent's open tabs by id, as they are named ("会话 2 · 标题"). */
  tabNames?: Record<string, string>;
  /** Another tab may be opened. */
  canOpenTab?: boolean;
  /** A conversation was opened: in this tab, or in `tab`. */
  onOpened: (tab?: string) => void;
  /** Open a conversation in a new tab; absent: not offered. */
  onOpenInTab?: (sessionId: string) => void;
  onClose: () => void;
}) {
  const [list, setList] = useState<{ sessions: SessionInfo[]; current: string | null; open?: Record<string, string> } | null>(null);
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<{ query: string; items: SessionMatch[] } | null>(null);
  const [searching, setSearching] = useState(false);
  const [working, setWorking] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; title: string } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let cancelled = false;
    request<{ sessions: SessionInfo[]; current: string | null; open?: Record<string, string> }>({ type: "list_sessions", agentId })
      .then((data) => !cancelled && setList(data))
      .catch((err: Error) => !cancelled && setError(err.message));
    return () => {
      cancelled = true;
    };
  }, [request, agentId, revision]);

  useEffect(() => {
    const text = query.trim();
    if (!text) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      setSearching(true);
      request<{ matches: SessionMatch[] }>({ type: "search_sessions", agentId, query: text })
        .then((data) => !cancelled && setMatches({ query: text, items: data.matches }))
        .catch((err: Error) => !cancelled && setError(err.message))
        .finally(() => !cancelled && setSearching(false));
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [request, agentId, query]);

  const act = async (id: string, task: () => Promise<unknown>) => {
    setWorking(id);
    setError(null);
    try {
      await task();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setWorking(null);
    }
  };

  const open = (sessionId: string) => act(sessionId, async () => {
    // Open in another tab: go there.
    const holder = list?.open?.[sessionId];
    if (holder && holder !== agentId) {
      onOpened(holder);
      onClose();
      return;
    }
    const reply = await request<{ tab?: string } | undefined>({ type: "open_session", agentId, sessionId });
    onOpened(reply?.tab);
    onClose();
  });

  const current = list?.current ?? null;
  /** The other tab a conversation is open in, if any. */
  const openIn = (sessionId: string) => {
    const tab = list?.open?.[sessionId];
    return tab && tab !== agentId ? tab : null;
  };
  const titles = new Map((list?.sessions ?? []).map((session) => [session.id, session.title]));
  const showingSearch = query.trim().length > 0;

  return (
    <Modal
      title={`历史会话 · ${agentName}`}
      onClose={onClose}
      footer={
        <>
          {error && <span className="min-w-0 flex-1 text-xs text-red-300">{error}</span>}
          {busy && !error && <span className="min-w-0 flex-1 text-xs text-amber-200">这个标签页正在工作：打开的会话会出现在新标签页里。</span>}
          <span className="ml-auto" />
          <Button onClick={onClose}>关闭</Button>
        </>
      }
    >
      <label className="relative block">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-zinc-500" />
        <input
          className={`${inputClass} pl-8`}
          placeholder="搜索所有会话里的消息"
          value={query}
          // On a phone it would bring up the keyboard over the list.
          autoFocus={!hasPhoneKeyboard()}
          onChange={(e) => setQuery(e.target.value)}
        />
        {query && (
          <button type="button" aria-label="清除" onClick={() => setQuery("")} className="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-zinc-200">
            <X className="size-3.5" />
          </button>
        )}
      </label>

      {showingSearch ? (
        <section className="space-y-2">
          <div className="flex items-center gap-2 text-xs text-zinc-500">
            {searching ? <Loader2 className="size-3.5 animate-spin" /> : null}
            {matches && matches.query === query.trim() ? `${matches.items.length} 个会话里有“${matches.query}”` : "正在搜索…"}
          </div>
          <ul className="space-y-2">
            {matches?.query === query.trim() && matches.items.map((match) => (
              <li key={match.sessionId} className="rounded-lg border border-white/10">
                <button
                  type="button"
                  disabled={working !== null || match.sessionId === current}
                  onClick={() => void open(match.sessionId)}
                  className="w-full px-3 py-2 text-left hover:bg-white/5 disabled:cursor-default disabled:hover:bg-transparent"
                >
                  <div className="flex items-center gap-2 text-sm">
                    <span className="min-w-0 flex-1 truncate text-zinc-100">{titles.get(match.sessionId) ?? match.title}</span>
                    {match.sessionId === current ? <span className="text-[11px] text-sky-300">当前</span>
                      : openIn(match.sessionId) ? <span className="text-[11px] text-violet-300">在「{tabNames[openIn(match.sessionId)!] ?? "另一个标签页"}」</span>
                      : <span className="text-[11px] text-zinc-500">{shortTime(match.updatedAt)}</span>}
                    {working === match.sessionId && <Loader2 className="size-3.5 animate-spin text-zinc-400" />}
                  </div>
                  <ul className="mt-1 space-y-0.5">
                    {match.hits.map((hit) => (
                      <li key={hit.entryId} className="line-clamp-2 text-xs text-zinc-400">
                        <span className="mr-1 text-zinc-500">{hit.role === "assistant" ? "Agent：" : hit.role === "custom" ? "消息：" : "你："}</span>
                        <Highlight text={hit.snippet} query={matches.query} />
                      </li>
                    ))}
                  </ul>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : !list ? (
        <div className="flex justify-center py-6"><Loader2 className="size-5 animate-spin text-zinc-500" /></div>
      ) : list.sessions.length === 0 ? (
        <p className="py-6 text-center text-xs text-zinc-500">还没有会话。</p>
      ) : (
        <ul className="divide-y divide-white/5 rounded-lg border border-white/10">
          {list.sessions.map((session) => {
            const isCurrent = session.id === current;
            const elsewhere = openIn(session.id);
            const renaming = editing?.id === session.id;
            return (
              <li key={session.id} className="group flex items-center gap-2 px-3 py-2">
                <MessageSquare className={`size-4 shrink-0 ${isCurrent ? "text-sky-300" : "text-zinc-500"}`} />
                {renaming ? (
                  <form
                    className="flex min-w-0 flex-1 items-center gap-1"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void act(session.id, async () => {
                        await request({ type: "rename_session", agentId, sessionId: session.id, title: editing.title });
                        setEditing(null);
                        setRevision((value) => value + 1);
                      });
                    }}
                  >
                    <input className={`${inputClass} py-1`} value={editing.title} autoFocus maxLength={100} placeholder={session.named ? "留空则用第一条消息" : session.title} onChange={(e) => setEditing({ id: session.id, title: e.target.value })} />
                    <button type="submit" aria-label="保存标题" className="rounded p-1 text-emerald-300 hover:bg-white/10"><Check className="size-4" /></button>
                    <button type="button" aria-label="取消" onClick={() => setEditing(null)} className="rounded p-1 text-zinc-400 hover:bg-white/10"><X className="size-4" /></button>
                  </form>
                ) : (
                  <button
                    type="button"
                    disabled={isCurrent || working !== null}
                    onClick={() => void open(session.id)}
                    title={isCurrent ? "正在进行的会话" : elsewhere ? "切换到这个会话所在的标签页" : busy ? "在新标签页里继续这个会话" : "继续这个会话"}
                    className="min-w-0 flex-1 text-left disabled:cursor-default"
                  >
                    <span className="flex items-center gap-2">
                      <span className="min-w-0 truncate text-sm text-zinc-100">{session.title}</span>
                      {isCurrent && <span className="shrink-0 rounded bg-sky-500/15 px-1.5 text-[11px] text-sky-300">当前</span>}
                      {elsewhere && <span className="shrink-0 truncate rounded bg-violet-500/15 px-1.5 text-[11px] text-violet-300">在「{tabNames[elsewhere] ?? "另一个标签页"}」</span>}
                    </span>
                    <span className="block text-[11px] text-zinc-500">
                      {shortTime(session.updatedAt)} · 开始于 {shortTime(session.createdAt)} · {sizeText(session.size)}
                    </span>
                  </button>
                )}
                {working === session.id && <Loader2 className="size-3.5 shrink-0 animate-spin text-zinc-400" />}
                {!renaming && (
                  <span className="flex shrink-0 items-center gap-0.5 opacity-60 group-hover:opacity-100 pointer-coarse:opacity-100">
                    {onOpenInTab && !isCurrent && !elsewhere && canOpenTab && (
                      <button
                        type="button"
                        aria-label="在新标签页打开"
                        title="在新标签页打开"
                        disabled={working !== null}
                        onClick={() => {
                          onOpenInTab(session.id);
                          onClose();
                        }}
                        className="rounded p-1 text-zinc-400 hover:bg-white/10 hover:text-white"
                      >
                        <SquareArrowOutUpRight className="size-3.5" />
                      </button>
                    )}
                    <button type="button" aria-label="重命名" title="重命名" onClick={() => setEditing({ id: session.id, title: session.named ? session.title : "" })} className="rounded p-1 text-zinc-400 hover:bg-white/10 hover:text-white">
                      <Pencil className="size-3.5" />
                    </button>
                    {!isCurrent && !elsewhere && (
                      <button
                        type="button"
                        aria-label="删除"
                        title={confirmDelete === session.id ? "再点一次确认删除（移到回收站）" : "删除"}
                        onClick={() => {
                          if (confirmDelete !== session.id) {
                            setConfirmDelete(session.id);
                            return;
                          }
                          setConfirmDelete(null);
                          void act(session.id, async () => {
                            await request({ type: "delete_session", agentId, sessionId: session.id });
                            setRevision((value) => value + 1);
                          });
                        }}
                        className={`rounded p-1 hover:bg-white/10 ${confirmDelete === session.id ? "text-red-300" : "text-zinc-400 hover:text-white"}`}
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                    )}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <p className="text-xs text-zinc-500">打开旧会话后接着聊，agent 会带着那次对话的上下文继续。删除的会话移到 .capydesk/trash/sessions/。</p>
    </Modal>
  );
}
