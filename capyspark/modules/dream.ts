/**
 * A dream's suggestions (docs/multi-session-memory-design.md, part 5): in the
 * dream instance's tidying run only (`config.memory.dream`), dream_suggest
 * puts a scheduled task or a skill the user could set up into the wake
 * report. Nothing is set up: the user opens the suggestion, prefilled, and
 * decides.
 */
import type { KnowledgeToolReply } from "../../lib/agent/approval-shared";
import type { ToolDef } from "../tools/types";
import type { CapySparkModule, ModuleContext } from "./types";

/** Suggestions one dream may make. */
export const SUGGESTIONS_PER_RUN = 5;

export function dreamModule(context: ModuleContext): CapySparkModule | null {
  if (!context.config.memory?.dream) return null;
  let made = 0;

  const suggestTool: ToolDef<{ kind: string; title: string; reason: string; prompt?: string; schedule?: string }> = {
    name: "dream_suggest",
    label: "dream_suggest",
    description:
      "Suggest something the user could set up, shown in the wake report (nothing is set up by you): "
      + "a scheduled task when the user asks for the same thing again and again (give the prompt it would send and a five-field cron schedule, local time), "
      + "or a skill when the agent did the same procedure several times (give the steps as its prompt). Only for a clear pattern across conversations.",
    promptSnippet: "Suggest a scheduled task or a skill for the user to set up",
    parameters: {
      type: "object",
      required: ["kind", "title", "reason"],
      properties: {
        kind: { type: "string", enum: ["task", "skill"], description: "task or skill" },
        title: { type: "string", description: "Its name, a few words (in the user's language)" },
        reason: { type: "string", description: "Why, in one sentence the user reads (in the user's language), naming what you saw" },
        prompt: { type: "string", description: "For a task: what it would ask the agent. For a skill: what it would teach" },
        schedule: { type: "string", description: "For a task: five-field cron, local time (e.g. \"0 9 * * 1\")" },
      },
    },
    access: "observe",
    approval: "never",
    async execute(_id, args, ctx) {
      if (args?.kind !== "task" && args?.kind !== "skill") throw new Error("kind must be task or skill.");
      if (typeof args.title !== "string" || !args.title.trim() || typeof args.reason !== "string" || !args.reason.trim()) throw new Error("Give a title and a reason.");
      if (made >= SUGGESTIONS_PER_RUN) throw new Error(`At most ${SUGGESTIONS_PER_RUN} suggestions a dream.`);
      made++;
      const reply = await context.host.server<KnowledgeToolReply>({
        op: "dream_suggest",
        session: context.session.id,
        kind: args.kind,
        title: args.title.trim().slice(0, 80),
        reason: args.reason.trim().slice(0, 300),
        ...(typeof args.prompt === "string" && args.prompt.trim() ? { prompt: args.prompt.trim().slice(0, 2000) } : {}),
        ...(typeof args.schedule === "string" && args.schedule.trim() ? { schedule: args.schedule.trim() } : {}),
      }, { ok: false, error: "The CapyDesk server did not answer." }, ctx.signal);
      if (!reply.ok) throw new Error(reply.error);
      return { content: [{ type: "text", text: reply.text }] };
    },
  };

  return {
    name: "dream",
    tools: () => [suggestTool],
    beforeRun() {
      made = 0;
    },
  };
}
