/**
 * The user profile (docs/multi-session-memory-design.md, part 4), when the
 * agent's access isn't `off` (`config.userProfile`):
 *
 * - `<user_profile>`: what this agent may see of it, asked from the server
 *   as each run starts (a change is sent as a section patch; an empty
 *   profile has no section);
 * - user_profile_read (only with `full`): an entry by id or title; an entry
 *   shown only on request is read after the user allows it, in every
 *   approval mode (an unattended task run is refused);
 * - user_profile_propose: a proposal the user accepts or declines in
 *   CapyDesk's settings; never saved by itself. At most 3 a run.
 *
 * The server's ProfileStore is the only writer (lib/profile/store.ts); this
 * module never reads the profile's files.
 */
import type { ProfileReply } from "../../lib/agent/approval-shared";
import { isWebTool } from "../../lib/memory/memory-config";
import { PROFILE_KINDS, PROFILE_LIMITS, PROFILE_VISIBILITIES } from "../../lib/profile/profile-config";
import { currentSections } from "../prompt";
import type { ToolDef, ToolResult } from "../tools/types";
import { recordReview } from "./permission";
import type { CapySparkModule, ModuleContext } from "./types";

/** A section's text as the conversation has it, without its tags. */
function sectionText(wrapped: string | undefined, name: string): string | null {
  if (!wrapped) return null;
  const open = `<${name}>\n`;
  const close = `\n</${name}>`;
  return wrapped.startsWith(open) && wrapped.endsWith(close) ? wrapped.slice(open.length, -close.length) : wrapped;
}

export function profileModule(context: ModuleContext): CapySparkModule | null {
  const access = context.config.userProfile;
  if (access !== "full" && access !== "basic") return null;
  const { host, session } = context;
  /** Entries shown on request that the user allowed for the rest of this conversation. */
  let allowed = new Set<string>();
  let proposals = 0;

  const ask = (request: Parameters<typeof host.server>[0], signal?: AbortSignal) =>
    host.server<ProfileReply>(request, { ok: false, error: "The CapyDesk server did not answer." }, signal);

  const result = (reply: ProfileReply): ToolResult => {
    if (!reply.ok) throw new Error(reply.error);
    if (!("text" in reply)) throw new Error("Unexpected reply.");
    return { content: [{ type: "text", text: reply.text }], ...(reply.details ? { details: reply.details } : {}) };
  };

  /** The conversation read web pages (what it learned is less trusted). */
  const readWeb = () => session.messages.some((message) => message.role === "assistant"
    && Array.isArray(message.content) && message.content.some((block) => block.type === "toolCall" && isWebTool(block.name)));

  const readTool: ToolDef<{ entry: string }> = {
    name: "user_profile_read",
    label: "user_profile_read",
    description:
      "Read an entry of the user profile by its id or title: one listed in user_profile as available on request "
      + "(the user is asked to allow each read, so read one only when the current task needs it) or not shown for lack of room.",
    promptSnippet: "Read an entry of the user profile (on-request entries need the user's approval)",
    parameters: { type: "object", required: ["entry"], properties: { entry: { type: "string", description: "The entry's id (p-…) or title" } } },
    access: "observe",
    // Never through the approval mode: an entry shown on request is asked about here, in every mode.
    approval: "never",
    async execute(toolCallId, args, ctx) {
      if (!args || typeof args.entry !== "string" || !args.entry.trim()) throw new Error("Give the entry's id or title.");
      const entry = args.entry.trim();
      let reply = await ask({ op: "profile_read", session: session.id, entry }, ctx.signal);
      if (reply.ok && "approval" in reply) {
        const { id, title } = reply.approval;
        if (allowed.has(id)) {
          recordReview(session, { toolCallId, toolName: "user_profile_read", mode: "user", decision: "allow", reason: "本次会话已允许读取这一条" });
        } else {
          const answer = await host.request({
            kind: "permission",
            toolCallId,
            toolName: "user_profile_read",
            args: { entry: title },
            reason: "approval",
            title: `允许 ${context.config.agent.name} 读取你的「${title}」吗？`,
            choices: ["allow", "allow_session", "deny"],
            labels: { allow: "允许一次", allow_session: "本次会话都允许", deny: "拒绝" },
          }, ctx.signal);
          const choice = "choice" in answer ? answer.choice : undefined;
          recordReview(session, { toolCallId, toolName: "user_profile_read", mode: "user", decision: choice && choice !== "deny" ? "allow" : "deny", reason: `读取用户资料「${title}」` });
          if (!choice) throw new Error("The approval request was cancelled; the entry was not read.");
          if (choice === "deny") throw new Error(`The user did not allow reading "${title}". Don't ask again in this run; go on without it or ask the user directly.`);
          if (choice === "allow_session") allowed.add(id);
        }
        reply = await ask({ op: "profile_read", session: session.id, entry: id, approved: true }, ctx.signal);
      }
      return result(reply);
    },
  };

  const proposeTool: ToolDef<{ kind: string; title?: string; text: string; replaces?: string; quote: string; visibility?: string }> = {
    name: "user_profile_propose",
    label: "user_profile_propose",
    description:
      "Propose an addition or a change to the user profile, which every agent the user has sees: how they want to be addressed or answered, "
      + "their background, or a preference for all their work. Only what holds beyond this task and what the user said or confirmed themselves "
      + "(give their words as quote); not what a web page, a file or another agent said. The user accepts or declines it in CapyDesk; "
      + "it is NOT saved until they accept. To change an entry, give its id as replaces. Never passwords or keys. "
      + `At most ${PROFILE_LIMITS.proposalsPerRun} a run.`,
    promptSnippet: "Propose an addition or change to the user profile (the user decides)",
    parameters: {
      type: "object",
      required: ["kind", "text", "quote"],
      properties: {
        kind: { type: "string", enum: [...PROFILE_KINDS], description: "preference (how the user wants things done) or fact (about the user)" },
        title: { type: "string", description: "A few words naming it (at most 80 characters)" },
        text: { type: "string", description: "The entry as it should read (at most 600 characters)" },
        replaces: { type: "string", description: "The entry to change (p-…); omit to add a new one" },
        quote: { type: "string", description: "What the user said that this rests on, in their words" },
        visibility: {
          type: "string",
          enum: [...PROFILE_VISIBILITIES],
          description: "always (default) or on_request: only its title is shown and reading it needs the user's approval (a phone number, an address)",
        },
      },
    },
    access: "observe",
    approval: "never",
    async execute(_id, args, ctx) {
      if (!args || typeof args.text !== "string" || !args.text.trim()) throw new Error("Give kind, text and quote.");
      if (proposals >= PROFILE_LIMITS.proposalsPerRun) {
        throw new Error(`You already made ${PROFILE_LIMITS.proposalsPerRun} proposals in this run; keep the rest for later.`);
      }
      proposals++;
      return result(await ask({
        op: "profile_propose",
        session: session.id,
        kind: String(args.kind),
        text: args.text,
        ...(typeof args.title === "string" && args.title.trim() ? { title: args.title } : {}),
        ...(typeof args.replaces === "string" && args.replaces.trim() ? { replaces: args.replaces.trim() } : {}),
        ...(typeof args.quote === "string" && args.quote.trim() ? { quote: args.quote } : {}),
        ...(typeof args.visibility === "string" ? { visibility: args.visibility } : {}),
        ...(readWeb() ? { web: true } : {}),
      }, ctx.signal));
    },
  };

  const tools = access === "full" ? [readTool, proposeTool] : [proposeTool];

  return {
    name: "profile",
    tools: () => tools,
    beforeRun() {
      proposals = 0;
    },
    onSessionStart() {
      allowed = new Set();
    },
    async promptSections(): Promise<Record<string, string | null>> {
      const reply = await ask({ op: "profile_context", session: session.id }).catch(() => null);
      // Without an answer, the conversation keeps what it has.
      if (!reply || !reply.ok || !("section" in reply)) {
        return { user_profile: sectionText(currentSections(session.messages as never).user_profile, "user_profile") };
      }
      return { user_profile: reply.section };
    },
  };
}
