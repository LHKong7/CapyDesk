/**
 * The model gateway (capyspark/gateway.ts) as a real process: pi's ModelRuntime
 * over a models.json pointing at scripts/mock-llm.mjs, tokens, streaming over
 * the socket, and a restart.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { ModelGateway } from "../lib/agent/model-gateway";
import { SocketGateway, type LlmEvent } from "../capyspark/llm";

let root: string;
let mock: ChildProcess;
let gateway: ModelGateway;
let port: number;

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "capyspark-gateway-"));
  port = await freePort();
  mock = spawn(process.execPath, [path.join(import.meta.dirname, "mock-llm.mjs"), "--port", String(port), "--delay", "0"], { stdio: "pipe" });
  await new Promise<void>((resolve) => mock.stdout!.on("data", (chunk) => String(chunk).includes("listening") && resolve()));
  const capySparkDir = path.join(root, "pi");
  fs.mkdirSync(capySparkDir, { recursive: true });
  fs.writeFileSync(path.join(capySparkDir, "models.json"), JSON.stringify({
    providers: {
      mock: {
        baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "mock-key",
        models: [{ id: "mock-agent", input: ["text"], contextWindow: 32000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      },
    },
  }));
  gateway = new ModelGateway({ stateDir: root, capySparkDir, version: "9.9.9" });
});

after(async () => {
  await gateway?.stop();
  mock?.kill();
  fs.rmSync(root, { recursive: true, force: true });
});

test("providers and available models come from pi's ModelRuntime", { timeout: 120_000 }, async () => {
  const providers = await gateway.providers();
  const mockProvider = providers.find((provider) => provider.id === "mock");
  assert.ok(mockProvider?.configured, "the models.json provider with an apiKey is configured");
  assert.ok(providers.some((provider) => provider.id === "anthropic"), "pi-ai's built-in providers are listed");
  assert.ok(providers.some((provider) => provider.id === "llama.cpp"), "the llama.cpp provider is registered");
  const models = await gateway.availableModels();
  assert.ok(models.some((model) => model.provider === "mock" && model.id === "mock-agent"));
});

test("a CapySpark client streams a reply over the socket with its token", { timeout: 60_000 }, async () => {
  const token = await gateway.issueToken("tester");
  const client = new SocketGateway(gateway.socket, token);
  try {
    const { model, available } = await client.getModel("mock", "mock-agent");
    assert.ok(model && available);
    const events: LlmEvent[] = [];
    const stream = client.stream(model, {
      messages: [{ role: "user", content: 'PLAN: [{"say":"hello from mock"}]', timestamp: Date.now() }],
    }, { sessionId: "s1" }, new AbortController().signal);
    for await (const event of stream) events.push(event);
    const message = await stream.result();
    assert.equal(message.stopReason, "stop");
    const text = message.content.filter((block) => block.type === "text").map((block) => (block as { text: string }).text).join("");
    assert.match(text, /hello from mock/);
    assert.equal(events[0].type, "start");
    assert.ok(events.some((event) => event.type === "text_delta"));
    assert.ok(events.every((event) => !("partial" in event) || event.type === "start"), "deltas travel without the partial message");
  } finally {
    client.close();
  }
});

test("an unknown token is refused", { timeout: 30_000 }, async () => {
  const client = new SocketGateway(gateway.socket, "not-a-token");
  await assert.rejects(client.listModels(true), /refused/);
  client.close();
});

test("after the gateway restarts, a client reconnects with the same token", { timeout: 60_000 }, async () => {
  const token = await gateway.issueToken("tester-2");
  const client = new SocketGateway(gateway.socket, token);
  try {
    assert.ok((await client.listModels(true)).length > 0);
    await gateway.stop();
    await assert.rejects(client.listModels(true));
    await gateway.providers(); // the server starts it again and re-registers tokens
    assert.ok((await client.listModels(true)).length > 0);
  } finally {
    client.close();
  }
});
