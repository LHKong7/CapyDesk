"use client";

import { ArrowDownToLine, BookOpen, Brain, ChevronDown, ChevronUp, CircleStop, ClipboardList, GitBranchPlus, History, Loader2, MessageSquareShare, TriangleAlert } from "lucide-react";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";

import { SESSION_NOTE_TYPE, SUBSESSION_TASK_TYPE, type SessionNoteDetails, type SubSessionTaskDetails } from "@/lib/agent/approval-shared";
import type { HistoryView } from "@/lib/agent/history-controller";
import type { ChatMessage, ContentBlock, ReviewRecord, TranscriptState } from "@/lib/agent/protocol";
import type { StreamingToolCall } from "@/lib/agent/transcript";
import { splitAttachments } from "@/lib/agent/attachments";

import { RunReportContext } from "@/components/reports/report-context";

import { AttachedFiles, FileLinkContext } from "./attachments";
import { Markdown } from "./markdown";
import { VoiceMessage } from "./recordings";
import { ToolCard } from "./tool-card";

interface HistoryNavigation {
  view: HistoryView;
  available: boolean;
  connected: boolean;
  onBrowse(): void;
  onEarlier(): void;
  onNewer(): void;
  onRetry(): void;
  onLatest(): void;
}

/**
 * CapySpark expands `/skill:name args` (as pi did) into the skill's whole SKILL.md wrapped in
 * <skill …> tags; show which skill was used instead of its full text.
 */
const SKILL_INVOCATION = /^<skill name="([^"]+)" location="[^"]*">\n[\s\S]*?\n<\/skill>\s*/;

function UserText({ text: whole, recordings }: { text: string; recordings: (string | undefined)[] }) {
  const { text, voice, paths, imagesLeftOut } = splitAttachments(whole);
  const skill = SKILL_INVOCATION.exec(text);
  const rest = skill ? text.slice(skill[0].length) : text;
  return (
    <>
      {skill && (
        <p className="flex items-center gap-1.5 text-xs text-sky-200">
          <BookOpen className="size-3.5 shrink-0" /> 使用技能 <span className="font-mono">{skill[1]}</span>
        </p>
      )}
      {rest && <p className="whitespace-pre-wrap break-words">{rest}</p>}
      {voice.map((note, i) => <VoiceMessage key={i} note={note} src={recordings[i]} />)}
      <AttachedFiles paths={paths} />
      {imagesLeftOut > 0 && <p className="text-xs text-amber-200">有 {imagesLeftOut} 张图片太大或格式不对，没有发给模型。</p>}
    </>
  );
}

export function MessageList({
  transcript,
  running,
  historical = false,
  history,
  reviews,
  renderReview,
  footer,
  empty,
}: {
  transcript: TranscriptState;
  running: boolean;
  historical?: boolean;
  history: HistoryNavigation;
  reviews: Record<string, ReviewRecord>;
  renderReview?: (review: ReviewRecord) => ReactNode;
  footer?: ReactNode;
  empty?: ReactNode;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const anchor = useRef<{ id: string; offset: number } | null>(null);
  const seenNavigation = useRef(history.view.navigation.revision);

  const captureAnchor = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const top = el.getBoundingClientRect().top;
    const first = [...el.querySelectorAll<HTMLElement>("[data-message-id]")]
      .find((node) => node.getBoundingClientRect().bottom > top);
    anchor.current = first?.dataset.messageId
      ? { id: first.dataset.messageId, offset: first.getBoundingClientRect().top - top }
      : null;
  }, []);

  const results = useMemo(() => {
    const map = new Map<string, ChatMessage>();
    for (const message of transcript.messages) {
      if (message.role === "toolResult" && message.toolCallId) map.set(message.toolCallId, message);
    }
    return map;
  }, [transcript.messages]);

  // Follow new output unless the user scrolled up to read.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onScroll = () => {
      stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
      captureAnchor();
    };
    el.addEventListener("scroll", onScroll);
    return () => el.removeEventListener("scroll", onScroll);
  }, [captureAnchor]);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const navigation = history.view.navigation;
    if (seenNavigation.current !== navigation.revision) {
      seenNavigation.current = navigation.revision;
      el.scrollTop = navigation.edge === "bottom" ? el.scrollHeight : 0;
      stickToBottom.current = !historical && navigation.edge === "bottom";
    } else if (!historical && stickToBottom.current) {
      el.scrollTop = el.scrollHeight;
    } else if (anchor.current) {
      const previous = anchor.current;
      const node = [...el.querySelectorAll<HTMLElement>("[data-message-id]")]
        .find((element) => element.dataset.messageId === previous.id);
      if (node) el.scrollTop += node.getBoundingClientRect().top - el.getBoundingClientRect().top - previous.offset;
    }
    captureAnchor();
  });

  const visible = transcript.messages.filter(isVisible);
  const lastIsStreamingEmpty =
    !historical && running &&
    transcript.openIndex !== null &&
    transcript.messages[transcript.openIndex]?.role === "assistant" &&
    !hasContent(transcript.messages[transcript.openIndex]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* On phones "浏览历史" is at the start of the messages, so it takes no height from them. */}
      <div className={history.view.active || history.view.error ? "" : "phone:hidden"}><HistoryToolbar {...history} /></div>
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 phone:px-3">
        {!history.view.active && !history.view.error && (
          <div className="-mt-3 mb-2 flex justify-center wide:hidden"><HistoryToolbar {...history} /></div>
        )}
        {visible.length === 0 && (!running || historical) ? (
          empty
        ) : (
          <div className="space-y-4">
            {visible.map((message, i) => {
              const id = message.id ?? `${message.timestamp ?? 0}-${i}`;
              return (
                <div key={id} data-message-id={id}>
                  <Message
                    message={message}
                    transcript={transcript}
                    results={results}
                    running={running}
                    historical={historical}
                    reviews={reviews}
                    renderReview={renderReview}
                  />
                </div>
              );
            })}
            {!historical && (lastIsStreamingEmpty || (running && transcript.openIndex === null)) && <TypingDots />}
          </div>
        )}
      </div>
      {footer && (
        <div aria-label="当前任务状态" className="max-h-[40dvh] shrink-0 space-y-3 phone:max-h-[60%] phone:px-3 overflow-y-auto border-t border-white/10 px-4 py-3">
          {footer}
        </div>
      )}
    </div>
  );
}

function HistoryToolbar({ view, available, connected, onBrowse, onEarlier, onNewer, onRetry, onLatest }: HistoryNavigation) {
  if (!available && !view.active) return null;
  const buttonClass = "inline-flex items-center gap-1 rounded px-2 py-1 text-xs text-zinc-300 hover:bg-white/10 disabled:opacity-40";
  return (
    <div className={`shrink-0 space-y-1 px-3 py-1.5 ${view.active || view.error ? "border-b border-white/10" : "wide:border-b wide:border-white/10"}`} aria-label="聊天历史导航" aria-busy={view.loading}>
      {view.active ? (
        <>
          <div className="flex items-center gap-1">
            <button type="button" onClick={onEarlier} disabled={!connected || view.loading || !view.page?.olderCursor} className={buttonClass}>
              <ChevronUp className="size-3.5" /> 更早
            </button>
            <button type="button" onClick={onNewer} disabled={!connected || view.loading || !view.canLoadNewer} className={buttonClass}>
              <ChevronDown className="size-3.5" /> 更新
            </button>
            {view.loading && <Loader2 className="size-3.5 animate-spin text-zinc-500" aria-label="正在加载历史记录" />}
            <button type="button" onClick={onLatest} className={`${buttonClass} ml-auto text-sky-300`}>
              <ArrowDownToLine className="size-3.5" /> 返回最新
            </button>
          </div>
          <p className="px-2 text-[11px] leading-relaxed text-zinc-500">历史快照，返回最新查看后续进展。</p>
        </>
      ) : (
        <button type="button" onClick={onBrowse} disabled={!connected} className={buttonClass}>
          <History className="size-3.5" /> 浏览历史
        </button>
      )}
      {view.error && (
        <div role="alert" className="flex items-start gap-2 px-2 text-xs text-amber-300">
          <span className="min-w-0 flex-1 break-words">{view.error}</span>
          <button type="button" disabled={!connected || view.loading} onClick={onRetry} className="shrink-0 underline disabled:opacity-40">重试</button>
        </div>
      )}
    </div>
  );
}

function isVisible(message: ChatMessage) {
  if (message.role === "user" || message.role === "assistant") return true;
  if (message.role === "custom") return message.display === true;
  return message.role === "compactionSummary" || message.role === "branchSummary";
}

function hasContent(message: ChatMessage) {
  return typeof message.content === "string" ? message.content.length > 0 : message.content.length > 0;
}

function blocksOf(message: ChatMessage): ContentBlock[] {
  return typeof message.content === "string"
    ? message.content
      ? [{ type: "text", text: message.content }]
      : []
    : message.content;
}

/** A note from another tab of the same agent (session_send): the agent's own message, not the user's. */
function SessionNote({ text, details }: { text: string; details?: SessionNoteDetails }) {
  const marker = /^\[来自「([^」]*)」的留言\]\n?/.exec(text);
  const from = details?.label ? (details.title ? `${details.label} · ${details.title}` : details.label) : marker?.[1] ?? "其他会话";
  return (
    <div className="rounded-md border border-violet-400/20 bg-violet-500/[0.06] px-3 py-2 text-xs leading-relaxed">
      <div className="mb-1 flex items-center gap-1.5 text-[11px] text-violet-300">
        <MessageSquareShare className="size-3.5 shrink-0" />
        <span className="min-w-0 truncate">来自「{from}」的留言</span>
      </div>
      <div className="whitespace-pre-wrap break-words text-zinc-300">{marker ? text.slice(marker[0].length) : text}</div>
    </div>
  );
}

/** A sub-session's task (session_spawn): from the chat that started it, not from the user. */
function SubSessionTask({ text, details }: { text: string; details?: SubSessionTaskDetails }) {
  const marker = /^\[来自「([^」]*)」的子任务「([^」]*)」\]\n?/.exec(text);
  const label = details?.label ?? marker?.[1] ?? "上一个会话";
  const from = details?.conversation ? `${label} · ${details.conversation}` : label;
  const title = details?.title ?? marker?.[2];
  return (
    <div className="rounded-md border border-teal-400/20 bg-teal-500/[0.06] px-3 py-2 text-xs leading-relaxed">
      <div className="mb-1 flex items-center gap-1.5 text-[11px] text-teal-300">
        <GitBranchPlus className="size-3.5 shrink-0" />
        <span className="min-w-0 truncate">来自「{from}」的子任务{title ? `「${title}」` : ""}</span>
      </div>
      <div className="whitespace-pre-wrap break-words text-zinc-300">{marker ? text.slice(marker[0].length) : text}</div>
    </div>
  );
}

function Message({
  message,
  transcript,
  results,
  running,
  historical,
  reviews,
  renderReview,
}: {
  message: ChatMessage;
  transcript: TranscriptState;
  results: Map<string, ChatMessage>;
  running: boolean;
  historical: boolean;
  reviews: Record<string, ReviewRecord>;
  renderReview?: (review: ReviewRecord) => ReactNode;
}) {
  const blocks = blocksOf(message);
  const fileLinks = useContext(FileLinkContext);
  const openReport = useContext(RunReportContext);

  if (message.role === "user") {
    // Persisted messages (not live ones) start a run that has a report.
    const recordings = blocks.filter((block) => block.type === "audio").map((block) => block.url ?? (block.data ? `data:${block.mimeType};base64,${block.data}` : undefined));
    const reportId = openReport && message.id && !message.id.startsWith("live-") ? message.id : null;
    return (
      <div className="group/user flex flex-col items-end gap-0.5">
        <div className="max-w-[85%] space-y-2 rounded-2xl rounded-br-md bg-sky-500/15 px-3.5 py-2.5 text-sm text-zinc-100">
          {blocks.map((block, i) =>
            block.type === "text" ? (
              <UserText key={i} text={block.text} recordings={recordings} />
            ) : block.type === "image" ? (
              // eslint-disable-next-line @next/next/no-img-element -- inline data URLs
              <img
                key={i}
                src={block.url ?? `data:${block.mimeType};base64,${block.data}`}
                alt="附件"
                loading="lazy"
                className="max-h-40 rounded border border-white/10"
              />
            ) : null,
          )}
        </div>
        {reportId && (
          <button
            type="button"
            onClick={() => openReport!(reportId)}
            className="inline-flex items-center gap-1 rounded px-1 text-[11px] text-zinc-500 opacity-0 transition hover:text-sky-300 focus:opacity-100 group-hover/user:opacity-100 pointer-coarse:opacity-100"
          >
            <ClipboardList className="size-3" /> 运行报告
          </button>
        )}
      </div>
    );
  }

  if (message.role === "custom" && message.customType === SESSION_NOTE_TYPE) {
    const text = blocks.map((b) => (b.type === "text" ? b.text : "")).join("");
    return <SessionNote text={text} details={message.details as SessionNoteDetails | undefined} />;
  }

  if (message.role === "custom" && message.customType === SUBSESSION_TASK_TYPE) {
    const text = blocks.map((b) => (b.type === "text" ? b.text : "")).join("");
    return <SubSessionTask text={text} details={message.details as SubSessionTaskDetails | undefined} />;
  }

  if (message.role !== "assistant") {
    const text = blocks.map((b) => (b.type === "text" ? b.text : "")).join("");
    // Group messages delivered from other members: a gray card, not a user bubble.
    return (
      <div className="whitespace-pre-wrap break-words rounded-md border border-white/10 bg-white/[0.03] px-3 py-2 text-xs leading-relaxed text-zinc-400">
        {message.role === "compactionSummary" ? "较早的对话已压缩为摘要。" : text}
      </div>
    );
  }

  return (
    <div className="space-y-2.5 text-sm text-zinc-200">
      {blocks.map((block, i) => {
        if (block.type === "text") return block.text ? <Markdown key={i} text={block.text} canOpenFile={fileLinks?.canOpen} onOpenFile={fileLinks?.open} /> : null;
        if (block.type === "thinking") {
          if (!block.thinking.trim()) return null;
          return (
            <details key={i} className="group rounded-md border border-white/5 bg-white/[0.02] px-3 py-1.5">
              <summary className="flex cursor-pointer list-none items-center gap-1.5 text-xs text-zinc-500">
                <Brain className="size-3.5" /> 思考过程
              </summary>
              <p className="mt-1.5 whitespace-pre-wrap text-xs leading-relaxed text-zinc-400">
                {block.thinking}
              </p>
            </details>
          );
        }
        if (block.type === "toolCall") {
          const review = reviews[block.id];
          return (
            <ToolCard
              key={block.id || i}
              call={block as StreamingToolCall}
              run={transcript.tools[block.id]}
              result={results.get(block.id)}
              interrupted={!running && !historical}
              badge={review && renderReview ? renderReview(review) : undefined}
            />
          );
        }
        return null;
      })}
      {message.stopReason === "aborted" && (
        <div className="flex items-center gap-1.5 text-xs text-zinc-500">
          <CircleStop className="size-3.5" /> 已停止
        </div>
      )}
      {message.stopReason === "error" && message.errorMessage && (
        <div className="flex items-start gap-2 rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-200">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
          <span className="whitespace-pre-wrap break-words">{message.errorMessage}</span>
        </div>
      )}
    </div>
  );
}

function TypingDots() {
  return (
    <div className="flex gap-1 py-1" aria-label="Agent 正在思考">
      {[0, 1, 2].map((i) => (
        <span
          key={i}
          className="size-1.5 animate-bounce rounded-full bg-zinc-500"
          style={{ animationDelay: `${i * 0.15}s` }}
        />
      ))}
    </div>
  );
}
