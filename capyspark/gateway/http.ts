/**
 * The model gateway's HTTP client settings, the same as pi's
 * `configureHttpDispatcher` (pi-coding-agent dist/core/http-dispatcher.js,
 * MIT; not exported, so written again here): proxies from HTTP_PROXY /
 * HTTPS_PROXY / NO_PROXY, HTTP/1.1, 2 s per address family when connecting,
 * and an idle timeout for headers and body (default 300 s, 0 = none).
 *
 * It sets the process-wide dispatcher, which is why it runs in the gateway's
 * own process and not in the web server.
 */
import { EventEmitter } from "node:events";

import * as undici from "undici";

export const DEFAULT_HTTP_IDLE_TIMEOUT_MS = 300_000;
const AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS = 2_000;
const originalFetch = globalThis.fetch;

// Undici can emit an internal Client "error" while ending a mid-stream fetch body; the body
// still rejects through its reader, so only keep EventEmitter from treating it as unhandled.
const ignoreDispatcherError = () => {};
function withErrorListener<T>(dispatcher: T): T {
  if (dispatcher instanceof EventEmitter) EventEmitter.prototype.on.call(dispatcher, "error", ignoreDispatcherError);
  return dispatcher;
}

/** `timeoutMs` 0 means no idle timeout. */
export function configureHttpDispatcher(timeoutMs = DEFAULT_HTTP_IDLE_TIMEOUT_MS) {
  const idle = timeoutMs === 0 ? 0 : Math.max(1, Math.floor(timeoutMs));
  const dispatcher = withErrorListener(new undici.EnvHttpProxyAgent({
    allowH2: false,
    // Keep HTTP origins on CONNECT tunnels, as undici did before 8.7.
    proxyTunnel: true,
    bodyTimeout: idle,
    headersTimeout: idle,
    connect: { autoSelectFamilyAttemptTimeout: AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS },
    clientFactory: (origin: URL, options: object) => withErrorListener(new undici.Client(origin, options)),
    factory: (origin: string | URL, options: object) => {
      const client = (target: string | URL, clientOptions: object) => withErrorListener(new undici.Client(target, clientOptions));
      if ((options as { connections?: number }).connections === 1) return client(origin, options);
      return withErrorListener(new undici.Pool(origin, { ...options, factory: client } as ConstructorParameters<typeof undici.Pool>[1]));
    },
  } as ConstructorParameters<typeof undici.EnvHttpProxyAgent>[0]));
  undici.setGlobalDispatcher(dispatcher);
  // Keep fetch and the dispatcher on the same undici, unless someone replaced fetch on purpose.
  if (globalThis.fetch === originalFetch) {
    (undici as { install?: () => void }).install?.();
  }
}
