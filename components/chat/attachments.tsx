"use client";

import { FileSpreadsheet, FileText, File as FileIcon, Presentation, X } from "lucide-react";
import { createContext, useCallback, useContext, useState } from "react";

import { MAX_ATTACHMENTS } from "@/lib/agent/attachments";
import { WORKSPACE_LIMITS } from "@/lib/workspace/workspace-config";

export function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Files named in the chat open in the file panel: whether a path can, and opening it. */
export const FileLinkContext = createContext<{ canOpen: (path: string) => boolean; open: (path: string) => void } | null>(null);

/** Upload files into the chat's workspace; resolves to their paths there. */
export type UploadFiles = (files: File[]) => Promise<string[]>;

export function fileIcon(name: string, className = "size-4 shrink-0") {
  const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  if (["xlsx", "xlsm", "xls", "csv", "ods"].includes(extension)) return <FileSpreadsheet className={`${className} text-emerald-400`} />;
  if (["pptx", "pptm", "ppt", "odp"].includes(extension)) return <Presentation className={`${className} text-orange-300`} />;
  if (["docx", "docm", "doc", "odt", "rtf", "pdf", "md", "txt"].includes(extension)) return <FileText className={`${className} text-sky-300`} />;
  return <FileIcon className={`${className} text-zinc-400`} />;
}

/** Files waiting to be sent with the next message, uploaded when it is sent. */
export function useAttachments(upload?: UploadFiles) {
  const [files, setFiles] = useState<File[]>([]);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const add = useCallback((incoming: File[]) => {
    if (!incoming.length) return;
    setError(null);
    const tooBig = incoming.find((file) => file.size > WORKSPACE_LIMITS.upload);
    if (tooBig) setError(`${tooBig.name} 太大（单个文件最多 25 MiB）。`);
    setFiles((current) => {
      const next = [...current, ...incoming.filter((file) => file.size <= WORKSPACE_LIMITS.upload)];
      if (next.length > MAX_ATTACHMENTS) setError(`一条消息最多带 ${MAX_ATTACHMENTS} 个文件。`);
      return next.slice(0, MAX_ATTACHMENTS);
    });
  }, []);

  const remove = useCallback((index: number) => setFiles((current) => current.filter((_, i) => i !== index)), []);
  const clear = useCallback(() => {
    setFiles([]);
    setError(null);
  }, []);

  /** Upload everything, `extra` files too; null (with the error shown) when it fails. */
  const send = useCallback(async (extra: File[] = []): Promise<string[] | null> => {
    if (!files.length && !extra.length) return [];
    if (!upload) return null;
    setUploading(true);
    setError(null);
    try {
      return await upload([...files, ...extra]);
    } catch (failure) {
      setError(`上传失败：${(failure as Error).message}`);
      return null;
    } finally {
      setUploading(false);
    }
  }, [files, upload]);

  return { files, uploading, error, add, remove, clear, send, enabled: Boolean(upload) };
}

/** The files waiting in the composer. */
export function PendingFiles({ files, onRemove, disabled }: { files: File[]; onRemove: (index: number) => void; disabled?: boolean }) {
  if (!files.length) return null;
  return (
    <div className="mb-2 flex flex-wrap gap-1.5">
      {files.map((file, i) => (
        <span key={`${file.name}-${i}`} className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 py-1 pl-2 pr-1 text-xs text-zinc-200">
          {fileIcon(file.name, "size-3.5 shrink-0")}
          <span className="max-w-48 truncate" title={file.name}>{file.name}</span>
          <span className="text-zinc-500">{formatSize(file.size)}</span>
          <button type="button" aria-label={`移除 ${file.name}`} disabled={disabled} onClick={() => onRemove(i)} className="rounded p-0.5 text-zinc-400 hover:bg-white/10 hover:text-white disabled:opacity-40">
            <X className="size-3" />
          </button>
        </span>
      ))}
    </div>
  );
}

/** Attachments of a sent message; each opens in the file panel when the page can. */
export function AttachedFiles({ paths }: { paths: string[] }) {
  const links = useContext(FileLinkContext);
  if (!paths.length) return null;
  return (
    <div className="flex flex-wrap gap-1.5">
      {paths.map((path) => {
        const name = path.slice(path.lastIndexOf("/") + 1);
        const openable = links?.canOpen(path) ?? false;
        const body = (
          <>
            {fileIcon(name, "size-3.5 shrink-0")}
            <span className="max-w-56 truncate">{name}</span>
          </>
        );
        return openable ? (
          <button
            key={path}
            type="button"
            title={`在文件面板中打开 ${path}`}
            onClick={() => links!.open(path)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-zinc-950/40 px-2 py-1 text-xs text-zinc-100 hover:border-sky-400/50 hover:bg-zinc-950/70"
          >
            {body}
          </button>
        ) : (
          <span key={path} title={path} className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-zinc-950/40 px-2 py-1 text-xs text-zinc-100">{body}</span>
        );
      })}
    </div>
  );
}
