"use client";

import { Loader2, Mic, Pause, Play, TextCursorInput, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { clock, type VoiceNote } from "@/lib/agent/attachments";
import { audioSeconds, CLIP_LIMITS } from "@/lib/agent/audio";
import { wavBase64 } from "@/lib/agent/voice";

/** How long sending waits for transcripts still being written; without one, the model only has the recording. */
const TRANSCRIPT_WAIT_MS = 10_000;

/** A recording waiting to be sent. */
export interface Recording {
  id: number;
  /** Base64 WAV. */
  data: string;
  seconds: number;
  /** For playing it here. */
  url: string;
  transcript: { status: "pending" } | { status: "done"; text: string } | { status: "failed"; error: string };
}

/** The voice messages of a composer, written down in the background as they are recorded. */
export function useRecordings(transcribe: ((data: string) => Promise<string>) | null) {
  const [items, setItems] = useState<Recording[]>([]);
  const itemsRef = useRef(items);
  const nextId = useRef(1);
  const waiting = useRef(new Map<number, Promise<Recording["transcript"]>>());

  const update = useCallback((change: (current: Recording[]) => Recording[]) => {
    itemsRef.current = change(itemsRef.current);
    setItems(itemsRef.current);
  }, []);

  const add = useCallback((wav: ArrayBuffer) => {
    const data = wavBase64(wav);
    const id = nextId.current++;
    const recording: Recording = {
      id,
      data,
      seconds: audioSeconds(data.length),
      url: URL.createObjectURL(new Blob([wav], { type: "audio/wav" })),
      transcript: { status: "pending" },
    };
    const writing: Promise<Recording["transcript"]> = (transcribe?.(data) ?? Promise.reject(new Error("不能转写")))
      .then((text) => ({ status: "done" as const, text: text.trim() }), (error: Error) => ({ status: "failed" as const, error: error.message }));
    waiting.current.set(id, writing);
    void writing.then((transcript) => {
      waiting.current.delete(id);
      update((current) => current.map((item) => (item.id === id ? { ...item, transcript } : item)));
    });
    update((current) => [...current, recording]);
  }, [transcribe, update]);

  const remove = useCallback((id: number) => {
    update((current) => current.filter((item) => {
      if (item.id === id) URL.revokeObjectURL(item.url);
      return item.id !== id;
    }));
  }, [update]);

  const clear = useCallback(() => {
    itemsRef.current.forEach((item) => URL.revokeObjectURL(item.url));
    update(() => []);
  }, [update]);
  useEffect(() => () => itemsRef.current.forEach((item) => URL.revokeObjectURL(item.url)), []);

  /** The recordings with their transcripts, as far as those come in time. */
  const settle = useCallback(async (): Promise<(VoiceNote & { data: string })[]> => {
    const ids = itemsRef.current.map((item) => item.id);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(ids.map((id) => waiting.current.get(id))),
      new Promise((resolve) => { timer = setTimeout(resolve, TRANSCRIPT_WAIT_MS); }),
    ]);
    clearTimeout(timer);
    return itemsRef.current.filter((item) => ids.includes(item.id)).map(({ data, seconds, transcript }) => ({
      data, seconds, transcript: transcript.status === "done" ? transcript.text : "",
    }));
  }, []);

  const used = items.reduce((sum, item) => sum + item.seconds, 0);
  return { items, add, remove, clear, settle, secondsLeft: items.length >= CLIP_LIMITS.count ? 0 : Math.max(0, Math.floor(CLIP_LIMITS.seconds - used)) };
}

/** Only one recording plays at a time. */
let playing: HTMLAudioElement | null = null;

/** A play button with progress for one recording; `compact` leaves the progress bar out on phones. */
export function RecordingPlayer({ src, seconds, compact = false, className = "" }: { src: string; seconds: number; compact?: boolean; className?: string }) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [active, setActive] = useState(false);
  const [progress, setProgress] = useState(0);
  const [failed, setFailed] = useState(false);

  const toggle = () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (!audio.paused) return audio.pause();
    if (playing && playing !== audio) playing.pause();
    playing = audio;
    setFailed(false);
    audio.play().catch(() => setFailed(true));
  };

  return (
    <span className={`inline-flex items-center gap-2 ${className}`}>
      <button
        type="button"
        onClick={toggle}
        aria-label={active ? "暂停" : "播放语音"}
        title={failed ? "这段录音放不出来" : active ? "暂停" : "播放语音"}
        className="flex size-7 shrink-0 items-center justify-center rounded-full bg-sky-500/25 text-sky-100 hover:bg-sky-500/40 pointer-coarse:size-9"
      >
        {active ? <Pause className="size-3.5 fill-current" /> : <Play className="ml-0.5 size-3.5 fill-current" />}
      </button>
      <span className={`h-1 w-24 overflow-hidden rounded-full bg-white/15 ${compact ? "phone:hidden" : ""}`} aria-hidden>
        <span className="block h-full rounded-full bg-sky-300" style={{ width: `${Math.min(100, progress * 100)}%` }} />
      </span>
      <span className={`text-xs tabular-nums ${failed ? "text-red-300" : "text-zinc-300"}`}>{failed ? "放不出来" : clock(Math.max(1, seconds))}</span>
      <audio
        ref={audioRef}
        src={src}
        preload="none"
        onPlay={() => setActive(true)}
        onPause={() => setActive(false)}
        onEnded={() => {
          setActive(false);
          setProgress(0);
        }}
        onTimeUpdate={(event) => {
          const { currentTime, duration } = event.currentTarget;
          setProgress(currentTime / (Number.isFinite(duration) && duration > 0 ? duration : Math.max(1, seconds)));
        }}
      />
    </span>
  );
}

/** The recordings waiting in the composer, each with what was heard. */
export function PendingRecordings({ items, onRemove, onToText, disabled }: {
  items: Recording[];
  onRemove: (id: number) => void;
  /** Put the transcript into the text box in place of the recording. */
  onToText: (recording: Recording, text: string) => void;
  disabled?: boolean;
}) {
  if (!items.length) return null;
  return (
    <div className="mb-2 space-y-1.5">
      {items.map((item) => {
        const { transcript } = item;
        return (
          <div key={item.id} className="flex items-start gap-2 rounded-lg border border-sky-400/25 bg-sky-500/10 py-1.5 pl-2 pr-1">
            <RecordingPlayer src={item.url} seconds={item.seconds} compact className="shrink-0" />
            <p className="max-h-16 min-w-0 flex-1 self-center overflow-y-auto break-words text-xs leading-relaxed text-zinc-300">
              {transcript.status === "pending" ? <span className="inline-flex items-center gap-1 text-zinc-500"><Loader2 className="size-3 animate-spin" /> 正在转写…</span>
                : transcript.status === "failed" ? <span className="text-zinc-500" title={transcript.error}>没能转写成文字，模型仍会听录音。</span>
                  : transcript.text || <span className="text-zinc-500">没有听出说了什么。</span>}
            </p>
            {transcript.status === "done" && transcript.text && (
              <button
                type="button"
                disabled={disabled}
                title="改成文字发送：放进输入框，可以修改"
                aria-label="改成文字"
                onClick={() => onToText(item, transcript.text)}
                className="flex shrink-0 items-center justify-center rounded p-1 text-zinc-400 hover:bg-white/10 hover:text-white disabled:opacity-40"
              >
                <TextCursorInput className="size-3.5" />
              </button>
            )}
            <button type="button" disabled={disabled} aria-label="删除这段语音" title="删除这段语音" onClick={() => onRemove(item.id)} className="flex shrink-0 items-center justify-center rounded p-1 text-zinc-400 hover:bg-white/10 hover:text-white disabled:opacity-40">
              <X className="size-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}

/** A sent voice message: the recording when it is kept, and what was said. */
export function VoiceMessage({ note, src }: { note: VoiceNote; src?: string }) {
  return (
    <div className="space-y-1">
      {src ? <RecordingPlayer src={src} seconds={note.seconds} /> : (
        <span className="inline-flex items-center gap-1.5 text-xs text-zinc-400"><Mic className="size-3.5" /> 语音 {clock(note.seconds)}</span>
      )}
      <p className="whitespace-pre-wrap break-words">{note.transcript || <span className="text-xs text-zinc-500">（没有转写出文字）</span>}</p>
    </div>
  );
}
