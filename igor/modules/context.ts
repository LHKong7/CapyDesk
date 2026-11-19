/**
 * Prompt sections about where the agent works: its workspaces and boundary
 * (agent/workspaces.ts's guide) and, for a group member, the group's context
 * from the server (lib/group/prompt.ts), asked before every run.
 */
import type { GroupReply } from "../../lib/agent/approval-shared";
import { workspaceGuide } from "../../agent/workspaces";
import type { IgorModule, ModuleContext } from "./types";

export function workspacesModule(context: ModuleContext): IgorModule {
  const { workspaces, boundary } = context.config;
  return {
    name: "workspaces",
    promptSections: () => ({ anywhere_workspaces: workspaceGuide(workspaces, boundary.mode, boundary.sandbox) }),
  };
}

export function groupModule(context: ModuleContext): IgorModule | null {
  if (!context.config.agent.groupId) return null;
  return {
    name: "group",
    async promptSections() {
      const reply = await context.host.server<GroupReply>({ op: "group_context" }, { ok: true, prompt: null }).catch(() => null);
      return { anywhere_group: reply?.ok && "prompt" in reply && reply.prompt ? reply.prompt : null };
    },
  };
}
