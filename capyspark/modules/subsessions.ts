/**
 * Sub-sessions (docs/multi-session-memory-design.md, part 6): in one of its
 * chats the agent hands a task to another session of its own that works at
 * the same time (session_spawn), and waits for the answer (session_wait).
 *
 * The server starts the sub-session as a tab under this chat: an instance
 * with the agent's profile, no desktop unless asked for, the agent's memory
 * to read, no sub-sessions of its own. The task arrives there as this chat's
 * message (not the user's), and the sub-session's last answer is its result.
 * What sub-sessions use counts toward this run's budget: session_spawn passes
 * what the run has left (the server shares it among the run's sub-sessions
 * and stops them once it is used up), and session_wait adds what each used
 * to the run, so the run stops for its budget as if it had done the work.
 *
 * In a sub-session (`config.subSession`) the module only adds the
 * `<sub_session>` section: whose task it does, and that its last message is
 * the answer.
 */
import { SUBSESSION_LIMITS } from "../../lib/agent/agent-config";
import type { SessionsReply, SubSessionResult } from "../../lib/agent/approval-shared";
import type { ToolDef } from "../tools/types";
import type { CapySparkModule, ModuleContext } from "./types";

const quote = (text: string) => JSON.stringify(text);

/** The `<sub_session>` section of a sub-session. */
export function subSessionGuide(sub: { parentLabel: string; title: string }): string {
  return [
    `You are working as a sub-session: ${sub.parentLabel}, another session of yours that works with the user, started you for one task, ${quote(sub.title)}.`,
    "The task arrives as a message from that session, not from the user.",
    "- Do the task, then end with your answer: your last message goes back to that session as the result. Make it complete on its own (what you found or did, the results, the files you changed), and keep to what that session needs.",
    "- You work for that session: don't wait for the user to answer questions. If something blocks you, stop and say what in your answer.",
    "- You can't start sub-sessions of your own.",
  ].join("\n");
}

const STATUS: Record<SubSessionResult["status"], string> = {
  done: "done",
  stopped: "stopped",
  error: "failed",
  working: "still working",
  closed: "closed before it answered",
};

function money(cost: number): string {
  return cost >= 0.01 ? `$${cost.toFixed(2)}` : `$${cost.toFixed(4)}`;
}

/** One sub-session as session_wait reports it to the model. */
export function describeResult(result: SubSessionResult): string {
  const lines = [`## ${quote(result.title)} (id ${quote(result.id)}): ${STATUS[result.status]}${result.reason ? ` (${result.reason})` : ""}`];
  if (result.status === "working" && result.step) lines.push(`Current step: ${result.step}`);
  if (result.answer) lines.push(result.status === "working" ? `Its latest answer so far:\n${result.answer}` : `Its answer:\n${result.answer}`);
  else if (result.status !== "working") lines.push("It gave no answer.");
  if (result.files.length) lines.push(`Files it changed: ${result.files.join(", ")}`);
  if (result.usage && (result.usage.tokens || result.usage.cost)) lines.push(`It used ${result.usage.tokens.toLocaleString("en-US")} tokens (${money(result.usage.cost)}).`);
  return lines.join("\n");
}

export function subSessionsModule(context: ModuleContext): CapySparkModule | null {
  const sub = context.config.subSession;
  if (sub) {
    return { name: "subsessions", promptSections: () => ({ sub_session: subSessionGuide(sub) }) };
  }
  if (!context.config.subSessions || context.config.agent.groupId) return null;
  let spawned = 0;
  /** Results whose usage this process already added to a run, so a second wait doesn't count them again. */
  const counted = new Set<string>();

  const spawnTool: ToolDef<{ title: string; task: string; desktop?: boolean }> = {
    name: "session_spawn",
    label: "session_spawn",
    description:
      "Hand a task to a sub-session: another session of yours that works on it at the same time, in the same workspaces, "
      + "while you go on (e.g. research one thing while you do another, or split independent parts of a job). "
      + "It sees only the task you give it, not this conversation: say everything it needs (goal, files, constraints, what its answer should contain). "
      + "It answers when done; get the answer with session_wait. "
      + `At most ${SUBSESSION_LIMITS.perRun} a run. It costs as much as the work it does, counted in this run's budget. `
      + "Don't hand off work that depends on what you are changing right now, and don't let two sessions edit the same file.",
    promptSnippet: "Hand a task to a sub-session that works on it at the same time",
    parameters: {
      type: "object",
      required: ["title", "task"],
      properties: {
        title: { type: "string", description: `A short title for the task, a few words in the user's language (at most ${SUBSESSION_LIMITS.title} characters)` },
        task: { type: "string", description: `The task, complete on its own (at most ${SUBSESSION_LIMITS.task} characters)` },
        desktop: { type: "boolean", description: "It needs the desktop (GUI apps, screenshots). Default false: shell, files and the web only" },
      },
    },
    access: "observe",
    approval: "review",
    async execute(_id, args, ctx) {
      const title = typeof args?.title === "string" ? args.title.trim().replace(/\s+/g, " ") : "";
      const task = typeof args?.task === "string" ? args.task.trim() : "";
      if (!title || !task) throw new Error("Give a title and a task.");
      if ([...title].length > SUBSESSION_LIMITS.title) throw new Error(`The title may be at most ${SUBSESSION_LIMITS.title} characters.`);
      if (task.length > SUBSESSION_LIMITS.task) throw new Error(`The task may be at most ${SUBSESSION_LIMITS.task} characters; put longer material in a file and name it.`);
      if (spawned >= SUBSESSION_LIMITS.perRun) throw new Error(`You already started ${SUBSESSION_LIMITS.perRun} sub-sessions in this run.`);
      // What this run has left goes with it: the run's sub-sessions share it.
      const run = context.session.runBudget?.() ?? null;
      let budget: { maxTokens?: number; maxCost?: number } | undefined;
      if (run?.budget) {
        budget = {};
        if (run.budget.maxTokens !== undefined) budget.maxTokens = run.budget.maxTokens - run.used.tokens;
        if (run.budget.maxCost !== undefined) budget.maxCost = run.budget.maxCost - run.used.cost;
        if ((budget.maxTokens !== undefined && budget.maxTokens <= 0) || (budget.maxCost !== undefined && budget.maxCost <= 0)) {
          throw new Error("This run's budget is used up: no sub-session can start.");
        }
      }
      const reply = await context.host.server<SessionsReply>(
        { op: "subsession_spawn", title, task, desktop: args.desktop === true, ...(budget ? { budget } : {}) },
        { ok: false, error: "The server didn't answer." },
        ctx.signal,
      );
      if (!reply.ok) throw new Error(reply.error);
      if (!("spawned" in reply)) throw new Error("The server didn't start it.");
      spawned++;
      const { id } = reply.spawned;
      return {
        content: [{
          type: "text",
          text: `Started sub-session ${quote(id)} (${quote(title)}). It works on its own now; call session_wait with its id for its answer. `
            + `(${spawned} of ${SUBSESSION_LIMITS.perRun} this run.)`,
        }],
        details: { ...reply.spawned },
      };
    },
  };

  const waitTool: ToolDef<{ ids: string[]; timeout_seconds?: number }> = {
    name: "session_wait",
    label: "session_wait",
    description:
      "Wait until sub-sessions you started are done, and get their answers, the files they changed and what they used. "
      + "Returns when all of them are done or the time limit passes (then it says which are still working; you may wait again).",
    promptSnippet: "Wait for sub-sessions and get their answers",
    parameters: {
      type: "object",
      required: ["ids"],
      properties: {
        ids: { type: "array", items: { type: "string" }, description: "The sub-sessions' ids, as session_spawn gave them" },
        timeout_seconds: {
          type: "number",
          description: `How long to wait at most (default ${SUBSESSION_LIMITS.wait.default}, at most ${SUBSESSION_LIMITS.wait.max})`,
        },
      },
    },
    access: "observe",
    approval: "never",
    async execute(_id, args, ctx) {
      const ids = Array.isArray(args?.ids) ? [...new Set(args.ids.filter((id): id is string => typeof id === "string" && id.trim() !== "").map((id) => id.trim()))] : [];
      if (!ids.length) throw new Error("Give the ids of the sub-sessions to wait for.");
      if (ids.length > 12) throw new Error("Wait for at most 12 sub-sessions at once.");
      const requested = typeof args.timeout_seconds === "number" && Number.isFinite(args.timeout_seconds) ? args.timeout_seconds : SUBSESSION_LIMITS.wait.default;
      const seconds = Math.min(SUBSESSION_LIMITS.wait.max, Math.max(1, Math.round(requested)));
      const reply = await context.host.server<SessionsReply>(
        { op: "subsession_wait", ids, timeoutMs: seconds * 1000 },
        { ok: false, error: "The server didn't answer." },
        ctx.signal,
      );
      if (!reply.ok) throw new Error(reply.error);
      if (!("results" in reply)) throw new Error("The server didn't answer.");
      // What finished sub-sessions used counts toward this run's budget, once.
      for (const result of reply.results) {
        if (result.status === "working" || !result.usage || !result.run) continue;
        const key = `${result.id}#${result.run}`;
        if (counted.has(key)) continue;
        counted.add(key);
        context.session.addRunUsage?.(result.usage.tokens, result.usage.cost);
      }
      const working = reply.results.filter((result) => result.status === "working").length;
      const head = working ? `${working} of ${reply.results.length} still working after ${seconds} s.` : `All ${reply.results.length} done.`;
      return {
        content: [{ type: "text", text: [head, ...reply.results.map(describeResult)].join("\n\n") }],
        details: { results: reply.results },
      };
    },
  };

  return {
    name: "subsessions",
    tools: () => [spawnTool, waitTool],
    beforeRun() {
      spawned = 0;
    },
  };
}
