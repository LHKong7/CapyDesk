/**
 * AgentRegistry — every agent the user has, one AgentBridge each, behind the
 * single `/agent` WebSocket.
 *
 *   browser ⇄ /agent ⇄ AgentRegistry ─┬─ AgentBridge("main")  ⇄ pi
 *                                     ├─ AgentBridge("…")     ⇄ pi
 *                                     └─ …
 *
 * - Every tab receives every agent's summary (`agents`), so the agent list,
 *   approvals and desktop marks work without subscribing.
 * - A tab subscribes to the agents it shows; only those stream snapshots and
 *   live events, tagged with `agentId`.
 * - pi processes start on demand. Before one starts, the registry checks the
 *   machine's limits and stops the least recently active idle agent if needed.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";

import { resolveStateDir } from "../desktop/config";
import { availableMemory, hasRoomFor, memoryLimits, MEMORY_BUDGET, type MemoryLimits } from "../system/memory";
import {
  DEFAULT_AGENT_ID,
  desktopMode,
  isAgentId,
  normalizeProfile,
  PROFILE_LIMITS,
  type AgentProfile,
} from "./agent-config";
import { AgentBridge, type AgentClient } from "./bridge";
import { agentPaths } from "./profile";
import { listProfiles, saveProfile, trashAgentFiles } from "./profile-store";
import type { AgentCommand, ClientMessage, ServerMessage } from "./protocol";
import { readAgentSettings } from "./settings";

/** What the /agent WebSocket needs from the registry (a single AgentBridge fits too, for tests). */
export interface AgentHub {
  addClient(client: AgentClient): () => void;
  handle(message: ClientMessage, client?: AgentClient): Promise<void>;
}

const MAX_SUBSCRIPTIONS = 4;
const MAX_AGENTS = 64;
const ROSTER_DELAY_MS = 120;

interface ClientState {
  /** agentId → the tagged client registered with that bridge, and how to remove it. */
  subscriptions: Map<string, () => void>;
  /** One stable tagged client per agent, so bridges can key per-client state on it. */
  tagged: Map<string, AgentClient>;
}

interface RegistryOptions {
  log?: (message: string) => void;
  stateDir?: string;
  limits?: MemoryLimits;
}

export class AgentRegistry implements AgentHub {
  private readonly bridges = new Map<string, AgentBridge>();
  private readonly clients = new Map<AgentClient, ClientState>();
  private readonly stateDir: string;
  private readonly limits: MemoryLimits;
  private readonly log: (message: string) => void;
  private rosterTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: RegistryOptions = {}) {
    this.log = options.log ?? (() => {});
    this.stateDir = options.stateDir ?? resolveStateDir();
    this.limits = options.limits ?? memoryLimits();
    for (const profile of listProfiles(this.stateDir, this.log)) this.add(profile);
    this.log(`agents: ${this.bridges.size}; at most ${this.limits.maxRunningAgents} running at once`);
  }

  private add(profile: AgentProfile): AgentBridge {
    const bridge = new AgentBridge({
      log: this.log,
      stateDir: this.stateDir,
      profile,
      admit: () => this.admit(profile.id),
      onChange: () => this.scheduleRoster(),
    });
    this.bridges.set(profile.id, bridge);
    return bridge;
  }

  get(id: string): AgentBridge | undefined {
    return this.bridges.get(id);
  }

  // -------------------------------------------------------------------------
  // Clients and subscriptions
  // -------------------------------------------------------------------------

  addClient(client: AgentClient): () => void {
    const state: ClientState = { subscriptions: new Map(), tagged: new Map() };
    this.clients.set(client, state);
    client.send(this.roster());
    return () => {
      for (const remove of state.subscriptions.values()) remove();
      this.clients.delete(client);
    };
  }

  /** The client as seen by one bridge: every message it sends is tagged with the agent id. */
  private tagged(client: AgentClient, agentId: string): AgentClient {
    const state = this.clients.get(client);
    let tagged = state?.tagged.get(agentId);
    if (!tagged) {
      tagged = { send: (message: ServerMessage) => client.send({ ...message, agentId } as ServerMessage) };
      state?.tagged.set(agentId, tagged);
    }
    return tagged;
  }

  private subscribe(client: AgentClient, agentIds: string[]) {
    const state = this.clients.get(client);
    if (!state) return;
    const wanted = new Set(agentIds.filter((id) => this.bridges.has(id)).slice(0, MAX_SUBSCRIPTIONS));
    for (const [id, remove] of state.subscriptions) {
      if (!wanted.has(id)) {
        remove();
        state.subscriptions.delete(id);
      }
    }
    for (const id of wanted) {
      if (state.subscriptions.has(id)) continue;
      state.subscriptions.set(id, this.bridges.get(id)!.addClient(this.tagged(client, id)));
    }
  }

  private roster(): ServerMessage {
    const agents = [...this.bridges.values()].map((bridge) => bridge.summary());
    return {
      type: "agents",
      agents,
      resources: {
        runningAgents: agents.filter((agent) => agent.running).length,
        maxRunningAgents: this.limits.maxRunningAgents,
        availableMemory: availableMemory(),
        totalMemory: this.limits.total,
      },
    };
  }

  /** Coalesce bursts of changes (streaming tool updates) into one summary message. */
  private scheduleRoster() {
    if (this.rosterTimer) return;
    this.rosterTimer = setTimeout(() => {
      this.rosterTimer = null;
      const message = this.roster();
      for (const client of this.clients.keys()) {
        try {
          client.send(message);
        } catch {
          /* removed by its socket's close handler */
        }
      }
    }, ROSTER_DELAY_MS);
  }

  // -------------------------------------------------------------------------
  // Commands
  // -------------------------------------------------------------------------

  async handle(message: ClientMessage, client?: AgentClient): Promise<void> {
    switch (message.type) {
      case "subscribe":
        if (client) this.subscribe(client, message.agentIds);
        return;
      case "create_agent": {
        const profile = this.create(message.profile);
        client?.send({ type: "agent_created", requestId: message.requestId, agentId: profile.id });
        return;
      }
      case "duplicate_agent": {
        const profile = this.duplicate(message.agentId);
        client?.send({ type: "agent_created", requestId: message.requestId, agentId: profile.id });
        return;
      }
      case "update_agent":
        return this.update(message.agentId, message.profile);
      case "delete_agent":
        return this.delete(message.agentId);
      case "take_over":
      case "hand_back":
        // One shared desktop: every agent that uses it pauses and resumes together.
        await Promise.all(
          [...this.bridges.values()]
            .filter((bridge) => desktopMode(bridge.profile) === "shared")
            .map((bridge) => bridge.handle(message)),
        );
        return;
      default: {
        const command: AgentCommand = message;
        const id = command.agentId ?? DEFAULT_AGENT_ID;
        const bridge = this.bridges.get(id);
        if (!bridge) throw new Error("这个 agent 已不存在。");
        return bridge.handle(command, client && this.tagged(client, id));
      }
    }
  }

  private newId(): string {
    for (;;) {
      const id = `agent-${randomBytes(4).toString("hex")}`;
      if (!this.bridges.has(id)) return id;
    }
  }

  private create(input: unknown, initialSettings?: Record<string, unknown>): AgentProfile {
    if (this.bridges.size >= MAX_AGENTS) throw new Error(`最多只能创建 ${MAX_AGENTS} 个 agent。`);
    const id = this.newId();
    const profile = normalizeProfile({ ...(input as object), createdAt: Date.now() }, id);
    // A new agent starts on the model the default agent uses, so it works with the same credentials.
    const main = readAgentSettings(agentPaths(this.stateDir, DEFAULT_AGENT_ID).settingsFile);
    saveProfile(this.stateDir, profile, initialSettings ?? (main.model ? { model: main.model } : {}));
    this.add(profile);
    this.log(`created agent ${id} (${profile.name})`);
    this.scheduleRoster();
    return profile;
  }

  private duplicate(id: string): AgentProfile {
    const source = this.bridges.get(id);
    if (!source) throw new Error("这个 agent 已不存在。");
    // create() assigns a new id and creation time.
    const name = [...`${source.profile.name} 副本`].slice(0, PROFILE_LIMITS.name).join("");
    const settings = readAgentSettings(agentPaths(this.stateDir, id).settingsFile);
    return this.create(
      { ...source.profile, name },
      { approvalMode: settings.approvalMode, ...(settings.model ? { model: settings.model } : {}) },
    );
  }

  private async update(id: string, input: unknown) {
    const bridge = this.bridges.get(id);
    if (!bridge) throw new Error("这个 agent 已不存在。");
    const profile = normalizeProfile({ ...(input as object), createdAt: bridge.profile.createdAt }, id);
    saveProfile(this.stateDir, profile);
    await bridge.updateProfile(profile);
  }

  private async delete(id: string) {
    if (id === DEFAULT_AGENT_ID) throw new Error("默认 agent 不能删除。");
    const bridge = this.bridges.get(id);
    if (!bridge || !isAgentId(id)) throw new Error("这个 agent 已不存在。");
    for (const state of this.clients.values()) {
      state.subscriptions.get(id)?.();
      state.subscriptions.delete(id);
      state.tagged.delete(id);
    }
    this.bridges.delete(id);
    await bridge.shutdown();
    // The agent's Agent Terminal (its own tmux server) outlives pi; close it too.
    execFile("tmux", ["-L", agentPaths(this.stateDir, id).tmuxSocket, "kill-server"], () => {});
    const trashed = trashAgentFiles(this.stateDir, id);
    this.log(`deleted agent ${id}${trashed ? `; files moved to ${trashed}` : ""}`);
    this.scheduleRoster();
  }

  // -------------------------------------------------------------------------
  // Memory
  // -------------------------------------------------------------------------

  /**
   * Called before an agent's pi starts. Frees the least recently active idle
   * agent when the machine is at its limit; throws if that is not enough.
   */
  private async admit(id: string) {
    const others = () => [...this.bridges.values()].filter((bridge) => bridge.id !== id && bridge.processAlive);
    const full = () => others().length >= this.limits.maxRunningAgents || !hasRoomFor(MEMORY_BUDGET.agent);
    while (full()) {
      const idle = others()
        .filter((bridge) => bridge.status === "idle" && !bridge.hasPendingRequests)
        .sort((a, b) => a.lastActiveAt - b.lastActiveAt);
      if (!idle.length || !(await idle[0].stopIfIdle())) break;
    }
    if (others().length >= this.limits.maxRunningAgents) {
      throw new Error(
        `已有 ${others().length} 个 agent 在运行，这台机器最多同时运行 ${this.limits.maxRunningAgents} 个。请先停止或等待其中一个完成。`,
      );
    }
    if (!hasRoomFor(MEMORY_BUDGET.agent)) {
      const available = availableMemory();
      throw new Error(
        `内存不足（可用约 ${Math.round((available ?? 0) / 1024 / 1024)} MiB），无法再启动一个 agent。请先停止其他 agent 或关闭桌面上的应用。`,
      );
    }
  }

  async shutdown() {
    if (this.rosterTimer) clearTimeout(this.rosterTimer);
    await Promise.all([...this.bridges.values()].map((bridge) => bridge.shutdown()));
  }
}
