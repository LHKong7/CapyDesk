/**
 * Persistent agent settings (server-only). Stored next to the desktop state
 * in `.anywhere/`, so every project keeps its own agent configuration.
 */
import fs from "node:fs";
import path from "node:path";

import { resolveStateDir } from "../desktop/config";
import { APPROVAL_MODES, type ApprovalMode } from "./protocol";

export interface AgentSettings {
  approvalMode: ApprovalMode;
  /** Last model picked in the UI, e.g. { provider: "anthropic", id: "claude-sonnet-5-5" }. */
  model?: { provider: string; id: string };
}

const DEFAULTS: AgentSettings = { approvalMode: "user" };

export function agentSettingsPath(stateDir = resolveStateDir()): string {
  return path.join(stateDir, "agent.json");
}

/** pi's config directory (auth.json, models.json, sessions). Project-local by default. */
export function piAgentDir(stateDir = resolveStateDir()): string {
  return path.resolve(
    /*turbopackIgnore: true*/ process.env.ANYWHERE_PI_AGENT_DIR ?? path.join(stateDir, "pi"),
  );
}

export function readAgentSettings(stateDir = resolveStateDir()): AgentSettings {
  try {
    const raw = JSON.parse(fs.readFileSync(agentSettingsPath(stateDir), "utf8"));
    return {
      approvalMode: APPROVAL_MODES.includes(raw.approvalMode) ? raw.approvalMode : DEFAULTS.approvalMode,
      model:
        typeof raw.model?.provider === "string" && typeof raw.model?.id === "string"
          ? { provider: raw.model.provider, id: raw.model.id }
          : undefined,
    };
  } catch {
    return { ...DEFAULTS };
  }
}

export function writeAgentSettings(
  patch: Partial<AgentSettings>,
  stateDir = resolveStateDir(),
): AgentSettings {
  const next = { ...readAgentSettings(stateDir), ...patch };
  fs.mkdirSync(stateDir, { recursive: true });
  const file = agentSettingsPath(stateDir);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(next, null, 2));
  fs.renameSync(`${file}.tmp`, file);
  return next;
}

const PROVIDER_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * Store an API key in pi's auth.json (mode 0600). pi reads it on startup, so
 * the bridge restarts pi afterwards.
 */
export function saveApiKey(provider: string, key: string, stateDir = resolveStateDir()) {
  if (!PROVIDER_ID.test(provider)) throw new Error(`Invalid provider "${provider}".`);
  const trimmed = key.trim();
  if (!trimmed) throw new Error("The API key is empty.");
  // A leading "!" makes pi execute the value as a shell command; never allow that from the web.
  if (trimmed.startsWith("!")) throw new Error("API keys must not start with '!'.");

  const dir = piAgentDir(stateDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, "auth.json");
  let auth: Record<string, unknown> = {};
  try {
    auth = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    /* new file */
  }
  auth[provider] = { type: "api_key", key: trimmed };
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(auth, null, 2), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}
