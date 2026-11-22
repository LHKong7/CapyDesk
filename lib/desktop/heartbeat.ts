/**
 * Pings every client of a WebSocket server and closes the ones that stop
 * answering. Without it, a connection whose other end is gone (a laptop
 * that slept, a dropped network) stays open with everything kept for it (an
 * /agent tab's subscriptions and desktop watching, a /websockify client's
 * x11vnc connection) until TCP gives up, which never happens while nothing
 * is sent. Browsers answer pings on their own, also in background tabs.
 * Server-only.
 */
import type { WebSocket, WebSocketServer } from "ws";

export const HEARTBEAT_MS = 30_000;

/** Start pinging `wss`'s clients; returns the function that stops it. */
export function keepAlive(wss: WebSocketServer, intervalMs = HEARTBEAT_MS): () => void {
  /** Clients pinged that have not answered yet. */
  const waiting = new WeakSet<WebSocket>();
  const timer = setInterval(() => {
    for (const ws of wss.clients) {
      if (waiting.has(ws)) {
        ws.terminate();
        continue;
      }
      waiting.add(ws);
      ws.once("pong", () => waiting.delete(ws));
      try {
        ws.ping();
      } catch {
        /* closing anyway */
      }
    }
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
