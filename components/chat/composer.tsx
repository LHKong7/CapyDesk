"use client";

import { ArrowUp, ImagePlus, Loader2, Paperclip, Square, X } from "lucide-react";
import { useContext, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from "react";

import type { ImageContent } from "@earendil-works/pi-ai";

import { hasPhoneKeyboard } from "@/components/use-app-viewport";
import { saidText, withAttachments, withVoice } from "@/lib/agent/attachments";
import type { AudioContent } from "@/lib/agent/audio";
import type { ModelRef } from "@/lib/agent/protocol";
import { appendDictation } from "@/lib/agent/voice";

import { PendingFiles, useAttachments, type UploadFiles } from "./attachments";
import { imageFile, MAX_IMAGES, splitImages, type PendingImage } from "./images";
import { PendingRecordings, useRecordings } from "./recordings";
import { VoiceButton, VoiceContext } from "./voice";

export function Composer({
  running,
  disabled,
  queue,
  onSend,
  onAbort,
  upload,
  model,
}: {
  running: boolean;
  disabled: boolean;
  queue: { steering: string[]; followUp: string[] };
  onSend: (text: string, media: { images: ImageContent[]; audio: AudioContent[] }, behavior: "steer" | "followUp") => boolean;
  onAbort: () => void;
  /** Attach other files (documents): uploaded into the agent's working directory when the message is sent. */
  upload?: UploadFiles;
  /** The chat's model: what it can't see or hear is sent another way. */
  model?: ModelRef | null;
}) {
  const [text, setText] = useState("");
  const [images, setImages] = useState<PendingImage[]>([]);
  const [behavior, setBehavior] = useState<"steer" | "followUp">("steer");
  const [dragging, setDragging] = useState(false);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [voiceNotice, setVoiceNotice] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const attachments = useAttachments(upload);
  const [sending, setSending] = useState(false);
  const voice = useContext(VoiceContext);
  const hears = model?.audio === true;
  // The model that will hear the recording also writes it down, or else the one of the voice settings.
  const { provider, id } = model ?? {};
  const transcribe = useMemo(
    () => voice && ((data: string) => voice.transcribe(data, hears && provider && id ? { provider, id } : undefined)),
    [voice, hears, provider, id],
  );
  const recordings = useRecordings(transcribe);
  const seesNothing = model?.images === false;

  const addFiles = async (incoming: Iterable<File>) => {
    const list = [...incoming];
    const { images: read, others } = await splitImages(list);
    // Without a workspace to upload to, only images can be added.
    if (attachments.enabled) attachments.add(others);
    if (read.length) setImages((current) => [...current, ...read].slice(0, MAX_IMAGES));
  };

  const empty = !text.trim() && images.length === 0 && attachments.files.length === 0 && recordings.items.length === 0;
  const busy = attachments.uploading || voiceBusy || sending;

  /** The message as this model can take it; null when something can't be sent (the reason is shown). */
  const compose = async () => {
    let message = text.trim();
    const spoken = await recordings.settle();
    if (hears) {
      message = withVoice(message, spoken);
    } else {
      // The model was changed after recording: it gets the words.
      if (spoken.some((note) => !note.transcript)) {
        setVoiceNotice("当前模型听不了语音，而有一段录音没有转成文字。换一个能听语音的模型，或者删掉这一段。");
        return null;
      }
      message = spoken.reduce((typed, note) => appendDictation(typed, note.transcript), message);
    }
    const asFiles = seesNothing && attachments.enabled;
    const paths = await attachments.send(asFiles ? images.map(imageFile) : []);
    if (paths === null) return null;
    return {
      message: withAttachments(message, paths),
      images: asFiles ? [] : images.map((image) => image.content),
      audio: hears ? spoken.map(({ data }): AudioContent => ({ type: "audio", data, mimeType: "audio/wav" })) : [],
    };
  };

  const submit = async () => {
    if (disabled || busy || empty) return;
    setSending(true);
    try {
      const ready = await compose();
      if (ready && onSend(ready.message, { images: ready.images, audio: ready.audio }, behavior)) {
        setText("");
        setImages([]);
        setVoiceNotice(null);
        attachments.clear();
        recordings.clear();
      }
    } finally {
      setSending(false);
    }
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    setDragging(false);
    if (!e.dataTransfer.files.length) return;
    e.preventDefault();
    void addFiles(e.dataTransfer.files);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Don't send while an IME (e.g. Chinese input) is composing. A phone's keyboard has no Shift+Enter: there Enter is a new line.
    if (e.key === "Enter" && !e.shiftKey && !hasPhoneKeyboard() && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      void submit();
    }
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...e.clipboardData.files].filter((f) => attachments.enabled || f.type.startsWith("image/"));
    if (files.length) {
      e.preventDefault();
      void addFiles(files);
    }
  };

  const queued = [...queue.steering.map((t) => ({ t, k: "插话" })), ...queue.followUp.map((t) => ({ t, k: "排队" }))];

  return (
    <div
      className={`border-t border-white/10 bg-zinc-900/60 p-3 phone:p-2 ${dragging ? "ring-2 ring-inset ring-sky-500/60" : ""}`}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes("Files") || disabled) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragging(false);
      }}
      onDrop={onDrop}
    >
      {queued.length > 0 && (
        <div className="mb-2 space-y-1">
          {queued.map((q, i) => (
            <div key={i} className="truncate rounded bg-white/5 px-2 py-1 text-xs text-zinc-400">
              <span className="mr-1.5 text-amber-300">{q.k}</span>
              {saidText(q.t)}
            </div>
          ))}
        </div>
      )}

      {images.length > 0 && (
        <div className="mb-2 flex gap-2">
          {images.map((image, i) => (
            <div key={i} className="relative">
              {/* eslint-disable-next-line @next/next/no-img-element -- inline data URLs */}
              <img
                src={`data:${image.content.mimeType};base64,${image.content.data}`}
                alt={image.name || "附件"}
                className="size-14 rounded border border-white/10 object-cover"
              />
              <button
                type="button"
                aria-label="移除图片"
                onClick={() => setImages(images.filter((_, j) => j !== i))}
                className="absolute -right-1.5 -top-1.5 rounded-full bg-zinc-700 p-0.5 text-zinc-200 hover:bg-zinc-600"
              >
                <X className="size-3" />
              </button>
            </div>
          ))}
        </div>
      )}

      {images.length > 0 && seesNothing && (
        <p className="mb-2 text-xs text-amber-200">
          {attachments.enabled
            ? "当前模型看不了图片，图片会作为文件放进工作目录，Agent 只能用工具处理它。想让它直接看，请换一个能看图片的模型。"
            : "当前模型看不了图片。想让它看，请换一个能看图片的模型。"}
        </p>
      )}

      <PendingRecordings
        items={recordings.items}
        disabled={sending}
        onRemove={recordings.remove}
        onToText={(recording, spoken) => {
          setText((typed) => appendDictation(typed, spoken));
          recordings.remove(recording.id);
        }}
      />
      {recordings.items.length > 0 && !hears && <p className="mb-2 text-xs text-amber-200">当前模型听不了语音，会改成文字发送。</p>}

      <PendingFiles files={attachments.files} onRemove={attachments.remove} disabled={attachments.uploading} />
      {attachments.error && <p className="mb-2 text-xs text-red-300">{attachments.error}</p>}
      {voiceNotice && <p className="mb-2 text-xs text-amber-200">{voiceNotice}</p>}

      <div className="rounded-xl border border-white/10 bg-zinc-950 focus-within:border-sky-500/60">
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          rows={Math.min(8, Math.max(2, text.split("\n").length))}
          placeholder={
            running
              ? behavior === "steer"
                ? "插话：Agent 会在当前步骤完成后看到这条消息…"
                : "排队：Agent 完成当前任务后再处理…"
              : "告诉 Agent 要在这台电脑上做什么…"
          }
          disabled={disabled}
          className="block w-full resize-none bg-transparent px-3 pt-2.5 text-sm text-zinc-100 outline-none placeholder:text-zinc-500 disabled:opacity-50"
        />
        <div className="flex items-center gap-1 px-2 pb-2">
          <button
            type="button"
            title={attachments.enabled ? "添加图片或文件，如 Word、Excel、PDF（也可以直接粘贴或拖进来）" : "添加图片（也可以直接粘贴）"}
            aria-label={attachments.enabled ? "添加图片或文件" : "添加图片"}
            onClick={() => fileRef.current?.click()}
            disabled={disabled || attachments.uploading}
            className="rounded-md p-1.5 text-zinc-400 hover:bg-white/10 hover:text-zinc-200 disabled:opacity-40"
          >
            {attachments.enabled ? <Paperclip className="size-4" /> : <ImagePlus className="size-4" />}
          </button>
          <VoiceButton
            text={text}
            setText={setText}
            message={hears && voice?.settings.direct !== false ? recordings : undefined}
            disabled={disabled || sending}
            onBusyChange={setVoiceBusy}
            onNotice={setVoiceNotice}
          />
          {attachments.uploading && (
            <span className="inline-flex items-center gap-1 text-xs text-zinc-400">
              <Loader2 className="size-3 animate-spin" /> 正在上传附件…
            </span>
          )}
          {sending && !attachments.uploading && recordings.items.length > 0 && (
            <span className="inline-flex items-center gap-1 text-xs text-zinc-400">
              <Loader2 className="size-3 animate-spin" /> 等语音转写…
            </span>
          )}
          <input
            ref={fileRef}
            type="file"
            accept={attachments.enabled ? undefined : "image/*"}
            multiple
            hidden
            onChange={(e) => {
              if (e.target.files) void addFiles(e.target.files);
              e.target.value = "";
            }}
          />
          {running && (
            <div className="ml-1 flex rounded-md border border-white/10 p-0.5 text-xs">
              {(["steer", "followUp"] as const).map((b) => (
                <button
                  key={b}
                  type="button"
                  onClick={() => setBehavior(b)}
                  className={`rounded px-2 py-0.5 ${behavior === b ? "bg-white/15 text-zinc-100" : "text-zinc-400 hover:text-zinc-200"}`}
                >
                  {b === "steer" ? "插话" : "排队"}
                </button>
              ))}
            </div>
          )}
          <div className="ml-auto flex items-center gap-1.5">
            {running && (
              <button
                type="button"
                onClick={onAbort}
                title="停止"
                className="inline-flex items-center gap-1 rounded-lg bg-red-500/15 px-2.5 py-1.5 text-xs font-medium text-red-300 hover:bg-red-500/25"
              >
                <Square className="size-3.5 fill-current" /> 停止
              </button>
            )}
            <button
              type="button"
              onClick={() => void submit()}
              disabled={disabled || busy || empty}
              title="发送 (Enter)"
              aria-label="发送"
              className="rounded-lg bg-sky-500 p-1.5 text-zinc-950 hover:bg-sky-400 disabled:opacity-40 pointer-coarse:size-10"
            >
              <ArrowUp className="size-4" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
