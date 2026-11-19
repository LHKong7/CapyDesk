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
import type { ActivityReply, ActivityRequest } from "../lib/agent/approval-shared";
import { realpathDeep, resolveToolPath } from "../lib/workspace/paths";
import { HOME_WORKSPACE_ID } from "../lib/workspace/workspace-config";
import { askServer } from "./server-channel";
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
  /** Tell the server about reads and changes (who changed what, read-before-write). Best effort. */
  const report = (ctx: ExtensionContext | undefined, request: ActivityRequest) =>
    askServer<ActivityReply>(ctx, request, { ok: true }).catch(() => ({ ok: true }) as ActivityReply);
  const absolute = (input: unknown, cwd: string) =>
    typeof input === "string" && input ? realpathDeep(resolveToolPath(input, cwd)) : null;
  // Files a command changes are looked for in the writable workspaces (not in the whole home directory).
  const launched = launchWorkspaces();
  const watched = rules.workspaces
    .filter((workspace, index) => workspace.access === "write" && launched[index]?.id !== HOME_WORKSPACE_ID)
    .map((workspace) => workspace.path);
  const terminal = new AgentTerminal(paths.terminalDir, path.join(here, "terminal-runner.sh"), {
    sandbox: sandbox ? (job) => sandboxArgs(sandbox, job) : undefined,
    watch: watched.length ? watched : undefined,
    onChanged: (files) => void report(bashCtx, { op: "files_changed", paths: files, tool: "bash" }),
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
  // Overwriting a file someone else changed since this agent read it is refused: read it again first.
  const guard = async (toolName: string, input: Record<string, unknown>, ctx: ExtensionContext) => {
    if (toolName !== "write") return null;
    const target = absolute(input.path, ctx.cwd);
    if (!target) return null;
    const reply = await report(ctx, { op: "check_write", path: target });
    return reply.ok && reply.stale
      ? `${reply.stale.by} 在你上次读取之后改过这个文件，请先重新读取。(${String(input.path)} was changed by ${reply.stale.by} after you last read it; read it again before overwriting it.)`
      : null;
  };
  registerApprovals(pi, { rules, sandbox: sandbox !== null, guard }, ({ toolName, input, by, reason }) => {
    const { label, summary } = describeTool(toolName, input);
    const what = toolName === "bash" ? `$ ${String(input.command ?? "")}` : `${label} ${summary}`;
    const who = by === "user" ? "用户拒绝" : by === "boundary" ? "超出工作区" : "自审拒绝";
    terminal
      .note(`\x1b[1;31m[denied]\x1b[0m ${what}\n\x1b[31m  ${who}${reason ? `：${reason}` : ""}\x1b[0m`)
      .catch(() => {});
  });

  // Echo file activity into the Agent Terminal so it is visible on the desktop,
  // and tell the server who read and changed what.
  pi.on("tool_result", (event, ctx) => {
    const input = event.input as { path?: string };
    const file = input.path ?? "";
    let note: string | null = null;
    const target = event.isError ? null : absolute(file, ctx.cwd);
    if (isEditToolResult(event) && !event.isError) {
      note = `\x1b[1;33m[edit]\x1b[0m ${file}\n${colorDiff(event.details?.diff ?? "")}`;
      if (target) void report(ctx, { op: "files_changed", paths: [target], tool: "edit" });
    } else if (isWriteToolResult(event) && !event.isError) {
      note = `\x1b[1;33m[write]\x1b[0m ${file}`;
      if (target) void report(ctx, { op: "files_changed", paths: [target], tool: "write" });
    } else if (isReadToolResult(event)) {
      note = `\x1b[2m[read] ${file}\x1b[0m`;
      if (target) void report(ctx, { op: "file_read", path: target });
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
