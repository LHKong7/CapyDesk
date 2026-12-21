/**
 * The server's answers to CapySpark's profile module (capyspark/modules/profile.ts;
 * docs/multi-session-memory-design.md, part 4): the `<user_profile>` section,
 * user_profile_read and user_profile_propose, for one asking agent and its
 * access. Server-only; the registry (and the agent test, which stores
 * nothing) says who asks and what it may see.
 */
import type { ProfileReply, ProfileRequest } from "../agent/approval-shared";
import {
  PROFILE_KINDS,
  PROFILE_VISIBILITIES,
  isProfileEntryId,
  type ProfileKind,
  type ProfileVisibility,
  type ProposalTrust,
} from "./profile-config";
import { profileEntryLine } from "./prompt";
import { ProfileError, type ProfileStore } from "./store";

export interface ProfileToolContext {
  store: ProfileStore;
  /** What the asking agent may see (never `off`: such an agent has no profile module). */
  access: "full" | "basic";
  /** The base agent's id and name, for the proposal's evidence. */
  agentId: string;
  agentName: string;
  /** Where the asking conversation is: a private chat, a group, a scheduled task. */
  trust: ProposalTrust;
  /** The agent test: proposals are checked but not stored. */
  dryRun?: boolean;
  /** Proposals changed: tell the browser. */
  changed?: () => void;
}

function errorText(error: unknown): string {
  if (error instanceof ProfileError) return error.english;
  return error instanceof Error ? error.message : String(error);
}

export async function answerProfileTool(ctx: ProfileToolContext, request: ProfileRequest): Promise<ProfileReply> {
  const { store } = ctx;
  try {
    switch (request.op) {
      case "profile_context":
        return { ok: true, section: store.section(ctx.access).text, access: ctx.access };
      case "profile_read": {
        if (ctx.access !== "full") return { ok: false, error: "This agent may see only the user's basic information (name, language, time zone, locale)." };
        const entry = typeof request.entry === "string" ? store.find(request.entry) : undefined;
        if (!entry) {
          const titles = store.list().entries.map((item) => `${item.title} (${item.id})`);
          return { ok: false, error: `The user profile has no entry ${JSON.stringify(request.entry)}.${titles.length ? ` Its entries: ${titles.join(", ")}.` : " It has no entries."}` };
        }
        if (entry.visibility === "on_request" && request.approved !== true) return { ok: true, approval: { id: entry.id, title: entry.title } };
        return {
          ok: true,
          text: `${profileEntryLine(entry)}\n(From the user profile, written or confirmed by the user.)`,
          details: { id: entry.id, title: entry.title, visibility: entry.visibility },
        };
      }
      case "profile_propose": {
        if (!PROFILE_KINDS.includes(request.kind as ProfileKind)) return { ok: false, error: `kind must be one of ${PROFILE_KINDS.join(", ")}.` };
        if (request.visibility !== undefined && !PROFILE_VISIBILITIES.includes(request.visibility as ProfileVisibility)) {
          return { ok: false, error: "visibility must be always or on_request." };
        }
        if (request.replaces !== undefined && !isProfileEntryId(request.replaces)) return { ok: false, error: "replaces must be an entry id (p-…) from user_profile." };
        if (typeof request.text !== "string" || !request.text.trim()) return { ok: false, error: "Give the text to propose." };
        if (ctx.dryRun) {
          return { ok: true, text: "Proposal checked (this is CapyDesk's agent test: it was not stored and the user is not asked).", details: { dryRun: true } };
        }
        const outcome = await store.propose({
          kind: request.kind as ProfileKind,
          ...(request.title ? { title: request.title } : {}),
          text: request.text,
          ...(request.replaces ? { replaces: request.replaces } : {}),
          ...(request.visibility ? { visibility: request.visibility as ProfileVisibility } : {}),
        }, {
          agentId: ctx.agentId,
          agentName: ctx.agentName,
          session: request.session,
          ...(request.quote?.trim() ? { quote: request.quote.trim() } : {}),
          trust: request.web ? "web" : ctx.trust,
          at: new Date().toISOString(),
        });
        switch (outcome.outcome) {
          case "new":
            ctx.changed?.();
            return {
              ok: true,
              text: `Proposed (${outcome.proposal.id}, ${JSON.stringify(outcome.proposal.title)}). It is NOT saved yet: it waits for the user to accept it in CapyDesk (用户资料 → 待确认, in the left sidebar). Don't tell the user it is saved, and don't propose it again.`,
              details: { id: outcome.proposal.id, outcome: outcome.outcome, title: outcome.proposal.title },
            };
          case "merged": {
            ctx.changed?.();
            const others = [...new Set(outcome.proposal.evidence.map((item) => item.agentName))];
            return {
              ok: true,
              text: `The same was already proposed (${outcome.proposal.id}, by ${others.join(", ")}); your proposal was added to it. It waits for the user's decision and is NOT saved yet.`,
              details: { id: outcome.proposal.id, outcome: outcome.outcome, title: outcome.proposal.title },
            };
          }
          case "exists":
            return { ok: true, text: `The user profile already says this:\n${profileEntryLine(outcome.entry)}\nNothing to propose. To change that entry, propose again with replaces: "${outcome.entry.id}".`, details: { outcome: outcome.outcome, id: outcome.entry.id } };
          case "unchanged":
            return { ok: true, text: `Entry ${outcome.entry.id} already says this; nothing to change.`, details: { outcome: outcome.outcome, id: outcome.entry.id } };
          case "declined":
            return { ok: true, text: `The user declined a proposal like this before (${JSON.stringify(outcome.proposal.title)}); don't propose it again.`, details: { outcome: outcome.outcome, id: outcome.proposal.id } };
        }
        return { ok: false, error: "unknown outcome" };
      }
      default:
        return { ok: false, error: "unknown request" };
    }
  } catch (error) {
    return { ok: false, error: errorText(error) };
  }
}
