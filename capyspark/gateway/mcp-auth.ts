/**
 * OAuth credentials of MCP servers in <capySparkDir>/mcp-auth.json, in pi's format
 * so sign-ins made in pi keep working (docs/agent-runtime-design.md, "MCP" →
 * "OAuth"). Adapted from pi-coding-agent (MIT): dist/extensions/mcp/oauth.js
 * and the file backend of dist/core/auth-storage.js.
 *
 * - One pi-mcp `McpOAuthState` per server, keyed `mcp__<server>|<url>`; pi's
 *   older key, the URL alone, is taken over by the first server that loads it.
 * - Every read-modify-write holds the file lock pi uses (proper-lockfile's
 *   protocol: a `<file>.lock` directory, stale after 10 s), so pi processes
 *   and the gateway can share the file.
 * - Refreshes hold a lock per server (`mcp-auth-refresh-<hash>.lock` in the
 *   directory, stale after 20 s, waited for up to 25 s), so two processes
 *   never spend the same rotating refresh token.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { mcpNamespace } from "@earendil-works/pi-mcp";
import { McpRefreshLockBusyError, type McpOAuthServerStore, type McpOAuthState, type OAuthTokens } from "@earendil-works/pi-mcp/oauth";

const FILE_LOCK_STALE_MS = 10_000;
const FILE_LOCK_ATTEMPTS = 50;
const FILE_LOCK_RETRY_MS = 20;
const REFRESH_LOCK_STALE_MS = 20_000;
const REFRESH_LOCK_WAIT_MS = 25_000;
const REFRESH_LOCK_RETRY_MS = 100;

type States = Record<string, McpOAuthState>;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class LockBusyError extends Error {
  readonly code = "ELOCKED";
}

/**
 * Take a proper-lockfile style lock: create the `lockPath` directory, take over
 * one whose mtime is older than `staleMs`, and keep the mtime fresh while held.
 * Throws `LockBusyError` after `attempts` tries `retryMs` apart.
 */
async function acquire(lockPath: string, { staleMs, attempts, retryMs }: { staleMs: number; attempts: number; retryMs: number }): Promise<() => Promise<void>> {
  for (let attempt = 1; ; attempt++) {
    try {
      await fs.promises.mkdir(lockPath);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (attempt >= attempts) throw new LockBusyError(`${lockPath} is held by another process`);
      const stat = await fs.promises.stat(lockPath).catch(() => null);
      if (!stat || stat.mtimeMs < Date.now() - staleMs) {
        // Gone meanwhile, or left by a process that stopped renewing it: take it over.
        await fs.promises.rm(lockPath, { recursive: true, force: true }).catch(() => {});
        continue;
      }
      await sleep(retryMs);
    }
  }
  const timer = setInterval(() => {
    const now = new Date();
    fs.promises.utimes(lockPath, now, now).catch(() => {});
  }, staleMs / 2);
  timer.unref?.();
  return async () => {
    clearInterval(timer);
    await fs.promises.rm(lockPath, { recursive: true, force: true }).catch(() => {});
  };
}

function parseStates(content: string | undefined): States {
  if (!content?.trim()) return {};
  const parsed = JSON.parse(content.replace(/^﻿/, "")) as unknown;
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as States) : {};
}

const serialize = (states: States) => `${JSON.stringify(states, null, 2)}\n`;

/** pi's keys of a server's state: by name and URL, and the legacy one by URL alone. */
function storeKeys(name: string, serverUrl: string) {
  const legacyKey = String(new URL(serverUrl));
  return { key: `${mcpNamespace(name)}|${legacyKey}`, legacyKey };
}

export class McpCredentialStore {
  readonly file: string;

  constructor(private readonly dir: string) {
    this.file = path.join(dir, "mcp-auth.json");
  }

  /** Read and maybe rewrite the file under pi's file lock. */
  private async withFileLock<T>(fn: (states: States) => { result: T; next?: States }): Promise<T> {
    await fs.promises.mkdir(this.dir, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(this.file)) {
      try {
        fs.writeFileSync(this.file, "{}", { encoding: "utf-8", mode: 0o600, flag: "wx" });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    // proper-lockfile locks the resolved file, so symlinked aliases share one lock.
    const release = await acquire(`${fs.realpathSync(this.file)}.lock`, { staleMs: FILE_LOCK_STALE_MS, attempts: FILE_LOCK_ATTEMPTS, retryMs: FILE_LOCK_RETRY_MS });
    try {
      const { result, next } = fn(parseStates(fs.readFileSync(this.file, "utf-8")));
      if (next) fs.writeFileSync(this.file, serialize(next), { encoding: "utf-8", mode: 0o600 });
      return result;
    } finally {
      await release();
    }
  }

  /** The state store of one server, for pi-mcp's sign-in and auth provider. */
  forServer(name: string, serverUrl: string): McpOAuthServerStore {
    const { key, legacyKey } = storeKeys(name, serverUrl);
    return {
      // The first server to load legacy state takes it over; others with the same URL sign in again.
      load: () => this.withFileLock((states) => {
        if (states[key] || !states[legacyKey]) return { result: states[key] };
        const next = { ...states, [key]: states[legacyKey] };
        delete next[legacyKey];
        return { result: next[key], next };
      }),
      save: (state) => this.withFileLock((states) => ({ result: undefined, next: { ...states, [key]: state } })),
      withRefreshLock: (fn) => this.withRefreshLock(key, fn),
    };
  }

  /** A lock per server around a refresh; `McpRefreshLockBusyError` when another process holds it for the whole wait. */
  private async withRefreshLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    await fs.promises.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const hash = createHash("sha256").update(key).digest("hex").slice(0, 16);
    const release = await acquire(path.join(this.dir, `mcp-auth-refresh-${hash}.lock`), {
      staleMs: REFRESH_LOCK_STALE_MS,
      attempts: REFRESH_LOCK_WAIT_MS / REFRESH_LOCK_RETRY_MS,
      retryMs: REFRESH_LOCK_RETRY_MS,
    }).catch((error) => {
      throw error instanceof LockBusyError ? new McpRefreshLockBusyError() : error;
    });
    try {
      return await fn();
    } finally {
      await release();
    }
  }

  /** The stored tokens of a server, without taking over legacy state (for the settings page). */
  tokens(name: string, serverUrl: string): OAuthTokens | undefined {
    const { key, legacyKey } = storeKeys(name, serverUrl);
    try {
      const states = parseStates(fs.existsSync(this.file) ? fs.readFileSync(this.file, "utf-8") : undefined);
      return (states[key] ?? states[legacyKey])?.tokens;
    } catch {
      return undefined;
    }
  }

  /** Delete a server's credentials (and legacy state it would take over); whether there were any. */
  remove(name: string, serverUrl: string): Promise<boolean> {
    const { key, legacyKey } = storeKeys(name, serverUrl);
    return this.withFileLock((states) => {
      const stored = key in states ? key : legacyKey in states ? legacyKey : undefined;
      if (!stored) return { result: false };
      const next = { ...states };
      delete next[stored];
      return { result: true, next };
    });
  }
}
