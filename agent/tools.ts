/**
 * Computer-use tools: the agent sees the virtual desktop through screenshots
 * and drives it with the mouse and keyboard. Everything happens on the real
 * screen the user is watching.
 */
import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import * as desktop from "./desktop";
import { askDesktop, reportScreenshot, takeDesktopTurn } from "./desktop-channel";

export interface DesktopToolDetails {
  /** Where the action happened, in desktop pixels (for the browser overlay). */
  point?: { x: number; y: number };
  to?: { x: number; y: number };
  screenshot?: { width: number; height: number; desktopWidth: number; desktopHeight: number };
}

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

const SETTLE_MS = 600;

const screenshotParam = Type.Optional(
  Type.Boolean({ description: "Return a screenshot after the action (default true)." }),
);
const coord = (axis: "x" | "y", what = "") =>
  Type.Number({ description: `${axis.toUpperCase()} coordinate${what} in screenshot pixels.` });

/** Result text, optionally followed by a fresh screenshot so the model can verify the effect. */
async function result(
  text: string,
  details: DesktopToolDetails,
  { screenshot = true, settleMs = SETTLE_MS }: { screenshot?: boolean; settleMs?: number } = {},
  ctx?: ExtensionContext,
) {
  const content: Content[] = [{ type: "text", text }];
  if (screenshot) {
    await desktop.sleep(settleMs);
    const shot = await desktop.takeScreenshot();
    await reportScreenshot(ctx);
    content[0] = { type: "text", text: `${text}\nScreenshot after the action (${shot.width}x${shot.height}):` };
    content.push({ type: "image", data: shot.data, mimeType: shot.mimeType });
    details = {
      ...details,
      screenshot: {
        width: shot.width,
        height: shot.height,
        desktopWidth: shot.desktopWidth,
        desktopHeight: shot.desktopHeight,
      },
    };
  }
  return { content, details };
}

export function registerDesktopTools(pi: ExtensionAPI, stateDir: string) {
  const tools = [
    defineTool({
      name: "screenshot",
      label: "Screenshot",
      description:
        "Capture the virtual desktop. Coordinates in this image are the ones click, scroll, drag and move_mouse expect.",
      promptSnippet: "See the current state of the desktop",
      parameters: Type.Object({}),
      executionMode: "sequential",
      async execute(_id, _params, _signal, _onUpdate, ctx) {
        const shot = await desktop.takeScreenshot();
        await reportScreenshot(ctx);
        return {
          content: [
            { type: "text", text: `Desktop screenshot (${shot.width}x${shot.height}).` },
            { type: "image", data: shot.data, mimeType: shot.mimeType },
          ],
          details: {
            screenshot: {
              width: shot.width,
              height: shot.height,
              desktopWidth: shot.desktopWidth,
              desktopHeight: shot.desktopHeight,
            },
          } satisfies DesktopToolDetails,
        };
      },
    }),

    defineTool({
      name: "click",
      label: "Click",
      description: "Move the mouse to a point and click. Use count 2 for a double click.",
      promptSnippet: "Click on the desktop",
      parameters: Type.Object({
        x: coord("x"),
        y: coord("y"),
        button: Type.Optional(StringEnum(["left", "right", "middle"] as const)),
        count: Type.Optional(Type.Integer({ minimum: 1, maximum: 3, description: "Number of clicks (default 1)." })),
        screenshot: screenshotParam,
      }),
      executionMode: "sequential",
      async execute(_id, params, signal, _onUpdate, ctx) {
        await takeDesktopTurn(ctx, "click", signal);
        // StringEnum keeps the schema provider-friendly but types loosely; narrow here.
        const button = (params.button ?? "left") as desktop.MouseButton;
        const count = params.count ?? 1;
        const point = await desktop.click(params.x, params.y, button, count);
        const what = count === 2 ? "Double-clicked" : count === 3 ? "Triple-clicked" : "Clicked";
        return result(`${what} ${button} at (${params.x}, ${params.y}).`, { point }, params, ctx);
      },
    }),

    defineTool({
      name: "type_text",
      label: "Type",
      description:
        "Type text with the keyboard into the focused window. Click the target field first. Use press_keys for shortcuts and special keys.",
      promptSnippet: "Type text into the focused window",
      parameters: Type.Object({ text: Type.String(), screenshot: screenshotParam }),
      executionMode: "sequential",
      async execute(_id, params, signal, _onUpdate, ctx) {
        await takeDesktopTurn(ctx, "type_text", signal);
        await desktop.typeText(params.text);
        return result(`Typed ${params.text.length} characters.`, {}, params, ctx);
      },
    }),

    defineTool({
      name: "press_keys",
      label: "Keys",
      description:
        'Press keys or shortcuts, separated by spaces and pressed in order. Uses xdotool key names, e.g. "Return", "Escape", "Tab", "ctrl+l", "ctrl+shift+t", "alt+F4", "super".',
      promptSnippet: "Press keyboard keys or shortcuts",
      parameters: Type.Object({ keys: Type.String(), screenshot: screenshotParam }),
      executionMode: "sequential",
      async execute(_id, params, signal, _onUpdate, ctx) {
        await takeDesktopTurn(ctx, "press_keys", signal);
        await desktop.pressKeys(params.keys);
        return result(`Pressed ${params.keys}.`, {}, params, ctx);
      },
    }),

    defineTool({
      name: "scroll",
      label: "Scroll",
      description: "Scroll with the mouse wheel at a point.",
      promptSnippet: "Scroll at a point on the desktop",
      parameters: Type.Object({
        x: coord("x"),
        y: coord("y"),
        direction: StringEnum(["up", "down", "left", "right"] as const),
        amount: Type.Optional(Type.Integer({ minimum: 1, maximum: 25, description: "Wheel steps (default 5)." })),
        screenshot: screenshotParam,
      }),
      executionMode: "sequential",
      async execute(_id, params, signal, _onUpdate, ctx) {
        await takeDesktopTurn(ctx, "scroll", signal);
        const amount = params.amount ?? 5;
        const direction = params.direction as desktop.ScrollDirection;
        const point = await desktop.scroll(params.x, params.y, direction, amount);
        return result(`Scrolled ${direction} ${amount} steps at (${params.x}, ${params.y}).`, { point }, params, ctx);
      },
    }),

    defineTool({
      name: "drag",
      label: "Drag",
      description: "Press the left mouse button at one point, move to another and release.",
      promptSnippet: "Drag with the mouse",
      parameters: Type.Object({
        from_x: coord("x", " to start"),
        from_y: coord("y", " to start"),
        to_x: coord("x", " to release"),
        to_y: coord("y", " to release"),
        screenshot: screenshotParam,
      }),
      executionMode: "sequential",
      async execute(_id, params, signal, _onUpdate, ctx) {
        await takeDesktopTurn(ctx, "drag", signal);
        const { from, to } = await desktop.drag(params.from_x, params.from_y, params.to_x, params.to_y);
        return result(
          `Dragged from (${params.from_x}, ${params.from_y}) to (${params.to_x}, ${params.to_y}).`,
          { point: from, to },
          params,
          ctx,
        );
      },
    }),

    defineTool({
      name: "move_mouse",
      label: "Move mouse",
      description: "Move the mouse without clicking, e.g. to reveal a hover menu or tooltip.",
      promptSnippet: "Hover the mouse over a point",
      parameters: Type.Object({ x: coord("x"), y: coord("y"), screenshot: screenshotParam }),
      executionMode: "sequential",
      async execute(_id, params, signal, _onUpdate, ctx) {
        await takeDesktopTurn(ctx, "move_mouse", signal);
        const point = await desktop.moveMouse(params.x, params.y);
        return result(`Moved the mouse to (${params.x}, ${params.y}).`, { point }, params, ctx);
      },
    }),

    defineTool({
      name: "open_app",
      label: "Open app",
      description:
        "Launch a GUI application on the desktop with a shell command, e.g. \"mousepad notes.txt\", \"thunar ~/Downloads\", \"xfce4-terminal\". It starts in the background; a screenshot is returned after it had time to open.",
      promptSnippet: "Launch a desktop application",
      parameters: Type.Object({
        command: Type.String(),
        wait_seconds: Type.Optional(
          Type.Number({ minimum: 0, maximum: 30, description: "Seconds to wait before the screenshot (default 2)." }),
        ),
      }),
      executionMode: "sequential",
      async execute(_id, params, signal, _onUpdate, ctx) {
        // A new window takes the keyboard focus: open it on this agent's turn, whatever it saw last.
        await askDesktop(ctx, { op: "acquire", tool: "open_app", force: true }, signal);
        const pid = desktop.launchApp(params.command, stateDir);
        if (pid) await askDesktop(ctx, { op: "opened", pid }).catch(() => ({ ok: true }));
        return result(`Started \`${params.command}\` (pid ${pid}).`, {}, {
          settleMs: (params.wait_seconds ?? 2) * 1000,
        }, ctx);
      },
    }),

    defineTool({
      name: "wait",
      label: "Wait",
      description: "Wait for something to finish loading, then take a screenshot.",
      promptSnippet: "Wait, then look at the desktop again",
      parameters: Type.Object({
        seconds: Type.Number({ minimum: 0, maximum: 60 }),
      }),
      executionMode: "sequential",
      async execute(_id, params, signal, _onUpdate, ctx) {
        const until = Date.now() + params.seconds * 1000;
        while (Date.now() < until && !signal?.aborted) await desktop.sleep(100);
        if (signal?.aborted) throw new Error("Cancelled.");
        return result(`Waited ${params.seconds} seconds.`, {}, { settleMs: 0 }, ctx);
      },
    }),
  ];

  for (const tool of tools) pi.registerTool(tool);
}

export const DESKTOP_TOOL_NAMES = [
  "screenshot",
  "click",
  "type_text",
  "press_keys",
  "scroll",
  "drag",
  "move_mouse",
  "open_app",
  "wait",
];
