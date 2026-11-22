"use client";

import { CircleCheck, CircleDashed, CircleMinus, CircleX, FlaskConical, LoaderCircle, Square, TriangleAlert } from "lucide-react";
import { useState } from "react";

import {
  TEST_GROUP_LABELS,
  TEST_GROUPS,
  testCounts,
  type AgentTestReport,
  type TestCheck,
  type TestCheckStatus,
} from "@/lib/agent/agent-test-shared";
import type { ModelRef } from "@/lib/agent/protocol";

import { Button, Modal } from "./agent-settings";

const STATUS: Record<TestCheckStatus, { icon: typeof CircleCheck; tone: string; label: string }> = {
  pending: { icon: CircleDashed, tone: "text-zinc-600", label: "等待" },
  running: { icon: LoaderCircle, tone: "animate-spin text-sky-300", label: "进行中" },
  pass: { icon: CircleCheck, tone: "text-emerald-400", label: "通过" },
  warn: { icon: TriangleAlert, tone: "text-amber-300", label: "注意" },
  fail: { icon: CircleX, tone: "text-red-400", label: "失败" },
  skip: { icon: CircleMinus, tone: "text-zinc-500", label: "跳过" },
};

function seconds(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
}

function CheckRow({ check }: { check: TestCheck }) {
  const { icon: Icon, tone, label } = STATUS[check.status];
  return (
    <li className="flex items-start gap-2.5 py-1.5">
      <Icon className={`mt-0.5 size-4 shrink-0 ${tone}`} aria-label={label} />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="text-zinc-100">{check.label}</span>
          {check.durationMs !== undefined && check.status !== "skip" && (
            <span className="ml-auto shrink-0 text-[11px] text-zinc-600">{seconds(check.durationMs)}</span>
          )}
        </div>
        {check.detail && <div className="break-words text-xs leading-relaxed text-zinc-500">{check.detail}</div>}
      </div>
    </li>
  );
}

function Summary({ report }: { report: AgentTestReport }) {
  const counts = testCounts(report);
  const running = report.state === "running";
  const parts = [
    counts.pass && `${counts.pass} 项通过`,
    counts.warn && `${counts.warn} 项需注意`,
    counts.fail && `${counts.fail} 项失败`,
    counts.skip && `${counts.skip} 项跳过`,
  ].filter(Boolean);
  const tone = running ? "border-sky-500/30 bg-sky-500/10 text-sky-100"
    : report.state === "error" || counts.fail ? "border-red-500/30 bg-red-500/10 text-red-100"
      : counts.warn ? "border-amber-500/30 bg-amber-500/10 text-amber-100"
        : "border-emerald-500/30 bg-emerald-500/10 text-emerald-100";
  const title = running ? "正在测试…"
    : report.state === "cancelled" ? "测试已停止"
      : report.state === "error" ? "测试没能完成"
        : counts.fail ? "发现问题" : counts.warn ? "基本可用，有几项需要注意" : "一切正常";
  return (
    <div className={`rounded-lg border px-3 py-2 ${tone}`}>
      <div className="font-medium">{title}</div>
      <div className="text-xs opacity-80">
        {parts.join(" · ") || "还没有结果"}
        {report.endedAt && ` · 用时 ${seconds(report.endedAt - report.startedAt)}`}
        {report.usage && report.usage.tokens > 0 && ` · 模型 ${report.usage.tokens} tokens${report.usage.cost > 0 ? `（$${report.usage.cost.toFixed(4)}）` : ""}`}
        {!running && ` · ${new Date(report.startedAt).toLocaleString()}`}
      </div>
      {report.error && <div className="mt-1 text-xs">{report.error}</div>}
    </div>
  );
}

/**
 * Test the selected agent (lib/agent/agent-test.ts): its configuration, each
 * tool through the real runtime with a scripted model, and optionally a small
 * task for its own model. Shows the latest report, also one run from another tab.
 */
export function AgentTestDialog({ agentName, model, report, onStart, onCancel, onClose }: {
  agentName: string;
  /** The model the agent uses, for the model test's note. */
  model: ModelRef | null;
  report?: AgentTestReport;
  onStart: (options: { model: boolean }) => Promise<unknown>;
  onCancel: () => void;
  onClose: () => void;
}) {
  const [withModel, setWithModel] = useState(report?.options.model ?? false);
  const [error, setError] = useState<string | null>(null);
  const running = report?.state === "running";

  const start = () => {
    setError(null);
    onStart({ model: withModel }).catch((reason: Error) => setError(reason.message));
  };

  return (
    <Modal
      title={`测试「${agentName}」`}
      onClose={onClose}
      footer={
        <>
          <label className={`flex items-center gap-2 text-xs ${running ? "text-zinc-600" : "cursor-pointer text-zinc-300"}`}>
            <input type="checkbox" className="accent-sky-500" checked={withModel} disabled={running} onChange={(e) => setWithModel(e.target.checked)} />
            包括模型实测{model ? `（${model.id}，会用掉少量 token）` : "（会用掉少量 token）"}
          </label>
          <span className="ml-auto" />
          <Button onClick={onClose}>关闭</Button>
          {running ? (
            <Button danger onClick={onCancel}>
              <Square className="size-3.5" /> 停止
            </Button>
          ) : (
            <Button primary onClick={start}>
              <FlaskConical className="size-3.5" /> {report ? "重新测试" : "开始测试"}
            </Button>
          )}
        </>
      }
    >
      <p className="text-xs leading-relaxed text-zinc-500">
        测试在这个 agent 的一个临时副本里进行：同样的指令、工具、技能、边界和桌面，但用单独的临时工作区和会话，测试完就删除，不会动它的对话和文件。
        每个工具都会真的调用一次（用内置的脚本模型，不花 token）；点击、输入、按键、打开应用这类会操作桌面的工具只列出、不执行。
        勾选模型实测后，还会让它自己的模型完成一个用到工具的小任务。
      </p>
      {error && <p className="text-xs text-red-300">{error}</p>}
      {report && <Summary report={report} />}
      {report && TEST_GROUPS.map((group) => {
        const checks = report.checks.filter((check) => check.group === group);
        if (!checks.length) return null;
        return (
          <section key={group}>
            <h3 className="mb-1 text-xs font-medium text-zinc-400">{TEST_GROUP_LABELS[group]}</h3>
            <ul className="divide-y divide-white/5">
              {checks.map((check) => <CheckRow key={check.id} check={check} />)}
            </ul>
          </section>
        );
      })}
    </Modal>
  );
}
