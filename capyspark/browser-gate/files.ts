/**
 * Which files the browser gate lets Chrome read for an upload or a drop
 * (docs/browser-gate-design.md, "规则"): the agent's own /tmp and its
 * workspaces, nothing else. Chrome runs outside the sandbox, so a path the
 * agent gives is mapped to where it is on this machine first: in the sandbox
 * /tmp is the agent's tmp folder; workspaces are mounted at their own paths.
 */
import fs from "node:fs";
import path from "node:path";

import { zoneOf, type BoundaryRules } from "../../lib/workspace/boundary";
import { realpathDeep } from "../../lib/workspace/paths";
import type { LaunchWorkspace } from "../../lib/workspace/workspace-config";
import type { FileVerdict } from "./rules";

export interface LocalFileOptions {
  /** CapyDesk's state directory: never readable, except the agent's tmp and the workspaces inside it. */
  stateDir: string;
  /** The agent's sandbox tmp folder, its /tmp. */
  tmpDir: string;
  /** The agent's workspaces, as the server launches it (read on every check). */
  workspaces: () => Pick<LaunchWorkspace, "name" | "path" | "access">[];
  /** The agent's commands run in bwrap, where /tmp is `tmpDir`. Without a sandbox /tmp is the system's. */
  sandboxed: boolean;
}

/** The `localFile` of the gate's rules. */
export function createLocalFile(options: LocalFileOptions): (agentPath: string) => FileVerdict {
  return (agentPath) => {
    if (!path.isAbsolute(agentPath)) return { ok: false, reason: `${agentPath} is not an absolute path` };
    const normalized = path.normalize(agentPath);
    const inTmp = normalized === "/tmp" || normalized.startsWith("/tmp/");
    const host = options.sandboxed && inTmp ? path.join(options.tmpDir, normalized.slice("/tmp".length)) : normalized;
    let real: string;
    try {
      real = fs.realpathSync(host);
      if (!fs.statSync(real).isFile()) return { ok: false, reason: `${agentPath} is not a file` };
    } catch {
      return { ok: false, reason: `${agentPath} does not exist` };
    }
    const rules: BoundaryRules = {
      mode: "confirm",
      workspaces: options.workspaces().map((workspace) => ({ name: workspace.name, path: realpathDeep(workspace.path), access: workspace.access })),
      stateDir: realpathDeep(options.stateDir),
      scratch: [{ name: "tmp", path: realpathDeep(options.tmpDir) }],
    };
    if (zoneOf(rules, real).kind !== "workspace") {
      return { ok: false, reason: `${agentPath} is outside your workspaces and /tmp: copy it into /tmp or a workspace first` };
    }
    return { ok: true, path: real };
  };
}
