/**
 * Persistent agent settings (server-only). Stored next to the desktop state
 * in `.capydesk/`, so every project keeps its own agent configuration.
 */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { resolveStateDir } from "../desktop/config";
import { apiCarriesAudio, takesAudio } from "./audio";
import { agentPaths, DEFAULT_AGENT_ID } from "./profile";
import { APPROVAL_MODES, type ApprovalMode } from "./protocol";
import {
  BUILTIN_PROVIDER_IDS,
  CUSTOM_PROVIDER_APIS,
  type CustomProviderConfig,
  type CustomProviderInput,
} from "./providers";

export interface AgentSettings {
  approvalMode: ApprovalMode;
  /** Last model picked in the UI, e.g. { provider: "anthropic", id: "claude-sonnet-5-5" }. */
  model?: { provider: string; id: string };
}

const DEFAULTS: AgentSettings = { approvalMode: "user" };

/** The default agent's settings file. Other agents' files come from `agentPaths()`. */
export function agentSettingsPath(stateDir = resolveStateDir()): string {
  return agentPaths(stateDir, DEFAULT_AGENT_ID).settingsFile;
}

/**
 * The CapySpark directory (docs/agent-runtime-design.md, "CapySpark 目录"): auth.json,
 * models.json, settings.json, AGENTS.md, skills/, mcp.json and main's
 * sessions. Project-local by default; CAPYDESK_CAPYSPARK_DIR moves it.
 */
export function capySparkDir(stateDir = resolveStateDir()): string {
  return path.resolve(/*turbopackIgnore: true*/ configuredCapySparkDir() ?? path.join(stateDir, "capyspark"));
}

function configuredCapySparkDir(): string | undefined {
  return process.env.CAPYDESK_CAPYSPARK_DIR || undefined;
}

/** The directory's earlier names, newest first: the runtime was Igor, and before that pi. */
const LEGACY_DIR_NAMES = ["igor", "pi"] as const;

/**
 * The first start after a rename of the runtime: the directory an earlier
 * version used (`<stateDir>/igor/`, or `<stateDir>/pi/` from before Igor)
 * becomes `<stateDir>/capyspark/` (one rename, sessions included), and a
 * link with the old name stays, so an older version still finds its files
 * and paths saved under the old name still resolve. An older link
 * (`pi → igor`) keeps working through it. Nothing happens when the
 * directory is configured, already moved, or never existed. Returns the
 * name it moved from, or null.
 */
export function migrateCapySparkDir(stateDir = resolveStateDir()): string | null {
  if (configuredCapySparkDir()) return null;
  const newDir = path.join(stateDir, "capyspark");
  if (fs.existsSync(newDir)) return null;
  for (const name of LEGACY_DIR_NAMES) {
    const oldDir = path.join(stateDir, name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(oldDir);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue; // a link (pi → igor) or a stray file
    fs.renameSync(oldDir, newDir);
    try {
      fs.symlinkSync("capyspark", oldDir, "dir");
    } catch {
      // The link only helps going back to an older version.
    }
    return name;
  }
  return null;
}

function readSettingsObject(file: string): Record<string, unknown> {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function readAgentSettings(file = agentSettingsPath()): AgentSettings {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    return {
      approvalMode: APPROVAL_MODES.includes(raw.approvalMode) ? raw.approvalMode : DEFAULTS.approvalMode,
      model:
        typeof raw.model?.provider === "string" && typeof raw.model?.id === "string"
          ? { provider: raw.model.provider, id: raw.model.id }
          : undefined,
    };
  } catch {
    return { ...DEFAULTS };
  }
}

/**
 * Update an agent's settings file. Other fields in the file (such as profile
 * fields kept next to the settings) are preserved.
 */
export function writeAgentSettings(
  patch: Partial<AgentSettings>,
  file = agentSettingsPath(),
): AgentSettings {
  const next = { ...readAgentSettings(file), ...patch };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ ...readSettingsObject(file), ...next }, null, 2));
  fs.renameSync(`${file}.tmp`, file);
  return next;
}

const PROVIDER_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const NO_AUTH_KEY = "capydesk-local-no-auth";
type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateProvider(provider: string) {
  if (!PROVIDER_ID.test(provider) || ["constructor", "prototype", "__proto__"].includes(provider)) {
    throw new Error("服务商标识需为 1–64 位小写字母、数字、点、横线或下划线，并以字母或数字开头。");
  }
}

/** Do not silently overwrite a malformed credential or model file. */
function readJsonObject(file: string): JsonObject {
  try {
    let source = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    if (path.basename(file) === "models.json") {
      // Match pi 1.5.2's utils/json.js: line comments and trailing commas, preserving strings.
      source = source
        .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, (match) => match[0] === '"' ? match : "")
        .replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (match, tail) => tail ?? match);
    }
    const value: unknown = JSON.parse(source);
    if (!isObject(value)) throw new Error("Expected an object");
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`${path.basename(file)} 无法读取，请先修复配置文件；原文件未被覆盖。`);
  }
}

function writePrivateJson(file: string, value: JsonObject) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function literalApiKey(key: string) {
  const trimmed = key.trim();
  if (!trimmed) throw new Error("API Key 为空。");
  // pi's ModelRuntime (in the model gateway) evaluates command prefixes and environment interpolation in auth.json.
  if (trimmed.startsWith("!")) throw new Error("API Key 不能以 ! 开头。");
  if ([...trimmed].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) {
    throw new Error("API Key 不能包含换行或控制字符。");
  }
  return trimmed.split("$").join("$$");
}

/**
 * Store an API key in pi's auth.json (mode 0600). pi reads it on startup, so
 * the model gateway rereads it when told (`credentialsChanged`).
 */
export function saveApiKey(provider: string, key: string, stateDir = resolveStateDir()) {
  validateProvider(provider);
  const literal = literalApiKey(key);
  const file = path.join(capySparkDir(stateDir), "auth.json");
  const auth = readJsonObject(file);
  const previous = isObject(auth[provider]) && auth[provider].type === "api_key" ? auth[provider] : {};
  auth[provider] = { ...previous, type: "api_key", key: literal };
  writePrivateJson(file, auth);
}

function normalizeCustomConfig(input: CustomProviderConfig): CustomProviderConfig {
  const provider = input.provider.trim();
  validateProvider(provider);
  if (BUILTIN_PROVIDER_IDS.includes(provider)) {
    throw new Error("该标识属于内置服务商，请为自定义接口选择另一个标识。");
  }
  if (!CUSTOM_PROVIDER_APIS.some(({ id }) => id === input.api)) throw new Error("不支持的接口协议。");
  let url: URL;
  try {
    url = new URL(input.baseUrl.trim());
  } catch {
    throw new Error("请输入有效的 HTTP 或 HTTPS 服务地址。");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("服务地址必须使用 HTTP 或 HTTPS，且不能包含账号、密码、查询参数或片段。");
  }
  const modelId = input.modelId.trim();
  if (!modelId || modelId.length > 256 || [...modelId].some((char) => char.charCodeAt(0) < 32)) {
    throw new Error("模型名称需为 1–256 个字符，不能包含控制字符。");
  }
  if (typeof input.supportsImages !== "boolean" || typeof input.noAuth !== "boolean") {
    throw new Error("模型图片能力或认证设置无效。");
  }
  if (input.supportsAudio !== undefined && typeof input.supportsAudio !== "boolean") throw new Error("模型语音能力设置无效。");
  if (!Number.isSafeInteger(input.contextWindow) || input.contextWindow < 1 ||
      !Number.isSafeInteger(input.maxTokens) || input.maxTokens < 1 || input.maxTokens > input.contextWindow) {
    throw new Error("上下文和最大输出需为正整数，最大输出不能超过上下文长度。");
  }
  return {
    provider,
    modelId,
    baseUrl: url.href.replace(/\/+$/, ""),
    api: input.api,
    supportsImages: input.supportsImages,
    ...(input.supportsAudio !== undefined ? { supportsAudio: input.supportsAudio && apiCarriesAudio(input.api) } : {}),
    contextWindow: input.contextWindow,
    maxTokens: input.maxTokens,
    noAuth: input.noAuth,
  };
}

/** Public configuration only: never return keys, headers, or arbitrary model fields to the browser. */
export function readCustomProviders(stateDir = resolveStateDir()): CustomProviderConfig[] {
  try {
    const dir = capySparkDir(stateDir);
    const config = readJsonObject(path.join(dir, "models.json"));
    const auth = readJsonObject(path.join(dir, "auth.json"));
    if (!isObject(config.providers)) return [];
    const result: CustomProviderConfig[] = [];
    for (const [provider, value] of Object.entries(config.providers)) {
      if (!isObject(value) || !Array.isArray(value.models)) continue;
      const credential = auth[provider];
      const noAuth = isObject(credential) && credential.type === "api_key"
        ? credential.key === NO_AUTH_KEY
        : value.apiKey === NO_AUTH_KEY;
      for (const model of value.models) {
        if (!isObject(model)) continue;
        const overrides = isObject(value.modelOverrides) ? value.modelOverrides : {};
        const override = typeof model.id === "string" ? overrides[model.id] : undefined;
        const effective = { ...model, ...(isObject(override) ? override : {}) };
        try {
          result.push(normalizeCustomConfig({
            provider,
            baseUrl: String(model.baseUrl ?? value.baseUrl ?? ""),
            api: (model.api ?? value.api) as CustomProviderConfig["api"],
            modelId: typeof model.id === "string" ? model.id : "",
            supportsImages: Array.isArray(effective.input) && effective.input.includes("image"),
            supportsAudio: typeof model.audio === "boolean"
              ? model.audio
              : takesAudio({ api: String(model.api ?? value.api ?? ""), provider, id: String(model.id ?? "") }),
            contextWindow: typeof effective.contextWindow === "number" ? effective.contextWindow : 128000,
            maxTokens: typeof effective.maxTokens === "number" ? effective.maxTokens : 16384,
            noAuth,
          }));
        } catch {
          // Unsupported or advanced hand-written configurations remain untouched.
        }
      }
    }
    return result;
  } catch {
    return []; // the model gateway reports invalid configuration; do not expose file contents in the UI.
  }
}

/** Add or update one model without dropping other providers, models, or credentials. */
export function saveCustomProvider(input: CustomProviderInput, stateDir = resolveStateDir()): CustomProviderConfig {
  const { key, ...publicInput } = input;
  const config = normalizeCustomConfig(publicInput);
  const dir = capySparkDir(stateDir);
  const modelsFile = path.join(dir, "models.json");
  const authFile = path.join(dir, "auth.json");
  const models = readJsonObject(modelsFile);
  const auth = readJsonObject(authFile);
  if (models.providers !== undefined && !isObject(models.providers)) throw new Error("models.json 的 providers 必须是对象。");
  const providers = (models.providers ?? {}) as JsonObject;
  const previous = providers[config.provider];
  if (previous !== undefined && !isObject(previous)) throw new Error("已有服务商配置无效，请先修复 models.json。");
  const entry: JsonObject = { ...(previous as JsonObject | undefined) };
  if (entry.models !== undefined && (!Array.isArray(entry.models) || !entry.models.every(isObject))) {
    throw new Error("已有模型列表无效，请先修复 models.json。");
  }
  const credential = auth[config.provider];
  const hasCredential = isObject(credential) && credential.type === "api_key" &&
    typeof credential.key === "string" && !!credential.key && credential.key !== NO_AUTH_KEY;
  const hasConfigKey = typeof entry.apiKey === "string" && !!entry.apiKey && entry.apiKey !== NO_AUTH_KEY;
  if (!config.noAuth && !key.trim() && !hasCredential && !hasConfigKey) {
    throw new Error("请填写 API Key，或选择无需密钥的服务。");
  }
  const nextAuth = { ...auth };
  if (config.noAuth || key.trim()) {
    nextAuth[config.provider] = {
      ...(isObject(credential) && credential.type === "api_key" ? credential : {}),
      type: "api_key",
      key: config.noAuth ? NO_AUTH_KEY : literalApiKey(key),
    };
    delete entry.apiKey;
  }
  const entries = (entry.models ?? []) as JsonObject[];
  const existing = entries.find((model) => model.id === config.modelId);
  const model: JsonObject = {
    ...existing,
    id: config.modelId,
    // Set these per model so adding another endpoint/model does not reroute existing models.
    api: config.api,
    baseUrl: config.baseUrl,
    input: config.supportsImages ? ["text", "image"] : ["text"],
    // CapyDesk's own field (pi's models have none for audio): the model gateway reads it.
    ...(config.supportsAudio !== undefined ? { audio: config.supportsAudio } : {}),
    contextWindow: config.contextWindow,
    maxTokens: config.maxTokens,
  };
  if (!entry.baseUrl) entry.baseUrl = config.baseUrl;
  if (!entry.api) entry.api = config.api;
  entry.models = [...entries.filter((item) => item.id !== config.modelId), model];
  // pi's ModelRuntime applies modelOverrides last. Keep UI-managed fields consistent with the effective model.
  const overrides = isObject(entry.modelOverrides) ? entry.modelOverrides : {};
  const override = overrides[config.modelId];
  if (isObject(override)) {
    entry.modelOverrides = {
      ...overrides,
      [config.modelId]: {
        ...override,
        input: model.input,
        contextWindow: config.contextWindow,
        maxTokens: config.maxTokens,
      },
    };
  }
  const nextModels = { ...models, providers: { ...providers, [config.provider]: entry } };
  // Validate everything before either file is changed. Restore auth if the model write fails.
  const hadAuth = fs.existsSync(authFile);
  writePrivateJson(authFile, nextAuth);
  try {
    writePrivateJson(modelsFile, nextModels);
  } catch (error) {
    if (hadAuth) writePrivateJson(authFile, auth);
    else fs.rmSync(authFile, { force: true });
    throw error;
  }
  return config;
}
