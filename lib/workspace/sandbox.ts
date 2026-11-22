/**
 * The bubblewrap sandbox for shell commands of agents with a workspace
 * boundary (docs/agent-team-design.md, "终端命令"). Node-only.
 *
 * The whole system is mounted read-only; the writable workspaces and the
 * agent's own temporary directory (as /tmp) are writable; CapyDesk's state
 * directory (and in strict mode the home directory) is covered with an empty
 * tmpfs, then the granted workspaces are mounted back. A later mount hides
 * what is below it, so mounts go from shallow to deep. Network access stays.
 *
 * Only the command runs in the sandbox: the Agent Terminal's runner stays
 * outside to show and record output. The job's command file is mounted alone
 * (read-only), never the job directory, whose FIFO would let the command ask
 * the runner to run something outside the sandbox.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";

import type { BoundaryMode, LaunchWorkspace } from "./workspace-config";
import { envSetting } from "../system/env";

export interface SandboxSpec {
  mode: BoundaryMode;
  workspaces: Pick<LaunchWorkspace, "path" | "access">[];
  /** CapyDesk's state directory (real path), hidden. */
  stateDir: string;
  /** The real home directory, hidden in strict mode. */
  home: string;
  /** The agent's temporary directory, mounted as /tmp. */
  tmpDir: string;
  /** The agent's own home directory in strict mode (HOME), for caches and configs. */
  homeDir: string;
  /** Folders mounted back read-only (the skill directories the agent loads). */
  readOnly?: string[];
}

const depth = (target: string) => path.resolve(target).split(path.sep).filter(Boolean).length;

/**
 * bwrap arguments for one command (up to and including "--"), or null when
 * the agent has no boundary.
 */
export function sandboxArgs(spec: SandboxSpec, { commandFile, cwd }: { commandFile: string; cwd: string }): string[] | null {
  return bwrapArgs(spec, cwd, [{ path: commandFile, args: ["--ro-bind", commandFile, commandFile] }]);
}

/**
 * bwrap arguments for a program given as argv (an MCP stdio server), up to and
 * including "--": the same sandbox as commands, without a command file. Null
 * when the agent has no boundary.
 */
export function sandboxCommandArgs(spec: SandboxSpec, cwd: string): string[] | null {
  return bwrapArgs(spec, cwd, []);
}

function bwrapArgs(spec: SandboxSpec, cwd: string, extra: { path: string; args: string[] }[]): string[] | null {
  if (spec.mode === "off") return null;
  const strict = spec.mode === "strict";
  const mounts: { path: string; args: string[] }[] = [
    { path: "/tmp", args: ["--bind", spec.tmpDir, "/tmp"] },
    ...(strict ? [{ path: spec.home, args: ["--tmpfs", spec.home] }] : []),
    { path: spec.stateDir, args: ["--tmpfs", spec.stateDir] },
    ...spec.workspaces.map((workspace) => ({
      path: workspace.path,
      args: [workspace.access === "write" ? "--bind" : "--ro-bind", workspace.path, workspace.path],
    })),
    ...(strict ? [{ path: spec.homeDir, args: ["--bind", spec.homeDir, spec.homeDir] }] : []),
    ...(spec.readOnly ?? []).map((folder) => ({ path: folder, args: ["--ro-bind", folder, folder] })),
    ...extra,
  ];
  // Stable: at equal depth the order above holds (hide first, then mount back).
  const ordered = mounts.map((mount, index) => ({ ...mount, index }))
    .sort((a, b) => depth(a.path) - depth(b.path) || a.index - b.index);
  return [
    "--ro-bind", "/", "/",
    "--dev", "/dev",
    "--proc", "/proc",
    ...ordered.flatMap((mount) => mount.args),
    ...(strict ? ["--setenv", "HOME", spec.homeDir] : []),
    "--setenv", "TMPDIR", "/tmp",
    "--chdir", cwd,
    "--die-with-parent",
    "--",
  ];
}

let available: boolean | undefined;

/**
 * Whether bubblewrap runs here: installed, and allowed to create user
 * namespaces (containers often forbid it). Checked once per process.
 */
export function sandboxAvailable(): boolean {
  if (available === undefined) {
    // CAPYDESK_SANDBOX=off on the server turns the sandbox off (e.g. to compare behavior).
    if (envSetting("SANDBOX") === "off") return (available = false);
    const result = spawnSync("bwrap", ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "true"], { timeout: 5_000, stdio: "ignore" });
    available = result.status === 0;
  }
  return available;
}
