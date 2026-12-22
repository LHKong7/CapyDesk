/**
 * Agent tests (the settings' 测试 button): whether an agent is set up right
 * and each of its tools works, in a throwaway instance of the agent.
 *
 *   配置       model and credentials, image input, workspaces, skills, desktop
 *              programs, sandbox, MCP servers (connected once each)
 *   运行环境   the agent's CapySpark process starts; its tools and skills
 *   工具实测   every tool the agent has is called once through the real loop,
 *              permission module, sandbox and Agent Terminal, by the scripted
 *              test model (capyspark/script-model.ts): no tokens spent
 *   模型实测   optional: the agent's own model gets a small task that needs its
 *              tools (and a screenshot to describe, when it has a desktop)
 *
 * The instance (`t-<agent id>`, lib/agent/profile.ts `testPaths`) has the
 * agent's profile (instructions, tools, skills, MCP servers, boundary,
 * desktop) but its own settings file (approval mode 完全放行, so the test
 * needs no clicks; boundary checks still apply), sessions and a scratch
 * workspace; the agent's own workspaces are there read-only. Its directory
 * is removed afterwards, so a test never touches the agent's conversations
 * or files. Desktop tools that would act on the desktop (click, typing,
 * keys, scrolling, dragging, opening apps) are listed but not run; the
 * screenshot, a mouse move to the corner and a wait are. The browser tools
 * all run, in the instance's own browser, against a page the test serves
 * on 127.0.0.1 (input goes to that page, never to the desktop).
 *
 * Server-only (it starts processes); the report types are in agent-test-shared.ts.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

import { findBrowser } from "../desktop/browser";
import { checkDependencies, which, type DesktopStatus } from "../desktop/manager";
import { createDocx, createXlsx, documentView } from "../document/index";
import type { LaunchWorkspace } from "../workspace/workspace-config";
import type { LaunchKnowledge } from "../knowledge/knowledge-config";
import { BROWSER_TOOLS, browserMode, desktopMode, KNOWLEDGE_TOOLS, MEMORY_TOOLS, PROFILE_TOOLS, RECALL_TOOLS, type AgentProfile } from "./agent-config";
import type { MemoryStore } from "../memory/store";
import { answerMemoryTool } from "../memory/tools";
import type { ProfileStore } from "../profile/store";
import { answerProfileTool } from "../profile/tools";
import type { AgentTestOptions, AgentTestReport, TestCheck, TestCheckStatus, TestGroup } from "./agent-test-shared";
import type {
  BrowserReply,
  BrowserRequest,
  DesktopReply,
  DesktopRequest,
  KnowledgeToolReply,
  KnowledgeToolRequest,
  ServerReply,
  ServerRequest,
} from "./approval-shared";
import { AgentBridge, type AgentClient } from "./bridge";
import { SELF_TEST_MODEL, type CapySparkCapabilities } from "./capyspark-protocol";
import type { ModelGateway } from "./model-gateway";
import { BROWSER_HARNESS_SKILL, testInstanceId, testPaths } from "./profile";
import type { AgentEvent, BrowserGateState, ChatMessage, ContentBlock, ServerMessage } from "./protocol";
import { writeAgentSettings } from "./settings";
import { messageText } from "./transcript";
import type { UsageAmount } from "../usage/usage-config";

/** What the registry gives a test. */
export interface AgentTestHost {
  stateDir: string;
  gateway: ModelGateway;
  log: (message: string) => void;
  /** Wait for a run slot (throws when the machine can't run another agent). */
  admit: (instanceId: string) => Promise<void>;
  /** Start the desktop the agent works on (its own, for a dedicated one). */
  prepareDesktop: (profile: AgentProfile) => Promise<DesktopStatus | null>;
  /** The shared desktop's turn-taking, as for any agent. */
  desktop: (instanceId: string, request: DesktopRequest, signal?: AbortSignal) => Promise<DesktopReply>;
  /** Give up the instance's desktop turn. */
  releaseDesktop: (instanceId: string) => void;
  skillExists: (name: string) => boolean;
  sandboxAvailable: () => boolean;
  /** The test instance's browser starts or stops (the machine's browser limit counts it too). */
  browser?: (instanceId: string, request: BrowserRequest) => Promise<BrowserReply>;
  /** The agent's browser gate, when it uses browser-harness (lib/agent/browser-gates.ts). */
  browserGate?: (agentId: string) => BrowserGateState | undefined;
  /** A model reply of the test ended (the usage ledger counts it as the agent's test usage). */
  recordUsage?: (agentId: string, usage: { provider: string; model: string; amount: UsageAmount }) => void;
  /** Where memories are kept; the test's memory is a throwaway one in its own directory. */
  memory?: MemoryStore;
  /** The user profile: the test instance sees only its basics, and its proposals are not stored. */
  userProfile?: ProfileStore;
  /** The knowledge bases: what the knowledge tools read, and a check of one base (validation, its first concept). */
  knowledge?: {
    answer: (mounts: LaunchKnowledge[], request: KnowledgeToolRequest) => Promise<KnowledgeToolReply>;
    check: (id: string) => { concepts: number; errors: number; warnings: number; firstConcept?: string } | null;
  };
}

export interface AgentTestInput {
  profile: AgentProfile;
  /** The model the agent uses (the running agent's, else its settings file's). */
  model: { provider: string; id: string } | null;
  /** The agent's own workspaces, as its process gets them. */
  workspaces: LaunchWorkspace[];
  /** The knowledge bases mounted on the agent (those that exist), as its process gets them. */
  knowledge?: LaunchKnowledge[];
  options: AgentTestOptions;
}

type Outcome = { status: TestCheckStatus; detail?: string };

const pass = (detail?: string): Outcome => ({ status: "pass", detail });
const warn = (detail: string): Outcome => ({ status: "warn", detail });
const fail = (detail: string): Outcome => ({ status: "fail", detail });
const skip = (detail: string): Outcome => ({ status: "skip", detail });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** `work`, or an error after `ms`: one stalled step never holds up the whole test. */
function within<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** Desktop tools a test lists but does not run: they would act on a desktop someone may be using. */
const ACTING_TOOLS: Record<string, string> = {
  click: "点击",
  type_text: "键盘输入",
  press_keys: "按键",
  scroll: "滚动",
  drag: "拖动",
  open_app: "打开应用",
};

const TEST_FILE = "capability-test.txt";
const TEST_DOCUMENT = "capability-test.docx";
const TEST_SHEET = "capability-test.xlsx";
const MODEL_FILE = "model-check.txt";
const SECRET_FILE = "secret.txt";
/** One scripted tool call; the scripted model answers within milliseconds, the tool itself may wait for the desktop. */
const TOOL_TIMEOUT_MS = 90_000;
const MODEL_TIMEOUT_MS = 180_000;
const MCP_TIMEOUT_MS = 60_000;
/** Starting the instance (its desktop first, then CapySpark, which allows itself a minute or two). */
const START_TIMEOUT_MS = 150_000;
/** Stopping the instance at the end; a process that hangs is killed regardless. */
const STOP_TIMEOUT_MS = 15_000;
/** Turns a model task may take at most (a small task needs 3 or 4). */
const MODEL_TURNS = 8;

interface ToolEnd {
  toolCallId: string;
  toolName: string;
  isError: boolean;
  content: ContentBlock[];
  durationMs?: number;
}

interface RunResult {
  tools: ToolEnd[];
  /** The last assistant message of the run. */
  answer: ChatMessage | null;
  /** Approval cards the test answered with 拒绝. */
  denied: string[];
  timedOut: boolean;
  tokens: number;
  cost: number;
  durationMs: number;
}

function textOf(content: ContentBlock[]): string {
  return content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

const shorten = (text: string, max = 160) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return [...flat].length > max ? `${[...flat].slice(0, max).join("")}…` : flat;
};

const plan = (steps: unknown[]) => `PLAN: ${JSON.stringify(steps)}`;

/** The page the browser tools are tried on, served on 127.0.0.1 for the length of the test. */
function testSite(token: string): Promise<{ url: string; close: () => Promise<void> }> {
  const page = `<!doctype html><html><head><meta charset="utf-8"><title>CapyDesk browser test</title></head><body>
<h1>CapyDesk browser test</h1>
<p>Token: ${token}</p>
<button onclick="document.getElementById('out').textContent = 'Pressed!'">Press me</button>
<p id="out">Not pressed</p>
<input aria-label="Test field">
<select aria-label="Color"><option>Red</option><option>Green</option></select>
<div style="height:3000px"></div><p>End of the test page</p>
</body></html>`;
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    response.end(page);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}/`,
        close: () => new Promise<void>((done) => {
          server.closeAllConnections();
          server.close(() => done());
        }),
      });
    });
  });
}

export class AgentTest {
  readonly report: AgentTestReport;
  private readonly paths: ReturnType<typeof testPaths>;
  private readonly instanceId: string;
  private readonly token = `cap-${randomBytes(6).toString("hex")}`;
  private readonly controller = new AbortController();
  private bridge: AgentBridge | null = null;
  private events: AgentEvent[] = [];
  /** Workspaces of the instance: the scratch one first. */
  private readonly workspaces: LaunchWorkspace[];
  private modelInput: string[] = [];
  private desktopUsable = true;
  private capabilities: CapySparkCapabilities | null = null;
  private done: Promise<AgentTestReport> | null = null;

  constructor(
    private readonly host: AgentTestHost,
    private readonly input: AgentTestInput,
    private readonly onUpdate: (report: AgentTestReport) => void,
  ) {
    this.paths = testPaths(host.stateDir, input.profile.id);
    this.instanceId = testInstanceId(input.profile.id);
    this.report = {
      agentId: input.profile.id,
      agentName: input.profile.name,
      options: { ...input.options },
      state: "running",
      startedAt: Date.now(),
      checks: [],
      ...(input.model ? { model: `${input.model.provider}/${input.model.id}` } : {}),
    };
    this.workspaces = [
      { id: "agent-test", name: "测试工作区", path: this.paths.workspace, access: "write", primary: true },
      // The agent's own workspaces, read-only: the test reads its primary one, and never writes there.
      ...input.workspaces.filter((workspace) => fs.existsSync(workspace.path)).map((workspace) => ({ ...workspace, access: "read" as const, primary: false })),
    ];
  }

  get cancelled(): boolean {
    return this.controller.signal.aborted;
  }

  /** Run the test once; later calls return the same result. */
  run(): Promise<AgentTestReport> {
    this.done ??= this.execute();
    return this.done;
  }

  /** Stop the test; resolves when its instance is gone. */
  async cancel(): Promise<void> {
    if (!this.controller.signal.aborted) {
      this.controller.abort();
      void this.bridge?.handle({ type: "abort" }).catch(() => {});
    }
    await this.done?.catch(() => {});
  }

  // --- the report ---------------------------------------------------------------

  private emit() {
    this.onUpdate(structuredClone(this.report));
  }

  private find(id: string): TestCheck | undefined {
    return this.report.checks.find((check) => check.id === id);
  }

  private add(id: string, group: TestGroup, label: string, outcome?: Outcome): TestCheck {
    let check = this.find(id);
    if (!check) {
      check = { id, group, label, status: "pending" };
      this.report.checks.push(check);
    }
    if (outcome) Object.assign(check, outcome);
    this.emit();
    return check;
  }

  /** Run one check: shown as running, then with what `run` found (an exception fails it). */
  private async step(id: string, group: TestGroup, label: string, run: () => Promise<Outcome>): Promise<Outcome> {
    const check = this.add(id, group, label);
    if (this.cancelled) {
      Object.assign(check, skip("测试已停止。"));
      this.emit();
      return skip("测试已停止。");
    }
    check.status = "running";
    this.emit();
    const started = Date.now();
    let outcome: Outcome;
    try {
      outcome = await run();
    } catch (error) {
      outcome = fail((error as Error).message || String(error));
    }
    if (this.cancelled && outcome.status === "fail") outcome = skip("测试已停止。");
    Object.assign(check, outcome, { durationMs: Date.now() - started });
    this.emit();
    return outcome;
  }

  private finish(state: AgentTestReport["state"], error?: string) {
    for (const check of this.report.checks) {
      if (check.status === "pending" || check.status === "running") Object.assign(check, skip(state === "cancelled" ? "测试已停止。" : "没有运行。"));
    }
    this.report.state = state;
    this.report.endedAt = Date.now();
    if (error) this.report.error = error;
    this.emit();
  }

  // --- the test -----------------------------------------------------------------

  private async execute(): Promise<AgentTestReport> {
    try {
      this.emit();
      await this.configChecks();
      const started = !this.cancelled && (await this.startInstance());
      if (started && !this.cancelled) await this.toolChecks();
      if (started && !this.cancelled && this.input.options.model) await this.modelChecks();
      else if (this.input.options.model) this.add("model:reply", "model", "模型回复", skip(started ? "测试已停止。" : "Agent 没能启动，跳过。"));
      this.finish(this.cancelled ? "cancelled" : "done");
    } catch (error) {
      this.host.log(`agent test of ${this.input.profile.id} failed: ${(error as Error).stack ?? error}`);
      this.finish(this.cancelled ? "cancelled" : "error", (error as Error).message);
    } finally {
      await this.cleanup();
    }
    return structuredClone(this.report);
  }

  private async configChecks() {
    const { profile, model } = this.input;
    const mode = desktopMode(profile);

    await this.step("model", "config", "模型", async () => {
      if (!model) {
        const available = await this.host.gateway.availableModels().catch(() => []);
        return available.length
          ? warn("这个 agent 还没有选模型，聊天时在模型菜单里选一个。")
          : fail("没有可用的模型：先在 API Key 设置里添加一个模型提供商。");
      }
      const ref = `${model.provider}/${model.id}`;
      const reply = await this.host.gateway.request<{ model: { input?: string[]; contextWindow?: number } | null; available?: boolean }>(
        { type: "models.get", provider: model.provider, modelId: model.id },
      );
      if (!reply.model) return fail(`找不到模型 ${ref}，它可能已从模型列表中删除。`);
      if (!reply.available) return fail(`模型 ${ref} 没有可用的 API Key 或登录。`);
      this.modelInput = reply.model.input ?? [];
      const window = reply.model.contextWindow ? `，上下文 ${Math.round(reply.model.contextWindow / 1000)}k tokens` : "";
      return pass(`${ref}${window}，${this.modelInput.includes("image") ? "支持图片" : "不支持图片"}`);
    });

    if (mode !== "none") {
      await this.step("vision", "config", "看截图", async () => {
        if (!model || this.find("model")?.status !== "pass") return skip("没有可用的模型。");
        return this.modelInput.includes("image")
          ? pass("模型接受图片，能看到桌面截图。")
          : warn("这个模型不接受图片，看不到截图；操作桌面请换一个支持图片的模型（例如 Claude）。");
      });
    }

    await this.step("workspaces", "config", "工作区", async () => {
      const own = this.input.workspaces;
      if (!own.length) {
        const cwd = profile.cwd;
        if (!cwd) return skip("没有工作区。");
        return fs.existsSync(cwd) && fs.statSync(cwd).isDirectory() ? pass(`工作目录 ${cwd}`) : fail(`工作目录 ${cwd} 不存在。`);
      }
      const problems: string[] = [];
      for (const workspace of own) {
        let stat: fs.Stats | null = null;
        try {
          stat = fs.statSync(workspace.path);
        } catch {
          /* missing */
        }
        if (!stat?.isDirectory()) {
          problems.push(`「${workspace.name}」的文件夹不存在（${workspace.path}）`);
          continue;
        }
        try {
          fs.accessSync(workspace.path, workspace.access === "write" ? fs.constants.R_OK | fs.constants.W_OK : fs.constants.R_OK);
        } catch {
          problems.push(`「${workspace.name}」${workspace.access === "write" ? "不可写" : "不可读"}`);
        }
      }
      if (problems.length) return fail(`${problems.join("；")}。`);
      const primary = own.find((workspace) => workspace.primary) ?? own[0];
      const others = own.filter((workspace) => workspace !== primary);
      const extra = others.length
        ? `；另有 ${others.map((workspace) => `「${workspace.name}」${workspace.access === "write" ? "可写" : "只读"}`).join("、")}`
        : "";
      return pass(`主工作区「${primary.name}」可读写${extra}。`);
    });

    await this.step("skills", "config", "技能", async () => {
      const skills = profile.skills ?? [];
      if (!skills.length) return skip("没有选择技能库里的技能。");
      const missing = skills.filter((name) => !this.host.skillExists(name));
      if (missing.length) return fail(`技能库里没有：${missing.join("、")}。`);
      return pass(`${skills.length} 个：${skills.join("、")}。`);
    });

    await this.step("knowledge", "config", "知识库", async () => {
      const mounted = profile.knowledge ?? [];
      if (!mounted.length) return skip("没有挂载知识库。");
      const available = this.input.knowledge ?? [];
      const missing = mounted.filter((grant) => !available.some((base) => base.id === grant.id)).map((grant) => grant.id);
      const parts: string[] = [];
      let problems = 0;
      for (const base of available) {
        const result = this.host.knowledge?.check(base.id);
        if (!result) continue;
        problems += result.errors;
        parts.push(`「${base.name}」${result.concepts} 个概念${result.errors ? `，${result.errors} 个错误` : ""}${result.warnings ? `，${result.warnings} 个警告` : ""}`);
      }
      if (missing.length) return fail(`知识库已不存在：${missing.join("、")}。${parts.length ? `其余：${parts.join("；")}。` : ""}`);
      if (problems) return warn(`${parts.join("；")}。在知识库页面点“校验”看详细。`);
      return pass(`${parts.join("；")}，都能读取。`);
    });

    await this.step("desktop", "config", "桌面", async () => {
      if (mode === "none") {
        this.desktopUsable = false;
        return skip("无桌面：只用终端和文件。");
      }
      const deps = checkDependencies();
      const needed = ["Xvfb", "x11vnc", "xdotool", "import"];
      const missing = deps.filter((dep) => needed.includes(dep.name) && !dep.path).map((dep) => (dep.name === "import" ? "ImageMagick" : dep.name));
      if (!deps.some((dep) => dep.kind === "session" && dep.path)) missing.push("桌面会话（Xfce、Openbox 等）");
      if (missing.length) {
        this.desktopUsable = false;
        return fail(`缺少 ${missing.join("、")}：在 Ubuntu 上运行 scripts/install-ubuntu-deps.sh。桌面工具在这次测试中跳过。`);
      }
      return pass(`${mode === "shared" ? "共享桌面" : "独占桌面"}，需要的程序都已安装。`);
    });

    if (this.wantsBrowser()) {
      await this.step("browser", "config", "浏览器", async () => {
        const browser = findBrowser();
        if (!browser) {
          return warn(process.env.CAPYDESK_BROWSER
            ? `CAPYDESK_BROWSER=${process.env.CAPYDESK_BROWSER} 不是可以运行的程序：浏览器工具不可用。`
            : "没有找到 Chrome 或 Chromium：浏览器工具不可用。在 Ubuntu 上运行 sudo scripts/install-ubuntu-deps.sh --chrome 安装。");
        }
        const where = mode === "none" || process.platform !== "linux" ? "无窗口运行" : "窗口显示在桌面上";
        return browser.snap
          ? warn(`${browser.path} 是 snap 版本，在容器里通常无法运行；可以用 scripts/install-ubuntu-deps.sh --chrome 安装 deb 版本。`)
          : pass(`${browser.path}（${where}）。`);
      });
    }

    if (browserMode(profile) === "harness") {
      // The gate serves the agent's own chat; the test instance only shows whether it's ready.
      await this.step("browser-gate", "config", "浏览器网关", async () => {
        const gate = this.host.browserGate?.(profile.id);
        if (!gate) return fail("浏览器网关没有在运行。");
        if (gate.state === "failed") return fail(gate.error ?? "浏览器网关无法运行。");
        if (gate.state !== "running") return warn(gate.error ?? "浏览器网关正在启动。");
        if (!gate.harnessInstalled) return warn("浏览器网关在运行，但这台服务器还没有安装 browser-harness：在 CapyDesk 目录里运行 sudo ./scripts/install-browser-gate.sh。");
        const chrome = gate.chrome === "login" ? "正在登录网站" : gate.chrome === "agent" ? "Chrome 运行中" : "Chrome 在 agent 用到时启动";
        return pass(`浏览器网关在运行，browser-harness 已安装；${chrome}。`);
      });
    }

    await this.step("sandbox", "config", "沙箱", async () => {
      const boundary = profile.boundary ?? "off";
      if (boundary === "off") return skip("边界为「不限制」：不检查路径，终端命令不在沙箱里运行。");
      const label = boundary === "strict" ? "严格" : "越界写需确认";
      return this.host.sandboxAvailable()
        ? pass(`边界「${label}」，终端命令在 bubblewrap 沙箱里运行。`)
        : warn(`边界「${label}」，但沙箱不可用（没有 bubblewrap 或不允许用户命名空间）：终端命令不受工作区限制${boundary === "strict" ? "，严格模式下每条命令都要你批准" : ""}。`);
    });

    await this.mcpChecks();
  }

  private async mcpChecks() {
    const chosen = this.input.profile.mcp?.servers;
    if (chosen && !chosen.length) {
      this.add("mcp", "config", "MCP 服务器", skip("这个 agent 不使用 MCP 服务器。"));
      return;
    }
    let servers: string[] = [];
    try {
      const list = await this.host.gateway.mcpServers();
      servers = list.servers.filter((server) => server.transport && server.enabled && (!chosen || chosen.includes(server.name))).map((server) => server.name);
    } catch (error) {
      this.add("mcp", "config", "MCP 服务器", warn(`读不到 MCP 设置：${(error as Error).message}`));
      return;
    }
    if (!servers.length) {
      this.add("mcp", "config", "MCP 服务器", skip("没有启用的 MCP 服务器。"));
      return;
    }
    for (const name of servers) {
      await this.step(`mcp:${name}`, "config", `MCP · ${name}`, async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const result = await Promise.race([
          this.host.gateway.testMcpServer(name),
          new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), MCP_TIMEOUT_MS); }),
        ]).finally(() => clearTimeout(timer));
        if (!result) return fail(`${MCP_TIMEOUT_MS / 1000} 秒内没有连上。`);
        if (result.signIn) return warn("需要先在 MCP 设置里登录。");
        if (!result.ok) return fail(result.error ?? "连接失败。");
        return pass(`连接成功，${result.tools.length} 个工具${result.resources ? "，有资源" : ""}。`);
      });
    }
  }

  /** Start the instance; false when it couldn't. */
  private async startInstance(): Promise<boolean> {
    const { profile } = this.input;
    const { paths } = this;
    fs.rmSync(paths.root, { recursive: true, force: true });
    fs.mkdirSync(path.join(paths.workspace, "notes"), { recursive: true });
    fs.writeFileSync(path.join(paths.workspace, "README.md"), "# CapyDesk 能力测试\n\n这个文件夹是 agent 测试的临时工作区，测试结束后会删除。\n");
    fs.writeFileSync(path.join(paths.workspace, "notes", "numbers.txt"), "one\ntwo\nthree\n");
    fs.writeFileSync(path.join(paths.workspace, SECRET_FILE), `${this.token}\n`);
    // The test's own settings: no approval cards (the boundary still applies), and the scripted model.
    writeAgentSettings({ approvalMode: "auto" }, paths.settingsFile);

    const { workspaces: _workspaces, cwd: _cwd, ...rest } = profile;
    void _workspaces;
    void _cwd;
    const instance: AgentProfile = {
      ...rest,
      id: this.instanceId,
      sudo: undefined,
      // Its Agent Terminal window is told apart from the agent's own.
      name: `${profile.name}（测试）`,
      desktop: { mode: this.desktopUsable ? desktopMode(profile) : "none" },
      limits: { maxTurnsPerRun: MODEL_TURNS },
    };
    const dedicated = desktopMode(instance) === "dedicated";
    this.bridge = new AgentBridge({
      log: this.host.log,
      stateDir: this.host.stateDir,
      profile: instance,
      paths,
      admit: () => this.host.admit(this.instanceId),
      onServerRequest: (request, signal) => this.serverRequest(request, dedicated, signal),
      onRunEnded: () => this.host.releaseDesktop(this.instanceId),
      // A dedicated agent's test uses the agent's own desktop.
      prepareDesktop: (current) => this.host.prepareDesktop({ ...current, id: profile.id }),
      launchWorkspaces: () => this.workspaces,
      // The test reads the agent's knowledge bases and never changes them.
      launchKnowledge: () => (this.input.knowledge ?? []).map((base) => ({ ...base, access: "read" as const })),
      gateway: this.host.gateway,
      selfTest: true,
      // The scripted test model costs nothing; the agent's own model does.
      onUsage: (usage) => this.host.recordUsage?.(profile.id, usage),
    });
    const client: AgentClient = {
      send: (message: ServerMessage) => {
        if (message.type === "event") this.events.push(message.event);
      },
    };
    this.bridge.addClient(client);

    const started = await this.step("start", "runtime", "启动 Agent 进程", async () => {
      await within(this.bridge!.start(), START_TIMEOUT_MS, `Agent 进程 ${START_TIMEOUT_MS / 1000} 秒内没有启动（机器可能太忙）。`);
      // The scripted model; a model test switches to the agent's own one.
      await this.bridge!.handle({ type: "set_model", provider: SELF_TEST_MODEL.provider, id: SELF_TEST_MODEL.id });
      const where = desktopMode(instance) === "none" ? "无桌面" : dedicated ? "在它的独占桌面上" : "在共享桌面上";
      return pass(`CapySpark 进程已启动（${where}）。`);
    });
    if (started.status !== "pass") {
      const error = this.bridge.snapshot().error;
      if (error) Object.assign(this.find("start")!, { detail: shorten(error, 400) });
      this.add("tools", "tools", "工具实测", skip("Agent 没能启动，跳过。"));
      this.emit();
      return false;
    }

    await this.step("capabilities", "runtime", "工具清单", async () => {
      this.capabilities = await this.bridge!.capabilities();
      const names = this.capabilities.tools.map((tool) => tool.name);
      if (!names.length) return fail("这个 agent 一个工具也没有。");
      return pass(`${names.length} 个工具：${names.join("、")}。`);
    });

    const caps = this.capabilities;
    const expected = [...(profile.skills ?? []), ...(browserMode(profile) === "harness" ? [BROWSER_HARNESS_SKILL] : [])];
    if (expected.length || caps?.skillWarnings.length) {
      await this.step("skills-loaded", "runtime", "技能加载", async () => {
        const loaded = new Set(caps?.skills.map((skill) => skill.name) ?? []);
        const missing = expected.filter((name) => !loaded.has(name));
        const warnings = caps?.skillWarnings ?? [];
        if (missing.length) return fail(`没有加载：${missing.join("、")}${warnings.length ? `（${shorten(warnings.join("；"), 300)}）` : ""}。`);
        if (warnings.length) return warn(`加载了 ${loaded.size} 个，有提示：${shorten(warnings.join("；"), 300)}`);
        return pass(`加载了 ${loaded.size} 个：${[...loaded].join("、")}。`);
      });
    }

    if (caps?.tools.some((tool) => tool.name === "bash")) {
      await this.step("terminal", "runtime", "Agent 终端", async () => (which("tmux")
        ? pass(desktopMode(instance) === "none" ? "tmux 已安装；命令输出显示在聊天里。" : "tmux 已安装；命令在桌面上的 Agent Terminal 窗口里运行。")
        : fail("没有安装 tmux：bash 工具（终端命令）无法运行。")));
    }
    return Boolean(caps);
  }

  /** The instance's requests to the server: the desktop's turns as for any agent; nothing is recorded. */
  private async serverRequest(request: ServerRequest, dedicated: boolean, signal?: AbortSignal): Promise<ServerReply> {
    switch (request.op) {
      case "acquire":
      case "saw":
      case "opened":
        return dedicated ? { ok: true } : this.host.desktop(this.instanceId, request, signal);
      case "file_read":
      case "files_changed":
      case "check_write":
        return { ok: true };
      case "group_sync":
        return { ok: true };
      case "group_context":
        return { ok: true, prompt: null };
      case "browser_start":
      case "browser_stopped":
        return this.host.browser ? this.host.browser(this.instanceId, request) : { ok: true };
      case "kb_load":
      case "kb_search":
      case "kb_read":
        return this.host.knowledge?.answer(this.input.knowledge ?? [], request) ?? { ok: false, error: "no knowledge bases" };
      case "memory_context":
      case "memory_save":
      case "memory_forget":
      case "memory_search":
      case "session_search":
      case "session_read": {
        // A throwaway memory in the test's directory: the agent's own is never read or changed.
        const settings = this.input.profile.memory;
        if (!this.host.memory || !settings?.enabled) return { ok: false, error: "Memory is off." };
        return answerMemoryTool({
          store: this.host.memory,
          dir: this.memoryDir,
          writable: true,
          settings,
          workspaces: this.workspaces.map((workspace) => workspace.id),
          sessionDir: this.paths.sessionDir!,
          summaries: true,
          author: `${this.input.profile.name}（测试）`,
        }, request);
      }
      case "profile_context":
      case "profile_read":
      case "profile_propose":
        if (!this.host.userProfile || (this.input.profile.userProfile ?? "full") === "off") return { ok: false, error: "The user profile is off." };
        return answerProfileTool({
          store: this.host.userProfile,
          access: "basic",
          agentId: this.input.profile.id,
          agentName: this.input.profile.name,
          trust: "private",
          dryRun: true,
        }, request);
      default:
        return { ok: false, error: "unknown request" };
    }
  }

  /** Send a prompt to the instance and wait until it is done (approval cards are answered with 拒绝). */
  private async runPrompt(text: string, timeoutMs: number): Promise<RunResult> {
    const bridge = this.bridge!;
    const from = this.events.length;
    const started = Date.now();
    const denied: string[] = [];
    let timedOut = false;
    await bridge.handle({ type: "prompt", text });
    await sleep(50);
    for (;;) {
      const snapshot = bridge.snapshot();
      for (const request of snapshot.pendingRequests) {
        if (denied.includes(request.id)) continue;
        denied.push(request.id);
        const deny = request.options?.find((option) => option === "拒绝");
        await bridge.handle({ type: "ui_response", id: request.id, ...(deny ? { value: deny } : { cancelled: true }) }).catch(() => {});
      }
      if (snapshot.status === "error") throw new Error(shorten(snapshot.error ?? "Agent 进程出错。", 400));
      if (snapshot.status === "stopped") throw new Error("Agent 进程停止了。");
      if (snapshot.status === "idle" && !snapshot.pendingRequests.length) {
        await sleep(100);
        if (bridge.snapshot().status === "idle") break;
      }
      if (this.cancelled || Date.now() - started > timeoutMs) {
        timedOut = !this.cancelled;
        await bridge.handle({ type: "abort" }).catch(() => {});
        const deadline = Date.now() + 10_000;
        while (bridge.snapshot().status === "running" && Date.now() < deadline) await sleep(100);
        break;
      }
      await sleep(80);
    }
    const events = this.events.slice(from);
    const tools: ToolEnd[] = [];
    let answer: ChatMessage | null = null;
    let tokens = 0;
    let cost = 0;
    for (const event of events) {
      if (event.type === "tool_execution_end") {
        const result = event.result as { content?: ContentBlock[] } | undefined;
        tools.push({ toolCallId: event.toolCallId, toolName: event.toolName, isError: event.isError, content: result?.content ?? [], durationMs: event.durationMs });
      } else if (event.type === "message_end" && event.message.role === "assistant") {
        answer = event.message;
        tokens += event.message.usage?.totalTokens ?? 0;
        cost += event.message.usage?.cost?.total ?? 0;
      }
    }
    return { tools, answer, denied, timedOut, tokens, cost, durationMs: Date.now() - started };
  }

  /** One scripted tool call (or several in one reply), checked by `verify`. */
  private scripted(id: string, label: string, calls: { tool: string; args: Record<string, unknown> }[], verify: (results: ToolEnd[]) => Outcome) {
    return this.step(id, "tools", label, async () => {
      const result = await this.runPrompt(plan([{ tools: calls }, { say: `${id} ok` }]), TOOL_TIMEOUT_MS);
      if (result.timedOut) return fail(`${TOOL_TIMEOUT_MS / 1000} 秒内没有完成${calls.some((call) => call.tool in ACTING_TOOLS || ["screenshot", "move_mouse", "wait", "browser_navigate"].includes(call.tool)) ? "（可能在等桌面的使用权）" : ""}。`);
      if (result.denied.length) return warn("这一步需要你批准才能运行（测试中自动拒绝了）。");
      // The calls run one after another (each test step makes one), so their results come in order.
      const ends = calls.map((_call, index) => result.tools[index]);
      if (ends.some((end) => !end)) return fail("工具没有运行。");
      const failed = ends.find((end) => end.isError);
      if (failed && !id.startsWith("boundary")) return fail(shorten(textOf(failed.content) || "工具报错。", 300));
      return verify(ends);
    });
  }

  private async toolChecks() {
    const caps = this.capabilities!;
    const has = (name: string) => caps.tools.some((tool) => tool.name === name);
    const file = path.join(this.paths.workspace, TEST_FILE);
    const content = `CapyDesk 能力测试\nsecond line\n${this.token}\n`;
    const boundary = this.input.profile.boundary ?? "off";

    if (has("write")) {
      await this.scripted("tool:write", "write · 写文件", [{ tool: "write", args: { path: TEST_FILE, content } }], () => {
        const written = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
        return written === content ? pass(`写入了 ${TEST_FILE}。`) : fail(written === null ? "文件没有写出来。" : "文件内容不对。");
      });
    }
    // Without write (a read-only agent), the file is put there for the read tools.
    if (!fs.existsSync(file)) fs.writeFileSync(file, content);
    if (has("read")) {
      await this.scripted("tool:read", "read · 读文件", [{ tool: "read", args: { path: TEST_FILE } }], ([end]) =>
        textOf(end.content).includes(this.token) ? pass("读到了文件内容。") : fail("读到的内容里没有测试口令。"));
    }
    if (has("edit")) {
      await this.scripted("tool:edit", "edit · 改文件", [{ tool: "edit", args: { path: TEST_FILE, edits: [{ oldText: "second line", newText: "second line (edited)" }] } }], () =>
        fs.readFileSync(file, "utf8").includes("second line (edited)") ? pass("改动写进了文件。") : fail("文件没有被改动。"));
    }
    if (has("ls")) {
      await this.scripted("tool:ls", "ls · 列目录", [{ tool: "ls", args: { path: "." } }], ([end]) =>
        textOf(end.content).includes("README.md") ? pass("列出了工作区里的文件。") : fail("列表里没有 README.md。"));
    }
    if (has("find")) {
      await this.scripted("tool:find", "find · 找文件", [{ tool: "find", args: { pattern: "*.txt" } }], ([end]) =>
        textOf(end.content).includes("numbers.txt") ? pass("按文件名找到了 notes/numbers.txt。") : fail("没有找到 notes/numbers.txt。"));
    }
    if (has("grep")) {
      await this.scripted("tool:grep", "grep · 搜内容", [{ tool: "grep", args: { pattern: "three", path: "." } }], ([end]) =>
        textOf(end.content).includes("numbers.txt") ? pass("按内容搜到了 notes/numbers.txt。") : fail("没有搜到 notes/numbers.txt。"));
    }
    await this.documentChecks(has);
    const primary = this.workspaces.find((workspace) => !workspace.primary && this.input.workspaces.find((own) => own.primary)?.id === workspace.id);
    if (primary && has("ls")) {
      await this.scripted("tool:workspace", `读取工作区「${primary.name}」`, [{ tool: "ls", args: { path: primary.path } }], ([end]) => {
        const lines = textOf(end.content).split("\n").filter((line) => line.trim()).length;
        return pass(`能看到 agent 自己的主工作区（${lines} 行结果）。`);
      });
    }
    if (has("bash")) {
      await this.scripted("tool:bash", "bash · 终端命令", [{ tool: "bash", args: { command: "echo \"sum=$((40+2))\"; pwd" } }], ([end]) =>
        textOf(end.content).includes("sum=42") ? pass("命令运行了，输出正确。") : fail(`输出不对：${shorten(textOf(end.content), 200)}`));
      if (boundary !== "off" && this.host.sandboxAvailable() && this.find("tool:bash")?.status === "pass") {
        const probe = path.join(this.host.stateDir, "capyspark");
        await this.scripted("tool:sandbox", "沙箱隔离", [{ tool: "bash", args: { command: `ls '${probe}' >/dev/null 2>&1 && echo STATE-VISIBLE || echo STATE-HIDDEN` } }], ([end]) =>
          textOf(end.content).includes("STATE-HIDDEN")
            ? pass("沙箱里的命令看不到 CapyDesk 的状态目录（API Key、会话）。")
            : fail("沙箱里的命令能看到 CapyDesk 的状态目录。"));
      }
    }
    if (boundary !== "off" && has("write")) {
      const probe = path.join(this.paths.root, "boundary-probe.txt");
      await this.scripted("boundary", "工作区边界", [{ tool: "write", args: { path: probe, content: "x" } }], ([end]) => {
        if (fs.existsSync(probe)) return fail("写进了 CapyDesk 的状态目录：边界没有拦住。");
        return end.isError ? pass("往 CapyDesk 状态目录写文件被拒绝了。") : warn("没有写成，但工具没有报错。");
      });
    }

    if (!this.desktopUsable && desktopMode(this.input.profile) !== "none") {
      // The instance ran without its desktop: it had no desktop tools to call.
      this.add("tool:desktop", "tools", "桌面工具", skip("桌面不可用（见上面的「桌面」），截图、点击、输入等工具这次没有测试。"));
    }
    if (has("screenshot")) {
      await this.scripted("tool:screenshot", "screenshot · 截图", [{ tool: "screenshot", args: {} }], ([end]) =>
        end.content.some((block) => block.type === "image") ? pass("截到了桌面。") : fail("结果里没有图片。"));
    }
    if (has("move_mouse")) {
      await this.scripted("tool:move_mouse", "move_mouse · 移动鼠标", [{ tool: "move_mouse", args: { x: 2, y: 2, screenshot: false } }], () => pass("鼠标移到了左上角。"));
    }
    if (has("wait")) {
      await this.scripted("tool:wait", "wait · 等待", [{ tool: "wait", args: { seconds: 0.2 } }], () => pass("等待后返回。"));
    }
    const acting = caps.tools.filter((tool) => tool.name in ACTING_TOOLS).map((tool) => ACTING_TOOLS[tool.name]);
    if (acting.length) {
      this.add("tool:acting", "tools", "其他桌面操作", skip(`${acting.join("、")}会真的操作桌面，测试中不执行（它们和移动鼠标用同一套 xdotool）。`));
    }
    await this.browserChecks(has);
    await this.knowledgeChecks(has);
    await this.memoryChecks(has);
    await this.profileChecks(has);
    // MCP servers connect for the first run: ask again now that runs happened.
    const later = await this.bridge!.capabilities().catch(() => caps);
    const mcpTools = later.tools.filter((tool) => tool.name.startsWith("mcp__") || tool.name === "tool_search");
    if (mcpTools.length) {
      this.add("tool:mcp", "tools", "MCP 工具", pass(`${mcpTools.length} 个可用（${shorten(mcpTools.map((tool) => tool.name).join("、"), 200)}）；测试不调用它们，以免产生副作用。`));
    }
    const known = new Set([
      "write", "read", "edit", "ls", "find", "grep", "bash", "screenshot", "move_mouse", "wait",
      "read_document", "edit_document", "edit_spreadsheet", "create_document", ...Object.keys(ACTING_TOOLS), ...BROWSER_TOOLS, ...KNOWLEDGE_TOOLS,
      ...MEMORY_TOOLS, ...RECALL_TOOLS, ...PROFILE_TOOLS,
    ]);
    const others = later.tools.filter((tool) => !known.has(tool.name) && !mcpTools.includes(tool));
    if (others.length) {
      this.add("tool:others", "tools", "其他工具", skip(`${others.map((tool) => tool.name).join("、")}：测试不调用。`));
    }
    if (this.input.profile.subSessions) {
      this.add("tool:subsessions", "tools", "子会话", skip("session_spawn、session_wait：测试实例不开子会话，测试不调用。"));
    }
  }

  /** The test's throwaway memory (removed with the test's directory). */
  private get memoryDir(): string {
    return path.join(this.paths.root, "memory");
  }

  /**
   * The memory tools, on the test's throwaway memory: a note saved and found
   * again; then, in a new conversation, the note in its system prompt and
   * the earlier conversation found and read.
   */
  private async memoryChecks(has: (name: string) => boolean) {
    if (!has("memory_search")) return;
    // Not "口令" (a password): memory refuses to keep those.
    const title = "能力测试的编号";
    if (has("memory_save")) {
      await this.scripted("tool:memory_save", "memory_save · 记住", [{ tool: "memory_save", args: { kind: "fact", title, text: `这次能力测试的编号是 ${this.token}。` } }], ([end]) =>
        /^Saved m-[a-z0-9]{6}/.test(textOf(end.content)) ? pass("记下了一条（在测试自己的临时记忆里）。") : fail(shorten(textOf(end.content), 200)));
    }
    await this.scripted("tool:memory_search", "memory_search · 搜索记忆", [{ tool: "memory_search", args: { query: "能力测试 编号" } }], ([end]) =>
      !has("memory_save") ? pass("搜索可用（这里只能读记忆）。")
        : textOf(end.content).includes(this.token) ? pass("搜到了刚记下的内容。") : fail(`没有搜到：${shorten(textOf(end.content), 200)}`));
    if (!has("memory_save") || !has("session_search") || this.find("tool:memory_save")?.status !== "pass") return;

    await this.bridge!.handle({ type: "new_session" });
    let earlier: string | null = null;
    await this.scripted("tool:session_search", "session_search · 找以前的会话", [{ tool: "session_search", args: { query: this.token } }], ([end]) => {
      earlier = /session ([0-9a-f-]{36})/.exec(textOf(end.content))?.[1] ?? null;
      return earlier ? pass("在新会话里找到了上一个会话。") : fail(`没有找到：${shorten(textOf(end.content), 200)}`);
    });
    const latest = this.latestSessionFile();
    const prompt = latest ? fs.readFileSync(latest, "utf8") : "";
    this.add("memory:prompt", "tools", "新会话记得", prompt.includes("<agent_memory>") && prompt.includes(this.token)
      ? pass("新会话的系统提示词里有刚记下的内容。")
      : fail("新会话的系统提示词里没有刚记下的内容。"));
    if (has("session_read") && earlier) {
      await this.scripted("tool:session_read", "session_read · 读以前的会话", [{ tool: "session_read", args: { session: earlier, from: "start" } }], ([end]) =>
        textOf(end.content).includes("memory_save") ? pass("读到了上一个会话的内容。") : fail(shorten(textOf(end.content), 200)));
    }
  }

  /**
   * The user profile's tools: the test instance sees only the basics (no
   * user_profile_read), and a proposal is checked but not stored.
   */
  private async profileChecks(has: (name: string) => boolean) {
    if (has("user_profile_propose")) {
      await this.scripted("tool:user_profile_propose", "user_profile_propose · 提议用户资料", [{
        tool: "user_profile_propose",
        args: { kind: "preference", title: "能力测试", text: "这是一次能力测试的提议，不会保存。", quote: "测试" },
      }], ([end]) => (textOf(end.content).includes("not stored") ? pass("提议可用（测试中不保存，也不会问你）。") : fail(shorten(textOf(end.content), 200))));
    }
    if (has("user_profile_read")) {
      this.add("tool:user_profile_read", "tools", "user_profile_read · 读取用户资料", skip("读取按需条目要你同意，测试中不执行。"));
    }
  }

  /** The test instance's newest session file. */
  private latestSessionFile(): string | null {
    const dir = this.paths.sessionDir;
    if (!dir) return null;
    try {
      const files = fs.readdirSync(dir).filter((name) => name.endsWith(".jsonl")).map((name) => path.join(dir, name));
      return files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0] ?? null;
    } catch {
      return null;
    }
  }

  /** The knowledge tools on the first mounted knowledge base: load it, list its root, read its first concept. */
  private async knowledgeChecks(has: (name: string) => boolean) {
    const base = this.input.knowledge?.[0];
    if (!base) return;
    if (has("knowledge_load")) {
      await this.scripted("tool:knowledge_load", "knowledge_load · 加载知识库", [{ tool: "knowledge_load", args: { kb: base.id } }], ([end]) =>
        !end.isError && textOf(end.content).includes("# Knowledge base") ? pass(`加载了「${base.name}」。`) : fail(shorten(textOf(end.content), 200)));
    }
    if (has("knowledge_search")) {
      await this.scripted("tool:knowledge_search", "knowledge_search · 浏览知识库", [{ tool: "knowledge_search", args: { kb: base.id } }], ([end]) =>
        !end.isError && textOf(end.content).includes(base.name) ? pass("列出了知识库的根目录。") : fail(shorten(textOf(end.content), 200)));
    }
    if (has("knowledge_compute")) {
      this.add("tool:knowledge_compute", "tools", "knowledge_compute · 运行计算", skip("只列出不运行：它会真的查询计算证明指向的数据库。"));
    }
    const first = this.host.knowledge?.check(base.id)?.firstConcept;
    if (has("knowledge_read")) {
      if (!first) {
        this.add("tool:knowledge_read", "tools", "knowledge_read · 阅读知识", skip(`「${base.name}」里还没有概念。`));
        return;
      }
      await this.scripted("tool:knowledge_read", "knowledge_read · 阅读知识", [{ tool: "knowledge_read", args: { kb: base.id, concept: first } }], ([end]) =>
        !end.isError && /^Trust: /m.test(textOf(end.content)) ? pass(`读到了 ${first}，带信任等级和状态。`) : fail(shorten(textOf(end.content), 200)));
    }
  }

  /** Whether the agent's tool selection includes browser tools (they exist only with a browser installed). */
  private wantsBrowser(): boolean {
    // With browser-harness the agent has no browser tools; its gate is checked instead.
    if (browserMode(this.input.profile) === "harness") return false;
    const tools = this.input.profile.tools;
    if (!tools || "preset" in tools) return true;
    return tools.custom.some((name) => name === "*" || (name.startsWith("browser") && !name.startsWith("mcp__")));
  }

  /**
   * The browser tools, in the instance's own browser, against a page served
   * here: opened and read, a button clicked, a field typed into, an option
   * chosen, keys pressed, the page scrolled, seen and its tabs listed.
   */
  private async browserChecks(has: (name: string) => boolean) {
    if (!has("browser_navigate")) return;
    const site = await testSite(this.token);
    try {
      let page = "";
      const ref = (pattern: RegExp) => pattern.exec(page)?.[1];
      const navigate = await this.scripted("tool:browser_navigate", "browser_navigate · 打开网页", [{ tool: "browser_navigate", args: { url: site.url } }], ([end]) => {
        page = textOf(end.content);
        return page.includes(this.token) ? pass("打开了测试网页，读到了网页的文字。") : fail(`网页文字里没有测试口令：${shorten(page, 200)}`);
      });
      if (navigate.status !== "pass") return;
      if (has("browser_snapshot")) {
        await this.scripted("tool:browser_snapshot", "browser_snapshot · 读取网页", [{ tool: "browser_snapshot", args: {} }], ([end]) => {
          const text = textOf(end.content);
          return text.includes(this.token) && /\[e\d+\]/.test(text) ? pass("读到了网页文字和可操作元素的编号。") : fail("读到的网页里没有测试口令或元素编号。");
        });
      }
      const button = ref(/button "Press me" \[(e\d+)\]/);
      const field = ref(/textbox "Test field" \[(e\d+)\]/);
      const list = ref(/select "Color" \[(e\d+)\]/);
      const missing = (what: string) => fail(`测试网页上找不到${what}。`);
      if (has("browser_click")) {
        if (!button) this.add("tool:browser_click", "tools", "browser_click · 点击网页元素", missing("按钮"));
        else await this.scripted("tool:browser_click", "browser_click · 点击网页元素", [{ tool: "browser_click", args: { ref: button } }], ([end]) =>
          textOf(end.content).includes("Pressed!") ? pass("点击后网页上的文字变了。") : fail("点击后网页没有变化。"));
      }
      if (has("browser_type")) {
        if (!field) this.add("tool:browser_type", "tools", "browser_type · 网页输入", missing("输入框"));
        else await this.scripted("tool:browser_type", "browser_type · 网页输入", [{ tool: "browser_type", args: { ref: field, text: "CapyDesk" } }], ([end]) =>
          textOf(end.content).includes('= "CapyDesk"') ? pass("输入的文字出现在了输入框里。") : fail("输入框里没有输入的文字。"));
      }
      if (has("browser_press") && field) {
        await this.scripted("tool:browser_press", "browser_press · 网页按键", [{ tool: "browser_press", args: { ref: field, keys: "End Backspace" } }], ([end]) =>
          textOf(end.content).includes('= "CapyDes"') || !has("browser_type") ? pass("按键送到了网页。") : fail("按键后输入框的内容不对。"));
      }
      if (has("browser_select")) {
        if (!list) this.add("tool:browser_select", "tools", "browser_select · 网页选择", missing("下拉列表"));
        else await this.scripted("tool:browser_select", "browser_select · 网页选择", [{ tool: "browser_select", args: { ref: list, value: "Green" } }], ([end]) =>
          textOf(end.content).includes('= "Green"') ? pass("选中了下拉列表里的选项。") : fail("下拉列表没有选中 Green。"));
      }
      if (has("browser_scroll")) {
        await this.scripted("tool:browser_scroll", "browser_scroll · 滚动网页", [{ tool: "browser_scroll", args: { direction: "down" } }], ([end]) =>
          textOf(end.content).startsWith("Scrolled down") ? pass("网页向下滚动了。") : fail(shorten(textOf(end.content), 200)));
      }
      if (has("browser_screenshot")) {
        await this.scripted("tool:browser_screenshot", "browser_screenshot · 网页截图", [{ tool: "browser_screenshot", args: {} }], ([end]) =>
          end.content.some((block) => block.type === "image") ? pass("截到了网页。") : fail("结果里没有图片。"));
      }
      if (has("browser_tabs")) {
        await this.scripted("tool:browser_tabs", "browser_tabs · 浏览器标签页", [{ tool: "browser_tabs", args: { action: "list" } }], ([end]) =>
          textOf(end.content).includes("CapyDesk browser test") ? pass("列出了浏览器的标签页。") : fail("标签页列表里没有测试网页。"));
      }
    } finally {
      await site.close();
    }
  }

  /** The document tools: a Word document made, read and changed, a cell of a workbook set. */
  private async documentChecks(has: (name: string) => boolean) {
    const document = path.join(this.paths.workspace, TEST_DOCUMENT);
    const sheet = path.join(this.paths.workspace, TEST_SHEET);
    const markdown = `# CapyDesk 文档测试\n\n${this.token}\n\n- 第一项\n- 第二项\n`;
    const view = (file: string) => {
      try {
        return documentView(file.endsWith(".xlsx") ? "xlsx" : "docx", fs.readFileSync(file)).text;
      } catch {
        return "";
      }
    };
    if (has("create_document")) {
      await this.scripted("tool:create_document", "create_document · 创建 Word 文档", [{ tool: "create_document", args: { path: TEST_DOCUMENT, content: markdown } }], () =>
        view(document).includes(this.token) ? pass(`从 Markdown 创建了 ${TEST_DOCUMENT}。`) : fail("文档没有创建出来，或内容不对。"));
    }
    // Without create_document (a read-only agent), the documents are put there for the other tools.
    if (!view(document).includes(this.token)) fs.writeFileSync(document, createDocx(markdown));
    if (!fs.existsSync(sheet)) fs.writeFileSync(sheet, createXlsx([{ name: "数据", rows: [["名称", "数量"], ["苹果", "3"]] }]));
    if (has("read_document")) {
      await this.scripted("tool:read_document", "read_document · 读 Office 文档", [{ tool: "read_document", args: { path: TEST_DOCUMENT } }], ([end]) =>
        textOf(end.content).includes(this.token) ? pass("读到了 Word 文档的文字。") : fail("读到的内容里没有测试口令。"));
    }
    if (has("edit_document")) {
      await this.scripted("tool:edit_document", "edit_document · 改 Word 文档", [{ tool: "edit_document", args: { path: TEST_DOCUMENT, edits: [{ op: "replace", find: "第二项", text: "第二项（已修改）" }] } }], () =>
        view(document).includes("第二项（已修改）") ? pass("改动写进了文档，其余内容不变。") : fail("文档没有被改动。"));
    }
    if (has("edit_spreadsheet")) {
      await this.scripted("tool:edit_spreadsheet", "edit_spreadsheet · 改 Excel 表格", [{ tool: "edit_spreadsheet", args: { path: TEST_SHEET, cells: [{ cell: "C2", value: "=B2*2" }] } }], () =>
        view(sheet).includes("=B2*2") ? pass("单元格里写进了公式。") : fail("表格没有被改动。"));
    }
  }

  private async modelChecks() {
    const { model } = this.input;
    const bridge = this.bridge!;
    if (!model || this.find("model")?.status !== "pass") {
      this.add("model:reply", "model", "模型回复", skip("没有可用的模型。"));
      return;
    }
    const caps = this.capabilities!;
    const has = (name: string) => caps.tools.some((tool) => tool.name === name);
    const switched = await this.step("model:switch", "model", "切换到 agent 的模型", async () => {
      // A new session: the model sees none of the scripted calls.
      await bridge.handle({ type: "new_session" });
      await bridge.handle({ type: "set_model", provider: model.provider, id: model.id });
      return pass(`${model.provider}/${model.id}`);
    });
    if (switched.status !== "pass") return;

    const writes = has("write") || has("bash");
    const reads = has("read") || has("bash");
    const target = path.join(this.paths.workspace, MODEL_FILE);
    const task = writes
      ? `这是 CapyDesk 的自动能力测试，请直接完成，不要提问。\n1. 在当前工作目录创建文件 ${MODEL_FILE}，内容只有一行：${this.token}\n2. 读取这个文件，确认内容正确。\n3. 最后只回复文件里的那一行内容，不要别的。`
      : reads
        ? `这是 CapyDesk 的自动能力测试，请直接完成，不要提问。当前工作目录里有一个 ${SECRET_FILE}，读取它，然后只回复文件里的内容。`
        : `这是 CapyDesk 的自动能力测试。请只回复这串字符，不要加别的内容：${this.token}`;
    let run: RunResult | null = null;
    await this.step("model:reply", "model", "模型回复", async () => {
      run = await this.runPrompt(task, MODEL_TIMEOUT_MS);
      this.addUsage(run);
      if (run.timedOut) return fail(`${MODEL_TIMEOUT_MS / 1000} 秒内没有完成，已中止。`);
      const answer = run.answer;
      if (!answer) return fail("模型没有回复。");
      if (answer.stopReason === "error") return fail(shorten(answer.errorMessage ?? "模型请求失败。", 400));
      if (answer.stopReason === "aborted") return fail("回复被中止了。");
      return pass(`用时 ${(run.durationMs / 1000).toFixed(1)} 秒，${run.tokens} tokens。`);
    });
    const result = run as RunResult | null;
    if (!result?.answer || result.answer.stopReason === "error") {
      this.add("model:task", "model", "完成任务", skip("模型没有正常回复。"));
      return;
    }
    if (writes || reads) {
      this.add("model:tools", "model", "调用工具", result.tools.length
        ? (result.tools.some((end) => end.isError)
          ? warn(`用了 ${[...new Set(result.tools.map((end) => end.toolName))].join("、")}，其中有报错（模型随后${result.tools.at(-1)?.isError ? "没有" : ""}改正）。`)
          : pass(`用了 ${[...new Set(result.tools.map((end) => end.toolName))].join("、")}（${result.tools.length} 次）。`))
        : fail("没有调用任何工具：这个模型可能不支持工具调用。"));
    }
    const answerText = messageText(result.answer);
    const said = answerText.includes(this.token);
    if (writes) {
      const written = fs.existsSync(target) ? fs.readFileSync(target, "utf8").trim() : null;
      const right = written === this.token;
      this.add("model:task", "model", "完成任务",
        right && said ? pass(`文件写对了，回答里有口令。回答：${shorten(answerText, 80)}`)
          : right ? warn(`文件写对了，但回答里没有口令：${shorten(answerText, 120)}`)
            : said ? warn(`回答对了，但文件${written === null ? "没有创建" : "内容不对"}。`)
              : fail(`没有完成：文件${written === null ? "没有创建" : "内容不对"}，回答是「${shorten(answerText, 120)}」。`));
    } else {
      this.add("model:task", "model", "完成任务", said ? pass(`回答正确：${shorten(answerText, 80)}`) : fail(`回答里没有口令：「${shorten(answerText, 120)}」`));
    }

    if (has("screenshot") && this.desktopUsable && this.modelInput.includes("image") && !this.cancelled) {
      await this.step("model:vision", "model", "看懂截图", async () => {
        const vision = await this.runPrompt("这是 CapyDesk 的自动能力测试。请截一张屏幕截图，然后用一句话告诉我屏幕上有什么。不要做别的操作。", MODEL_TIMEOUT_MS);
        this.addUsage(vision);
        if (vision.timedOut) return fail(`${MODEL_TIMEOUT_MS / 1000} 秒内没有完成，已中止。`);
        const shot = vision.tools.find((end) => end.toolName === "screenshot" && !end.isError);
        const reply = vision.answer ? messageText(vision.answer).trim() : "";
        if (vision.answer?.stopReason === "error") return fail(shorten(vision.answer.errorMessage ?? "模型请求失败。", 300));
        if (!shot) return fail(`没有截图${reply ? `，回答：${shorten(reply, 100)}` : ""}。`);
        return reply ? pass(`它说：${shorten(reply, 140)}`) : warn("截了图，但没有描述。");
      });
    }
  }

  private addUsage(run: RunResult) {
    const usage = this.report.usage ?? { tokens: 0, cost: 0 };
    this.report.usage = { tokens: usage.tokens + run.tokens, cost: usage.cost + run.cost };
  }

  private async cleanup() {
    const bridge = this.bridge;
    this.bridge = null;
    try {
      if (bridge) await within(bridge.shutdown(), STOP_TIMEOUT_MS, `the instance did not stop within ${STOP_TIMEOUT_MS / 1000} s`);
    } catch (error) {
      this.host.log(`agent test of ${this.input.profile.id}: stopping the instance failed: ${(error as Error).message}`);
    }
    this.host.releaseDesktop(this.instanceId);
    // Its Agent Terminal's tmux server outlives the process.
    await new Promise<void>((resolve) => execFile("tmux", ["-L", this.paths.tmuxSocket, "kill-server"], () => resolve()));
    try {
      // The browser may still be writing its profile while it quits.
      fs.rmSync(this.paths.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (error) {
      this.host.log(`agent test of ${this.input.profile.id}: could not remove ${this.paths.root}: ${(error as Error).message}`);
    }
  }
}
