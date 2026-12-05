"use client";

import { CalendarClock, Loader2, Sparkles } from "lucide-react";
import { useState } from "react";

import { Button, Field, inputClass } from "@/components/agents/agent-settings";
import type { AgentsConnection } from "@/components/use-agents";
import type { KnowledgeSummary } from "@/lib/knowledge/knowledge-config";

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

/** What an agent that maintains the base is asked to do with "让 agent 整理". */
function organizePrompt(base: KnowledgeSummary): string {
  return [
    `请整理知识库「${base.name}」（id：${base.id}）。`,
    "先用 knowledge_load 加载它，按它给的“Maintaining it”规则工作：",
    "1. 用 knowledge_search（filter: draft）找出草稿状态的参考资料（多半在 references/ 里，是上传的文档转出来的文字）。",
    "2. 把里面能确定的内容整理成结构化的概念：指标、表、流程、政策等，各写一篇，type、标题、一句话说明齐全，用相对链接互相关联。",
    "3. 每个说法都要有来源：sources 指向对应的参考资料（例如 /references/xxx.md），具体说法用脚注标注。没有来源的不要写。",
    "4. 不要确认内容，不要写计算证明；需要数字计算的地方，在说明里写清楚并告诉我。",
    "做完后列出你新建和修改的概念，以及哪些内容需要我确认或补充来源。",
  ].join("\n");
}

function reviewPrompt(base: KnowledgeSummary): string {
  return [
    `请复核知识库「${base.name}」（id：${base.id}），不要修改它。`,
    "用 knowledge_load 加载它，再用 knowledge_search 分别列出已过期（filter: stale）、未确认（filter: unverified）和已废弃（filter: deprecated）的概念。",
    "整理成一份清单：每个概念的 ID、标题、为什么需要处理（过期日期、没有确认、被谁替代），以及内容最后是谁改的。",
    "最后用两三句话说明最该先处理哪几项、为什么。",
  ].join("\n");
}

/** Ask an agent that maintains this base to organize it, or set up a regular review as a scheduled task. */
export function MaintainView({ base, request, onAskAgent }: {
  base: KnowledgeSummary;
  request: AgentsConnection["request"];
  /** Send a prompt to an agent (and show its chat). */
  onAskAgent?: (agentId: string, text: string) => void;
}) {
  const maintainers = base.usedBy.filter((user) => user.kind === "agent" && user.access === "write");
  const readers = base.usedBy.filter((user) => user.kind === "agent");
  const [picked, setAgent] = useState("");
  const [prompt, setPrompt] = useState(() => organizePrompt(base));
  const [pickedReviewer, setReviewer] = useState("");
  // The lists change when agents are edited elsewhere: fall back to the first that still fits.
  const agent = maintainers.some((user) => user.id === picked) ? picked : (maintainers[0]?.id ?? "");
  const reviewer = readers.some((user) => user.id === pickedReviewer) ? pickedReviewer : (readers[0]?.id ?? "");
  const [weekday, setWeekday] = useState(1);
  const [hour, setHour] = useState(9);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok?: string; error?: string } | null>(null);

  const createReview = async () => {
    setBusy(true);
    setMessage(null);
    try {
      await request({
        type: "create_task",
        task: {
          name: `复核知识库「${base.name}」`,
          agentId: reviewer,
          prompt: reviewPrompt(base),
          enabled: true,
          // Local time; minute 7 keeps it off the hour.
          trigger: { kind: "schedule", cron: `7 ${hour} * * ${weekday}` },
          session: "new",
          approvals: "skip",
        },
      });
      setMessage({ ok: `已创建定时任务：每${WEEKDAYS[weekday]} ${hour}:07 复核，在“定时任务”里可以修改或立即运行。` });
    } catch (err) {
      setMessage({ error: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6 p-5 text-sm">
      <section className="space-y-3">
        <h3 className="flex items-center gap-2 font-semibold text-zinc-100"><Sparkles className="size-4 text-sky-300" /> 让 agent 整理</h3>
        <p className="text-xs leading-relaxed text-zinc-400">
          把上传的参考资料整理成结构化的概念。agent 只能改它“可维护”的知识库：它写的内容记在它名下、自动留版本，不能确认内容，也不能写计算证明。
        </p>
        {maintainers.length === 0 ? (
          <p className="rounded-lg border border-amber-400/30 bg-amber-400/5 px-3 py-2 text-xs text-amber-100">
            还没有 agent 能维护这个知识库。在 agent 设置的“知识库”里挂载它并勾选“可维护”（需要打开工作区边界；默认 agent 不能维护）。
          </p>
        ) : (
          <>
            <Field label="交给">
              <select className={inputClass} value={agent} onChange={(e) => setAgent(e.target.value)}>
                {maintainers.map((user) => <option key={user.id} value={user.id}>{user.name}</option>)}
              </select>
            </Field>
            <Field label="要它做什么">
              <textarea className={`${inputClass} min-h-40 text-xs leading-relaxed`} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
            </Field>
            <Button primary disabled={!agent || !prompt.trim() || !onAskAgent} onClick={() => onAskAgent?.(agent, prompt)}>发送并打开对话</Button>
          </>
        )}
      </section>

      <section className="space-y-3 border-t border-white/10 pt-5">
        <h3 className="flex items-center gap-2 font-semibold text-zinc-100"><CalendarClock className="size-4 text-sky-300" /> 定期复核</h3>
        <p className="text-xs leading-relaxed text-zinc-400">
          建一个定时任务：每周让一个 agent 列出已过期、未确认和已废弃的概念，结果在任务的运行报告里。它只读，不改知识库；需要批准的操作会被跳过。
        </p>
        {readers.length === 0 ? (
          <p className="rounded-lg border border-white/10 px-3 py-2 text-xs text-zinc-500">先在某个 agent 的设置里挂载这个知识库。</p>
        ) : (
          <>
            <div className="flex flex-wrap items-end gap-2">
              <Field label="由谁复核">
                <select className={inputClass} value={reviewer} onChange={(e) => setReviewer(e.target.value)}>
                  {readers.map((user) => <option key={user.id} value={user.id}>{user.name}</option>)}
                </select>
              </Field>
              <Field label="每周">
                <select className={inputClass} value={weekday} onChange={(e) => setWeekday(Number(e.target.value))}>
                  {WEEKDAYS.map((label, index) => <option key={index} value={index}>{label}</option>)}
                </select>
              </Field>
              <Field label="时间">
                <select className={inputClass} value={hour} onChange={(e) => setHour(Number(e.target.value))}>
                  {Array.from({ length: 24 }, (_, value) => <option key={value} value={value}>{value}:07</option>)}
                </select>
              </Field>
            </div>
            <Button primary disabled={busy || !reviewer} onClick={() => void createReview()}>{busy && <Loader2 className="size-3.5 animate-spin" />} 创建复核任务</Button>
          </>
        )}
        {message?.ok && <p className="text-xs text-emerald-300">{message.ok}</p>}
        {message?.error && <p className="text-xs text-red-300">{message.error}</p>}
      </section>
    </div>
  );
}
