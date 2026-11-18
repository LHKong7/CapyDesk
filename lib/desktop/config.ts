import path from "node:path";

/**
 * Desktop sessions anywhere knows how to launch. `auto` picks the first one
 * that is installed. Anything else passed as a session is treated as a raw
 * shell command (e.g. `--session "xterm -maximized"`).
 */
export const KNOWN_SESSIONS = {
  xfce: { label: "Xfce", command: ["xfce4-session"], useDbus: true },
  lxqt: { label: "LXQt", command: ["startlxqt"], useDbus: true },
  mate: { label: "MATE", command: ["mate-session"], useDbus: true },
  openbox: { label: "Openbox", command: ["openbox-session"], useDbus: true },
  fluxbox: { label: "Fluxbox", command: ["startfluxbox"], useDbus: false },
  xterm: { label: "xterm", command: ["xterm", "-maximized"], useDbus: false },
} as const;

export type KnownSession = keyof typeof KNOWN_SESSIONS;

export interface DesktopConfig {
  /** X display number, e.g. 99 for `:99`. */
  display: number;
  width: number;
  height: number;
  /** Color depth of the virtual framebuffer (16 or 24). */
  depth: number;
  /** TCP port x11vnc listens on (always bound to 127.0.0.1). */
  vncPort: number;
  /** `auto`, a key of KNOWN_SESSIONS, or a custom shell command. */
  session: string;
  /** Optional VNC password. Classic VNC auth only uses the first 8 characters. */
  vncPassword?: string;
  /** Where pid/state files and logs are written. */
  stateDir: string;
}

const DEFAULT_DISPLAY = 99;
const DEFAULT_RESOLUTION = "1920x1080x24";

export function parseResolution(value: string): {
  width: number;
  height: number;
  depth: number;
} {
  const match = /^(\d{3,5})x(\d{3,5})(?:x(\d{1,2}))?$/.exec(value.trim());
  if (!match) {
    throw new Error(
      `Invalid resolution "${value}". Expected WIDTHxHEIGHT or WIDTHxHEIGHTxDEPTH, e.g. 1920x1080x24.`,
    );
  }
  const width = Number(match[1]);
  const height = Number(match[2]);
  const depth = match[3] ? Number(match[3]) : 24;
  if (![16, 24].includes(depth)) {
    throw new Error(`Unsupported color depth ${depth}. Use 16 or 24.`);
  }
  return { width, height, depth };
}

export function parseDisplay(value: string | number): number {
  const n = Number(String(value).replace(/^:/, ""));
  if (!Number.isInteger(n) || n < 0 || n > 65535 - 5900) {
    throw new Error(`Invalid display "${value}". Expected something like :99.`);
  }
  return n;
}

function parsePort(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`Invalid port "${value}".`);
  }
  return n;
}

export interface ConfigOverrides {
  display?: string | number;
  resolution?: string;
  vncPort?: string | number;
  session?: string;
  vncPassword?: string;
  stateDir?: string;
}

/**
 * Resolve the desktop configuration from (in priority order) explicit
 * overrides, ANYWHERE_* environment variables and defaults.
 */
export function resolveConfig(overrides: ConfigOverrides = {}): DesktopConfig {
  const env = process.env;
  const display = parseDisplay(
    overrides.display ?? env.ANYWHERE_DISPLAY ?? DEFAULT_DISPLAY,
  );
  const { width, height, depth } = parseResolution(
    overrides.resolution ?? env.ANYWHERE_RESOLUTION ?? DEFAULT_RESOLUTION,
  );
  const portValue = overrides.vncPort ?? env.ANYWHERE_VNC_PORT;
  const vncPort =
    portValue !== undefined && portValue !== ""
      ? parsePort(String(portValue))
      : 5900 + display;

  return {
    display,
    width,
    height,
    depth,
    vncPort,
    session: (overrides.session ?? env.ANYWHERE_SESSION ?? "auto").trim(),
    vncPassword: overrides.vncPassword ?? (env.ANYWHERE_VNC_PASSWORD || undefined),
    stateDir: resolveStateDir(overrides.stateDir),
  };
}

/** The desktop anywhere has always started (`<stateDir>/desktop.json`, ANYWHERE_DISPLAY). */
export const DEFAULT_DESKTOP_ID = "main";

const DESKTOP_ID = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

export function isDesktopId(id: string): boolean {
  return DESKTOP_ID.test(id);
}

/**
 * Whether a desktop with this id can exist. Only the default desktop until
 * the desktop pool allocates displays for others.
 */
export function isKnownDesktop(id: string): boolean {
  return id === DEFAULT_DESKTOP_ID;
}

/** State directory of one desktop: the default keeps `<stateDir>`, others get `<stateDir>/desktops/<id>`. */
export function desktopStateDir(id: string = DEFAULT_DESKTOP_ID, stateDir = resolveStateDir()): string {
  if (!isDesktopId(id)) throw new Error(`Invalid desktop id "${id}".`);
  return id === DEFAULT_DESKTOP_ID ? stateDir : path.join(stateDir, "desktops", id);
}

/**
 * Directory for pid/state files and logs. Resolved separately from the rest of
 * the config because status/stop only need this and must not fail on bad env.
 */
export function resolveStateDir(override?: string): string {
  const dir = override ?? process.env.ANYWHERE_STATE_DIR;
  // These are runtime paths; `turbopackIgnore` stops the build from tracing
  // the whole project into the server output because of them.
  return dir
    ? path.resolve(/*turbopackIgnore: true*/ dir)
    : path.join(/*turbopackIgnore: true*/ process.cwd(), ".anywhere");
}
