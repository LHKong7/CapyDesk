/**
 * Which agent each window on a shared desktop belongs to, for the marks the
 * browser draws over the desktop. Server-only.
 *
 * A window belongs to an agent when it is that agent's Agent Terminal (by
 * title), when its process descends from an app the agent launched with
 * open_app, or, for apps that reuse an existing process (browsers), when it
 * first appeared within a few seconds after that launch. The window an
 * agent last acted on is recorded separately.
 *
 * The window list comes from one xdotool loop per poll, and only while a
 * browser is watching.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";

import type { DesktopWindowInfo } from "../agent/protocol";

export interface RawWindow {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  title: string;
  pid?: number;
}

export interface Launch {
  agentId: string;
  pid: number;
  at: number;
}

/** How long after an open_app a new window without a matching process still counts as that app's. */
export const LAUNCH_WINDOW_MS = 5_000;
/** How long the "acting on this window" mark lasts. */
export const ACTED_MS = 10_000;

/** One shell process per poll: every visible window's geometry, pid and title. */
export const LIST_WINDOWS_SCRIPT = `for w in $(xdotool search --onlyvisible --name '.*' 2>/dev/null); do
  echo "@@WINDOW $w"
  xdotool getwindowgeometry --shell "$w" 2>/dev/null
  echo "PID=$(xdotool getwindowpid "$w" 2>/dev/null)"
  printf 'NAME=%s\\n' "$(xdotool getwindowname "$w" 2>/dev/null | head -n 1)"
done`;

/** Parse LIST_WINDOWS_SCRIPT's output. Windows missing a geometry are skipped. */
export function parseWindowList(output: string): RawWindow[] {
  const windows: RawWindow[] = [];
  for (const block of output.split("@@WINDOW ").slice(1)) {
    const [idLine, ...lines] = block.split("\n");
    const fields = new Map<string, string>();
    for (const line of lines) {
      const eq = line.indexOf("=");
      if (eq > 0 && !fields.has(line.slice(0, eq))) fields.set(line.slice(0, eq), line.slice(eq + 1));
    }
    const num = (key: string) => Number(fields.get(key));
    const window: RawWindow = {
      id: idLine.trim(),
      x: num("X"),
      y: num("Y"),
      width: num("WIDTH"),
      height: num("HEIGHT"),
      title: fields.get("NAME") ?? "",
    };
    const pid = num("PID");
    if (Number.isInteger(pid) && pid > 0) window.pid = pid;
    if (!/^\d+$/.test(window.id) || ![window.x, window.y, window.width, window.height].every(Number.isFinite)) continue;
    windows.push(window);
  }
  return windows;
}

/** Leave out what isn't an application window: tiny ones and the full-screen desktop background. */
export function isAppWindow(window: RawWindow, screen: { width: number; height: number }): boolean {
  if (window.width < 80 || window.height < 40) return false;
  return !(window.x <= 0 && window.y <= 0 && window.width >= screen.width && window.height >= screen.height);
}

/** Parent process id from /proc (Linux), or null. */
export function parentPid(pid: number): number | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    // The command name (field 2) may contain spaces; fields after its closing parenthesis are fixed.
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const ppid = Number(rest[1]);
    return Number.isInteger(ppid) && ppid > 0 ? ppid : null;
  } catch {
    return null;
  }
}

export interface Attribution {
  /** Window id → owning agent. Sticky: once known, a window keeps its owner. */
  owners: Map<string, string>;
  /** Window id → when it was first seen. */
  firstSeen: Map<string, number>;
}

/**
 * Assign owners to windows not yet owned. `terminalTitles` maps an Agent
 * Terminal window title to its agent.
 */
export function attributeWindows(
  windows: RawWindow[],
  state: Attribution,
  {
    launches,
    terminalTitles,
    parentOf = parentPid,
    now = Date.now(),
  }: {
    launches: Launch[];
    terminalTitles: Map<string, string>;
    parentOf?: (pid: number) => number | null;
    now?: number;
  },
) {
  const launchedBy = new Map(launches.map((launch) => [launch.pid, launch.agentId]));
  for (const window of windows) {
    if (!state.firstSeen.has(window.id)) state.firstSeen.set(window.id, now);
    if (state.owners.has(window.id)) continue;
    const terminal = terminalTitles.get(window.title);
    if (terminal) {
      state.owners.set(window.id, terminal);
      continue;
    }
    // The launched shell, or a process it started.
    let pid: number | null = window.pid ?? null;
    for (let depth = 0; pid && depth < 8; depth++) {
      const agentId = launchedBy.get(pid);
      if (agentId) {
        state.owners.set(window.id, agentId);
        break;
      }
      pid = parentOf(pid);
    }
    if (state.owners.has(window.id)) continue;
    // Apps that hand the window to an existing process: the latest launch shortly before it appeared.
    const seen = state.firstSeen.get(window.id)!;
    const launch = launches
      .filter((item) => item.at <= seen && seen - item.at <= LAUNCH_WINDOW_MS)
      .sort((a, b) => b.at - a.at)[0];
    if (launch) state.owners.set(window.id, launch.agentId);
  }
  // Forget windows that are gone.
  const present = new Set(windows.map((window) => window.id));
  for (const id of state.firstSeen.keys()) {
    if (!present.has(id)) {
      state.firstSeen.delete(id);
      state.owners.delete(id);
    }
  }
}

interface TrackerOptions {
  /** The desktop's X display and size, or null when it is not running. */
  desktop: () => Promise<{ display: number; width: number; height: number } | null>;
  /** Agent Terminal window title → agent id. */
  terminalTitles: () => Map<string, string>;
  onUpdate: (windows: DesktopWindowInfo[]) => void;
  intervalMs?: number;
  log?: (message: string) => void;
}

function run(display: number, command: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(command, args, { env: { ...process.env, DISPLAY: `:${display}` }, timeout: 3_000, maxBuffer: 1024 * 1024 },
      (error, stdout) => resolve(error ? "" : String(stdout)));
  });
}

export class WindowTracker {
  private watchers = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  private launches: Launch[] = [];
  private readonly attribution: Attribution = { owners: new Map(), firstSeen: new Map() };
  /** Window id → the agent that last acted on it, and when. */
  private readonly actors = new Map<string, { agentId: string; at: number }>();
  private last = "";
  private windows: DesktopWindowInfo[] = [];

  constructor(private readonly options: TrackerOptions) {}

  /** A browser started (`true`) or stopped watching the desktop. */
  setWatching(watching: boolean) {
    this.watchers = Math.max(0, this.watchers + (watching ? 1 : -1));
    if (this.watchers > 0 && !this.timer) {
      this.timer = setInterval(() => void this.poll(), this.options.intervalMs ?? 1_000);
      this.timer.unref?.();
      void this.poll();
    } else if (this.watchers === 0 && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  current(): DesktopWindowInfo[] {
    return this.windows;
  }

  opened(agentId: string, pid: number) {
    const now = Date.now();
    this.launches = [...this.launches.filter((launch) => now - launch.at < 10 * 60_000), { agentId, pid, at: now }].slice(-50);
    if (this.watchers) setTimeout(() => void this.poll(), 1_500).unref?.();
  }

  /** The agent just acted: remember the focused window as the one it works on. */
  async acted(agentId: string) {
    if (!this.watchers) return;
    const desktop = await this.options.desktop();
    if (!desktop) return;
    const id = (await run(desktop.display, "xdotool", ["getactivewindow"])).trim();
    if (/^\d+$/.test(id)) this.actors.set(id, { agentId, at: Date.now() });
    void this.poll();
  }

  private async poll() {
    if (this.polling) return;
    this.polling = true;
    try {
      const desktop = await this.options.desktop();
      const raw = desktop ? parseWindowList(await run(desktop.display, "sh", ["-c", LIST_WINDOWS_SCRIPT])) : [];
      const windows = desktop ? raw.filter((window) => isAppWindow(window, desktop)) : [];
      attributeWindows(windows, this.attribution, {
        launches: this.launches,
        terminalTitles: this.options.terminalTitles(),
      });
      const now = Date.now();
      for (const [id, actor] of this.actors) {
        if (now - actor.at > ACTED_MS || !windows.some((window) => window.id === id)) this.actors.delete(id);
      }
      this.windows = windows.map((window) => {
        const actor = this.actors.get(window.id);
        return {
          id: window.id,
          x: window.x,
          y: window.y,
          width: window.width,
          height: window.height,
          title: window.title,
          owner: this.attribution.owners.get(window.id),
          actor: actor?.agentId,
          actedAt: actor?.at,
        };
      });
      const snapshot = JSON.stringify(this.windows);
      if (snapshot !== this.last) {
        this.last = snapshot;
        this.options.onUpdate(this.windows);
      }
    } catch (error) {
      this.options.log?.(`window tracking failed: ${(error as Error).message}`);
    } finally {
      this.polling = false;
    }
  }

  dispose() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
