/**
 * MCP server configuration shared by the model gateway (capyspark/gateway/mcp.ts),
 * which reads and validates <capySparkDir>/mcp.json, and CapySpark's MCP module
 * (capyspark/modules/mcp.ts), which applies the exposure and approval settings
 * (docs/agent-runtime-design.md, "MCP").
 *
 * The `mcpServers` shape is pi-mcp's; pi's own fields (`exposure`,
 * `toolExposure`, `auth`) are checked as pi checks them, and CapyDesk adds
 * `approval` and `toolApproval`. Adapted from pi-coding-agent (MIT):
 * dist/core/mcp-servers.js.
 */
import { validateMcpServerConfig as validateMcpServerFields, type McpServerConfig } from "@earendil-works/pi-mcp";

import type { McpApproval, McpExposure } from "../lib/agent/protocol";

export const MCP_EXPOSURES: readonly McpExposure[] = ["codemode", "deferred", "direct", "hidden"];
export const MCP_APPROVALS: readonly McpApproval[] = ["never", "review"];
/** Older exposure names pi accepts, replaced by their current name when validated. */
const EXPOSURE_ALIASES: Record<string, McpExposure> = { "codemode-deferred": "codemode" };
/** Server names: letters, digits, `_` and `-` (pi-mcp's rule), as the settings page may write them. */
export const MCP_SERVER_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** pi's and CapyDesk's fields on top of pi-mcp's shared shape. */
export interface McpEntryFields {
  exposure?: McpExposure;
  toolExposure?: Record<string, McpExposure>;
  /** CapyDesk: `never` lets the server's tools run without approval. */
  approval?: McpApproval;
  /** CapyDesk: per tool name or `*` pattern. */
  toolApproval?: Record<string, McpApproval>;
  /** pi: an HTTP server that gets the credential of a model provider. */
  auth?: { provider: string };
}

export type McpEntry = McpServerConfig & McpEntryFields & Record<string, unknown>;
export type ValidatedEntry = { kind: "stdio" | "http"; config: McpEntry };

/** A server as the gateway hands it to a CapySpark process: validated, with `${VAR}` and `!command` values resolved. */
export interface McpResolvedServer {
  name: string;
  description?: string;
  /** Per-request timeout in seconds (default 60). */
  timeout?: number;
  exposure?: McpExposure;
  toolExposure?: Record<string, McpExposure>;
  approval?: McpApproval;
  toolApproval?: Record<string, McpApproval>;
  transport:
    | { type: "stdio"; command: string; args: string[]; env: Record<string, string>; cwd?: string }
    /** `oauth`: tokens come from the gateway (mcp.authorize); `provider`: a model provider's credential, the same way. */
    | { type: "http"; url: string; headers: Record<string, string>; auth: "none" | "oauth" | "provider" };
  /** Why it cannot connect (a value that did not resolve). */
  error?: string;
}

/** The gateway's reply to `mcp.config`. */
export interface McpConfigReply {
  servers: McpResolvedServer[];
  /** Invalid entries and other problems, reported to the user once. */
  errors: string[];
  /** Where server log messages go (`<capySparkDir>/mcp.log`). */
  logPath: string;
}

/** The gateway's reply to `mcp.authorize`. */
export interface McpAuthorizeReply {
  token?: string;
  /** The user has to sign in (again) on the settings page. */
  signIn?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A `*` pattern of tool names (as `toolExposure` and `--tools` take them). */
export function toolPattern(pattern: string): RegExp {
  return new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
}

/** The value for a tool: its exact name first, else the first matching pattern. */
function lookup<T>(overrides: Record<string, T> | undefined, tool: string): T | undefined {
  if (!overrides) return undefined;
  if (Object.prototype.hasOwnProperty.call(overrides, tool)) return overrides[tool];
  for (const [pattern, value] of Object.entries(overrides)) {
    if (pattern.includes("*") && toolPattern(pattern).test(tool)) return value;
  }
  return undefined;
}

type ToolSettings = Pick<McpEntryFields, "exposure" | "toolExposure" | "approval" | "toolApproval">;

/** Exposure of one tool as configured: its `toolExposure` entry, else the server's (pi's default `codemode`). */
export function toolExposure(config: ToolSettings, tool: string): McpExposure {
  return lookup(config.toolExposure, tool) ?? config.exposure ?? "codemode";
}

/** How CapySpark exposes it: there is no code mode, so `codemode` tools are found with `tool_search`. */
export function capySparkExposure(exposure: McpExposure): Exclude<McpExposure, "codemode"> {
  return exposure === "codemode" ? "deferred" : exposure;
}

/** Whether calls of one tool are approved (`review`) or not (`never`). */
export function toolApproval(config: ToolSettings, tool: string): McpApproval {
  return lookup(config.toolApproval, tool) ?? config.approval ?? "review";
}

/** Exposures the server's tools can have, known from its config before it connects. */
export function configuredExposures(config: ToolSettings): Set<McpExposure> {
  return new Set([config.exposure ?? "codemode", ...Object.values(config.toolExposure ?? {})]);
}

/** Some tools are declared to the model right away. */
export function hasDirectTools(config: ToolSettings): boolean {
  return configuredExposures(config).has("direct");
}

/** Some tools are found with `tool_search`. */
export function hasDeferredTools(config: ToolSettings): boolean {
  const exposures = configuredExposures(config);
  return exposures.has("codemode") || exposures.has("deferred");
}

/** HTTP servers sign in with OAuth unless they send an `Authorization` header or use `auth.provider` (pi's rule). */
export function usesOAuth(entry: ValidatedEntry): boolean {
  if (entry.kind !== "http" || entry.config.auth) return false;
  return !Object.keys((entry.config as { headers?: Record<string, string> }).headers ?? {}).some((header) => header.toLowerCase() === "authorization");
}

/**
 * pi's check of `oauth.callbackUrl` for `clientRegistration: "cimd"`. CapySpark has
 * no Client ID Metadata Document, so such a sign-in fails later with pi-mcp's
 * message, but the entry stays valid (pi accepts it).
 */
function metadataDocumentCallback(callbackUrl: string | undefined): string | undefined {
  if (callbackUrl === undefined) return undefined;
  const url = new URL(callbackUrl);
  return url.hostname !== "[::1]" && url.pathname === "/callback"
    ? undefined
    : 'oauth.clientRegistration "cimd" requires oauth.callbackUrl on localhost or 127.0.0.1 with path /callback';
}

function resolveAliases(value: Record<string, unknown>): Record<string, unknown> {
  const resolved = { ...value };
  const alias = (exposure: unknown) => (typeof exposure === "string" ? EXPOSURE_ALIASES[exposure] ?? exposure : exposure);
  if (value.exposure !== undefined) resolved.exposure = alias(value.exposure);
  if (isRecord(value.toolExposure)) {
    resolved.toolExposure = Object.fromEntries(Object.entries(value.toolExposure).map(([tool, exposure]) => [tool, alias(exposure)]));
  }
  return resolved;
}

function checkMap(value: unknown, key: string, allowed: readonly string[]): string | undefined {
  if (value === undefined) return undefined;
  const choices = allowed.map((item) => `"${item}"`).join(", ");
  if (!isRecord(value)) return `${key} must map tool names to one of ${choices}`;
  for (const [tool, entry] of Object.entries(value)) {
    if (typeof entry !== "string" || !allowed.includes(entry)) return `${key} "${tool}" must be one of ${choices}`;
  }
  return undefined;
}

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

/** pi's check of `auth`, which sends a provider's credential to `url`. */
function checkAuth(auth: unknown, url: string): string | undefined {
  if (auth === undefined) return undefined;
  if (!isRecord(auth) || typeof auth.provider !== "string" || !auth.provider) return "auth.provider must be a provider name";
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" && !LOOPBACK_HOSTS.includes(parsed.hostname)) {
    return "auth requires an https URL, or http on localhost, 127.0.0.1, or [::1]";
  }
  return undefined;
}

/**
 * Validate one `mcpServers` entry: pi-mcp's shared fields, pi's `exposure`,
 * `toolExposure` and `auth`, and CapyDesk's `approval` and `toolApproval`.
 * Returns the entry with exposure aliases resolved, or an error message.
 */
export function validateServerEntry(name: string, raw: unknown): ValidatedEntry | string {
  const result = validateMcpServerFields(name, isRecord(raw) ? resolveAliases(raw) : raw, {
    checkMetadataDocumentCallback: metadataDocumentCallback,
  });
  if (result.kind === "invalid") return result.error;
  const config = result.config as McpEntry;
  const exposures = MCP_EXPOSURES.map((value) => `"${value}"`).join(", ");
  const error = (config.exposure !== undefined && !MCP_EXPOSURES.includes(config.exposure) ? `exposure must be one of ${exposures}` : undefined)
    ?? checkMap(config.toolExposure, "toolExposure", MCP_EXPOSURES)
    ?? (config.approval !== undefined && !MCP_APPROVALS.includes(config.approval) ? 'approval must be "never" or "review"' : undefined)
    ?? checkMap(config.toolApproval, "toolApproval", MCP_APPROVALS)
    ?? (result.kind === "http" ? checkAuth(config.auth, String(config.url)) : undefined);
  if (error) return `server "${name}": ${error}`;
  return { kind: result.kind, config };
}
