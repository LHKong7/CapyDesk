/**
 * Custom Next.js server.
 *
 * Next.js renders the UI and API routes; this file adds one thing Next can't
 * do on its own: a WebSocket endpoint (`/websockify`) that bridges the
 * browser's noVNC client to the x11vnc server of the headless desktop.
 */
import { createServer } from "node:http";

import next from "next";

import { getDesktopStatus, startDesktop } from "./lib/desktop/manager";
import { allowedOriginsFromEnv } from "./lib/desktop/origin";
import { createVncProxy } from "./lib/desktop/vnc-proxy";

const dev = process.env.NODE_ENV !== "production";
const port = Number(process.env.PORT ?? 3000);
// Bound to localhost by default: whoever can reach this port controls the desktop.
const host = process.env.HOST ?? "127.0.0.1";

const log = (message: string) => console.log(`[anywhere] ${message}`);

async function main() {
  const app = next({ dev, hostname: host, port });
  const handle = app.getRequestHandler();
  await app.prepare();

  const vncProxy = createVncProxy({ allowedOrigins: allowedOriginsFromEnv(), log });

  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      console.error(err);
      res.statusCode = 500;
      res.end("Internal Server Error");
    });
  });

  // Next.js attaches its own upgrade listener (for HMR in dev) and ignores
  // paths that don't match a route, so the two can coexist.
  server.on("upgrade", (req, socket, head) => {
    const { pathname } = new URL(req.url ?? "/", "http://localhost");
    if (pathname !== vncProxy.path) return;
    vncProxy.handleUpgrade(req, socket, head).catch((err) => {
      console.error("[anywhere] VNC proxy error", err);
      socket.destroy();
    });
  });

  server.listen(port, host, () => {
    const shown = host === "0.0.0.0" || host === "::" ? "localhost" : host;
    log(`ready on http://${shown}:${port} (${dev ? "development" : "production"})`);
    if (host !== "127.0.0.1" && host !== "localhost" && !process.env.ANYWHERE_VNC_PASSWORD) {
      log(
        "warning: listening on a non-local interface without ANYWHERE_VNC_PASSWORD; " +
          "anyone who can reach this port can control the desktop.",
      );
    }
  });

  if (/^(1|true|yes)$/i.test(process.env.ANYWHERE_AUTOSTART ?? "")) {
    log("ANYWHERE_AUTOSTART is set, starting the headless desktop…");
    startDesktop()
      .then((status) => {
        const s = status.state;
        if (s) log(`desktop :${s.display} running (${s.session.label}, ${s.width}x${s.height})`);
      })
      .catch((err) => log(`failed to start desktop: ${err.message}${err.hint ? `\n  ${err.hint}` : ""}`));
  } else {
    getDesktopStatus().then((status) => {
      log(
        status.running
          ? `desktop :${status.state?.display} is running`
          : "desktop is not running; start it from the web UI or with `npm run desktop:start`",
      );
    });
  }

  const shutdown = () => {
    // The desktop is intentionally left running; stop it with `npm run desktop:stop`.
    vncProxy.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2_000).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
