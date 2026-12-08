/**
 * When Linux runs out of memory, its OOM killer stops the process with the
 * highest score, which grows with memory use plus `oom_score_adj`. A CapySpark
 * process raises its own adjustment as it starts, and every process it starts
 * inherits it: the Agent Terminal's tmux server and commands, the agent's
 * browser, MCP servers, programs opened on the desktop. So an agent's work is
 * stopped before the web server, the model gateway or the desktop, which keep
 * their default of 0. A stopped CapySpark process is reported to the chat; the
 * conversation goes on with the next message.
 */
import fs from "node:fs";

/** Out of -1000…1000. Raising one's own needs no privilege; lowering it would. */
export const AGENT_OOM_SCORE_ADJ = 500;

/** Raise this process's OOM score adjustment (Linux; elsewhere, or if refused, nothing). Returns whether it was set. */
export function preferOomKill(value = AGENT_OOM_SCORE_ADJ, file = "/proc/self/oom_score_adj", platform = process.platform): boolean {
  if (platform !== "linux") return false;
  try {
    // Never lower a higher value set by whoever started this process.
    const current = Number(fs.readFileSync(file, "utf8").trim());
    if (Number.isFinite(current) && current >= value) return true;
    fs.writeFileSync(file, String(value));
    return true;
  } catch {
    return false;
  }
}
