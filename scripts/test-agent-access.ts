/**
 * The access code (lib/auth/access.ts, docs/remote-access.md): sessions,
 * the login, attempt limits, what needs no session, and the guard in front
 * of a real HTTP server with a WebSocket endpoint, as server.ts runs it.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import WebSocket, { WebSocketServer } from "ws";

import {
  AccessGuard,
  isPublicPath,
  limiterKey,
  LoginLimiter,
  readCookie,
  safeNext,
  SESSION_COOKIE,
  signSession,
  verifySession,
  type AccessGuardOptions,
} from "../lib/auth/access";

const CODE = "correct horse battery";

function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "capydesk-access-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A server like server.ts: the guard first, then "the app" (200) and a WebSocket on /agent. */
async function serve(t: TestContext, options: Partial<AccessGuardOptions> = {}) {
  const guard = new AccessGuard({ code: CODE, stateDir: tempDir(t), failureDelayMs: 0, ...options });
  const wss = new WebSocketServer({ noServer: true });
  const server: Server = createServer((req, res) => {
    if (guard.handleRequest(req, res)) return;
    res.end(`app ${req.url}`);
  });
  server.on("upgrade", (req, socket, head) => {
    const session = guard.checkUpgrade(req, socket);
    if (!session) return;
    guard.expireWith(socket, session);
    wss.handleUpgrade(req, socket, head, (ws) => ws.send("hello"));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    for (const client of wss.clients) client.terminate();
    await new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = (pathname: string, init: RequestInit = {}) => fetch(`${base}${pathname}`, { redirect: "manual", ...init });
  const login = (code: string, init: RequestInit & { headers?: Record<string, string> } = {}) =>
    request("/api/auth/login", {
      method: "POST",
      ...init,
      headers: { "Content-Type": "application/json", ...init.headers },
      body: JSON.stringify({ code, next: "/?agent=main" }),
    });
  const cookieOf = (response: Response) => response.headers.getSetCookie().find((value) => value.startsWith(`${SESSION_COOKIE}=`));
  const socket = (cookie?: string) =>
    new Promise<{ status: number; ws?: WebSocket }>((resolve) => {
      const ws = new WebSocket(`${base.replace("http", "ws")}/agent`, cookie ? { headers: { Cookie: cookie } } : {});
      ws.on("unexpected-response", (_req, res) => resolve({ status: res.statusCode ?? 0 }));
      ws.on("message", () => resolve({ status: 101, ws }));
      ws.on("error", () => {});
    });
  return { guard, base, request, login, cookieOf, socket };
}

test("sessions: signed, unforgeable, and over when they expire", () => {
  const key = Buffer.alloc(32, 1);
  const token = signSession(key, 10_000);
  assert.deepEqual(verifySession(key, token, 9_999), { expiresAt: 10_000 });
  assert.equal(verifySession(key, token, 10_000), null, "expired");
  assert.equal(verifySession(Buffer.alloc(32, 2), token, 0), null, "another key");
  const [v, , nonce, sig] = token.split(".");
  assert.equal(verifySession(key, [v, (99_999).toString(36), nonce, sig].join("."), 0), null, "a longer expiry, same signature");
  assert.equal(verifySession(key, `${token}x`, 0), null);
  assert.equal(verifySession(key, undefined, 0), null);
  assert.equal(readCookie(`a=1; ${SESSION_COOKIE}=${token}; b=2`, SESSION_COOKIE), token);
});

test("after signing in, only paths on this server", () => {
  assert.equal(safeNext("/?agent=main"), "/?agent=main");
  assert.equal(safeNext("/a/b#c"), "/a/b#c");
  for (const bad of ["//evil.example", "/\\evil.example", "https://evil.example/", "evil", "", null, "/login", "/login?next=/x", "/\u0000x"]) {
    assert.equal(safeNext(bad), "/", String(bad));
  }
});

test("what the login page needs (and shared reports) is public, nothing else", () => {
  const url = (value: string) => new URL(value, "http://h");
  for (const open of ["/login", "/login?next=%2F", "/favicon.ico", "/brand/capyspark-avatar.png", "/_next/static/chunks/a.js", "/_next/image?url=%2Fbrand%2Fcapyspark-avatar.png&w=96&q=75"]) {
    assert.ok(isPublicPath(url(open), false), open);
  }
  for (const closed of ["/", "/api/desktop", "/agent-images/x.png", "/_next/image?url=%2Fagent-images%2Fx.png&w=96", "/_next/image?url=%2Fbrand%2F..%2Fagent-images%2Fx.png", "/_next/image?url=https%3A%2F%2Fevil%2Fbrand%2Fx", "/_next/webpack-hmr", "/brandx"]) {
    assert.ok(!isPublicPath(url(closed), false), closed);
  }
  assert.ok(isPublicPath(url("/_next/webpack-hmr"), true), "hot reload in development");
  // Shared run reports: public, the unguessable id being the permission (lib/report/shares.ts).
  assert.ok(isPublicPath(url("/share/abcdefghijklmnopqrstuvwx"), false));
  assert.ok(!isPublicPath(url("/sharex"), false));
});

test("attempts are limited per address (an IPv6 /64 counts as one) and in total", () => {
  let now = 0;
  const limiter = new LoginLimiter({ perAddress: 3, addressWindowMs: 1000, global: 5, globalWindowMs: 10_000, maxAddresses: 100 }, () => now);
  for (let i = 0; i < 3; i++) {
    assert.equal(limiter.retryAfter("1.2.3.4"), 0);
    limiter.attempt("1.2.3.4");
  }
  assert.equal(limiter.retryAfter("1.2.3.4"), 1000);
  assert.equal(limiter.retryAfter("5.6.7.8"), 0, "another address may still try");
  now = 1000;
  assert.equal(limiter.retryAfter("1.2.3.4"), 0, "the window has passed");

  assert.equal(limiterKey("2001:db8:1:2:aaaa::1"), "2001:db8:1:2::/64");
  assert.equal(limiterKey("2001:db8:1:2:bbbb:cccc:dddd:eeee"), "2001:db8:1:2::/64");
  assert.equal(limiterKey("10.0.0.1"), "10.0.0.1");

  limiter.attempt("5.6.7.8");
  limiter.attempt("9.9.9.9");
  assert.ok(limiter.retryAfter("8.8.8.8") > 0, "5 attempts in total: everyone waits");
  assert.equal(limiter.retryAfter("127.0.0.1", true), 0, "except this machine itself (an SSH tunnel)");
  now = 20_000;
  const at = limiter.attempt("1.1.1.1");
  limiter.succeeded("1.1.1.1", at);
  assert.equal(limiter.retryAfter("1.1.1.1"), 0);
});

test("without a code nothing changes, and a code must be long enough", (t) => {
  const open = new AccessGuard({ stateDir: tempDir(t) });
  assert.equal(open.enabled, false);
  assert.throws(() => new AccessGuard({ code: "1234567", stateDir: tempDir(t) }), /at least 8/);
  assert.equal(new AccessGuard({ code: "  12345678  ", stateDir: tempDir(t) }).enabled, true);
});

test("the code is taken out of the environment, so no child process inherits it", (t) => {
  process.env.CAPYDESK_ACCESS_CODE = CODE;
  t.after(() => delete process.env.CAPYDESK_ACCESS_CODE);
  const guard = AccessGuard.fromEnv(tempDir(t));
  assert.equal(guard.enabled, true);
  assert.equal(process.env.CAPYDESK_ACCESS_CODE, undefined);
});

test("no session: pages go to the login page, everything else is refused", async (t) => {
  const { request, socket } = await serve(t);
  const page = await request("/?agent=main", { headers: { Accept: "text/html" } });
  assert.equal(page.status, 302);
  assert.equal(page.headers.get("location"), "/login?next=%2F%3Fagent%3Dmain");
  assert.equal(page.headers.get("x-frame-options"), "DENY");
  assert.equal((await request("/api/desktop")).status, 401);
  assert.equal((await request("/agent-images/x.png")).status, 401);
  assert.equal((await request("/", { headers: { Accept: "text/html", RSC: "1" } })).status, 401, "a client navigation");
  assert.equal(await (await request("/login")).text(), "app /login");
  assert.equal(await (await request("/_next/static/chunks/a.js")).text(), "app /_next/static/chunks/a.js");
  assert.deepEqual(await (await request("/api/auth/status")).json(), { enabled: true, authenticated: false, expiresAt: null });
  assert.equal((await socket()).status, 401);
});

test("the right code gives a session for pages, the API and WebSockets", async (t) => {
  const { request, login, cookieOf, socket, guard } = await serve(t);
  const wrong = await login("wrong code!");
  assert.equal(wrong.status, 401);
  assert.equal(cookieOf(wrong), undefined);
  assert.equal((await wrong.json()).error, "访问码不正确。");

  const right = await login(`  ${CODE} `);
  assert.equal(right.status, 200);
  const body = await right.json();
  assert.equal(body.ok, true);
  assert.equal(body.next, "/?agent=main");
  const setCookie = cookieOf(right)!;
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, new RegExp(`Max-Age=${guard.sessionMs / 1000}`));
  assert.doesNotMatch(setCookie, /Secure/, "plain HTTP from this machine (an SSH tunnel)");
  const cookie = setCookie.split(";")[0];

  assert.equal(await (await request("/api/desktop", { headers: { Cookie: cookie } })).text(), "app /api/desktop");
  const status = await (await request("/api/auth/status", { headers: { Cookie: cookie } })).json();
  assert.equal(status.authenticated, true);
  assert.ok(status.expiresAt > Date.now());
  const back = await request("/login?next=%2Fx", { headers: { Cookie: cookie } });
  assert.equal(back.status, 302);
  assert.equal(back.headers.get("location"), "/x", "signed in: the login page sends you on");
  const open = await socket(cookie);
  assert.equal(open.status, 101);
  open.ws?.close();

  const logout = await request("/api/auth/logout", { method: "POST", headers: { Cookie: cookie } });
  assert.match(cookieOf(logout)!, /Max-Age=0/);
});

test("the code is only accepted over HTTPS, from this site", async (t) => {
  const { login, cookieOf } = await serve(t);
  const plain = await login(CODE, { headers: { "X-Forwarded-For": "203.0.113.9" } });
  assert.equal(plain.status, 403, "a proxy here that served plain HTTP");
  assert.match((await plain.json()).error, /HTTPS/);
  const secure = await login(CODE, { headers: { "X-Forwarded-For": "203.0.113.9", "X-Forwarded-Proto": "https" } });
  assert.equal(secure.status, 200);
  assert.match(cookieOf(secure)!, /; Secure/);
  assert.equal((await login(CODE, { headers: { Origin: "https://evil.example" } })).status, 403);
});

test("too many wrong codes from one address: refused for a while, others may still try", async (t) => {
  const { login } = await serve(t);
  const from = (address: string) => ({ headers: { "X-Forwarded-For": address, "X-Forwarded-Proto": "https" } });
  const tries = await Promise.all(Array.from({ length: 8 }, () => login("wrong code!", from("198.51.100.7"))));
  assert.deepEqual(tries.map((response) => response.status).sort(), [401, 401, 401, 401, 401, 429, 429, 429], "parallel attempts are counted too");
  const locked = await login(CODE, from("198.51.100.7"));
  assert.equal(locked.status, 429, "even the right code waits");
  assert.ok(Number(locked.headers.get("retry-after")) > 0);
  assert.equal((await login(CODE, from("198.51.100.8"))).status, 200);
});

test("without JavaScript the form posts itself and is redirected", async (t) => {
  const { request, cookieOf } = await serve(t);
  const post = (code: string) =>
    request("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code, next: "/files" }).toString(),
    });
  const wrong = await post("wrong code!");
  assert.equal(wrong.status, 303);
  assert.equal(wrong.headers.get("location"), "/login?error=wrong&next=%2Ffiles");
  const right = await post(CODE);
  assert.equal(right.status, 303);
  assert.equal(right.headers.get("location"), "/files");
  assert.ok(cookieOf(right));
});

test("a new code signs every session out; so does the end of the session, also for an open WebSocket", async (t) => {
  const stateDir = tempDir(t);
  const first = await serve(t, { stateDir });
  const cookie = first.cookieOf(await first.login(CODE))!.split(";")[0];
  const changed = await serve(t, { stateDir, code: "another code here" });
  assert.equal((await changed.request("/api/desktop", { headers: { Cookie: cookie } })).status, 401);
  const same = await serve(t, { stateDir });
  assert.equal((await same.request("/api/desktop", { headers: { Cookie: cookie } })).status, 200, "the same code and secret: still signed in after a restart");

  const short = await serve(t, { sessionDays: 1 / 86_400 }); // one second
  const shortCookie = short.cookieOf(await short.login(CODE))!.split(";")[0];
  const { ws } = await short.socket(shortCookie);
  assert.ok(ws);
  const closed = await new Promise<boolean>((resolve) => {
    ws.on("close", () => resolve(true));
    setTimeout(() => resolve(false), 3000);
  });
  assert.ok(closed, "the WebSocket closes when its session ends");
  assert.equal((await short.request("/api/desktop", { headers: { Cookie: shortCookie } })).status, 401);
});
