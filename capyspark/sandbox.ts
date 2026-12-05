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

/** The mounted knowledge bases: readable, never writable through the boundary or in the sandbox (agents only read them). */
function knowledgeFolders(config: CapySparkConfig) {
  return (config.knowledge ?? [])
    .filter((base) => fs.existsSync(base.path))
    .map((base) => ({ name: `知识库「${base.name}」`, path: realpathDeep(base.path) }));
}

export function boundaryRules(config: CapySparkConfig): BoundaryRules {
  return {
    mode: config.boundary.mode,
    allowedApps: config.boundary.allowedApps,
    workspaces: config.workspaces.map((workspace) => ({ name: workspace.name, path: realpathDeep(workspace.path), access: workspace.access })),
    stateDir: realpathDeep(config.paths.stateDir),
    home: os.homedir(),
    readOnly: [...skillFolders(config), ...knowledgeFolders(config)],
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
    readOnly: (rules.readOnly ?? []).map((folder) => folder.path),
  };
  for (const dir of [spec.tmpDir, spec.homeDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return spec;
}
