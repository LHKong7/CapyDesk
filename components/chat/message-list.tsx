"use client";

import { Brain, CircleStop, TriangleAlert } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";

import type { ChatMessage, ContentBlock, ReviewRecord, TranscriptState } from "@/lib/agent/protocol";
import type { StreamingToolCall } from "@/lib/agent/transcript";

import { Markdown } from "./markdown";
import { ToolCard } from "./tool-card";

export function MessageList({
  transcript,
  running,
  reviews,
  renderReview,
  footer,
  empty,
}: {
  transcript: TranscriptState;
  running: boolean;
  reviews: Record<string, ReviewRecord>;
  renderReview?: (review: ReviewRecord) => ReactNode;
  footer?: ReactNode;
  empty?: ReactNode;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);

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
    };
    el.addEventListener("scroll", onScroll);
    return () => el.removeEventListener("scroll", onScroll);
  }, []);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  });

  const visible = transcript.messages.filter(isVisible);
  const lastIsStreamingEmpty =
    running &&
    transcript.openIndex !== null &&
    transcript.messages[transcript.openIndex]?.role === "assistant" &&
    !hasContent(transcript.messages[transcript.openIndex]);

  return (
    <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
      {visible.length === 0 && !running ? (
        empty
      ) : (
        <div className="space-y-4">
          {visible.map((message, i) => (
            <Message
              key={`${message.timestamp ?? 0}-${i}`}
              message={message}
              transcript={transcript}
              results={results}
              running={running}
              reviews={reviews}
              renderReview={renderReview}
            />
          ))}
          {(lastIsStreamingEmpty || (running && transcript.openIndex === null)) && <TypingDots />}
        </div>
      )}
      {footer && <div className="mt-4 space-y-3">{footer}</div>}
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

function Message({
  message,
  transcript,
  results,
  running,
  reviews,
  renderReview,
}: {
  message: ChatMessage;
  transcript: TranscriptState;
  results: Map<string, ChatMessage>;
  running: boolean;
  reviews: Record<string, ReviewRecord>;
  renderReview?: (review: ReviewRecord) => ReactNode;
}) {
  const blocks = blocksOf(message);

  if (message.role === "user") {
    return (
      <div className="flex justify-end">
        <div className="max-w-[85%] space-y-2 rounded-2xl rounded-br-md bg-sky-500/15 px-3.5 py-2.5 text-sm text-zinc-100">
          {blocks.map((block, i) =>
            block.type === "text" ? (
              <p key={i} className="whitespace-pre-wrap break-words">
                {block.text}
              </p>
            ) : block.type === "image" ? (
              // eslint-disable-next-line @next/next/no-img-element -- inline data URLs
              <img
                key={i}
                src={`data:${block.mimeType};base64,${block.data}`}
                alt="附件"
                className="max-h-40 rounded border border-white/10"
              />
            ) : null,
          )}
        </div>
      </div>
    );
  }

  if (message.role !== "assistant") {
    const text = blocks.map((b) => (b.type === "text" ? b.text : "")).join("");
    return (
      <div className="rounded-md border border-white/10 bg-white/[0.03] px-3 py-2 text-xs text-zinc-400">
        {message.role === "compactionSummary" ? "较早的对话已压缩为摘要。" : text}
      </div>
    );
  }

  return (
    <div className="space-y-2.5 text-sm text-zinc-200">
      {blocks.map((block, i) => {
        if (block.type === "text") return block.text ? <Markdown key={i} text={block.text} /> : null;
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
              interrupted={!running}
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
