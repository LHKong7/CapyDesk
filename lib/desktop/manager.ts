/**
 * Headless desktop process manager.
 *
 * A "desktop" is three long-lived processes, all rendered on the CPU:
 *
 *   Xvfb      virtual X server that draws into an in-memory framebuffer
 *   session   a desktop session (Xfce by default) running on that display
 *   x11vnc    serves the framebuffer over VNC on 127.0.0.1
 *
 * Processes are started detached (each in its own process group) and their
 * pids are written to `<stateDir>/desktop.json`, so the CLI and the web server
 * can both start, inspect and stop the same desktop.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

import { findBrowser } from "./browser";
import { tailFile } from "./log-tail";

import {
  KNOWN_SESSIONS,
  resolveConfig,
  resolveStateDir,
  type ConfigOverrides,
  type DesktopConfig,
  type KnownSession,
} from "./config";

export class DesktopError extends Error {
  constructor(
    message: string,
    readonly hint?: string,
  ) {
    super(message);
    this.name = "DesktopError";
  }
}

const INSTALL_HINT = "Install the system packages with: sudo ./scripts/install-ubuntu-deps.sh";

export type ProcessName = "xvfb" | "session" | "vnc";

export interface DesktopState {
  version: 1;
  display: number;
  width: number;
  height: number;
  depth: number;
  vncPort: number;
  session: { name: string; label: string; command: string[] };
  passwordProtected: boolean;
  startedAt: string;
  /** Kernel boot id when the desktop started; pids from another boot are meaningless. */
  bootId?: string;
  pids: Record<ProcessName, number>;
}

export interface DesktopStatus {
  /** X server and VNC server are up and VNC accepts connections. */
  running: boolean;
  /** Running, and the desktop session process is still alive too. */
  healthy: boolean;
  state: DesktopState | null;
  processes: Record<ProcessName, boolean> | null;
  stateDir: string;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Locate an executable on PATH, like `command -v`. */
export function which(command: string): string | null {
  if (command.includes("/")) {
    return isExecutable(command) ? command : null;
  }
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, command);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

function isExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** True if the pid exists and is not a zombie. */
export function isAlive(pid: number | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
  try {
    // Field 3 of /proc/<pid>/stat is the state; "Z" means zombie.
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
    return state !== "Z";
  } catch {
    return true;
  }
}

/** Resolve true if something accepts connections at the given address. */
function canConnect(options: net.NetConnectOpts, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(options);
    const done = (ok: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/**
 * True if something listens on 127.0.0.1/0.0.0.0:<port>. Reads /proc/net/tcp
 * instead of connecting, so status polling doesn't spam the x11vnc log with
 * empty client connections.
 */
async function isPortListening(port: number): Promise<boolean> {
  const portHex = port.toString(16).toUpperCase().padStart(4, "0");
  try {
    const table = fs.readFileSync("/proc/net/tcp", "utf8");
    return table.split("\n").some((line) => {
      const [, local, , state] = line.trim().split(/\s+/);
      return state === "0A" && local?.endsWith(`:${portHex}`); // 0A = LISTEN
    });
  } catch {
    return canConnect({ host: "127.0.0.1", port });
  }
}

/** Changes on every reboot, so recorded pids can be told apart from reused ones. */
function currentBootId(): string | undefined {
  try {
    return fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

/** False when the state was written before a reboot (its pids now belong to other processes). */
function fromThisBoot(state: DesktopState): boolean {
  const now = currentBootId();
  return !state.bootId || !now || state.bootId === now;
}

const xSocketPath = (display: number) => `/tmp/.X11-unix/X${display}`;
const xLockPath = (display: number) => `/tmp/.X${display}-lock`;

function readXLockPid(display: number): number | null {
  try {
    const pid = Number(fs.readFileSync(xLockPath(display), "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// State + lock files
// ---------------------------------------------------------------------------

const statePath = (stateDir: string) => path.join(stateDir, "desktop.json");
const lockPath = (stateDir: string) => path.join(stateDir, "desktop.lock");
export const logDir = (stateDir: string) => path.join(stateDir, "logs");
const passwordPath = (stateDir: string) => path.join(stateDir, "vncpasswd");

export function readState(stateDir = resolveStateDir()): DesktopState | null {
  try {
    const state = JSON.parse(fs.readFileSync(statePath(stateDir), "utf8")) as DesktopState;
    return state.version === 1 ? state : null;
  } catch {
    return null;
  }
}

function writeState(stateDir: string, state: DesktopState) {
  const file = statePath(stateDir);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(state, null, 2));
  fs.renameSync(`${file}.tmp`, file);
}

/**
 * Cross-process lock so the CLI and the web server can't start/stop the
 * desktop at the same time.
 */
async function withLock<T>(stateDir: string, fn: () => Promise<T>): Promise<T> {
  fs.mkdirSync(stateDir, { recursive: true });
  const file = lockPath(stateDir);
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      const fd = fs.openSync(file, "wx");
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      let owner: number;
      let ageMs: number;
      try {
        owner = Number(fs.readFileSync(file, "utf8").trim());
        ageMs = Date.now() - fs.statSync(file).mtimeMs;
      } catch {
        continue; // Released while we looked.
      }
      // An empty file is a lock whose owner hasn't written its pid yet; only
      // treat it as stale once it has stayed empty for a while.
      const pending = !owner && ageMs < 5_000;
      if (!pending && !isAlive(owner)) {
        fs.rmSync(file, { force: true });
        continue;
      }
      if (Date.now() > deadline) {
        throw new DesktopError(
          `Another CapyDesk process (pid ${owner}) is starting or stopping the desktop.`,
        );
      }
      await sleep(200);
    }
  }
  try {
    return await fn();
  } finally {
    fs.rmSync(file, { force: true });
  }
}

// ---------------------------------------------------------------------------
// Process spawning
// ---------------------------------------------------------------------------

interface Daemon {
  name: ProcessName;
  child: ChildProcess;
  pid: number;
  /** Set once the process exits (or fails to spawn). */
  exit: { code: number | null; signal: NodeJS.Signals | null; error?: Error } | null;
  logFile: string;
}

function spawnDaemon(
  name: ProcessName,
  command: string[],
  env: Env,
  stateDir: string,
): Daemon {
  const dir = logDir(stateDir);
  fs.mkdirSync(dir, { recursive: true });
  const logFile = path.join(dir, `${name}.log`);
  const fd = fs.openSync(logFile, "w");
  fs.writeSync(fd, `[capydesk] ${new Date().toISOString()} $ ${command.join(" ")}\n`);

  // detached => the process becomes the leader of a new process group, so we
  // can later signal it together with everything it spawned.
  const child: ChildProcess = spawn(command[0], command.slice(1), {
    detached: true,
    stdio: ["ignore", fd, fd],
    env: env as NodeJS.ProcessEnv,
  });
  fs.closeSync(fd);

  const daemon: Daemon = { name, child, pid: child.pid ?? -1, exit: null, logFile };
  child.once("error", (error) => {
    daemon.exit = { code: null, signal: null, error };
  });
  child.once("exit", (code, signal) => {
    daemon.exit = { code, signal };
  });
  child.unref();
  return daemon;
}

function describeExit(daemon: Daemon): string {
  const exit = daemon.exit;
  const how = exit?.error
    ? exit.error.message
    : exit?.signal
      ? `killed by ${exit.signal}`
      : `exited with code ${exit?.code}`;
  const log = tailFile(daemon.logFile, 15);
  return `${daemon.name} ${how}.${log ? `\n--- ${daemon.logFile} ---\n${log}` : ""}`;
}

/** Poll until `check` resolves true, failing fast if the daemon dies. */
async function waitUntilReady(
  daemon: Daemon,
  what: string,
  check: () => Promise<boolean>,
  timeoutMs = 15_000,
) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (daemon.exit) throw new DesktopError(`Failed to start ${what}: ${describeExit(daemon)}`);
    if (await check()) return;
    if (Date.now() > deadline) {
      throw new DesktopError(
        `Timed out waiting for ${what}.`,
        `Check the log at ${daemon.logFile}`,
      );
    }
    await sleep(100);
  }
}

/** Live (non-zombie) processes in a process group, read from /proc. */
function groupMembers(pgid: number): number[] {
  const members: number[] = [];
  let entries: string[];
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return isAlive(pgid) ? [pgid] : [];
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${entry}/stat`, "utf8");
      // After "(comm)": state, ppid, pgrp, ...
      const [state, , pgrp] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (state !== "Z" && Number(pgrp) === pgid) members.push(Number(entry));
    } catch {
      /* process exited while scanning */
    }
  }
  return members;
}

/**
 * SIGTERM a whole process group (the daemon and everything it spawned),
 * escalating to SIGKILL for anything still alive after a grace period.
 */
async function killGroup(pgid: number, graceMs = 4_000) {
  if (pgid <= 0) return;
  const signal = (sig: NodeJS.Signals) => {
    try {
      process.kill(-pgid, sig);
    } catch {
      /* group already gone */
    }
  };
  if (groupMembers(pgid).length === 0) return;
  signal("SIGTERM");
  const deadline = Date.now() + graceMs;
  while (groupMembers(pgid).length > 0 && Date.now() < deadline) await sleep(100);
  if (groupMembers(pgid).length > 0) {
    signal("SIGKILL");
    await sleep(100);
  }
}

/**
 * Environment for processes inside the virtual desktop. We drop variables
 * that would make apps talk to the *host's* graphical session (if the server
 * itself was launched from one) and force Mesa's CPU renderer for OpenGL.
 */
type Env = Record<string, string | undefined>;

/**
 * Make sure programs use a UTF-8 locale. Minimal servers and containers often
 * leave LANG unset (POSIX locale), which makes terminals show non-ASCII text
 * (e.g. Chinese) as "?" or "_". C.UTF-8 is built into glibc, so it always exists.
 */
export function withUtf8Locale<T extends Record<string, string | undefined>>(env: T): T {
  const active = env.LC_ALL || env.LC_CTYPE || env.LANG || "";
  if (/utf-?8/i.test(active)) return env;
  const fixed: Record<string, string | undefined> = { ...env, LANG: "C.UTF-8" };
  // A non-UTF-8 LC_ALL/LC_CTYPE would override LANG.
  delete fixed.LC_ALL;
  delete fixed.LC_CTYPE;
  return fixed as T;
}

function desktopEnv(display: number): Env {
  const env: Env = {};
  const drop = new Set([
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XAUTHORITY",
    "DBUS_SESSION_BUS_ADDRESS",
    "SESSION_MANAGER",
    "DESKTOP_SESSION",
    "XDG_CURRENT_DESKTOP",
    "XDG_SESSION_DESKTOP",
    "XDG_SESSION_ID",
    "NODE_ENV",
    "NODE_OPTIONS",
  ]);
  for (const [key, value] of Object.entries(process.env)) {
    if (drop.has(key) || /^(__NEXT|NEXT_|TURBOPACK|npm_|GNOME_|KDE_)/.test(key)) continue;
    env[key] = value;
  }
  return {
    ...withUtf8Locale(env),
    DISPLAY: `:${display}`,
    XDG_SESSION_TYPE: "x11",
    // Software (CPU) OpenGL via Mesa llvmpipe — there is no GPU in the loop.
    LIBGL_ALWAYS_SOFTWARE: "1",
    GALLIUM_DRIVER: "llvmpipe",
  };
}

interface ResolvedSession {
  name: string;
  label: string;
  command: string[];
}

function resolveSession(session: string): ResolvedSession {
  const known = (name: KnownSession): ResolvedSession => ({
    name,
    label: KNOWN_SESSIONS[name].label,
    command: [...KNOWN_SESSIONS[name].command],
  });

  if (session === "auto") {
    for (const name of Object.keys(KNOWN_SESSIONS) as KnownSession[]) {
      if (which(KNOWN_SESSIONS[name].command[0])) return known(name);
    }
    throw new DesktopError(
      "No desktop session found (looked for Xfce, LXQt, MATE, Openbox, Fluxbox and xterm).",
      INSTALL_HINT,
    );
  }

  if (Object.hasOwn(KNOWN_SESSIONS, session)) {
    const resolved = known(session as KnownSession);
    if (!which(resolved.command[0])) {
      throw new DesktopError(
        `Session "${session}" needs \`${resolved.command[0]}\`, which is not installed.`,
        INSTALL_HINT,
      );
    }
    return resolved;
  }

  // Anything else is a custom command, e.g. CAPYDESK_SESSION="xterm -fa Mono".
  return { name: "custom", label: session, command: ["sh", "-c", session] };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface DependencyCheck {
  name: string;
  purpose: string;
  /** `session` deps are alternatives: at least one of them is needed. */
  kind: "required" | "optional" | "session";
  path: string | null;
}

export function checkDependencies(): DependencyCheck[] {
  const deps: Omit<DependencyCheck, "path">[] = [
    { name: "Xvfb", purpose: "virtual X server (CPU framebuffer)", kind: "required" },
    { name: "x11vnc", purpose: "VNC server for the framebuffer", kind: "required" },
    { name: "dbus-launch", purpose: "session bus for desktop apps", kind: "optional" },
    { name: "tmux", purpose: "agent: visible Agent Terminal", kind: "optional" },
    { name: "xdotool", purpose: "agent: mouse and keyboard control", kind: "optional" },
    { name: "import", purpose: "agent: screenshots (ImageMagick)", kind: "optional" },
    { name: "bwrap", purpose: "agent: sandbox for shell commands (bubblewrap)", kind: "optional" },
    { name: "pdftotext", purpose: "agent: PDF text for read_document (poppler-utils)", kind: "optional" },
    { name: "chrome", purpose: "agent: browser tools (Chrome or Chromium; CAPYDESK_BROWSER)", kind: "optional" },
    ...(Object.keys(KNOWN_SESSIONS) as KnownSession[]).map((key) => ({
      name: KNOWN_SESSIONS[key].command[0],
      purpose: `${KNOWN_SESSIONS[key].label} desktop session`,
      kind: "session" as const,
    })),
  ];
  // The browser is any of several commands (lib/desktop/browser.ts).
  return deps.map((dep) => ({ ...dep, path: dep.name === "chrome" ? findBrowser()?.path ?? null : which(dep.name) }));
}

export async function getDesktopStatus(stateDir = resolveStateDir()): Promise<DesktopStatus> {
  const state = readState(stateDir);
  if (!state) {
    return { running: false, healthy: false, state: null, processes: null, stateDir };
  }
  const sameBoot = fromThisBoot(state);
  const processes = {
    xvfb: sameBoot && isAlive(state.pids.xvfb),
    session: sameBoot && isAlive(state.pids.session),
    vnc: sameBoot && isAlive(state.pids.vnc),
  };
  const vncReachable =
    processes.vnc && (await isPortListening(state.vncPort));
  const running = processes.xvfb && vncReachable;
  return { running, healthy: running && processes.session, state, processes, stateDir };
}

/** Where the WebSocket proxy should connect, or null if the desktop is down. */
export async function getVncTarget(stateDir = resolveStateDir()): Promise<{ host: string; port: number } | null> {
  const status = await getDesktopStatus(stateDir);
  return status.running && status.state ? { host: "127.0.0.1", port: status.state.vncPort } : null;
}

/**
 * Start the headless desktop. Idempotent: if it is already running the
 * current status is returned unchanged.
 */
export async function startDesktop(overrides: ConfigOverrides = {}): Promise<DesktopStatus> {
  const config: DesktopConfig = resolveConfig(overrides);

  return withLock(config.stateDir, async () => {
    const current = await getDesktopStatus(config.stateDir);
    if (current.running) return current;
    // Leftovers from a crashed/partial start: clean them up first.
    if (current.state) await stopProcesses(config.stateDir, current.state);

    const xvfbBin = which("Xvfb");
    const vncBin = which("x11vnc");
    if (!xvfbBin) throw new DesktopError("Xvfb is not installed.", INSTALL_HINT);
    if (!vncBin) throw new DesktopError("x11vnc is not installed.", INSTALL_HINT);
    const session = resolveSession(config.session);

    const { display, vncPort } = config;
    const lockOwner = readXLockPid(display);
    if (lockOwner && isAlive(lockOwner)) {
      throw new DesktopError(
        `Display :${display} is already used by another X server (pid ${lockOwner}).`,
        "Choose another display with --display or CAPYDESK_DISPLAY.",
      );
    }
    // A stale socket would make the readiness probe below misleading.
    try {
      fs.rmSync(xSocketPath(display), { force: true });
    } catch {
      /* owned by another user; Xvfb will report the conflict */
    }
    if (await isPortListening(vncPort)) {
      throw new DesktopError(
        `Port ${vncPort} is already in use.`,
        "Choose another VNC port with --vnc-port or CAPYDESK_VNC_PORT.",
      );
    }

    const env = desktopEnv(display);
    const started: Daemon[] = [];
    try {
      // 1. Virtual X server. Everything is rasterised in system memory by the CPU.
      const xvfb = spawnDaemon(
        "xvfb",
        [
          xvfbBin,
          `:${display}`,
          "-screen", "0", `${config.width}x${config.height}x${config.depth}`,
          "-dpi", "96",
          "-nolisten", "tcp",
          "-noreset",
          "+extension", "GLX",
          "+extension", "RANDR",
          "+extension", "RENDER",
        ],
        env,
        config.stateDir,
      );
      started.push(xvfb);
      await waitUntilReady(xvfb, `Xvfb on :${display}`, () =>
        canConnect({ path: xSocketPath(display) }),
      );

      // 2. Desktop session, with its own D-Bus session bus when available.
      const dbusLaunch = which("dbus-launch");
      const sessionCommand = dbusLaunch
        ? [dbusLaunch, "--exit-with-session", ...session.command]
        : session.command;
      const sessionDaemon = spawnDaemon("session", sessionCommand, env, config.stateDir);
      started.push(sessionDaemon);

      // 3. VNC server exposing the framebuffer on localhost only. Browsers
      //    reach it through the WebSocket proxy in server.ts.
      const authArgs: string[] = ["-nopw"];
      if (config.vncPassword) {
        // Passed via a file (deleted by x11vnc after reading) so the password
        // never shows up in `ps`.
        const file = passwordPath(config.stateDir);
        fs.writeFileSync(file, `${config.vncPassword}\n`, { mode: 0o600 });
        authArgs.splice(0, 1, "-passwdfile", `rm:${file}`);
      }
      const vnc = spawnDaemon(
        "vnc",
        [
          vncBin,
          "-display", `:${display}`,
          "-rfbport", String(vncPort),
          "-localhost",
          "-noipv6",
          "-forever",
          "-shared",
          "-noxdamage",
          "-xkb",
          "-desktop", `CapyDesk :${display}`,
          ...authArgs,
        ],
        env,
        config.stateDir,
      );
      started.push(vnc);
      await waitUntilReady(vnc, `x11vnc on port ${vncPort}`, () =>
        isPortListening(vncPort),
      );

      // Give the session a moment so an immediate crash is reported here
      // rather than showing up as a black screen.
      await sleep(500);
      if (sessionDaemon.exit) {
        throw new DesktopError(`Desktop session failed: ${describeExit(sessionDaemon)}`);
      }

      writeState(config.stateDir, {
        version: 1,
        display,
        width: config.width,
        height: config.height,
        depth: config.depth,
        vncPort,
        session,
        passwordProtected: Boolean(config.vncPassword),
        startedAt: new Date().toISOString(),
        bootId: currentBootId(),
        pids: { xvfb: xvfb.pid, session: sessionDaemon.pid, vnc: vnc.pid },
      });
    } catch (err) {
      for (const daemon of started.reverse()) await killGroup(daemon.pid, 1_000);
      fs.rmSync(passwordPath(config.stateDir), { force: true });
      throw err;
    }

    return getDesktopStatus(config.stateDir);
  });
}

async function stopProcesses(stateDir: string, state: DesktopState) {
  // After a reboot the recorded pids may belong to unrelated process groups:
  // only clean up the files then.
  if (!fromThisBoot(state)) {
    fs.rmSync(statePath(stateDir), { force: true });
    fs.rmSync(passwordPath(stateDir), { force: true });
    return;
  }
  // VNC first, then the X server: once X is gone every client of the session
  // exits immediately, instead of xfce4-session's ~3s graceful logout.
  await killGroup(state.pids.vnc);
  await killGroup(state.pids.xvfb);
  await killGroup(state.pids.session);
  fs.rmSync(statePath(stateDir), { force: true });
  fs.rmSync(passwordPath(stateDir), { force: true });
}

/** Stop the desktop if it is running. Resolves to the final status. */
export async function stopDesktop(stateDir = resolveStateDir()): Promise<DesktopStatus> {
  return withLock(stateDir, async () => {
    const state = readState(stateDir);
    if (state) await stopProcesses(stateDir, state);
    return getDesktopStatus(stateDir);
  });
}

export function readLogs(name: ProcessName, lines = 50, stateDir = resolveStateDir()): string {
  return tailFile(path.join(logDir(stateDir), `${name}.log`), lines);
}
