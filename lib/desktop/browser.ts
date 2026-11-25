/**
 * Which Chrome/Chromium the agents' browser tools run (capyspark/browser/):
 * `CAPYDESK_BROWSER` (a path or a command name) when set, else the first of
 * the usual commands on PATH, else, on macOS, the app bundles (for local
 * testing). Ubuntu's `chromium`/`chromium-browser` are often the snap's
 * wrappers, which don't run in containers: a deb build found later in the
 * list is preferred, and a snap is reported as one.
 *
 * Dependency-free (Node only): shared by CapySpark, the doctor
 * (lib/desktop/manager.ts) and the agent test.
 */
import fs from "node:fs";
import path from "node:path";

/** Commands looked for on PATH, in order. */
export const BROWSER_COMMANDS = [
  "google-chrome",
  "google-chrome-stable",
  "chromium",
  "chromium-browser",
  "microsoft-edge",
  "microsoft-edge-stable",
] as const;

/** App bundles looked for on macOS (local testing only: agents run on Ubuntu). */
export const MAC_BROWSERS = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
] as const;

export interface BrowserBinary {
  path: string;
  /** Where it came from: the environment override, PATH, or a macOS app bundle. */
  source: "env" | "path" | "app";
  /** A snap (or the deb wrapper that runs one): it usually fails in containers. */
  snap: boolean;
}

export interface FindBrowserOptions {
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  /** An executable regular file (tests replace it). */
  isExecutable?: (file: string) => boolean;
  /** Whether a found file is a snap (tests replace it). */
  isSnap?: (file: string) => boolean;
}

function isExecutableFile(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** A snap: under /snap, or a small script that runs one (Ubuntu's chromium-browser). */
export function isSnapBrowser(file: string): boolean {
  let real = file;
  try {
    real = fs.realpathSync(file);
  } catch {
    /* keep the path */
  }
  if (real.startsWith("/snap/")) return true;
  try {
    const fd = fs.openSync(real, "r");
    try {
      const head = Buffer.alloc(4096);
      const read = fs.readSync(fd, head, 0, head.length, 0);
      const text = head.subarray(0, read).toString("latin1");
      return text.startsWith("#!") && /\/snap\/bin\/|\bsnap run\b/.test(text);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function onPath(command: string, env: Record<string, string | undefined>, isExecutable: (file: string) => boolean): string | null {
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, command);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

/**
 * The browser to use, or null. An explicit `CAPYDESK_BROWSER` that isn't
 * executable gives null rather than another browser (the doctor says why).
 */
export function findBrowser(options: FindBrowserOptions = {}): BrowserBinary | null {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const isExecutable = options.isExecutable ?? isExecutableFile;
  const isSnap = options.isSnap ?? isSnapBrowser;

  const override = env.CAPYDESK_BROWSER?.trim();
  if (override) {
    const found = override.includes("/") ? (isExecutable(override) ? override : null) : onPath(override, env, isExecutable);
    return found ? { path: found, source: "env", snap: isSnap(found) } : null;
  }

  let snap: BrowserBinary | null = null;
  for (const command of BROWSER_COMMANDS) {
    const found = onPath(command, env, isExecutable);
    if (!found) continue;
    if (!isSnap(found)) return { path: found, source: "path", snap: false };
    snap ??= { path: found, source: "path", snap: true };
  }
  if (snap) return snap;
  if (platform === "darwin") {
    for (const app of MAC_BROWSERS) if (isExecutable(app)) return { path: app, source: "app", snap: false };
  }
  return null;
}
