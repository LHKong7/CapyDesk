import assert from "node:assert/strict";
import { createHash, randomBytes, webcrypto } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import type { AgentProcess } from "../lib/agent/agent-process";
import { parseClientMessage } from "../lib/agent/agent-ws";
import { AgentBridge } from "../lib/agent/bridge";
import type { HostReply, HostRequestRecord } from "../lib/agent/capyspark-protocol";
import type { AgentMeta } from "../lib/agent/protocol";
import { sudoPayload, type SudoChallenge } from "../lib/agent/sudo-shared";
import { serveSudo } from "./capydesk-sudo.mjs";

interface BridgeInternals {
  agentProcess: AgentProcess | null;
  meta: AgentMeta;
  onHostRequest(request: HostRequestRecord): void;
  onAgentEvent(event: Record<string, unknown>): void;
  startAgent(): Promise<AgentProcess>;
}

function fakeWorker() {
  const replies: { id: string; reply: HostReply }[] = [];
  const commands: Record<string, unknown>[] = [];
  let alive = true;
  const process = {
    get alive() { return alive; },
    respondHost(id: string, reply: HostReply) { replies.push({ id, reply }); },
    async send(command: Record<string, unknown>) { commands.push(command); return {}; },
    async stop() { alive = false; },
  } as AgentProcess;
  return { process, replies, commands };
}

async function device() {
  const algorithm = { name: "ECDSA", namedCurve: "P-256" };
  const keys = await webcrypto.subtle.generateKey(algorithm, false, ["sign", "verify"]);
  const publicKey = Buffer.from(await webcrypto.subtle.exportKey("spki", keys.publicKey)).toString("base64");
  return {
    publicKey,
    async sign(payload: string) {
      const bytes = await webcrypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, Buffer.from(payload));
      return Buffer.from(bytes).toString("base64");
    },
  };
}

const command = 'printf "cwd=%s\\n" "$PWD"';
const reason = "确认服务器端工作目录";
const cases = { timeout: 12_000, skip: process.geteuid?.() === 0 && "run with an unprivileged account" };

async function until<T>(read: () => T | undefined, description: string): Promise<T> {
  const deadline = Date.now() + 3000;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}.`);
    await delay(5);
  }
}

async function setup(t: TestContext, { socketInstalled = true } = {}) {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "cds-"));
  const socketPath = path.join(stateDir, "s");
  const enrolled = await device();
  const hostId = randomBytes(16).toString("hex");
  const sockets = new Set<Socket>();
  const logs: string[] = [];
  let connections = 0;
  const server = createServer((socket) => {
    connections++;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    serveSudo(socket, { hostId, publicKey: enrolled.publicKey }, (line: string) => { logs.push(line); });
  });
  if (socketInstalled) {
    server.listen(socketPath);
    await once(server, "listening");
  }
  const bridge = new AgentBridge({ stateDir, sudoSocket: socketPath, profile: { id: "test", name: "Test", sudo: true, desktop: { mode: "none" } } });
  const internal = bridge as unknown as BridgeInternals;
  const worker = fakeWorker();
  internal.agentProcess = worker.process;
  internal.meta = { ...internal.meta, status: "running", approvalMode: "auto" };
  t.after(async () => {
    await bridge.shutdown();
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(stateDir, { recursive: true, force: true });
  });

  function propose(id = "h1", script = command) {
    internal.onHostRequest({ id, request: { kind: "sudo", toolCallId: `tool-${id}`, command: script, reason } });
  }
  async function card() {
    const card = await until(() => bridge.snapshot().pendingRequests[0], "the sudo approval card");
    const challenge = card.approval?.sudo;
    assert.ok(challenge);
    return { card, challenge };
  }
  async function answer(id: string, value: string, sudoSignature?: string) {
    const message = parseClientMessage(JSON.stringify({ type: "ui_response", id, value, sudoSignature }));
    assert.equal(message?.type, "ui_response");
    await bridge.handle(message);
  }

  return { socketPath, hostId, enrolled, logs, sockets, connections: () => connections, bridge, internal, worker, propose, card, answer };
}

test("a signed one-time card dispatches exactly the command shown by the bridge", cases, async (t) => {
  const h = await setup(t);
  h.propose();
  const { card, challenge } = await h.card();
  assert.deepEqual(card.options, ["仅允许这一次", "拒绝"]);
  assert.equal(card.approval?.toolCallId, "tool-h1");
  assert.equal(challenge.agentId, "test");
  assert.equal(challenge.hostId, h.hostId);
  assert.equal(challenge.command, command);
  assert.equal(challenge.reason, reason);
  assert.deepEqual(h.worker.replies, []);

  const signature = await h.enrolled.sign(sudoPayload(challenge));
  await h.answer(card.id, "仅允许这一次", signature);
  const reply = await until(() => h.worker.replies[0], "the helper output");
  assert.deepEqual(reply, { id: "h1", reply: { sudo: { approved: true, exitCode: 0, output: "cwd=/\n" } } });
  await h.answer(card.id, "仅允许这一次", signature);
  assert.equal(h.worker.replies.length, 1);
  assert.equal(h.connections(), 1);
  assert.deepEqual(h.bridge.snapshot().pendingRequests, []);
  const audit = h.logs.filter((line) => line.startsWith("sudo approved"));
  assert.deepEqual(audit, [`sudo approved request=${challenge.id} agent=test sha256=${createHash("sha256").update(command).digest("hex")}`]);
});

test("a signed multiline command returns its nonzero status and the last 50 KiB of output", cases, async (t) => {
  const h = await setup(t);
  const limit = 50 * 1024;
  const tail = "last line\n";
  const script = [
    "printf 'discarded head\\n'",
    `printf '%${limit}s' ''`,
    "printf 'last line\\n'",
    "exit 23",
  ].join("\n");
  h.propose("h1", script);
  const { card, challenge } = await h.card();
  assert.equal(challenge.command, script);
  await h.answer(card.id, "仅允许这一次", await h.enrolled.sign(sudoPayload(challenge)));

  const { reply } = await until(() => h.worker.replies[0], "the bounded helper output");
  assert.ok("sudo" in reply);
  assert.equal(reply.sudo.approved, true);
  assert.equal(reply.sudo.exitCode, 23);
  const notice = "（仅保留最后 50 KiB 输出）\n";
  assert.ok(reply.sudo.output.startsWith(notice));
  const retained = reply.sudo.output.slice(notice.length);
  assert.equal(Buffer.byteLength(retained), limit);
  assert.equal(retained, " ".repeat(limit - Buffer.byteLength(tail)) + tail);
});

test("an uninstalled sudo socket fails closed without creating a card", cases, async (t) => {
  const h = await setup(t, { socketInstalled: false });
  h.propose();
  const { id, reply } = await until(() => h.worker.replies[0], "the missing helper failure");
  assert.equal(id, "h1");
  assert.ok("sudo" in reply);
  assert.equal(reply.sudo.approved, false);
  assert.equal(reply.sudo.exitCode, null);
  assert.match(reply.sudo.output, /无法连接 sudo 授权服务/);
  assert.deepEqual(h.bridge.snapshot().pendingRequests, []);
  assert.deepEqual(h.worker.commands, []);
});

test("invalid or misleading command text never reaches the signing card or helper", cases, async (t) => {
  const h = await setup(t);
  const invalid = ["", " ".repeat(4), "x".repeat(32769), "printf \u202etext", "printf \x1b[2K", "printf hidden\rtext", "printf \ud800"];
  for (const [index, script] of invalid.entries()) {
    h.propose(String(index), script);
    const { reply } = await until(() => h.worker.replies[index], "rejection of invalid input");
    assert.ok("sudo" in reply && reply.sudo.approved === false);
  }
  assert.equal(h.connections(), 0);
  assert.deepEqual(h.bridge.snapshot().pendingRequests, []);
});

test("the agent list never offers a truncated sudo script for signing", cases, async (t) => {
  const h = await setup(t);
  const script = "# " + "x".repeat(5000) + "\n" + command;
  h.propose("h1", script);
  const { card, challenge } = await h.card();
  assert.equal(challenge.command, script);
  const summary = h.bridge.summary().requests[0].approval;
  assert.equal(summary?.truncated, true);
  assert.equal(summary?.sudo, undefined);
  await h.answer(card.id, "拒绝");
});

test("disconnect after signing reports an unknown outcome and does not retry", cases, async (t) => {
  const h = await setup(t);
  h.propose("h1", "sleep 5");
  const { card, challenge } = await h.card();
  await h.answer(card.id, "仅允许这一次", await h.enrolled.sign(sudoPayload(challenge)));
  await until(() => h.logs.find((line) => line.startsWith("sudo approved")), "command acceptance");
  for (const socket of h.sockets) socket.destroy();
  const { reply } = await until(() => h.worker.replies[0], "the socket closing after approval");
  assert.ok("sudo" in reply);
  assert.equal(reply.sudo.approved, null);
  assert.match(reply.sudo.output, /结果未知/);
  await until(() => h.logs.find((line) => line.startsWith("sudo finished")), "the running process to stop");
  assert.equal(h.connections(), 1);
  assert.equal(h.worker.replies.length, 1);
});

test("a declined card, an unsigned approval and a forged signature never execute", cases, async (t) => {
  const h = await setup(t);
  h.propose();
  let { card } = await h.card();
  await h.answer(card.id, "拒绝");
  const declined = await until(() => h.worker.replies[0], "the denied result");
  assert.deepEqual(declined.reply, { sudo: { approved: false, exitCode: null, output: "用户拒绝了本次 sudo 请求。" } });

  h.propose("h2");
  ({ card } = await h.card());
  await h.answer(card.id, "仅允许这一次");
  const unsigned = await until(() => h.worker.replies[1], "the unsigned result");
  assert.deepEqual(unsigned.reply, declined.reply);

  h.propose("h3");
  const forged = await h.card();
  const other = await device();
  await h.answer(forged.card.id, "仅允许这一次", await other.sign(sudoPayload(forged.challenge)));
  const denied = await until(() => h.worker.replies[2], "the verifier's rejection");
  assert.ok("sudo" in denied.reply);
  assert.equal(denied.reply.sudo.approved, false);
  assert.match(denied.reply.sudo.output, /签名无效/);
  assert.ok(!h.logs.some((line) => line.startsWith("sudo approved")));
  assert.deepEqual(h.bridge.snapshot().pendingRequests, []);
});

test("worker withdrawal, restart and revoked profiles invalidate pending sudo cards", cases, async (t) => {
  const h = await setup(t);
  h.propose();
  const withdrawn = await h.card();
  h.internal.onAgentEvent({ type: "host_request_cancelled", id: "h1" });
  assert.deepEqual(h.bridge.snapshot().pendingRequests, []);
  await h.answer(withdrawn.card.id, "仅允许这一次", await h.enrolled.sign(sudoPayload(withdrawn.challenge)));
  assert.deepEqual(h.worker.replies, []);
  await until(() => h.sockets.size === 0 || undefined, "the worker's withdrawn socket to close");

  h.propose("h2");
  const stale = await h.card();
  const restarted = fakeWorker();
  h.internal.startAgent = async () => {
    h.internal.agentProcess = restarted.process;
    h.internal.meta = { ...h.internal.meta, status: "running" };
    return restarted.process;
  };
  await h.bridge.handle({ type: "restart" });
  assert.deepEqual(h.worker.replies, [{ id: "h2", reply: { cancelled: true } }]);
  assert.equal(h.worker.process.alive, false);
  assert.deepEqual(h.bridge.snapshot().pendingRequests, []);

  h.propose("h2");
  const revoking = await h.card();
  assert.notEqual(revoking.card.id, stale.card.id);
  await h.answer(stale.card.id, "仅允许这一次", await h.enrolled.sign(sudoPayload(stale.challenge)));
  assert.deepEqual(restarted.replies, []);
  assert.equal(h.bridge.snapshot().pendingRequests[0]?.id, revoking.card.id);

  await h.bridge.updateProfile({ ...h.bridge.profile, sudo: false });
  assert.deepEqual(h.bridge.snapshot().pendingRequests, []);
  assert.deepEqual(restarted.replies, [{ id: "h2", reply: { cancelled: true } }]);
  await h.answer(revoking.card.id, "仅允许这一次", await h.enrolled.sign(sudoPayload(revoking.challenge)));
  assert.equal(restarted.replies.length, 1);

  const opened = h.connections();
  h.propose("h3");
  const disabled = await until(() => restarted.replies.find((reply) => reply.id === "h3"), "the disabled profile result");
  assert.ok("sudo" in disabled.reply);
  assert.equal(disabled.reply.sudo.approved, false);
  assert.equal(h.connections(), opened, "a disabled profile does not contact the privileged helper");
  assert.ok(!h.logs.some((line) => line.startsWith("sudo approved")));
});

type Frame = { payload: string; signature: string };

async function exchange(socketPath: string, envelope: (challenge: SudoChallenge) => Promise<Frame>) {
  const socket = createConnection(socketPath);
  const reader = createInterface({ input: socket, crlfDelay: Infinity });
  const lines = reader[Symbol.asyncIterator]();
  try {
    const first = await lines.next();
    assert.ok(!first.done, "the helper sent a challenge");
    const challenge: SudoChallenge = { ...JSON.parse(first.value), version: 1, agentId: "test", command, reason };
    socket.write(JSON.stringify(await envelope(challenge)) + "\n");
    const last = await lines.next();
    assert.ok(!last.done, "the helper returned a result");
    return JSON.parse(last.value) as { approved: boolean; output: string; exitCode: number | null };
  } finally {
    reader.close();
    socket.destroy();
  }
}

test("the helper rejects replayed, modified and expired signed payloads", cases, async (t) => {
  const h = await setup(t);
  async function signed(challenge: SudoChallenge) {
    const payload = sudoPayload(challenge);
    return { payload, signature: await h.enrolled.sign(payload) };
  }
  let saved: Frame | undefined;
  const valid = await exchange(h.socketPath, async (challenge) => {
    saved = await signed(challenge);
    return saved;
  });
  assert.ok(saved);
  assert.equal(valid.approved, true);
  assert.equal((await exchange(h.socketPath, async () => saved!)).approved, false, "a signature only applies to its original connection");
  assert.equal((await exchange(h.socketPath, async (challenge) => ({
    ...(await signed(challenge)),
    payload: sudoPayload({ ...challenge, command: "printf changed" }),
  }))).approved, false, "post-signing edits are refused");

  let clock: ReturnType<typeof t.mock.method> | undefined;
  try {
    const expired = await exchange(h.socketPath, async (challenge) => {
      const frame = await signed(challenge);
      // This is the exact challenge the verifier issued, signed correctly and presented too late.
      clock = t.mock.method(Date, "now", () => challenge.expiresAt + 1);
      return frame;
    });
    assert.equal(expired.approved, false);
  } finally {
    clock?.mock.restore();
  }

  assert.equal(h.logs.filter((line) => line.startsWith("sudo approved")).length, 1);
  assert.equal(h.logs.filter((line) => line.startsWith("sudo denied")).length, 3);
});
