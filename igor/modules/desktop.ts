/**
 * Computer-use tools and the desktop guide, as agent/tools.ts and
 * agent/extension.ts give them to pi: the agent sees the virtual desktop
 * through screenshots and drives it with the mouse and keyboard (agent/desktop.ts:
 * ImageMagick and xdotool). On the shared desktop each action first waits for
 * this agent's turn (lib/desktop/lease.ts) over the server channel.
 */
import type { DesktopReply } from "../../lib/agent/approval-shared";
import { screenshotGeometry } from "../../lib/agent/coords";
import * as desktop from "../../agent/desktop";
import type { ToolDef, ToolResult } from "../tools/types";
import type { IgorModule, ModuleContext } from "./types";

export interface DesktopToolDetails {
  /** Where the action happened, in desktop pixels (for the browser overlay). */
  point?: { x: number; y: number };
  to?: { x: number; y: number };
  screenshot?: { width: number; height: number; desktopWidth: number; desktopHeight: number };
}

const SETTLE_MS = 600;

function noDesktopGuide() {
  return `You are a general-purpose assistant working on an Ubuntu computer through its shell and files. You have no graphical desktop: do not try to open or control GUI applications.

How to work:
- Shell commands (bash) are non-interactive: avoid commands that wait for input, and pass flags like -y. The user sees each command and its output in the chat.
- Do not start long-running servers in the foreground.
- Some actions may need approval first. If an action is denied, don't retry it unchanged: pick another approach or ask the user.
- Keep the user informed with short progress updates, and answer in the language the user writes in.`;
}

function desktopGuide(display: string | undefined, size: { width: number; height: number } | null) {
  const shot = size ? screenshotGeometry(size.width, size.height) : null;
  return `You are a general-purpose assistant operating an Ubuntu computer with a graphical desktop (Xfce, DISPLAY=${display ?? ":99"}${size ? `, ${size.width}x${size.height}` : ""}).
The user watches this desktop live in their browser while chatting with you, so everything you do there is visible to them.

How to work:
- Shell commands (bash) run visibly in the "Agent Terminal" window. They are non-interactive: avoid commands that wait for input, and pass flags like -y.
- Do not start GUI applications or long-running servers with bash; use open_app for applications.
- For anything graphical, take a screenshot first, act with click/type_text/press_keys/scroll/drag, then check the screenshot returned after each action.${shot ? `\n- Screenshots are ${shot.width}x${shot.height}; always give coordinates in screenshot pixels.` : ""}
- Prefer reliable keyboard shortcuts (e.g. ctrl+l in a browser address bar) over hunting for small buttons.
- If a step needs the user's credentials, a CAPTCHA or a decision only they can make, stop and ask them. They can take over the desktop and hand it back.
- Some actions may need approval first. If an action is denied, don't retry it unchanged: pick another approach or ask the user.
- Keep the user informed with short progress updates, and answer in the language the user writes in.`;
}

const screenshotParam = { type: "boolean", description: "Return a screenshot after the action (default true)." };
const coord = (axis: "x" | "y", what = "") => ({ type: "number", description: `${axis.toUpperCase()} coordinate${what} in screenshot pixels.` });
const object = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required });

/** The desktop tools and guide; none of the tools for an agent without a desktop. */
export function desktopModule(context: ModuleContext): IgorModule {
  const { config, host } = context;
  const hasDesktop = config.desktop.mode !== "none";

  const ask = (request: Parameters<typeof host.server>[0], signal?: AbortSignal) =>
    host.server<DesktopReply>(request, { ok: true }, signal);

  /** Wait for this agent's turn; a tool error when someone else used the desktop since its last screenshot. */
  async function takeTurn(tool: string, signal: AbortSignal) {
    const reply = await ask({ op: "acquire", tool }, signal);
    if (reply.ok && reply.stale) {
      throw new Error(`The desktop was used by ${reply.by} since your last screenshot, so this ${tool} did not run. Take a screenshot first and decide again from what you see.`);
    }
  }

  const reportScreenshot = () => ask({ op: "saw" }).catch(() => {});

  /** Result text, optionally followed by a fresh screenshot so the model can verify the effect. */
  async function result(text: string, details: DesktopToolDetails, { screenshot = true, settleMs = SETTLE_MS }: { screenshot?: boolean; settleMs?: number } = {}): Promise<ToolResult<DesktopToolDetails>> {
    const content: ToolResult["content"] = [{ type: "text", text }];
    if (screenshot) {
      await desktop.sleep(settleMs);
      const shot = await desktop.takeScreenshot();
      await reportScreenshot();
      content[0] = { type: "text", text: `${text}\nScreenshot after the action (${shot.width}x${shot.height}):` };
      content.push({ type: "image", data: shot.data, mimeType: shot.mimeType });
      details = { ...details, screenshot: { width: shot.width, height: shot.height, desktopWidth: shot.desktopWidth, desktopHeight: shot.desktopHeight } };
    }
    return { content, details };
  }

  const tools: ToolDef[] = [
    {
      name: "screenshot",
      label: "Screenshot",
      description: "Capture the virtual desktop. Coordinates in this image are the ones click, scroll, drag and move_mouse expect.",
      promptSnippet: "See the current state of the desktop",
      parameters: object({}),
      executionMode: "sequential",
      access: "observe",
      approval: "never",
      async execute() {
        const shot = await desktop.takeScreenshot();
        await reportScreenshot();
        return {
          content: [
            { type: "text", text: `Desktop screenshot (${shot.width}x${shot.height}).` },
            { type: "image", data: shot.data, mimeType: shot.mimeType },
          ],
          details: { screenshot: { width: shot.width, height: shot.height, desktopWidth: shot.desktopWidth, desktopHeight: shot.desktopHeight } },
        };
      },
    },
    {
      name: "click",
      label: "Click",
      description: "Move the mouse to a point and click. Use count 2 for a double click.",
      promptSnippet: "Click on the desktop",
      parameters: object({
        x: coord("x"),
        y: coord("y"),
        button: { type: "string", enum: ["left", "right", "middle"] },
        count: { type: "integer", minimum: 1, maximum: 3, description: "Number of clicks (default 1)." },
        screenshot: screenshotParam,
      }, ["x", "y"]),
      executionMode: "sequential",
      access: "gui",
      approval: "user",
      async execute(_id, params: { x: number; y: number; button?: desktop.MouseButton; count?: number; screenshot?: boolean }, ctx) {
        await takeTurn("click", ctx.signal);
        const button = params.button ?? "left";
        const count = params.count ?? 1;
        const point = await desktop.click(params.x, params.y, button, count);
        const what = count === 2 ? "Double-clicked" : count === 3 ? "Triple-clicked" : "Clicked";
        return result(`${what} ${button} at (${params.x}, ${params.y}).`, { point }, params);
      },
    },
    {
      name: "type_text",
      label: "Type",
      description: "Type text with the keyboard into the focused window. Click the target field first. Use press_keys for shortcuts and special keys.",
      promptSnippet: "Type text into the focused window",
      parameters: object({ text: { type: "string" }, screenshot: screenshotParam }, ["text"]),
      executionMode: "sequential",
      access: "gui",
      approval: "review",
      async execute(_id, params: { text: string; screenshot?: boolean }, ctx) {
        await takeTurn("type_text", ctx.signal);
        await desktop.typeText(params.text);
        return result(`Typed ${params.text.length} characters.`, {}, params);
      },
    },
    {
      name: "press_keys",
      label: "Keys",
      description: 'Press keys or shortcuts, separated by spaces and pressed in order. Uses xdotool key names, e.g. "Return", "Escape", "Tab", "ctrl+l", "ctrl+shift+t", "alt+F4", "super".',
      promptSnippet: "Press keyboard keys or shortcuts",
      parameters: object({ keys: { type: "string" }, screenshot: screenshotParam }, ["keys"]),
      executionMode: "sequential",
      access: "gui",
      approval: "user",
      async execute(_id, params: { keys: string; screenshot?: boolean }, ctx) {
        await takeTurn("press_keys", ctx.signal);
        await desktop.pressKeys(params.keys);
        return result(`Pressed ${params.keys}.`, {}, params);
      },
    },
    {
      name: "scroll",
      label: "Scroll",
      description: "Scroll with the mouse wheel at a point.",
      promptSnippet: "Scroll at a point on the desktop",
      parameters: object({
        x: coord("x"),
        y: coord("y"),
        direction: { type: "string", enum: ["up", "down", "left", "right"] },
        amount: { type: "integer", minimum: 1, maximum: 25, description: "Wheel steps (default 5)." },
        screenshot: screenshotParam,
      }, ["x", "y", "direction"]),
      executionMode: "sequential",
      access: "gui",
      approval: "never",
      async execute(_id, params: { x: number; y: number; direction: desktop.ScrollDirection; amount?: number; screenshot?: boolean }, ctx) {
        await takeTurn("scroll", ctx.signal);
        const amount = params.amount ?? 5;
        const point = await desktop.scroll(params.x, params.y, params.direction, amount);
        return result(`Scrolled ${params.direction} ${amount} steps at (${params.x}, ${params.y}).`, { point }, params);
      },
    },
    {
      name: "drag",
      label: "Drag",
      description: "Press the left mouse button at one point, move to another and release.",
      promptSnippet: "Drag with the mouse",
      parameters: object({
        from_x: coord("x", " to start"),
        from_y: coord("y", " to start"),
        to_x: coord("x", " to release"),
        to_y: coord("y", " to release"),
        screenshot: screenshotParam,
      }, ["from_x", "from_y", "to_x", "to_y"]),
      executionMode: "sequential",
      access: "gui",
      approval: "user",
      async execute(_id, params: { from_x: number; from_y: number; to_x: number; to_y: number; screenshot?: boolean }, ctx) {
        await takeTurn("drag", ctx.signal);
        const { from, to } = await desktop.drag(params.from_x, params.from_y, params.to_x, params.to_y);
        return result(`Dragged from (${params.from_x}, ${params.from_y}) to (${params.to_x}, ${params.to_y}).`, { point: from, to }, params);
      },
    },
    {
      name: "move_mouse",
      label: "Move mouse",
      description: "Move the mouse without clicking, e.g. to reveal a hover menu or tooltip.",
      promptSnippet: "Hover the mouse over a point",
      parameters: object({ x: coord("x"), y: coord("y"), screenshot: screenshotParam }, ["x", "y"]),
      executionMode: "sequential",
      access: "gui",
      approval: "never",
      async execute(_id, params: { x: number; y: number; screenshot?: boolean }, ctx) {
        await takeTurn("move_mouse", ctx.signal);
        const point = await desktop.moveMouse(params.x, params.y);
        return result(`Moved the mouse to (${params.x}, ${params.y}).`, { point }, params);
      },
    },
    {
      name: "open_app",
      label: "Open app",
      description: "Launch a GUI application on the desktop with a shell command, e.g. \"mousepad notes.txt\", \"thunar ~/Downloads\", \"xfce4-terminal\". It starts in the background; a screenshot is returned after it had time to open.",
      promptSnippet: "Launch a desktop application",
      parameters: object({
        command: { type: "string" },
        wait_seconds: { type: "number", minimum: 0, maximum: 30, description: "Seconds to wait before the screenshot (default 2)." },
      }, ["command"]),
      executionMode: "sequential",
      access: "gui",
      approval: "review",
      async execute(_id, params: { command: string; wait_seconds?: number }, ctx) {
        // A new window takes the keyboard focus: open it on this agent's turn, whatever it saw last.
        await ask({ op: "acquire", tool: "open_app", force: true }, ctx.signal);
        const pid = desktop.launchApp(params.command, config.paths.stateDir);
        if (pid) await ask({ op: "opened", pid }).catch(() => ({ ok: true }));
        return result(`Started \`${params.command}\` (pid ${pid}).`, {}, { settleMs: (params.wait_seconds ?? 2) * 1000 });
      },
    },
    {
      name: "wait",
      label: "Wait",
      description: "Wait for something to finish loading, then take a screenshot.",
      promptSnippet: "Wait, then look at the desktop again",
      parameters: object({ seconds: { type: "number", minimum: 0, maximum: 60 } }, ["seconds"]),
      executionMode: "sequential",
      access: "observe",
      approval: "never",
      async execute(_id, params: { seconds: number }, ctx) {
        const until = Date.now() + params.seconds * 1000;
        while (Date.now() < until && !ctx.signal.aborted) await desktop.sleep(100);
        if (ctx.signal.aborted) throw new Error("Cancelled.");
        return result(`Waited ${params.seconds} seconds.`, {}, { settleMs: 0 });
      },
    },
  ];

  return {
    name: "desktop",
    tools: () => (hasDesktop ? tools : []),
    async promptSections() {
      if (!hasDesktop) return { anywhere_desktop: noDesktopGuide() };
      const size = await desktop.displaySize().catch(() => null);
      return { anywhere_desktop: desktopGuide(config.desktop.display, size) };
    },
  };
}
