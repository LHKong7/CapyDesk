"use client";

import { MessageCircleQuestion } from "lucide-react";
import { useState } from "react";

import type { UIRequest } from "@/lib/agent/protocol";

export type DialogResponse = { value?: string; confirmed?: boolean; cancelled?: boolean };

/** A question from the agent (pi extension dialog) answered inline in the chat. */
export function DialogCard({
  request,
  onRespond,
}: {
  request: UIRequest;
  onRespond: (response: DialogResponse) => void;
}) {
  const [value, setValue] = useState("");

  return (
    <div className="rounded-lg border border-sky-500/30 bg-sky-500/10 p-3 text-sm">
      <div className="flex items-start gap-2">
        <MessageCircleQuestion className="mt-0.5 size-4 shrink-0 text-sky-300" />
        <div className="min-w-0 flex-1">
          <p className="font-medium text-zinc-100">{request.title}</p>
          {request.message && <p className="mt-1 whitespace-pre-wrap text-zinc-300">{request.message}</p>}
        </div>
      </div>

      {request.method === "confirm" && (
        <div className="mt-3 flex gap-2">
          <Button primary onClick={() => onRespond({ confirmed: true })}>确认</Button>
          <Button onClick={() => onRespond({ confirmed: false })}>取消</Button>
        </div>
      )}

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

      {(request.method === "input" || request.method === "editor") && (
        <form
          className="mt-3 space-y-2"
          onSubmit={(e) => {
            e.preventDefault();
            onRespond({ value });
          }}
        >
          {request.method === "input" ? (
            <input
              autoFocus
              value={value}
              placeholder={request.placeholder}
              onChange={(e) => setValue(e.target.value)}
              className="w-full rounded-md border border-white/10 bg-zinc-950 px-2.5 py-1.5 outline-none focus:border-sky-500"
            />
          ) : (
            <textarea
              autoFocus
              rows={5}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              className="w-full rounded-md border border-white/10 bg-zinc-950 px-2.5 py-1.5 font-mono text-xs outline-none focus:border-sky-500"
            />
          )}
          <div className="flex gap-2">
            <Button primary type="submit">提交</Button>
            <Button onClick={() => onRespond({ cancelled: true })}>取消</Button>
          </div>
        </form>
      )}
    </div>
  );
}

export function Button({
  children,
  primary,
  danger,
  onClick,
  type = "button",
}: {
  children: React.ReactNode;
  primary?: boolean;
  danger?: boolean;
  onClick?: () => void;
  type?: "button" | "submit";
}) {
  return (
    <button
      type={type}
      onClick={onClick}
      className={`rounded-md px-3 py-1.5 text-xs font-medium transition ${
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
