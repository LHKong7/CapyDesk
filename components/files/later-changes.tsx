"use client";

import type { LaterChange } from "@/lib/agent/protocol";

const SHOWN = 30;

/** "3 分钟前" */
export function formatAge(at: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return "刚刚";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`;
  return new Date(at).toLocaleDateString();
}

/**
 * Undoing a version would also undo what was changed after it: which files,
 * by whom, before the user confirms.
 */
export function LaterChanges({ later, what, busy, onConfirm, onCancel }: {
  later: LaterChange[];
  /** "这一轮" or "这个版本". */
  what: string;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="space-y-1.5 rounded-md border border-amber-400/30 bg-amber-400/10 p-2 text-xs text-amber-100">
      <p>
        {what}之后，下面的文件又被改过。撤销会把它们恢复到{what}之前，后来的修改也会一起撤掉（撤销前的状态会先存成一个版本，可以再恢复）。
      </p>
      <ul className="max-h-32 space-y-0.5 overflow-y-auto">
        {later.slice(0, SHOWN).map((item) => (
          <li key={item.path} className="truncate" title={item.path}>
            <span className="font-mono text-[11px] text-amber-50">{item.path}</span>
            <span className="text-amber-200/70"> · {item.by.join("、")}{item.at ? ` · ${formatAge(item.at)}` : ""}</span>
          </li>
        ))}
        {later.length > SHOWN && <li className="text-amber-200/70">…还有 {later.length - SHOWN} 个文件</li>}
      </ul>
      <div className="flex gap-2">
        <button type="button" disabled={busy} onClick={onConfirm} className="rounded bg-amber-400/90 px-2 py-0.5 font-medium text-zinc-950 disabled:opacity-50">
          仍然撤销
        </button>
        <button type="button" disabled={busy} onClick={onCancel} className="rounded px-2 py-0.5 text-amber-100 hover:bg-white/10">
          取消
        </button>
      </div>
    </div>
  );
}
