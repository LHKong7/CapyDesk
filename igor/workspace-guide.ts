/**
 * The system prompt section that tells an agent where it works: its
 * workspaces, which are writable, and what its boundary allows.
 */
import { HOME_WORKSPACE_ID, type BoundaryMode, type LaunchWorkspace } from "../lib/workspace/workspace-config";

/** Only the home workspace: the setup agents had before workspaces existed, which needs no explanation. */
export function onlyHome(workspaces: LaunchWorkspace[]): boolean {
  return workspaces.length === 0 || (workspaces.length === 1 && workspaces[0].id === HOME_WORKSPACE_ID);
}

const quote = (text: string) => JSON.stringify(text);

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
