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
import path from "node:path";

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

/** Tools registered by anywhere's pi extension (agent/tools.ts). */
export const DESKTOP_TOOLS = [
  "screenshot", "click", "type_text", "press_keys", "scroll", "drag", "move_mouse", "open_app", "wait",
] as const;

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

/** `<stateDir>/agents/<id>`: everything of one agent except the default agent's original files. */
export function agentDir(stateDir: string, id: string): string {
  if (!isAgentId(id)) throw new Error(`Invalid agent id "${id}".`);
  return path.join(stateDir, "agents", id);
}

export function skillsDir(stateDir: string): string {
  return path.join(stateDir, "skills");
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
export function agentEnv(profile: AgentProfile, paths: AgentPaths) {
  return {
    ANYWHERE_AGENT_ID: profile.id,
    ANYWHERE_AGENT_NAME: profile.name,
    ANYWHERE_AGENT_SETTINGS: paths.settingsFile,
    ANYWHERE_AGENT_DESKTOP: desktopMode(profile),
  };
}
