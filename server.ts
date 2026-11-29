/**
 * Custom Next.js server.
 *
 * Next.js renders the UI and API routes; this file adds the WebSocket
 * endpoints Next can't serve on its own:
 *
 *   /websockify  bridges the browser's noVNC client to the desktop's x11vnc
 *   /agent       connects the chat UI to the agents (lib/agent/registry.ts)
 *
 * and serves shared run reports (/share/<id>, lib/report/shares.ts) and task
 * webhooks (POST /api/hooks/<task id>, lib/tasks/webhook.ts) itself.
 *
 * With CAPYDESK_ACCESS_CODE set, every request first passes the access guard
 * (lib/auth/access.ts, docs/remote-access.md): no session, no page, API,
 * screenshot or WebSocket.
 */
import { createServer } from "node:http";

import next from "next";

import { AccessGuard } from "./lib/auth/access";
import { createAgentSocket } from "./lib/agent/agent-ws";
import { HistoryMedia } from "./lib/agent/history-media";
import { AgentRegistry } from "./lib/agent/registry";
import { migrateCapySparkDir } from "./lib/agent/settings";
import { resolveStateDir } from "./lib/desktop/config";
import { getDesktopStatus, startDesktop } from "./lib/desktop/manager";
import { allowedHostsFromEnv, allowedOriginsFromEnv } from "./lib/desktop/origin";
import { createVncProxy } from "./lib/desktop/vnc-proxy";
import { handleWebhook } from "./lib/tasks/webhook";

const dev = process.env.NODE_ENV !== "production";
const port = Number(process.env.PORT ?? 3000);
// Bound to localhost by default: whoever can reach this port controls the desktop.
const host = process.env.HOST ?? "127.0.0.1";

const log = (message: string) => console.log(`[capydesk] ${message}`);

async function main() {
  const allowedOrigins = allowedOriginsFromEnv();
  // First: it takes the access code out of the environment before any child process starts.
  const access = AccessGuard.fromEnv(resolveStateDir(), { dev, allowedOrigins, log });

  const app = next({ dev, hostname: host, port });
  const handle = app.getRequestHandler();
  await app.prepare();
  const nextUpgrade = app.getUpgradeHandler();

  const vncProxy = createVncProxy({ allowedOrigins, log });
  const movedFrom = migrateCapySparkDir();
  if (movedFrom) log(`moved ${resolveStateDir()}/${movedFrom} to capyspark/ (CapySpark's directory; ${movedFrom} → capyspark stays as a link)`);
  const agents = new AgentRegistry({ log });
  const agentSocket = createAgentSocket(agents, { allowedOrigins, log });
  const media = new HistoryMedia(resolveStateDir());

  const server = createServer((req, res) => {
    if (access.handleRequest(req, res)) return;
    if (media.handle(req, res)) return;
    // Shared run reports: public by design (the id is the secret), read-only, no scripts.
    if (agents.shares.handle(req, res)) return;
    // Task webhooks: the task's token is checked instead of a session (lib/tasks/webhook.ts).
    if (handleWebhook(req, res, agents.tasks, (request) => access.allowsSecret(request))) return;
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
    const session = access.checkUpgrade(req, socket);
    if (!session) return;
    const { pathname } = new URL(req.url ?? "/", "http://localhost");
    if (pathname === agentSocket.path) {
      access.expireWith(socket, session);
      agentSocket.handleUpgrade(req, socket, head);
    } else if (pathname === vncProxy.path) {
      access.expireWith(socket, session);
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
    const exposed = !["127.0.0.1", "localhost", "::1"].includes(host) || allowedHostsFromEnv().length > 0 || allowedOrigins.length > 0;
    if (access.enabled) {
      const hours = access.sessionMs / 3_600_000;
      const length = hours >= 24 ? `${Math.round((hours / 24) * 10) / 10} days` : `${Math.round(hours * 100) / 100} hours`;
      log(`access code required; sessions last ${length} (docs/remote-access.md)`);
      if (dev && exposed) log("warning: development mode is not meant for the internet; use npm run build and npm start.");
    } else if (exposed) {
      log(
        "warning: reachable beyond this machine without CAPYDESK_ACCESS_CODE; " +
          "anyone who can reach it controls the desktop and the agents (docs/remote-access.md).",
      );
    }
  });

  if (/^(1|true|yes)$/i.test(process.env.CAPYDESK_AUTOSTART ?? "")) {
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
