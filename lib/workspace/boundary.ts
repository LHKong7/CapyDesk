/**
 * The workspace boundary (docs/agent-team-design.md, "边界"): which file tool
 * calls an agent may make, given its boundary mode and workspaces. Node-only
 * and free of Next/React: CapySpark's permission module checks every tool call with it.
 *
 * A path is judged by its real location (symlinks resolved, a file to be
 * created by its deepest existing folder): the deepest of the agent's
 * workspaces or CapyDesk's state directory that contains it decides.
 * Managed workspaces live inside the state directory, and an attached one
 * may contain it, so depth, not order, settles which applies.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isWithin, realpathDeep, resolveToolPath, toolTarget } from "./paths";
import type { BoundaryMode, LaunchWorkspace, WorkspaceAccess } from "./workspace-config";

export interface BoundaryRules {
  mode: BoundaryMode;
  /** Apps (program names) the user lets this agent open without asking (`open_app`). */
  allowedApps?: string[];
  /** The agent's workspaces, with real paths. */
  workspaces: Pick<LaunchWorkspace, "name" | "path" | "access">[];
  /** CapyDesk's state directory (real path): credentials, other agents' sessions. */
  stateDir: string;
  /** The home directory "~" expands to. */
  home?: string;
  /**
   * Folders the agent may read but never write, whatever the mode: the skill
   * directories it loads (real paths). They may lie in the state directory.
   */
  readOnly?: { name: string; path: string }[];
  /**
   * The agent's own scratch folders (its tmp: the sandbox's /tmp, where
   * long outputs are saved), writable for its file tools though they lie
   * in the state directory. Not workspaces: nothing else is mounted for them.
   */
  scratch?: { name: string; path: string }[];
}

export type Zone =
  | { kind: "workspace"; name: string; root: string; access: WorkspaceAccess }
  | { kind: "readonly"; name: string; root: string }
  | { kind: "state" }
  | { kind: "outside" };

export type BoundaryDecision =
  | { action: "allow" }
  /** Ask the user, whatever the approval mode (the title says why); `session`: "allow for the session" is offered. */
  | { action: "ask"; title: string; session?: boolean }
  /** Refuse; the reason goes to the model. */
  | { action: "deny"; reason: string };

/** File tools whose `path` argument is checked: reading ones (the start of a search) and writing ones. */
export const READ_TOOLS = new Set(["read", "grep", "find", "ls", "read_document"]);
export const WRITE_TOOLS = new Set(["write", "edit", "edit_document", "edit_spreadsheet", "create_document"]);

const ALLOW: BoundaryDecision = { action: "allow" };

/** Where a real path lies for these rules. */
export function zoneOf(rules: BoundaryRules, real: string): Zone {
  let best: { zone: Zone; depth: number } | null = null;
  const consider = (root: string, zone: Zone) => {
    if (!isWithin(root, real)) return;
    if (!best || root.length > best.depth) best = { zone, depth: root.length };
  };
  consider(rules.stateDir, { kind: "state" });
  for (const workspace of rules.workspaces) {
    consider(workspace.path, { kind: "workspace", name: workspace.name, root: workspace.path, access: workspace.access });
  }
  for (const folder of rules.readOnly ?? []) {
    consider(folder.path, { kind: "readonly", name: folder.name, root: folder.path });
  }
  for (const folder of rules.scratch ?? []) {
    consider(folder.path, { kind: "workspace", name: folder.name, root: folder.path, access: "write" });
  }
  return best ? (best as { zone: Zone }).zone : { kind: "outside" };
}

/** A path as the user reads it: "工作区名 / 相对路径", "~/…" or absolute. */
export function displayPath(rules: BoundaryRules, real: string, zone = zoneOf(rules, real)): string {
  if (zone.kind === "workspace" || zone.kind === "readonly") {
    const relative = path.relative(zone.root, real).split(path.sep).join("/");
    return relative ? `${zone.name} / ${relative}` : zone.name;
  }
  const home = rules.home ?? os.homedir();
  return isWithin(home, real) ? `~${real.slice(home.length) || ""}` : real;
}

/** Check a file tool call against the boundary. `cwd` is the agent's working directory. */
export function checkFileTool(rules: BoundaryRules, toolName: string, input: Record<string, unknown>, cwd: string): BoundaryDecision {
  if (rules.mode === "off") return ALLOW;
  const reading = READ_TOOLS.has(toolName);
  const writing = WRITE_TOOLS.has(toolName);
  if (!reading && !writing) return ALLOW;
  const raw = typeof input.path === "string" && input.path ? input.path : reading ? "." : null;
  if (raw === null) return ALLOW; // the tool rejects the call itself
  const real = realpathDeep(toolTarget(toolName, raw, cwd, rules.home));
  const zone = zoneOf(rules, real);
  const shown = displayPath(rules, real, zone);
  if (zone.kind === "state") {
    return {
      action: "deny",
      reason: `${shown} is inside CapyDesk's own state directory (credentials and other agents' data), which is off limits. Work inside your workspaces.`,
    };
  }
  if (zone.kind === "readonly") {
    return reading ? ALLOW : { action: "deny", reason: `${shown} is read-only for you (a skill directory); it can't be changed.` };
  }
  if (reading) {
    if (rules.mode === "strict" && zone.kind === "outside") {
      return { action: "deny", reason: `${shown} is outside your workspaces; this agent may only read and write inside them. Ask the user to add the folder as a workspace if you need it.` };
    }
    return ALLOW;
  }
  if (zone.kind === "workspace" && zone.access === "write") return ALLOW;
  if (rules.mode === "strict") {
    return {
      action: "deny",
      reason: zone.kind === "workspace"
        ? `The workspace "${zone.name}" is read-only for you, so ${shown} can't be changed.`
        : `${shown} is outside your workspaces; this agent may only write inside its writable workspaces. Ask the user to add the folder as a workspace if you need it.`,
    };
  }
  return {
    action: "ask",
    title: zone.kind === "workspace" ? `越界写入：${shown}（只读工作区）` : `越界写入：${shown}（不在任何工作区里）`,
  };
}

/** A shell command: without a sandbox, strict mode asks the user for each one. */
export function checkCommand(rules: BoundaryRules, sandbox: boolean): BoundaryDecision {
  if (rules.mode !== "strict" || sandbox) return ALLOW;
  return { action: "ask", title: "沙箱不可用：这条终端命令不受工作区限制" };
}

/**
 * The program a simple `open_app` command starts ("firefox https://…" →
 * "firefox"), or null when the command uses shell syntax: open_app runs it
 * with `sh -c`, so "firefox; rm -rf ~" must never count as starting firefox.
 */
export function simpleProgram(command: unknown): string | null {
  if (typeof command !== "string") return null;
  const text = command.trim();
  if (!text || text.length > 1000 || /[;&|<>$`(){}[\]*?!#'"\\\n\r]/.test(text)) return null;
  const program = text.split(/\s+/)[0];
  const name = program.split("/").at(-1)!;
  return /^[A-Za-z0-9._+-]{1,64}$/.test(name) ? name : null;
}

/** The program `name` as the shell finds it on PATH (real path), if it does. */
function onPath(name: string): string | null {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, name);
    try {
      if (fs.statSync(candidate).isFile()) return fs.realpathSync(candidate);
    } catch {
      /* not here */
    }
  }
  return null;
}

/**
 * The arguments of a simple command that name files ("/…", "~/…", "./…",
 * "file://…"), resolved against `cwd`.
 */
function fileArguments(command: string, cwd: string, home: string): string[] {
  return command.trim().split(/\s+/).slice(1).flatMap((argument) => {
    let value = argument;
    if (/^file:\/\//i.test(value)) {
      try {
        value = decodeURIComponent(new URL(value).pathname);
      } catch {
        return [value];
      }
    } else if (!/^(\/|~(\/|$)|\.\.?(\/|$))/.test(value)) {
      return [];
    }
    return [resolveToolPath(value, cwd, home)];
  });
}

/**
 * GUI apps aren't sandboxed (they need X and D-Bus), so with a boundary a
 * launch needs the user's approval: once per call, or for the rest of the
 * session, unless the app is on the agent's list of allowed apps. An
 * allowed app given by path must be the one on PATH (not a look-alike the
 * agent wrote), and the files it is asked to open must lie in the agent's
 * workspaces; otherwise the user is asked.
 */
export function checkOpenApp(rules: BoundaryRules, input: Record<string, unknown> = {}, cwd = process.cwd()): BoundaryDecision {
  if (rules.mode === "off") return ALLOW;
  const ask: BoundaryDecision = { action: "ask", title: "打开应用：图形应用不受工作区限制", session: true };
  const program = simpleProgram(input.command);
  if (!program || !rules.allowedApps?.includes(program)) return ask;
  const command = String(input.command);
  const given = command.trim().split(/\s+/)[0];
  if (given.includes("/")) {
    const found = onPath(program);
    if (!found || realpathDeep(resolveToolPath(given, cwd, rules.home)) !== found) return ask;
  }
  for (const file of fileArguments(command, cwd, rules.home ?? os.homedir())) {
    const zone = zoneOf(rules, realpathDeep(file));
    if (zone.kind !== "workspace" && zone.kind !== "readonly") return ask;
  }
  return ALLOW;
}
