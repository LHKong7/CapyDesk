/**
 * The files of the user profile (docs/multi-session-memory-design.md, part 4):
 * `profile.json` (the basic fields and their revision), one Markdown file
 * with YAML frontmatter per entry (`entries/<id>.md`, like memory entries),
 * and the proposals, one JSON record per line (`proposals.jsonl`, the
 * latest line of a proposal wins). Parsing checks every field. Pure: only
 * the `yaml` package.
 */
import { parse, stringify } from "yaml";

import {
  PROFILE_FIELDS,
  PROFILE_KINDS,
  PROFILE_LIMITS,
  PROFILE_VISIBILITIES,
  PROPOSAL_STATUSES,
  PROPOSAL_TRUSTS,
  isProfileEntryId,
  isProposalId,
  type ProfileBasics,
  type ProfileEntry,
  type ProfileKind,
  type ProfileProposal,
  type ProfileVisibility,
  type ProposalEvidence,
  type ProposalStatus,
  type ProposalTrust,
} from "./profile-config";

const YAML = { version: "1.2", schema: "core" } as const;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const time = (value: unknown, field: string): string => {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) throw new Error(`${field} is not a time`);
  return value;
};

const ids = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").slice(0, 50) : [];

export function serializeBasics(basics: ProfileBasics, revision: number): string {
  const record: Record<string, unknown> = { revision };
  for (const field of PROFILE_FIELDS) if (basics[field]) record[field] = basics[field];
  return `${JSON.stringify(record, null, 2)}\n`;
}

/** profile.json; unknown fields are left out, a field too long is cut. */
export function parseBasics(text: string): { basics: ProfileBasics; revision: number } {
  const value = JSON.parse(text) as unknown;
  if (!isObject(value)) throw new Error("profile.json is not an object");
  const basics: ProfileBasics = {};
  for (const field of PROFILE_FIELDS) {
    const item = value[field];
    if (typeof item === "string" && item.trim()) basics[field] = [...item.trim()].slice(0, PROFILE_LIMITS.field * 2).join("");
  }
  const revision = Number.isInteger(value.revision) && (value.revision as number) >= 0 ? (value.revision as number) : 0;
  return { basics, revision };
}

export function serializeProfileEntry(entry: ProfileEntry): string {
  const frontmatter: Record<string, unknown> = {
    id: entry.id,
    kind: entry.kind,
    title: entry.title,
    visibility: entry.visibility,
    created: entry.created,
    updated: entry.updated,
    revision: entry.revision,
  };
  if (entry.source) frontmatter.source = { proposals: entry.source.proposals, agents: entry.source.agents };
  return `---\n${stringify(frontmatter, { ...YAML, lineWidth: 0 }).trimEnd()}\n---\n${entry.body.trim()}\n`;
}

/** An entry file; throws with what is wrong. */
export function parseProfileEntry(file: string): ProfileEntry {
  const source = file.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(source);
  if (!match) throw new Error("no frontmatter");
  const fm = parse(match[1], YAML) as unknown;
  if (!isObject(fm)) throw new Error("the frontmatter is not a mapping");
  const body = source.slice(match[0].length).trim();
  if (!isProfileEntryId(fm.id)) throw new Error("id is not a profile entry id");
  if (!PROFILE_KINDS.includes(fm.kind as ProfileKind)) throw new Error("kind is unknown");
  const visibility = fm.visibility === undefined ? "always" : fm.visibility;
  if (!PROFILE_VISIBILITIES.includes(visibility as ProfileVisibility)) throw new Error("visibility is unknown");
  const title = typeof fm.title === "string" ? fm.title.trim() : "";
  if (!title || [...title].length > PROFILE_LIMITS.title * 2) throw new Error("title is empty or too long");
  if (!body) throw new Error("the text is empty");
  if ([...body].length > PROFILE_LIMITS.body * 2) throw new Error("the text is too long");
  const revision = fm.revision === undefined ? 1 : fm.revision;
  if (!Number.isInteger(revision) || (revision as number) < 1) throw new Error("revision is not a positive integer");
  const origin = isObject(fm.source) ? fm.source : undefined;
  return {
    id: fm.id as string,
    kind: fm.kind as ProfileKind,
    title,
    body,
    visibility: visibility as ProfileVisibility,
    created: time(fm.created, "created"),
    updated: time(fm.updated, "updated"),
    revision: revision as number,
    ...(origin ? { source: { proposals: ids(origin.proposals), agents: ids(origin.agents) } } : {}),
  };
}

function parseEvidence(value: unknown): ProposalEvidence | null {
  if (!isObject(value) || typeof value.agentId !== "string" || typeof value.at !== "string") return null;
  return {
    agentId: value.agentId,
    agentName: typeof value.agentName === "string" ? value.agentName : value.agentId,
    ...(typeof value.session === "string" ? { session: value.session } : {}),
    ...(typeof value.quote === "string" && value.quote ? { quote: value.quote } : {}),
    trust: PROPOSAL_TRUSTS.includes(value.trust as ProposalTrust) ? (value.trust as ProposalTrust) : "private",
    at: value.at,
  };
}

/** One line of proposals.jsonl, or null when it isn't a proposal. */
export function parseProposal(line: string): ProfileProposal | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isObject(value) || !isProposalId(value.id)) return null;
  if (!PROFILE_KINDS.includes(value.kind as ProfileKind) || !PROPOSAL_STATUSES.includes(value.status as ProposalStatus)) return null;
  if (typeof value.text !== "string" || !value.text.trim() || typeof value.title !== "string") return null;
  if (typeof value.created !== "string" || typeof value.updated !== "string") return null;
  const evidence = Array.isArray(value.evidence) ? value.evidence.map(parseEvidence).filter((item): item is ProposalEvidence => item !== null) : [];
  return {
    id: value.id,
    kind: value.kind as ProfileKind,
    title: value.title,
    text: value.text,
    ...(isProfileEntryId(value.replaces) ? { replaces: value.replaces } : {}),
    visibility: PROFILE_VISIBILITIES.includes(value.visibility as ProfileVisibility) ? (value.visibility as ProfileVisibility) : "always",
    evidence,
    status: value.status as ProposalStatus,
    created: value.created,
    updated: value.updated,
    ...(isProfileEntryId(value.entry) ? { entry: value.entry } : {}),
  };
}

export function serializeProposal(proposal: ProfileProposal): string {
  return JSON.stringify(proposal);
}
