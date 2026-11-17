/**
 * anywhere's pi extension, loaded with `pi --mode rpc -e agent/extension.ts`
 * by the agent bridge (lib/agent/bridge.ts).
 *
 * It turns pi into a general-purpose agent for the virtual desktop. The
 * bridge starts pi with DISPLAY pointing at that desktop, so anything the
 * agent launches shows up on the screen the user is watching.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const DESKTOP_GUIDE = `You are a general-purpose assistant operating an Ubuntu computer with a graphical desktop (Xfce, DISPLAY=${process.env.DISPLAY ?? ":99"}).
The user watches this desktop live in their browser while chatting with you, so they can see everything you do there.
Use the shell for tasks that are easiest from a terminal.
Keep the user informed with short progress updates.`;

export default function anywhere(pi: ExtensionAPI) {
  pi.on("before_agent_start", (event) => {
    event.systemPromptOptions.sections.anywhere_desktop = DESKTOP_GUIDE;
  });
}
