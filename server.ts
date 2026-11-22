/**
 * Custom Next.js server.
 *
 * Next.js renders the UI and API routes; this file adds the WebSocket
 * endpoints Next can't serve on its own:
 *
 *   /websockify  bridges the browser's noVNC client to the desktop's x11vnc
 *   /agent       connects the chat UI to the agents (lib/agent/registry.ts)
 */
import { createServer } from "node:http";

import next from "next";

import { createAgentSocket } from "./lib/agent/agent-ws";
import { HistoryMedia } from "./lib/agent/history-media";
import { AgentRegistry } from "./lib/agent/registry";
import { migrateCapySparkDir } from "./lib/agent/settings";
import { migrateStateDir, resolveStateDir } from "./lib/desktop/config";
import { getDesktopStatus, startDesktop } from "./lib/desktop/manager";
import { allowedOriginsFromEnv } from "./lib/desktop/origin";
import { createVncProxy } from "./lib/desktop/vnc-proxy";
import { envSetting } from "./lib/system/env";
import { stopLegacyTerminals } from "./lib/system/legacy-terminals";

const dev = process.env.NODE_ENV !== "production";
const port = Number(process.env.PORT ?? 3000);
// Bound to localhost by default: whoever can reach this port controls the desktop.
const host = process.env.HOST ?? "127.0.0.1";

const log = (message: string) => console.log(`[capydesk] ${message}`);

async function main() {
  // The project was called anywhere: its state directory and Agent Terminals move to the new name first.
  const movedState = migrateStateDir();
  if (movedState) log(`moved ${movedState} to ${resolveStateDir()} (the project is now CapyDesk; the old name stays as a link)`);
  const closed = stopLegacyTerminals();
  if (closed.length) log(`closed ${closed.length} Agent Terminal(s) from before the rename (tmux ${closed.join(", ")})`);

  const app = next({ dev, hostname: host, port });
  const handle = app.getRequestHandler();
  await app.prepare();
  const nextUpgrade = app.getUpgradeHandler();

  const allowedOrigins = allowedOriginsFromEnv();
  const vncProxy = createVncProxy({ allowedOrigins, log });
  const movedFrom = migrateCapySparkDir();
  if (movedFrom) log(`moved ${resolveStateDir()}/${movedFrom} to capyspark/ (CapySpark's directory; ${movedFrom} → capyspark stays as a link)`);
  const agents = new AgentRegistry({ log });
  const agentSocket = createAgentSocket(agents, { allowedOrigins, log });
  const media = new HistoryMedia(resolveStateDir());

  const server = createServer((req, res) => {
    if (media.handle(req, res)) return;
    handle(req, res).catch((err) => {
      console.error(err);
      res.statusCode = 500;
      res.end("Internal Server Error");
    });
  });

  // Next.js attaches its own upgrade listener (for HMR in dev) on the first
  // HTTP request and ignores paths that don't match a route, so the two can
  // coexist.
  server.on("upgrade", (req, socket, head) => {
    const { pathname } = new URL(req.url ?? "/", "http://localhost");
    if (pathname === agentSocket.path) {
      agentSocket.handleUpgrade(req, socket, head);
    } else if (pathname === vncProxy.path) {
      vncProxy.handleUpgrade(req, socket, head).catch((err) => {
        console.error("[capydesk] VNC proxy error", err);
        socket.destroy();
      });
    } else if (server.listenerCount("upgrade") === 1) {
      // Next hasn't attached its listener yet (no HTTP request since start),
      // e.g. an open tab reconnecting HMR right after a restart. Hand it over
      // ourselves: an unanswered handshake makes the browser queue every other
      // WebSocket to this host behind it, including /agent.
      nextUpgrade(req, socket, head).catch(() => socket.destroy());
    } else if (!pathname.startsWith("/_next/")) {
      // Next leaves upgrades it has no route for open (for a server of ours that might want them):
      // nothing here does, so close them instead of keeping the socket forever.
      socket.destroy();
    }
  });

  server.listen(port, host, () => {
    const shown = host === "0.0.0.0" || host === "::" ? "localhost" : host;
    log(`ready on http://${shown}:${port} (${dev ? "development" : "production"})`);
    if (host !== "127.0.0.1" && host !== "localhost" && !envSetting("VNC_PASSWORD")) {
      log(
        "warning: listening on a non-local interface without CAPYDESK_VNC_PASSWORD; " +
          "anyone who can reach this port can control the desktop.",
      );
    }
  });

  if (/^(1|true|yes)$/i.test(envSetting("AUTOSTART") ?? "")) {
    log("CAPYDESK_AUTOSTART is set, starting the headless desktop…");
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
    agentSocket.close();
    // Once the agent is stopped, exit right away: open keep-alive and HMR
    // connections would otherwise hold `server.close()` open.
    agents.shutdown().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 4_000).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
