/**
 * Test-only pi extension for scripts/verify-pi-team.ts: the minimum of what
 * the Agent Team design asks of pi, so a pi upgrade can be re-checked.
 *
 * - `/verify-sync`: asks the host over an extension dialog (like the shared
 *   desktop channel) what to deliver, then delivers it with pi.sendMessage.
 * - tool_call: records the path arguments of file tools and blocks writes
 *   to paths containing "blocked".
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const VERIFY_TITLE_PREFIX = "verify-sync:";

export default function verify(pi: ExtensionAPI) {
  pi.registerCommand("verify-sync", {
    description: "Deliver a message the host hands over",
    handler: async (args, ctx) => {
      const raw = await ctx.ui.input(`${VERIFY_TITLE_PREFIX}${JSON.stringify({ args })}`);
      if (!raw) return;
      const { content, options } = JSON.parse(raw) as { content: string; options: Record<string, unknown> };
      pi.sendMessage({ customType: "anywhere-group", content, display: true, details: { verify: true } }, options as never);
    },
  });

  pi.on("tool_call", (event) => {
    const input = event.input as Record<string, unknown>;
    if (["read", "write", "edit", "grep", "find", "ls"].includes(event.toolName)) {
      pi.appendEntry("verify-tool-call", { toolName: event.toolName, path: input.path ?? null });
    }
    if (event.toolName === "write" && String(input.path).includes("blocked")) {
      return { block: true, reason: "verify: writing here is not allowed" };
    }
  });
}
