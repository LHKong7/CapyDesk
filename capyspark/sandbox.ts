/**
 * The workspace boundary and sandbox of one CapySpark process, from its
 * configuration: the rules the permission pipeline checks file tools against
 * (lib/workspace/boundary.ts) and the bubblewrap setup for commands and stdio
 * MCP servers (lib/workspace/sandbox.ts).
 */
import fs from "node:fs";
import os from "node:os";

import type { CapySparkConfig } from "../lib/agent/capyspark-protocol";
import type { BoundaryRules } from "../lib/workspace/boundary";
import { realpathDeep } from "../lib/workspace/paths";
import type { SandboxSpec } from "../lib/workspace/sandbox";
import { installedSkillDirs } from "./skills";

/** The skill directories the agent loads, which exist: readable for it, whatever its boundary. */
function skillFolders(config: CapySparkConfig) {
  const dirs = [...config.skills.dirs, ...(config.skills.installed ? installedSkillDirs(config.paths.capySparkDir) : [])];
  return dirs.filter((dir) => fs.existsSync(dir)).map((dir) => ({ name: "技能", path: realpathDeep(dir) }));
}

/**
 * The mounted knowledge bases. Read-only ones are read-only folders for the
 * boundary; ones the agent maintains are writable for its file tools (which
 * the knowledge module guards), and every one is read-only for shell commands.
 */
function knowledgeFolders(config: CapySparkConfig, access: "read" | "write") {
  return (config.knowledge ?? [])
    .filter((base) => base.access === access && fs.existsSync(base.path))
    .map((base) => ({ name: `知识库「${base.name}」`, path: realpathDeep(base.path) }));
}

export function boundaryRules(config: CapySparkConfig): BoundaryRules {
  return {
    mode: config.boundary.mode,
    allowedApps: config.boundary.allowedApps,
    workspaces: [
      ...config.workspaces.map((workspace) => ({ name: workspace.name, path: realpathDeep(workspace.path), access: workspace.access })),
      ...knowledgeFolders(config, "write").map((base) => ({ ...base, access: "write" as const })),
    ],
    stateDir: realpathDeep(config.paths.stateDir),
    home: os.homedir(),
    readOnly: [...skillFolders(config), ...knowledgeFolders(config, "read")],
    // Its tmp (long outputs are saved there), which lies in the state directory.
    scratch: [{ name: "临时目录", path: realpathDeep(config.paths.tmp) }],
  };
}

/** The sandbox for this agent's commands, or null when they run unconfined (no boundary, or no bwrap). */
export function sandboxSpec(config: CapySparkConfig, rules: BoundaryRules = boundaryRules(config)): SandboxSpec | null {
  if (config.boundary.mode === "off" || !config.boundary.sandbox) return null;
  const spec: SandboxSpec = {
    mode: rules.mode,
    workspaces: rules.workspaces,
    stateDir: rules.stateDir,
    home: realpathDeep(os.homedir()),
    tmpDir: config.paths.tmp,
    homeDir: config.paths.home,
    // Knowledge bases the agent maintains are mounted read-only after their writable mount: commands can't change them.
    readOnly: [...(rules.readOnly ?? []).map((folder) => folder.path), ...knowledgeFolders(config, "write").map((base) => base.path)],
  };
  for (const dir of [spec.tmpDir, spec.homeDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return spec;
}
