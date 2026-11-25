/**
 * The browser tools (docs/capyspark.md, "Browser"): the agent's own Chrome,
 * driven over the DevTools protocol (capyspark/browser/). Pages are read as
 * text with refs for their controls, and acted on by ref, instead of
 * screenshots and pointer coordinates. Every agent gets them when a Chrome
 * or Chromium is installed: visible on its desktop, or headless without one.
 *
 * Placed before the permission module: it refuses URLs the browser may not
 * open, and puts the element a ref names (`target`, e.g. `button "Place
 * order"`) into the call's arguments, so the approval card and the reviewer
 * see what would be clicked or typed into, not just "e12".
 */
import path from "node:path";

import { BROWSER_TOOLS } from "../../lib/agent/agent-config";
import { findBrowser } from "../../lib/desktop/browser";
import { HOME_WORKSPACE_ID } from "../../lib/workspace/workspace-config";
import { parseExtraArgs, type BrowserTransport } from "../browser/launch";
import { BrowserError, BrowserManager, type ActionResult } from "../browser/manager";
import { capyDeskPort, checkUrl } from "../browser/policy";
import { selectTools } from "../tools/select";
import type { ToolDef, ToolResult } from "../tools/types";
import type { CapySparkModule, ModuleContext } from "./types";

export interface BrowserToolDetails {
  /** The element acted on, as the page describes it (shown on the tool card). */
  target?: string;
  screenshot?: { width: number; height: number };
}

/** Tools whose `ref` is described before the call is approved. */
const REF_TOOLS = new Set(["browser_click", "browser_type", "browser_select", "browser_press"]);
const NAMES = new Set<string>(BROWSER_TOOLS);

const object = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required });
const refParam = { type: "string", description: "The element's ref from the latest snapshot, e.g. \"e12\"." };

/** Where the agent's downloads go: its primary workspace's downloads folder, or nowhere when that is read-only. */
export function downloadDir(config: ModuleContext["config"]): string | null {
  const primary = config.workspaces.find((workspace) => workspace.primary) ?? config.workspaces[0];
  if (primary && primary.access !== "write") return null;
  return path.join(config.cwd, !primary || primary.id === HOME_WORKSPACE_ID ? "Downloads" : "downloads");
}

function guide(options: { visible: boolean; act: boolean; downloads: string | null; cwd: string }) {
  const downloads = options.downloads
    ? `Files a page downloads are saved in ${path.relative(options.cwd, options.downloads) || options.downloads}/ (read them with your file or document tools).`
    : "Downloads are turned off (your primary workspace is read-only).";
  return `You have your own web browser (Chrome), driven with the browser_* tools.
- For web pages, prefer these tools over screenshots and clicking on the desktop: they read the page as text and act on its elements directly, which is faster, cheaper and more reliable.${options.visible ? " The browser window is on the desktop, so the user can watch it." : " The browser runs without a window."}
- browser_navigate opens a page and returns it as text: headings (#), text, and the page's controls tagged with refs, e.g. [Docs](e5) for a link or textbox "Email" [e7].${options.act ? " Act on them by ref with browser_click, browser_type, browser_select and browser_press; each action returns what changed on the page." : ""} Refs belong to the page they came from: after a navigation, use the refs of the new page.
- Long pages come in pieces: call browser_snapshot with the offset it gives to read on. browser_snapshot with links=true also lists the links' URLs (to cite sources).
- browser_screenshot shows the visible part of the page as an image, for layout or pictures; read text with browser_snapshot.
- ${downloads}
- The browser keeps cookies and sign-ins between conversations. Don't sign in, enter passwords, payment details or personal data, or submit forms that buy, post or send something unless the user asked for it. When a page needs a login, a CAPTCHA or a decision only the user can make, stop and ask${options.visible ? "; they can take over the desktop and do it in the browser window" : ""}.`;
}

export function browserModule(context: ModuleContext): CapySparkModule {
  const { config, host } = context;
  let binary = findBrowser();
  const display = process.env.DISPLAY ?? config.desktop.display;
  // Only on Linux: on a Mac (development) DISPLAY means nothing and a window would open on the real screen.
  const visible = config.desktop.mode !== "none" && process.platform === "linux" && Boolean(display);
  const downloads = downloadDir(config);
  const port = capyDeskPort();
  const manager = new BrowserManager({
    executable: () => (binary = findBrowser())?.path ?? null,
    userDataDir: path.join(path.dirname(config.paths.tmp), "browser"),
    headless: !visible,
    display,
    transport: (process.env.CAPYDESK_BROWSER_TRANSPORT === "port" ? "port" : "pipe") as BrowserTransport,
    extraArgs: parseExtraArgs(process.env.CAPYDESK_BROWSER_ARGS),
    cwd: config.cwd,
    downloadDir: downloads,
    log: context.log,
    // A new window (or a tab brought to the front) takes the keyboard focus: on this agent's turn, as open_app does.
    beforeFocus: async (signal) => {
      await host.server({ op: "acquire", tool: "browser", force: true }, { ok: true }, signal).catch(() => {});
    },
    // Room for one more browser on this machine: the server decides, and may stop idle agents to make it.
    beforeLaunch: async (signal) => {
      const reply = await host.server<{ ok: true } | { ok: false; error: string }>({ op: "browser_start" }, { ok: true }, signal);
      if (!reply.ok) throw new BrowserError(reply.error);
    },
    onClosed: () => void host.server({ op: "browser_stopped" }, { ok: true }).catch(() => {}),
    onLaunched: (pid) => {
      if (visible) void host.server({ op: "opened", pid }, { ok: true }).catch(() => {});
    },
    onDownloaded: (file) => void host.server({ op: "files_changed", paths: [file], tool: "browser" }, { ok: true }).catch(() => {}),
  });

  const action = (result: ActionResult): ToolResult<BrowserToolDetails> => ({
    content: [{ type: "text", text: result.text }],
    details: result.target ? { target: result.target } : {},
  });

  const tools: ToolDef[] = [
    {
      name: "browser_navigate",
      label: "Open page",
      description: "Open a URL in your browser (http, https or about:blank), or go back, forward or reload. Waits for the page to load and returns it as text, with refs for its links and controls.",
      promptSnippet: "Open a web page (or go back, forward, reload)",
      parameters: object({
        url: { type: "string", description: "The address to open, e.g. https://example.com/docs." },
        action: { type: "string", enum: ["back", "forward", "reload"], description: "Instead of a URL: go back, forward or reload." },
      }),
      executionMode: "sequential",
      access: "gui",
      approval: "review",
      async execute(_id, params: { url?: string; action?: "back" | "forward" | "reload" }, ctx) {
        if (params.url !== undefined && params.url.trim()) {
          const verdict = checkUrl(params.url, { capyDeskPort: port });
          if (!verdict.ok) throw new Error(verdict.reason);
          return action(await manager.navigate({ url: verdict.url }, ctx.signal));
        }
        if (!params.action) throw new Error("Give a url, or an action: back, forward or reload.");
        return action(await manager.navigate({ action: params.action }, ctx.signal));
      },
    },
    {
      name: "browser_snapshot",
      label: "Read page",
      description: "Read the current page as text: headings (#), text, and links and controls with refs, e.g. [Docs](e5) or button \"Search\" [e9]. Long pages are cut; call again with the offset given to read on.",
      promptSnippet: "Read the current web page as text, with refs for its controls",
      parameters: object({
        offset: { type: "integer", minimum: 0, description: "Read from this character of the page text (default 0)." },
        links: { type: "boolean", description: "Also show each link's URL." },
        wait_for: { type: "string", description: "First wait up to 10 seconds for this text to appear on the page." },
      }),
      executionMode: "sequential",
      access: "observe",
      approval: "never",
      async execute(_id, params: { offset?: number; links?: boolean; wait_for?: string }, ctx) {
        const text = await manager.snapshot({ offset: params.offset, links: params.links, waitFor: params.wait_for?.trim() || undefined }, ctx.signal);
        return { content: [{ type: "text", text }], details: {} };
      },
    },
    {
      name: "browser_click",
      label: "Click element",
      description: "Click a link, button or other element of the page by its ref. Returns what changed on the page (or the new page).",
      promptSnippet: "Click an element of the web page by ref",
      parameters: object({ ref: refParam, double: { type: "boolean", description: "Double-click." } }, ["ref"]),
      executionMode: "sequential",
      access: "gui",
      approval: "review",
      async execute(_id, params: { ref: string; double?: boolean }, ctx) {
        return action(await manager.click(params, ctx.signal));
      },
    },
    {
      name: "browser_type",
      label: "Type in page",
      description: "Type text into a text field of the page by its ref. Replaces what the field holds unless clear is false; submit presses Enter afterwards (e.g. to search).",
      promptSnippet: "Type into a text field of the web page",
      parameters: object({
        ref: refParam,
        text: { type: "string" },
        clear: { type: "boolean", description: "Replace the field's content (default true); false appends." },
        submit: { type: "boolean", description: "Press Enter after typing." },
      }, ["ref", "text"]),
      executionMode: "sequential",
      access: "gui",
      approval: "review",
      async execute(_id, params: { ref: string; text: string; clear?: boolean; submit?: boolean }, ctx) {
        return action(await manager.type(params, ctx.signal));
      },
    },
    {
      name: "browser_select",
      label: "Select option",
      description: "Choose an option of a drop-down list (<select>) by its ref, giving the option's text or value.",
      promptSnippet: "Choose an option of a drop-down list",
      parameters: object({ ref: refParam, value: { type: "string", description: "The option's visible text or value." } }, ["ref", "value"]),
      executionMode: "sequential",
      access: "gui",
      approval: "review",
      async execute(_id, params: { ref: string; value: string }, ctx) {
        return action(await manager.select(params, ctx.signal));
      },
    },
    {
      name: "browser_scroll",
      label: "Scroll page",
      description: "Scroll the page by screens (direction, amount), or scroll an element into view (ref). Needed for pages that load more as you scroll, and before a screenshot; to read a long page use browser_snapshot's offset instead.",
      promptSnippet: "Scroll the web page",
      parameters: object({
        direction: { type: "string", enum: ["up", "down", "left", "right"] },
        amount: { type: "number", minimum: 0.1, maximum: 20, description: "Screens to scroll (default 1)." },
        ref: { type: "string", description: "Scroll this element into view instead." },
      }),
      executionMode: "sequential",
      access: "gui",
      approval: "never",
      async execute(_id, params: { direction?: "up" | "down" | "left" | "right"; amount?: number; ref?: string }, ctx) {
        return action(await manager.scroll(params, ctx.signal));
      },
    },
    {
      name: "browser_press",
      label: "Press keys",
      description: 'Press keys in the page, separated by spaces: e.g. "Enter", "Escape", "Tab", "ArrowDown", "PageDown", "ctrl+a". They go to the focused element, or to the element given by ref.',
      promptSnippet: "Press keys in the web page",
      parameters: object({ keys: { type: "string" }, ref: { type: "string", description: "Focus this element first." } }, ["keys"]),
      executionMode: "sequential",
      access: "gui",
      approval: "review",
      async execute(_id, params: { keys: string; ref?: string }, ctx) {
        return action(await manager.press(params, ctx.signal));
      },
    },
    {
      name: "browser_screenshot",
      label: "Page screenshot",
      description: "Capture the visible part of the current page as an image. Only useful if you can see images; read text with browser_snapshot.",
      promptSnippet: "See the browser's page as an image",
      parameters: object({}),
      executionMode: "sequential",
      access: "observe",
      approval: "never",
      async execute(_id, _params, ctx) {
        const shot = await manager.screenshot(ctx.signal);
        return {
          content: [
            { type: "text", text: `Screenshot of ${shot.title.trim() || shot.url} (${shot.width}x${shot.height}).` },
            { type: "image", data: shot.data, mimeType: shot.mimeType },
          ],
          details: { screenshot: { width: shot.width, height: shot.height } },
        };
      },
    },
    {
      name: "browser_tabs",
      label: "Tabs",
      description: "List the browser's tabs, switch to one (index), open a new blank tab, or close one (index, default the current).",
      promptSnippet: "List, switch, open or close browser tabs",
      parameters: object({
        action: { type: "string", enum: ["list", "select", "new", "close"] },
        index: { type: "integer", minimum: 1, description: "The tab's number in the list." },
      }, ["action"]),
      executionMode: "sequential",
      access: "observe",
      approval: "never",
      async execute(_id, params: { action: "list" | "select" | "new" | "close"; index?: number }, ctx) {
        return { content: [{ type: "text", text: await manager.tabs(params, ctx.signal) }], details: {} };
      },
    },
  ];

  return {
    name: "browser",
    tools: () => (binary ? tools : []),
    beforeRun() {
      // A browser installed (or removed) since the process started counts from the next run.
      binary = findBrowser();
    },
    promptSections() {
      const active = binary ? selectTools(tools, context.config.tools) : [];
      if (!active.length) return { capydesk_browser: null };
      const act = active.some((tool) => tool.name === "browser_click");
      return { capydesk_browser: guide({ visible, act, downloads, cwd: config.cwd }) };
    },
    async beforeToolCall(call) {
      const name = call.tool.name;
      if (!NAMES.has(name)) return undefined;
      try {
        if (name === "browser_navigate") {
          const url = call.args.url;
          if (typeof url === "string" && url.trim()) {
            if (call.args.action !== undefined) return { block: true, reason: "Give either a url or an action, not both." };
            const verdict = checkUrl(url, { capyDeskPort: port });
            if (!verdict.ok) return { block: true, reason: verdict.reason };
            // The approval shows (and the tool opens) the complete address.
            call.args.url = verdict.url;
          } else if (call.args.action === undefined) {
            return { block: true, reason: "Give a url, or an action: back, forward or reload." };
          }
        } else if (REF_TOOLS.has(name) && typeof call.args.ref === "string" && call.args.ref.trim()) {
          call.args.target = await manager.describe(call.args.ref);
        } else if (name === "browser_press") {
          const focused = await manager.describeFocused();
          if (focused) call.args.target = focused;
        }
      } catch (error) {
        return { block: true, reason: (error as Error).message };
      }
      return undefined;
    },
    dispose: () => manager.close(),
  };
}
