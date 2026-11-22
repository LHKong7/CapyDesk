/**
 * Agent Terminals from when the project was called anywhere: their tmux
 * servers (sockets `anywhere-agent` and `anywhere-agent-<id>`) outlive the
 * server, and CapyDesk's terminals use new sockets (`capydesk-agent…`), so
 * nothing would use or close the old ones; their windows would stay on the
 * desktop. The server closes them when it starts. Server-only.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const LEGACY_SOCKET = /^anywhere-agent(?:-[a-z0-9-]+)?$/;

/** Close the old Agent Terminals' tmux servers; returns their socket names. */
export function stopLegacyTerminals(): string[] {
  const uid = process.getuid?.();
  if (uid === undefined) return [];
  // Where tmux keeps its sockets: $TMUX_TMPDIR, else /tmp, in tmux-<uid>.
  const dir = path.join(process.env.TMUX_TMPDIR || "/tmp", `tmux-${uid}`);
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((name) => LEGACY_SOCKET.test(name));
  } catch {
    return [];
  }
  for (const name of names) execFile("tmux", ["-L", name, "kill-server"], () => {});
  return names;
}
