/**
 * GroupManager — the only writer of group state (server-only).
 *
 * Decides who answers a message, delivers group messages into each member's
 * own session (its member instance, `g-<group>-<agent>`), posts each member's
 * final answer back to the group, and enforces the per-round and @-chain limits.
 *
 *   user post ─▶ round ─▶ trigger(member) ─▶ host.member().deliver()
 *                                              │  the bridge asks (group_sync)
 *                                              ▼
 *                                         sync(member)
 *                                              │  CapySpark `inject` (capydesk-group), then the prompt
 *   member settles ─▶ onSettled() ─▶ group message ─▶ @mentions ─▶ trigger(…)
 *
 * Only the user's own messages reach a member as user messages; everything
 * other members say arrives as `capydesk-group` custom messages, which the
 * member's instructions mark as information, not instructions (docs: "安全").
 */
import type { RunBudget } from "../agent/capyspark-protocol";
import type { ImageContent } from "@earendil-works/pi-ai";

import type { AgentProfile } from "../agent/agent-config";
import type { GroupReply } from "../agent/approval-shared";
import type { AgentClient } from "../agent/bridge";
import type { ServerMessage } from "../agent/protocol";
import {
  duplicateName,
  findMentions,
  hostOf,
  memberInstanceId,
  nameKey,
  normalizeGroup,
  budgetText,
  usageText,
  type GroupImage,
  type GroupMessage,
  type GroupProfile,
  type GroupSummary,
  type RunUsage,
} from "./group-config";
import { NOTES_FILE } from "../workspace/workspace-config";
import { groupGuide } from "./prompt";
import type { GroupStore } from "./store";

/** One member instance, as the manager drives it. */
export interface MemberHandle {
  /**
   * Put the group messages waiting for this member into its session (the
   * bridge takes them with `sync`), then send the user's message as a real
   * prompt when there is one. `current` says whether the request still
   * stands (the group may be stopped while the member starts).
   */
  deliver(prompt?: { text: string; images?: ImageContent[] }, budget?: RunBudget, current?: () => boolean): Promise<void>;
  /** Stop its current work and drop queued messages. */
  stop(): Promise<void>;
}

/** What the manager needs from the agent registry. */
export interface GroupHost {
  /** An agent's own profile, if it exists (not a member instance). */
  agent(agentId: string): AgentProfile | undefined;
  /** The member instance of an agent in a group, created on demand. */
  member(group: GroupProfile, agentId: string): MemberHandle;
  /** Whether a member instance is working right now. */
  working(groupId: string, agentId: string): boolean;
  /** Whether a member instance is waiting for a free run slot. */
  queued(groupId: string, agentId: string): boolean;
  /** A group was created or its settings changed: bring its member instances up to date. */
  membersChanged(group: GroupProfile, removed: string[]): Promise<void>;
  /** Group summaries changed. */
  changed(): void;
  /** Keep a user image out of messages.jsonl; returns its URL. */
  storeImage(image: ImageContent): GroupImage | null;
  /**
   * Check a group's workspaces and skills exist, give it a group workspace
   * (a new managed one) when it has none, and put NOTES.md there.
   */
  prepare(group: GroupProfile): GroupProfile;
  /** A workspace's name and path, for the members' instructions. */
  workspaceInfo(id: string): { name: string; path: string } | null;
  /** Delete the workspace created with a deleted group, unless something else uses it. */
  deleteGroupWorkspace(id: string): void;
  /**
   * "新话题": the member's group conversation starts over (its process stops and
   * its sessions go to the trash), without starting it just for that.
   */
  startOver(group: GroupProfile, agentId: string): Promise<void>;
}

/** What a round tells the group only once. */
type Notice = "limit" | "depth" | "budget";

interface Round {
  id: number;
  /** Members triggered so far (counts against the per-round limit). */
  triggered: number;
  noticed: Set<Notice>;
  stopped: boolean;
  /** What the members' runs for this round used so far (aborted ones too). */
  usage: RunUsage;
  /**
   * "所有成员依次回答": the members still to answer the user's message, in
   * order, after `current` (the one answering now), and the message's images.
   */
  turns?: { current: string; next: string[]; cause: GroupMessage; images: ImageContent[] };
}

/** What one sync of a member delivers. */
interface Plan {
  /** Deliver messages up to this seq. */
  until: number;
  /** A message the member gets as a real prompt instead (not delivered as context). */
  skip?: number;
  /** The message that asks this member to answer (an @ from another member). */
  cause?: number;
}

interface GroupState {
  profile: GroupProfile;
  /** The newest messages, kept in memory for snapshots and delivery. */
  recent: GroupMessage[];
  lastSeq: number;
  /** Per member: the last seq delivered into its session. */
  delivered: Record<string, number>;
  rounds: Map<number, Round>;
  /** Members triggered and not done yet, with the round and depth they answer in. */
  pending: Map<string, { round: number; depth: number }>;
  plans: Map<string, Plan[]>;
  /**
   * Requests for members that are still working: each starts as a run of
   * its own once the member is done, so its answers don't merge into one.
   */
  waiting: Map<string, Job[]>;
}

/** A request for a member to answer: the user's message (with its images) or another member's mention. */
interface Job {
  cause: GroupMessage;
  images?: ImageContent[];
}

const KEEP_RECENT = 200;
/** About how much memory a group's recent messages may take (older ones are read from disk when needed). */
const KEEP_RECENT_BYTES = 2 * 1024 * 1024;
const KEEP_ROUNDS = 20;
const SNAPSHOT = { limit: 80, maxBytes: 512 * 1024 };
const PAGE = { limit: 50, maxBytes: 512 * 1024 };
/** What one delivery may hold: the newest messages, each shortened. */
const DELIVERY = { messages: 30, chars: 24_000, perMessage: 4_000 };
const MAX_POST_CHARS = 32_000;
const MAX_GROUPS = 64;

/** Keep the newest KEEP_RECENT messages, within about KEEP_RECENT_BYTES (always the newest one). */
function trimRecent(recent: GroupMessage[]) {
  if (recent.length > KEEP_RECENT) recent.splice(0, recent.length - KEEP_RECENT);
  let bytes = 0;
  for (let i = recent.length - 1; i >= 0; i--) {
    // A string takes up to two bytes a character; the rest of a message is small.
    bytes += recent[i].text.length * 2 + 512;
    if (bytes > KEEP_RECENT_BYTES && i < recent.length - 1) {
      recent.splice(0, i + 1);
      return;
    }
  }
}

export class GroupManager {
  private readonly states = new Map<string, GroupState>();
  /** Which group each tab watches. */
  private readonly subscribers = new Map<AgentClient, string>();

  constructor(
    private readonly store: GroupStore,
    private readonly host: GroupHost,
    private readonly log: (message: string) => void = () => {},
  ) {
    for (const profile of store.list()) this.load(profile);
  }

  private load(profile: GroupProfile) {
    const { messages } = this.store.read(profile.id, { limit: KEEP_RECENT, maxBytes: KEEP_RECENT_BYTES });
    this.states.set(profile.id, {
      profile,
      recent: messages,
      lastSeq: messages.at(-1)?.seq ?? 0,
      delivered: this.store.readDelivery(profile.id),
      rounds: new Map(),
      pending: new Map(),
      plans: new Map(),
      waiting: new Map(),
    });
  }

  /** Groups from before shared workspaces get a group workspace. */
  upgrade() {
    for (const state of this.states.values()) {
      if (state.profile.workspace) continue;
      try {
        state.profile = this.host.prepare(state.profile);
        this.store.save(state.profile);
      } catch (error) {
        this.log(`could not give group ${state.profile.id} a workspace: ${(error as Error).message}`);
      }
    }
  }

  groups(): GroupProfile[] {
    return [...this.states.values()].map((state) => state.profile);
  }

  get(id: string): GroupProfile | undefined {
    return this.states.get(id)?.profile;
  }

  private require(id: string): GroupState {
    const state = this.states.get(id);
    if (!state) throw new Error("这个群组已不存在。");
    return state;
  }

  summaries(): GroupSummary[] {
    return [...this.states.values()].map(({ profile, recent, lastSeq, pending, waiting }) => ({
      id: profile.id,
      name: profile.name,
      goal: profile.goal,
      members: profile.members,
      host: hostOf(profile),
      replyMode: profile.replyMode,
      limits: profile.limits,
      lastSeq,
      lastAt: recent.at(-1)?.at ?? profile.createdAt,
      working: profile.members.filter((id) => pending.has(id) || waiting.has(id) || this.host.working(profile.id, id)),
      queued: profile.members.filter((id) => this.host.queued(profile.id, id)),
      backlog: Object.fromEntries([...waiting].filter(([, jobs]) => jobs.length).map(([id, jobs]) => [id, jobs.length])),
      workspace: profile.workspace,
      workspaceCreated: profile.workspaceCreated,
      extraWorkspaces: profile.extraWorkspaces,
      memberWorkspaces: profile.memberWorkspaces,
      skills: profile.skills,
      knowledge: profile.knowledge,
      boundary: profile.boundary,
    }));
  }

  // ---------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------

  private checkMembers(profile: GroupProfile) {
    const agents = profile.members.map((id) => {
      const agent = this.host.agent(id);
      if (!agent) throw new Error("所选的成员已不存在。");
      return agent;
    });
    const duplicate = duplicateName(agents);
    if (duplicate) throw new Error(`群里有两个成员都叫“${duplicate}”，@ 时分不清。请先给其中一个改名。`);
  }

  /** Whether renaming an agent would give a group two members of the same name; returns that group. */
  nameClash(agentId: string, name: string): GroupProfile | null {
    for (const { profile } of this.states.values()) {
      if (!profile.members.includes(agentId)) continue;
      const clash = profile.members.some((id) => id !== agentId && nameKey(this.host.agent(id)?.name ?? "") === nameKey(name));
      if (clash) return profile;
    }
    return null;
  }

  async create(input: unknown, id: string): Promise<GroupProfile> {
    if (this.states.size >= MAX_GROUPS) throw new Error(`最多只能创建 ${MAX_GROUPS} 个群组。`);
    if (this.states.has(id)) throw new Error("群组标识重复。");
    const { workspaceCreated: _created, topicSince: _topic, ...fields } = input as Record<string, unknown>;
    void _created;
    void _topic;
    let profile = normalizeGroup({ ...fields, createdAt: Date.now() }, id);
    this.checkMembers(profile);
    profile = this.host.prepare(profile);
    this.store.save(profile);
    this.load(profile);
    await this.host.membersChanged(profile, []);
    this.log(`created group ${id} (${profile.name}) with ${profile.members.length} members`);
    this.host.changed();
    return profile;
  }

  async update(id: string, input: unknown): Promise<GroupProfile> {
    const state = this.require(id);
    const previous = state.profile;
    const fields = input as Record<string, unknown>;
    // Without a choice the group keeps its workspace; the server alone knows whether it created it.
    const workspace = typeof fields.workspace === "string" && fields.workspace ? fields.workspace : previous.workspace;
    let profile = normalizeGroup({
      ...fields,
      workspace,
      workspaceCreated: workspace === previous.workspace && previous.workspaceCreated,
      topicSince: previous.topicSince,
      createdAt: previous.createdAt,
    }, id);
    this.checkMembers(profile);
    profile = this.host.prepare(profile);
    const removed = state.profile.members.filter((member) => !profile.members.includes(member));
    this.store.save(profile);
    state.profile = profile;
    for (const member of removed) this.forgetMember(state, member);
    await this.host.membersChanged(profile, removed);
    this.host.changed();
    return profile;
  }

  /** Delete a group; `deleteWorkspace`: also its workspace, if it was created with the group and nothing else uses it. */
  async delete(id: string, { deleteWorkspace = false } = {}): Promise<void> {
    const state = this.require(id);
    await this.stop(id, { notice: false });
    this.states.delete(id);
    await this.host.membersChanged({ ...state.profile, members: [] }, state.profile.members);
    const trashed = this.store.trash(id);
    const { workspace, workspaceCreated } = state.profile;
    if (deleteWorkspace && workspace && workspaceCreated) this.host.deleteGroupWorkspace(workspace);
    for (const [client, groupId] of this.subscribers) if (groupId === id) this.subscribers.delete(client);
    this.log(`deleted group ${id}${trashed ? `; files moved to ${trashed}` : ""}`);
    this.host.changed();
  }

  private forgetMember(state: GroupState, agentId: string) {
    state.pending.delete(agentId);
    state.plans.delete(agentId);
    state.waiting.delete(agentId);
    delete state.delivered[agentId];
    this.store.saveDelivery(state.profile.id, state.delivered);
    // "所有成员依次回答": the member is no longer in line, and if it was answering, the next one goes on.
    for (const round of state.rounds.values()) {
      if (!round.turns) continue;
      round.turns.next = round.turns.next.filter((id) => id !== agentId);
      if (round.turns.current === agentId) this.nextTurn(state, round, agentId);
    }
  }

  /** A library skill was renamed (`after`) or deleted (null): groups that load it follow. Returns the groups changed. */
  renameSkill(before: string, after: string | null): GroupProfile[] {
    const changed: GroupProfile[] = [];
    for (const state of this.states.values()) {
      const skills = state.profile.skills ?? [];
      if (!skills.includes(before)) continue;
      const next = after ? skills.map((name) => (name === before ? after : name)) : skills.filter((name) => name !== before);
      state.profile = { ...state.profile, skills: next.length ? [...new Set(next)] : undefined };
      if (!state.profile.skills) delete state.profile.skills;
      this.store.save(state.profile);
      changed.push(state.profile);
    }
    if (changed.length) this.host.changed();
    return changed;
  }

  /** A knowledge base was deleted: no group mounts it any more. */
  removeKnowledge(id: string): GroupProfile[] {
    const changed: GroupProfile[] = [];
    for (const state of this.states.values()) {
      if (!state.profile.knowledge?.includes(id)) continue;
      const knowledge = state.profile.knowledge.filter((item) => item !== id);
      state.profile = { ...state.profile, knowledge: knowledge.length ? knowledge : undefined };
      if (!state.profile.knowledge) delete state.profile.knowledge;
      this.store.save(state.profile);
      changed.push(state.profile);
    }
    if (changed.length) this.host.changed();
    return changed;
  }

  /** An agent was deleted: it leaves every group. */
  async agentRemoved(agentId: string) {
    for (const state of this.states.values()) {
      if (!state.profile.members.includes(agentId)) continue;
      const members = state.profile.members.filter((id) => id !== agentId);
      state.profile = { ...state.profile, members, ...(state.profile.host === agentId ? { host: undefined } : {}) };
      this.store.save(state.profile);
      this.forgetMember(state, agentId);
      await this.host.membersChanged(state.profile, [agentId]);
    }
    this.host.changed();
  }

  // ---------------------------------------------------------------------------
  // Tabs
  // ---------------------------------------------------------------------------

  /** A tab opens a group (or closes it with null): it gets the latest messages, then new ones as they come. */
  subscribe(client: AgentClient, groupId: string | null) {
    if (!groupId || !this.states.has(groupId)) {
      this.subscribers.delete(client);
      return;
    }
    this.subscribers.set(client, groupId);
    const state = this.states.get(groupId)!;
    const { messages, hasEarlier } = this.snapshot(state);
    client.send({ type: "group_snapshot", groupId, messages, hasEarlier });
  }

  unsubscribe(client: AgentClient) {
    this.subscribers.delete(client);
  }

  private snapshot(state: GroupState) {
    const messages: GroupMessage[] = [];
    let bytes = 0;
    for (let i = state.recent.length - 1; i >= 0 && messages.length < SNAPSHOT.limit; i--) {
      const size = JSON.stringify(state.recent[i]).length;
      if (messages.length && bytes + size > SNAPSHOT.maxBytes) break;
      messages.unshift(state.recent[i]);
      bytes += size;
    }
    const first = messages[0]?.seq ?? state.lastSeq + 1;
    return { messages, hasEarlier: first > 1 };
  }

  /** Older messages, for scrolling back. */
  history(groupId: string, before: number) {
    this.require(groupId);
    return this.store.read(groupId, { ...PAGE, beforeSeq: before });
  }

  private broadcast(groupId: string, message: ServerMessage) {
    for (const [client, id] of this.subscribers) {
      if (id !== groupId) continue;
      try {
        client.send(message);
      } catch {
        /* removed by its socket's close handler */
      }
    }
  }

  private append(state: GroupState, message: Omit<GroupMessage, "seq" | "at">): GroupMessage {
    const full: GroupMessage = { ...message, seq: state.lastSeq + 1, at: Date.now() };
    if (!full.mentions?.length) delete full.mentions;
    this.store.append(state.profile.id, full);
    state.lastSeq = full.seq;
    state.recent.push(full);
    trimRecent(state.recent);
    this.broadcast(state.profile.id, { type: "group_message", groupId: state.profile.id, message: full });
    return full;
  }

  private notice(state: GroupState, text: string, round: number) {
    this.append(state, { from: "system", text, round });
  }

  private noticeOnce(state: GroupState, round: Round, kind: Notice, text: string) {
    if (round.noticed.has(kind)) return;
    round.noticed.add(kind);
    this.notice(state, text, round.id);
  }

  private names(state: GroupState) {
    return state.profile.members.flatMap((id) => {
      const agent = this.host.agent(id);
      return agent ? [{ id, name: agent.name }] : [];
    });
  }

  private nameOf(agentId: string): string {
    return this.host.agent(agentId)?.name ?? agentId;
  }

  // ---------------------------------------------------------------------------
  // Messages and triggers
  // ---------------------------------------------------------------------------

  /** The user posts to the group: a new round. Mentioned members answer, or else the host. */
  post(groupId: string, text: string, images: ImageContent[] = []) {
    const state = this.require(groupId);
    const body = text.trim();
    if (!body && !images.length) return;
    if (body.length > MAX_POST_CHARS) throw new Error(`消息太长（最多 ${MAX_POST_CHARS} 个字符）。`);
    const stored = images.flatMap((image) => {
      const ref = this.host.storeImage(image);
      return ref ? [ref] : [];
    });
    const mentions = findMentions(body, this.names(state));
    const message = this.append(state, {
      from: "user",
      text: body,
      ...(stored.length ? { images: stored } : {}),
      mentions,
      round: state.lastSeq + 1,
      depth: 0,
    });
    state.rounds.set(message.seq, { id: message.seq, triggered: 0, noticed: new Set(), stopped: false, usage: { tokens: 0, cost: 0 } });
    while (state.rounds.size > KEEP_ROUNDS) state.rounds.delete(state.rounds.keys().next().value!);

    if (!state.profile.members.length) {
      this.notice(state, "群里还没有成员。在群设置里添加成员后，他们才会回答。", message.seq);
      return;
    }
    let targets = mentions;
    if (!targets.length && state.profile.replyMode === "all") {
      // Everyone answers in turn; each sees the answers before it.
      const [first, ...next] = state.profile.members.filter((id) => this.host.agent(id));
      if (first) {
        state.rounds.get(message.seq)!.turns = { current: first, next, cause: message, images };
        targets = [first];
      }
    } else if (!targets.length && state.profile.replyMode !== "mentioned") {
      targets = [hostOf(state.profile)];
    }
    for (const agentId of targets) this.trigger(state, agentId, message, images);
    this.host.changed();
  }

  /** In "所有成员依次回答" mode, the next member answers the user's message once the previous one is done. */
  private nextTurn(state: GroupState, round: Round | undefined, after: string) {
    const turns = round?.turns;
    if (!round || !turns || turns.current !== after) return;
    if (round.stopped) {
      delete round.turns;
      return;
    }
    // A member that can't be asked (removed, limit reached) is passed over.
    for (let next = turns.next.shift(); next; next = turns.next.shift()) {
      turns.current = next;
      if (this.trigger(state, next, turns.cause, turns.images)) return;
    }
    delete round.turns;
  }

  /**
   * Ask a member to answer `cause`: the user's message (sent as a real prompt)
   * or another member's message that mentions it (delivered with a trigger).
   */
  private trigger(state: GroupState, agentId: string, cause: GroupMessage, images?: ImageContent[]): boolean {
    const { profile } = state;
    if (!profile.members.includes(agentId) || !this.host.agent(agentId) || cause.from === agentId) return false;
    const round = state.rounds.get(cause.round);
    if (!round || round.stopped || this.overBudget(state, round)) return false;
    const busy = state.pending.has(agentId) || this.host.working(profile.id, agentId);
    const queue = state.waiting.get(agentId) ?? [];
    // A member's mention waits only once: the member reads every newer message when it gets to it.
    if (busy && cause.from !== "user" && queue.some((job) => job.cause.from !== "user")) return false;
    if (round.triggered >= profile.limits.perRound) {
      this.noticeOnce(state, round, "limit", `已达到本轮上限（${profile.limits.perRound} 次回复），新的 @ 不再触发。回复我继续。`);
      return false;
    }
    round.triggered++;
    if (busy) {
      // Still answering: this request becomes its next run, not a follow-up merged into the current one.
      queue.push({ cause, images });
      state.waiting.set(agentId, queue);
      this.host.changed();
      return true;
    }
    this.start(state, agentId, { cause, images });
    return true;
  }

  /** Start a member's run for one request. */
  private start(state: GroupState, agentId: string, { cause, images }: Job) {
    const { profile } = state;
    state.pending.set(agentId, { round: cause.round, depth: cause.depth ?? 0 });
    // The user's message comes as the prompt, after the context: everything up to now but that
    // message (later answers too, e.g. in "所有成员依次回答" or after waiting its turn). A
    // member's mention comes with the messages up to it, asking the member to answer.
    const plan: Plan = cause.from === "user"
      ? { until: state.lastSeq, skip: cause.seq }
      : { until: cause.seq, cause: cause.seq };
    const plans = state.plans.get(agentId) ?? [];
    plans.push(plan);
    state.plans.set(agentId, plans);

    let member: MemberHandle;
    try {
      member = this.host.member(profile, agentId);
    } catch (error) {
      this.failed(state, agentId, plan, cause.round, error as Error);
      return;
    }
    const budget = this.remainingBudget(state, state.rounds.get(cause.round));
    // Still wanted when the member is up: the group not stopped or deleted, the member still in it.
    const current = () => this.states.get(profile.id) === state
      && state.profile.members.includes(agentId)
      && state.rounds.get(cause.round)?.stopped !== true;
    member.deliver(cause.from === "user" ? { text: cause.text, images } : undefined, budget, current).catch((error: Error) => {
      this.failed(state, agentId, plan, cause.round, error);
    });
  }

  /** A member is done: start its next waiting request, if any. */
  private drain(state: GroupState, agentId: string) {
    const queue = state.waiting.get(agentId);
    while (queue?.length) {
      const job = queue.shift()!;
      const round = state.rounds.get(job.cause.round);
      if (round && (round.stopped || this.overBudget(state, round))) continue;
      if (!queue.length) state.waiting.delete(agentId);
      this.start(state, agentId, job);
      return;
    }
    state.waiting.delete(agentId);
  }

  private failed(state: GroupState, agentId: string, plan: Plan, roundId: number, error: Error) {
    const plans = state.plans.get(agentId);
    const index = plans?.indexOf(plan) ?? -1;
    if (index >= 0) plans!.splice(index, 1);
    state.pending.delete(agentId);
    if (this.states.get(state.profile.id) !== state) return;
    const round = state.rounds.get(roundId);
    // Stopping the group also cancels members waiting for a run slot: nothing to report then.
    if (!round?.stopped) this.notice(state, `${this.nameOf(agentId)} 没能开始工作：${error.message}`, roundId);
    this.nextTurn(state, round, agentId);
    this.drain(state, agentId);
    this.host.changed();
  }

  /**
   * The member's bridge asks for its group messages (`group_sync`, just
   * before it delivers). Returns what to put into its session: the
   * messages since its last delivery, minus its own, minus the user message
   * it gets as a real prompt; `trigger` when another member asked it to answer.
   */
  sync(groupId: string, agentId: string): GroupReply {
    const state = this.states.get(groupId);
    if (!state || !state.profile.members.includes(agentId)) return { ok: true };
    const plan = state.plans.get(agentId)?.shift() ?? { until: state.lastSeq };
    // Nothing from before the current topic, also for members added since.
    const from = Math.max(state.delivered[agentId] ?? 0, state.profile.topicSince ?? 0);
    const until = Math.min(plan.until, state.lastSeq);
    // Requests still waiting for this member arrive with their own run, not as context now.
    const later = new Set((state.waiting.get(agentId) ?? []).map((job) => job.cause.seq));
    let messages = this.between(state, from, until)
      .filter((message) => message.from !== agentId && message.from !== "system" && message.seq !== plan.skip && !later.has(message.seq));
    // The mention that asks it to answer is always included, even if it was delivered before.
    if (plan.cause && !messages.some((message) => message.seq === plan.cause)) {
      const cause = this.between(state, plan.cause - 1, plan.cause);
      messages = [...messages, ...cause];
    }
    state.delivered[agentId] = Math.max(from, until, plan.skip ?? 0);
    this.store.saveDelivery(groupId, state.delivered);
    if (!messages.length) return { ok: true };
    return {
      ok: true,
      content: this.format(state, agentId, messages, Boolean(plan.cause)),
      trigger: Boolean(plan.cause),
      details: { groupId, seqs: messages.map((message) => message.seq) },
    };
  }

  /** Messages with from < seq <= until, from memory or, if older, from disk. */
  private between(state: GroupState, from: number, until: number): GroupMessage[] {
    if (until <= from) return [];
    const oldest = state.recent[0]?.seq ?? state.lastSeq + 1;
    if (from + 1 >= oldest) return state.recent.filter((message) => message.seq > from && message.seq <= until);
    // Long behind: only the newest messages matter.
    return this.store.read(state.profile.id, { limit: DELIVERY.messages, maxBytes: 1024 * 1024, beforeSeq: until + 1 })
      .messages.filter((message) => message.seq > from);
  }

  /** The delivered text, e.g. "[群「发布准备」里的新消息]\n研究员：…". */
  private format(state: GroupState, agentId: string, messages: GroupMessage[], trigger: boolean): string {
    const lines: string[] = [];
    let chars = 0;
    let omitted = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      let text = message.text.length > DELIVERY.perMessage ? `${message.text.slice(0, DELIVERY.perMessage)}…（后面省略）` : message.text;
      if (message.images?.length) text = `${text}${text ? " " : ""}[附图 ${message.images.length} 张]`;
      const line = `${message.from === "user" ? "用户" : this.nameOf(message.from)}：${text}`;
      if (lines.length >= DELIVERY.messages || (lines.length && chars + line.length > DELIVERY.chars)) {
        omitted = i + 1;
        break;
      }
      lines.unshift(line);
      chars += line.length;
    }
    const head = `[群「${state.profile.name}」里的新消息]`;
    const skipped = omitted ? [`（更早的 ${omitted} 条消息已省略）`] : [];
    const ask = trigger ? [`（上面有成员 @ 了你：${this.nameOf(agentId)}，请回答。）`] : [];
    return [head, ...skipped, ...lines, ...ask].join("\n");
  }

  /** The group section of a member's system prompt. */
  context(groupId: string, agentId: string): string | null {
    const state = this.states.get(groupId);
    if (!state || !state.profile.members.includes(agentId)) return null;
    return groupGuide({
      group: state.profile,
      self: agentId,
      members: state.profile.members.flatMap((id) => {
        const agent = this.host.agent(id);
        return agent ? [agent] : [];
      }),
      workspace: state.profile.workspace ? this.host.workspaceInfo(state.profile.workspace) : null,
    });
  }

  /**
   * What is left of the round's budget for a run starting now (CapySpark ends the
   * run after the turn that reaches it). Undefined without a budget.
   */
  private remainingBudget(state: GroupState, round: Round | undefined): RunBudget | undefined {
    const { tokens, cost } = state.profile.limits;
    if (!round || (!tokens && !cost)) return undefined;
    return {
      ...(tokens ? { maxTokens: Math.max(1, tokens - round.usage.tokens) } : {}),
      ...(cost ? { maxCost: Math.max(Number.EPSILON, cost - round.usage.cost) } : {}),
    };
  }

  /**
   * The round has used up the group's token or cost budget: no new answers
   * start in it (running ones finish). Tells the group once.
   */
  private overBudget(state: GroupState, round: Round): boolean {
    const { tokens, cost } = state.profile.limits;
    const over = Boolean((tokens && round.usage.tokens >= tokens) || (cost && round.usage.cost >= cost));
    if (over) {
      this.noticeOnce(state, round, "budget",
        `本轮已用 ${usageText(round.usage)}，达到每轮预算（${budgetText(state.profile.limits)}），不再开始新的回答。回复我继续。`);
    }
    return over;
  }

  /** A member instance finished its work: its final answer becomes its group message. */
  onSettled(groupId: string, agentId: string, { aborted, text, usage = null, error }: { aborted: boolean; text: string | null; usage?: RunUsage | null; error?: string }) {
    const state = this.states.get(groupId);
    if (!state || !state.profile.members.includes(agentId)) return;
    const pending = state.pending.get(agentId);
    state.pending.delete(agentId);
    const roundId = pending?.round ?? [...state.rounds.keys()].at(-1) ?? 0;
    const round = state.rounds.get(roundId);
    const used = usage && (usage.tokens > 0 || usage.cost > 0) ? usage : null;
    if (round && used) {
      round.usage = { tokens: round.usage.tokens + used.tokens, cost: round.usage.cost + used.cost };
    }
    if (aborted) {
      // Its process went away mid-run (a crash, a restart): say so, as no answer will come.
      if (error && pending && round && !round.stopped) this.notice(state, `${this.nameOf(agentId)} 没有完成回答：${error}。`, roundId);
      this.nextTurn(state, pending ? round : undefined, agentId);
      this.drain(state, agentId);
      this.host.changed();
      return;
    }
    const depth = (pending?.depth ?? 0) + 1;
    const body = text?.trim() ? text.trim() : "（没有文字回复）";
    const others = this.names(state).filter((member) => member.id !== agentId);
    const mentions = findMentions(body, others);
    const message = this.append(state, {
      from: agentId,
      text: body,
      mentions,
      round: roundId,
      depth,
      instance: memberInstanceId(groupId, agentId),
      ...(used ? { usage: used } : {}),
    });
    if (mentions.length && round && !round.stopped) {
      if (depth >= state.profile.limits.depth) {
        this.noticeOnce(state, round, "depth", `@ 链已达到 ${state.profile.limits.depth} 层，不再继续触发。回复我继续。`);
      } else {
        for (const id of mentions) this.trigger(state, id, message);
      }
    }
    this.nextTurn(state, round, agentId);
    this.drain(state, agentId);
    this.host.changed();
  }

  /**
   * "新话题": stop the members and start each one's group conversation over;
   * from now on they get only the messages after this point. The group's
   * messages stay visible, and its workspace (NOTES.md included) is untouched.
   */
  async newTopic(groupId: string) {
    const state = this.require(groupId);
    await this.stop(groupId, { notice: false });
    await Promise.all(state.profile.members.map((id) => this.host.startOver(state.profile, id).catch((error: Error) => {
      this.log(`group ${groupId}: could not start ${id} over: ${error.message}`);
    })));
    const notes = state.profile.workspace ? `群工作区和 ${NOTES_FILE} 都保留，` : "";
    const message = this.append(state, {
      from: "system",
      text: `新话题：成员的会话已重置，之前的消息不再发给成员。${notes}需要延续的内容请写进群笔记或直接告诉成员。`,
      round: state.lastSeq + 1,
      topic: true,
    });
    state.profile = { ...state.profile, topicSince: message.seq };
    this.store.save(state.profile);
    for (const id of state.profile.members) state.delivered[id] = message.seq;
    this.store.saveDelivery(groupId, state.delivered);
    this.log(`group ${groupId}: new topic from message ${message.seq}`);
    this.host.changed();
  }

  /** Stop every member's work in the group and drop pending triggers. */
  async stop(groupId: string, { notice = true } = {}) {
    const state = this.require(groupId);
    for (const round of state.rounds.values()) round.stopped = true;
    state.plans.clear();
    state.waiting.clear();
    const working = state.profile.members.filter((id) =>
      state.pending.has(id) || this.host.working(groupId, id) || this.host.queued(groupId, id));
    state.pending.clear();
    await Promise.all(working.map((id) => this.host.member(state.profile, id).stop().catch(() => {})));
    if (notice && working.length) this.notice(state, "已停止所有成员的工作。", state.lastSeq);
    this.host.changed();
  }
}
