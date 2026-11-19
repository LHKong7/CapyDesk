/**
 * A member instance's side of Agent Team groups (docs/agent-team-design.md).
 * Loaded only when the bridge starts pi for a group member (ANYWHERE_GROUP_ID).
 *
 * - `/anywhere-group-sync`: the server sends this command as an RPC prompt;
 *   pi runs it at once, even mid-run, without a user message. It asks the
 *   server for the group messages waiting for this member and puts them into
 *   the session as `anywhere-group` custom messages: as context (stored at
 *   once when idle, after the current turn when working), or, when another
 *   member mentioned this one, starting a turn (or following the current run).
 * - before each run, the group section of the system prompt comes from the
 *   server, so changed group settings apply to the next answer.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { GROUP_MESSAGE_TYPE, GROUP_SYNC_COMMAND, type GroupReply } from "../lib/agent/approval-shared";
import { askServer } from "./server-channel";

export function registerGroup(pi: ExtensionAPI) {
  if (!process.env.ANYWHERE_GROUP_ID) return;

  pi.registerCommand(GROUP_SYNC_COMMAND, {
    description: "Receive new messages from the group (sent by anywhere)",
    handler: async (_args, ctx) => {
      const reply = await askServer<GroupReply>(ctx, { op: "group_sync" }, { ok: true });
      if (!reply.ok || !("content" in reply) || !reply.content) return;
      pi.sendMessage(
        { customType: GROUP_MESSAGE_TYPE, content: reply.content, display: true, details: reply.details },
        reply.trigger ? { triggerTurn: true, deliverAs: "followUp" } : {},
      );
    },
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const reply = await askServer<GroupReply>(ctx, { op: "group_context" }, { ok: true, prompt: null }).catch(() => null);
    if (reply?.ok && "prompt" in reply && reply.prompt) event.systemPromptOptions.sections.anywhere_group = reply.prompt;
  });
}
