/**
 * The agent a browser gate serves (docs/browser-gate-design.md, "启动"): the
 * checks that must hold before it starts, and where its files are, read from
 * CapyDesk's state directory as the server would.
 */
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";

import { DEFAULT_AGENT_ID, isAgentId, type AgentProfile } from "../../lib/agent/agent-config";
import { agentPaths } from "../../lib/agent/profile";
import { readProfile } from "../../lib/agent/profile-store";
import { findBrowser, type BrowserBinary } from "../../lib/desktop/browser";
import { getDesktopStatus } from "../../lib/desktop/manager";
import { WorkspaceManager } from "../../lib/workspace/manager";
import { sandboxAvailable } from "../../lib/workspace/sandbox";
import { HOME_WORKSPACE_ID, type LaunchWorkspace } from "../../lib/workspace/workspace-config";
import type { LoginTarget } from "./gate";

/** A reason the gate can't serve this agent; the command exits with status 2 (systemd doesn't restart it). */
export class GateConfigError extends Error {}

export interface GateAgent {
  agentId: string;
  stateDir: string;
  /** `<stateDir>/agents/<id>`. */
  agentDir: string;
  /** The agent's sandbox tmp folder: its /tmp. */
  tmpDir: string;
  /** The gate's Chrome profile, apart from the built-in browser's `browser/`. */
  profileDir: string;
  /** `<tmp>/.browser-gate/ws`: `/tmp/.browser-gate/ws` in the sandbox. */
  tokenFile: string;
  controlSocket: string;
  /** The agent's commands run in bwrap (false only with --allow-unsandboxed). */
  sandboxed: boolean;
  browser: BrowserBinary;
  /** The close after this long without requests; 0: never. */
  idleMs: number;
}

/** Why the profile rules the gate out, or null. Checked at start and again while it runs. */
export function profileProblem(profile: AgentProfile | null, agentId: string): string | null {
  if (!profile) return `there is no agent "${agentId}"`;
  if ((profile.boundary ?? "off") === "off") {
    return `agent "${agentId}" has no workspace boundary: its commands don't run in the sandbox, so its /tmp is the system's and the address would not be its own. Set its boundary to "confirm" or "strict" first`;
  }
  return null;
}

/** `<stateDir>/run/browser-gate-<id>.sock`, or a folder in the system's tmp when that path is too long for a Unix socket. */
export function controlSocketPath(stateDir: string, agentId: string): string {
  const name = `browser-gate-${agentId}.sock`;
  const preferred = path.join(stateDir, "run", name);
  if (Buffer.byteLength(preferred) < 100) return preferred;
  const hash = createHash("sha256").update(path.resolve(stateDir)).digest("hex").slice(0, 12);
  return path.join(os.tmpdir(), `capydesk-${process.getuid?.() ?? "u"}-${hash}`, name);
}

/** CAPYDESK_BROWSER_GATE_IDLE: minutes without requests before the browser closes (default 15; 0: never). */
export function idleMsFrom(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return 15 * 60_000;
  const minutes = Number(value);
  if (!Number.isFinite(minutes) || minutes < 0) throw new GateConfigError(`CAPYDESK_BROWSER_GATE_IDLE must be a number of minutes, not "${value}"`);
  return Math.round(minutes * 60_000);
}

export interface ResolveOptions {
  stateDir: string;
  agentId: string;
  /** Run without bubblewrap (development on a Mac): the token is then readable by any process of this user. */
  allowUnsandboxed?: boolean;
  env?: Record<string, string | undefined>;
  /** For tests. */
  sandbox?: () => boolean;
  findBrowser?: () => BrowserBinary | null;
}

/** Check that the gate may serve the agent, and where its files go; throws a GateConfigError when it may not. */
export function resolveGateAgent(options: ResolveOptions): GateAgent {
  const { stateDir, agentId } = options;
  const env = options.env ?? process.env;
  if (!isAgentId(agentId)) throw new GateConfigError(`"${agentId}" is not an agent id`);
  if (agentId === DEFAULT_AGENT_ID) {
    throw new GateConfigError(`the default agent "${DEFAULT_AGENT_ID}" can't have a browser gate: its files are not kept apart from CapyDesk's. Create an agent for the browser`);
  }
  const problem = profileProblem(readProfile(stateDir, agentId), agentId);
  if (problem) throw new GateConfigError(problem);
  const sandboxed = (options.sandbox ?? sandboxAvailable)();
  if (!sandboxed && !options.allowUnsandboxed) {
    throw new GateConfigError(
      "bubblewrap can't run here (see npm run desktop:doctor): without the sandbox every process of this user could read the gate's address. Use --allow-unsandboxed only for development",
    );
  }
  const browser = (options.findBrowser ?? (() => findBrowser({ env })))();
  if (!browser) throw new GateConfigError("no Chrome or Chromium found: install one (scripts/install-ubuntu-deps.sh --chrome) or set CAPYDESK_BROWSER");
  const agentDir = path.dirname(agentPaths(stateDir, agentId).instructionsFile);
  const tmpDir = path.join(agentDir, "tmp");
  return {
    agentId,
    stateDir,
    agentDir,
    tmpDir,
    profileDir: path.join(agentDir, "harness-browser"),
    tokenFile: path.join(tmpDir, ".browser-gate", "ws"),
    controlSocket: controlSocketPath(stateDir, agentId),
    sandboxed,
    browser,
    idleMs: idleMsFrom(env.CAPYDESK_BROWSER_GATE_IDLE),
  };
}

/** The agent's workspaces now, as the registry launches it (read again on every call: the user may change them). */
export function agentWorkspaces(stateDir: string, agentId: string, log?: (message: string) => void): LaunchWorkspace[] {
  const profile = readProfile(stateDir, agentId);
  if (!profile) return [];
  const manager = new WorkspaceManager({ stateDir, log });
  if (!profile.workspaces) return profile.cwd ? [] : manager.launch(HOME_WORKSPACE_ID);
  return manager.launch(profile.workspaces.primary, profile.workspaces.extra);
}

/** Downloads go to the primary workspace's `downloads/`, as the built-in browser's do; none when it isn't writable. */
export function downloadDirOf(workspaces: LaunchWorkspace[]): string | null {
  const primary = workspaces.find((workspace) => workspace.primary);
  return primary && primary.access === "write" ? path.join(primary.path, "downloads") : null;
}

/** Where login mode shows its window: the main desktop, or on a Mac without one the Mac's own screen. */
export async function loginDisplayOf(stateDir: string, platform: NodeJS.Platform = process.platform): Promise<LoginTarget> {
  const status = await getDesktopStatus(stateDir).catch(() => null);
  if (status?.running && status.state) return { ok: true, display: `:${status.state.display}` };
  if (platform === "darwin") return { ok: true };
  return { ok: false, reason: "the desktop is not running: start it with npm run desktop -- start, then try again" };
}
