/**
 * Starting an agent's browser: Chrome/Chromium with its own profile, no
 * first-run or default-browser prompts, visible on the agent's X display or
 * headless, and a DevTools connection to it.
 *
 * The connection is a pipe by default (`--remote-debugging-pipe`): no local
 * port that other processes (another agent's shell) could drive this
 * browser through, and the browser quits by itself when CapySpark's process
 * dies, however it dies. `CAPYDESK_BROWSER_TRANSPORT=port` uses
 * `--remote-debugging-port=0` and the WebSocket announced in
 * DevToolsActivePort instead.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";

import { CdpConnection, PipeTransport, connectWebSocket } from "./cdp";

export type BrowserTransport = "pipe" | "port";

export interface LaunchOptions {
  executable: string;
  userDataDir: string;
  /** No window: an agent without a desktop (or a machine without X). */
  headless: boolean;
  /** The X display for a visible browser. */
  display?: string;
  transport: BrowserTransport;
  /** More switches (CAPYDESK_BROWSER_ARGS), e.g. --no-sandbox in a container. */
  extraArgs?: string[];
  windowSize?: { width: number; height: number };
  log?: (message: string) => void;
  startTimeoutMs?: number;
}

export interface LaunchedBrowser {
  process: ChildProcess;
  connection: CdpConnection;
  pid: number;
}

export const DEFAULT_WINDOW = { width: 1280, height: 800 };

/** The browser's command line (without the executable). */
export function browserArgs(options: Pick<LaunchOptions, "userDataDir" | "headless" | "transport" | "extraArgs" | "windowSize">): string[] {
  const size = options.windowSize ?? DEFAULT_WINDOW;
  const args = [
    `--user-data-dir=${options.userDataDir}`,
    options.transport === "pipe" ? "--remote-debugging-pipe" : "--remote-debugging-port=0",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-default-apps",
    "--disable-sync",
    "--disable-search-engine-choice-screen",
    "--disable-features=Translate,MediaRouter,OptimizationHints,AutofillServerCommunication",
    "--disable-crash-reporter",
    "--deny-permission-prompts",
    "--disable-notifications",
    // No keyring dialog on Linux desktops, no keychain prompt on macOS.
    "--password-store=basic",
    "--use-mock-keychain",
    `--window-size=${size.width},${size.height}`,
  ];
  if (options.headless) args.push("--headless=new", "--hide-scrollbars", "--mute-audio");
  // Chrome refuses to run as root with its sandbox on.
  if (process.getuid?.() === 0 && !options.extraArgs?.includes("--no-sandbox")) args.push("--no-sandbox");
  args.push(...(options.extraArgs ?? []), "about:blank");
  return args;
}

/** Switches from CAPYDESK_BROWSER_ARGS: whitespace-separated; only `--` switches are taken. */
export function parseExtraArgs(value: string | undefined): string[] {
  return (value ?? "").split(/\s+/).filter((arg) => arg.startsWith("--") && !/^--(user-data-dir|remote-debugging)/.test(arg));
}

/**
 * Settle the profile before a start: no "restore pages?" bubble after the
 * previous browser was killed, no password-saving or translate prompts, and
 * PDFs downloaded instead of opened in the viewer (which has no text to read).
 */
export function prepareProfile(userDataDir: string) {
  const file = path.join(userDataDir, "Default", "Preferences");
  let prefs: Record<string, unknown> = {};
  try {
    prefs = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    /* a new profile */
  }
  const section = (name: string) => {
    const value = prefs[name];
    const object = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
    prefs[name] = object;
    return object;
  };
  Object.assign(section("profile"), { exit_type: "Normal", exited_cleanly: true, password_manager_enabled: false });
  Object.assign(section("plugins"), { always_open_pdf_externally: true });
  Object.assign(section("download"), { prompt_for_download: false, directory_upgrade: true });
  Object.assign(section("translate"), { enabled: false });
  Object.assign(section("browser"), { has_seen_welcome_page: true, check_default_browser: false });
  prefs.credentials_enable_service = false;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(prefs));
}

function commandLineOf(pid: number): string {
  try {
    if (process.platform === "linux") return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
    return execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 2_000 });
  } catch {
    return "";
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A browser still running on this profile (its CapySpark process was killed
 * while it used a debugging port) would take the new start's window and
 * exit: stop it first. Chrome's SingletonLock names it ("<host>-<pid>"); it
 * is only stopped when its command line names this profile.
 */
export async function stopStaleBrowser(userDataDir: string, log?: (message: string) => void) {
  let target: string;
  try {
    target = fs.readlinkSync(path.join(userDataDir, "SingletonLock"));
  } catch {
    return;
  }
  const match = /^(.*)-(\d+)$/.exec(target);
  if (!match || match[1] !== os.hostname()) return;
  const pid = Number(match[2]);
  if (!alive(pid) || !commandLineOf(pid).includes(`--user-data-dir=${userDataDir}`)) return;
  log?.(`stopping the browser left running on ${userDataDir} (pid ${pid})`);
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  for (let waited = 0; waited < 3_000 && alive(pid); waited += 100) await sleep(100);
  if (alive(pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
}

/** Port and path from DevToolsActivePort ("<port>\n/devtools/browser/<id>"), or null. */
export function readDevToolsActivePort(userDataDir: string): { port: number; path: string } | null {
  try {
    const [port, pathname] = fs.readFileSync(path.join(userDataDir, "DevToolsActivePort"), "utf8").split("\n").map((line) => line.trim());
    const number = Number(port);
    return Number.isInteger(number) && number > 0 && pathname?.startsWith("/") ? { port: number, path: pathname } : null;
  } catch {
    return null;
  }
}

/** Kill the browser's process group (its helpers too). */
export function killBrowser(child: ChildProcess, signal: NodeJS.Signals = "SIGKILL") {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      /* already gone */
    }
  }
}

/** Start the browser and connect to it; throws with the browser's own words when it doesn't start. */
export async function launchBrowser(options: LaunchOptions): Promise<LaunchedBrowser> {
  const { userDataDir, transport } = options;
  fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
  await stopStaleBrowser(userDataDir, options.log);
  prepareProfile(userDataDir);
  fs.rmSync(path.join(userDataDir, "DevToolsActivePort"), { force: true });

  const env: NodeJS.ProcessEnv = { ...process.env };
  if (options.headless) delete env.DISPLAY;
  else if (options.display) env.DISPLAY = options.display;
  const child = spawn(options.executable, browserArgs(options), {
    // Its own process group: killed as one, and out of reach of a terminal's Ctrl-C.
    detached: true,
    env,
    stdio: transport === "pipe" ? ["ignore", "ignore", "pipe", "pipe", "pipe"] : ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-4_000);
  });
  const exited = new Promise<never>((_, reject) => {
    child.once("error", (error) => reject(new Error(`The browser could not be started: ${error.message}`)));
    child.once("exit", (code, signal) => reject(new Error(startFailure(code, signal, stderr))));
  });
  exited.catch(() => {});

  const timeoutMs = options.startTimeoutMs ?? 30_000;
  let connection: CdpConnection | null = null;
  try {
    const connect = async () => {
      if (transport === "pipe") {
        connection = new CdpConnection(new PipeTransport(child.stdio[3] as Writable, child.stdio[4] as Readable));
      } else {
        const deadline = Date.now() + timeoutMs;
        let port = readDevToolsActivePort(userDataDir);
        while (!port) {
          if (Date.now() > deadline) throw new Error("The browser did not open its DevTools port in time.");
          await sleep(100);
          port = readDevToolsActivePort(userDataDir);
        }
        connection = new CdpConnection(await connectWebSocket(`ws://127.0.0.1:${port.port}${port.path}`));
      }
      await connection.send("Browser.getVersion", {}, undefined, timeoutMs);
    };
    const timeout = new Promise<never>((_, reject) => {
      const timer = setTimeout(() => reject(new Error(`The browser did not start within ${Math.round(timeoutMs / 1000)} s.`)), timeoutMs);
      timer.unref?.();
    });
    await Promise.race([connect(), exited, timeout]);
  } catch (error) {
    (connection as CdpConnection | null)?.close();
    killBrowser(child);
    throw error;
  }
  child.stderr?.removeAllListeners("data");
  child.stderr?.resume();
  return { process: child, connection: connection!, pid: child.pid! };
}

function startFailure(code: number | null, signal: NodeJS.Signals | null, stderr: string): string {
  const tail = stderr.trim().split("\n").filter((line) => line.trim()).slice(-6).join("\n");
  const hint = /sandbox/i.test(stderr)
    ? "\nChrome's sandbox can't run here (common in containers): set CAPYDESK_BROWSER_ARGS=--no-sandbox for the CapyDesk server."
    : /display|Missing X server/i.test(stderr)
      ? "\nThe X display is not reachable."
      : "";
  return `The browser exited while starting (${signal ?? `code ${code}`}).${tail ? `\n${tail}` : ""}${hint}`;
}
