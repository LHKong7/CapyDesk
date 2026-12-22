"use client";

import {
  AppWindow,
  Archive,
  BookOpenText,
  Brain,
  Calculator,
  Camera,
  Check,
  ChevronRight,
  ChevronsUpDown,
  Command,
  FilePen,
  FilePlus,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  GitBranchPlus,
  GitMerge,
  Globe,
  History,
  Hourglass,
  Keyboard,
  Library,
  Lightbulb,
  Loader2,
  MessageSquareShare,
  MousePointer2,
  MousePointerClick,
  Move,
  MoveVertical,
  PanelsTopLeft,
  Rows3,
  ScanText,
  ScrollText,
  Search,
  SquareTerminal,
  TextCursorInput,
  Undo2,
  UserPen,
  UserRound,
  Wrench,
  X,
  type LucideIcon,
} from "lucide-react";
import { createContext, useContext, useState, type ReactNode } from "react";

import type { ChatMessage, ContentBlock, ToolRun } from "@/lib/agent/protocol";
import { describeTool } from "@/lib/agent/tool-meta";
import type { StreamingToolCall } from "@/lib/agent/transcript";

const ICONS: Record<string, LucideIcon> = {
  bash: SquareTerminal,
  read: FileText,
  write: FilePen,
  edit: FilePen,
  read_document: FileText,
  edit_document: FilePen,
  edit_spreadsheet: FileSpreadsheet,
  create_document: FilePlus,
  grep: Search,
  find: Search,
  ls: FolderOpen,
  screenshot: Camera,
  click: MousePointerClick,
  type_text: Keyboard,
  press_keys: Command,
  scroll: MoveVertical,
  drag: Move,
  move_mouse: MousePointer2,
  open_app: AppWindow,
  wait: Hourglass,
  browser_navigate: Globe,
  browser_snapshot: ScanText,
  browser_click: MousePointerClick,
  browser_type: TextCursorInput,
  browser_select: ChevronsUpDown,
  browser_scroll: MoveVertical,
  browser_press: Command,
  browser_screenshot: Camera,
  browser_tabs: PanelsTopLeft,
  knowledge_load: Library,
  knowledge_search: Search,
  knowledge_read: BookOpenText,
  knowledge_compute: Calculator,
  sessions_list: Rows3,
  session_send: MessageSquareShare,
  session_spawn: GitBranchPlus,
  session_wait: GitMerge,
  memory_save: Brain,
  memory_forget: Archive,
  memory_search: Search,
  session_search: History,
  session_read: ScrollText,
  user_profile_read: UserRound,
  user_profile_propose: UserPen,
  dream_suggest: Lightbulb,
};

/**
 * Undoes one change to the agent's memory (memory_save's result names the
 * entry, the version and the revision it made). Given by the page for the
 * agent in the chat; without it no undo is offered.
 */
export const MemoryUndoContext = createContext<((change: { id: string; commit: string; revision: number }) => Promise<void>) | null>(null);

/** "撤销" on a memory_save card: the entry goes back to how it was (or away, if this created it). */
function MemoryUndo({ details }: { details: unknown }) {
  const undo = useContext(MemoryUndoContext);
  const [state, setState] = useState<"idle" | "working" | "done" | string>("idle");
  const change = details as { id?: unknown; commit?: unknown; revision?: unknown; created?: unknown } | undefined;
  if (!undo || typeof change?.id !== "string" || typeof change.commit !== "string" || typeof change.revision !== "number") return null;
  if (state === "done") return <span className="shrink-0 px-2 text-[11px] text-zinc-500">已撤销</span>;
  const failed = state !== "idle" && state !== "working";
  return (
    <button
      type="button"
      disabled={state === "working"}
      title={failed ? state : change.created ? "撤销：删掉这条记忆" : "撤销：这条记忆恢复成修改前的样子"}
      onClick={() => {
        setState("working");
        undo({ id: change.id as string, commit: change.commit as string, revision: change.revision as number })
          .then(() => setState("done"), (error: Error) => setState(error.message || "撤销失败"));
      }}
      className={`mr-2 flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] hover:bg-white/10 ${failed ? "text-red-300" : "text-zinc-400 hover:text-white"}`}
    >
      {state === "working" ? <Loader2 className="size-3 animate-spin" /> : <Undo2 className="size-3" />}
      {failed ? "撤销失败" : "撤销"}
    </button>
  );
}

/** Opens a sub-session's tab (by its instance id). Given by the page for the agent in the chat. */
export const OpenTabContext = createContext<((id: string) => void) | null>(null);

const SUB_STATUS: Record<string, string> = { done: "完成", stopped: "停下了", error: "出错", working: "仍在工作", closed: "已关闭" };

/** Links to the sub-sessions a session_spawn or session_wait card names (its details). */
function SubSessionLinks({ name, details }: { name: string; details: unknown }) {
  const open = useContext(OpenTabContext);
  if (!open || !details || typeof details !== "object") return null;
  const items: { id: string; text: string }[] = [];
  if (name === "session_spawn") {
    const spawned = details as { id?: unknown; title?: unknown };
    if (typeof spawned.id === "string") items.push({ id: spawned.id, text: `查看子会话「${String(spawned.title ?? "")}」` });
  } else {
    for (const result of ((details as { results?: unknown }).results ?? []) as { id?: unknown; title?: unknown; status?: unknown }[]) {
      if (typeof result?.id === "string" && result.status !== "closed") {
        items.push({ id: result.id, text: `「${String(result.title ?? "")}」${SUB_STATUS[String(result.status)] ?? ""}` });
      }
    }
  }
  if (!items.length) return null;
  return (
    <div className="flex shrink-0 items-center gap-1 pr-2">
      {items.slice(0, 3).map((item) => (
        <button
          key={item.id}
          type="button"
          onClick={() => open(item.id)}
          title="打开它的标签页"
          className="max-w-40 truncate rounded px-1.5 py-0.5 text-[11px] text-teal-300 hover:bg-white/10 hover:text-teal-200"
        >
          {item.text}
        </button>
      ))}
    </div>
  );
}

/** A knowledge_compute result's value and whether the server attested it (its details). */
function ComputedValue({ details }: { details: unknown }) {
  const result = details as { value?: unknown; attested?: boolean } | undefined;
  if (!result || !("value" in result)) return null;
  const value = typeof result.value === "string" ? result.value : JSON.stringify(result.value);
  return result.attested ? (
    <span title="服务器运行了规定的计算，校验通过" className="shrink-0 rounded border border-emerald-400/30 bg-emerald-400/10 px-1.5 py-px font-mono text-[11px] text-emerald-200">
      {value} · 已证明
    </span>
  ) : (
    <span title="这个值没有经过校验" className="shrink-0 rounded border border-amber-400/30 bg-amber-400/10 px-1.5 py-px font-mono text-[11px] text-amber-200">
      {value} · 未证明
    </span>
  );
}

export type ToolStatus = "streaming" | "running" | "done" | "error";

function resultBlocks(result: ChatMessage | undefined, run: ToolRun | undefined): ContentBlock[] {
  if (result && Array.isArray(result.content)) return result.content;
  if (result && typeof result.content === "string") return [{ type: "text", text: result.content }];
  return run?.result?.content ?? [];
}

function formatDuration(ms: number | undefined) {
  if (ms === undefined) return null;
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/**
 * How tool cards show a file tool's path, e.g. "工作区名 / 相对路径". Given
 * by the page for the agent in the chat; without it the path is shown as is.
 */
export const PathLabelContext = createContext<((path: string) => string) | null>(null);

const FILE_TOOLS = new Set(["read", "write", "edit", "ls", "grep", "read_document", "edit_document", "edit_spreadsheet", "create_document"]);

export function ToolCard({
  call,
  run,
  result,
  badge,
  interrupted,
}: {
  call: StreamingToolCall;
  run?: ToolRun;
  result?: ChatMessage;
  /** Extra element in the header (e.g. the approval verdict). */
  badge?: ReactNode;
  /** The run ended without a result for this call (e.g. it was stopped). */
  interrupted?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [zoomed, setZoomed] = useState<string | null>(null);

  const args = (call.arguments ?? {}) as Record<string, unknown>;
  const pathLabel = useContext(PathLabelContext);
  // A browser tool's result names the element it acted on (the arguments only have its ref).
  const target = call.name.startsWith("browser_") ? ((result?.details ?? run?.result?.details) as { target?: unknown } | undefined)?.target : undefined;
  const shown = pathLabel && FILE_TOOLS.has(call.name) && typeof args.path === "string" && args.path
    ? { ...args, path: pathLabel(args.path) }
    : typeof target === "string" ? { ...args, target } : args;
  const { label, summary } = describeTool(call.name, shown);
  let status: ToolStatus = result
    ? result.isError
      ? "error"
      : "done"
    : run
      ? run.status
      : call.partialArgs !== undefined
        ? "streaming"
        : "running";
  if (interrupted && (status === "running" || status === "streaming")) status = "error";
  const Icon = ICONS[call.name] ?? Wrench;
  const blocks = resultBlocks(result, run);
  const text = blocks
    .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
  const images = blocks.filter((b): b is Extract<ContentBlock, { type: "image" }> => b.type === "image");
  const duration = formatDuration(result?.durationMs ?? run?.durationMs);

  return (
    <div
      data-tool={call.name}
      data-status={status}
      className={`overflow-hidden rounded-lg border text-sm ${
        status === "error" ? "border-red-500/30 bg-red-500/5" : "border-white/10 bg-white/[0.03]"
      }`}
    >
      <div className="flex items-center hover:bg-white/[0.04]">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="flex min-w-0 flex-1 items-center gap-2 px-3 py-2 text-left"
      >
        <ChevronRight
          className={`size-3.5 shrink-0 text-zinc-500 transition-transform ${open ? "rotate-90" : ""}`}
        />
        <Icon className="size-4 shrink-0 text-sky-400" />
        <span className="shrink-0 font-medium text-zinc-200">{label}</span>
        <span
          className={`min-w-0 flex-1 truncate text-zinc-400 ${call.name === "bash" ? "font-mono text-xs" : ""}`}
        >
          {status === "streaming" ? "正在生成参数…" : summary}
        </span>
        {call.name === "knowledge_compute" && <ComputedValue details={result?.details ?? run?.result?.details} />}
        {badge}
        {duration && <span className="shrink-0 text-xs text-zinc-500">{duration}</span>}
        <StatusIcon status={status} />
      </button>
      {call.name === "memory_save" && status === "done" && <MemoryUndo details={result?.details ?? run?.result?.details} />}
      {(call.name === "session_spawn" || call.name === "session_wait") && status === "done" && (
        <SubSessionLinks name={call.name} details={result?.details ?? run?.result?.details} />
      )}
      </div>

      {open && (
        <div className="space-y-2 border-t border-white/10 px-3 py-2">
          <Section title="参数">
            <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-zinc-300">
              {call.name === "bash" && typeof args.command === "string"
                ? args.command
                : status === "streaming"
                  ? call.partialArgs
                  : JSON.stringify(args, null, 2)}
            </pre>
          </Section>
          {(text || images.length > 0) && (
            <Section title={status === "error" ? "错误" : "结果"}>
              {text && (
                <pre
                  className={`max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono text-xs ${
                    status === "error" ? "text-red-200" : "text-zinc-300"
                  }`}
                >
                  {text.length > 8000 ? `${text.slice(0, 8000)}\n…` : text}
                </pre>
              )}
              {images.map((image, i) => {
                const src = image.url ?? `data:${image.mimeType};base64,${image.data}`;
                return (
                  // eslint-disable-next-line @next/next/no-img-element -- inline data URLs
                  <img
                    key={i}
                    src={src}
                    alt="截图"
                    loading="lazy"
                    onClick={() => setZoomed(src)}
                    className="mt-1 w-full max-w-sm cursor-zoom-in rounded border border-white/10"
                  />
                );
              })}
            </Section>
          )}
        </div>
      )}

      {zoomed && (
        <div
          role="dialog"
          onClick={() => setZoomed(null)}
          className="fixed inset-0 z-50 flex cursor-zoom-out items-center justify-center bg-black/80 p-6"
        >
          {/* eslint-disable-next-line @next/next/no-img-element -- inline data URLs */}
          <img src={zoomed} alt="截图" className="max-h-full max-w-full rounded shadow-2xl" />
        </div>
      )}
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <div className="mb-1 text-[11px] font-medium uppercase tracking-wide text-zinc-500">{title}</div>
      {children}
    </div>
  );
}

function StatusIcon({ status }: { status: ToolStatus }) {
  if (status === "done") return <Check className="size-4 shrink-0 text-emerald-400" />;
  if (status === "error") return <X className="size-4 shrink-0 text-red-400" />;
  return <Loader2 className="size-4 shrink-0 animate-spin text-zinc-400" />;
}
