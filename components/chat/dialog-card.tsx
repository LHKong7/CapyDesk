"use client";

import { MessageCircleQuestion } from "lucide-react";
import type { UIRequest } from "@/lib/agent/protocol";

export type DialogResponse = { value?: string; confirmed?: boolean; cancelled?: boolean; sudoSignature?: string };

/** A question from the agent with a choice of answers (an approval card), answered inline in the chat. */
export function DialogCard({
  request,
  onRespond,
}: {
  request: UIRequest;
  onRespond: (response: DialogResponse) => void;
}) {
  return (
    <div className="rounded-lg border border-sky-500/30 bg-sky-500/10 p-3 text-sm">
      <div className="flex items-start gap-2">
        <MessageCircleQuestion className="mt-0.5 size-4 shrink-0 text-sky-300" />
        <div className="min-w-0 flex-1">
          <p className="font-medium text-zinc-100">{request.title}</p>
          {request.message && <p className="mt-1 whitespace-pre-wrap text-zinc-300">{request.message}</p>}
        </div>
      </div>

      {request.method === "select" && (
        <div className="mt-3 flex flex-wrap gap-2">
          {request.options?.map((option, i) => (
            <Button key={option} primary={i === 0} onClick={() => onRespond({ value: option })}>
              {option}
            </Button>
          ))}
          <Button onClick={() => onRespond({ cancelled: true })}>取消</Button>
        </div>
      )}

    </div>
  );
}

export function Button({
  children,
  primary,
  danger,
  disabled,
  onClick,
  type = "button",
}: {
  children: React.ReactNode;
  primary?: boolean;
  danger?: boolean;
  disabled?: boolean;
  onClick?: () => void;
  type?: "button" | "submit";
}) {
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled}
      className={`rounded-md px-3 py-1.5 text-xs font-medium transition disabled:opacity-50 phone:grow pointer-coarse:min-h-11 pointer-coarse:text-sm ${
        primary
          ? "bg-sky-500 text-zinc-950 hover:bg-sky-400"
          : danger
            ? "bg-red-500/20 text-red-200 hover:bg-red-500/30"
            : "bg-white/10 text-zinc-200 hover:bg-white/15"
      }`}
    >
      {children}
    </button>
  );
}
