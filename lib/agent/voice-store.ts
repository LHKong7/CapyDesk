/**
 * The voice input settings (lib/agent/voice.ts) on disk: `<stateDir>/voice.json`,
 * one for the machine. Server-only.
 */
import fs from "node:fs";
import path from "node:path";

import { DEFAULT_VOICE, normalizeVoiceSettings, type VoiceSettings } from "./voice";

export function voiceSettingsPath(stateDir: string): string {
  return path.join(stateDir, "voice.json");
}

/** The saved settings, or the defaults (also when the file is damaged). */
export function readVoiceSettings(stateDir: string): VoiceSettings {
  try {
    return normalizeVoiceSettings(JSON.parse(fs.readFileSync(voiceSettingsPath(stateDir), "utf8")));
  } catch {
    return { ...DEFAULT_VOICE };
  }
}

export function writeVoiceSettings(stateDir: string, input: unknown): VoiceSettings {
  const settings = normalizeVoiceSettings(input);
  fs.mkdirSync(stateDir, { recursive: true });
  const file = voiceSettingsPath(stateDir);
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
  return settings;
}
