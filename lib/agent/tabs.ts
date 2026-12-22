/**
 * An agent's open chat tabs (parallel sessions; docs/multi-session-memory-design.md):
 * `agents/<id>/tabs.json` records which session each tab has open, so that
 * after a server restart every tab reopens its own conversation instead of
 * all of them continuing the newest file of the shared session directory.
 *
 * The file exists only while the agent has more than its own tab; the
 * registry rewrites it whenever a tab opens, closes or switches session.
 * Server-only.
 */
import fs from "node:fs";
import path from "node:path";

import { parseTabInstanceId } from "./agent-config";
import { agentDir } from "./profile";

export interface TabRecord {
  /** The agent's id (its own tab) or a session instance's (`c-<n>-<agent id>`). */
  instance: string;
  /** The session file the tab has open, once it has one. */
  file?: string;
  openedAt: number;
}

export function tabsFile(stateDir: string, agentId: string): string {
  return path.join(agentDir(stateDir, agentId), "tabs.json");
}

/** The recorded tabs (the agent's own first), skipping anything that isn't one of this agent's. */
export function readTabs(stateDir: string, agentId: string): TabRecord[] {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(tabsFile(stateDir, agentId), "utf8"));
  } catch {
    return [];
  }
  const tabs = (raw as { tabs?: unknown } | null)?.tabs;
  if (!Array.isArray(tabs)) return [];
  const seen = new Set<string>();
  const records: TabRecord[] = [];
  for (const item of tabs) {
    if (!item || typeof item !== "object") continue;
    const { instance, file, openedAt } = item as Record<string, unknown>;
    if (typeof instance !== "string" || seen.has(instance)) continue;
    if (instance !== agentId && parseTabInstanceId(instance)?.agentId !== agentId) continue;
    seen.add(instance);
    records.push({
      instance,
      ...(typeof file === "string" && file.endsWith(".jsonl") && path.isAbsolute(file) ? { file } : {}),
      openedAt: typeof openedAt === "number" && Number.isFinite(openedAt) ? openedAt : 0,
    });
  }
  return records.sort((a, b) => order(a.instance, agentId) - order(b.instance, agentId));
}

function order(instance: string, agentId: string): number {
  return instance === agentId ? 0 : parseTabInstanceId(instance)?.index ?? 99;
}

/** Record the tabs; with only the agent's own tab left, the file is removed. */
export function writeTabs(stateDir: string, agentId: string, tabs: TabRecord[]) {
  const file = tabsFile(stateDir, agentId);
  if (!tabs.some((tab) => tab.instance !== agentId)) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify({ tabs }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
}

/**
 * The newest session file in `dir` that no other tab has open (by
 * modification time, as CapySpark's `continue` picks), or null.
 */
export function newestFreeSession(dir: string, taken: Set<string>): string | null {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
  } catch {
    return null;
  }
  const files = names
    .map((name) => path.join(dir, name))
    .filter((file) => !taken.has(path.resolve(file)))
    .map((file) => ({ file, mtime: fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? -1 }))
    .filter((entry) => entry.mtime >= 0)
    .sort((a, b) => b.mtime - a.mtime);
  return files[0]?.file ?? null;
}
