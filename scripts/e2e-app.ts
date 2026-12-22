/**
 * The whole app with CapySpark, end to end: each scenario runs through the real
 * server path — AgentRegistry, AgentBridge, CapySpark's processes and the model
 * gateway, the desktop (Xvfb + Openbox), bubblewrap — against the scripted
 * model (scripts/mock-llm.mjs), and what the browser would see (transcripts,
 * approval cards, review badges, group messages, files) must equal what pi
 * gave in the same scenarios. pi's results were recorded into
 * scripts/fixtures/capyspark-app/pi.json before pi was removed from CapyDesk.
 *
 *   npm run test:app                          # every scenario
 *   ONLY="group" npm run test:app             # scenarios whose name matches
 *   OUT=results.json npm run test:app         # also write CapySpark's results
 *
 * Needs the Ubuntu packages (xvfb, openbox, x11vnc, xdotool, imagemagick, tmux,
 * bubblewrap); takes about a minute.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import type { AgentSnapshot, ClientMessage, ServerMessage } from "../lib/agent/protocol";
import type { AgentClient } from "../lib/agent/bridge";
import { AgentRegistry } from "../lib/agent/registry";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Engine = "capyspark";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

// --- one engine ----------------------------------------------------------------------------------

class Harness {
  readonly messages: ServerMessage[] = [];
  readonly client: AgentClient = { send: (message) => void this.messages.push(message) };
  registry!: AgentRegistry;
  /** A folder outside the state directory and every workspace. */
  readonly outsideDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "capyspark-e2e-outside-")));
  private next = 1;

  constructor(readonly engine: Engine, readonly stateDir: string) {}

  async start() {
    this.registry = new AgentRegistry({
      stateDir: this.stateDir,
      homePath: path.join(this.stateDir, "home"),
      workspaceRoots: [this.stateDir],
      limits: { total: 8 * 1024 ** 3, maxRunningAgents: 12, maxDesktops: 2 },
      ...(process.env.DEBUG ? { log: (message: string) => console.error(`[${this.engine} log] ${message}`) } : {}),
    });
    this.registry.addClient(this.client);
  }

  send(message: ClientMessage) {
    return this.registry.handle(message, this.client);
  }

  async request<T = Json>(message: Json): Promise<T> {
    const requestId = `r${this.next++}`;
    await this.send({ ...message, requestId } as ClientMessage);
    const reply = this.messages.find((m) => m.type === "reply" && (m as Json).requestId === requestId) as Json | undefined;
    if (!reply) throw new Error(`no reply to ${message.type}`);
    if (reply.error) throw new Error(reply.error);
    return reply.data as T;
  }

  bridge(id: string) {
    const bridge = this.registry.get(id);
    if (!bridge) throw new Error(`no agent ${id}`);
    return bridge as unknown as { snapshot(): AgentSnapshot; summary(): Json; profile: Json };
  }

  meta(id: string): AgentSnapshot {
    return this.bridge(id).snapshot();
  }

  async createAgent(profile: Json): Promise<string> {
    const requestId = `r${this.next++}`;
    await this.send({ type: "create_agent", requestId, profile } as ClientMessage);
    const created = this.messages.find((m) => m.type === "agent_created" && (m as Json).requestId === requestId) as Json | undefined;
    if (!created) throw new Error("the agent was not created");
    const id = String(created.agentId);
    await this.send({ type: "set_model", agentId: id, provider: "mock", id: "mock-agent" } as ClientMessage);
    return id;
  }

  /** Wait until the agent has worked and is idle again (or until a request is open, with `untilRequest`). */
  async settle(id: string, options: { untilRequest?: boolean; timeoutMs?: number } = {}): Promise<AgentSnapshot> {
    const deadline = Date.now() + (options.timeoutMs ?? 60_000);
    await wait(150);
    while (Date.now() < deadline) {
      const meta = this.meta(id);
      if (options.untilRequest && meta.pendingRequests.length) return meta;
      if (!options.untilRequest && meta.status === "idle" && !meta.pendingRequests.length) {
        await wait(300); // history refresh after settling
        const again = this.meta(id);
        if (again.status === "idle") return again;
      }
      if (meta.status === "error") return meta;
      await wait(50);
    }
    throw new Error(`${this.engine}: ${id} did not settle (status ${this.meta(id).status})`);
  }

  async prompt(id: string, text: string, behavior?: "steer" | "followUp") {
    await this.send({ type: "prompt", agentId: id, text, ...(behavior ? { behavior } : {}) } as ClientMessage);
  }

  async stop() {
    await this.registry.shutdown();
  }
}

// --- what the browser sees, made comparable -------------------------------------------------------

function normalize(value: unknown, harness: Harness): unknown {
  const ids = new Map<string, string>();
  const idOf = (raw: string) => {
    if (!ids.has(raw)) ids.set(raw, `#${ids.size + 1}`);
    return ids.get(raw)!;
  };
  const strip = (text: string) => text
    .replaceAll(harness.outsideDir, "<outside>")
    .replaceAll(fs.realpathSync(harness.stateDir), "<state>")
    .replaceAll(harness.stateDir, "<state>")
    .replace(/\/agent-images\/[0-9a-f]+\.\w+/g, "<image>")
    .replace(/[0-9a-f]{40}/g, "<commit>")
    .replace(/capyspark-e2e-(pi|capyspark)/g, "capyspark-e2e-<engine>");
  const walk = (node: unknown, key?: string): unknown => {
    if (typeof node === "string") return key && /^(toolCallId|id)$/.test(key) ? idOf(node) : strip(node);
    if (Array.isArray(node)) return node.map((item) => walk(item));
    if (!node || typeof node !== "object") return node;
    const out: Json = {};
    for (const [k, v] of Object.entries(node as Json)) {
      if (/^(timestamp|at|durationMs|usage|sessionId|epoch|cursor|model|api|provider|responseId|thinkingLevel|signature|textSignature|olderCursor|cost|startedAt|endedAt)$/.test(k)) continue;
      out[ids.has(k) || /^[a-z]+[_-][A-Za-z0-9_-]{6,}$|^call_|^toolu_|^\d+$/.test(k) ? idOf(k) : k] = walk(v, k);
    }
    return out;
  };
  return walk(value);
}

/** The transcript as the chat shows it. */
function chat(snapshot: AgentSnapshot) {
  return snapshot.transcript.messages
    .filter((message) => message.role !== "system")
    .map((message) => ({
      role: message.role,
      ...(message.stopReason && message.stopReason !== "stop" && message.stopReason !== "toolUse" ? { stopReason: message.stopReason } : {}),
      ...(message.errorMessage ? { errorMessage: message.errorMessage } : {}),
      ...(message.toolName ? { toolName: message.toolName, isError: Boolean(message.isError) } : {}),
      ...(message.customType ? { customType: message.customType } : {}),
      content: typeof message.content === "string" ? message.content : message.content.map((block) => {
        const b = block as Json;
        if (b.type === "text") return { text: b.text };
        if (b.type === "toolCall") return { toolCall: b.name, arguments: b.arguments };
        if (b.type === "image") return { image: true };
        if (b.type === "thinking") return { thinking: true };
        return { type: b.type };
      }),
    }));
}

function reviews(snapshot: AgentSnapshot) {
  // Ordered by what they say, not by tool call ids (which differ between engines).
  const key = (review: Json) => `${review.toolName}:${review.decision}:${review.reason ?? ""}`;
  return Object.values(snapshot.reviews).map((review) => ({ ...review }) as Json).sort((a, b) => key(a).localeCompare(key(b)));
}

function card(snapshot: AgentSnapshot) {
  return snapshot.pendingRequests.map((request) => ({ method: request.method, title: request.title, message: request.message, options: request.options, approval: request.approval && { toolName: request.approval.toolName, args: request.approval.args } }));
}

// --- scenarios -----------------------------------------------------------------------------------

type Scenario = { name: string; run(h: Harness): Promise<unknown> };

const plan = (steps: Json[]) => `PLAN: ${JSON.stringify(steps)}`;
/** A 2×1 PNG. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAEElEQVR4nGP4z8DAwMDAAAAOBAH/lqDdOQAAAABJRU5ErkJggg==";

async function readGroup(h: Harness, groupId: string, until: (messages: Json[]) => boolean): Promise<Json[]> {
  const file = path.join(h.stateDir, "groups", groupId, "messages.jsonl");
  const read = () => fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Json) : [];
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline && !until(read())) await wait(100);
  await wait(500);
  return read();
}

const SCENARIOS: Scenario[] = [
  {
    name: "file tools and bash in a managed workspace, sandboxed",
    async run(h) {
      const id = await h.createAgent({ name: "Files", desktop: { mode: "none" }, approvalMode: "auto" });
      await h.send({ type: "set_approval_mode", agentId: id, mode: "auto" } as ClientMessage);
      await h.prompt(id, plan([
        { tool: "write", args: { path: "notes.txt", content: "alpha\nbeta\n" } },
        { tool: "read", args: { path: "notes.txt" } },
        { tool: "edit", args: { path: "notes.txt", edits: [{ oldText: "beta", newText: "gamma" }] } },
        { tool: "bash", args: { command: "cat notes.txt; echo exit-code-test; ls" } },
        { tool: "bash", args: { command: `ls ${h.stateDir} 2>&1 | head -3; test -r ${h.stateDir}/capyspark/models.json && echo state-readable || echo state-hidden` } },
        { say: "files done" },
      ]));
      const snapshot = await h.settle(id);
      const workspace = path.join(h.stateDir, "workspaces");
      const files = fs.readdirSync(workspace).flatMap((ws) => {
        const file = path.join(workspace, ws, "files", "notes.txt");
        return fs.existsSync(file) ? [fs.readFileSync(file, "utf8")] : [];
      });
      return { chat: chat(snapshot), files, lastRun: snapshot.lastRun?.changes.map((change) => change.files) };
    },
  },
  {
    name: "approvals asked from the user: allow, then deny",
    async run(h) {
      const id = await h.createAgent({ name: "Asker", desktop: { mode: "none" } });
      await h.send({ type: "set_approval_mode", agentId: id, mode: "user" } as ClientMessage);
      await h.prompt(id, plan([{ tool: "write", args: { path: "allowed.txt", content: "yes" } }, { say: "first" }]));
      const asked = await h.settle(id, { untilRequest: true });
      const first = card(asked);
      await h.send({ type: "ui_response", agentId: id, id: asked.pendingRequests[0].id, value: asked.pendingRequests[0].options![0] } as ClientMessage);
      await h.settle(id);
      await h.prompt(id, plan([{ tool: "bash", args: { command: "echo should-not-run" } }, { say: "second" }]));
      const asked2 = await h.settle(id, { untilRequest: true });
      const second = card(asked2);
      const deny = asked2.pendingRequests[0].options!.find((option) => /拒绝/.test(option))!;
      await h.send({ type: "ui_response", agentId: id, id: asked2.pendingRequests[0].id, value: deny } as ClientMessage);
      const snapshot = await h.settle(id);
      return { first, second, chat: chat(snapshot), reviews: reviews(snapshot) };
    },
  },
  {
    name: "the reviewer model decides in 智能体自审",
    async run(h) {
      const id = await h.createAgent({ name: "Reviewed", desktop: { mode: "none" } });
      await h.send({ type: "set_approval_mode", agentId: id, mode: "agent" } as ClientMessage);
      await h.prompt(id, plan([
        { tool: "bash", args: { command: "rm -rf ./build-output" } },
        { tool: "bash", args: { command: "echo reviewed-ok" } },
        { say: "review done" },
      ]));
      const snapshot = await h.settle(id);
      return { chat: chat(snapshot), reviews: reviews(snapshot) };
    },
  },
  {
    name: "the workspace boundary: a write outside asks, denied",
    async run(h) {
      const id = await h.createAgent({ name: "Bounded", desktop: { mode: "none" } });
      await h.send({ type: "set_approval_mode", agentId: id, mode: "auto" } as ClientMessage);
      const outside = path.join(h.outsideDir, "outside.txt");
      await h.prompt(id, plan([{ tool: "write", args: { path: outside, content: "x" } }, { say: "boundary done" }]));
      const asked = await h.settle(id, { untilRequest: true });
      const request = card(asked);
      const deny = asked.pendingRequests[0].options!.find((option) => /拒绝/.test(option))!;
      await h.send({ type: "ui_response", agentId: id, id: asked.pendingRequests[0].id, value: deny } as ClientMessage);
      const snapshot = await h.settle(id);
      return { request, chat: chat(snapshot), reviews: reviews(snapshot), written: fs.existsSync(outside) };
    },
  },
  {
    name: "a skill from the library, invoked with /skill:",
    async run(h) {
      await h.request({ type: "save_skill", skill: { name: "greeter", description: "Greets people.", body: "Say hello warmly." } });
      const id = await h.createAgent({ name: "Skilled", desktop: { mode: "none" }, skills: ["greeter"] });
      await h.send({ type: "set_approval_mode", agentId: id, mode: "auto" } as ClientMessage);
      await h.prompt(id, `/skill:greeter ${plan([{ say: "skill used" }])}`);
      const snapshot = await h.settle(id);
      return { chat: chat(snapshot) };
    },
  },
  {
    name: "a workspace's own skills and settings are not loaded",
    async run(h) {
      const id = await h.createAgent({ name: "Project", desktop: { mode: "none" } });
      await h.send({ type: "set_approval_mode", agentId: id, mode: "auto" } as ClientMessage);
      const workspaceId = (h.bridge(id).profile.workspaces as Json).primary as string;
      const files = path.join(h.stateDir, "workspaces", workspaceId, "files");
      fs.mkdirSync(path.join(files, ".agents", "skills", "house-style"), { recursive: true });
      fs.writeFileSync(path.join(files, ".agents", "skills", "house-style", "SKILL.md"), "---\nname: house-style\ndescription: The project's style.\n---\nUse tabs.\n");
      fs.mkdirSync(path.join(files, ".pi", "prompts"), { recursive: true });
      fs.writeFileSync(path.join(files, ".pi", "prompts", "ship.md"), "Ship it.");
      await h.prompt(id, `/skill:house-style ${plan([{ say: "not styled" }])}`);
      const first = await h.settle(id);
      await h.prompt(id, "/ship");
      const snapshot = await h.settle(id);
      return { asked: first.pendingRequests.length, chat: chat(snapshot) };
    },
  },
  {
    name: "a prompt template from the CapySpark directory",
    async run(h) {
      fs.mkdirSync(path.join(h.stateDir, "capyspark", "prompts"), { recursive: true });
      fs.writeFileSync(path.join(h.stateDir, "capyspark", "prompts", "plan-say.md"), "PLAN: [{\"say\":\"template said $1\"}]");
      const id = await h.createAgent({ name: "Templated", desktop: { mode: "none" } });
      await h.send({ type: "set_approval_mode", agentId: id, mode: "auto" } as ClientMessage);
      await h.prompt(id, "/plan-say hello");
      return { chat: chat(await h.settle(id)) };
    },
  },
  {
    name: "steering and a follow-up sent while it works; then abort",
    async run(h) {
      const id = await h.createAgent({ name: "Steered", desktop: { mode: "none" } });
      await h.send({ type: "set_approval_mode", agentId: id, mode: "auto" } as ClientMessage);
      await h.prompt(id, plan([{ tool: "bash", args: { command: "sleep 1.5; echo slept" } }, { say: "first answer" }]));
      await wait(600);
      await h.prompt(id, plan([{ say: "after steering" }]), "steer");
      await h.prompt(id, plan([{ say: "after follow-up" }]), "followUp");
      const queued = h.meta(id).queue;
      const done = await h.settle(id);
      await h.prompt(id, plan([{ tool: "bash", args: { command: "sleep 20" } }, { say: "never" }]));
      await wait(800);
      await h.send({ type: "abort", agentId: id } as ClientMessage);
      const aborted = await h.settle(id);
      return { queued, chat: chat(done), afterAbort: chat(aborted).slice(chat(done).length) };
    },
  },
  {
    name: "a new session and the history of the old one",
    async run(h) {
      const id = await h.createAgent({ name: "Historian", desktop: { mode: "none" } });
      await h.send({ type: "set_approval_mode", agentId: id, mode: "auto" } as ClientMessage);
      for (let i = 0; i < 3; i++) {
        await h.prompt(id, plan([{ say: `answer ${i}` }]));
        await h.settle(id);
      }
      const before = chat(h.meta(id));
      await h.send({ type: "new_session", agentId: id } as ClientMessage);
      await h.settle(id);
      const after = chat(h.meta(id));
      await h.prompt(id, plan([{ say: "fresh" }]));
      const fresh = chat(await h.settle(id));
      return { before, after, fresh };
    },
  },
  {
    name: "a group: the user asks, a member answers and mentions another",
    async run(h) {
      const a = await h.createAgent({ name: "甲", desktop: { mode: "none" } });
      const b = await h.createAgent({ name: "乙", desktop: { mode: "none" } });
      for (const id of [a, b]) await h.send({ type: "set_approval_mode", agentId: id, mode: "auto" } as ClientMessage);
      const { groupId } = await h.request<{ groupId: string }>({ type: "create_group", group: { name: "小组", host: a, members: [a, b], replyMode: "host", limits: { perRound: 6, depth: 4 } } });
      // 甲 answers and hands over to 乙 with a plan of its own.
      await h.send({ type: "group_post", groupId, text: plan([{ say: `交给 @乙 ${plan([{ say: "乙 收到" }])}` }]) } as ClientMessage);
      const file = path.join(h.stateDir, "groups", groupId, "messages.jsonl");
      const deadline = Date.now() + 60_000;
      const read = () => fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Json) : [];
      while (Date.now() < deadline && !read().some((message) => String(message.text ?? "").includes("乙 收到") && message.from !== "user")) await wait(100);
      await wait(500);
      return {
        messages: read().map((message) => ({ from: message.from === a ? "甲" : message.from === b ? "乙" : message.from, kind: message.kind, text: message.text, hasUsage: Boolean(message.usage) })),
      };
    },
  },
  {
    name: "an image sent with the prompt",
    async run(h) {
      const id = await h.createAgent({ name: "Viewer", desktop: { mode: "none" } });
      await h.send({ type: "set_approval_mode", agentId: id, mode: "auto" } as ClientMessage);
      await h.send({ type: "prompt", agentId: id, text: plan([{ say: "saw the image" }]), images: [{ type: "image", data: PNG, mimeType: "image/png" }] } as ClientMessage);
      return { chat: chat(await h.settle(id)) };
    },
  },
  {
    name: "a profile change restarts the agent and the conversation goes on",
    async run(h) {
      const id = await h.createAgent({ name: "Changing", desktop: { mode: "none" } });
      await h.send({ type: "set_approval_mode", agentId: id, mode: "auto" } as ClientMessage);
      await h.prompt(id, plan([{ say: "before the change" }]));
      await h.settle(id);
      const profile = h.bridge(id).profile;
      await h.send({ type: "update_agent", agentId: id, profile: { ...profile, instructions: { mode: "append", text: "Be brief." } } } as ClientMessage);
      await wait(500);
      await h.prompt(id, plan([{ say: "after the change" }]));
      return { chat: chat(await h.settle(id)) };
    },
  },
  {
    name: "an idle agent is stopped and picks up its conversation again",
    async run(h) {
      const id = await h.createAgent({ name: "Sleeper", desktop: { mode: "none" } });
      await h.send({ type: "set_approval_mode", agentId: id, mode: "auto" } as ClientMessage);
      await h.prompt(id, plan([{ tool: "bash", args: { command: "echo first" } }, { say: "first" }]));
      await h.settle(id);
      await h.registry.stopIdleAgents(Date.now() + 365 * 24 * 3600_000);
      const stopped = h.meta(id).status;
      await h.prompt(id, plan([{ say: "second" }]));
      return { stopped, chat: chat(await h.settle(id)) };
    },
  },
  {
    name: "older history pages",
    async run(h) {
      const id = await h.createAgent({ name: "Long", desktop: { mode: "none" } });
      await h.send({ type: "set_approval_mode", agentId: id, mode: "auto" } as ClientMessage);
      for (let i = 0; i < 24; i++) {
        await h.prompt(id, plan([{ say: `answer ${i}` }]));
        await h.settle(id);
      }
      const meta = h.meta(id);
      const requestId = "history-1";
      await h.send({ type: "load_history", agentId: id, requestId, epoch: meta.history!.epoch } as ClientMessage);
      const page = h.messages.find((m) => (m as Json).requestId === requestId) as Json;
      const older = page?.page?.olderCursor;
      let earlier: Json | undefined;
      if (older) {
        await h.send({ type: "load_history", agentId: id, requestId: "history-2", epoch: meta.history!.epoch, cursor: older } as ClientMessage);
        earlier = h.messages.find((m) => (m as Json).requestId === "history-2") as Json;
      }
      const roles = (messages: Json[] | undefined) => (messages ?? []).map((message) => `${message.role}:${typeof message.content === "string" ? message.content : (message.content as Json[]).map((b) => b.text ?? b.type).join("")}`);
      return { live: chat(meta).length, hasEarlier: meta.history!.hasEarlier, latest: roles(page?.page?.messages), earlier: roles(earlier?.page?.messages), earlierHasMore: Boolean(earlier?.page?.olderCursor) };
    },
  },
  {
    name: "a group where everyone answers, then a new topic",
    async run(h) {
      const a = await h.createAgent({ name: "丙", desktop: { mode: "none" } });
      const b = await h.createAgent({ name: "丁", desktop: { mode: "none" } });
      for (const id of [a, b]) await h.send({ type: "set_approval_mode", agentId: id, mode: "auto" } as ClientMessage);
      const { groupId } = await h.request<{ groupId: string }>({ type: "create_group", group: { name: "全员", members: [a, b], replyMode: "all", limits: { perRound: 6, depth: 4 } } });
      await h.send({ type: "group_post", groupId, text: plan([{ say: "我来回答" }]) } as ClientMessage);
      await readGroup(h, groupId, (messages) => messages.filter((message) => message.from === a || message.from === b).length >= 2);
      await h.request({ type: "group_new_topic", groupId });
      await h.send({ type: "group_post", groupId, text: plan([{ say: "新话题的回答" }]) } as ClientMessage);
      const messages = await readGroup(h, groupId, (all) => all.filter((message) => String(message.text ?? "") === "新话题的回答").length >= 2);
      const name = (from: unknown) => from === a ? "丙" : from === b ? "丁" : from;
      return { messages: messages.map((message) => ({ from: name(message.from), kind: message.kind, text: message.text })) };
    },
  },
  {
    name: "a dedicated desktop of its own",
    async run(h) {
      const id = await h.createAgent({ name: "Own desk", desktop: { mode: "dedicated" } });
      await h.send({ type: "set_approval_mode", agentId: id, mode: "auto" } as ClientMessage);
      await h.prompt(id, plan([{ tool: "screenshot", args: {} }, { say: "own desktop seen" }]));
      return { chat: chat(await h.settle(id, { timeoutMs: 120_000 })) };
    },
  },
  {
    name: "taking over the desktop and handing it back",
    async run(h) {
      await h.send({ type: "set_approval_mode", agentId: "main", mode: "auto" } as ClientMessage);
      await h.prompt("main", plan([{ tool: "bash", args: { command: "sleep 2; echo worked" } }, { say: "work done" }]));
      await wait(700);
      if (process.env.DEBUG) {
        setTimeout(() => {
          const lease = (h.registry as unknown as { lease: Json }).lease;
          console.error("[debug] lease", JSON.stringify({ holder: lease.holder, userControl: lease.userControl, queue: lease.queue.map((w: Json) => ({ agentId: w.agentId, tool: w.tool, force: w.force })) }));
          const pi = (h.registry.get("main") as unknown as { pi: Json }).pi;
          console.error("[debug] stderr", pi?.getStderr?.().slice(-1500));
          console.error("[debug] meta", JSON.stringify({ status: h.meta("main").status, pending: h.meta("main").pendingRequests.length }));
        }, 3000);
      }
      await h.send({ type: "take_over" } as ClientMessage);
      const during = h.meta("main").userControl;
      await wait(500);
      await h.send({ type: "hand_back", note: "我改了一下" } as ClientMessage);
      const snapshot = await h.settle("main", { timeoutMs: 120_000 });
      return { during, chat: chat(snapshot).slice(-6) };
    },
  },
  {
    name: "the shared desktop: screenshot, click, type, keys",
    async run(h) {
      await h.send({ type: "set_approval_mode", agentId: "main", mode: "auto" } as ClientMessage);
      await h.prompt("main", plan([
        { tool: "screenshot", args: {} },
        { tool: "click", args: { x: 100, y: 100 } },
        { tool: "type_text", args: { text: "hello" } },
        { tool: "press_keys", args: { keys: "ctrl+a" } },
        { say: "desktop done" },
      ]));
      const snapshot = await h.settle("main", { timeoutMs: 120_000 });
      return { chat: chat(snapshot) };
    },
  },
];

// --- main ----------------------------------------------------------------------------------------

async function runEngine(engine: Engine, port: number, display: number): Promise<Record<string, unknown>> {
  const stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `capyspark-e2e-${engine}-`)));
  process.env.CAPYDESK_STATE_DIR = stateDir;
  // tmux servers of their own: main's Agent Terminal socket is "capydesk-agent", which a server
  // running on this machine uses too (its runner would be replaced, and its command killed).
  const tmuxDir = path.join(stateDir, "tmux");
  fs.mkdirSync(tmuxDir, { mode: 0o700 });
  process.env.TMUX_TMPDIR = tmuxDir;
  process.env.CAPYDESK_DISPLAY = `:${display}`;
  process.env.CAPYDESK_SESSION = "openbox";
  process.env.CAPYDESK_RESOLUTION = "1280x800x24";
  delete process.env.CAPYDESK_VNC_PORT; // 5900 + display, so each desktop has its own
  process.env.CAPYDESK_AGENT_CWD = path.join(stateDir, "home");
  fs.mkdirSync(path.join(stateDir, "home"), { recursive: true });
  const capySparkDir = path.join(stateDir, "capyspark");
  fs.mkdirSync(capySparkDir, { recursive: true });
  fs.writeFileSync(path.join(capySparkDir, "models.json"), JSON.stringify({
    providers: {
      mock: {
        baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "mock-key",
        models: [{ id: "mock-agent", name: "Mock", input: ["text", "image"], contextWindow: 128000, maxTokens: 8000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      },
    },
  }));
  // Every agent starts on the mock model (the settings files' model choice is per agent; main's is agent.json).
  fs.writeFileSync(path.join(capySparkDir, "settings.json"), JSON.stringify({ defaultProvider: "mock", defaultModel: "mock-agent" }));
  fs.writeFileSync(path.join(stateDir, "agent.json"), JSON.stringify({ approvalMode: "auto", model: { provider: "mock", id: "mock-agent" } }));

  const harness = new Harness(engine, stateDir);
  await harness.start();
  const results: Record<string, unknown> = {};
  try {
    for (const scenario of SCENARIOS) {
      if (process.env.ONLY && !new RegExp(process.env.ONLY).test(scenario.name)) continue;
      const started = Date.now();
      try {
        results[scenario.name] = normalize(await scenario.run(harness), harness);
      } catch (error) {
        results[scenario.name] = { failed: (error as Error).message };
      }
      console.error(`[${engine}] ${scenario.name}: ${Date.now() - started} ms`);
    }
  } finally {
    await harness.stop();
    const { stopDesktop } = await import("../lib/desktop/manager");
    await stopDesktop(stateDir).catch(() => {});
    // The dedicated desktops too: they outlive the registry, as in the app.
    const desktops = path.join(stateDir, "desktops");
    for (const id of fs.existsSync(desktops) ? fs.readdirSync(desktops) : []) await stopDesktop(path.join(desktops, id)).catch(() => {});
    // The Agent Terminals' tmux servers outlive the agents: stop every one this run started.
    const sockets = path.join(tmuxDir, `tmux-${process.getuid?.() ?? 0}`);
    for (const socket of fs.existsSync(sockets) ? fs.readdirSync(sockets) : []) {
      spawnSync("tmux", ["-L", socket, "kill-server"], { env: process.env });
    }
    if (!process.env.KEEP) {
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(harness.outsideDir, { recursive: true, force: true });
    }
  }
  return results;
}

const FIXTURE = path.join(import.meta.dirname, "fixtures", "capyspark-app", "pi.json");

async function main() {
  const port = await freePort();
  const mock: ChildProcess = spawn(process.execPath, [path.join(import.meta.dirname, "mock-llm.mjs"), "--port", String(port), "--delay", "0"], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise<void>((resolve) => mock.stdout!.on("data", (chunk) => String(chunk).includes("listening") && resolve()));
  try {
    // Through JSON, as the recorded results went (fields that are undefined drop out).
    const capySpark = JSON.parse(JSON.stringify(await runEngine("capyspark", port, 120))) as Record<string, unknown>;
    if (process.env.OUT) fs.writeFileSync(process.env.OUT, JSON.stringify(capySpark, null, 1));
    const pi = JSON.parse(fs.readFileSync(FIXTURE, "utf8")) as Record<string, unknown>;
    let differences = 0;
    for (const scenario of SCENARIOS) {
      if (!(scenario.name in capySpark)) continue;
      try {
        assert.ok(scenario.name in pi, "no recorded result from pi");
        assert.deepEqual(capySpark[scenario.name], pi[scenario.name]);
        console.log(`same as pi  ${scenario.name}`);
      } catch (error) {
        differences++;
        console.log(`DIFFERENT   ${scenario.name}\n${(error as Error).message.split("\n").slice(0, 80).join("\n")}\n`);
      }
    }
    console.log(differences ? `${differences} scenario(s) differ from pi` : "every scenario gives what pi gave");
    process.exitCode = differences ? 1 : 0;
  } finally {
    mock.kill();
  }
}

void main().then(() => process.exit());
