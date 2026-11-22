/**
 * Prompt sections about where the agent works: its workspaces and boundary
 * (capyspark/workspace-guide.ts) and, for a group member, the group's context
 * from the server (lib/group/prompt.ts), asked before every run.
 */
import type { GroupReply } from "../../lib/agent/approval-shared";
import { workspaceGuide } from "../workspace-guide";
import type { CapySparkModule, ModuleContext } from "./types";

export function workspacesModule(context: ModuleContext): CapySparkModule {
  const { workspaces, boundary } = context.config;
  return {
    name: "workspaces",
    promptSections: () => ({ capydesk_workspaces: workspaceGuide(workspaces, boundary.mode, boundary.sandbox) }),
  };
}

export function groupModule(context: ModuleContext): CapySparkModule | null {
  if (!context.config.agent.groupId) return null;
  return {
    name: "group",
    async promptSections() {
      const reply = await context.host.server<GroupReply>({ op: "group_context" }, { ok: true, prompt: null }).catch(() => null);
      return { capydesk_group: reply?.ok && "prompt" in reply && reply.prompt ? reply.prompt : null };
    },
  };
}
