/**
 * MCP in the model gateway (docs/agent-runtime-design.md, "MCP"): the only
 * process that reads <capySparkDir>/mcp.json, resolves its `${VAR}` and `!command`
 * values and holds the OAuth credentials of HTTP servers (mcp-auth.json).
 *
 *   CapySpark mcp.config { servers? }        the agent's servers, resolved
 *             mcp.authorize { server, … }    the current access token (refreshed on request)
 *   server    mcp.list / mcp.save            the settings page
 *             mcp.login / mcp.logout         OAuth sign-in (pi-mcp's two halves) and sign-out
 *             mcp.test                       connect once and list the tools
 *
 * Adapted from pi-coding-agent (MIT): dist/extensions/mcp/{config,oauth,runtime,cli}.js
 * and dist/core/resolve-config-value.js. Unlike pi, new sign-ins register
 * CapySpark's own client (dynamic registration, client name "CapySpark"), never pi's
 * Client ID Metadata Document.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  McpAuthRequiredError,
  isMcpInputSchemaDeclarable,
  McpClient,
  McpHttpError,
  mcpNamespace,
  StdioTransport,
  StreamableHttpTransport,
  type AuthProvider,
  type McpHttpServerConfig,
  type McpOAuthConfig,
  type McpStdioServerConfig,
  type McpTransport,
} from "@earendil-works/pi-mcp";
import {
  completeMcpSignIn,
  createMcpAuthProvider,
  listenForLoopbackSignIn,
  McpOAuthAuthorizationRequiredError,
  McpSignInCancelledError,
  startMcpSignIn,
  waitForLoopbackSignIn,
  type McpAuthProvider,
  type McpOAuthSettings,
  type OAuthCallbackPage,
  type OAuthChallenge,
} from "@earendil-works/pi-mcp/oauth";

import type { LoginEvent } from "../../lib/agent/capyspark-protocol";
import { MCP_MASKED_VALUE, type McpServerInfo, type McpServerList, type McpTestResult } from "../../lib/agent/protocol";
import {
  MCP_SERVER_NAME,
  toolApproval,
  toolExposure,
  usesOAuth,
  validateServerEntry,
  type McpConfigReply,
  type McpEntry,
  type McpResolvedServer,
  type ValidatedEntry,
} from "../mcp-config";
import { realpathDeep } from "../../lib/workspace/paths";
import { sandboxAvailable, sandboxCommandArgs } from "../../lib/workspace/sandbox";
import { McpCredentialStore } from "./mcp-auth";

type Json = Record<string, unknown>;

/** CapySpark's client identity for dynamic client registration. */
const CLIENT_NAME = "CapySpark";
const DEFAULT_TIMEOUT_SECONDS = 60;
const STDERR_TAIL_CHARS = 2_000;
const CONNECT_RETRY_DELAYS_MS = [250, 1_000];
const COMMAND_TIMEOUT_MS = 10_000;

/** What a sign-in may ask and tell the user, relayed like a provider login (capyspark/gateway.ts). */
export interface McpLoginInteraction {
  signal: AbortSignal;
  prompt(prompt: { type: "manual_code"; message: string; placeholder?: string; signal?: AbortSignal }): Promise<string>;
  notify(event: LoginEvent): void;
}

const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
const stripBom = (text: string) => text.replace(/^﻿/, "");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// --- `${VAR}` and `!command` values (pi's resolve-config-value.js) ----------------------

type TemplatePart = { type: "literal"; value: string } | { type: "env"; name: string };
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_NAME_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*/;

/** `$NAME` and `${NAME}` references; `$$` is a literal `$` and `$!` a literal `!`. */
function parseTemplate(value: string): TemplatePart[] {
  const parts: TemplatePart[] = [];
  const literal = (text: string) => {
    if (!text) return;
    const last = parts[parts.length - 1];
    if (last?.type === "literal") last.value += text;
    else parts.push({ type: "literal", value: text });
  };
  let index = 0;
  while (index < value.length) {
    const dollar = value.indexOf("$", index);
    if (dollar < 0) {
      literal(value.slice(index));
      break;
    }
    literal(value.slice(index, dollar));
    const next = value[dollar + 1];
    if (next === "$" || next === "!") {
      literal(next);
      index = dollar + 2;
      continue;
    }
    if (next === "{") {
      const end = value.indexOf("}", dollar + 2);
      if (end < 0) {
        literal("$");
        index = dollar + 1;
        continue;
      }
      const name = value.slice(dollar + 2, end);
      if (ENV_NAME.test(name)) parts.push({ type: "env", name });
      else literal(value.slice(dollar, end + 1));
      index = end + 1;
      continue;
    }
    const match = value.slice(dollar + 1).match(ENV_NAME_PREFIX);
    if (match) {
      parts.push({ type: "env", name: match[0] });
      index = dollar + 1 + match[0].length;
      continue;
    }
    literal("$");
    index = dollar + 1;
  }
  return parts;
}

/** After a `!command`'s shell exits, how long its output may still arrive. */
const EXIT_GRACE_MS = 100;

/** A shell command's trimmed output; undefined when it failed, printed nothing or ran out of time. */
function runCommand(command: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    let output = "";
    let settled = false;
    // Its own process group, so the timeout also ends what it started (`sleep 99 & echo x`).
    const child = spawn("/bin/sh", ["-c", command], { stdio: ["ignore", "pipe", "ignore"], detached: true });
    const finish = (value: string | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout.destroy();
      resolve(value);
    };
    const killGroup = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    };
    const timer = setTimeout(() => {
      killGroup();
      finish(undefined);
    }, COMMAND_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.on("error", () => finish(undefined));
    // Done when the shell exits, plus a moment for its last output: something it left in the
    // background may hold the pipe open for good.
    child.on("exit", (code) => setTimeout(() => finish(code === 0 ? output.trim() || undefined : undefined), EXIT_GRACE_MS));
    child.on("close", (code) => finish(code === 0 ? output.trim() || undefined : undefined));
  });
}

/**
 * Resolve a config value as pi does: `!command` (the whole value) runs in a
 * shell and gives its output; otherwise environment references are filled in.
 * Fails, naming what is missing, instead of returning an empty value.
 */
export async function resolveConfigValue(value: string, description: string, env: Record<string, string | undefined> = process.env): Promise<string> {
  if (value.startsWith("!")) {
    const output = await runCommand(value.slice(1));
    if (output === undefined) throw new Error(`Failed to resolve ${description} from shell command: ${value.slice(1)}`);
    return output;
  }
  const parts = parseTemplate(value);
  const missing = [...new Set(parts.flatMap((part) => (part.type === "env" && !env[part.name] ? [part.name] : [])))];
  if (missing.length === 1) throw new Error(`Failed to resolve ${description} from environment variable: ${missing[0]}`);
  if (missing.length > 1) throw new Error(`Failed to resolve ${description} from environment variables: ${missing.join(", ")}`);
  return parts.map((part) => (part.type === "literal" ? part.value : env[part.name]!)).join("");
}

async function resolveMap(values: Record<string, string> | undefined, describe: (key: string) => string): Promise<Record<string, string>> {
  const resolved: Record<string, string> = {};
  for (const [key, value] of Object.entries(values ?? {})) resolved[key] = await resolveConfigValue(value, describe(key));
  return resolved;
}

/** `~` and `~/…` name the home directory, as in a shell (pi's rule for command, args and cwd). */
function expandHome(value: string): string {
  if (value === "~") return os.homedir();
  return value.startsWith("~/") ? path.join(os.homedir(), value.slice(2)) : value;
}

// --- mcp.json -----------------------------------------------------------------------------

interface LoadedEntry {
  name: string;
  raw: unknown;
  valid?: ValidatedEntry;
  error?: string;
}

/** Read mcp.json as pi does (plain JSON, BOM stripped). Invalid entries are kept with their error. */
function readConfig(file: string): { entries: LoadedEntry[]; errors: string[] } {
  if (!fs.existsSync(file)) return { entries: [], errors: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(fs.readFileSync(file, "utf8")));
  } catch (error) {
    return { entries: [], errors: [`${file}: ${errorMessage(error)}`] };
  }
  if (!isRecord(parsed) || (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers))) {
    return { entries: [], errors: [`${file}: expected an object with an "mcpServers" object`] };
  }
  const entries: LoadedEntry[] = [];
  for (const [name, raw] of Object.entries((parsed.mcpServers ?? {}) as Json)) {
    const valid = validateServerEntry(name, raw);
    if (typeof valid === "string") {
      entries.push({ name, raw, error: valid });
      continue;
    }
    // Names that differ only in `-` and `_` would share a namespace.
    const clash = entries.find((other) => other.valid && mcpNamespace(other.name) === mcpNamespace(name));
    if (clash) {
      entries.push({ name, raw, error: `server "${name}" conflicts with "${clash.name}"` });
      continue;
    }
    entries.push({ name, raw, valid });
  }
  return { entries, errors: [] };
}

/**
 * Let `edit` change the `mcpServers` of mcp.json (an empty config when
 * missing) and write it back with its indentation when it returns true. Other
 * content is kept (pi's `editMcpServers`).
 */
function editServers(file: string, edit: (servers: Json | undefined, parsed: Json) => boolean) {
  const text = fs.existsSync(file) ? stripBom(fs.readFileSync(file, "utf8")) : undefined;
  let parsed: unknown;
  try {
    parsed = text === undefined ? {} : JSON.parse(text);
  } catch (error) {
    throw new Error(`mcp.json 不是有效的 JSON，请先手工修正：${errorMessage(error)}`);
  }
  if (!isRecord(parsed) || (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers))) {
    throw new Error('mcp.json 的内容应是带有 "mcpServers" 对象的 JSON 对象，请先手工修正。');
  }
  const servers = isRecord(parsed.mcpServers) ? parsed.mcpServers : undefined;
  if (!edit(servers, parsed)) return;
  const indent = (text && /^([ \t]+)\S/m.exec(text)?.[1]) || "  ";
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // The file may hold credentials: new files are private.
  fs.writeFileSync(file, `${JSON.stringify(parsed, null, indent)}\n`, { mode: 0o600 });
}

// --- what the settings page sees ---------------------------------------------------------------

/** Values that name a variable or a command are no secret themselves; literal ones may be. */
const isReference = (value: string) => value.startsWith("!") || /\$\{?[A-Za-z_]/.test(value);
const SECRET_NAME = /key|token|secret|pass|auth|cred|cookie|session|private/i;

function maskMap(values: unknown, all: boolean): unknown {
  if (!isRecord(values)) return values;
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [
    key,
    typeof value === "string" && value && !isReference(value) && (all || SECRET_NAME.test(key)) ? MCP_MASKED_VALUE : value,
  ]));
}

/** The entry without literal secrets: every literal header value, env values with secret-like names, oauth.clientSecret. */
function maskEntry(raw: unknown): Json {
  if (!isRecord(raw)) return {};
  const entry: Json = structuredClone(raw);
  if (entry.env !== undefined) entry.env = maskMap(entry.env, false);
  if (entry.headers !== undefined) entry.headers = maskMap(entry.headers, true);
  if (isRecord(entry.oauth) && typeof entry.oauth.clientSecret === "string" && !isReference(entry.oauth.clientSecret)) {
    entry.oauth = { ...entry.oauth, clientSecret: MCP_MASKED_VALUE };
  }
  return entry;
}

const COMMAND_REFUSED = "网页上不能写入以 ! 开头的命令值；需要时请直接编辑 mcp.json。";

/** Masked values back to what is stored; new `!command` values are refused (as for API keys). */
function unmaskValue(value: unknown, stored: unknown, label: string): unknown {
  if (value === MCP_MASKED_VALUE) {
    if (typeof stored !== "string") throw new Error(`请重新填写“${label}”的值。`);
    return stored;
  }
  if (typeof value === "string" && value.startsWith("!") && value !== stored) throw new Error(COMMAND_REFUSED);
  return value;
}

function unmaskEntry(entry: Json, existing: Json | undefined): Json {
  const next: Json = structuredClone(entry);
  for (const field of ["env", "headers"] as const) {
    if (!isRecord(next[field])) continue;
    const stored = isRecord(existing?.[field]) ? (existing[field] as Json) : {};
    next[field] = Object.fromEntries(Object.entries(next[field] as Json).map(([key, value]) => [key, unmaskValue(value, stored[key], key)]));
  }
  if (isRecord(next.oauth) && next.oauth.clientSecret !== undefined) {
    const stored = isRecord(existing?.oauth) ? (existing.oauth as Json).clientSecret : undefined;
    next.oauth = { ...next.oauth, clientSecret: unmaskValue(next.oauth.clientSecret, stored, "oauth.clientSecret") };
  }
  if (next.enabled === true) delete next.enabled;
  return next;
}

function summary(raw: unknown): string {
  if (!isRecord(raw)) return "";
  if (typeof raw.url === "string") return raw.url;
  const args = Array.isArray(raw.args) ? raw.args.filter((arg): arg is string => typeof arg === "string") : [];
  return [typeof raw.command === "string" ? raw.command : "", ...args].join(" ").trim();
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** The browser page after the OAuth redirect to the loopback callback. */
function callbackPage(page: OAuthCallbackPage): string {
  const [title, body] = page.ok
    ? ["已登录 MCP 服务器", "可以关闭这个页面，回到 CapyDesk。"]
    : ["登录失败", `${page.message}${page.details ? `\n${page.details}` : ""}`];
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head>`
    + `<body style="font-family:system-ui,sans-serif;margin:3rem auto;max-width:32rem;color:#222"><h1 style="font-size:1.25rem">${escapeHtml(title)}</h1>`
    + `<p style="white-space:pre-wrap">${escapeHtml(body)}</p></body></html>`;
}

// --- the service -------------------------------------------------------------------------------

export class McpService {
  readonly configPath: string;
  readonly logPath: string;
  readonly credentials: McpCredentialStore;
  /** Auth providers of OAuth servers, so concurrent refreshes in this process share one. */
  private readonly authProviders = new Map<string, { key: string; provider: McpAuthProvider }>();
  /** The last OAuth challenge of each server (its resource metadata and scope), for the next sign-in. */
  private readonly challenges = new Map<string, OAuthChallenge>();

  constructor(private readonly options: {
    capySparkDir: string;
    /** CapyDesk's state directory: hidden from the sandbox "测试连接" runs stdio servers in. */
    stateDir?: string;
    version: string;
    log(message: string): void;
    /** A model provider's current credential, for servers with `auth.provider`. */
    providerToken(provider: string): Promise<string | undefined>;
  }) {
    this.configPath = path.join(options.capySparkDir, "mcp.json");
    this.logPath = path.join(options.capySparkDir, "mcp.log");
    this.credentials = new McpCredentialStore(options.capySparkDir);
  }

  /**
   * `mcp.*` requests. CapySpark processes (`admin` false) may only ask for their
   * configuration and access tokens; sign-in (mcp.login) is routed by
   * capyspark/gateway.ts, which owns the login channel.
   */
  /**
   * `allowed`: the servers a CapySpark process's agent may use (from its token);
   * undefined for the server and for agents that use every enabled one.
   */
  async request(record: Json, admin: boolean, allowed?: string[]): Promise<unknown> {
    const server = String(record.server ?? "");
    switch (record.type) {
      case "mcp.config": {
        const requested = Array.isArray(record.servers) ? record.servers.map(String) : undefined;
        return this.config(allowed ? (requested ?? allowed).filter((name) => allowed.includes(name)) : requested);
      }
      case "mcp.authorize":
        if (allowed && !allowed.includes(server)) throw new Error(`MCP server "${server}" is not one of this agent's servers.`);
        return this.authorize(server, record);
    }
    if (!admin) throw new Error(`unknown request ${String(record.type)}`);
    switch (record.type) {
      case "mcp.list":
        return this.list();
      case "mcp.save":
        return this.save(String(record.name ?? ""), isRecord(record.entry) ? record.entry : null);
      case "mcp.logout":
        return this.logout(server);
      case "mcp.test":
        return this.test(server);
      default:
        throw new Error(`unknown request ${String(record.type)}`);
    }
  }

  private find(name: string): LoadedEntry | undefined {
    return readConfig(this.configPath).entries.find((entry) => entry.name === name);
  }

  /** A valid entry, or an error the settings page can show. */
  private valid(name: string): ValidatedEntry {
    const entry = this.find(name);
    if (!entry) throw new Error(`mcp.json 里没有服务器“${name}”。`);
    if (!entry.valid) throw new Error(entry.error ?? `服务器“${name}”的配置无效。`);
    return entry.valid;
  }

  /** The servers an agent uses (all enabled ones without a list, none for []), resolved. */
  async config(servers?: string[]): Promise<McpConfigReply> {
    const loaded = readConfig(this.configPath);
    const errors = [...loaded.errors];
    const wanted = servers ? new Set(servers) : null;
    const resolved: McpResolvedServer[] = [];
    for (const entry of loaded.entries) {
      if (wanted && !wanted.has(entry.name)) continue;
      if (!entry.valid) {
        errors.push(`mcp.json: ${entry.error}`);
        continue;
      }
      if (entry.valid.config.enabled === false) continue;
      resolved.push(await this.resolve(entry.name, entry.valid));
    }
    for (const name of wanted ?? []) {
      if (!loaded.entries.some((entry) => entry.name === name)) errors.push(`MCP server "${name}" is not in mcp.json.`);
    }
    return { servers: resolved, errors, logPath: this.logPath };
  }

  /** An entry with its values resolved; a value that does not resolve becomes the server's `error`. */
  private async resolve(name: string, entry: ValidatedEntry): Promise<McpResolvedServer> {
    const { config } = entry;
    const base = {
      name,
      ...(config.description?.trim() ? { description: config.description.trim() } : {}),
      ...(config.timeout !== undefined ? { timeout: config.timeout } : {}),
      ...(config.exposure ? { exposure: config.exposure } : {}),
      ...(config.toolExposure ? { toolExposure: config.toolExposure } : {}),
      ...(config.approval ? { approval: config.approval } : {}),
      ...(config.toolApproval ? { toolApproval: config.toolApproval } : {}),
    };
    if (entry.kind === "stdio") {
      const stdio = config as McpStdioServerConfig;
      let env: Record<string, string> = {};
      let error: string | undefined;
      try {
        env = await resolveMap(stdio.env, (key) => `MCP server "${name}" env "${key}"`);
      } catch (failure) {
        error = errorMessage(failure);
      }
      return {
        ...base,
        transport: {
          type: "stdio",
          command: expandHome(stdio.command),
          args: (stdio.args ?? []).map(expandHome),
          env,
          ...(stdio.cwd ? { cwd: expandHome(stdio.cwd) } : {}),
        },
        ...(error ? { error } : {}),
      };
    }
    const http = config as McpHttpServerConfig & McpEntry;
    let headers: Record<string, string> = {};
    let error: string | undefined;
    try {
      headers = await resolveMap(http.headers, (key) => `MCP server "${name}" header "${key}"`);
    } catch (failure) {
      error = errorMessage(failure);
    }
    const auth = http.auth?.provider ? "provider" : usesOAuth(entry) ? "oauth" : "none";
    return { ...base, transport: { type: "http", url: http.url, headers, auth }, ...(error ? { error } : {}) };
  }

  /** The client settings of an OAuth server (pi's `oauthSettings`), with its secret resolved. */
  private async oauthSettings(name: string, entry: ValidatedEntry): Promise<McpOAuthSettings> {
    const oauth = (entry.config.oauth ?? {}) as McpOAuthConfig;
    return {
      clientId: oauth.clientId,
      clientSecret: oauth.clientSecret === undefined ? undefined : await resolveConfigValue(oauth.clientSecret, `MCP server "${name}" oauth.clientSecret`),
      callbackPort: oauth.callbackPort,
      callbackUrl: oauth.callbackUrl,
      scope: oauth.scope,
      clientName: oauth.clientName,
      clientRegistration: oauth.clientRegistration,
      authServerMetadataUrl: oauth.authServerMetadataUrl ? new URL(oauth.authServerMetadataUrl) : undefined,
    };
  }

  /** pi-mcp's auth provider for an OAuth server: sends the stored token, refreshes it, never starts a sign-in. */
  private async authProvider(name: string, entry: ValidatedEntry): Promise<McpAuthProvider> {
    const url = String(entry.config.url);
    const key = JSON.stringify([url, entry.config.oauth ?? null]);
    const cached = this.authProviders.get(name);
    if (cached?.key === key) return cached.provider;
    const settings = await this.oauthSettings(name, entry);
    const provider = createMcpAuthProvider({
      serverUrl: url,
      store: this.credentials.forServer(name, url),
      settings: () => settings,
      clientName: CLIENT_NAME,
      onChallenge: (challenge) => this.challenges.set(name, challenge),
    });
    this.authProviders.set(name, { key, provider });
    return provider;
  }

  /**
   * The access token a CapySpark process sends to an HTTP server. With `refresh`
   * (the server answered 401, or 403 asking for more scope), the stored tokens
   * are refreshed first, under the refresh lock. Refresh tokens never leave
   * the gateway.
   */
  async authorize(name: string, record: Json): Promise<{ token?: string; signIn?: boolean }> {
    const found = this.find(name);
    if (!found?.valid || found.valid.config.enabled === false) throw new Error(`MCP server "${name}" is not configured.`);
    const entry = found.valid;
    if (entry.kind !== "http") return {};
    const provider = entry.config.auth?.provider;
    if (provider) {
      // The model runtime refreshes provider OAuth tokens itself; a rejected token that stays the same needs a sign-in.
      const token = await this.options.providerToken(provider);
      if (record.refresh && (!token || token === record.token)) return { signIn: true };
      return token ? { token } : {};
    }
    if (!usesOAuth(entry)) return {};
    const auth = await this.authProvider(name, entry);
    if (record.refresh) {
      const headers: Record<string, string> = typeof record.wwwAuthenticate === "string" ? { "www-authenticate": record.wwwAuthenticate } : {};
      const status = record.status === 403 ? 403 : 401;
      try {
        await auth.onUnauthorized!({
          response: new Response(null, { status, headers }),
          serverUrl: new URL(String(entry.config.url)),
          fetch: globalThis.fetch,
          token: typeof record.token === "string" ? record.token : undefined,
        });
      } catch (error) {
        if (error instanceof McpOAuthAuthorizationRequiredError) return { signIn: true };
        throw error;
      }
    }
    const token = await auth.token();
    return token ? { token } : {};
  }

  /** Every entry of mcp.json for the settings page, secrets masked. */
  list(): McpServerList {
    const loaded = readConfig(this.configPath);
    const servers = loaded.entries.map((entry): McpServerInfo => {
      const raw = isRecord(entry.raw) ? entry.raw : {};
      const config = entry.valid?.config;
      const oauth = entry.valid ? usesOAuth(entry.valid) : false;
      const url = typeof raw.url === "string" ? raw.url : undefined;
      const description = typeof raw.description === "string" && raw.description.trim() ? raw.description.trim() : undefined;
      return {
        name: entry.name,
        transport: entry.valid?.kind ?? null,
        enabled: raw.enabled !== false,
        exposure: config?.exposure ?? "codemode",
        ...(config?.toolExposure ? { toolExposure: config.toolExposure } : {}),
        approval: config?.approval ?? "review",
        ...(config?.toolApproval ? { toolApproval: config.toolApproval } : {}),
        ...(description ? { description } : {}),
        summary: summary(raw),
        entry: maskEntry(raw),
        oauth,
        signedIn: Boolean(oauth && url && this.credentials.tokens(entry.name, url)?.access_token),
        ...(config?.auth?.provider ? { authProvider: config.auth.provider } : {}),
        ...(entry.error ? { error: entry.error } : {}),
      };
    });
    return { servers, errors: loaded.errors, path: this.configPath };
  }

  /** Add, replace (`entry`) or remove (null) one server; the rest of mcp.json is kept. */
  save(name: string, entry: Json | null): McpServerList {
    if (!MCP_SERVER_NAME.test(name)) throw new Error("服务器名称只能包含字母、数字、_ 和 -，最多 64 个字符。");
    editServers(this.configPath, (servers, parsed) => {
      if (entry === null) {
        if (!servers || !(name in servers)) return false;
        delete servers[name];
        return true;
      }
      const existing = servers?.[name];
      const next = unmaskEntry(entry, isRecord(existing) ? existing : undefined);
      const valid = validateServerEntry(name, next);
      if (typeof valid === "string") throw new Error(valid);
      const clash = Object.keys(servers ?? {}).find((other) => other !== name && mcpNamespace(other) === mcpNamespace(name));
      if (clash) throw new Error(`“${name}”和“${clash}”只差 - 和 _，不能同时存在。`);
      const target = servers ?? {};
      target[name] = next;
      parsed.mcpServers = target;
      return true;
    });
    this.options.log(`mcp.json: ${entry ? "saved" : "removed"} server ${name}`);
    return this.list();
  }

  /** The URL of an OAuth server, or an error for the settings page. */
  private oauthServer(name: string): { entry: ValidatedEntry; url: string } {
    const entry = this.valid(name);
    if (entry.kind === "http" && entry.config.auth?.provider) {
      throw new Error(`服务器“${name}”使用模型服务商“${entry.config.auth.provider}”的凭据，请在模型服务里登录这个服务商。`);
    }
    if (!usesOAuth(entry)) throw new Error(`服务器“${name}”不使用 OAuth 登录（只有没有 Authorization 请求头的 HTTP 服务器使用）。`);
    return { entry, url: String(entry.config.url) };
  }

  /**
   * Sign in with pi-mcp's two halves: refresh the stored tokens if possible,
   * else show the authorization URL and take the response from the loopback
   * callback on this machine or from a pasted redirect URL, then exchange the code.
   */
  async login(name: string, interaction: McpLoginInteraction): Promise<McpServerList> {
    const { entry, url } = this.oauthServer(name);
    const store = this.credentials.forServer(name, url);
    const settings = await this.oauthSettings(name, entry);
    const { signal } = interaction;
    const { callback, redirectUrl } = await listenForLoopbackSignIn({ serverUrl: url, store, settings, renderPage: callbackPage });
    try {
      const signIn = { serverUrl: url, store, settings, redirectUrl, challenge: this.challenges.get(name), signal, clientName: CLIENT_NAME };
      interaction.notify({ type: "progress", message: "正在联系授权服务器…" });
      const started = await startMcpSignIn(signIn);
      if (started.kind === "redirect") {
        interaction.notify({
          type: "auth_url",
          url: started.authorizationUrl,
          instructions: `在打开的页面里批准访问 MCP 服务器“${name}”。`,
        });
        const response = await waitForLoopbackSignIn({
          callback,
          authorization: started,
          promptForRedirectUrl: (promptSignal) => interaction.prompt({
            type: "manual_code",
            message: "回调网址（登录后浏览器地址栏里的网址）",
            placeholder: "http://127.0.0.1:…/callback?code=…",
            signal: promptSignal,
          }),
          signal,
        });
        interaction.notify({ type: "progress", message: "正在完成登录…" });
        await completeMcpSignIn({ ...signIn, authorization: started, response });
      }
      this.challenges.delete(name);
      this.authProviders.delete(name);
      this.options.log(`signed in to MCP server ${name}`);
    } catch (error) {
      if (error instanceof McpSignInCancelledError || signal.aborted) throw new Error("已取消登录。");
      throw error;
    } finally {
      await callback.close();
    }
    return this.list();
  }

  /** Delete a server's stored OAuth credentials. */
  async logout(name: string): Promise<McpServerList & { removed: boolean }> {
    const { url } = this.oauthServer(name);
    const removed = await this.credentials.remove(name, url);
    this.authProviders.delete(name);
    return { ...this.list(), removed };
  }

  /**
   * bwrap arguments for testing a stdio server in a throwaway sandbox (an
   * agent's with the `confirm` boundary and no workspaces: the system and
   * the home directory read-only, the state directory hidden, a private
   * /tmp), or null without bubblewrap.
   */
  private testSandbox(cwd: string): string[] | null {
    const { stateDir } = this.options;
    if (!stateDir || !sandboxAvailable()) return null;
    const root = path.join(stateDir, "run", "mcp-test");
    const tmpDir = path.join(root, "tmp");
    const homeDir = path.join(root, "home");
    for (const dir of [tmpDir, homeDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return sandboxCommandArgs({
      mode: "confirm",
      workspaces: [],
      stateDir: realpathDeep(stateDir),
      home: realpathDeep(os.homedir()),
      tmpDir,
      homeDir,
    }, cwd);
  }

  /**
   * Connect once and list the tools, like `pi mcp list` for one server. A stdio
   * server runs in a throwaway sandbox when bubblewrap is there
   * (`testSandbox`), otherwise unconfined in the gateway; the result says which.
   */
  async test(name: string): Promise<McpTestResult> {
    const entry = this.valid(name);
    const resolved = await this.resolve(name, entry);
    const transport = resolved.transport;
    const cwd = transport?.type === "stdio" ? path.resolve(os.homedir(), transport.cwd ?? ".") : os.homedir();
    const sandbox = transport?.type === "stdio" ? this.testSandbox(cwd) : null;
    const sandboxed = sandbox !== null;
    if (resolved.error) return { ok: false, tools: [], resources: false, error: resolved.error, sandboxed };
    const timeoutMs = (resolved.timeout ?? DEFAULT_TIMEOUT_SECONDS) * 1000;
    let authProvider: AuthProvider | undefined;
    if (transport.type === "http" && transport.auth === "oauth") authProvider = await this.authProvider(name, entry);
    if (transport.type === "http" && transport.auth === "provider") {
      const provider = String(entry.config.auth?.provider);
      authProvider = { token: () => this.options.providerToken(provider) };
    }
    const retries = transport.type === "http" ? CONNECT_RETRY_DELAYS_MS : [];
    for (let attempt = 0; ; attempt++) {
      const client = new McpClient({ name: CLIENT_NAME, version: this.options.version, requestTimeoutMs: timeoutMs });
      let created: McpTransport | undefined;
      try {
        created = transport.type === "stdio"
          ? new StdioTransport({
            command: sandbox ? "bwrap" : transport.command,
            args: sandbox ? [...sandbox, transport.command, ...transport.args] : transport.args,
            env: transport.env,
            cwd,
            stderr: "pipe",
          })
          : new StreamableHttpTransport({ url: transport.url, headers: transport.headers, authProvider });
        await client.connect(created);
        const tools = client.serverCapabilities?.tools ? await client.listTools() : [];
        const instructions = client.instructions?.trim().split("\n", 1)[0];
        return {
          ok: true,
          tools: tools.map((tool) => ({
            name: tool.name,
            ...(tool.description?.trim() ? { description: tool.description.trim().split("\n", 1)[0] } : {}),
            exposure: toolExposure(resolved, tool.name),
            approval: toolApproval(resolved, tool.name),
            ...(isMcpInputSchemaDeclarable(tool.inputSchema) ? {} : { undeclarable: true }),
          })),
          resources: client.serverCapabilities?.resources !== undefined,
          ...(instructions ? { instructions } : {}),
          sandboxed,
        };
      } catch (error) {
        const transient = error instanceof TypeError || (error instanceof McpHttpError && (error.status === 408 || error.status === 429 || (error.status >= 500 && error.status !== 501)));
        const delay = retries[attempt];
        if (transient && delay !== undefined) {
          await client.close().catch(() => {});
          await sleep(delay);
          continue;
        }
        const signIn = error instanceof McpOAuthAuthorizationRequiredError || (authProvider !== undefined && error instanceof McpAuthRequiredError);
        const stderr = created instanceof StdioTransport ? created.stderr.trim().slice(-STDERR_TAIL_CHARS) : "";
        return {
          ok: false,
          tools: [],
          resources: false,
          error: signIn ? "需要先登录这个服务器。" : stderr ? `${errorMessage(error)}\n${stderr}` : errorMessage(error),
          ...(signIn ? { signIn: true } : {}),
          sandboxed,
        };
      } finally {
        await client.close().catch(() => {});
      }
    }
  }
}
