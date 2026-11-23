"use client";

import { ArrowUp, ChevronRight, ImagePlus, Loader2, MessageSquarePlus, Monitor, Paperclip, Settings2, Square, Users, X } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent, type ReactNode } from "react";

import type { ImageContent } from "@earendil-works/pi-ai";

import { AgentAvatar } from "@/components/agents/agent-avatar";
import { agentActivity } from "@/components/agents/agent-rail";
import { AttachedFiles, PendingFiles, useAttachments, type UploadFiles } from "@/components/chat/attachments";
import { IconButton } from "@/components/chat/chat-panel";
import { isInlineImage, readImage } from "@/components/chat/composer";
import { VoiceButton } from "@/components/chat/voice";
import { Markdown } from "@/components/chat/markdown";
import type { GroupView } from "@/components/use-agents";
import { splitAttachments, withAttachments } from "@/lib/agent/attachments";
import type { AgentSummary } from "@/lib/agent/protocol";
import { memberInstanceId, usageText, type GroupMessage, type GroupSummary, type RunUsage } from "@/lib/group/group-config";

const MAX_IMAGES = 4;

function time(at: number) {
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** The group conversation: the user's messages on the right, members on the left, who is working at the bottom. */
export function GroupChat({
  group,
  view,
  agents,
  connected,
  onPost,
  onStop,
  onNewTopic,
  onOpenSettings,
  onOpenMember,
  onLoadEarlier,
  onShowDesktop,
  canOpenFile,
  onOpenFile,
  upload,
  title,
  headerActions,
}: {
  group: GroupSummary;
  view: GroupView | null;
  agents: AgentSummary[];
  connected: boolean;
  onPost: (text: string, images: ImageContent[]) => boolean;
  onStop: () => void;
  /** "新话题": every member's group conversation starts over. */
  onNewTopic: () => Promise<void>;
  onOpenSettings: () => void;
  /** Open a member's work in this group ("查看工作过程"). */
  onOpenMember: (agentId: string) => void;
  onLoadEarlier: () => Promise<void>;
  onShowDesktop?: () => void;
  /** File paths in members' messages that open in the file panel (the group's workspaces). */
  canOpenFile?: (path: string) => boolean;
  onOpenFile?: (path: string) => void;
  /** Attach files to messages: uploaded into the group workspace (absent: images only). */
  upload?: UploadFiles;
  /** Shown instead of the group name on narrow screens (e.g. the agent and group switcher). */
  title?: ReactNode;
  headerActions?: ReactNode;
}) {
  const byId = useMemo(() => new Map(agents.map((agent) => [agent.id, agent])), [agents]);
  const members = group.members.flatMap((id) => {
    const agent = byId.get(id);
    return agent ? [agent] : [];
  });
  const instanceOf = (agentId: string) => byId.get(memberInstanceId(group.id, agentId));
  const working = group.members.filter((id) => group.working.includes(id) || instanceOf(id)?.status === "running");
  const scroller = useRef<HTMLDivElement>(null);
  const [stick, setStick] = useState(true);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [topic, setTopic] = useState<{ busy: boolean; error?: string } | null>(null);
  const startTopic = async () => {
    setTopic({ busy: true });
    try {
      await onNewTopic();
      setTopic(null);
      setStick(true);
    } catch (error) {
      setTopic({ busy: false, error: (error as Error).message });
    }
  };
  const messages = useMemo(() => view?.messages ?? [], [view?.messages]);
  const lastSeq = messages.at(-1)?.seq;
  /** What each round's answers (among the loaded messages) used together. */
  const roundUsage = useMemo(() => {
    const totals = new Map<number, RunUsage & { replies: number }>();
    for (const message of messages) {
      if (!message.usage) continue;
      const total = totals.get(message.round) ?? { tokens: 0, cost: 0, replies: 0 };
      totals.set(message.round, {
        tokens: total.tokens + message.usage.tokens,
        cost: total.cost + message.usage.cost,
        replies: total.replies + 1,
      });
    }
    return totals;
  }, [messages]);

  useLayoutEffect(() => {
    if (stick && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  }, [lastSeq, stick, working.length]);

  const loadEarlier = async () => {
    const element = scroller.current;
    const before = element ? element.scrollHeight - element.scrollTop : 0;
    setLoadingEarlier(true);
    try {
      await onLoadEarlier();
    } finally {
      setLoadingEarlier(false);
      requestAnimationFrame(() => {
        if (element) element.scrollTop = element.scrollHeight - before;
      });
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-zinc-950">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-white/10 bg-zinc-900/80 px-3">
        {title && <span className="min-w-0 md:hidden">{title}</span>}
        <span className={`min-w-0 items-center gap-2 ${title ? "hidden md:flex" : "flex"}`}>
          <Users className="size-4 shrink-0 text-sky-300" />
          <span className="truncate font-semibold tracking-tight">{group.name}</span>
        </span>
        <span className="flex shrink-0 -space-x-1.5">
          {members.slice(0, 5).map((agent) => (
            <span key={agent.id} className={working.includes(agent.id) ? "rounded-full ring-2 ring-sky-400" : ""}>
              <AgentAvatar name={agent.name} avatar={agent.avatar} size="sm" />
            </span>
          ))}
        </span>
        <div className="ml-auto flex items-center gap-0.5">
          {headerActions}
          {working.length > 0 && (
            <IconButton title="停止整个群" onClick={onStop}>
              <Square className="size-4 fill-current" />
            </IconButton>
          )}
          <IconButton title="新话题" onClick={() => setTopic(topic ? null : { busy: false })}>
            <MessageSquarePlus className="size-4" />
          </IconButton>
          <IconButton title="群设置" onClick={onOpenSettings}>
            <Settings2 className="size-4" />
          </IconButton>
          {onShowDesktop && (
            <IconButton title="查看桌面" onClick={onShowDesktop} className="md:hidden">
              <Monitor className="size-4" />
            </IconButton>
          )}
        </div>
      </header>
      {topic && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-white/10 bg-zinc-900 px-3 py-2 text-xs text-zinc-300">
          <span className="min-w-0 flex-1">
            开始新话题？所有成员停止工作，群里的会话重新开始：之前的消息仍然显示，但不再发给成员。群工作区和群笔记保留。
            {topic.error && <span className="text-red-300"> {topic.error}</span>}
          </span>
          <button type="button" disabled={topic.busy || !connected} onClick={() => void startTopic()} className="rounded-md bg-sky-500 px-2.5 py-1 font-medium text-zinc-950 disabled:opacity-50">
            {topic.busy ? "正在重置…" : "开始新话题"}
          </button>
          <button type="button" disabled={topic.busy} onClick={() => setTopic(null)} className="rounded-md px-2.5 py-1 text-zinc-400 hover:bg-white/5 hover:text-zinc-200">
            取消
          </button>
        </div>
      )}

      <div
        ref={scroller}
        className="min-h-0 flex-1 space-y-4 overflow-y-auto px-3 py-4"
        onScroll={(event) => {
          const element = event.currentTarget;
          setStick(element.scrollHeight - element.scrollTop - element.clientHeight < 40);
        }}
      >
        {view?.hasEarlier && (
          <div className="flex justify-center">
            <button type="button" disabled={loadingEarlier || !connected} onClick={() => void loadEarlier()} className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs text-zinc-400 hover:bg-white/5 hover:text-zinc-200 disabled:opacity-50">
              {loadingEarlier && <Loader2 className="size-3 animate-spin" />} 更早的消息
            </button>
          </div>
        )}
        {view && !view.loaded && <div className="flex justify-center py-6 text-zinc-500"><Loader2 className="size-5 animate-spin" /></div>}
        {view?.loaded && !messages.length && (
          <div className="mx-auto max-w-sm py-10 text-center text-sm leading-relaxed text-zinc-500">
            在这里和群成员一起工作。没有 @ 任何人的消息由{group.replyMode === "mentioned" ? "被 @ 的成员" : `主持人 ${byId.get(group.host)?.name ?? ""}`}回答；输入 @ 可以指定成员。
          </div>
        )}
        {messages.map((message, i) => {
          // After a round's last loaded message: what its answers used together.
          const total = messages[i + 1]?.round !== message.round ? roundUsage.get(message.round) : undefined;
          return (
            <div key={message.seq} className="space-y-4">
              <GroupMessageView message={message} agent={byId.get(message.from)} onOpenMember={onOpenMember} canOpenFile={canOpenFile} onOpenFile={onOpenFile} />
              {total && total.replies > 1 && (
                <p className="text-center text-[10px] text-zinc-600">本轮 {total.replies} 次回答，共 {usageText(total)}</p>
              )}
            </div>
          );
        })}
        {working.map((agentId) => {
          const agent = byId.get(agentId);
          const instance = instanceOf(agentId);
          if (!agent) return null;
          return (
            <button
              key={agentId}
              type="button"
              onClick={() => onOpenMember(agentId)}
              className="flex w-full items-center gap-2 rounded-lg px-1 py-1 text-left text-xs text-zinc-400 hover:bg-white/5"
            >
              <AgentAvatar name={agent.name} avatar={agent.avatar} size="sm" />
              <span className="text-zinc-300">{agent.name}</span>
              <Loader2 className="size-3 animate-spin text-sky-300" />
              <span className="min-w-0 truncate">
                {group.queued.includes(agentId) ? "等待运行名额" : instance ? `工作中…${instance.status === "running" ? ` ${agentActivity(instance)}` : ""}` : "工作中…"}
                {group.backlog?.[agentId] ? ` · 还有 ${group.backlog[agentId]} 条排队` : ""}
              </span>
              <ChevronRight className="ml-auto size-3.5 shrink-0" />
            </button>
          );
        })}
      </div>

      <GroupComposer members={members} disabled={!connected} onSend={onPost} upload={upload} />
    </div>
  );
}

function GroupMessageView({ message, agent, onOpenMember, canOpenFile, onOpenFile }: {
  message: GroupMessage;
  agent?: AgentSummary;
  onOpenMember: (agentId: string) => void;
  canOpenFile?: (path: string) => boolean;
  onOpenFile?: (path: string) => void;
}) {
  if (message.from === "system" && message.topic) {
    return (
      <div className="space-y-1 py-1">
        <div className="flex items-center gap-3 text-xs font-medium text-sky-300">
          <span className="h-px flex-1 bg-sky-400/30" />
          新话题 · {time(message.at)}
          <span className="h-px flex-1 bg-sky-400/30" />
        </div>
        <p className="text-center text-[11px] text-zinc-500">{message.text.replace(/^新话题：/, "")}</p>
      </div>
    );
  }
  if (message.from === "system") {
    return (
      <div className="flex justify-center">
        <span className="rounded-full bg-white/5 px-3 py-1 text-center text-xs text-zinc-400">{message.text}</span>
      </div>
    );
  }
  const images = message.images?.map((image, i) => (
    // eslint-disable-next-line @next/next/no-img-element -- immutable media URLs
    <img key={i} src={image.url} alt="附件" loading="lazy" className="max-h-40 rounded border border-white/10" />
  ));
  if (message.from === "user") {
    const { text, paths } = splitAttachments(message.text);
    return (
      <div className="flex flex-col items-end gap-1">
        <div className="max-w-[85%] space-y-2 whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-sky-500/15 px-3.5 py-2.5 text-sm text-zinc-100">
          {text && <div>{text}</div>}
          <AttachedFiles paths={paths} />
          {images}
        </div>
        <span className="text-[10px] text-zinc-600">{time(message.at)}</span>
      </div>
    );
  }
  const name = agent?.name ?? "已移除的成员";
  return (
    <div className="flex gap-2.5">
      <AgentAvatar name={name} avatar={agent?.avatar ?? { color: "#71717a" }} />
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex items-baseline gap-2 text-xs">
          <span className="font-medium text-zinc-200">{name}</span>
          <span className="text-zinc-600">{time(message.at)}</span>
          {message.usage && <span className="text-zinc-600" title="这次回答用的 tokens 和费用">{usageText(message.usage)}</span>}
        </div>
        <div className="text-sm text-zinc-200"><Markdown text={message.text} canOpenFile={canOpenFile} onOpenFile={onOpenFile} /></div>
        {images}
        {message.instance && agent && (
          <button type="button" onClick={() => onOpenMember(message.from)} className="inline-flex items-center gap-1 text-xs text-sky-300 hover:text-sky-200">
            <ChevronRight className="size-3" /> 查看工作过程
          </button>
        )}
      </div>
    </div>
  );
}

/** The text before the caret, if it ends in an "@…" being typed. */
function mentionQuery(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const at = before.lastIndexOf("@");
  if (at === -1) return null;
  const query = before.slice(at + 1);
  if (query.length > 40 || /\s/.test(query) || (at > 0 && /[A-Za-z0-9_]/.test(before[at - 1]))) return null;
  return { start: at, query };
}

function GroupComposer({ members, disabled, onSend, upload }: {
  members: AgentSummary[];
  disabled: boolean;
  onSend: (text: string, images: ImageContent[]) => boolean;
  upload?: UploadFiles;
}) {
  const [text, setText] = useState("");
  const [images, setImages] = useState<ImageContent[]>([]);
  const [dragging, setDragging] = useState(false);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [voiceNotice, setVoiceNotice] = useState<string | null>(null);
  const attachments = useAttachments(upload);
  const [mention, setMention] = useState<{ start: number; query: string; index: number } | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const caretAfter = useRef<number | null>(null);

  const options = mention
    ? members.filter((member) => member.name.toLowerCase().includes(mention.query.toLowerCase())).slice(0, 8)
    : [];

  useEffect(() => {
    if (caretAfter.current === null || !area.current) return;
    area.current.setSelectionRange(caretAfter.current, caretAfter.current);
    caretAfter.current = null;
  }, [text]);

  const pick = (member: AgentSummary) => {
    if (!mention) return;
    const caret = area.current?.selectionStart ?? text.length;
    const next = `${text.slice(0, mention.start)}@${member.name} ${text.slice(caret)}`;
    caretAfter.current = mention.start + member.name.length + 2;
    setText(next);
    setMention(null);
    area.current?.focus();
  };

  const update = (value: string, caret: number) => {
    setText(value);
    const query = mentionQuery(value, caret);
    setMention(query ? { ...query, index: 0 } : null);
  };

  const addFiles = async (files: Iterable<File>) => {
    const list = [...files];
    const asImages = attachments.enabled ? list.filter(isInlineImage) : list;
    if (attachments.enabled) attachments.add(list.filter((file) => !isInlineImage(file)));
    const read = (await Promise.all(asImages.map(readImage))).filter(Boolean) as ImageContent[];
    if (read.length) setImages((current) => [...current, ...read].slice(0, MAX_IMAGES));
  };

  const empty = !text.trim() && !images.length && !attachments.files.length;
  const submit = async () => {
    if (disabled || attachments.uploading || voiceBusy || empty) return;
    const paths = await attachments.send();
    if (paths === null) return;
    if (onSend(withAttachments(text.trim(), paths), images)) {
      setText("");
      setImages([]);
      setMention(null);
      attachments.clear();
    }
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    setDragging(false);
    if (!event.dataTransfer.files.length) return;
    event.preventDefault();
    void addFiles(event.dataTransfer.files);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (mention && options.length) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        setMention({ ...mention, index: (mention.index + step + options.length) % options.length });
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        pick(options[mention.index] ?? options[0]);
        return;
      }
      if (event.key === "Escape") {
        setMention(null);
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      void submit();
    }
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...event.clipboardData.files].filter((file) => attachments.enabled || file.type.startsWith("image/"));
    if (files.length) {
      event.preventDefault();
      void addFiles(files);
    }
  };

  return (
    <div
      className={`relative border-t border-white/10 bg-zinc-900/60 p-3 ${dragging ? "ring-2 ring-inset ring-sky-500/60" : ""}`}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("Files") || disabled) return;
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(event) => {
        if (event.currentTarget === event.target) setDragging(false);
      }}
      onDrop={onDrop}
    >
      {mention && options.length > 0 && (
        <div role="listbox" aria-label="提及成员" className="absolute bottom-full left-3 z-20 mb-1 w-64 rounded-lg border border-white/10 bg-zinc-900 p-1 shadow-2xl">
          {options.map((member, i) => (
            <button
              key={member.id}
              type="button"
              role="option"
              aria-selected={i === mention.index}
              onMouseDown={(event) => {
                event.preventDefault();
                pick(member);
              }}
              className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm ${i === mention.index ? "bg-white/10" : "hover:bg-white/5"}`}
            >
              <AgentAvatar name={member.name} avatar={member.avatar} size="sm" />
              <span className="min-w-0 flex-1 truncate text-zinc-100">{member.name}</span>
              {member.description && <span className="max-w-28 truncate text-xs text-zinc-500">{member.description}</span>}
            </button>
          ))}
        </div>
      )}
      {images.length > 0 && (
        <div className="mb-2 flex gap-2">
          {images.map((image, i) => (
            <div key={i} className="relative">
              {/* eslint-disable-next-line @next/next/no-img-element -- inline data URL */}
              <img src={`data:${image.mimeType};base64,${image.data}`} alt="附件" className="size-14 rounded border border-white/10 object-cover" />
              <button type="button" aria-label="移除图片" onClick={() => setImages(images.filter((_, j) => j !== i))} className="absolute -right-1.5 -top-1.5 rounded-full bg-zinc-800 p-0.5 text-zinc-300 hover:text-white">
                <X className="size-3" />
              </button>
            </div>
          ))}
        </div>
      )}
      <PendingFiles files={attachments.files} onRemove={attachments.remove} disabled={attachments.uploading} />
      {attachments.error && <p className="mb-2 text-xs text-red-300">{attachments.error}</p>}
      {voiceNotice && <p className="mb-2 text-xs text-amber-200">{voiceNotice}</p>}
      {attachments.uploading && (
        <p className="mb-2 inline-flex items-center gap-1 text-xs text-zinc-400"><Loader2 className="size-3 animate-spin" /> 正在上传附件…</p>
      )}
      <div className="flex items-end gap-2 rounded-xl border border-white/10 bg-zinc-950 px-3 py-2 focus-within:border-sky-500/60">
        <textarea
          ref={area}
          rows={2}
          value={text}
          disabled={disabled}
          placeholder="发消息给群成员，输入 @ 指定谁来回答…"
          onChange={(event) => update(event.target.value, event.target.selectionStart)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          onBlur={() => setMention(null)}
          className="max-h-40 min-h-10 flex-1 resize-none bg-transparent text-sm text-zinc-100 outline-none placeholder:text-zinc-600"
        />
        <button
          type="button"
          title={attachments.enabled ? "附加图片或文件（文件会保存到群工作区）" : "附加图片"}
          aria-label={attachments.enabled ? "附加图片或文件" : "附加图片"}
          disabled={attachments.uploading}
          onClick={() => fileRef.current?.click()}
          className="text-zinc-400 hover:text-white disabled:opacity-40"
        >
          {attachments.enabled ? <Paperclip className="size-4" /> : <ImagePlus className="size-4" />}
        </button>
        <VoiceButton text={text} setText={setText} disabled={disabled} onBusyChange={setVoiceBusy} onNotice={setVoiceNotice} />
        <button
          type="button"
          title="发送"
          aria-label="发送"
          disabled={disabled || attachments.uploading || voiceBusy || empty}
          onClick={() => void submit()}
          className="inline-flex size-8 items-center justify-center rounded-lg bg-sky-500 text-zinc-950 disabled:opacity-40"
        >
          <ArrowUp className="size-4" />
        </button>
        <input
          ref={fileRef}
          type="file"
          accept={attachments.enabled ? undefined : "image/png,image/jpeg,image/gif,image/webp"}
          multiple
          hidden
          onChange={(event) => {
            if (event.target.files) void addFiles(event.target.files);
            event.target.value = "";
          }}
        />
      </div>
    </div>
  );
}
