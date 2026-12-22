"use client";

import { Inbox, MessageSquare, X } from "lucide-react";
import { useState } from "react";

import { ApprovalCard } from "@/components/chat/approval-card";
import { IconButton } from "@/components/chat/chat-panel";
import { DialogCard, type DialogResponse } from "@/components/chat/dialog-card";
import { Popover } from "@/components/popover";
import type { AgentSummary } from "@/lib/agent/protocol";

import { AgentAvatar } from "./agent-avatar";
import { agentLabel } from "./agent-rail";

type InboxHandlers = {
  onRespond: (agentId: string, requestId: string, response: DialogResponse) => void;
  onOpen: (agentId: string) => void;
};

const INBOX_TITLE = "其他 Agent 的请求";

export function pendingAgents(agents: AgentSummary[] | null, excludeId: string) {
  return (agents ?? []).filter((agent) => agent.id !== excludeId && agent.requests.length > 0);
}

/**
 * Approvals and questions from agents other than the one in the chat, so they
 * can be answered without switching. The open chat shows its own inline.
 */
export function ApprovalInbox({
  agents,
  excludeId,
  onRespond,
  onOpen,
}: {
  agents: AgentSummary[] | null;
  excludeId: string;
} & InboxHandlers) {
  const [open, setOpen] = useState(false);
  const waiting = pendingAgents(agents, excludeId);
  const count = waiting.reduce((sum, agent) => sum + agent.requests.length, 0);

  return (
    <div className="relative">
      <IconButton title={count ? `其他 Agent 有 ${count} 个请求待处理` : INBOX_TITLE} onClick={() => setOpen(!open)} pressed={open}>
        <span className="relative">
          <Inbox className="size-4" />
          {count > 0 && (
            <span className="absolute -right-2 -top-2 rounded-full bg-amber-400 px-1 text-[10px] font-semibold leading-4 text-zinc-950">
              {count}
            </span>
          )}
        </span>
      </IconButton>
      {open && (
        <Popover title={INBOX_TITLE} onClose={() => setOpen(false)} className="wide:right-0 wide:w-96 wide:p-3">
          <ApprovalInboxContent waiting={waiting} onRespond={onRespond} onOpen={onOpen} onClose={() => setOpen(false)} />
        </Popover>
      )}
    </div>
  );
}

export function ApprovalInboxContent({ waiting, onRespond, onOpen, onClose }: InboxHandlers & {
  waiting: AgentSummary[];
  onClose: () => void;
}) {
  return (
    <>
      <div className="mb-2 flex items-center justify-between phone:hidden">
        <span className="text-sm font-medium text-zinc-100">{INBOX_TITLE}</span>
        <button type="button" aria-label="关闭" onClick={onClose} className="text-zinc-400 hover:text-white">
          <X className="size-4" />
        </button>
      </div>
      {waiting.length === 0 ? (
        <p className="py-6 text-center text-sm text-zinc-500">没有待处理的请求。</p>
      ) : (
        <div className="space-y-4">
          {waiting.map((agent) => (
            <section key={agent.id} className="space-y-2">
              <div className="flex items-center gap-2">
                <AgentAvatar name={agent.name} avatar={agent.avatar} size="sm" />
                <span className="min-w-0 flex-1 truncate text-sm text-zinc-200">{agentLabel(agent)}</span>
                <button
                  type="button"
                  onClick={() => {
                    onOpen(agent.id);
                    onClose();
                  }}
                  className="inline-flex items-center gap-1 text-xs text-sky-300 hover:text-sky-200"
                >
                  <MessageSquare className="size-3.5" /> 打开聊天
                </button>
              </div>
              {agent.requests.map((request) => {
                const respond = (response: DialogResponse) => onRespond(agent.id, request.id, response);
                // Never approve something whose full content isn't shown here.
                if (request.approval?.truncated) {
                  return (
                    <p key={request.id} className="rounded-lg border border-amber-400/40 bg-amber-400/10 p-3 text-xs text-amber-100">
                      {request.title}：内容较长，请打开聊天查看完整内容后再审批。
                    </p>
                  );
                }
                return request.approval ? (
                  <ApprovalCard key={request.id} request={request} onRespond={respond} />
                ) : (
                  <DialogCard key={request.id} request={request} onRespond={respond} />
                );
              })}
            </section>
          ))}
        </div>
      )}
    </>
  );
}
