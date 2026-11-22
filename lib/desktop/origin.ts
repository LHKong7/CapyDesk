import { isIP } from "node:net";

import { envSetting } from "../system/env";

/**
 * Guards for requests that control the desktop or the agent (WebSockets and
 * POST /api/desktop).
 *
 * 1. Origin: browsers attach it to WebSocket handshakes and POSTs. Foreign
 *    origins are refused, so other websites can't drive the desktop through
 *    your browser (cross-site WebSocket hijacking, CSRF).
 * 2. Host: a same-origin request only counts if the Host is one this server
 *    answers to (localhost, an IP address, or a configured name). Otherwise a
 *    page could rebind its own domain to 127.0.0.1 (DNS rebinding) and become
 *    "same-origin" with this server.
 */

/** Hostname part of a Host header ("[::1]:3000" -> "::1", "a.b:80" -> "a.b"). */
function hostnameOf(host: string): string {
  const trimmed = host.trim().toLowerCase();
  if (trimmed.startsWith("[")) return trimmed.slice(1, trimmed.indexOf("]"));
  const colon = trimmed.lastIndexOf(":");
  return colon > -1 && trimmed.indexOf(":") === colon ? trimmed.slice(0, colon) : trimmed;
}

/**
 * Whether `host` (a Host header) names this server. IP addresses and
 * localhost can't be rebound by a website; other names must be listed in
 * CAPYDESK_ALLOWED_HOSTS or be the host of an allowed origin.
 */
export function isAllowedHost(host: string | undefined, allowedOrigins: string[] = []): boolean {
  if (!host) return false;
  const name = hostnameOf(host);
  if (name === "localhost" || name.endsWith(".localhost") || isIP(name)) return true;
  if (allowedHostsFromEnv().includes(name)) return true;
  return allowedOrigins.some((origin) => {
    try {
      return new URL(origin).hostname.toLowerCase() === name;
    } catch {
      return false;
    }
  });
}

export function isAllowedOrigin(
  origin: string | undefined,
  host: string | undefined,
  allowedOrigins: string[] = [],
): boolean {
  if (!origin) return true; // Non-browser clients don't send Origin.
  try {
    const url = new URL(origin);
    if (allowedOrigins.some((allowed) => allowed.replace(/\/$/, "") === url.origin)) return true;
    return Boolean(host) && url.host === host && isAllowedHost(host, allowedOrigins);
  } catch {
    return false;
  }
}

const list = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

/** Extra allowed origins from CAPYDESK_ALLOWED_ORIGINS (comma separated). */
export function allowedOriginsFromEnv(): string[] {
  return list(envSetting("ALLOWED_ORIGINS"));
}

/** Extra host names this server answers to, from CAPYDESK_ALLOWED_HOSTS (comma separated). */
export function allowedHostsFromEnv(): string[] {
  return list(envSetting("ALLOWED_HOSTS")).map((host) => hostnameOf(host));
}
