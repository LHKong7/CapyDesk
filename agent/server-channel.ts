/**
 * The extension's line to the anywhere server: requests travel as extension
 * dialogs whose title starts with SERVER_TITLE_PREFIX, like approvals do; the
 * server answers them itself and the user never sees them. The pi process that
 * asks identifies the agent.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { SERVER_TITLE_PREFIX, type ServerRequest } from "../lib/agent/approval-shared";

/** Ask the server; `fallback` when no server answers (e.g. pi run by hand) or the answer is unreadable. */
export async function askServer<T>(
  ctx: ExtensionContext | undefined,
  request: ServerRequest,
  fallback: T,
  signal?: AbortSignal,
): Promise<T> {
  if (!ctx?.hasUI || ctx.mode !== "rpc") return fallback;
  const raw = await ctx.ui.input(`${SERVER_TITLE_PREFIX}${JSON.stringify(request)}`, undefined, signal ? { signal } : undefined);
  if (signal?.aborted) throw new Error("aborted");
  if (raw === undefined) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
