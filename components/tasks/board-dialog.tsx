import { ArrowLeft, Check, Loader2, Play, Plus, RotateCcw } from "lucide-react";
import { useEffect, useState } from "react";

import { Button, inputClass, Modal } from "@/components/agents/agent-settings";
import { shortTime } from "@/components/chat/sessions-dialog";
import { TaskRunList } from "@/components/tasks/tasks-dialog";
import type { AgentsConnection } from "@/components/use-agents";
import type { AgentSummary, ReportTarget } from "@/lib/agent/protocol";
import { BOARD_LIMITS, type BoardCard, type BoardCardStatus } from "@/lib/tasks/board-types";
import { RUN_STATUS_TEXT, type TaskRun, type TaskSummary } from "@/lib/tasks/task-config";

const STATUS_TEXT: Record<BoardCardStatus, string> = {
  todo: "待处理",
  queued: "排队中",
  running: "处理中",
  review: "待验收",
  done: "已完成",
};

const STATUS_TONE: Record<BoardCardStatus, string> = {
  todo: "text-zinc-300",
  queued: "text-amber-300",
  running: "text-sky-300",
  review: "text-amber-300",
  done: "text-emerald-300",
};

const COLUMNS = ["todo", "running", "review", "done"] as const;

type View = { kind: "board" } | { kind: "create" } | { kind: "detail"; cardId: string };
type Request = AgentsConnection["request"];

function assignedAgentId(card: BoardCard, task?: TaskSummary) {
  if (card.status === "todo" || card.status === "queued") return task?.agentId;
  return card.lastRun?.agentId ?? task?.agentId;
}

export function BoardDialog({ cards, tasks, agents, connected, request, reportOpen, onOpenReport, onOpenTasks, onClose }: {
  cards: BoardCard[] | null;
  tasks: TaskSummary[];
  agents: AgentSummary[];
  connected: boolean;
  request: Request;
  reportOpen: boolean;
  onOpenReport: (target: ReportTarget) => void;
  onOpenTasks: () => void;
  onClose: () => void;
}) {
  const [view, setView] = useState<View>({ kind: "board" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [taskId, setTaskId] = useState("");
  const agentNames = new Map(agents.map((agent) => [agent.id, agent.name]));
  const taskById = new Map(tasks.map((task) => [task.id, task]));
  const availableTasks = tasks.filter((task) => agentNames.has(task.agentId));
  const disabled = busy || !connected;

  const back = () => {
    if (reportOpen) return;
    setError(null);
    setView({ kind: "board" });
  };

  const act = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const notice = error
    ? <span role="alert" className="min-w-0 flex-1 text-xs text-red-300">{error}</span>
    : !connected && <span role="status" className="text-xs text-zinc-400">正在连接服务器…</span>;

  if (view.kind === "create") {
    const selected = availableTasks.find((task) => task.id === taskId);
    return (
      <Modal title="新建任务卡" onClose={back} footer={
        <>
          {notice}
          <span className="ml-auto" />
          <Button onClick={back}><ArrowLeft className="size-3.5" /> 返回看板</Button>
          {!availableTasks.length && <Button onClick={onOpenTasks}>打开定时任务</Button>}
          <Button primary disabled={disabled || !title.trim() || !selected} onClick={() => void act(async () => {
            if (!selected) return;
            await request<{ cardId: string }>({ type: "create_board_card", card: { title: title.trim(), description: description.trim(), taskId: selected.id } });
            back();
          })}>创建</Button>
        </>
      }>
        <label className="block space-y-1.5">
          <span className="block text-xs font-medium text-zinc-400">标题</span>
          <input className={inputClass} value={title} maxLength={BOARD_LIMITS.title} onChange={(event) => setTitle(event.target.value)} />
        </label>
        <label className="block space-y-1.5">
          <span className="block text-xs font-medium text-zinc-400">补充说明</span>
          <textarea className={`${inputClass} min-h-24`} value={description} maxLength={BOARD_LIMITS.description} onChange={(event) => setDescription(event.target.value)} placeholder="补充这张卡的业务材料或验收条件" />
        </label>
        <label className="block space-y-1.5">
          <span className="block text-xs font-medium text-zinc-400">任务配置</span>
          <select className={inputClass} value={selected?.id ?? ""} onChange={(event) => setTaskId(event.target.value)} disabled={!availableTasks.length}>
            <option value="" disabled>选择任务配置</option>
            {availableTasks.map((task) => (
              <option key={task.id} value={task.id}>{task.name} · {agentNames.get(task.agentId)}</option>
            ))}
          </select>
          <span className="block text-xs text-zinc-500">{availableTasks.length ? "使用所选配置的 Agent、提示词和审批设置。" : "请先在定时任务中设置可执行的任务配置。"}</span>
        </label>
      </Modal>
    );
  }

  const card = view.kind === "detail" ? cards?.find((item) => item.id === view.cardId) : undefined;
  if (card) {
    const task = taskById.get(card.taskId);
    const ownerId = assignedAgentId(card, task);
    const owner = ownerId && (agentNames.get(ownerId) ?? "Agent 已删除");
    return (
      <Modal wide title={card.title} onClose={back} footer={
        <>
          {notice}
          <span className="ml-auto" />
          <Button onClick={back}><ArrowLeft className="size-3.5" /> 返回看板</Button>
          {card.status === "todo" && (
            <Button primary disabled={disabled || !task || !agentNames.has(task.agentId)} onClick={() => void act(() => request({ type: "run_task", taskId: card.taskId, cardId: card.id }))}>
              {card.lastRun ? <><RotateCcw className="size-3.5" /> 重试</> : <><Play className="size-3.5" /> 开始处理</>}
            </Button>
          )}
          {card.status === "review" && (
            <Button primary disabled={disabled} onClick={() => void act(() => request({ type: "review_board_card", cardId: card.id }))}>
              <Check className="size-3.5" /> 确认完成
            </Button>
          )}
        </>
      }>
        <div className="space-y-2">
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-zinc-400">
            <span role="status" className={`font-medium ${STATUS_TONE[card.status]}`}>{STATUS_TEXT[card.status]}</span>
            <span>{task?.name ?? "任务配置已删除"}{owner && ` · ${owner}`}</span>
            <span>{card.completedAt ? `完成于 ${shortTime(card.completedAt)}` : `创建于 ${shortTime(card.createdAt)}`}</span>
          </div>
          {card.description && <p className="whitespace-pre-wrap wrap-anywhere text-zinc-200">{card.description}</p>}
        </div>
        <BoardCardRuns key={card.id} card={card} connected={connected} request={request} onOpenReport={task ? onOpenReport : undefined} />
      </Modal>
    );
  }

  return (
    <Modal wide title="任务看板" onClose={onClose} footer={
      <>
        {notice}
        <span className="ml-auto" />
        <Button onClick={onClose}>关闭</Button>
        <Button primary disabled={disabled || !cards} onClick={() => {
          setTitle("");
          setDescription("");
          setTaskId(availableTasks[0]?.id ?? "");
          setView({ kind: "create" });
        }}><Plus className="size-3.5" /> 新建任务卡</Button>
      </>
    }>
      {!cards ? <p className="flex items-center gap-2 text-zinc-400" role="status"><Loader2 className="size-4 animate-spin" /> 正在加载任务卡…</p> : (
        <>
          {!cards.length && <p className="text-sm text-zinc-400">新建任务卡，选择执行配置后即可交给 Agent。</p>}
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {COLUMNS.map((column) => {
              const items = cards.filter((item) => (item.status === "queued" ? "todo" : item.status) === column);
              return (
                <section key={column} aria-label={STATUS_TEXT[column]} className="min-w-0 rounded-lg border border-white/10 bg-zinc-950/50 p-2.5">
                  <h3 className="mb-2 flex items-center justify-between gap-2 px-0.5 text-xs font-medium text-zinc-300">
                    {STATUS_TEXT[column]}<span className="tabular-nums text-zinc-500">{items.length}</span>
                  </h3>
                  <ul className="min-h-8 space-y-2">
                    {items.map((item) => {
                      const task = taskById.get(item.taskId);
                      const ownerId = assignedAgentId(item, task);
                      const owner = ownerId ? agentNames.get(ownerId) ?? "Agent 已删除" : "任务配置已删除";
                      return (
                        <li key={item.id}>
                          <button type="button" onClick={() => setView({ kind: "detail", cardId: item.id })} className="w-full rounded-md border border-white/10 bg-zinc-900 p-2.5 text-left hover:border-sky-500/60 hover:bg-zinc-800">
                            <span className="block wrap-anywhere font-medium text-zinc-100">{item.title}</span>
                            <span className="mt-1 block truncate text-xs text-zinc-400">{owner}</span>
                            {item.status === "queued" && <span className="mt-1 block text-xs text-amber-300">排队中</span>}
                            {item.status === "todo" && item.lastRun && <span className="mt-1 block text-xs text-amber-300">上次运行 · {RUN_STATUS_TEXT[item.lastRun.status]}</span>}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              );
            })}
          </div>
        </>
      )}
    </Modal>
  );
}

function BoardCardRuns({ card, connected, request, onOpenReport }: {
  card: BoardCard;
  connected: boolean;
  request: Request;
  onOpenReport?: (target: ReportTarget) => void;
}) {
  const [result, setResult] = useState<{ runs: TaskRun[] | null; error?: string }>({ runs: null });
  const [reload, setReload] = useState(0);
  const revision = `${card.lastRun?.id}:${card.lastRun?.status}:${card.lastRun?.endedAt}`;
  const cardId = card.id;
  useEffect(() => {
    if (!connected) return;
    let cancelled = false;
    request<{ runs: TaskRun[] }>({ type: "board_card_runs", cardId })
      .then(({ runs }) => !cancelled && setResult({ runs }))
      .catch((error: Error) => !cancelled && setResult({ runs: null, error: error.message }));
    return () => { cancelled = true; };
  }, [cardId, connected, reload, request, revision]);

  return (
    <section className="space-y-2">
      <h3 className="text-xs font-medium text-zinc-400">近期运行记录</h3>
      {result.error ? (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-xs text-red-300">{result.error}</p>
          <Button disabled={!connected} onClick={() => setReload((value) => value + 1)}>重新加载</Button>
        </div>
      ) : !connected && !result.runs ? (
        <p className="text-xs text-zinc-400">连接服务器后可查看运行记录。</p>
      ) : (
        <TaskRunList runs={result.runs} empty={card.lastRun ? "近期运行记录已移除。" : "还没有运行过。"} onOpenReport={onOpenReport ? (runId) => onOpenReport({ taskId: card.taskId, runId }) : undefined} />
      )}
    </section>
  );
}
