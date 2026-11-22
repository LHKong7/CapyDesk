/**
 * The keys of `<capySparkDir>/settings.json` CapySpark honors, with pi's names and
 * meanings (docs/agent-runtime-design.md, "CapySpark 目录"). Other keys are ignored.
 * Read again whenever asked, so edits apply without a restart.
 */
import fs from "node:fs";
import path from "node:path";

export interface CapySparkSettings {
  transport?: "sse" | "websocket" | "websocket-cached" | "auto";
  /** 0: no idle timeout. */
  httpIdleTimeoutMs?: number;
  websocketConnectTimeoutMs?: number;
  thinkingBudgets?: { minimal?: number; low?: number; medium?: number; high?: number };
  compaction: { enabled: boolean; reserveTokens: number; keepRecentTokens: number };
  retry: {
    enabled: boolean;
    maxRetries: number;
    baseDelayMs: number;
    maxAgentDelayMs: number;
    provider: { maxRetries?: number; timeoutMs?: number; maxRetryDelayMs: number };
  };
  steeringMode: "all" | "one-at-a-time";
  followUpMode: "all" | "one-at-a-time";
  images: { autoResize: boolean; blockImages: boolean };
}

/** pi's defaults (settings-defaults.js). */
export const DEFAULT_SETTINGS: CapySparkSettings = {
  compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
  retry: { enabled: true, maxRetries: 3, baseDelayMs: 2000, maxAgentDelayMs: 60_000, provider: { maxRetryDelayMs: 60_000 } },
  steeringMode: "one-at-a-time",
  followUpMode: "one-at-a-time",
  images: { autoResize: true, blockImages: false },
};

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const num = (value: unknown, min = 0) => (typeof value === "number" && Number.isFinite(value) && value >= min ? value : undefined);
const bool = (value: unknown) => (typeof value === "boolean" ? value : undefined);

/** Parse settings.json leniently, as pi does (BOM, // comments, trailing commas). */
function readLenient(file: string): Json {
  try {
    const source = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")
      .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, (match) => (match[0] === '"' ? match : ""))
      .replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (match, tail) => tail ?? match);
    const value: unknown = JSON.parse(source);
    return isObject(value) ? value : {};
  } catch {
    return {};
  }
}

/**
 * CapySpark's settings: `<capySparkDir>/settings.json`. Like pi as CapyDesk ran it
 * (`--no-approve`), a working directory's `.pi/settings.json` is not read.
 */
export function readCapySparkSettings(capySparkDir: string): CapySparkSettings {
  const raw = readLenient(path.join(capySparkDir, "settings.json"));
  const settings: CapySparkSettings = structuredClone(DEFAULT_SETTINGS);

  if (["sse", "websocket", "websocket-cached", "auto"].includes(raw.transport as string)) {
    settings.transport = raw.transport as CapySparkSettings["transport"];
  } else if (typeof raw.websockets === "boolean") {
    settings.transport = raw.websockets ? "websocket" : "sse"; // pi's legacy setting
  }
  const idle = raw.httpIdleTimeoutMs === "disabled" ? 0 : num(raw.httpIdleTimeoutMs);
  if (idle !== undefined) settings.httpIdleTimeoutMs = Math.floor(idle);
  const connect = num(raw.websocketConnectTimeoutMs, 1);
  if (connect !== undefined) settings.websocketConnectTimeoutMs = connect;
  if (isObject(raw.thinkingBudgets)) {
    const budgets: NonNullable<CapySparkSettings["thinkingBudgets"]> = {};
    for (const level of ["minimal", "low", "medium", "high"] as const) {
      const value = num(raw.thinkingBudgets[level], 1);
      if (value !== undefined) budgets[level] = value;
    }
    settings.thinkingBudgets = budgets;
  }
  if (isObject(raw.compaction)) {
    settings.compaction.enabled = bool(raw.compaction.enabled) ?? settings.compaction.enabled;
    settings.compaction.reserveTokens = num(raw.compaction.reserveTokens) ?? settings.compaction.reserveTokens;
    settings.compaction.keepRecentTokens = num(raw.compaction.keepRecentTokens) ?? settings.compaction.keepRecentTokens;
  }
  if (isObject(raw.retry)) {
    settings.retry.enabled = bool(raw.retry.enabled) ?? settings.retry.enabled;
    settings.retry.maxRetries = num(raw.retry.maxRetries) ?? settings.retry.maxRetries;
    settings.retry.baseDelayMs = num(raw.retry.baseDelayMs) ?? settings.retry.baseDelayMs;
    settings.retry.maxAgentDelayMs = num(raw.retry.maxAgentDelayMs) ?? settings.retry.maxAgentDelayMs;
    if (isObject(raw.retry.provider)) {
      const provider = raw.retry.provider;
      settings.retry.provider = {
        maxRetries: num(provider.maxRetries),
        timeoutMs: num(provider.timeoutMs),
        maxRetryDelayMs: num(provider.maxRetryDelayMs) ?? settings.retry.provider.maxRetryDelayMs,
      };
    }
  }
  for (const key of ["steeringMode", "followUpMode"] as const) {
    if (raw[key] === "all" || raw[key] === "one-at-a-time") settings[key] = raw[key] as "all" | "one-at-a-time";
  }
  if (isObject(raw.images)) {
    settings.images.autoResize = bool(raw.images.autoResize) ?? settings.images.autoResize;
    settings.images.blockImages = bool(raw.images.blockImages) ?? settings.images.blockImages;
  }
  return settings;
}
