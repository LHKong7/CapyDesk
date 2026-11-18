/**
 * Agent profiles and how they become a pi process: per-agent file locations
 * and the pi command-line arguments.
 *
 * Imported by both the server (lib/agent/bridge.ts) and the pi extension
 * (agent/extension.ts), so it must stay free of Next/React imports.
 *
 * The default agent ("main") keeps every location anywhere used before
 * multiple agents existed, so existing state needs no migration.
 */
import path from "node:path";

export const DEFAULT_AGENT_ID = "main";

/** The title the Agent Terminal window has always had for the default agent. */
export const DEFAULT_TERMINAL_TITLE = "Agent Terminal";

/** Lowercase letters, digits and inner hyphens; also used as a directory and tmux socket name. */
const AGENT_ID = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
/** Agent Skills names: lowercase letters and digits, single inner hyphens, at most 64 characters. */
const SKILL_NAME = /^(?=.{1,64}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

/** Tools registered by anywhere's pi extension (agent/tools.ts). */
export const DESKTOP_TOOLS = [
  "screenshot", "click", "type_text", "press_keys", "scroll", "drag", "move_mouse", "open_app", "wait",
] as const;

/**
 * Which tools an agent gets. `full` passes no `--tools` flag: pi's default
 * tools plus every extension tool, which is what the default agent has always had.
 */
export type ToolSelection =
  | { preset: "full" | "terminal" | "readonly" }
  | { custom: string[] };

const TOOL_PRESETS: Record<"terminal" | "readonly", string[]> = {
  terminal: ["read", "bash", "edit", "write"],
  readonly: ["read", "grep", "find", "ls", "screenshot"],
};

/** How an agent is configured. Omitted fields keep the default agent's current behavior. */
export interface AgentProfile {
  id: string;
  name: string;
  /** Text added to (`append`) or replacing pi's base instructions (`replace`). */
  instructions?: { mode: "append" | "replace"; text: string };
  thinking?: ThinkingLevel;
  tools?: ToolSelection;
  /** Skill names from the skill library (`<stateDir>/skills/<name>`). */
  skills?: string[];
  /** Also load skills pi discovers on its own (its agent directory, ~/.agents/skills, …). Default true. */
  installedSkills?: boolean;
  /** Load AGENTS.md / CLAUDE.md from the working directory. Default true. */
  contextFiles?: boolean;
  /** Working directory; defaults to ANYWHERE_AGENT_CWD or the home directory. */
  cwd?: string;
}

export interface AgentPaths {
  id: string;
  /** Approval mode and model, read by the extension on every tool call (ANYWHERE_AGENT_SETTINGS). */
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

export function isAgentId(id: string): boolean {
  return AGENT_ID.test(id);
}

export function isSkillName(name: string): boolean {
  return SKILL_NAME.test(name);
}

export function defaultAgentProfile(): AgentProfile {
  return { id: DEFAULT_AGENT_ID, name: "默认" };
}

export function agentPaths(stateDir: string, id: string = DEFAULT_AGENT_ID): AgentPaths {
  if (!isAgentId(id)) throw new Error(`Invalid agent id "${id}".`);
  // Files that only exist since multiple agents go under agents/<id>/, main included.
  const root = path.join(stateDir, "agents", id);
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
  if ("custom" in tools) {
    const names = [...new Set(tools.custom.map((name) => name.trim()).filter(Boolean))];
    // An empty allowlist would be read as "no flag"; never hand pi an empty --tools.
    if (!names.length) throw new Error("Select at least one tool.");
    for (const name of names) {
      if (!/^[A-Za-z0-9_.:*-]+$/.test(name) || name.startsWith("+") || name.startsWith("-")) {
        throw new Error(`Invalid tool name "${name}".`);
      }
    }
    return names;
  }
  return tools.preset === "full" ? null : TOOL_PRESETS[tools.preset];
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
