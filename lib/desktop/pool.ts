/**
 * Dedicated desktops (server-only): an agent whose profile says
 * `desktop.mode: "dedicated"` gets its own Xvfb + session + x11vnc in
 * `<stateDir>/desktops/<agentId>/`, on the first free display from :100.
 * The shared desktop ("main") stays where it always was.
 *
 * Dedicated desktops default to a light session (Openbox when installed)
 * at 1280x800; CAPYDESK_DEDICATED_SESSION / CAPYDESK_DEDICATED_RESOLUTION
 * change that.
 */
import fs from "node:fs";
import path from "node:path";

import { readProfile } from "../agent/profile-store";
import { DEFAULT_DESKTOP_ID, desktopStateDir, isDesktopId, resolveStateDir } from "./config";
import { DesktopError, getDesktopStatus, readState, startDesktop, stopDesktop, which, type DesktopStatus } from "./manager";
import { envSetting } from "../system/env";

const FIRST_DISPLAY = 100;
const LAST_DISPLAY = 199;
const DEFAULT_RESOLUTION = "1280x800x24";

/** Whether a desktop with this id exists: the shared one, or an agent's dedicated one. */
export function isKnownDesktopId(id: string, stateDir = resolveStateDir()): boolean {
  if (!isDesktopId(id)) return false;
  if (id === DEFAULT_DESKTOP_ID) return true;
  try {
    return readProfile(stateDir, id)?.desktop?.mode === "dedicated";
  } catch {
    return false;
  }
}

function dedicatedSession(): string {
  return envSetting("DEDICATED_SESSION") || (which("openbox-session") ? "openbox" : "auto");
}

/** Displays recorded by other dedicated desktops, so two never pick the same one. */
function claimedDisplays(stateDir: string, except: string): Set<number> {
  const claimed = new Set<number>();
  let ids: string[] = [];
  try {
    ids = fs.readdirSync(path.join(stateDir, "desktops"));
  } catch {
    return claimed;
  }
  for (const id of ids) {
    if (id === except || !isDesktopId(id)) continue;
    const display = readState(desktopStateDir(id, stateDir))?.display;
    if (display !== undefined) claimed.add(display);
  }
  return claimed;
}

/** Free displays to try, in order. A display is taken when an X server holds its lock or socket. */
export function candidateDisplays(stateDir: string, agentId: string, exists = fs.existsSync): number[] {
  const claimed = claimedDisplays(stateDir, agentId);
  const displays: number[] = [];
  for (let n = FIRST_DISPLAY; n <= LAST_DISPLAY; n++) {
    if (claimed.has(n) || exists(`/tmp/.X${n}-lock`) || exists(`/tmp/.X11-unix/X${n}`)) continue;
    displays.push(n);
  }
  return displays;
}

/** Starting desktops one at a time keeps two agents from racing for the same display. */
let queue: Promise<unknown> = Promise.resolve();
function serialized<T>(task: () => Promise<T>): Promise<T> {
  const result = queue.then(task, task);
  queue = result.catch(() => {});
  return result;
}

/** Start (or find running) the agent's dedicated desktop. */
export function startDedicatedDesktop(
  agentId: string,
  { stateDir = resolveStateDir(), resolution, session }: { stateDir?: string; resolution?: string; session?: string } = {},
): Promise<DesktopStatus> {
  return serialized(async () => {
    const dir = desktopStateDir(agentId, stateDir);
    const current = await getDesktopStatus(dir);
    if (current.running) return current;
    const previous = current.state?.display;
    const options = {
      stateDir: dir,
      resolution: resolution ?? envSetting("DEDICATED_RESOLUTION") ?? DEFAULT_RESOLUTION,
      session: session ?? dedicatedSession(),
    };
    // Prefer the display it had before; otherwise the first free one. A display
    // or VNC port taken by something we can't see makes startDesktop fail: try the next.
    const tries = [...(previous !== undefined ? [previous] : []), ...candidateDisplays(stateDir, agentId)].slice(0, 4);
    let lastError: unknown = new DesktopError("没有可用的显示编号（:100–:199 都被占用）。");
    for (const display of tries) {
      try {
        return await startDesktop({ ...options, display });
      } catch (error) {
        lastError = error;
        const message = (error as Error).message;
        if (!/already used|already in use/i.test(message)) break;
      }
    }
    throw lastError;
  });
}

export async function stopDedicatedDesktop(agentId: string, stateDir = resolveStateDir()) {
  const dir = desktopStateDir(agentId, stateDir);
  if (readState(dir)) await stopDesktop(dir);
}

/** Stop the desktop and remove its directory (logs and state), e.g. when its agent is deleted. */
export async function removeDedicatedDesktop(agentId: string, stateDir = resolveStateDir()) {
  await stopDedicatedDesktop(agentId, stateDir).catch(() => {});
  fs.rmSync(desktopStateDir(agentId, stateDir), { recursive: true, force: true });
}

/** How many dedicated desktops are running now, other than `except`'s. */
export async function runningDedicatedDesktops(stateDir = resolveStateDir(), except?: string): Promise<number> {
  let ids: string[] = [];
  try {
    ids = fs.readdirSync(path.join(stateDir, "desktops")).filter((id) => id !== except && isDesktopId(id));
  } catch {
    return 0;
  }
  const statuses = await Promise.all(ids.map((id) => getDesktopStatus(desktopStateDir(id, stateDir))));
  return statuses.filter((status) => status.running).length;
}
