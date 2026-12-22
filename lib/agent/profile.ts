/**
 * How an agent profile becomes a CapySpark process: per-agent file locations and
 * CapySpark's configuration (sent with `init`).
 *
 * Imported by the server (lib/agent/bridge.ts, the registry) and by CapySpark, so
 * it must stay free of Next/React imports. The profile type and its
 * validation live in the client-safe agent-config.ts.
 *
 * The default agent ("main") keeps every location CapyDesk used before
 * multiple agents existed, so existing state needs no migration.
 */
import path from "node:path";

import type { CapySparkConfig } from "./capyspark-protocol";
import type { LaunchWorkspace } from "../workspace/workspace-config";
import type { LaunchKnowledge } from "../knowledge/knowledge-config";
import { isTaskId, parseTaskInstanceId, taskInstanceId } from "../tasks/task-config";

import {
  allowsSudoTool,
  browserMode,
  DEFAULT_AGENT_ID,
  desktopMode,
  isAgentId,
  isSkillName,
  isSubIndex,
  MAX_SUB_INDEX,
  tabInstanceId,
  THINKING_LEVELS,
  type AgentProfile,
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

export interface AgentPaths {
  id: string;
  /** Approval mode, model and profile; CapySpark's permission module rereads the approval mode on every tool call. */
  settingsFile: string;
  /** The agent's session directory; undefined: the default agent's, in the CapySpark directory (pi's layout). */
  sessionDir?: string;
  /** Its directory holds the agent's sandbox tmp/ and home/ (and its browser profile). */
  instructionsFile: string;
  /** The sandbox home, when not next to instructionsFile (a tab shares its agent's). */
  sandboxHome?: string;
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
      tmuxSocket: "capydesk-agent",
    };
  }
  return {
    id,
    settingsFile: path.join(root, "agent.json"),
    sessionDir: path.join(root, "sessions"),
    instructionsFile: path.join(root, "instructions.md"),
    terminalDir: path.join(root, "agent-terminal"),
    tmuxSocket: `capydesk-agent-${id}`,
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
    tmuxSocket: `capydesk-agent-${id}`,
  };
}

/**
 * A scheduled task's working identity (a task instance, `s-<task id>`;
 * lib/tasks/): its own sessions, instructions file and Agent Terminal under
 * the task, but the agent's settings file, so approval mode and model stay
 * the agent's.
 */
export function taskPaths(stateDir: string, taskId: string, agentId: string, board = false): AgentPaths {
  if (!isAgentId(agentId) || !isTaskId(taskId)) throw new Error("Invalid task instance.");
  const root = path.join(stateDir, "tasks", taskId, board ? "board-instance" : "instance");
  const id = taskInstanceId(taskId, board);
  return {
    id,
    settingsFile: agentPaths(stateDir, agentId).settingsFile,
    sessionDir: path.join(root, "sessions"),
    instructionsFile: path.join(root, "instructions.md"),
    terminalDir: path.join(root, "agent-terminal"),
    tmuxSocket: `capydesk-agent-${id}`,
  };
}

/**
 * One of an agent's extra chat tabs (a session instance, `c-<n>-<agent id>`;
 * docs/multi-session-memory-design.md): the agent's settings file and session
 * directory (every tab shows the same conversations) and its sandbox home,
 * but its own Agent Terminal, sandbox tmp/ and browser profile under
 * `agents/<id>/tabs/<n>/`.
 *
 * A sub-session (n 9–39) keeps its conversations apart, in the `subsessions/`
 * folder of the agent's session directory (`agentSessionDir`: where the
 * agent's own tab keeps them), so they never show in the conversation list
 * nor get continued by a tab.
 */
export function tabPaths(stateDir: string, agentId: string, index: number, agentSessionDir?: string): AgentPaths {
  if (!isAgentId(agentId) || !Number.isInteger(index) || index < 1 || index > MAX_SUB_INDEX) throw new Error("Invalid session instance.");
  const sub = isSubIndex(index);
  if (sub && !agentSessionDir) throw new Error("A sub-session needs its agent's session directory.");
  const agent = agentPaths(stateDir, agentId);
  const root = path.join(agentDir(stateDir, agentId), "tabs", String(index));
  const id = tabInstanceId(agentId, index);
  return {
    id,
    settingsFile: agent.settingsFile,
    sessionDir: sub ? subSessionDir(agentSessionDir!) : agent.sessionDir,
    instructionsFile: path.join(root, "instructions.md"),
    sandboxHome: path.join(path.dirname(agent.instructionsFile), "home"),
    terminalDir: path.join(root, "agent-terminal"),
    tmuxSocket: `capydesk-agent-${id}`,
  };
}

/** Where an agent's sub-sessions keep their conversations: a folder in its session directory. */
export function subSessionDir(agentSessionDir: string): string {
  return path.join(agentSessionDir, "subsessions");
}

/** The id of an agent's test instance (lib/agent/agent-test.ts); never a stored agent's id. */
export function testInstanceId(agentId: string): string {
  return `t-${agentId}`;
}

/**
 * Where an agent test runs (`<stateDir>/agents/<id>/test/`, removed after
 * the test): its own settings file (approval mode and model of the test, not
 * the agent's), sessions, scratch workspace, sandbox directories and Agent
 * Terminal, so testing never touches the agent's conversations or files.
 */
export function testPaths(stateDir: string, agentId: string): AgentPaths & { root: string; workspace: string } {
  const root = path.join(agentDir(stateDir, agentId), "test");
  return {
    id: testInstanceId(agentId),
    root,
    workspace: path.join(root, "workspace"),
    settingsFile: path.join(root, "agent.json"),
    sessionDir: path.join(root, "sessions"),
    instructionsFile: path.join(root, "instructions.md"),
    terminalDir: path.join(root, "agent-terminal"),
    tmuxSocket: `capydesk-agent-${testInstanceId(agentId)}`,
  };
}

/**
 * Where an agent's dreams run their tidying (`<stateDir>/agents/<id>/dream/`,
 * docs/multi-session-memory-design.md, part 5): the dream instance's own
 * settings file (the dream's model), its runs' sessions (the latest kept),
 * an empty working directory and the sandbox's tmp/ and home/.
 */
export function dreamPaths(stateDir: string, agentId: string): AgentPaths & { root: string; work: string } {
  const root = path.join(agentDir(stateDir, agentId), "dream");
  const id = `d-${agentId}`;
  return {
    id,
    root,
    work: path.join(root, "work"),
    settingsFile: path.join(root, "agent.json"),
    sessionDir: path.join(root, "sessions"),
    instructionsFile: path.join(root, "instructions.md"),
    terminalDir: path.join(root, "agent-terminal"),
    tmuxSocket: `capydesk-agent-${id}`,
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

/** The skill that teaches browser-harness (`bh`), given to agents with `browser: harness`. */
export const BROWSER_HARNESS_SKILL = "browser-harness";

/** CapyDesk's own skills, shipped with its code: capyspark/skills/ (the server runs from the repository). */
export function builtinSkillsDir(codeDir = process.cwd()): string {
  return path.join(codeDir, "capyspark", "skills");
}

export function terminalTitle(id: string, name?: string): string {
  if (id === DEFAULT_AGENT_ID) return DEFAULT_TERMINAL_TITLE;
  // The title is printed into the terminal; never pass control characters (escape sequences) through.
  const label = [...(name ?? "")].filter((char) => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127).join("").trim();
  return `${DEFAULT_TERMINAL_TITLE} · ${label.slice(0, 40) || id}`;
}

/** The profile's instructions, or null when none are set. */
export function instructionsText(profile: AgentProfile): string | null {
  const text = profile.instructions?.text.trim();
  return text ? text : null;
}

/**
 * The directory a working directory's sessions are kept in when the agent has
 * no session directory of its own (the default agent): pi's layout, so the
 * sessions pi wrote continue.
 */
export function defaultSessionDir(agentDir: string, cwd: string): string {
  const resolved = path.resolve(cwd);
  const safe = `--${resolved.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return path.join(path.resolve(agentDir), "sessions", safe);
}

export interface CapySparkLaunch {
  profile: AgentProfile;
  paths: AgentPaths;
  stateDir: string;
  /** CapySpark's directory: auth.json, models.json, settings.json, AGENTS.md, skills/, mcp.json, sessions/. */
  capySparkDir: string;
  skillsDir: string;
  /** The working directory (the primary workspace). */
  cwd: string;
  workspaces: LaunchWorkspace[];
  /** The mounted knowledge bases that exist. */
  knowledge?: LaunchKnowledge[];
  /** Shell commands can run in bubblewrap here. */
  sandbox: boolean;
  /** The X display number, when the agent has a desktop. */
  display?: number;
  group?: { id: string; name: string };
  /** Reopen this session (after a restart); otherwise continue the latest one (or start one, `newSession`). */
  sessionFile?: string;
  /** Without `sessionFile`: begin a new session rather than continue the latest (a new tab). */
  newSession?: boolean;
  gateway: { socket: string; token: string };
  terminalRunner: string;
  /** CapyDesk's own skills (builtinSkillsDir()); the default when omitted. */
  builtinSkillsDir?: string;
  /** An agent test's process: it also offers the scripted test model. */
  selfTest?: boolean;
  /** The agent has other chat tabs open (capyspark/modules/sessions.ts). */
  parallelSessions?: boolean;
  /** A dream's tidying run (lib/memory/dream.ts): the memory tools in dream mode, at most `changes` changes. */
  dream?: { changes: number };
  /** A sub-session (docs/multi-session-memory-design.md, part 6): the chat that started it, and its task's title. */
  subSession?: { parent: string; parentLabel: string; title: string };
}

/** An agent profile as CapySpark's configuration (sent with `init`). */
export function buildCapySparkConfig(launch: CapySparkLaunch): CapySparkConfig {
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
  const harness = browserMode(profile) === "harness";
  const sudo = profile.sudo === true && allowsSudoTool(profile.tools)
    && !launch.group && !launch.selfTest && !parseTaskInstanceId(profile.id);
  const skillDirs = skills.map((name) => path.join(launch.skillsDir, name));
  // Memory: read and written in chats (and a test's throwaway memory); only read in groups and scheduled tasks.
  const task = parseTaskInstanceId(profile.id) !== null;
  // A sub-session reads the agent's memory; the chat that started it writes it.
  const memory = launch.dream ? { writable: true, dream: { changes: launch.dream.changes } }
    : profile.memory?.enabled !== true || (launch.group && profile.memory.inGroups === false) ? undefined
    : { writable: !launch.group && !task && !launch.subSession };
  // Sub-sessions: only in the agent's own chats, and one level deep.
  const subSessions = profile.subSessions === true && !launch.group && !task && !launch.selfTest && !launch.dream && !launch.subSession;
  // The user profile: the agent's access (members, tasks and tabs follow it); an agent test sees only the basics.
  const access = profile.userProfile ?? "full";
  const userProfile = access === "off" ? undefined : launch.selfTest ? "basic" : access;
  if (harness) skillDirs.push(path.join(launch.builtinSkillsDir ?? builtinSkillsDir(), BROWSER_HARNESS_SKILL));
  return {
    protocol: 1,
    agent: { id: profile.id, name: displayName, ...(launch.group ? { groupId: launch.group.id } : {}) },
    gateway: launch.gateway,
    paths: {
      stateDir: launch.stateDir,
      capySparkDir: launch.capySparkDir,
      sessionDir: paths.sessionDir ?? defaultSessionDir(launch.capySparkDir, launch.cwd),
      settingsFile: paths.settingsFile,
      terminalDir: paths.terminalDir,
      terminalRunner: launch.terminalRunner,
      tmuxSocket: paths.tmuxSocket,
      tmp: path.join(sandboxBase, "tmp"),
      home: paths.sandboxHome ?? path.join(sandboxBase, "home"),
    },
    session: launch.sessionFile ? { mode: "open", file: launch.sessionFile } : { mode: launch.newSession ? "new" : "continue" },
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
    ...(sudo ? { sudo: true } : {}),
    skills: { dirs: skillDirs, installed: profile.installedSkills !== false },
    contextFiles: profile.contextFiles !== false,
    mcp: profile.mcp?.servers ? { servers: profile.mcp.servers } : {},
    ...(launch.knowledge?.length ? { knowledge: launch.knowledge } : {}),
    ...(harness ? { browser: { mode: "harness" as const } } : {}),
    limits: profile.limits?.maxTurnsPerRun ? { maxTurnsPerRun: profile.limits.maxTurnsPerRun } : {},
    ...(launch.selfTest ? { selfTest: true } : {}),
    ...(launch.parallelSessions ? { parallelSessions: true } : {}),
    ...(memory ? { memory } : {}),
    ...(userProfile ? { userProfile } : {}),
    ...(subSessions ? { subSessions: true } : {}),
    ...(launch.subSession ? { subSession: launch.subSession } : {}),
  };
}
