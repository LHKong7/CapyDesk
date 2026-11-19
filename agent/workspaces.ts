/**
 * The workspaces this agent works with (docs/agent-team-design.md, "工作区管理"),
 * as the bridge passes them in ANYWHERE_AGENT_WORKSPACES when pi starts.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { BoundaryRules } from "../lib/workspace/boundary";
import { realpathDeep } from "../lib/workspace/paths";
import type { SandboxSpec } from "../lib/workspace/sandbox";
import { BOUNDARY_MODES, HOME_WORKSPACE_ID, type BoundaryMode, type LaunchWorkspace } from "../lib/workspace/workspace-config";

export function launchWorkspaces(env: NodeJS.ProcessEnv = process.env): LaunchWorkspace[] {
  try {
    const value: unknown = JSON.parse(env.ANYWHERE_AGENT_WORKSPACES ?? "[]");
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is LaunchWorkspace =>
      typeof item?.id === "string" && typeof item.name === "string" && typeof item.path === "string"
      && (item.access === "read" || item.access === "write"));
  } catch {
    return [];
  }
}

/** Only the home workspace: the setup agents had before workspaces existed, which needs no explanation. */
export function onlyHome(workspaces: LaunchWorkspace[]): boolean {
  return workspaces.length === 0 || (workspaces.length === 1 && workspaces[0].id === HOME_WORKSPACE_ID);
}

const quote = (text: string) => JSON.stringify(text);

export function boundaryMode(env: NodeJS.ProcessEnv = process.env): BoundaryMode {
  const mode = env.ANYWHERE_AGENT_BOUNDARY as BoundaryMode;
  return BOUNDARY_MODES.includes(mode) ? mode : "off";
}

/** The rules the extension checks every file tool call against. */
export function boundaryRules(env: NodeJS.ProcessEnv = process.env): BoundaryRules {
  return {
    mode: boundaryMode(env),
    allowedApps: (env.ANYWHERE_AGENT_ALLOWED_APPS ?? "").split(",").map((app) => app.trim()).filter(Boolean),
    workspaces: launchWorkspaces(env).map((workspace) => ({ ...workspace, path: realpathDeep(workspace.path) })),
    stateDir: realpathDeep(env.ANYWHERE_STATE_DIR ?? path.join(process.cwd(), ".anywhere")),
    home: os.homedir(),
    readOnly: readOnlyFolders(env),
  };
}

/** The skill directories the agent loads (ANYWHERE_AGENT_READONLY), which exist: readable, never writable. */
export function readOnlyFolders(env: NodeJS.ProcessEnv = process.env): { name: string; path: string }[] {
  try {
    const value: unknown = JSON.parse(env.ANYWHERE_AGENT_READONLY ?? "[]");
    if (!Array.isArray(value)) return [];
    return value
      .filter((item): item is { name: string; path: string } => typeof item?.name === "string" && typeof item?.path === "string" && path.isAbsolute(item.path))
      .filter((item) => fs.existsSync(item.path))
      .map((item) => ({ name: item.name, path: realpathDeep(item.path) }));
  } catch {
    return [];
  }
}

/** Whether shell commands run in the bubblewrap sandbox (the server checked that it works). */
export function sandboxed(env: NodeJS.ProcessEnv = process.env): boolean {
  return boundaryMode(env) !== "off" && env.ANYWHERE_AGENT_SANDBOX === "1";
}

export function sandboxSpec(rules: BoundaryRules, env: NodeJS.ProcessEnv = process.env): SandboxSpec {
  const base = env.ANYWHERE_AGENT_TMP ? path.dirname(env.ANYWHERE_AGENT_TMP) : path.join(rules.stateDir, "tmp");
  return {
    mode: rules.mode,
    workspaces: rules.workspaces,
    stateDir: rules.stateDir,
    home: realpathDeep(rules.home ?? os.homedir()),
    tmpDir: env.ANYWHERE_AGENT_TMP ?? path.join(base, "tmp"),
    homeDir: env.ANYWHERE_AGENT_HOME ?? path.join(base, "home"),
    readOnly: (rules.readOnly ?? []).map((folder) => folder.path),
  };
}

/** What the boundary means for the agent, in its system prompt. */
function boundaryGuide(mode: BoundaryMode, sandbox: boolean): string[] {
  if (mode === "off") return [];
  const lines = mode === "strict"
    ? ["- Boundary (strict): you may read and write only inside these workspaces (read-only ones only read). Anything else is refused."]
    : ["- Boundary: write only inside your writable workspaces; writing anywhere else needs the user's approval each time. anywhere's own state directory is off limits."];
  lines.push(sandbox
    ? `- Shell commands run in a sandbox: only your writable workspaces and /tmp can be written${mode === "strict" ? ", and HOME is a private directory" : ""}. If a command fails because it must write somewhere else, stop and tell the user which directory it needs, so they can add it as a workspace.`
    : mode === "strict" ? "- Shell commands are not sandboxed here, so each one needs the user's approval." : "- Keep shell commands inside your workspaces too.");
  lines.push("- Graphical apps aren't bound by workspaces, so open_app may need the user's approval. Start apps with a plain command (no shell syntax), and change files with the file tools, not with GUI editors.");
  return lines;
}

/** The system prompt section that tells the agent where it works (and its boundary). */
export function workspaceGuide(workspaces: LaunchWorkspace[], mode: BoundaryMode = "off", sandbox = false): string | null {
  if (onlyHome(workspaces) && mode === "off") return null;
  if (!workspaces.length) return null;
  const primary = workspaces.find((workspace) => workspace.primary) ?? workspaces[0];
  const others = workspaces.filter((workspace) => workspace !== primary);
  const lines = [
    "Workspaces:",
    `- Your working directory is the workspace ${quote(primary.name)} at ${primary.path}. Keep the files you create for this task there.`,
  ];
  for (const workspace of others) {
    lines.push(`- You can also use the workspace ${quote(workspace.name)} at ${workspace.path} (${workspace.access === "write" ? "writable" : "read-only: do not change files there"}).`);
  }
  lines.push("- The user sees these workspaces in a file panel. Mention files by their path relative to the workspace.");
  lines.push(...boundaryGuide(mode, sandbox));
  return lines.join("\n");
}
