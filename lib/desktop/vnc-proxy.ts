/**
 * WebSocket <-> TCP bridge so the browser (noVNC) can talk to x11vnc, which
 * only speaks raw RFB over TCP on 127.0.0.1. This is what websockify does,
 * implemented inline so the whole app runs as a single Node process.
 */
import type { IncomingMessage } from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";

import { WebSocketServer, type WebSocket } from "ws";

import { DEFAULT_DESKTOP_ID, desktopStateDir, isDesktopId } from "./config";
import { keepAlive } from "./heartbeat";
import { getVncTarget } from "./manager";
import { isAllowedOrigin } from "./origin";
import { isKnownDesktopId } from "./pool";

export const VNC_WEBSOCKET_PATH = "/websockify";

/** The desktop a `/websockify?desktop=<id>` request asks for (default: main), or null if the id is malformed. */
export function requestedDesktop(url: string | undefined): string | null {
  const id = new URL(url ?? "/", "http://localhost").searchParams.get("desktop") ?? DEFAULT_DESKTOP_ID;
  return isDesktopId(id) ? id : null;
}

// Pause reading from VNC when this much data is waiting to go to the browser.
const HIGH_WATER_MARK = 4 * 1024 * 1024;
const LOW_WATER_MARK = 1 * 1024 * 1024;
/** Largest message from the browser (input events, clipboard text); ws would take 100 MiB. */
const MAX_PAYLOAD = 16 * 1024 * 1024;

export interface VncProxyOptions {
  /** Extra origins (e.g. "https://desk.example.com") allowed besides same-origin. */
  allowedOrigins?: string[];
  log?: (message: string) => void;
}

export function createVncProxy({ allowedOrigins = [], log = () => {} }: VncProxyOptions = {}) {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_PAYLOAD,
    perMessageDeflate: false, // RFB data is already compressed; deflate only costs CPU.
    // noVNC may offer the legacy "binary" subprotocol.
    handleProtocols: (protocols) => (protocols.has("binary") ? "binary" : false),
  });
  const stopHeartbeat = keepAlive(wss);

  function reject(socket: Duplex, status: number, message: string) {
    socket.end(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }

  async function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    // Node's HTTP server no longer listens for the socket's errors once it is upgraded: a client
    // that resets the connection while this looks up the desktop would otherwise crash the server.
    const onError = () => socket.destroy();
    socket.on("error", onError);
    if (!isAllowedOrigin(req.headers.origin, req.headers.host, allowedOrigins)) {
      log(`rejected VNC connection from origin ${req.headers.origin}`);
      return reject(socket, 403, "Forbidden");
    }
    const desktop = requestedDesktop(req.url);
    if (!desktop || !isKnownDesktopId(desktop)) return reject(socket, 404, "Not Found");
    const target = await getVncTarget(desktopStateDir(desktop));
    if (!target) return reject(socket, 503, "Service Unavailable");
    if (socket.destroyed) return;

    socket.off("error", onError); // ws handles them from here
    wss.handleUpgrade(req, socket, head, (ws) => bridge(ws, target, req));
  }

  function bridge(ws: WebSocket, target: { host: string; port: number }, req: IncomingMessage) {
    const peer = req.socket.remoteAddress ?? "unknown";
    log(`VNC client ${peer} connected -> ${target.host}:${target.port}`);

    const tcp = net.connect(target.port, target.host);
    tcp.setNoDelay(true);

    // Browser -> VNC (input events; small, no backpressure needed).
    ws.on("message", (data: Buffer | ArrayBuffer | Buffer[]) => {
      const chunk = Array.isArray(data)
        ? Buffer.concat(data)
        : Buffer.isBuffer(data)
          ? data
          : Buffer.from(data);
      tcp.write(chunk);
    });

    // VNC -> browser (framebuffer updates; can be large, so respect backpressure).
    tcp.on("data", (chunk) => {
      if (ws.readyState !== ws.OPEN) return;
      ws.send(chunk, { binary: true }, () => {
        if (tcp.isPaused() && ws.bufferedAmount < LOW_WATER_MARK) tcp.resume();
      });
      if (ws.bufferedAmount > HIGH_WATER_MARK) tcp.pause();
    });

    let closed = false;
    const close = (reason: string) => {
      if (closed) return;
      closed = true;
      log(`VNC client ${peer} disconnected (${reason})`);
      tcp.destroy();
      if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
        ws.close(1000, reason.slice(0, 120));
      }
    };
    tcp.on("error", (err) => close(`vnc error: ${err.message}`));
    tcp.on("close", () => close("vnc server closed the connection"));
    ws.on("error", (err) => close(`websocket error: ${err.message}`));
    ws.on("close", () => close("browser closed the connection"));
  }

  return {
    path: VNC_WEBSOCKET_PATH,
    handleUpgrade,
    close: () => {
      stopHeartbeat();
      for (const client of wss.clients) client.terminate();
      wss.close();
    },
  };
}
