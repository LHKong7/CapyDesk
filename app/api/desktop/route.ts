import { connection } from "next/server";

import { DEFAULT_DESKTOP_ID, desktopStateDir, KNOWN_SESSIONS } from "@/lib/desktop/config";
import {
  DesktopError,
  getDesktopStatus,
  startDesktop,
  stopDesktop,
  type DesktopStatus,
} from "@/lib/desktop/manager";
import { allowedOriginsFromEnv, isAllowedOrigin } from "@/lib/desktop/origin";
import { isKnownDesktopId, startDedicatedDesktop, stopDedicatedDesktop } from "@/lib/desktop/pool";
import type { DesktopActionRequest, DesktopErrorBody, DesktopInfo } from "@/lib/desktop/types";

function toInfo(status: DesktopStatus): DesktopInfo {
  const s = status.running ? status.state : null;
  return {
    running: status.running,
    healthy: status.healthy,
    display: s?.display ?? null,
    width: s?.width ?? null,
    height: s?.height ?? null,
    session: s?.session.label ?? null,
    passwordProtected: s?.passwordProtected ?? false,
    startedAt: s?.startedAt ?? null,
  };
}

function errorResponse(status: number, error: string, hint?: string) {
  return Response.json({ error, hint } satisfies DesktopErrorBody, { status });
}

/** A known desktop id (default "main": the shared desktop; otherwise an agent's dedicated one), or null. */
function knownDesktop(id: unknown = DEFAULT_DESKTOP_ID): string | null {
  return typeof id === "string" && isKnownDesktopId(id) ? id : null;
}

/** GET /api/desktop[?desktop=<id>] — current desktop status. */
export async function GET(request: Request) {
  await connection(); // Always evaluate at request time, never prerender.
  const id = knownDesktop(new URL(request.url).searchParams.get("desktop") ?? undefined);
  if (!id) return errorResponse(404, "Unknown desktop.");
  return Response.json(toInfo(await getDesktopStatus(desktopStateDir(id))), {
    headers: { "Cache-Control": "no-store" },
  });
}

/** POST /api/desktop — { action: "start" | "stop" | "restart", resolution?, session? } */
export async function POST(request: Request) {
  // Only accept JSON from our own origin, so other websites can't drive this
  // endpoint from a visitor's browser.
  const origin = request.headers.get("origin") ?? undefined;
  const host = request.headers.get("host") ?? undefined;
  if (!isAllowedOrigin(origin, host, allowedOriginsFromEnv())) {
    return errorResponse(403, "Cross-origin requests are not allowed.");
  }
  if (!request.headers.get("content-type")?.includes("application/json")) {
    return errorResponse(415, "Expected a JSON body.");
  }

  let body: DesktopActionRequest;
  try {
    body = await request.json();
  } catch {
    return errorResponse(400, "Invalid JSON body.");
  }

  if (typeof body !== "object" || body === null) {
    return errorResponse(400, "Invalid JSON body.");
  }
  // The web UI may only pick a known session; arbitrary commands are CLI-only.
  // Own keys only: `in` would also accept "toString", "constructor", ….
  if (body.session && body.session !== "auto" && !Object.hasOwn(KNOWN_SESSIONS, body.session)) {
    return errorResponse(400, `Unknown session "${body.session}".`);
  }
  const id = knownDesktop(body.desktop);
  if (!id) return errorResponse(404, "Unknown desktop.");
  const stateDir = desktopStateDir(id);
  const overrides = { resolution: body.resolution, session: body.session };
  // Dedicated desktops get their display from the pool.
  const start = () => (id === DEFAULT_DESKTOP_ID
    ? startDesktop({ ...overrides, stateDir })
    : startDedicatedDesktop(id, overrides));
  const stop = () => (id === DEFAULT_DESKTOP_ID ? stopDesktop(stateDir) : stopDedicatedDesktop(id).then(() => getDesktopStatus(stateDir)));

  try {
    switch (body.action) {
      case "start":
        return Response.json(toInfo(await start()));
      case "stop":
        return Response.json(toInfo(await stop()));
      case "restart":
        await stop();
        return Response.json(toInfo(await start()));
      default:
        return errorResponse(400, `Unknown action "${String(body.action)}".`);
    }
  } catch (err) {
    if (err instanceof DesktopError) return errorResponse(500, err.message, err.hint);
    if (err instanceof Error) return errorResponse(400, err.message);
    throw err;
  }
}
