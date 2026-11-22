/**
 * Test an agent from the command line: asks the running CapyDesk server (the
 * same `test_agent` request as the 测试 dialog, lib/agent/agent-test.ts) and
 * prints the report as it comes in. Exits 1 when a check failed.
 *
 *   npm run agent:test                       # the default agent
 *   npm run agent:test -- 研究员 --model       # an agent by name or id, with the model test
 *   npm run agent:test -- --all              # every agent, one after another
 *   npm run agent:test -- --list             # the agents and their latest results
 *   npm run agent:test -- --json main        # the final report as JSON
 *
 * Options: --url <http://127.0.0.1:3000> (or PORT/HOST as the server uses them).
 * A server that asks for an access code (docs/remote-access.md): put it in
 * CAPYDESK_ACCESS_CODE for this command, and it signs in first.
 */
import { parseArgs } from "node:util";

import WebSocket from "ws";

import { TEST_GROUP_LABELS, TEST_GROUPS, testCounts, type AgentTestReport, type TestCheckStatus } from "../lib/agent/agent-test-shared";
import { AGENT_WEBSOCKET_PATH, type AgentSummary, type ServerMessage } from "../lib/agent/protocol";

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    model: { type: "boolean", default: false },
    all: { type: "boolean", default: false },
    list: { type: "boolean", default: false },
    json: { type: "boolean", default: false },
    url: { type: "string" },
  },
});

const base = opts.url ?? `http://${process.env.HOST && process.env.HOST !== "0.0.0.0" ? process.env.HOST : "127.0.0.1"}:${process.env.PORT ?? 3000}`;
const wsUrl = `${base.replace(/^http/, "ws").replace(/\/$/, "")}${AGENT_WEBSOCKET_PATH}`;
const color = process.stdout.isTTY ? (code: number, text: string) => `\x1b[${code}m${text}\x1b[0m` : (_code: number, text: string) => text;
const MARK: Record<TestCheckStatus, string> = {
  pending: color(90, "·"), running: color(36, "…"), pass: color(32, "✓"), warn: color(33, "!"), fail: color(31, "✗"), skip: color(90, "-"),
};

/**
 * The session cookie when the server asks for an access code: signs in with
 * CAPYDESK_ACCESS_CODE (lib/auth/access.ts). None when it asks for none.
 */
async function signIn(): Promise<string | undefined> {
  const status = await fetch(`${base.replace(/\/$/, "")}/api/auth/status`).then((response) => response.json() as Promise<{ enabled?: boolean }>).catch(() => null);
  if (!status?.enabled) return undefined;
  const code = process.env.CAPYDESK_ACCESS_CODE;
  if (!code) throw new Error("这台服务器需要访问码：用 CAPYDESK_ACCESS_CODE=<访问码> npm run agent:test … 运行。");
  const response = await fetch(`${base.replace(/\/$/, "")}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
  });
  const cookie = response.headers.getSetCookie().find((value) => value.startsWith("capydesk_session="))?.split(";")[0];
  if (!response.ok || !cookie) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(`登录失败：${body.error ?? response.status}`);
  }
  return cookie;
}

async function connect(): Promise<{ socket: WebSocket; agents: AgentSummary[]; reports: Map<string, AgentTestReport>; on: (listener: (message: ServerMessage) => void) => void }> {
  const cookie = await signIn();
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(wsUrl, cookie ? { headers: { Cookie: cookie } } : {});
    const reports = new Map<string, AgentTestReport>();
    const listeners = new Set<(message: ServerMessage) => void>();
    let agents: AgentSummary[] | null = null;
    socket.on("error", (error) => reject(new Error(`连不上 ${wsUrl}：${error.message}（服务器在运行吗？npm run dev）`)));
    socket.on("message", (data) => {
      const message = JSON.parse(String(data)) as ServerMessage;
      if (message.type === "agent_test" && message.report) reports.set(message.agentId, message.report);
      for (const listener of listeners) listener(message);
      if (message.type === "agents" && !agents) {
        agents = message.agents.filter((agent) => !agent.group);
        // The latest reports come right after the roster; give them a moment.
        setTimeout(() => resolve({ socket, agents: agents!, reports, on: (listener) => listeners.add(listener) }), 200);
      }
    });
  });
}

function summaryLine(report: AgentTestReport): string {
  const counts = testCounts(report);
  const parts = [`${counts.pass} 通过`, counts.warn && `${counts.warn} 注意`, counts.fail && color(31, `${counts.fail} 失败`), counts.skip && `${counts.skip} 跳过`].filter(Boolean);
  const took = report.endedAt ? `，用时 ${((report.endedAt - report.startedAt) / 1000).toFixed(1)} 秒` : "";
  const usage = report.usage?.tokens ? `，模型 ${report.usage.tokens} tokens${report.usage.cost ? ` $${report.usage.cost.toFixed(4)}` : ""}` : "";
  const state = report.state === "done" ? "" : `（${{ running: "进行中", cancelled: "已停止", error: "出错" }[report.state]}）`;
  return `${parts.join("，")}${took}${usage}${state}`;
}

function printReport(report: AgentTestReport) {
  for (const group of TEST_GROUPS) {
    const checks = report.checks.filter((check) => check.group === group);
    if (!checks.length) continue;
    console.log(`\n  ${color(1, TEST_GROUP_LABELS[group])}`);
    for (const check of checks) console.log(`   ${MARK[check.status]} ${check.label}${check.detail ? color(90, `  ${check.detail}`) : ""}`);
  }
  if (report.error) console.log(color(31, `\n  ${report.error}`));
  console.log(`\n  ${summaryLine(report)}\n`);
}

function find(agents: AgentSummary[], wanted: string): AgentSummary {
  const agent = agents.find((candidate) => candidate.id === wanted) ?? agents.find((candidate) => candidate.name === wanted);
  if (!agent) throw new Error(`没有叫“${wanted}”的 agent。可用的：${agents.map((candidate) => `${candidate.name}（${candidate.id}）`).join("、")}`);
  return agent;
}

async function main() {
  const { socket, agents, reports, on } = await connect();
  try {
    if (opts.list) {
      for (const agent of agents) {
        const report = reports.get(agent.id);
        console.log(`${agent.name}（${agent.id}）${report ? `：${summaryLine(report)}，${new Date(report.startedAt).toLocaleString()}` : "：还没测试过"}`);
      }
      return 0;
    }
    const targets = opts.all ? agents : [find(agents, positionals[0] ?? "main")];
    let failed = 0;
    for (const agent of targets) {
      if (!opts.json) console.log(`${color(1, `测试「${agent.name}」`)}${opts.model ? "（含模型实测）" : ""}…`);
      const requestId = `cli-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const shown = new Set<string>();
      let group: string | null = null;
      const report = await new Promise<AgentTestReport>((resolve, reject) => {
        on((message) => {
          if (message.type === "agent_test" && message.agentId === agent.id && message.report && !opts.json) {
            // Each check once, when it has its result.
            for (const check of message.report.checks) {
              if (shown.has(check.id) || check.status === "pending" || check.status === "running") continue;
              shown.add(check.id);
              if (check.group !== group) {
                group = check.group;
                console.log(`\n  ${color(1, TEST_GROUP_LABELS[check.group])}`);
              }
              console.log(`   ${MARK[check.status]} ${check.label}${check.detail ? color(90, `  ${check.detail}`) : ""}`);
            }
          }
          if (message.type === "reply" && message.requestId === requestId) {
            if (message.error) reject(new Error(message.error));
            else resolve(message.data as AgentTestReport);
          }
        });
        socket.send(JSON.stringify({ type: "test_agent", requestId, agentId: agent.id, options: { model: opts.model } }));
      });
      if (opts.json) console.log(JSON.stringify(report, null, 2));
      else if (shown.size) {
        // The checks were printed as they finished: only the outcome is left.
        if (report.error) console.log(color(31, `\n  ${report.error}`));
        console.log(`\n  ${summaryLine(report)}\n`);
      } else printReport(report);
      if (report.state !== "done" || report.checks.some((check) => check.status === "fail")) failed++;
    }
    return failed ? 1 : 0;
  } finally {
    socket.close();
  }
}

main().then((code) => process.exit(code), (error: Error) => {
  console.error(error.message);
  process.exit(2);
});
