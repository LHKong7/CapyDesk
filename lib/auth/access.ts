/**
 * The access code for a CapyDesk reachable from the internet
 * (docs/remote-access.md).
 *
 * With CAPYDESK_ACCESS_CODE set, every request to the server needs a
 * session: pages, API routes, screenshots (/agent-images/) and the /agent
 * and /websockify WebSockets. Without one, a page redirects to /login and
 * everything else gets 401. The login page sends the code to
 * POST /api/auth/login, which answers with a signed session cookie
 * (HttpOnly, SameSite=Lax, Secure over HTTPS) that lasts
 * CAPYDESK_SESSION_DAYS (7 by default).
 *
 * - The code is compared by its SHA-256 digest, in constant time, and never
 *   reaches a child process: `fromEnv` removes it from the environment.
 * - Attempts are limited per client address (5 per 15 minutes) and in total
 *   (50 per hour, not counting local requests), and are counted before the
 *   code is checked, so parallel requests can't slip past the limit.
 * - The code is only accepted over HTTPS, or from this machine itself (an SSH
 *   tunnel, a reverse proxy here that says it served HTTPS).
 * - A session is `v1.<expiry>.<nonce>.<HMAC>`, signed with a key derived
 *   from a random secret in the state directory (access/secret, mode 600)
 *   and the code: changing the code, or deleting the secret, signs every
 *   session out. A WebSocket is closed when its session ends.
 *
 * Server-only. Later sign-in methods (an authenticator app's one-time codes)
 * go into `login` next to the code check; sessions and the guard stay.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";
import path from "node:path";
import type { Duplex } from "node:stream";

import { isAllowedOrigin } from "../desktop/origin";

export const SESSION_COOKIE = "capydesk_session";
export const LOGIN_PATH = "/login";
export const AUTH_PATHS = { login: "/api/auth/login", logout: "/api/auth/logout", status: "/api/auth/status" } as const;
export const MIN_CODE_LENGTH = 8;
export const DEFAULT_SESSION_DAYS = 7;
const MAX_SESSION_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 4096;
/** Longest timer Node takes (about 24.8 days); a longer session's socket is checked again then. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export interface Session {
  /** Milliseconds since the epoch; Infinity when no code is required. */
  expiresAt: number;
}

/** What the login page shows for `?error=` (a sign-in that ran without JavaScript). */
export type LoginError = "wrong" | "locked" | "https" | "origin" | "invalid";

const MESSAGES: Record<LoginError, string> = {
  wrong: "访问码不正确。",
  locked: "尝试次数过多，请稍后再试。",
  https: "请通过 HTTPS 打开这个页面：访问码不能用明文 HTTP 发送。",
  origin: "请求来源不被允许。",
  invalid: "请求无效，请重试。",
};

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();

/** A session token that lasts until `expiresAt`. */
export function signSession(key: Buffer, expiresAt: number, nonce = randomBytes(12).toString("base64url")): string {
  const body = `v1.${Math.floor(expiresAt).toString(36)}.${nonce}`;
  return `${body}.${createHmac("sha256", key).update(body).digest("base64url")}`;
}

/** The session a token stands for, if it is signed with `key` and has not expired. */
export function verifySession(key: Buffer, token: string | undefined, now: number): Session | null {
  if (!token || token.length > 256) return null;
  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== "v1") return null;
  const expected = createHmac("sha256", key).update(parts.slice(0, 3).join(".")).digest();
  const given = Buffer.from(parts[3], "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const expiresAt = parseInt(parts[1], 36);
  return Number.isFinite(expiresAt) && expiresAt > now ? { expiresAt } : null;
}

/** One cookie's value from a Cookie header. */
export function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

function sessionCookie(value: string, maxAgeSeconds: number, secure: boolean): string {
  return [
    `${SESSION_COOKIE}=${value}`,
    "Path=/",
    `Max-Age=${maxAgeSeconds}`,
    "HttpOnly",
    "SameSite=Lax",
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}

/** The random secret sessions are signed with (created on first use). */
function readSecret(stateDir: string): Buffer {
  const dir = path.join(stateDir, "access");
  const file = path.join(dir, "secret");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(file, randomBytes(32), { mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const secret = fs.readFileSync(file);
  if (secret.length < 32) throw new Error(`${file} is damaged: delete it (every session signs out) and restart.`);
  return secret;
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

/**
 * Where a login may send the browser afterwards: a path on this server.
 * Anything else ("//evil.example", "/\\evil.example", an absolute URL, the
 * login page itself) becomes "/".
 */
export function safeNext(value: unknown): string {
  if (typeof value !== "string" || value.length > 2048 || !value.startsWith("/")) return "/";
  if (value.startsWith("//") || value.includes("\\") || /[\u0000-\u001f\u007f]/.test(value)) return "/";
  let url: URL;
  try {
    url = new URL(value, "http://capydesk.invalid");
  } catch {
    return "/";
  }
  if (url.origin !== "http://capydesk.invalid" || url.pathname === LOGIN_PATH) return "/";
  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * What the login page needs without a session: the page itself, Next's
 * static files, the brand images (and Next's resized copies of them) and the
 * favicon. In development also Next's other files and its hot reload.
 */
export function isPublicPath(url: URL, dev: boolean): boolean {
  const { pathname } = url;
  if (pathname === LOGIN_PATH || pathname === "/favicon.ico") return true;
  if (pathname.startsWith("/brand/") || pathname.startsWith("/_next/static/")) return true;
  // Shared run reports (lib/report/shares.ts): the unguessable id is the permission.
  if (pathname.startsWith("/share/")) return true;
  // Task webhooks (lib/tasks/webhook.ts): the task's token is the permission.
  if (pathname.startsWith("/api/hooks/")) return true;
  if (pathname === "/_next/image") {
    try {
      const target = new URL(url.searchParams.get("url") ?? "", "http://capydesk.invalid");
      return target.origin === "http://capydesk.invalid" && target.pathname.startsWith("/brand/");
    } catch {
      return false;
    }
  }
  return dev && (pathname.startsWith("/_next/") || pathname.startsWith("/__nextjs"));
}

const header = (value: string | string[] | undefined) => (Array.isArray(value) ? value.join(",") : value ?? "");

function normalizeAddress(address: string): string {
  const plain = address.trim().toLowerCase().replace(/%.*$/, "");
  return plain.startsWith("::ffff:") && isIP(plain.slice(7)) === 4 ? plain.slice(7) : plain;
}

const isLoopback = (address: string) => address === "::1" || (isIP(address) === 4 && address.startsWith("127."));

export interface RequestSource {
  /** The client's address: the peer, or the one a trusted proxy forwarded. */
  address: string;
  /** Served over HTTPS (said by a trusted proxy; this server itself speaks HTTP). */
  secure: boolean;
  /** Sent from this machine without a proxy in between (an SSH tunnel, a local browser). */
  local: boolean;
}

/**
 * Who sent a request. X-Forwarded-For/-Proto count only from a trusted
 * proxy: one on this machine, or any peer with `trustProxy` (a proxy on
 * another machine, the only one that can reach this port).
 */
export function requestSource(req: IncomingMessage, trustProxy = false): RequestSource {
  const peer = normalizeAddress(req.socket.remoteAddress ?? "");
  const trusted = trustProxy || isLoopback(peer);
  const forwardedFor = trusted ? header(req.headers["x-forwarded-for"]).split(",").map((item) => item.trim()).filter(Boolean).at(-1) : undefined;
  const forwardedProto = trusted ? header(req.headers["x-forwarded-proto"]).split(",")[0]?.trim().toLowerCase() : undefined;
  const forwarded = forwardedFor ? normalizeAddress(forwardedFor) : "";
  return {
    address: isIP(forwarded) ? forwarded : peer,
    secure: forwardedProto === "https" || (req.socket as { encrypted?: boolean }).encrypted === true,
    local: !forwardedFor && isLoopback(peer),
  };
}

/** The key failed attempts are counted under: the address, or an IPv6 address's /64 (one host usually has all of it). */
export function limiterKey(address: string): string {
  if (isIP(address) !== 6) return address;
  const [head, tail = ""] = address.split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const groups = address.includes("::") ? [...front, ...Array(Math.max(0, 8 - front.length - back.length)).fill("0"), ...back] : front;
  return `${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

// ---------------------------------------------------------------------------
// Attempt limits
// ---------------------------------------------------------------------------

export interface LimiterOptions {
  perAddress: number;
  addressWindowMs: number;
  global: number;
  globalWindowMs: number;
  /** Addresses remembered at most (the oldest go first). */
  maxAddresses: number;
}

export const DEFAULT_LIMITS: LimiterOptions = {
  perAddress: 5,
  addressWindowMs: 15 * 60 * 1000,
  global: 50,
  globalWindowMs: 60 * 60 * 1000,
  maxAddresses: 10_000,
};

/** Login attempts per client address and in total, within sliding windows. */
export class LoginLimiter {
  private readonly byAddress = new Map<string, number[]>();
  private all: number[] = [];

  constructor(
    private readonly options: LimiterOptions = DEFAULT_LIMITS,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * How long `address` must wait before its next attempt (0: it may try now).
   * `local` requests (from this machine itself) don't count toward, or wait
   * for, the total, so the owner can still sign in through an SSH tunnel.
   */
  retryAfter(address: string, local = false): number {
    const now = this.now();
    const { perAddress, addressWindowMs, global, globalWindowMs } = this.options;
    let wait = 0;
    const mine = this.recent(limiterKey(address), now);
    if (mine.length >= perAddress) wait = mine[mine.length - perAddress] + addressWindowMs - now;
    if (!local) {
      this.all = this.all.filter((at) => now - at < globalWindowMs);
      if (this.all.length >= global) wait = Math.max(wait, this.all[this.all.length - global] + globalWindowMs - now);
    }
    return Math.max(0, wait);
  }

  /** Count an attempt before checking it; `succeeded` takes it back. Returns its time. */
  attempt(address: string, local = false): number {
    const now = this.now();
    const key = limiterKey(address);
    const mine = this.recent(key, now);
    mine.push(now);
    this.byAddress.delete(key); // re-insert: the map's order is the eviction order
    this.byAddress.set(key, mine.slice(-this.options.perAddress));
    while (this.byAddress.size > this.options.maxAddresses) this.byAddress.delete(this.byAddress.keys().next().value!);
    if (!local) this.all.push(now);
    return now;
  }

  /** The attempt at `at` succeeded: it doesn't count, and neither do the address's earlier failures. */
  succeeded(address: string, at: number) {
    this.byAddress.delete(limiterKey(address));
    const index = this.all.lastIndexOf(at);
    if (index > -1) this.all.splice(index, 1);
  }

  private recent(key: string, now: number): number[] {
    return (this.byAddress.get(key) ?? []).filter((at) => now - at < this.options.addressWindowMs);
  }
}

// ---------------------------------------------------------------------------
// The guard
// ---------------------------------------------------------------------------

export interface AccessGuardOptions {
  /** The access code; none: no sign-in (the server is only for this machine). */
  code?: string;
  stateDir: string;
  sessionDays?: number;
  /** Accept the code over plain HTTP from other machines (a trusted network only). */
  allowHttpLogin?: boolean;
  /** Trust X-Forwarded-For/-Proto from any peer (a proxy on another machine). */
  trustProxy?: boolean;
  allowedOrigins?: string[];
  /** `next dev`: Next's development files and hot reload need no session. */
  dev?: boolean;
  log?: (message: string) => void;
  now?: () => number;
  limits?: LimiterOptions;
  /** Wait before answering a wrong code. */
  failureDelayMs?: number;
}

const truthy = (value: string | undefined) => /^(1|true|yes|on)$/i.test(value ?? "");

export class AccessGuard {
  readonly enabled: boolean;
  readonly sessionMs: number;
  private readonly codeDigest: Buffer | null;
  private readonly key: Buffer | null;
  private readonly limiter: LoginLimiter;
  private readonly now: () => number;
  private readonly log: (message: string) => void;

  constructor(private readonly options: AccessGuardOptions) {
    const code = options.code?.trim() ?? "";
    this.enabled = code.length > 0;
    if (this.enabled && code.length < MIN_CODE_LENGTH) {
      throw new Error(`CAPYDESK_ACCESS_CODE must be at least ${MIN_CODE_LENGTH} characters (e.g. openssl rand -base64 18).`);
    }
    const days = options.sessionDays && Number.isFinite(options.sessionDays) && options.sessionDays > 0
      ? Math.min(options.sessionDays, MAX_SESSION_DAYS)
      : DEFAULT_SESSION_DAYS;
    this.sessionMs = Math.round(days * DAY_MS);
    this.codeDigest = this.enabled ? digest(code) : null;
    this.key = this.codeDigest ? createHmac("sha256", readSecret(options.stateDir)).update(this.codeDigest).digest() : null;
    this.now = options.now ?? Date.now;
    this.limiter = new LoginLimiter(options.limits ?? DEFAULT_LIMITS, this.now);
    this.log = options.log ?? (() => {});
  }

  /**
   * The guard the server's environment asks for: CAPYDESK_ACCESS_CODE,
   * CAPYDESK_SESSION_DAYS, CAPYDESK_ALLOW_HTTP_LOGIN, CAPYDESK_TRUST_PROXY.
   * The code is removed from the environment, so the agents, their commands
   * and the desktop (all started from this process) never see it.
   */
  static fromEnv(stateDir: string, options: Omit<AccessGuardOptions, "code" | "stateDir"> = {}): AccessGuard {
    const code = process.env.CAPYDESK_ACCESS_CODE;
    delete process.env.CAPYDESK_ACCESS_CODE;
    return new AccessGuard({
      code,
      stateDir,
      sessionDays: Number(process.env.CAPYDESK_SESSION_DAYS) || undefined,
      allowHttpLogin: truthy(process.env.CAPYDESK_ALLOW_HTTP_LOGIN),
      trustProxy: truthy(process.env.CAPYDESK_TRUST_PROXY),
      ...options,
    });
  }

  /** The request's session: Infinity without a code, null when it has none (or it expired). */
  session(req: IncomingMessage): Session | null {
    if (!this.key) return { expiresAt: Infinity };
    const session = verifySession(this.key, readCookie(req.headers.cookie, SESSION_COOKIE), this.now());
    // CAPYDESK_SESSION_DAYS was shortened: a session that would outlast the new length signs in again.
    return session && session.expiresAt <= this.now() + this.sessionMs + 60_000 ? session : null;
  }

  /**
   * Run before anything else serves a request: answers /api/auth/*, sends a
   * request without a session to the login page (a page) or refuses it
   * (401), and a signed-in visit of the login page on to the app. Returns
   * whether it answered the request.
   */
  handleRequest(req: IncomingMessage, res: ServerResponse): boolean {
    const url = new URL(req.url ?? "/", "http://capydesk.invalid");
    if (url.pathname === AUTH_PATHS.status) {
      const session = this.session(req);
      json(res, 200, {
        enabled: this.enabled,
        authenticated: Boolean(session),
        expiresAt: session && Number.isFinite(session.expiresAt) ? session.expiresAt : null,
      });
      return true;
    }
    if (!this.enabled) return false;
    // Nothing here is meant to be shown inside another site's frame (clickjacking the approval buttons).
    res.setHeader("X-Frame-Options", "DENY");
    if (url.pathname === AUTH_PATHS.login) {
      this.login(req, res).catch((error: Error) => {
        this.log(`access: sign-in failed: ${error.message}`);
        if (!res.headersSent) json(res, 500, { ok: false, error: "服务器出错了，请重试。" });
        else res.end();
      });
      return true;
    }
    if (url.pathname === AUTH_PATHS.logout) {
      this.logout(req, res);
      return true;
    }
    if (this.session(req)) {
      if (url.pathname !== LOGIN_PATH) return false;
      redirect(res, safeNext(url.searchParams.get("next")));
      return true;
    }
    if (isPublicPath(url, Boolean(this.options.dev))) return false;
    const page = (req.method === "GET" || req.method === "HEAD") && !req.headers.rsc && header(req.headers.accept).includes("text/html");
    if (page) redirect(res, `${LOGIN_PATH}?next=${encodeURIComponent(`${url.pathname}${url.search}`)}`);
    else json(res, 401, { error: "需要登录。" });
    return true;
  }

  /**
   * Whether a request may carry a secret other than the code (a task's
   * webhook token): always without an access code; otherwise only over
   * HTTPS or from this machine, as the code itself.
   */
  allowsSecret(req: IncomingMessage): boolean {
    if (!this.enabled) return true;
    const source = requestSource(req, this.options.trustProxy);
    return source.secure || source.local;
  }

  /** A WebSocket handshake: its session, or null after refusing it with 401. */
  checkUpgrade(req: IncomingMessage, socket: Duplex): Session | null {
    if (!this.enabled) return { expiresAt: Infinity };
    const url = new URL(req.url ?? "/", "http://capydesk.invalid");
    if (this.options.dev && url.pathname.startsWith("/_next/")) return { expiresAt: Infinity };
    const session = this.session(req);
    if (session) return session;
    socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    return null;
  }

  /** Close a WebSocket's socket when its session ends: a connection otherwise outlives its cookie. */
  expireWith(socket: Duplex, session: Session) {
    if (!Number.isFinite(session.expiresAt)) return;
    let timer: ReturnType<typeof setTimeout>;
    const arm = () => {
      const left = session.expiresAt - this.now();
      if (left <= 0) {
        socket.destroy();
        return;
      }
      timer = setTimeout(arm, Math.min(left, MAX_TIMER_MS));
      timer.unref();
    };
    arm();
    socket.once("close", () => clearTimeout(timer));
  }

  private matches(code: unknown): boolean {
    return typeof code === "string" && this.codeDigest !== null && timingSafeEqual(digest(code.trim()), this.codeDigest);
  }

  private async login(req: IncomingMessage, res: ServerResponse) {
    res.setHeader("Cache-Control", "no-store");
    const form = header(req.headers["content-type"]).startsWith("application/x-www-form-urlencoded");
    const fail = (status: number, reason: LoginError, next = "/", extra: Record<string, unknown> = {}) => {
      if (form) redirect(res, `${LOGIN_PATH}?error=${reason}&next=${encodeURIComponent(safeNext(next))}`, 303);
      else json(res, status, { ok: false, error: MESSAGES[reason], ...extra });
    };
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      json(res, 405, { ok: false, error: "只接受 POST。" });
      return;
    }
    if (!isAllowedOrigin(req.headers.origin, req.headers.host, this.options.allowedOrigins)) return fail(403, "origin");
    const source = requestSource(req, this.options.trustProxy);
    if (!source.secure && !source.local && !this.options.allowHttpLogin) return fail(403, "https");

    // Counted before the code is read and checked: parallel attempts can't all pass the limit.
    const wait = this.limiter.retryAfter(source.address, source.local);
    if (wait > 0) {
      const seconds = Math.ceil(wait / 1000);
      res.setHeader("Retry-After", String(seconds));
      this.log(`access: sign-in from ${source.address} refused for ${seconds}s (too many attempts)`);
      return fail(429, "locked", "/", { error: `尝试次数过多，请 ${Math.ceil(seconds / 60)} 分钟后再试。`, retryAfter: seconds });
    }
    const attempt = this.limiter.attempt(source.address, source.local);

    let fields: { code?: unknown; next?: unknown };
    try {
      const body = await readBody(req, MAX_BODY_BYTES);
      fields = form ? Object.fromEntries(new URLSearchParams(body)) : JSON.parse(body || "{}");
      if (typeof fields !== "object" || fields === null) throw new Error("not an object");
    } catch {
      return fail(400, "invalid");
    }
    const next = safeNext(fields.next);
    if (!this.matches(fields.code)) {
      this.log(`access: wrong code from ${source.address}`);
      await sleep(this.options.failureDelayMs ?? 400);
      return fail(401, "wrong", next);
    }
    this.limiter.succeeded(source.address, attempt);
    const expiresAt = this.now() + this.sessionMs;
    res.setHeader("Set-Cookie", sessionCookie(signSession(this.key!, expiresAt), Math.floor(this.sessionMs / 1000), source.secure));
    this.log(`access: signed in from ${source.address}`);
    if (form) redirect(res, next, 303);
    else json(res, 200, { ok: true, next, expiresAt });
  }

  private logout(req: IncomingMessage, res: ServerResponse) {
    res.setHeader("Cache-Control", "no-store");
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      json(res, 405, { ok: false, error: "只接受 POST。" });
      return;
    }
    if (!isAllowedOrigin(req.headers.origin, req.headers.host, this.options.allowedOrigins)) {
      json(res, 403, { ok: false, error: MESSAGES.origin });
      return;
    }
    res.setHeader("Set-Cookie", sessionCookie("", 0, requestSource(req, this.options.trustProxy).secure));
    if (header(req.headers["content-type"]).startsWith("application/x-www-form-urlencoded")) redirect(res, LOGIN_PATH, 303);
    else json(res, 200, { ok: true });
  }
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

function redirect(res: ServerResponse, location: string, status = 302) {
  res.statusCode = status;
  res.setHeader("Location", location);
  res.setHeader("Cache-Control", "no-store");
  res.end();
}

function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
