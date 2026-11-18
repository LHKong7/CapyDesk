/**
 * Agent profiles on disk (server-only). Each profile is stored under the
 * `profile` key of its agent's settings file, next to the approval mode and
 * model that lib/agent/settings.ts manages:
 *
 *   <stateDir>/agent.json              the default agent ("main")
 *   <stateDir>/agents/<id>/agent.json  every other agent
 */
import fs from "node:fs";
import path from "node:path";

import {
  DEFAULT_AGENT_ID,
  defaultAgentProfile,
  isAgentId,
  normalizeProfile,
  type AgentProfile,
} from "./agent-config";
import { agentDir, agentPaths } from "./profile";

type Json = Record<string, unknown>;

function readJson(file: string): Json | null {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : null;
  } catch {
    return null;
  }
}

/** The stored profile, or null when there is none (the default agent always has one). */
export function readProfile(stateDir: string, id: string, log: (message: string) => void = () => {}): AgentProfile | null {
  const stored = readJson(agentPaths(stateDir, id).settingsFile)?.profile;
  if (stored === undefined) return id === DEFAULT_AGENT_ID ? defaultAgentProfile() : null;
  try {
    return normalizeProfile(stored, id);
  } catch (error) {
    log(`ignoring invalid profile of agent ${id}: ${(error as Error).message}`);
    return id === DEFAULT_AGENT_ID ? defaultAgentProfile() : null;
  }
}

/** The default agent first, then the others in creation order. */
export function listProfiles(stateDir: string, log?: (message: string) => void): AgentProfile[] {
  const profiles = [readProfile(stateDir, DEFAULT_AGENT_ID, log)!];
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(path.join(stateDir, "agents"));
  } catch {
    /* no other agents yet */
  }
  const others = entries
    .filter((id) => id !== DEFAULT_AGENT_ID && isAgentId(id))
    .map((id) => readProfile(stateDir, id, log))
    .filter((profile): profile is AgentProfile => profile !== null)
    .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || a.id.localeCompare(b.id));
  return [...profiles, ...others];
}

/** Write a profile into its agent's settings file, keeping the other fields there. */
export function saveProfile(stateDir: string, profile: AgentProfile, initial?: Json): void {
  const file = agentPaths(stateDir, profile.id).settingsFile;
  const next = { ...initial, ...readJson(file), profile };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(next, null, 2));
  fs.renameSync(`${file}.tmp`, file);
}

/** Move a deleted agent's files (settings, sessions, terminal) to `<stateDir>/trash/`. */
export function trashAgentFiles(stateDir: string, id: string): string | null {
  if (id === DEFAULT_AGENT_ID) throw new Error("默认 agent 不能删除。");
  const source = agentDir(stateDir, id);
  if (!fs.existsSync(source)) return null;
  const trash = path.join(stateDir, "trash");
  fs.mkdirSync(trash, { recursive: true, mode: 0o700 });
  const target = path.join(trash, `${id}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  fs.renameSync(source, target);
  return target;
}
