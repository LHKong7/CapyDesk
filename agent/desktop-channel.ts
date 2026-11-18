/**
 * The extension's line to the anywhere server about the shared desktop
 * (see lib/desktop/lease.ts): wait for this agent's turn before acting,
 * report screenshots and launched apps.
 *
 * Requests travel as extension dialogs whose title starts with
 * DESKTOP_TITLE_PREFIX, like approvals do; the server answers them itself
 * and the user never sees them. The pi process that asks identifies the agent.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { DESKTOP_TITLE_PREFIX, type DesktopReply, type DesktopRequest } from "../lib/agent/approval-shared";

export async function askDesktop(
  ctx: ExtensionContext | undefined,
  request: DesktopRequest,
  signal?: AbortSignal,
): Promise<DesktopReply> {
  // Without a host that answers (e.g. pi run by hand), there is nobody to share with.
  if (!ctx?.hasUI || ctx.mode !== "rpc") return { ok: true };
  const raw = await ctx.ui.input(`${DESKTOP_TITLE_PREFIX}${JSON.stringify(request)}`, undefined, signal ? { signal } : undefined);
  if (signal?.aborted) throw new Error("aborted");
  if (raw === undefined) return { ok: true };
  try {
    return JSON.parse(raw) as DesktopReply;
  } catch {
    return { ok: true };
  }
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
