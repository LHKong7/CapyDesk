/**
 * The `fetch` CapySpark's MCP module gives HTTP MCP servers (docs/agent-runtime-design.md,
 * "MCP" → "连接"): undici with the model gateway's settings (capyspark/gateway/http.ts,
 * pi's `configureHttpDispatcher`): proxies from HTTP_PROXY / HTTPS_PROXY /
 * NO_PROXY, HTTP/1.1, 2 s per address family when connecting, and the idle
 * timeout from settings.json (default 300 s, 0 = none).
 *
 * Unlike the gateway it does not replace the process-wide dispatcher, and
 * undici is imported only when the first HTTP server connects (a static
 * import would load it into every CapySpark process, also in the bundle).
 */
import { EventEmitter } from "node:events";

import type { McpFetch } from "@earendil-works/pi-mcp";

const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
const AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS = 2_000;

// Undici can emit an internal Client "error" while ending a mid-stream body; the body still
// rejects through its reader, so only keep EventEmitter from treating it as unhandled.
const ignoreError = () => {};
function quiet<T>(dispatcher: T): T {
  if (dispatcher instanceof EventEmitter) EventEmitter.prototype.on.call(dispatcher, "error", ignoreError);
  return dispatcher;
}

let created: Promise<McpFetch> | null = null;

/** One `fetch` for every HTTP MCP server of this process; `idleTimeoutMs` applies on first use. */
export function mcpFetch(idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS): Promise<McpFetch> {
  created ??= import("undici").then((undici) => {
    const idle = idleTimeoutMs === 0 ? 0 : Math.max(1, Math.floor(idleTimeoutMs));
    const dispatcher = quiet(new undici.EnvHttpProxyAgent({
      allowH2: false,
      // Keep HTTP origins on CONNECT tunnels, as undici did before 8.7.
      proxyTunnel: true,
      bodyTimeout: idle,
      headersTimeout: idle,
      connect: { autoSelectFamilyAttemptTimeout: AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS },
      clientFactory: (origin: URL, options: object) => quiet(new undici.Client(origin, options)),
      factory: (origin: string | URL, options: object) => {
        const client = (target: string | URL, clientOptions: object) => quiet(new undici.Client(target, clientOptions));
        if ((options as { connections?: number }).connections === 1) return client(origin, options);
        return quiet(new undici.Pool(origin, { ...options, factory: client } as ConstructorParameters<typeof undici.Pool>[1]));
      },
    } as ConstructorParameters<typeof undici.EnvHttpProxyAgent>[0]));
    return ((input: string | URL, init?: RequestInit) =>
      undici.fetch(input, { ...(init as object), dispatcher } as Parameters<typeof undici.fetch>[1])) as unknown as McpFetch;
  });
  return created;
}
