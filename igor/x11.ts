/**
 * Low-level control of the virtual desktop (DISPLAY is set by the bridge):
 * screenshots via ImageMagick, mouse and keyboard via xdotool, and launching
 * GUI applications.
 */
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { screenshotGeometry, toDesktopPoint } from "../lib/agent/coords";

const DISPLAY = process.env.DISPLAY ?? ":99";

function run(command: string, args: string[], { timeoutMs = 15_000, maxBuffer = 32 * 1024 * 1024 } = {}) {
  return new Promise<Buffer>((resolve, reject) => {
    execFile(
      command,
      args,
      { env: { ...process.env, DISPLAY }, timeout: timeoutMs, maxBuffer, encoding: "buffer" },
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr?.toString().trim();
          const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
          reject(
            new Error(
              missing
                ? `\`${command}\` is not installed. Run scripts/install-ubuntu-deps.sh.`
                : `${command} failed: ${detail || error.message}`,
            ),
          );
        } else resolve(stdout);
      },
    );
  });
}

export const xdotool = (...args: string[]) => run("xdotool", args);

export async function displaySize(): Promise<{ width: number; height: number }> {
  const out = (await xdotool("getdisplaygeometry")).toString().trim();
  const [width, height] = out.split(/\s+/).map(Number);
  if (!width || !height) throw new Error(`Unexpected display geometry "${out}".`);
  return { width, height };
}

export interface Screenshot {
  data: string; // base64 JPEG
  mimeType: "image/jpeg";
  width: number;
  height: number;
  desktopWidth: number;
  desktopHeight: number;
}

export async function takeScreenshot(): Promise<Screenshot> {
  const { width: desktopWidth, height: desktopHeight } = await displaySize();
  const { width, height } = screenshotGeometry(desktopWidth, desktopHeight);
  const jpeg = await run("import", [
    "-window", "root",
    "-resize", `${width}x${height}!`,
    "-quality", "80",
    "jpeg:-",
  ]);
  return {
    data: jpeg.toString("base64"),
    mimeType: "image/jpeg",
    width,
    height,
    desktopWidth,
    desktopHeight,
  };
}

/** Map screenshot coordinates (what the model sees) to desktop pixels. */
export async function toDesktop(x: number, y: number) {
  const { width, height } = await displaySize();
  return toDesktopPoint(x, y, width, height);
}

// No `mousemove --sync`: it hangs forever when the pointer is already at the
// target. xdotool sends move and click in order on one connection anyway.
const BUTTONS = { left: "1", middle: "2", right: "3" } as const;
export type MouseButton = keyof typeof BUTTONS;

export async function click(x: number, y: number, button: MouseButton = "left", count = 1) {
  const p = await toDesktop(x, y);
  await xdotool(
    "mousemove", String(p.x), String(p.y),
    "click", "--repeat", String(count), "--delay", "90", BUTTONS[button],
  );
  return p;
}

export async function moveMouse(x: number, y: number) {
  const p = await toDesktop(x, y);
  await xdotool("mousemove", String(p.x), String(p.y));
  return p;
}

export async function drag(fromX: number, fromY: number, toX: number, toY: number) {
  const a = await toDesktop(fromX, fromY);
  const b = await toDesktop(toX, toY);
  const steps = 8;
  const path: string[] = ["mousemove", String(a.x), String(a.y), "mousedown", "1"];
  for (let i = 1; i <= steps; i++) {
    const x = Math.round(a.x + ((b.x - a.x) * i) / steps);
    const y = Math.round(a.y + ((b.y - a.y) * i) / steps);
    path.push("sleep", "0.03", "mousemove", String(x), String(y));
  }
  path.push("mouseup", "1");
  await xdotool(...path);
  return { from: a, to: b };
}

const SCROLL_BUTTONS = { up: "4", down: "5", left: "6", right: "7" } as const;
export type ScrollDirection = keyof typeof SCROLL_BUTTONS;

export async function scroll(x: number, y: number, direction: ScrollDirection, amount: number) {
  const p = await toDesktop(x, y);
  await xdotool(
    "mousemove", String(p.x), String(p.y),
    "click", "--repeat", String(amount), "--delay", "40", SCROLL_BUTTONS[direction],
  );
  return p;
}

export async function typeText(text: string) {
  // Type in chunks so long text doesn't hit argument limits or xdotool hiccups.
  // Split by code point so emoji and other surrogate pairs are never cut in half.
  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i += 200) {
    await xdotool("type", "--clearmodifiers", "--delay", "8", "--", chars.slice(i, i + 200).join(""));
  }
}

const KEY_NAME = /^[A-Za-z0-9_+\-]+$/;

/**
 * xdotool's commands. `xdotool key a exec sh x` presses "a" and then runs
 * `sh x` (xdotool chains commands, even after "--"), so no key may be one.
 * Commands of newer versions follow the same prefixes (get…, set…, window…).
 */
const XDOTOOL_COMMANDS = new Set([
  "behave", "behave_screen_edge", "click", "exec", "help", "key", "keydown", "keyup", "mousedown", "mousemove",
  "mousemove_relative", "mouseup", "search", "selectwindow", "sleep", "type", "version",
]);
const XDOTOOL_COMMAND_PREFIX = /^(get|set|window|mouse|key|behave)[a-z_]*$/;

export function isXdotoolCommand(token: string): boolean {
  return XDOTOOL_COMMANDS.has(token) || XDOTOOL_COMMAND_PREFIX.test(token);
}

/** Press keys/chords in sequence, e.g. "ctrl+l", "Return", "ctrl+shift+t". */
export async function pressKeys(keys: string) {
  const sequence = keys.trim().split(/\s+/).filter(Boolean);
  if (!sequence.length) throw new Error("No keys given.");
  for (const key of sequence) {
    if (!KEY_NAME.test(key) || isXdotoolCommand(key)) throw new Error(`Invalid key "${key}". Use xdotool names like ctrl+s, Return, Escape.`);
  }
  await xdotool("key", "--clearmodifiers", "--delay", "60", "--", ...sequence);
}

/** Launch a GUI application detached from the agent, logging to the state dir. */
export function launchApp(command: string, stateDir: string) {
  const logs = path.join(stateDir, "logs");
  fs.mkdirSync(logs, { recursive: true });
  const fd = fs.openSync(path.join(logs, "apps.log"), "a");
  fs.writeSync(fd, `\n[anywhere] ${new Date().toISOString()} $ ${command}\n`);
  const child = spawn("sh", ["-c", command], {
    detached: true,
    stdio: ["ignore", fd, fd],
    env: { ...process.env, DISPLAY },
    cwd: process.env.HOME,
  });
  fs.closeSync(fd);
  child.unref();
  return child.pid;
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
