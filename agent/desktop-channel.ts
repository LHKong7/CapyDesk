/**
 * The extension's requests about the shared desktop (see lib/desktop/lease.ts):
 * wait for this agent's turn before acting, report screenshots and launched
 * apps. They go over the server channel (agent/server-channel.ts).
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { DesktopReply, DesktopRequest } from "../lib/agent/approval-shared";
import { askServer } from "./server-channel";

export function askDesktop(
  ctx: ExtensionContext | undefined,
  request: DesktopRequest,
  signal?: AbortSignal,
): Promise<DesktopReply> {
  // Without a host that answers, there is nobody to share with.
  return askServer<DesktopReply>(ctx, request, { ok: true }, signal);
}

/**
 * Wait for this agent's turn on the desktop. Throws (a tool error the model
 * reads) when someone else used the desktop since the agent's last screenshot.
 */
export async function takeDesktopTurn(ctx: ExtensionContext | undefined, tool: string, signal?: AbortSignal) {
  const reply = await askDesktop(ctx, { op: "acquire", tool }, signal);
  if (reply.ok && reply.stale) {
    throw new Error(
      `The desktop was used by ${reply.by} since your last screenshot, so this ${tool} did not run. ` +
        "Take a screenshot first and decide again from what you see.",
    );
  }
}

/** Report a screenshot, so the agent's next action counts as based on the current screen. */
export async function reportScreenshot(ctx: ExtensionContext | undefined) {
  await askDesktop(ctx, { op: "saw" }).catch(() => {});
}
