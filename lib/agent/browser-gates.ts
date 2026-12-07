/**
 * The browser gates CapyDesk runs (docs/browser-gate-design.md, "由 CapyDesk
 * 管理"): for each agent set to use browser-harness, a `browser-gate run
 * <id> --managed` process (capyspark/browser-gate/cli.ts) that talks to the
 * server over stdio. Its Chrome takes one of the machine's browser slots
 * (asked before it starts), its state goes into the agent's summary, and the
 * user signs in to sites through it.
 *
 * A gate that can't serve the agent as configured (exit status 2: no
 * boundary, no bubblewrap, no Chrome, another gate) is not restarted until
 * the agent's settings are saved again; one that exits otherwise is, after
 * 1 s, doubling to 30 s while it keeps exiting soon after starting.
 * Server-only.
 */
import fs from "node:fs";

import { browserMode, type AgentProfile } from "./agent-config";
import { JsonlProcess, type JsonlProcessOptions, type ProcessExit } from "./agent-process";
import type { BrowserReply, BrowserRequest } from "./approval-shared";
import { browserGateEntry, type NodeEntry } from "./capyspark-entry";
import { lineSplitter } from "./line-splitter";
import type { BrowserGateState } from "./protocol";

type Json = Record<string, unknown>;

/** What a gate reports (capyspark/browser-gate/gate.ts's GateStatus). */
interface GateStatus {
  browser: { pid: number; mode: "agent" | "login" } | null;
  client: boolean;
  login: boolean;
  lastActivity: string | null;
}

/** Where login mode shows its browser (the gate's LoginWhere). */
export type GateLoginWhere = { display?: string; headless?: boolean };

/** Where scripts/install-browser-gate.sh puts browser-harness and bh. */
export const HARNESS_PATHS = { harness: "/opt/browser-harness/bin/browser-harness", bh: "/usr/local/bin/bh" };

/** The gate's exit status for a setup problem (capyspark/browser-gate/cli.ts's EXIT.config). */
const EXIT_CONFIG = 2;
const RESTART_DELAY_MS = 1_000;
const MAX_RESTART_DELAY_MS = 30_000;
/** A gate that ran this long before exiting is restarted after the first delay again. */
const STABLE_MS = 60_000;
const READY_TIMEOUT_MS = 60_000;
/** The gate closes Chrome gently (up to 5 s) and exits by itself within 10 s of a signal. */
const STOP_GRACE_MS = 12_000;

export interface BrowserGatesOptions {
  stateDir: string;
  /** A gate's Chrome is about to start, or has stopped: the machine's browser slots. */
  browser(agentId: string, request: BrowserRequest): Promise<BrowserReply>;
  /** A gate's state changed (the agents' summaries). */
  onChange(agentId: string): void;
  log?: (message: string) => void;
  /** Run gates without bubblewrap (tests, development on a Mac). */
  allowUnsandboxed?: boolean;
  /** The gates' environment (default: the server's). */
  env?: Record<string, string | undefined>;
  /** The gate program (default: browserGateEntry()). */
  entry?: NodeEntry;
  harnessPaths?: { harness: string; bh: string };
}

class GateProcess extends JsonlProcess {
  constructor(
    options: JsonlProcessOptions,
    private readonly onRecord: (record: Json) => void,
    private readonly onLog: (line: string) => void,
  ) {
    super(options);
  }

  start() {
    this.spawnChild();
    this.child!.stderr!.on("data", lineSplitter((line) => {
      if (line.trim()) this.onLog(line);
    }));
  }

  protected route(record: Json) {
    this.onRecord(record);
  }

  /** Answer one of the gate's requests. */
  answer(id: string, data: unknown) {
    if (this.alive) this.write({ type: "response", id, command: "request", success: true, data });
  }
}

interface Gate {
  agentId: string;
  /** The agent is set to use browser-harness. */
  wanted: boolean;
  process: GateProcess | null;
  state: BrowserGateState["state"];
  error?: string;
  status: GateStatus | null;
  /** Its Chrome holds one of the machine's browser slots. */
  holdsSlot: boolean;
  startedAt: number;
  restartDelayMs: number;
  restartTimer: NodeJS.Timeout | null;
  readyTimer: NodeJS.Timeout | null;
}

/** The last line a gate wrote before exiting, without the command's prefix. */
function lastLine(stderr: string): string {
  const line = stderr.split("\n").map((text) => text.trim()).filter(Boolean).at(-1) ?? "";
  return line.replace(/^browser-gate: /, "");
}

/** Why a gate can't run (capyspark/browser-gate/agent.ts's setup problems), for the agent's settings. */
export function gateProblem(reason: string, agentId: string): string {
  if (/another browser gate is running/.test(reason)) {
    return `已经有一个浏览器网关在为这个 agent 运行（可能是 systemd 服务 capydesk-browser-gate@${agentId}）。先停掉它：sudo systemctl disable --now capydesk-browser-gate@${agentId}，再保存一次设置。`;
  }
  if (/bubblewrap can't run here/.test(reason)) {
    return "这台服务器上 bubblewrap 不能运行（npm run desktop:doctor 可以看原因）：没有沙箱，浏览器网关的地址这个用户的所有进程都读得到，所以不启动。";
  }
  if (/no Chrome or Chromium found/.test(reason)) {
    return "没有找到 Chrome 或 Chromium：在 Ubuntu 上运行 sudo scripts/install-ubuntu-deps.sh --chrome 安装，或者设置 CAPYDESK_BROWSER。";
  }
  if (/has no workspace boundary/.test(reason)) return "这个 agent 没有工作区边界：browser-harness 需要越界写需确认或严格。";
  return reason || "浏览器网关无法为这个 agent 运行。";
}

export class BrowserGates {
  private readonly gates = new Map<string, Gate>();
  /** Gates being stopped: a new one for the same agent waits, or it would find the old one's control socket. */
  private readonly stopping = new Map<string, Promise<void>>();
  private closed = false;
  private harness: { at: number; installed: boolean } | null = null;

  constructor(private readonly options: BrowserGatesOptions) {}

  private log(message: string) {
    this.options.log?.(message);
  }

  /** Run or stop an agent's gate to match its profile. A gate that failed is tried again. */
  set(profile: AgentProfile) {
    if (this.closed) return;
    if (browserMode(profile) !== "harness") {
      if (this.gates.has(profile.id)) void this.remove(profile.id);
      return;
    }
    let gate = this.gates.get(profile.id);
    if (!gate) {
      gate = {
        agentId: profile.id, wanted: true, process: null, state: "starting", status: null, holdsSlot: false,
        startedAt: 0, restartDelayMs: RESTART_DELAY_MS, restartTimer: null, readyTimer: null,
      };
      this.gates.set(profile.id, gate);
    }
    if (gate.process || gate.restartTimer) return;
    gate.restartDelayMs = RESTART_DELAY_MS;
    gate.state = "starting";
    gate.error = undefined;
    this.changed(gate);
    const previous = this.stopping.get(profile.id);
    const target = gate;
    if (previous) void previous.then(() => this.launch(target));
    else this.launch(gate);
  }

  /** Stop an agent's gate (the setting is off, or the agent is deleted). */
  remove(agentId: string): Promise<void> {
    const gate = this.gates.get(agentId);
    if (!gate) return this.stopping.get(agentId) ?? Promise.resolve();
    this.gates.delete(agentId);
    gate.wanted = false;
    if (gate.restartTimer) clearTimeout(gate.restartTimer);
    gate.restartTimer = null;
    const child = gate.process;
    const done = (child ? child.stop(STOP_GRACE_MS) : Promise.resolve()).finally(() => {
      if (this.stopping.get(agentId) === done) this.stopping.delete(agentId);
      this.releaseSlot(gate);
      this.options.onChange(agentId);
    });
    this.stopping.set(agentId, done);
    return done;
  }

  /** What an agent's summary shows, when it uses browser-harness. */
  state(agentId: string): BrowserGateState | undefined {
    const gate = this.gates.get(agentId);
    if (!gate) return undefined;
    const status = gate.status;
    return {
      state: gate.state,
      ...(gate.error ? { error: gate.error } : {}),
      chrome: status?.login ? "login" : status?.browser?.mode ?? "off",
      client: status?.client ?? false,
      lastActivity: status?.lastActivity ? Date.parse(status.lastActivity) : null,
      harnessInstalled: this.harnessInstalled(),
    };
  }

  /** The agent's gate process is running (its browser slot, if it holds one, is in use). */
  alive(agentId: string): boolean {
    return Boolean(this.gates.get(agentId)?.process?.alive);
  }

  /** Open the agent's browser for the user to sign in to sites; resolves with where it shows. */
  async login(agentId: string): Promise<GateLoginWhere> {
    return this.running(agentId).send<GateLoginWhere>({ type: "login" }, 90_000);
  }

  /** End login mode: the agent can use its browser again. */
  async loginDone(agentId: string): Promise<void> {
    await this.running(agentId).send({ type: "login_done" }, 30_000);
  }

  async shutdown() {
    this.closed = true;
    await Promise.all([...this.gates.keys()].map((agentId) => this.remove(agentId)));
    await Promise.all([...this.stopping.values()]);
  }

  private running(agentId: string): GateProcess {
    const gate = this.gates.get(agentId);
    if (!gate) throw new Error("这个 agent 没有使用 browser-harness。");
    if (gate.state !== "running" || !gate.process?.alive) throw new Error(gate.error ? `浏览器网关没有在运行：${gate.error}` : "浏览器网关还没有启动好，请稍后再试。");
    return gate.process;
  }

  private harnessInstalled(): boolean {
    const now = Date.now();
    if (!this.harness || now - this.harness.at > 30_000) {
      const paths = this.options.harnessPaths ?? HARNESS_PATHS;
      this.harness = { at: now, installed: fs.existsSync(paths.harness) && fs.existsSync(paths.bh) };
    }
    return this.harness.installed;
  }

  private changed(gate: Gate) {
    if (this.gates.get(gate.agentId) === gate) this.options.onChange(gate.agentId);
  }

  private launch(gate: Gate) {
    if (this.closed || !gate.wanted || gate.process || this.gates.get(gate.agentId) !== gate) return;
    const { agentId } = gate;
    const entry = this.options.entry ?? browserGateEntry();
    const child: GateProcess = new GateProcess(
      {
        entry: entry.entry,
        nodeArgs: entry.nodeArgs,
        args: ["run", agentId, "--managed", ...(this.options.allowUnsandboxed ? ["--allow-unsandboxed"] : [])],
        cwd: process.cwd(),
        env: { ...(this.options.env ?? process.env), NODE_ENV: undefined, CAPYDESK_STATE_DIR: this.options.stateDir },
        label: `the browser gate of ${agentId}`,
      },
      (record) => this.onRecord(gate, child, record),
      (line) => this.log(`[browser-gate ${agentId}] ${line}`),
    );
    gate.process = child;
    gate.status = null;
    gate.startedAt = Date.now();
    child.on("exit", (exit) => this.onExit(gate, child, exit));
    child.start();
    gate.readyTimer = setTimeout(() => {
      if (gate.process !== child || gate.state === "running") return;
      this.log(`the browser gate of ${agentId} did not start in time; stopping it`);
      void child.stop();
    }, READY_TIMEOUT_MS);
    gate.readyTimer.unref();
  }

  private onRecord(gate: Gate, child: GateProcess, record: Json) {
    if (gate.process !== child) return;
    switch (record.type) {
      case "ready":
      case "status": {
        if (!record.status || typeof record.status !== "object") return;
        gate.status = record.status as GateStatus;
        if (gate.state !== "running") {
          gate.state = "running";
          gate.error = undefined;
          if (gate.readyTimer) clearTimeout(gate.readyTimer);
          gate.readyTimer = null;
          if (record.type === "ready") this.log(`browser gate of ${gate.agentId} running`);
        }
        this.changed(gate);
        return;
      }
      case "request": {
        const id = record.id;
        if (typeof id !== "string") return;
        if (record.op !== "browser_start") {
          child.answer(id, { ok: false, error: `unknown request ${String(record.op)}` });
          return;
        }
        void this.options.browser(gate.agentId, { op: "browser_start" }).catch((error: Error) => ({ ok: false as const, error: error.message })).then((reply) => {
          if (reply.ok && (gate.process !== child || !child.alive)) {
            // The gate went while the slot was being found: give it back.
            void this.options.browser(gate.agentId, { op: "browser_stopped" }).catch(() => {});
            return;
          }
          if (reply.ok) gate.holdsSlot = true;
          child.answer(id, reply);
        });
        return;
      }
      case "browser_stopped":
        this.releaseSlot(gate);
        return;
    }
  }

  private releaseSlot(gate: Gate) {
    if (!gate.holdsSlot) return;
    gate.holdsSlot = false;
    void this.options.browser(gate.agentId, { op: "browser_stopped" }).catch(() => {});
  }

  private onExit(gate: Gate, child: GateProcess, exit: ProcessExit) {
    if (gate.process !== child) return;
    gate.process = null;
    gate.status = null;
    if (gate.readyTimer) clearTimeout(gate.readyTimer);
    gate.readyTimer = null;
    this.releaseSlot(gate);
    if (!gate.wanted || this.closed || this.gates.get(gate.agentId) !== gate) {
      gate.state = "stopped";
      return;
    }
    const reason = lastLine(exit.stderr);
    if (exit.code === EXIT_CONFIG) {
      gate.state = "failed";
      gate.error = gateProblem(reason, gate.agentId);
      this.log(`browser gate of ${gate.agentId} cannot run: ${reason}`);
      this.changed(gate);
      return;
    }
    const delay = Date.now() - gate.startedAt > STABLE_MS ? RESTART_DELAY_MS : gate.restartDelayMs;
    gate.restartDelayMs = Math.min(delay * 2, MAX_RESTART_DELAY_MS);
    gate.state = "starting";
    gate.error = `浏览器网关退出了（${exit.signal ?? `code ${exit.code}`}）${reason ? `：${reason}` : ""}；${delay / 1000} 秒后重启。`;
    this.log(`browser gate of ${gate.agentId} exited (${exit.signal ?? `code ${exit.code}`})${reason ? `: ${reason}` : ""}; restarting in ${delay / 1000} s`);
    gate.restartTimer = setTimeout(() => {
      gate.restartTimer = null;
      this.launch(gate);
    }, delay);
    gate.restartTimer.unref();
    this.changed(gate);
  }
}
