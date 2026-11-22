import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import test from "node:test";
import { WebSocket } from "ws";

import { createAgentSocket } from "../lib/agent/agent-ws";
import type { AgentBridge, AgentClient } from "../lib/agent/bridge";
import type { AgentSnapshot } from "../lib/agent/protocol";
import { MAX_LOG_TAIL_BYTES, tailFile } from "../lib/desktop/log-tail";

test("log tail reads a bounded suffix of a large file, including long UTF-8 lines", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "capydesk-log-tail-"));
  const file = path.join(dir, "desktop.log");
  try {
    fs.writeFileSync(file, "one\ntwo\nthree\n");
    assert.equal(tailFile(file, 2), "two\nthree");
    assert.equal(tailFile(file, 0), "");
    assert.equal(tailFile(file, Infinity), "");
    assert.equal(tailFile(`${file}.missing`, 2), "");
    // Sparse prefix makes a very large on-disk log without allocating it here.
    const fd = fs.openSync(file, "w");
    fs.writeSync(fd, Buffer.from("\nold\nrecent\nlatest\n"), 0, 19, 512 * 1024 * 1024);
    fs.closeSync(fd);
    assert.equal(tailFile(file, 2), "recent\nlatest");
    fs.writeFileSync(file, "截图".repeat(MAX_LOG_TAIL_BYTES));
    const result = tailFile(file, 1);
    assert.ok(result.startsWith("[earlier log output omitted]\n"));
    assert.ok(!result.includes("\ufffd"));
    assert.ok(Buffer.byteLength(result) <= MAX_LOG_TAIL_BYTES + 40);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function largeSnapshot(): AgentSnapshot {
  return {
    status: "running", model: null, models: [], approvalMode: "auto",
    queue: { steering: [], followUp: [] }, pendingRequests: [], reviews: {},
    userControl: false, configuredProviders: [], customProviders: [],
    transcript: {
      messages: [{ role: "user", content: "x".repeat(9 * 1024 * 1024) }],
      openIndex: null, tools: {},
    },
  };
}

test("a large initial snapshot leaves room for a live update without reconnecting", { timeout: 10_000 }, async () => {
  const logs: string[] = [];
  const snapshot = largeSnapshot();
  const bridge = {
    addClient(client: AgentClient) {
      client.send({ type: "snapshot", snapshot });
      client.send({ type: "meta", meta: { status: "idle" } });
      return () => {};
    },
    async handle() {},
  } as unknown as AgentBridge;
  const endpoint = createAgentSocket(bridge, { log: (message) => logs.push(message) });
  const server = createServer();
  server.on("upgrade", endpoint.handleUpgrade);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const ws = new WebSocket(`ws://127.0.0.1:${address.port}/agent`);
  try {
    const types: string[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.on("error", reject);
      ws.on("close", (code) => reject(new Error(`closed before live update: ${code}`)));
      ws.on("message", (raw) => {
        const message = JSON.parse(raw.toString());
        types.push(message.type);
        if (message.type === "snapshot") {
          assert.equal(message.snapshot.transcript.messages[0].content.length, 9 * 1024 * 1024);
        }
        if (message.type === "meta") resolve();
      });
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(types, ["snapshot", "meta"]);
    assert.equal(ws.readyState, WebSocket.OPEN);
    assert.equal(logs.length, 0);
  } finally {
    ws.terminate();
    endpoint.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("repeated large snapshots cannot accumulate additional buffer allowance", { timeout: 10_000 }, async () => {
  let client: AgentClient | undefined;
  const bridge = {
    addClient(value: AgentClient) { client = value; return () => {}; },
    async handle() {},
  } as unknown as AgentBridge;
  const endpoint = createAgentSocket(bridge);
  const server = createServer();
  server.on("upgrade", endpoint.handleUpgrade);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const ws = new WebSocket(`ws://127.0.0.1:${address.port}/agent`);
  try {
    await once(ws, "open");
    ws.pause();
    let received = 0;
    ws.on("message", () => { received++; });
    const closed = once(ws, "close");
    const snapshot = largeSnapshot();
    for (let i = 0; i < 10; i++) client!.send({ type: "snapshot", snapshot });
    ws.resume();
    const [code] = await closed;
    assert.equal(code, 1013);
    assert.ok(received > 0 && received <= 2, `received ${received} of 10 large snapshots`);
  } finally {
    ws.terminate();
    endpoint.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("a slow chat socket drains and reconnects instead of accumulating all events", { timeout: 10_000 }, async () => {
  let client: AgentClient | undefined;
  let removed = false;
  const logs: string[] = [];
  const bridge = {
    addClient(value: AgentClient) {
      client = value;
      return () => { removed = true; };
    },
    async handle() {},
  } as unknown as AgentBridge;
  const endpoint = createAgentSocket(bridge, { log: (message) => logs.push(message) });
  const server = createServer();
  server.on("upgrade", endpoint.handleUpgrade);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const ws = new WebSocket(`ws://127.0.0.1:${address.port}/agent`);
  try {
    await once(ws, "open");
    ws.pause();
    let received = 0;
    ws.on("message", () => { received++; });
    const closed = once(ws, "close");
    const message = { type: "error" as const, message: "x".repeat(1024 * 1024) };
    for (let i = 0; i < 100; i++) client!.send(message);
    ws.resume();
    const [code] = await closed;
    assert.equal(code, 1013);
    assert.equal(logs.filter((line) => line.includes("too slow")).length, 1);
    assert.ok(received > 0 && received < 20, `received ${received} of 100 large messages`);
    // The close event on the server can arrive one event-loop turn later.
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(removed, true);
  } finally {
    ws.terminate();
    endpoint.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
