/**
 * CapySpark's session layer (docs/agent-runtime-design.md, "会话层"): one agent's
 * conversation — its session file, model, tools, modules and queues — and the
 * life of a run around the agent loop: system prompt patches, automatic
 * retries, compaction, the turn limit and budgets, and the run report.
 *
 * Commands keep the names and results of pi's RPC mode (prompt, abort,
 * get_state, get_entries, …), so the bridge talks to CapySpark as it talks to pi.
 */
import fs from "node:fs";
import path from "node:path";

import type { Api, AssistantMessage, ImageContent, Model, TextContent } from "@earendil-works/pi-ai";
import { clampThinkingLevel, getCurrentSystemMessage, isContextOverflow, isRecoverableLength, isRetryableAssistantError } from "@earendil-works/pi-ai";

import type { AudioContent } from "../lib/agent/audio";
import type { CapySparkCapabilities, CapySparkConfig, CapySparkConfigPatch, InjectDelivery, InjectedMessage, RunBudget, RunReport, RunStopReason } from "../lib/agent/capyspark-protocol";
import { checkFileTool, zoneOf, type BoundaryRules } from "../lib/workspace/boundary";
import { realpathDeep } from "../lib/workspace/paths";
import * as compaction from "./compaction";
import { ABORTED_BEFORE_START, type LlmEvent, type ModelGateway } from "./llm";
import { runLoop, type LoopEvent, type LoopHooks, type ToolCallInfo } from "./loop";
import { addUsage, EMPTY_USAGE, messageText, type AgentMessage, type CustomMessage } from "./messages";
import type { HostClient, CapySparkModule, ModuleContext, ModuleFactory, ModuleSession } from "./modules/types";
import { buildSections, loadContextFiles, readPromptFile, systemUpdate, withModel } from "./prompt";
import { boundaryRules } from "./sandbox";
import { SessionFile, SessionFormatError, type SessionEntry } from "./session-file";
import { readCapySparkSettings, type CapySparkSettings } from "./settings";
import { expandPromptTemplate, loadPromptTemplates, type PromptTemplate } from "./prompt-templates";
import { expandSkillCommand, loadSkills, type Skill } from "./skills";
import type { ProcessedImage } from "./tools/images";
import { createBuiltinTools } from "./tools/index";
import { selectTools } from "./tools/select";
import { DEFAULT_IMAGE_LIMITS, type ImageResizeLimits, type TerminalBackend, type ToolContext, type ToolDef, type ToolResult } from "./tools/types";

type Json = Record<string, unknown>;
type ThinkingLevel = NonNullable<CapySparkConfig["thinking"]>;

/** pi's default thinking level. */
const DEFAULT_THINKING: ThinkingLevel = "medium";

export interface SessionDeps {
  gateway: ModelGateway;
  host: HostClient;
  /** Events for the server, pi-shaped. */
  emit(event: Json): void;
  terminal: TerminalBackend;
  modules?: ModuleFactory[];
  log?(message: string): void;
  /** Transform the context sent to the model (screenshot pruning). */
  transformContext?(messages: AgentMessage[]): AgentMessage[];
  /** Fit a new image to the model's limits, with notes for the prompt (capyspark/tools/images.ts); default: unchanged. */
  normalizeImage?(image: ImageContent, limits: ImageResizeLimits): Promise<ProcessedImage>;
  /** Sleep that the run's abort cuts short (tests replace it). */
  sleep?(ms: number, signal: AbortSignal): Promise<void>;
}

export type PromptDisposition = "started" | "queued";

interface Queued {
  message: AgentMessage;
}

/** A message's text blocks, joined (pi's `contentText`). */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((block) => block?.type === "text").map((block) => block.text as string).join("");
}

const sleepFor = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) return resolve();
  const timer = setTimeout(resolve, ms);
  signal.addEventListener("abort", () => {
    clearTimeout(timer);
    resolve();
  }, { once: true });
});


export { selectTools };

export class AgentSession implements ModuleSession {
  private config: CapySparkConfig;
  private file!: SessionFile;
  private readonly context: AgentMessage[] = [];
  private model: Model<Api> | null = null;
  private thinking: ThinkingLevel = DEFAULT_THINKING;
  private readonly builtins: ToolDef[];
  private modules: CapySparkModule[] = [];
  private skills: Skill[] = [];
  private sections: Record<string, string> = {};
  private steering: Queued[] = [];
  private followUps: Queued[] = [];
  /**
   * The queued user prompts as the queue list shows them (pi's
   * `_steeringMessages` / `_followUpMessages`): a prompt leaves the list when
   * its message starts, not when the loop takes it.
   */
  private shownSteering: string[] = [];
  private shownFollowUps: string[] = [];
  /** Retries of the current failure (pi's `_retryAttempt`); reset by the next reply that is not an error. */
  private retryAttempt = 0;
  /** One compact-and-retry per user message (pi's `_overflowRecoveryAttempted`). */
  private overflowRecoveryAttempted = false;
  private run: { controller: AbortController; done: Promise<void> } | null = null;
  /** The workspace boundary the file tools check paths against once more before opening them; null when off. */
  private boundary: BoundaryRules | null = null;
  /** A manual compaction in progress (pi's `_compactionAbortController`): `abort` cancels it. */
  private manualCompaction: AbortController | null = null;
  private entryIds = new WeakMap<object, string>();
  /** The replies of the current (or last) run, for lastAssistantText. */
  private runReplies = new WeakSet<object>();
  private settingsCache: CapySparkSettings;
  private templates: PromptTemplate[] = [];
  private budget: RunBudget | null = null;
  private runState = { turns: 0, usage: EMPTY_USAGE(), stopReason: "stop" as RunStopReason, errorMessage: undefined as string | undefined };
  /** Work done for the current run elsewhere (its sub-sessions'): it counts toward the run's budget. */
  private runExternal = { tokens: 0, cost: 0 };

  constructor(config: CapySparkConfig, private readonly deps: SessionDeps) {
    this.config = config;
    this.builtins = createBuiltinTools();
    this.settingsCache = readCapySparkSettings(config.paths.capySparkDir);
  }

  // --- setup -----------------------------------------------------------------

  async init() {
    this.file = this.openSessionFile();
    this.boundary = this.config.boundary.mode === "off" ? null : boundaryRules(this.config);
    const context: ModuleContext = { config: this.config, host: this.deps.host, session: this, log: (message) => this.log(message), gateway: this.deps.gateway };
    this.modules = (this.deps.modules ?? []).map((factory) => {
      try {
        return factory(context);
      } catch (error) {
        this.moduleError("init", error);
        return null;
      }
    }).filter((mod): mod is CapySparkModule => mod !== null);
    await this.loadConversation();
  }

  /**
   * The session to work in: on a restart (`open`) the same one, also when
   * it never reached the disk (then it begins at that path, as pi does);
   * else the newest in the session directory, or a new one.
   */
  private openSessionFile(): SessionFile {
    const { session, paths, cwd } = this.config;
    if (session.mode === "open" && session.file) {
      try {
        return SessionFile.reopen(session.file, cwd);
      } catch (error) {
        if (!(error instanceof SessionFormatError)) throw error;
        this.log(`${(error as Error).message} Starting a new session.`);
        return SessionFile.create(paths.sessionDir, cwd);
      }
    }
    return session.mode === "new" ? SessionFile.create(paths.sessionDir, cwd) : SessionFile.continueRecent(paths.sessionDir, cwd);
  }

  /** Read the conversation from the session file and settle the model and thinking level. */
  private async loadConversation() {
    const projection = this.file.projection();
    this.context.splice(0, this.context.length, ...projection.messages);
    this.file.releaseImages();
    const wanted = this.config.model ?? (projection.model ? { provider: projection.model.provider, id: projection.model.modelId } : undefined);
    this.model = null;
    if (wanted) {
      const { model, available } = await this.deps.gateway.getModel(wanted.provider, wanted.id).catch(() => ({ model: null, available: false }));
      if (model && available) this.model = model;
    }
    const thinking = (this.config.thinking ?? projection.thinkingLevel ?? DEFAULT_THINKING) as ThinkingLevel;
    this.thinking = this.model ? (clampThinkingLevel(this.model, thinking) as ThinkingLevel) : thinking;
    // A new session records its model and thinking level so it reopens with them (pi does too).
    if (!this.file.entries().length) {
      if (this.model) this.file.appendModelChange(this.model.provider, this.model.id);
      this.file.appendThinkingLevelChange(this.thinking);
    }
    for (const mod of this.modules) this.safe(mod, () => mod.onSessionStart?.());
  }

  private log(message: string) {
    this.deps.log?.(message);
  }

  private settings(): CapySparkSettings {
    this.settingsCache = readCapySparkSettings(this.config.paths.capySparkDir);
    return this.settingsCache;
  }

  private moduleError(mod: string, error: unknown) {
    this.deps.emit({ type: "module_error", mod, error: error instanceof Error ? error.message : String(error) });
  }

  private safe(mod: CapySparkModule, run: () => void) {
    try {
      run();
    } catch (error) {
      this.moduleError(mod.name, error);
    }
  }

  // --- what modules see ---------------------------------------------------------

  get id(): string {
    return this.file.id;
  }

  get messages(): readonly AgentMessage[] {
    return this.context;
  }

  get contextWindow(): number | undefined {
    return this.model?.contextWindow;
  }

  appendCustomEntry(customType: string, data: unknown) {
    const entry = this.file.appendCustom(customType, data);
    this.deps.emit({ type: "entry_appended", entry });
  }

  /** The current run's budget and what it used so far, its sub-sessions' work included; null between runs. */
  runBudget(): { budget: RunBudget | null; used: { tokens: number; cost: number } } | null {
    if (!this.run) return null;
    return {
      budget: this.budget,
      used: { tokens: this.runState.usage.totalTokens + this.runExternal.tokens, cost: this.runState.usage.cost.total + this.runExternal.cost },
    };
  }

  /** Work done for the current run elsewhere (a sub-session): counted toward its budget from the next turn. */
  addRunUsage(tokens: number, cost: number) {
    if (!this.run) return;
    this.runExternal.tokens += Math.max(0, tokens);
    this.runExternal.cost += Math.max(0, cost);
  }

  async complete(request: { systemPrompt: string; prompt: string; maxTokens?: number; signal?: AbortSignal }): Promise<string> {
    const model = this.requireModel();
    const stream = this.deps.gateway.stream(model, {
      systemPrompt: request.systemPrompt,
      messages: [{ role: "user", content: request.prompt, timestamp: Date.now() }],
    }, { maxTokens: request.maxTokens, sessionId: `${this.file.id}-review` }, request.signal ?? new AbortController().signal);
    const message = await stream.result();
    if (message.stopReason === "error" || message.stopReason === "aborted") throw new Error(message.errorMessage ?? "request failed");
    return message.content.filter((block): block is TextContent => block.type === "text").map((block) => block.text).join("");
  }

  notify(level: "info" | "warning" | "error", message: string) {
    this.deps.emit({ type: "notice", level, message });
  }

  // --- tools, prompt ------------------------------------------------------------

  private allTools(): ToolDef[] {
    const tools = [...this.builtins];
    for (const mod of this.modules) {
      try {
        tools.push(...(mod.tools?.() ?? []));
      } catch (error) {
        this.moduleError(mod.name, error);
      }
    }
    const seen = new Set<string>();
    return tools.filter((tool) => !seen.has(tool.name) && seen.add(tool.name));
  }

  private activeTools(): ToolDef[] {
    return selectTools(this.allTools(), this.config.tools);
  }

  /** Recompute the prompt sections (a run starts): skills, context files, mod sections. */
  private async refreshSections() {
    const { config } = this;
    this.skills = loadSkills({ capySparkDir: config.paths.capySparkDir, dirs: config.skills.dirs, installed: config.skills.installed }).skills;
    this.templates = loadPromptTemplates(config.paths.capySparkDir);
    const moduleSections: Record<string, string | null> = {};
    for (const mod of this.modules) {
      try {
        Object.assign(moduleSections, (await mod.promptSections?.()) ?? {});
      } catch (error) {
        this.moduleError(mod.name, error);
      }
    }
    const capySparkDir = config.paths.capySparkDir;
    const instructions = config.instructions?.text.trim() ? config.instructions : undefined;
    this.sections = buildSections({
      customPrompt: instructions?.mode === "replace" ? instructions.text : readPromptFile(capySparkDir, "SYSTEM.md"),
      appendPrompt: instructions?.mode === "append" ? instructions.text : readPromptFile(capySparkDir, "APPEND_SYSTEM.md"),
      tools: this.activeTools(),
      contextFiles: config.contextFiles ? loadContextFiles(capySparkDir, config.cwd, config.paths.stateDir) : [],
      skills: this.skills,
      model: this.requireModel(),
      cwd: config.cwd,
      sections: moduleSections,
    });
  }

  /** The system message to add before the next request; the prompt names the model that request goes to. */
  private systemUpdate() {
    return systemUpdate(this.context, this.model ? withModel(this.sections, this.model) : this.sections, this.activeTools());
  }

  private requireModel(): Model<Api> {
    if (!this.model) throw new Error("没有可用的模型：请先选择模型并配置 API Key。");
    return this.model;
  }

  private imageLimits(): ImageResizeLimits {
    const resize = (this.model as { inputLimits?: { images?: { resize?: Partial<ImageResizeLimits> } } } | null)?.inputLimits?.images?.resize;
    return { ...DEFAULT_IMAGE_LIMITS, ...(resize ?? {}), autoResize: this.settingsCache.images.autoResize };
  }

  private toolContext(signal: AbortSignal, onUpdate: (partial: ToolResult) => void): ToolContext {
    const { config } = this;
    const env: Record<string, string> = {
      CAPYSPARK_SESSION_ID: this.file.id,
      CAPYSPARK_SESSION_FILE: this.file.file,
      CAPYSPARK_PROVIDER: this.model?.provider ?? "",
      CAPYSPARK_MODEL: this.model?.id ?? "",
      CAPYSPARK_REASONING_LEVEL: this.thinking,
    };
    if (config.desktop.display) env.DISPLAY = config.desktop.display;
    fs.mkdirSync(config.paths.tmp, { recursive: true, mode: 0o700 });
    return {
      cwd: config.cwd,
      signal,
      onUpdate,
      env,
      tmpDir: config.paths.tmp,
      tmpDirShown: config.boundary.sandbox ? "/tmp" : config.paths.tmp,
      terminal: this.deps.terminal,
      ...(this.boundary ? this.boundaryChecks(this.boundary) : {}),
      modelAcceptsImages: Boolean(this.model?.input.includes("image")),
      ...(this.model ? { modelId: this.model.id } : {}),
      imageLimits: this.imageLimits(),
    };
  }

  /** What file tools check themselves under a boundary (the permission module checked the call first). */
  private boundaryChecks(rules: BoundaryRules): Pick<ToolContext, "hidden" | "checkPath"> {
    const { cwd } = this.config;
    return {
      hidden: (file) => zoneOf(rules, realpathDeep(file)).kind === "state",
      checkPath: (file, mode) => {
        // Only refusals count here: a write the user allowed outside the workspaces stays allowed.
        const decision = checkFileTool(rules, mode === "read" ? "read" : "write", { path: file }, cwd);
        if (decision.action === "deny") throw new Error(decision.reason);
      },
    };
  }

  /**
   * In the sandbox the agent's tmp directory is /tmp, and long outputs are
   * saved there under that name ("Full output: /tmp/bash-….log"). A file
   * tool given such a path that exists only in the agent's tmp opens it
   * there; any other /tmp path keeps meaning the real /tmp, as in pi.
   */
  private sandboxPaths(call: ToolCallInfo) {
    if (!this.config.boundary.sandbox || !call.tool.paths) return;
    const value = call.args.path;
    if (typeof value !== "string" || !value.startsWith("/tmp/")) return;
    const own = path.join(this.config.paths.tmp, value.slice("/tmp/".length));
    if (!fs.existsSync(value) && fs.existsSync(own)) call.args.path = own;
  }

  // --- events -------------------------------------------------------------------

  private queueUpdate() {
    this.deps.emit({ type: "queue_update", steering: [...this.shownSteering], followUp: [...this.shownFollowUps] });
  }

  /** A user message starts: it leaves the queue list if it was queued (steering first, as pi). */
  private userMessageStarted(message: AgentMessage) {
    this.overflowRecoveryAttempted = false;
    const text = contentText((message as { content?: unknown }).content);
    for (const shown of [this.shownSteering, this.shownFollowUps]) {
      const index = shown.indexOf(text);
      if (index === -1) continue;
      shown.splice(index, 1);
      this.queueUpdate();
      return;
    }
  }

  /** A reply ended (pi's message_end handling): a retry that got an answer is over. */
  private assistantMessageEnded(message: AssistantMessage) {
    if (message.stopReason !== "error" && message.stopReason !== "length") this.overflowRecoveryAttempted = false;
    if (message.stopReason !== "error" && this.retryAttempt > 0) {
      this.deps.emit({ type: "auto_retry_end", success: true, attempt: this.retryAttempt });
      this.retryAttempt = 0;
    }
  }

  /** Persist a finished message, so it is on disk before anyone hears of it. */
  private persist(message: AgentMessage) {
    if (message.role === "compactionSummary" || message.role === "branchSummary") return;
    const id = this.file.appendMessage(message);
    this.entryIds.set(message, id);
  }

  private async onLoopEvent(event: LoopEvent) {
    switch (event.type) {
      case "message_end":
        this.persist(event.message);
        if (event.message.role === "assistant") {
          addUsage(this.runState.usage, event.message.usage);
          this.runReplies.add(event.message);
        }
        this.deps.emit({ type: "message_end", message: event.message });
        if (event.message.role === "assistant") this.assistantMessageEnded(event.message);
        break;
      case "message_start":
        if (event.message.role === "user") this.userMessageStarted(event.message);
        this.deps.emit({ type: "message_start", message: event.message });
        break;
      case "message_update":
        this.deps.emit({ type: "message_update", assistantMessageEvent: event.assistantMessageEvent });
        break;
      case "turn_end":
        this.deps.emit({ type: "turn_end" });
        break;
      case "agent_end":
        this.deps.emit({ type: "agent_end" });
        break;
      case "tool_execution_update":
        this.deps.emit({ ...event, partialResult: { content: event.partialResult.content, details: event.partialResult.details } });
        break;
      case "tool_execution_end":
        this.deps.emit({ ...event, result: { content: event.result.content, details: event.result.details } });
        break;
      default:
        this.deps.emit(event as Json);
    }
    for (const mod of this.modules) this.safe(mod, () => mod.onEvent?.(event));
  }

  // --- runs -----------------------------------------------------------------------

  get running(): boolean {
    return this.run !== null;
  }

  /** Take queued messages as pi's PendingMessageQueue drains them: all, or the first. */
  private takeQueue(queue: Queued[], mode: "all" | "one-at-a-time"): AgentMessage[] {
    const taken = mode === "all" ? queue.splice(0) : queue.splice(0, 1);
    return taken.map((item) => item.message);
  }

  private hooks(signal: AbortSignal): LoopHooks {
    return {
      tools: () => this.activeTools(),
      model: () => this.requireModel(),
      stream: (context, abort) => {
        const model = this.requireModel();
        return this.deps.gateway.stream(model, context, {
          sessionId: this.file.id,
          ...(model.reasoning && this.thinking !== "off" ? { reasoning: this.thinking } : {}),
        }, abort);
      },
      thinkingLevel: () => (this.requireModel().reasoning ? this.thinking : "off"),
      transformContext: (messages) => {
        let visible = this.deps.transformContext ? this.deps.transformContext(messages) : messages;
        if (this.settingsCache.images.blockImages) visible = withoutImages(visible);
        return visible;
      },
      prepareNextTurn: async () => {
        // Between turns: compact when the context grew past the threshold, then patch the
        // system message (tool loadout) against the context that results, as pi does.
        await this.compactIfNeeded("threshold", signal);
        const update = this.systemUpdate();
        return update ? [update] : [];
      },
      beforeToolCall: async (call, abort) => {
        this.sandboxPaths(call);
        for (const mod of this.modules) {
          if (!mod.beforeToolCall) continue;
          try {
            const blocked = await mod.beforeToolCall(call, abort);
            if (blocked) return blocked;
          } catch (error) {
            // A failing check blocks the call rather than letting it through (as pi does).
            this.moduleError(mod.name, error);
            return { block: true, reason: `The call was blocked: ${(error as Error).message}` };
          }
        }
        return undefined;
      },
      afterToolCall: async (call: ToolCallInfo, result, isError) => {
        let current: Partial<ToolResult> & { isError?: boolean } | undefined;
        for (const mod of this.modules) {
          if (!mod.afterToolCall) continue;
          try {
            const override = await mod.afterToolCall(call, { ...result, ...current }, current?.isError ?? isError);
            if (override) current = { ...current, ...override };
          } catch (error) {
            this.moduleError(mod.name, error);
          }
        }
        return current;
      },
      finishTurn: async (message) => {
        this.runState.turns++;
        if (message.stopReason === "error" || message.stopReason === "aborted") return undefined;
        const limit = this.config.limits.maxTurnsPerRun;
        if (limit && this.runState.turns >= limit && message.content.some((block) => block.type === "toolCall")) {
          this.runState.stopReason = "max_turns";
          return "end";
        }
        const { budget, runExternal } = this;
        if (budget && ((budget.maxTokens && this.runState.usage.totalTokens + runExternal.tokens >= budget.maxTokens)
          || (budget.maxCost && this.runState.usage.cost.total + runExternal.cost >= budget.maxCost))) {
          this.runState.stopReason = "budget";
          return "end";
        }
        return undefined;
      },
      pollSteering: () => this.takeQueue(this.steering, this.settingsCache.steeringMode),
      pollFollowUp: () => this.takeQueue(this.followUps, this.settingsCache.followUpMode),
      toolContext: (_id, abort, onUpdate) => this.toolContext(abort, onUpdate),
      emit: (event) => this.onLoopEvent(event),
    };
  }

  /**
   * Start a run with these messages (or with what `prompts` builds once the
   * run has loaded its skills and templates); resolves when it has settled.
   */
  private startRun(prompts: AgentMessage[] | (() => Promise<AgentMessage[]>), budget?: RunBudget): Promise<void> {
    const controller = new AbortController();
    this.budget = budget ?? null;
    this.runState = { turns: 0, usage: EMPTY_USAGE(), stopReason: "stop", errorMessage: undefined };
    this.runExternal = { tokens: 0, cost: 0 };
    this.runReplies = new WeakSet();
    const done = this.execute(prompts, controller).finally(() => {
      this.run = null;
    });
    this.run = { controller, done };
    return done;
  }

  private async execute(input: AgentMessage[] | (() => Promise<AgentMessage[]>), controller: AbortController) {
    const { signal } = controller;
    const settings = this.settings();
    try {
      this.requireModel();
      await this.compactIfNeeded("threshold", signal);
      for (const mod of this.modules) {
        try {
          await mod.beforeRun?.();
        } catch (error) {
          this.moduleError(mod.name, error);
        }
      }
      await this.refreshSections();
      const prompts = typeof input === "function" ? await input() : input;
      // The system prompt (or its patch) comes before the prompt, as pi orders its starting messages.
      const update = this.systemUpdate();
      let next = update ? [update, ...prompts] : prompts;
      let skipInitialSteeringPoll = false;
      // pi's AgentSession: one loop run, then the post-run checks (retry, overflow, compaction,
      // queued messages), each of which may continue the agent with another loop run.
      for (;;) {
        await runLoop(this.context, next, this.hooks(signal), signal, { skipInitialSteeringPoll });
        next = [];
        skipInitialSteeringPoll = false;
        if (signal.aborted) break;
        const last = this.lastAssistant();
        if (!last || this.runState.stopReason !== "stop") break;

        // A transient failure: hide the reply and continue after a pause.
        if (last.stopReason === "error" && settings.retry.enabled && this.isRetryable(last)) {
          if (await this.prepareRetry(last, settings.retry, signal)) continue;
          if (signal.aborted) break;
        }
        if (last.stopReason === "error" && this.retryAttempt > 0) {
          this.deps.emit({ type: "auto_retry_end", success: false, attempt: this.retryAttempt, finalError: last.errorMessage });
          this.retryAttempt = 0;
        }

        // Context overflow, or a reply cut short by a context-clamped output limit: compact and
        // retry once (pi's _checkCompaction cases 1 and 2).
        const model = this.model;
        const overflow = model !== null && isContextOverflow(last, model.contextWindow);
        const recoverableLength = model !== null && isRecoverableLength(last, model.maxTokens);
        if (overflow || recoverableLength) {
          const willRetry = last.stopReason !== "stop";
          if (!willRetry) {
            await this.compactNow("overflow", signal, false);
          } else if (this.overflowRecoveryAttempted) {
            const errorMessage = overflow
              ? "Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model."
              : "Truncated response recovery failed after one compact-and-retry attempt.";
            this.deps.emit({ type: "compaction_end", reason: "overflow", aborted: false, willRetry: false, errorMessage });
            break;
          } else {
            this.overflowRecoveryAttempted = true;
            this.hide(last);
            if (await this.compactNow("overflow", signal, true)) continue;
            break;
          }
        } else {
          await this.compactIfNeeded("threshold", signal);
        }
        if (signal.aborted) break;

        // Messages queued while the run was finishing continue it, as pi's agent.continue():
        // steering first (taken as its mode says), else follow-ups.
        const steering = this.takeQueue(this.steering, settings.steeringMode);
        if (steering.length) {
          next = steering;
          skipInitialSteeringPoll = true;
          continue;
        }
        const followUps = this.takeQueue(this.followUps, settings.followUpMode);
        if (followUps.length) {
          next = followUps;
          continue;
        }
        break;
      }
    } catch (error) {
      this.runState.stopReason = "error";
      this.runState.errorMessage = error instanceof Error ? error.message : String(error);
      this.deps.emit({ type: "notice", level: "error", message: this.runState.errorMessage });
    } finally {
      const last = this.lastAssistant();
      const aborted = signal.aborted;
      if (aborted) this.runState.stopReason = "aborted";
      else if (this.runState.stopReason === "stop" && last?.stopReason === "error") {
        this.runState.stopReason = "error";
        this.runState.errorMessage = last.errorMessage;
      }
      if (aborted && this.retryAttempt > 0) {
        // pi's _finishCancelledRetry: an abort ends a retry that was still going.
        this.deps.emit({ type: "auto_retry_end", success: false, attempt: this.retryAttempt, finalError: "Retry cancelled" });
        this.retryAttempt = 0;
      }
      const report: RunReport = {
        sessionId: this.file.id,
        turns: this.runState.turns,
        usage: this.runState.usage,
        lastAssistantText: this.lastAssistantText(),
        stopReason: this.runState.stopReason,
        ...(this.runState.errorMessage ? { errorMessage: this.runState.errorMessage } : {}),
      };
      this.deps.emit({ type: "agent_settled", aborted, report });
    }
  }

  /** pi's _isRetryableError: transient failures, but not context overflow (compaction handles that). */
  private isRetryable(message: AssistantMessage): boolean {
    if (isContextOverflow(message, this.model?.contextWindow ?? 0)) return false;
    return isRetryableAssistantError(message);
  }

  /**
   * pi's _prepareRetry: count the attempt, announce it, hide the failed reply
   * and wait (abortable). False when the attempts are used up or the wait was aborted.
   */
  private async prepareRetry(message: AssistantMessage, retry: CapySparkSettings["retry"], signal: AbortSignal): Promise<boolean> {
    this.retryAttempt++;
    if (this.retryAttempt > retry.maxRetries) {
      // Keep the completed attempts for the final auto_retry_end.
      this.retryAttempt--;
      return false;
    }
    const delayMs = Math.min(retry.baseDelayMs * 2 ** (this.retryAttempt - 1), retry.maxAgentDelayMs);
    this.deps.emit({ type: "auto_retry_start", attempt: this.retryAttempt, maxAttempts: retry.maxRetries, delayMs, errorMessage: message.errorMessage || "Unknown error" });
    this.hide(message);
    await (this.deps.sleep ?? sleepFor)(delayMs, signal);
    return !signal.aborted;
  }

  private lastAssistant(): AssistantMessage | null {
    for (let i = this.context.length - 1; i >= 0; i--) {
      const message = this.context[i];
      if (message.role === "assistant") return message;
    }
    return null;
  }

  /** Take a failed reply out of the model's context (it stays in the session file). */
  private hide(message: AssistantMessage) {
    const index = this.context.lastIndexOf(message);
    if (index !== -1) this.context.splice(index, 1);
    const id = this.entryIds.get(message);
    if (id) {
      try {
        this.file.appendContextEdit(id, null);
      } catch (error) {
        this.log(`could not hide a failed reply: ${(error as Error).message}`);
      }
    }
  }

  // --- compaction -------------------------------------------------------------------

  private async compactIfNeeded(reason: "threshold", signal: AbortSignal) {
    const settings = this.settingsCache;
    if (!settings.compaction.enabled || !this.model) return;
    // pi's check: the projected context, which sees context edits (hidden retries).
    const tokens = compaction.projectedContextTokens(this.file.projection().entries);
    if (!compaction.shouldCompact(tokens, this.model.contextWindow, settings.compaction)) return;
    await this.compactNow(reason, signal, false);
  }

  /**
   * Summarize older messages into a compaction entry; returns whether it
   * happened. A manual compaction (pi's `compact()`) is announced before
   * anything else and throws when it fails or is cancelled.
   */
  private async compactNow(reason: "threshold" | "overflow" | "manual", signal: AbortSignal, willRetry: boolean, customInstructions?: string): Promise<boolean> {
    const settings = this.settingsCache.compaction;
    const manual = reason === "manual";
    const preparation = compaction.prepareCompaction(this.file.projection().entries, settings);
    if (!preparation && !manual) return false;
    this.deps.emit({ type: "compaction_start", reason });
    try {
      const model = this.requireModel();
      if (!preparation) throw new Error(this.file.branch().at(-1)?.type === "compaction" ? "Already compacted" : "Nothing to compact (session too small)");
      const result = await compaction.compact(preparation, async (request) => {
        const stream = this.deps.gateway.stream(model, request, {
          cacheRetention: "none",
          maxTokens: request.maxTokens,
          ...(model.reasoning && this.thinking !== "off" ? { reasoning: this.thinking } : {}),
        }, request.signal ?? signal);
        return stream.result();
      }, { customInstructions, signal });
      // A summary that arrives after an abort is not stored (pi checks here too).
      if (signal.aborted) throw new Error(manual ? "Compaction cancelled" : ABORTED_BEFORE_START);
      this.file.appendCompaction({ ...result, systemMessage: getCurrentSystemMessage(this.context as never) });
      this.context.splice(0, this.context.length, ...this.file.projection().messages);
      this.file.releaseImages();
      this.deps.emit({ type: "compaction_end", reason, result: { summary: result.summary, tokensBefore: result.tokensBefore }, aborted: false, willRetry });
      return true;
    } catch (error) {
      // pi's wording; an aborted compaction carries no error.
      const message = error instanceof Error ? error.message : "compaction failed";
      const errorMessage = signal.aborted
        ? undefined
        : reason === "overflow" ? `Context overflow recovery failed: ${message}`
          : reason === "threshold" ? `Auto-compaction failed: ${message}`
            : `Compaction failed: ${message}`;
      this.deps.emit({ type: "compaction_end", reason, aborted: signal.aborted, willRetry: false, ...(errorMessage ? { errorMessage } : {}) });
      // pi's manual compaction rejects with its own message when cancelled, whatever stopped it.
      if (manual) throw signal.aborted ? new Error("Compaction cancelled") : error;
      return false;
    }
  }

  // --- commands (pi's RPC names) -----------------------------------------------------

  private userMessage(text: string, images: ImageContent[] = [], audio: AudioContent[] = []): AgentMessage {
    // Recordings are CapyDesk's own blocks; the gateway puts them into the request (capyspark/gateway/audio.ts).
    return { role: "user", content: [{ type: "text", text }, ...images, ...audio] as (TextContent | ImageContent)[], timestamp: Date.now() };
  }

  /**
   * The user's message, as pi builds it: `/skill:name` expanded, then a
   * prompt template (`/name args`), then the images fitted, with their notes;
   * recordings follow (their transcripts are already in the text).
   */
  private async userPrompt(text: string, images: ImageContent[] | undefined, audio?: AudioContent[]): Promise<AgentMessage> {
    const skill = expandSkillCommand(text, this.skills, (name, error) => this.notify("error", `技能“${name}”读取失败，消息按原样发送：${error}`));
    const expanded = expandPromptTemplate(skill, this.templates);
    const normalized = await this.normalizeImages(images ?? []);
    // The images' notes (original size, conversion, left out) follow the prompt, as pi writes them.
    return this.userMessage(normalized.hints.length ? `${expanded}\n\n${normalized.hints.join("\n")}` : expanded, normalized.images, audio);
  }

  async prompt(
    text: string,
    images: ImageContent[] | undefined,
    behavior: "steer" | "followUp" | undefined,
    budget?: RunBudget,
    audio?: AudioContent[],
  ): Promise<PromptDisposition> {
    // pi's check: a run started now would race the compaction rewriting the context.
    if (this.manualCompaction) throw new Error("Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.");
    if (this.run) {
      if (!behavior) throw new Error("Agent is busy: send it as steer or followUp.");
      const message = await this.userPrompt(text, images, audio);
      // The run may have ended while the message was being built: then it starts one.
      if (this.run) {
        (behavior === "steer" ? this.steering : this.followUps).push({ message });
        (behavior === "steer" ? this.shownSteering : this.shownFollowUps).push(contentText((message as { content?: unknown }).content));
        this.queueUpdate();
        return "queued";
      }
      this.requireModel();
      void this.startRun([message], budget);
      return "started";
    }
    this.requireModel();
    // Built when the run starts, with the skills and templates it loads.
    void this.startRun(() => this.userPrompt(text, images, audio).then((message) => [message]), budget);
    return "started";
  }

  /**
   * New images as pi's `_normalizePromptImages`: each fitted to the model's
   * limits, its notes collected for the prompt; one that cannot be fitted is
   * left out and only its note stays.
   */
  private async normalizeImages(images: ImageContent[]): Promise<{ images: ImageContent[]; hints: string[] }> {
    // With autoResize off, pi still converts formats providers can't take; the limits say not to resize.
    if (!images.length || !this.deps.normalizeImage) return { images, hints: [] };
    const limits = this.imageLimits();
    const unchanged = (image: ImageContent): ProcessedImage => ({ ok: true, data: image.data, mimeType: image.mimeType, hints: [] });
    const processed = await Promise.all(images.map((image) => this.deps.normalizeImage!(image, limits).catch(() => unchanged(image))));
    const result = { images: [] as ImageContent[], hints: [] as string[] };
    for (const item of processed) {
      if (!item.ok) {
        result.hints.push(item.message);
        continue;
      }
      result.images.push({ type: "image", data: item.data, mimeType: item.mimeType });
      result.hints.push(...item.hints);
    }
    return result;
  }

  /**
   * Add messages for the app (group messages), as pi's sendMessage:
   * `context` — idle: stored at once; working: steered in.
   * `followUp` — idle: starts a run; working: after the current run.
   */
  inject(messages: InjectedMessage[], deliver: InjectDelivery, budget?: RunBudget) {
    const custom: CustomMessage[] = messages.map((message) => ({
      role: "custom",
      customType: message.customType,
      content: message.content as CustomMessage["content"],
      display: message.display,
      details: message.details,
      timestamp: Date.now(),
    }));
    if (this.run) {
      (deliver === "followUp" ? this.followUps : this.steering).push(...custom.map((message) => ({ message })));
      return;
    }
    if (deliver === "followUp") {
      void this.startRun(custom, budget);
      return;
    }
    for (const message of custom) {
      this.deps.emit({ type: "message_start", message });
      this.persist(message);
      this.context.push(message);
      this.deps.emit({ type: "message_end", message });
    }
  }

  async abort() {
    this.manualCompaction?.abort();
    const run = this.run;
    if (!run) return;
    run.controller.abort();
    await run.done.catch(() => {});
  }

  clearQueue() {
    this.steering = [];
    this.followUps = [];
    this.shownSteering = [];
    this.shownFollowUps = [];
    this.queueUpdate();
  }

  async newSession() {
    await this.abort();
    this.clearQueue();
    this.file = SessionFile.create(this.config.paths.sessionDir, this.config.cwd);
    await this.loadConversation();
  }

  /**
   * Continue another of this agent's sessions (pi's `switch_session`): the
   * file must be in the agent's session directory. The current run ends first.
   */
  async switchSession(file: string) {
    const target = path.resolve(file);
    if (path.dirname(target) !== path.resolve(this.config.paths.sessionDir) || !target.endsWith(".jsonl")) {
      throw new Error("Not a session of this agent.");
    }
    await this.abort();
    this.clearQueue();
    if (target === path.resolve(this.file.file)) return;
    this.file = SessionFile.open(target);
    await this.loadConversation();
  }

  async setModel(provider: string, modelId: string): Promise<Model<Api>> {
    const { model, available } = await this.deps.gateway.getModel(provider, modelId);
    if (!model) throw new Error(`Model ${provider}/${modelId} not found`);
    if (!available) throw new Error(`No API key for ${provider}`);
    this.model = model;
    this.file.appendModelChange(provider, modelId);
    const clamped = clampThinkingLevel(model, this.thinking) as ThinkingLevel;
    if (clamped !== this.thinking) this.setThinkingLevel(clamped);
    return model;
  }

  /** The provider turned a recording down and answered without it: the model counts as one that doesn't hear. */
  audioRefused(model: { provider: string; id: string }) {
    this.deps.emit({ type: "audio_refused", ...model });
    this.notify("warning", `模型 ${model.id} 没有接受语音录音，这次只把转写的文字发给了它，之后也会这样。`);
  }

  setThinkingLevel(level: ThinkingLevel) {
    this.thinking = this.model ? (clampThinkingLevel(this.model, level) as ThinkingLevel) : level;
    this.file.appendThinkingLevelChange(this.thinking);
  }

  async compact(customInstructions?: string) {
    if (this.run || this.manualCompaction) await this.abort();
    const controller = new AbortController();
    this.manualCompaction = controller;
    try {
      await this.compactNow("manual", controller.signal, false, customInstructions);
    } finally {
      if (this.manualCompaction === controller) this.manualCompaction = null;
    }
  }

  configure(patch: CapySparkConfigPatch) {
    this.config = { ...this.config, ...patch };
    for (const mod of this.modules) {
      try {
        mod.onConfigure?.(patch);
      } catch (error) {
        this.moduleError(mod.name, error);
      }
    }
  }

  state(): Json {
    return {
      sessionFile: this.file.file,
      sessionId: this.file.id,
      model: this.model,
      thinkingLevel: this.thinking,
      isStreaming: this.running,
    };
  }

  entries(since?: string): { entries: SessionEntry[]; leafId: string | null } {
    return { entries: this.file.entriesSince(since), leafId: this.file.leafId };
  }

  /** Totals of the whole session file, as pi's get_session_stats reports them. */
  sessionStats(): Json {
    let tokens = 0;
    let cost = 0;
    for (const entry of this.file.entries()) {
      if (entry.type === "message" && entry.message.role === "assistant") {
        tokens += entry.message.usage?.totalTokens ?? 0;
        cost += entry.message.usage?.cost?.total ?? 0;
      }
    }
    const window = this.model?.contextWindow ?? 0;
    const used = compaction.contextTokens(this.context);
    return {
      sessionId: this.file.id,
      sessionFile: this.file.file,
      tokens: { total: tokens },
      cost,
      contextUsage: { tokens: used, contextWindow: window, percent: window ? (used / window) * 100 : null },
    };
  }

  /**
   * pi's getLastAssistantText (1.6, #12119): the text of the last reply,
   * skipping replies without text that did not end normally (aborted, failed
   * or only calling tools). Unlike pi it looks only at the current (or last)
   * run's replies, so a group member whose run failed before saying anything
   * never posts an earlier run's answer again.
   */
  lastAssistantText(): string | null {
    for (let i = this.context.length - 1; i >= 0; i--) {
      const message = this.context[i];
      if (message.role !== "assistant" || !this.runReplies.has(message)) continue;
      const text = messageText(message).trim();
      if (text || message.stopReason === "stop") return text || null;
    }
    return null;
  }

  async availableModels() {
    return { models: await this.deps.gateway.listModels(true) };
  }

  /** The tools the model is given now and the skills the next run loads (the agent test asks). */
  capabilities(): CapySparkCapabilities {
    const { config } = this;
    const { skills, diagnostics } = loadSkills({ capySparkDir: config.paths.capySparkDir, dirs: config.skills.dirs, installed: config.skills.installed });
    return {
      tools: this.activeTools().map((tool) => ({ name: tool.name, label: tool.label })),
      skills: skills.map((skill) => ({ name: skill.name, description: skill.description })),
      skillWarnings: diagnostics.map((diagnostic) => `${diagnostic.message} (${diagnostic.path})`),
      model: this.model ? { provider: this.model.provider, id: this.model.id, input: [...this.model.input] } : null,
    };
  }

  async dispose() {
    await this.abort();
    for (const mod of this.modules) {
      try {
        await mod.dispose?.();
      } catch {
        /* closing anyway */
      }
    }
  }
}

/** Images replaced by a note (settings.json `images.blockImages`, as pi does it). */
function withoutImages(messages: AgentMessage[]): AgentMessage[] {
  const NOTE = "Image reading is disabled.";
  return messages.map((message) => {
    if (message.role !== "user" && message.role !== "toolResult") return message;
    if (!Array.isArray(message.content) || !message.content.some((block) => block.type === "image")) return message;
    const content: (TextContent | ImageContent)[] = [];
    for (const block of message.content) {
      const next = block.type === "image" ? ({ type: "text", text: NOTE } as TextContent) : block;
      const previous = content[content.length - 1];
      if (next.type === "text" && next.text === NOTE && previous?.type === "text" && previous.text === NOTE) continue;
      content.push(next);
    }
    return { ...message, content } as AgentMessage;
  });
}

export type { LlmEvent };
