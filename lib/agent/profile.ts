/**
 * How an agent profile becomes a pi process: per-agent file locations and
 * the pi command-line arguments.
 *
 * Imported by both the server (lib/agent/bridge.ts) and the pi extension
 * (agent/extension.ts), so it must stay free of Next/React imports.
 * The profile type and its validation live in the client-safe agent-config.ts.
 *
 * The default agent ("main") keeps every location anywhere used before
 * multiple agents existed, so existing state needs no migration.
 */
import os from "node:os";
import path from "node:path";

import type { IgorConfig } from "./igor-protocol";
import type { LaunchWorkspace } from "../workspace/workspace-config";

import {
  DEFAULT_AGENT_ID,
  desktopMode,
  isAgentId,
  isSkillName,
  THINKING_LEVELS,
  validateToolNames,
  type AgentProfile,
  type ToolPreset,
  type ToolSelection,
} from "./agent-config";

export {
  DESKTOP_TOOLS,
  DEFAULT_AGENT_ID,
  defaultAgentProfile,
  isAgentId,
  isSkillName,
  THINKING_LEVELS,
  type AgentProfile,
  type ThinkingLevel,
  type ToolSelection,
} from "./agent-config";

/** The title the Agent Terminal window has always had for the default agent. */
export const DEFAULT_TERMINAL_TITLE = "Agent Terminal";

const PRESET_TOOLS: Record<Exclude<ToolPreset, "full">, string[]> = {
  terminal: ["read", "bash", "edit", "write"],
  readonly: ["read", "grep", "find", "ls", "screenshot"],
};

export interface AgentPaths {
  id: string;
  /** Approval mode, model and profile; the extension reads the approval mode on every tool call (ANYWHERE_AGENT_SETTINGS). */
  settingsFile: string;
  /** pi's `--session-dir`; undefined keeps pi's default location in the shared agent directory. */
  sessionDir?: string;
  /** Written before pi starts when the profile has instructions. */
  instructionsFile: string;
  /** Job files and FIFO of the Agent Terminal. */
  terminalDir: string;
  /** tmux `-L` socket name of the Agent Terminal. */
  tmuxSocket: string;
}

export function agentPaths(stateDir: string, id: string = DEFAULT_AGENT_ID): AgentPaths {
  if (!isAgentId(id)) throw new Error(`Invalid agent id "${id}".`);
  // Files that only exist since multiple agents go under agents/<id>/, main included.
  const root = agentDir(stateDir, id);
  if (id === DEFAULT_AGENT_ID) {
    return {
      id,
      settingsFile: path.join(stateDir, "agent.json"),
      sessionDir: undefined,
      instructionsFile: path.join(root, "instructions.md"),
      terminalDir: path.join(stateDir, "agent-terminal"),
      tmuxSocket: "anywhere-agent",
    };
  }
  return {
    id,
    settingsFile: path.join(root, "agent.json"),
    sessionDir: path.join(root, "sessions"),
    instructionsFile: path.join(root, "instructions.md"),
    terminalDir: path.join(root, "agent-terminal"),
    tmuxSocket: `anywhere-agent-${id}`,
  };
}

/**
 * One agent's working identity in a group (a member instance): its own
 * sessions, instructions file and Agent Terminal under the group, but the
 * agent's own settings file, so approval mode and model stay the agent's.
 */
export function memberPaths(stateDir: string, groupId: string, agentId: string): AgentPaths {
  if (!isAgentId(agentId) || !/^[0-9a-f]{8}$/.test(groupId)) throw new Error("Invalid member instance.");
  const root = path.join(stateDir, "groups", groupId, "members", agentId);
  const id = `g-${groupId}-${agentId}`;
  return {
    id,
    settingsFile: agentPaths(stateDir, agentId).settingsFile,
    sessionDir: path.join(root, "sessions"),
    instructionsFile: path.join(root, "instructions.md"),
    terminalDir: path.join(root, "agent-terminal"),
    tmuxSocket: `anywhere-agent-${id}`,
  };
}

/** Paths of an agent or a member instance (`g-<group>-<agent>`), e.g. for the extension. */
export function instancePaths(stateDir: string, id: string): AgentPaths {
  const member = /^g-([0-9a-f]{8})-(.+)$/.exec(id);
  return member && isAgentId(member[2]) ? memberPaths(stateDir, member[1], member[2]) : agentPaths(stateDir, id);
}

/** `<stateDir>/agents/<id>`: everything of one agent except the default agent's original files. */
export function agentDir(stateDir: string, id: string): string {
  if (!isAgentId(id)) throw new Error(`Invalid agent id "${id}".`);
  return path.join(stateDir, "agents", id);
}

export function skillsDir(stateDir: string): string {
  return path.join(stateDir, "skills");
}

/**
 * The skill directories an agent loads, which its workspace boundary lets it
 * read (but not write) wherever they are: the library skills it chose, and
 * with installed skills, the agent directory's and ~/.agents's.
 */
export function loadedSkillDirs(profile: AgentProfile, stateDir: string, agentDir: string): { name: string; path: string }[] {
  const dirs = [...new Set(profile.skills ?? [])]
    .filter(isSkillName)
    .map((name) => ({ name: `技能 ${name}`, path: path.join(skillsDir(stateDir), name) }));
  if (profile.installedSkills !== false) {
    dirs.push({ name: "已安装的技能", path: path.join(agentDir, "skills") });
    dirs.push({ name: "已安装的技能", path: path.join(os.homedir(), ".agents", "skills") });
  }
  return dirs;
}

export function terminalTitle(id: string, name?: string): string {
  if (id === DEFAULT_AGENT_ID) return DEFAULT_TERMINAL_TITLE;
  // The title is printed into the terminal; never pass control characters (escape sequences) through.
  const label = [...(name ?? "")].filter((char) => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127).join("").trim();
  return `${DEFAULT_TERMINAL_TITLE} · ${label.slice(0, 40) || id}`;
}

/** The text pi should receive from `instructionsFile`, or null when no instructions are set. */
export function instructionsText(profile: AgentProfile): string | null {
  const text = profile.instructions?.text.trim();
  return text ? text : null;
}

function toolList(tools: ToolSelection | undefined): string[] | null {
  if (!tools) return null;
  if ("custom" in tools) return validateToolNames(tools.custom);
  return tools.preset === "full" ? null : PRESET_TOOLS[tools.preset];
}

export interface PiLaunch {
  extensionPath: string;
  profile: AgentProfile;
  paths: AgentPaths;
  skillsDir: string;
  /** Reopen this session (after a restart); otherwise continue the latest one. */
  sessionFile?: string;
}

/**
 * Arguments after `pi --mode rpc`. For the default profile this is exactly
 * what anywhere passed before agents were configurable. When the profile has
 * instructions, the caller writes them to `paths.instructionsFile` first:
 * pi reads a missing path as literal prompt text.
 */
export function buildPiArgs({ extensionPath, profile, paths, skillsDir, sessionFile }: PiLaunch): string[] {
  const args = ["-e", extensionPath, "--no-approve"];

  if (instructionsText(profile)) {
    args.push(profile.instructions!.mode === "replace" ? "--system-prompt" : "--append-system-prompt", paths.instructionsFile);
  }
  if (profile.thinking) {
    if (!THINKING_LEVELS.includes(profile.thinking)) throw new Error(`Invalid thinking level "${profile.thinking}".`);
    args.push("--thinking", profile.thinking);
  }
  const tools = toolList(profile.tools);
  if (tools) args.push("--tools", tools.join(","));

  const skills = profile.skills ?? [];
  for (const name of skills) {
    if (!isSkillName(name)) throw new Error(`Invalid skill name "${name}".`);
  }
  // --no-skills turns off discovery only; explicit --skill paths still load.
  if (profile.installedSkills === false) args.push("--no-skills");
  for (const name of new Set(skills)) args.push("--skill", path.join(skillsDir, name));

  if (profile.contextFiles === false) args.push("--no-context-files");

  if (paths.sessionDir) args.push("--session-dir", paths.sessionDir);
  if (sessionFile) args.push("--session", sessionFile);
  else args.push("--continue");
  return args;
}

/** Environment the pi extension reads to know which agent it serves. */
export function agentEnv(profile: AgentProfile, paths: AgentPaths, group?: { id: string; name: string }) {
  return {
    ANYWHERE_AGENT_ID: profile.id,
    // A member instance's terminal says which group it works for.
    ANYWHERE_AGENT_NAME: group ? `${profile.name} · ${group.name}` : profile.name,
    ANYWHERE_AGENT_SETTINGS: paths.settingsFile,
    ANYWHERE_AGENT_DESKTOP: desktopMode(profile),
    ...(group ? { ANYWHERE_GROUP_ID: group.id } : {}),
  };
}

/**
 * The directory pi (and Igor) keep a working directory's sessions in when the
 * agent has no session directory of its own (the default agent).
 */
export function defaultSessionDir(agentDir: string, cwd: string): string {
  const resolved = path.resolve(cwd);
  const safe = `--${resolved.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return path.join(path.resolve(agentDir), "sessions", safe);
}

export interface IgorLaunch {
  profile: AgentProfile;
  paths: AgentPaths;
  stateDir: string;
  /** Igor's directory (the former pi directory: auth.json, models.json, settings.json, AGENTS.md, skills/, mcp.json). */
  igorDir: string;
  skillsDir: string;
  /** The working directory (the primary workspace). */
  cwd: string;
  workspaces: LaunchWorkspace[];
  /** Shell commands can run in bubblewrap here. */
  sandbox: boolean;
  /** The X display number, when the agent has a desktop. */
  display?: number;
  group?: { id: string; name: string };
  /** Reopen this session (after a restart); otherwise continue the latest one. */
  sessionFile?: string;
  gateway: { socket: string; token: string };
  terminalRunner: string;
}

/** An agent profile as Igor's configuration (sent with `init`); the counterpart of buildPiArgs. */
export function buildIgorConfig(launch: IgorLaunch): IgorConfig {
  const { profile, paths } = launch;
  const boundary = profile.boundary ?? "off";
  const sandboxBase = path.dirname(paths.instructionsFile);
  const skills = [...new Set(profile.skills ?? [])];
  for (const name of skills) {
    if (!isSkillName(name)) throw new Error(`Invalid skill name "${name}".`);
  }
  if (profile.thinking && !THINKING_LEVELS.includes(profile.thinking)) throw new Error(`Invalid thinking level "${profile.thinking}".`);
  const displayName = launch.group ? `${profile.name} · ${launch.group.name}` : profile.name;
  const instructions = instructionsText(profile);
  return {
    protocol: 1,
    agent: { id: profile.id, name: displayName, ...(launch.group ? { groupId: launch.group.id } : {}) },
    gateway: launch.gateway,
    paths: {
      stateDir: launch.stateDir,
      igorDir: launch.igorDir,
      sessionDir: paths.sessionDir ?? defaultSessionDir(launch.igorDir, launch.cwd),
      settingsFile: paths.settingsFile,
      terminalDir: paths.terminalDir,
      terminalRunner: launch.terminalRunner,
      tmuxSocket: paths.tmuxSocket,
      tmp: path.join(sandboxBase, "tmp"),
      home: path.join(sandboxBase, "home"),
    },
    session: launch.sessionFile ? { mode: "open", file: launch.sessionFile } : { mode: "continue" },
    cwd: launch.cwd,
    workspaces: launch.workspaces,
    boundary: { mode: boundary, allowedApps: profile.allowedApps ?? [], sandbox: boundary !== "off" && launch.sandbox },
    desktop: {
      mode: desktopMode(profile),
      ...(launch.display === undefined ? {} : { display: `:${launch.display}` }),
      terminalTitle: terminalTitle(profile.id, displayName),
    },
    ...(profile.thinking ? { thinking: profile.thinking } : {}),
    ...(instructions ? { instructions: { mode: profile.instructions!.mode, text: instructions } } : {}),
    ...(profile.tools ? { tools: profile.tools } : {}),
    skills: { dirs: skills.map((name) => path.join(launch.skillsDir, name)), installed: profile.installedSkills !== false },
    contextFiles: profile.contextFiles !== false,
    mcp: profile.mcp?.servers ? { servers: profile.mcp.servers } : {},
    limits: profile.limits?.maxTurnsPerRun ? { maxTurnsPerRun: profile.limits.maxTurnsPerRun } : {},
  };
}
