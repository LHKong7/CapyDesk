import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import { parseClientMessage } from "../lib/agent/agent-ws";
import {
  API_KEY_PROVIDERS,
  BUILTIN_PROVIDER_IDS,
  CUSTOM_PROVIDER_APIS,
  type CustomProviderInput,
} from "../lib/agent/providers";
import { readCustomProviders, saveApiKey, saveCustomProvider } from "../lib/agent/settings";

let stateDir: string;
const DIR_VARIABLES = ["CAPYDESK_CAPYSPARK_DIR"] as const;
let previousDirs: Record<string, string | undefined> = {};

beforeEach(() => {
  previousDirs = Object.fromEntries(DIR_VARIABLES.map((name) => [name, process.env[name]]));
  for (const name of DIR_VARIABLES) delete process.env[name];
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "capydesk-providers-"));
});

afterEach(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
  for (const name of DIR_VARIABLES) {
    if (previousDirs[name] === undefined) delete process.env[name];
    else process.env[name] = previousDirs[name];
  }
});

const input = (patch: Partial<CustomProviderInput> = {}): CustomProviderInput => ({
  provider: "test-gateway",
  baseUrl: "https://gateway.example.test/v1",
  api: "openai-completions",
  modelId: "vision-test",
  supportsImages: true,
  contextWindow: 32768,
  maxTokens: 4096,
  noAuth: false,
  key: "test-only-api-key",
  ...patch,
});

const configPath = (name: "auth" | "models") => path.join(stateDir, "capyspark", `${name}.json`);
const contents = () => ["auth", "models"].map((name) => {
  const file = configPath(name as "auth" | "models");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
});

// Use pi's real parser and credential resolver, without catalog refreshes or API calls.
const loadRuntime = async () => {
  const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
  return ModelRuntime.create({
    authPath: configPath("auth"),
    modelsPath: configPath("models"),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
};

test("the UI catalog uses real pi providers with API-key authentication", async () => {
  const { builtinProviders } = await import("@earendil-works/pi-ai/providers/all");
  const providers = builtinProviders();
  const byId = new Map(providers.map((provider) => [provider.id, provider]));
  assert.deepEqual([...BUILTIN_PROVIDER_IDS].sort(), providers.map((provider) => provider.id).sort());
  assert.equal(new Set(API_KEY_PROVIDERS.map((provider) => provider.id)).size, API_KEY_PROVIDERS.length);
  for (const option of API_KEY_PROVIDERS) {
    const provider = byId.get(option.id);
    assert.ok(provider, `Unknown provider: ${option.id}`);
    assert.ok(provider.auth.apiKey, `No API-key authentication: ${option.id}`);
    assert.ok(provider.getModels().length || provider.refreshModels, `No chat catalog: ${option.id}`);
  }
});

test("both built-in MiniMax catalogs offer M4 alongside the existing chat models offline", async () => {
  const providers = ["minimax-cn", "minimax"];
  for (const provider of providers) saveApiKey(provider, "test-only-api-key", stateDir);
  const runtime = await loadRuntime();
  assert.equal(runtime.getError(), undefined);
  for (const provider of providers) {
    const ids = (await runtime.getAvailable(provider)).map((model) => model.id);
    for (const id of ["MiniMax-M2.7", "MiniMax-M2.7-highspeed", "MiniMax-M3", "MiniMax-M3.1-Flash", "MiniMax-M4"]) {
      assert.ok(ids.includes(id), `Missing ${provider}/${id}`);
    }
    const model = runtime.getModel(provider, "MiniMax-M4");
    assert.equal(model?.provider, provider);
    assert.ok(model?.input.includes("image"));
  }
});

test("whether a custom model hears: the user's word is kept in models.json, else judged by its name", async () => {
  saveCustomProvider(input(), stateDir);
  saveCustomProvider(input({ modelId: "qwen3-omni-flash", key: "" }), stateDir);
  saveCustomProvider(input({ modelId: "my-ears", supportsAudio: true, key: "" }), stateDir);
  saveCustomProvider(input({ modelId: "gemini-2.5-pro", supportsAudio: false, key: "" }), stateDir);
  // An API that carries no audio can't be told to.
  saveCustomProvider(input({ provider: "claude-like", api: "anthropic-messages", modelId: "m", supportsAudio: true }), stateDir);
  const hears = new Map(readCustomProviders(stateDir).map((model) => [model.modelId, model.supportsAudio]));
  assert.deepEqual([...hears].sort(), [["gemini-2.5-pro", false], ["m", false], ["my-ears", true], ["qwen3-omni-flash", true], ["vision-test", false]]);
  const runtime = await loadRuntime();
  assert.equal(runtime.getError(), undefined, "pi accepts the extra field");
  assert.equal((await runtime.getAvailable("test-gateway")).length, 4);
  saveCustomProvider(input({ modelId: "my-ears", supportsAudio: false, key: "" }), stateDir);
  assert.equal(readCustomProviders(stateDir).find((model) => model.modelId === "my-ears")?.supportsAudio, false);
});

test("adding and updating custom models preserves other models and providers", async () => {
  saveCustomProvider(input(), stateDir);
  saveCustomProvider(input({ modelId: "text-test", supportsImages: false, key: "" }), stateDir);
  saveCustomProvider(input({ provider: "second-gateway", modelId: "second-test" }), stateDir);
  saveCustomProvider(input({ maxTokens: 2048, key: "" }), stateDir);

  const summaries = readCustomProviders(stateDir);
  assert.equal(summaries.length, 3);
  assert.equal(summaries.filter((model) => model.provider === "test-gateway" && model.modelId === "vision-test").length, 1);
  assert.equal(summaries.find((model) => model.modelId === "vision-test")?.maxTokens, 2048);

  const runtime = await loadRuntime();
  assert.equal(runtime.getError(), undefined);
  assert.deepEqual((await runtime.getAvailable("test-gateway")).map((model) => model.id).sort(), ["text-test", "vision-test"]);
  assert.equal((await runtime.getAvailable("second-gateway")).length, 1);
  assert.deepEqual(runtime.getModel("test-gateway", "vision-test")?.input, ["text", "image"]);
  assert.deepEqual(runtime.getModel("test-gateway", "text-test")?.input, ["text"]);
});

test("pi loads all four supported custom API protocols", async () => {
  for (const { id } of CUSTOM_PROVIDER_APIS) {
    saveCustomProvider(input({ provider: `test-${id}`, api: id }), stateDir);
  }
  const runtime = await loadRuntime();
  assert.equal(runtime.getError(), undefined);
  for (const { id } of CUSTOM_PROVIDER_APIS) {
    const models = await runtime.getAvailable(`test-${id}`);
    assert.equal(models.length, 1);
    assert.equal(models[0].api, id);
  }
});

test("keys remain private and dollar characters are passed literally to pi", async () => {
  const key = "test-$PATH-${HOME}-literal";
  saveCustomProvider(input({ key }), stateDir);
  assert.equal(fs.statSync(configPath("auth")).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(configPath("models"), "utf8").includes("test-$"));
  assert.ok(!JSON.stringify(readCustomProviders(stateDir)).includes("literal"));
  assert.ok(!Object.hasOwn(readCustomProviders(stateDir)[0], "key"));

  const runtime = await loadRuntime();
  assert.equal((await runtime.getAuth("test-gateway"))?.auth.apiKey, key);
  saveApiKey("openai", key, stateDir);
  const updated = await loadRuntime();
  assert.equal((await updated.getAuth("openai"))?.auth.apiKey, key);
});

test("empty keys retain credentials, while new authenticated providers require a key", async () => {
  assert.throws(() => saveCustomProvider(input({ key: "" }), stateDir));
  saveCustomProvider(input(), stateDir);
  const auth = fs.readFileSync(configPath("auth"), "utf8");
  saveCustomProvider(input({ key: "", contextWindow: 65536 }), stateDir);
  assert.equal(fs.readFileSync(configPath("auth"), "utf8"), auth);
  const runtime = await loadRuntime();
  assert.equal((await runtime.getAuth("test-gateway"))?.auth.apiKey, "test-only-api-key");
});

test("key rotation and keyless updates preserve credential environment and custom headers", () => {
  saveCustomProvider(input(), stateDir);
  const env = { TEST_GATEWAY_REGION: "test-region", TEST_MODEL_HEADER: "test-header" };
  const providerHeaders = { "X-Test-Region": "$TEST_GATEWAY_REGION" };
  const modelHeaders = { "X-Test-Model": "$TEST_MODEL_HEADER" };
  const auth = JSON.parse(fs.readFileSync(configPath("auth"), "utf8"));
  auth["test-gateway"].env = env;
  fs.writeFileSync(configPath("auth"), JSON.stringify(auth));
  const models = JSON.parse(fs.readFileSync(configPath("models"), "utf8"));
  models.providers["test-gateway"].headers = providerHeaders;
  models.providers["test-gateway"].models[0].headers = modelHeaders;
  fs.writeFileSync(configPath("models"), JSON.stringify(models));

  for (const patch of [{ key: "rotated-test-key" }, { noAuth: true, key: "" }]) {
    saveCustomProvider(input(patch), stateDir);
    const savedAuth = JSON.parse(fs.readFileSync(configPath("auth"), "utf8"));
    const savedModels = JSON.parse(fs.readFileSync(configPath("models"), "utf8"));
    assert.deepEqual(savedAuth["test-gateway"].env, env);
    assert.deepEqual(savedModels.providers["test-gateway"].headers, providerHeaders);
    assert.deepEqual(savedModels.providers["test-gateway"].models[0].headers, modelHeaders);
  }
});

test("effective model overrides are displayed and updated without dropping other override fields", async () => {
  saveCustomProvider(input({ contextWindow: 128000, maxTokens: 16384 }), stateDir);
  const models = JSON.parse(fs.readFileSync(configPath("models"), "utf8"));
  models.providers["test-gateway"].modelOverrides = {
    "vision-test": {
      name: "Preserved model name",
      reasoning: true,
      input: ["text"],
      contextWindow: 32768,
      maxTokens: 2048,
    },
  };
  fs.writeFileSync(configPath("models"), JSON.stringify(models));

  const [shown] = readCustomProviders(stateDir);
  assert.equal(shown.supportsImages, false);
  assert.equal(shown.contextWindow, 32768);
  assert.equal(shown.maxTokens, 2048);
  saveCustomProvider(input({ contextWindow: 128000, maxTokens: 16384, key: "" }), stateDir);

  const runtime = await loadRuntime();
  assert.equal(runtime.getError(), undefined);
  const effective = runtime.getModel("test-gateway", "vision-test");
  assert.ok(effective);
  assert.deepEqual(effective.input, ["text", "image"]);
  assert.equal(effective.contextWindow, 128000);
  assert.equal(effective.maxTokens, 16384);
  assert.equal(effective.name, "Preserved model name");
  assert.equal(effective.reasoning, true);
});

test("pi-compatible BOM, comments, and trailing commas survive configuration edits", async () => {
  fs.mkdirSync(path.join(stateDir, "capyspark"));
  fs.writeFileSync(configPath("auth"), '\uFEFF{"test-gateway":{"type":"api_key","key":"existing-test-key","env":{"TEST_REGION":"test-region"}}}');
  fs.writeFileSync(configPath("models"), `\uFEFF{
    // A hand-written pi configuration.
    "$schema": "https://pi.dev/schemas/models.schema.json",
    "providers": {
      "test-gateway": {
        "api": "openai-completions",
        "baseUrl": "https://gateway.example.test/a//b/v1",
        "headers": {"X-Test-Url": "https://example.test/a//b",},
        "models": [{"id": "vision-test", "maxTokens": 2048,},],
      },
    },
  }`);

  const [shown] = readCustomProviders(stateDir);
  assert.equal(shown.baseUrl, "https://gateway.example.test/a//b/v1");
  assert.equal(shown.maxTokens, 2048);
  saveCustomProvider(input({ baseUrl: shown.baseUrl, key: "" }), stateDir);
  saveApiKey("test-gateway", "updated-test-key", stateDir);

  const saved = JSON.parse(fs.readFileSync(configPath("models"), "utf8"));
  assert.equal(saved.$schema, "https://pi.dev/schemas/models.schema.json");
  assert.equal(saved.providers["test-gateway"].headers["X-Test-Url"], "https://example.test/a//b");
  const auth = JSON.parse(fs.readFileSync(configPath("auth"), "utf8"));
  assert.deepEqual(auth["test-gateway"].env, { TEST_REGION: "test-region" });
  const runtime = await loadRuntime();
  assert.equal(runtime.getError(), undefined);
  assert.equal((await runtime.getAuth("test-gateway"))?.auth.apiKey, "updated-test-key");
  assert.equal(runtime.getModel("test-gateway", "vision-test")?.baseUrl, shown.baseUrl);
});

test("keyless local models are discoverable and do not reuse a previous secret", async () => {
  saveCustomProvider(input(), stateDir);
  saveCustomProvider(input({ baseUrl: "http://127.0.0.1:11434/v1", noAuth: true, key: "" }), stateDir);
  assert.equal(readCustomProviders(stateDir)[0]?.noAuth, true);
  const runtime = await loadRuntime();
  assert.equal(runtime.getError(), undefined);
  assert.equal((await runtime.getAvailable("test-gateway")).length, 1);
  const auth = await runtime.getAuth("test-gateway");
  assert.ok(auth?.auth.apiKey);
  assert.notEqual(auth.auth.apiKey, "test-only-api-key");
  assert.throws(() => saveCustomProvider(input({ noAuth: false, key: "" }), stateDir));
});

test("invalid configuration and executable keys never change existing files", () => {
  saveCustomProvider(input(), stateDir);
  const before = contents();
  const invalid: Partial<CustomProviderInput>[] = [
    { provider: "openai" },
    { provider: "constructor" },
    { baseUrl: "file:///tmp/model" },
    { baseUrl: "https://secret@gateway.example.test/v1" },
    { baseUrl: "https://gateway.example.test/v1?api_key=secret" },
    { modelId: "model\nname" },
    { contextWindow: 0 },
    { maxTokens: 32769 },
    { key: "!printf bad" },
  ];
  for (const patch of invalid) {
    assert.throws(() => saveCustomProvider(input(patch), stateDir), JSON.stringify(patch));
    assert.deepEqual(contents(), before);
  }
  assert.throws(() => saveApiKey("openai", "!printf bad", stateDir));
  assert.deepEqual(contents(), before);
});

test("malformed existing JSON is rejected without overwriting credentials or models", () => {
  saveCustomProvider(input(), stateDir);
  const good = contents();
  for (const name of ["auth", "models"] as const) {
    fs.writeFileSync(configPath(name), "{broken-json");
    const before = contents();
    assert.throws(() => saveCustomProvider(input({ key: "replacement-test-key" }), stateDir));
    assert.deepEqual(contents(), before);
    good.forEach((value, index) => fs.writeFileSync(configPath(index === 0 ? "auth" : "models"), value!));
  }
});

test("the WebSocket parser rejects malformed custom-provider payloads", () => {
  const message = { type: "set_custom_provider", config: input() };
  assert.deepEqual(parseClientMessage(JSON.stringify(message)), message);
  const invalidConfigs: unknown[] = [
    null,
    [],
    {},
    { ...input(), key: undefined },
    { ...input(), provider: 123 },
    { ...input(), supportsImages: "true" },
    { ...input(), supportsAudio: "yes" },
    { ...input(), noAuth: null },
    { ...input(), contextWindow: "32768" },
    { ...input(), maxTokens: null },
  ];
  for (const config of invalidConfigs) {
    assert.equal(parseClientMessage(JSON.stringify({ type: "set_custom_provider", config })), null);
  }
  assert.equal(parseClientMessage("{invalid"), null);
});
