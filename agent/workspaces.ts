/**
 * The workspaces this agent works with (docs/agent-team-design.md, "工作区管理"),
 * as the bridge passes them in ANYWHERE_AGENT_WORKSPACES when pi starts.
 */
import { HOME_WORKSPACE_ID, type LaunchWorkspace } from "../lib/workspace/workspace-config";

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

/** The system prompt section that tells the agent where it works. */
export function workspaceGuide(workspaces: LaunchWorkspace[]): string | null {
  if (onlyHome(workspaces)) return null;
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
  return lines.join("\n");
}
