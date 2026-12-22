"use client";

import {
  ArrowLeft,
  CalendarClock,
  Check,
  ClipboardList,
  Copy,
  Eye,
  FolderInput,
  Hand,
  KeyRound,
  ListChecks,
  Loader2,
  Pencil,
  Play,
  Plus,
  Square,
  Trash2,
  Webhook,
} from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";

import { Button, Field, inputClass, Modal } from "@/components/agents/agent-settings";
import { shortTime } from "@/components/chat/sessions-dialog";
import type { AgentsConnection } from "@/components/use-agents";
import type { AgentSummary, ReportTarget } from "@/lib/agent/protocol";
import { durationText } from "@/lib/report/report-config";
import { CRON_PRESETS, describeCron, nextRuns } from "@/lib/tasks/cron";
import {
  RUN_STATUS_TEXT,
  TASK_LIMITS,
  triggerText,
  TRIGGER_KIND_TEXT,
  type RunStatus,
  type TaskInput,
  type TaskRun,
  type TaskSummary,
  type TriggerKind,
} from "@/lib/tasks/task-config";
import { formatCost, formatTokens } from "@/lib/usage/usage-config";
import type { WorkspaceSummary } from "@/lib/workspace/workspace-config";

type View =
  | { kind: "list" }
  | { kind: "edit"; taskId: string | null; draft: Draft }
  | { kind: "runs"; taskId: string }
  | { kind: "token"; taskId: string; token: string };

interface Draft {
  name: string;
  agentId: string;
  prompt: string;
  enabled: boolean;
  kind: TriggerKind;
  cron: string;
  workspaceId: string;
  path: string;
  session: "new" | "continue";
  approvals: "skip" | "wait";
}

const TRIGGER_ICONS: Record<TriggerKind, ReactNode> = {
  schedule: <CalendarClock className="size-3.5" />,
  webhook: <Webhook className="size-3.5" />,
  folder: <FolderInput className="size-3.5" />,
  manual: <Hand className="size-3.5" />,
};

const STATUS_TONE: Record<RunStatus, string> = {
  running: "text-sky-300",
  done: "text-emerald-300",
  error: "text-red-300",
  aborted: "text-zinc-400",
  budget: "text-amber-300",
  max_turns: "text-amber-300",
  skipped: "text-zinc-500",
};

function draftOf(task: TaskSummary | null, agents: AgentSummary[], workspaces: WorkspaceSummary[]): Draft {
  const trigger = task?.trigger;
  return {
    name: task?.name ?? "",
    agentId: task?.agentId ?? agents[0]?.id ?? "",
    prompt: task?.prompt ?? "",
    enabled: task?.enabled ?? true,
    kind: trigger?.kind ?? "schedule",
    cron: trigger?.kind === "schedule" ? trigger.cron : "0 9 * * 1-5",
    workspaceId: trigger?.kind === "folder" ? trigger.workspaceId : workspaces[0]?.id ?? "",
    path: trigger?.kind === "folder" ? trigger.path : "inbox",
    session: task?.session ?? "new",
    approvals: task?.approvals ?? "skip",
  };
}

function inputOf(draft: Draft): TaskInput {
  const trigger: TaskInput["trigger"] = draft.kind === "schedule" ? { kind: "schedule", cron: draft.cron }
    : draft.kind === "folder" ? { kind: "folder", workspaceId: draft.workspaceId, path: draft.path }
      : { kind: draft.kind };
  return {
    name: draft.name,
    agentId: draft.agentId,
    prompt: draft.prompt,
    enabled: draft.enabled,
    trigger,
    session: draft.session,
    approvals: draft.approvals,
  };
}

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

/** A coming time: "今天 09:00", "明天 09:00", "11月28日 周五 09:00". */
function whenText(time: number): string {
  const date = new Date(time);
  const now = new Date();
  const clock = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  const days = Math.round((new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
    - new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()) / 86_400_000);
  if (days === 0) return `今天 ${clock}`;
  if (days === 1) return `明天 ${clock}`;
  return `${date.getMonth() + 1}月${date.getDate()}日 ${WEEKDAYS[date.getDay()]} ${clock}`;
}

function cronPreview(cron: string): { text: string; runs: Date[]; error?: string } {
  try {
    return { text: describeCron(cron), runs: nextRuns(cron, Date.now(), 3) };
  } catch (error) {
    return { text: "", runs: [], error: (error as Error).message };
  }
}

/** Scheduled tasks: list, edit, run, and each task's runs with their reports. */
export function TasksDialog({ tasks, agents, workspaces, request, onOpenReport, onOpenInstance, onClose, prefill }: {
  tasks: TaskSummary[];
  /** The user's agents (not instances). */
  agents: AgentSummary[];
  workspaces: WorkspaceSummary[];
  request: AgentsConnection["request"];
  onOpenReport: (target: ReportTarget) => void;
  /** Show a task instance's chat ("查看过程"). */
  onOpenInstance: (instanceId: string) => void;
  onClose: () => void;
  /** Open on a new task with these (a dream's suggestion). */
  prefill?: { name: string; agentId: string; prompt: string; cron?: string };
}) {
  const [view, setView] = useState<View>(() => prefill
    ? {
      kind: "edit",
      taskId: null,
      draft: {
        ...draftOf(null, agents, workspaces),
        name: prefill.name,
        agentId: prefill.agentId,
        prompt: prefill.prompt,
        ...(prefill.cron ? { kind: "schedule" as const, cron: prefill.cron } : {}),
      },
    }
    : { kind: "list" });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const agentName = useMemo(() => new Map(agents.map((agent) => [agent.id, agent.name])), [agents]);
  const workspaceName = (id: string) => workspaces.find((workspace) => workspace.id === id)?.name;

  const act = async (name: string, task: () => Promise<void>) => {
    setBusy(name);
    setError(null);
    try {
      await task();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const back = () => {
    setError(null);
    setView({ kind: "list" });
  };
  const footerError = error && <span className="min-w-0 flex-1 text-xs text-red-300">{error}</span>;

  if (view.kind === "edit") {
    const { draft, taskId } = view;
    const set = (patch: Partial<Draft>) => setView({ ...view, draft: { ...draft, ...patch } });
    const preview = draft.kind === "schedule" ? cronPreview(draft.cron) : null;
    const ready = draft.name.trim() && draft.agentId && draft.prompt.trim()
      && (draft.kind !== "schedule" || !preview?.error) && (draft.kind !== "folder" || draft.workspaceId);
    return (
      <Modal
        wide
        title={taskId ? "编辑定时任务" : "新建定时任务"}
        onClose={back}
        footer={
          <>
            {footerError}
            <span className="ml-auto" />
            <Button onClick={back}>返回</Button>
            <Button primary disabled={!ready || busy !== null} onClick={() => void act("save", async () => {
              const result = taskId
                ? await request<{ token?: string }>({ type: "update_task", taskId, task: inputOf(draft) })
                : await request<{ taskId: string; token?: string }>({ type: "create_task", task: inputOf(draft) });
              const id = taskId ?? (result as { taskId: string }).taskId;
              if (result.token) setView({ kind: "token", taskId: id, token: result.token });
              else back();
            })}>
              {busy === "save" ? <Loader2 className="size-3.5 animate-spin" /> : null} 保存
            </Button>
          </>
        }
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="名称">
            <input className={inputClass} value={draft.name} maxLength={TASK_LIMITS.name} placeholder="例如：每日工单整理" onChange={(e) => set({ name: e.target.value })} />
          </Field>
          <Field label="由哪个 agent 来做">
            <select className={inputClass} value={draft.agentId} onChange={(e) => set({ agentId: e.target.value })}>
              {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
            </select>
          </Field>
        </div>
        <Field label="要做什么" hint="写得像发给 agent 的一条消息。每次运行时，CapyDesk 会在后面附上触发方式（以及 webhook 数据或新文件的位置）。">
          <textarea className={`${inputClass} min-h-28`} value={draft.prompt} maxLength={TASK_LIMITS.prompt} placeholder="例如：查看昨天新开的工单，按紧急程度整理成表格，存到 reports/ 下，并总结要点。" onChange={(e) => set({ prompt: e.target.value })} />
        </Field>
        <Field label="什么时候运行">
          <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
            {(["schedule", "webhook", "folder", "manual"] as const).map((kind) => (
              <button
                key={kind}
                type="button"
                onClick={() => set({ kind })}
                className={`flex items-center justify-center gap-1.5 rounded-md border px-2 py-1.5 text-xs ${draft.kind === kind ? "border-sky-500 bg-sky-500/10 text-sky-200" : "border-white/10 text-zinc-300 hover:bg-white/5"}`}
              >
                {TRIGGER_ICONS[kind]} {kind === "schedule" ? "定时" : kind === "webhook" ? "Webhook 调用" : kind === "folder" ? "有新文件时" : "只手动运行"}
              </button>
            ))}
          </div>
        </Field>
        {draft.kind === "schedule" && preview && (
          <div className="space-y-2 rounded-lg border border-white/10 p-3">
            <div className="flex flex-wrap gap-1.5">
              {CRON_PRESETS.map((item) => (
                <button key={item.cron} type="button" onClick={() => set({ cron: item.cron })} className={`rounded-full border px-2 py-0.5 text-xs ${draft.cron === item.cron ? "border-sky-500 text-sky-200" : "border-white/10 text-zinc-400 hover:text-zinc-200"}`}>
                  {item.label}
                </button>
              ))}
            </div>
            <input className={`${inputClass} font-mono`} value={draft.cron} onChange={(e) => set({ cron: e.target.value })} aria-label="定时表达式" />
            {preview.error ? (
              <p className="text-xs text-red-300">{preview.error}</p>
            ) : (
              <p className="text-xs text-zinc-500">
                {preview.text !== draft.cron.trim() ? `${preview.text}。` : ""}接下来：{preview.runs.map((run) => whenText(run.getTime())).join("、")}
              </p>
            )}
            <p className="text-[11px] leading-relaxed text-zinc-500">格式：分钟 小时 日期 月份 星期，按服务器的本地时间。服务器关着的时候错过的运行不会补跑。</p>
          </div>
        )}
        {draft.kind === "webhook" && (
          <p className="rounded-lg border border-white/10 p-3 text-xs leading-relaxed text-zinc-400">
            保存后会生成一个调用地址和密钥（只显示一次）。外部系统用 POST 调用它，请求内容会作为数据交给 agent（不超过 64 KB）。设了访问码的服务器只接受 HTTPS 或本机的调用。
          </p>
        )}
        {draft.kind === "folder" && (
          <div className="grid gap-3 rounded-lg border border-white/10 p-3 sm:grid-cols-2">
            <Field label="工作区">
              <select className={inputClass} value={draft.workspaceId} onChange={(e) => set({ workspaceId: e.target.value })}>
                {workspaces.map((workspace) => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}
              </select>
            </Field>
            <Field label="文件夹（工作区里的相对路径，留空是根目录）">
              <input className={inputClass} value={draft.path} placeholder="inbox" onChange={(e) => set({ path: e.target.value })} />
            </Field>
            <p className="text-[11px] leading-relaxed text-zinc-500 sm:col-span-2">
              每放进一个新文件就运行一次（文件夹要先建好）。已经在里面的文件、以及这个任务自己写进去的文件不会触发。这个 agent 在任务里可以读写这个工作区。
            </p>
          </div>
        )}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="对话">
            <select className={inputClass} value={draft.session} onChange={(e) => set({ session: e.target.value as Draft["session"] })}>
              <option value="new">每次运行都开新对话（推荐）</option>
              <option value="continue">接着上次的对话（可以对比上一次）</option>
            </select>
          </Field>
          <Field label="需要审批时">
            <select className={inputClass} value={draft.approvals} onChange={(e) => set({ approvals: e.target.value as Draft["approvals"] })}>
              <option value="skip">没人看着：拒绝并记录下来</option>
              <option value="wait">等我审批（审批卡片会出现在收件箱）</option>
            </select>
          </Field>
        </div>
        <label className="flex cursor-pointer items-center gap-2 text-sm text-zinc-300">
          <input type="checkbox" className="accent-sky-400" checked={draft.enabled} onChange={(e) => set({ enabled: e.target.checked })} />
          启用（关闭后只能手动运行）
        </label>
        <p className="text-xs leading-relaxed text-zinc-500">
          任务在 agent 的一个独立实例里运行：用它的模型、工具、审批模式和预算，但对话和终端是任务自己的，不会打扰你和它的私聊。
        </p>
      </Modal>
    );
  }

  if (view.kind === "token") {
    const url = `${typeof window === "undefined" ? "" : window.location.origin}/api/hooks/${view.taskId}`;
    return (
      <Modal title="Webhook 调用地址" onClose={back} footer={<><span className="ml-auto" /><Button primary onClick={back}>我已保存</Button></>}>
        <p className="text-sm text-zinc-300">密钥只显示这一次，请现在复制保存。丢了可以重新生成（旧的随即失效）。</p>
        <CopyField label="地址（POST）" value={url} />
        <CopyField label="密钥" value={view.token} secret />
        <Field label="示例">
          <CopyField value={`curl -X POST ${url} \\\n  -H "Authorization: Bearer ${view.token}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"event": "test"}'`} multiline />
        </Field>
        <p className="text-xs text-zinc-500">密钥也可以放在 X-CapyDesk-Token 请求头里。返回 202 表示已经开始或排进队列。</p>
      </Modal>
    );
  }

  if (view.kind === "runs") {
    const task = tasks.find((item) => item.id === view.taskId);
    if (!task) {
      back();
      return null;
    }
    return (
      <RunsView
        task={task}
        request={request}
        busy={busy}
        footerError={footerError}
        onBack={back}
        onStop={() => void act("stop", () => request({ type: "stop_task", taskId: task.id }))}
        onRun={() => void act("run", () => request({ type: "run_task", taskId: task.id }))}
        onOpenReport={(runId) => onOpenReport({ taskId: task.id, runId })}
        onOpenInstance={() => onOpenInstance(task.instanceId)}
      />
    );
  }

  return (
    <Modal
      wide
      title="定时任务"
      onClose={onClose}
      footer={
        <>
          {footerError}
          <span className="ml-auto" />
          <Button onClick={onClose}>关闭</Button>
          <Button primary disabled={!agents.length} onClick={() => setView({ kind: "edit", taskId: null, draft: draftOf(null, agents, workspaces) })}>
            <Plus className="size-3.5" /> 新建任务
          </Button>
        </>
      }
    >
      {tasks.length === 0 ? (
        <div className="space-y-2 py-6 text-center">
          <CalendarClock className="mx-auto size-8 text-zinc-600" />
          <p className="text-sm text-zinc-300">让 agent 在你不在的时候也能干活</p>
          <p className="mx-auto max-w-md text-xs leading-relaxed text-zinc-500">按时间定时运行、被其他系统用 webhook 调用、或者在工作区的文件夹里出现新文件时运行。每次运行都有记录和运行报告。</p>
        </div>
      ) : (
        <ul className="space-y-2">
          {tasks.map((task) => {
            const last = task.lastRun;
            const missingAgent = !agentName.has(task.agentId);
            return (
              <li key={task.id} className="rounded-lg border border-white/10 px-3 py-2.5">
                <div className="flex items-start gap-3 phone:flex-wrap">
                  <span className={`mt-0.5 ${task.enabled ? "text-sky-300" : "text-zinc-600"}`}>{TRIGGER_ICONS[task.trigger.kind]}</span>
                  <div className="min-w-0 flex-1 phone:basis-2/3">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium text-zinc-100">{task.name}</span>
                      {!task.enabled && <span className="shrink-0 rounded bg-white/5 px-1.5 text-[11px] text-zinc-500">已暂停</span>}
                      {task.running && <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-sky-300"><Loader2 className="size-3 animate-spin" /> 运行中{task.queued ? `，${task.queued} 个排队` : ""}</span>}
                    </div>
                    <div className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-zinc-500">
                      <span className={missingAgent ? "text-red-300" : ""}>{missingAgent ? "agent 已删除" : agentName.get(task.agentId)}</span>
                      <span>{triggerText(task.trigger, workspaceName)}</span>
                      {task.nextRunAt && <span>下次 {whenText(task.nextRunAt)}</span>}
                      {last && (
                        <span className={STATUS_TONE[last.status]}>
                          上次：{RUN_STATUS_TEXT[last.status]} · {shortTime(last.startedAt)}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5 phone:w-full phone:justify-end">
                    {task.running ? (
                      <IconAction title="停止" onClick={() => void act(`stop-${task.id}`, () => request({ type: "stop_task", taskId: task.id }))}>
                        <Square className="size-3.5" />
                      </IconAction>
                    ) : (
                      <IconAction title="立即运行" disabled={missingAgent || busy !== null} onClick={() => void act(`run-${task.id}`, () => request({ type: "run_task", taskId: task.id }))}>
                        {busy === `run-${task.id}` ? <Loader2 className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
                      </IconAction>
                    )}
                    <IconAction title="运行记录" onClick={() => setView({ kind: "runs", taskId: task.id })}>
                      <ListChecks className="size-3.5" />
                    </IconAction>
                    {task.trigger.kind === "webhook" && (
                      <IconAction title="重新生成 webhook 密钥" onClick={() => void act(`token-${task.id}`, async () => {
                        const { token } = await request<{ token: string }>({ type: "regenerate_task_token", taskId: task.id });
                        setView({ kind: "token", taskId: task.id, token });
                      })}>
                        <KeyRound className="size-3.5" />
                      </IconAction>
                    )}
                    <IconAction title="编辑" onClick={() => setView({ kind: "edit", taskId: task.id, draft: draftOf(task, agents, workspaces) })}>
                      <Pencil className="size-3.5" />
                    </IconAction>
                    <IconAction
                      title={confirmDelete === task.id ? "再点一次确认删除" : "删除"}
                      danger={confirmDelete === task.id}
                      onClick={() => {
                        if (confirmDelete !== task.id) {
                          setConfirmDelete(task.id);
                          return;
                        }
                        setConfirmDelete(null);
                        void act(`delete-${task.id}`, () => request({ type: "delete_task", taskId: task.id }));
                      }}
                    >
                      <Trash2 className="size-3.5" />
                    </IconAction>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Modal>
  );
}

function IconAction({ title, onClick, disabled, danger, children }: { title: string; onClick: () => void; disabled?: boolean; danger?: boolean; children: ReactNode }) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      disabled={disabled}
      onClick={onClick}
      className={`rounded p-1.5 hover:bg-white/10 disabled:opacity-40 ${danger ? "text-red-300" : "text-zinc-400 hover:text-white"}`}
    >
      {children}
    </button>
  );
}

function CopyField({ label, value, secret, multiline }: { label?: string; value: string; secret?: boolean; multiline?: boolean }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* the text stays selectable */
    }
  };
  const body = (
    <div className="flex items-start gap-2 rounded-md border border-white/10 bg-black/30 px-2 py-1.5">
      <code className={`min-w-0 flex-1 break-all font-mono text-xs ${secret ? "text-amber-200" : "text-zinc-200"} ${multiline ? "whitespace-pre-wrap" : ""}`}>{value}</code>
      <button type="button" onClick={() => void copy()} className="inline-flex shrink-0 items-center gap-1 text-xs text-sky-300 hover:text-sky-200">
        {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />} {copied ? "已复制" : "复制"}
      </button>
    </div>
  );
  return label ? <Field label={label}>{body}</Field> : body;
}

function RunsView({ task, request, busy, footerError, onBack, onStop, onRun, onOpenReport, onOpenInstance }: {
  task: TaskSummary;
  request: AgentsConnection["request"];
  busy: string | null;
  footerError: ReactNode;
  onBack: () => void;
  onStop: () => void;
  onRun: () => void;
  onOpenReport: (runId: string) => void;
  onOpenInstance: () => void;
}) {
  const [runs, setRuns] = useState<TaskRun[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Reload when the task's latest run changes (started, finished).
  const revision = `${task.lastRun?.id}:${task.lastRun?.status}:${task.queued}`;
  useEffect(() => {
    let cancelled = false;
    request<{ runs: TaskRun[] }>({ type: "task_runs", taskId: task.id })
      .then((data) => !cancelled && setRuns(data.runs))
      .catch((err: Error) => !cancelled && setError(err.message));
    return () => {
      cancelled = true;
    };
  }, [request, task.id, revision]);

  return (
    <Modal
      wide
      title={`运行记录 · ${task.name}`}
      onClose={onBack}
      footer={
        <>
          {footerError ?? (error && <span className="min-w-0 flex-1 text-xs text-red-300">{error}</span>)}
          <span className="ml-auto" />
          <Button onClick={onBack}><ArrowLeft className="size-3.5" /> 返回</Button>
          <Button onClick={onOpenInstance}><Eye className="size-3.5" /> 查看工作过程</Button>
          {task.running ? (
            <Button danger onClick={onStop}><Square className="size-3.5" /> 停止</Button>
          ) : (
            <Button primary disabled={busy !== null} onClick={onRun}><Play className="size-3.5" /> 立即运行</Button>
          )}
        </>
      }
    >
      <TaskRunList runs={runs} onOpenReport={onOpenReport} />
    </Modal>
  );
}

export function TaskRunList({ runs, onOpenReport, empty = "还没有运行过。" }: {
  runs: TaskRun[] | null;
  onOpenReport?: (runId: string) => void;
  empty?: string;
}) {
  if (!runs) return <div className="flex justify-center py-8"><Loader2 className="size-5 animate-spin text-zinc-500" /></div>;
  if (!runs.length) return <p className="py-8 text-center text-xs text-zinc-500">{empty}</p>;
  return (
    <ul className="space-y-2">
      {runs.map((run) => (
        <li key={run.id} className="rounded-lg border border-white/10 px-3 py-2">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            <span className={`font-medium ${STATUS_TONE[run.status]}`}>
              {run.status === "running" && <Loader2 className="mr-1 inline size-3 animate-spin" />}
              {RUN_STATUS_TEXT[run.status]}
            </span>
            <span className="text-zinc-400">{shortTime(run.startedAt)}</span>
            <span className="text-zinc-500">{TRIGGER_KIND_TEXT[run.trigger]}</span>
            {run.endedAt && <span className="text-zinc-500">用时 {durationText(run.endedAt - run.startedAt)}</span>}
            {run.usage && <span className="text-zinc-500">{formatTokens(run.usage.tokens)} tokens · {formatCost(run.usage.cost)}</span>}
            <span className="flex-1" />
            {onOpenReport && run.sessionId && run.status !== "running" && (
              <button type="button" onClick={() => onOpenReport(run.id)} className="inline-flex items-center gap-1 text-sky-300 hover:text-sky-200">
                <ClipboardList className="size-3.5" /> 运行报告
              </button>
            )}
          </div>
          {run.input && <div className="mt-1 truncate font-mono text-[11px] text-zinc-500" title={run.input}>{run.input}</div>}
          {run.error && <div className="mt-1 text-xs text-red-300">{run.error}</div>}
          {run.summary && <p className="mt-1 line-clamp-3 whitespace-pre-wrap text-xs text-zinc-300">{run.summary}</p>}
          {run.skippedApprovals?.length ? (
            <div className="mt-1 text-[11px] text-amber-200">
              跳过了 {run.skippedApprovals.length} 个需要审批的操作：{run.skippedApprovals.map((item) => item.title || item.toolName).join("；")}
            </div>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
