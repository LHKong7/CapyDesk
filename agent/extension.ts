/**
 * anywhere's pi extension, loaded with `pi --mode rpc -e agent/extension.ts`
 * by the agent bridge (lib/agent/bridge.ts).
 *
 * It turns pi into a general-purpose agent for the virtual desktop and makes
 * its work visible there:
 *   - bash runs in the "Agent Terminal" window (agent/terminal.ts)
 *   - file reads/edits are echoed into that terminal
 *   - computer-use tools see and drive the screen (agent/tools.ts)
 *   - risky tool calls are approved by the user or a reviewer model (agent/approval.ts)
 * The bridge starts pi with DISPLAY pointing at the desktop the user watches.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  createBashToolDefinition,
  isEditToolResult,
  isReadToolResult,
  isWriteToolResult,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import { screenshotGeometry } from "../lib/agent/coords";
import { DEFAULT_AGENT_ID, instancePaths, terminalTitle } from "../lib/agent/profile";
import { describeTool } from "../lib/agent/tool-meta";
import { registerApprovals } from "./approval";
import { askDesktop } from "./desktop-channel";
import { displaySize } from "./desktop";
import { AgentTerminal } from "./terminal";
import { registerDesktopTools } from "./tools";
import { boundaryMode, boundaryRules, launchWorkspaces, sandboxed, sandboxSpec, workspaceGuide } from "./workspaces";
import { sandboxArgs } from "../lib/workspace/sandbox";
import { registerGroup } from "./group";

const here = path.dirname(fileURLToPath(import.meta.url));
const stateDir = process.env.ANYWHERE_STATE_DIR ?? path.join(process.cwd(), ".anywhere");
const agentId = process.env.ANYWHERE_AGENT_ID || DEFAULT_AGENT_ID;
/** Agents configured without a desktop get no GUI tools and no desktop instructions. */
const hasDesktop = process.env.ANYWHERE_AGENT_DESKTOP !== "none";

function noDesktopGuide() {
  return `You are a general-purpose assistant working on an Ubuntu computer through its shell and files. You have no graphical desktop: do not try to open or control GUI applications.

How to work:
- Shell commands (bash) are non-interactive: avoid commands that wait for input, and pass flags like -y. The user sees each command and its output in the chat.
- Do not start long-running servers in the foreground.
- Some actions may need approval first. If an action is denied, don't retry it unchanged: pick another approach or ask the user.
- Keep the user informed with short progress updates, and answer in the language the user writes in.`;
}

function desktopGuide(size: { width: number; height: number } | null) {
  const shot = size ? screenshotGeometry(size.width, size.height) : null;
  return `You are a general-purpose assistant operating an Ubuntu computer with a graphical desktop (Xfce, DISPLAY=${process.env.DISPLAY ?? ":99"}${size ? `, ${size.width}x${size.height}` : ""}).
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

function colorDiff(diff: string) {
  return diff
    .split("\n")
    .slice(0, 60)
    .map((line) =>
      line.startsWith("+") ? `\x1b[32m${line}\x1b[0m` : line.startsWith("-") ? `\x1b[31m${line}\x1b[0m` : line,
    )
    .join("\n");
}

export default function anywhere(pi: ExtensionAPI) {
  // Each agent has its own Agent Terminal (tmux socket, job directory, window title).
  const paths = instancePaths(stateDir, agentId);
  // The workspace boundary: file tools are checked in the approval hook; commands may run in a sandbox.
  const rules = boundaryRules();
  const sandbox = sandboxed() ? sandboxSpec(rules) : null;
  // The context of the bash call that may open the terminal window, to ask for a desktop turn first.
  let bashCtx: ExtensionContext | undefined;
  const terminal = new AgentTerminal(paths.terminalDir, path.join(here, "terminal-runner.sh"), {
    sandbox: sandbox ? (job) => sandboxArgs(sandbox, job) : undefined,
    socket: paths.tmuxSocket,
    title: terminalTitle(agentId, process.env.ANYWHERE_AGENT_NAME),
    window: hasDesktop,
    beforeOpenWindow: async () => {
      await askDesktop(bashCtx, { op: "acquire", tool: "terminal", force: true });
    },
  });

  // bash -> the visible Agent Terminal. Same tool, prompt and output handling
  // as pi's built-in bash; only the execution backend differs.
  const operations = terminal.operations();
  const bash = createBashToolDefinition(process.cwd(), { operations });
  pi.registerTool({
    ...bash,
    description: hasDesktop
      ? `${bash.description} Commands run visibly in the "Agent Terminal" window on the user's desktop.`
      : bash.description,
    executionMode: "sequential",
    execute(id, params, signal, onUpdate, ctx) {
      bashCtx = ctx;
      const tool = ctx.cwd === process.cwd() ? bash : createBashToolDefinition(ctx.cwd, { operations });
      return tool.execute(id, params, signal, onUpdate, ctx);
    },
  });

  if (hasDesktop) registerDesktopTools(pi, stateDir);
  // Blocked actions never reach the desktop; note them in the Agent Terminal
  // so someone watching only the desktop still sees what the agent tried.
  registerApprovals(pi, { rules, sandbox: sandbox !== null }, ({ toolName, input, by, reason }) => {
    const { label, summary } = describeTool(toolName, input);
    const what = toolName === "bash" ? `$ ${String(input.command ?? "")}` : `${label} ${summary}`;
    const who = by === "user" ? "用户拒绝" : by === "boundary" ? "超出工作区" : "自审拒绝";
    terminal
      .note(`\x1b[1;31m[denied]\x1b[0m ${what}\n\x1b[31m  ${who}${reason ? `：${reason}` : ""}\x1b[0m`)
      .catch(() => {});
  });

  // Echo file activity into the Agent Terminal so it is visible on the desktop.
  pi.on("tool_result", (event) => {
    const input = event.input as { path?: string };
    const file = input.path ?? "";
    let note: string | null = null;
    if (isEditToolResult(event) && !event.isError) {
      note = `\x1b[1;33m[edit]\x1b[0m ${file}\n${colorDiff(event.details?.diff ?? "")}`;
    } else if (isWriteToolResult(event) && !event.isError) {
      note = `\x1b[1;33m[write]\x1b[0m ${file}`;
    } else if (isReadToolResult(event)) {
      note = `\x1b[2m[read] ${file}\x1b[0m`;
    }
    if (note) terminal.note(note).catch(() => {});
  });

  // A member instance in a group: group messages and the group's instructions.
  registerGroup(pi);

  const workspaces = workspaceGuide(launchWorkspaces(), boundaryMode(), sandbox !== null);
  pi.on("before_agent_start", async (event) => {
    const { sections } = event.systemPromptOptions;
    if (workspaces) sections.anywhere_workspaces = workspaces;
    if (!hasDesktop) {
      sections.anywhere_desktop = noDesktopGuide();
      return;
    }
    const size = await displaySize().catch(() => null);
    sections.anywhere_desktop = desktopGuide(size);
  });
}
