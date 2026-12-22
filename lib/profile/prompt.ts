/**
 * What agents see of the user profile (docs/multi-session-memory-design.md,
 * part 4, "agent 怎样读"): the `<user_profile>` system prompt section for an
 * agent's access, and how tools show entries. The model's text is in
 * English, like every system prompt. Pure.
 */
import { estimateTokens } from "../memory/memory-config";
import {
  BASIC_FIELDS,
  PROFILE_FIELDS,
  PROFILE_LIMITS,
  type ProfileBasics,
  type ProfileEntry,
  type ProfileField,
  type UserProfileAccess,
} from "./profile-config";

const FIELD_LINE: Record<ProfileField, string> = {
  name: "Address the user as",
  language: "Reply in",
  timezone: "Time zone",
  locale: "Dates, numbers and units as in",
  about: "About the user",
  style: "Reply style",
};

const flat = (text: string) => text.replace(/\s+/g, " ").trim();

/** One entry on one line, with its id (for user_profile_propose's `replaces`). */
export function profileEntryLine(entry: ProfileEntry): string {
  const body = flat(entry.body);
  const text = body.startsWith(entry.title) ? body : `${entry.title}: ${body}`;
  return `- [${entry.id}] ${text}`;
}

/** Entries in the order the section lists them: as the user added them. */
export function orderedEntries(entries: ProfileEntry[]): ProfileEntry[] {
  return [...entries].sort((a, b) => Date.parse(a.created) - Date.parse(b.created) || a.id.localeCompare(b.id));
}

export interface ProfileSectionResult {
  /** The section's text, or null when there is nothing to show. */
  text: string | null;
  /** Entries whose text the section shows (an agent may propose changes to them by id). */
  shown: string[];
}

/** The `<user_profile>` section for an agent with this access. */
export function profileSection(basics: ProfileBasics, entries: ProfileEntry[], access: UserProfileAccess, tokens: number = PROFILE_LIMITS.tokens): ProfileSectionResult {
  if (access === "off") return { text: null, shown: [] };
  const fields = access === "basic" ? BASIC_FIELDS : PROFILE_FIELDS;
  const lines = fields.filter((field) => basics[field]).map((field) => `- ${FIELD_LINE[field]}: ${basics[field]}`);
  const shown: string[] = [];
  const titlesOnly: string[] = [];
  const onRequest: string[] = [];
  if (access === "full") {
    let used = 0;
    for (const entry of orderedEntries(entries)) {
      if (entry.visibility === "on_request") {
        onRequest.push(`${entry.title} (${entry.id})`);
        continue;
      }
      const line = profileEntryLine(entry);
      const cost = estimateTokens(line);
      if (used + cost > tokens) {
        titlesOnly.push(`${entry.title} (${entry.id})`);
        continue;
      }
      used += cost;
      lines.push(line);
      shown.push(entry.id);
    }
  }
  if (!lines.length && !titlesOnly.length && !onRequest.length) return { text: null, shown };
  const head = [
    "About the user, written or confirmed by the user; it applies to every agent. The user's current request comes first, and this comes before your own memory.",
    "If you learn something about the user that every agent should know, propose it with user_profile_propose; never assume it is saved.",
  ];
  if (titlesOnly.length) lines.push(`Not shown for lack of room (read with user_profile_read): ${titlesOnly.join(", ")}`);
  if (onRequest.length) lines.push(`Available on request (user_profile_read; the user approves each read): ${onRequest.join(", ")}`);
  return { text: [...head, ...lines].join("\n"), shown };
}
