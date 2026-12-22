/**
 * CapySpark's system prompt (docs/agent-runtime-design.md, "系统提示词"): named
 * sections kept in the conversation's system messages, built and patched the
 * way pi does it (pi-coding-agent dist/core/system-prompt.js and
 * resource-loader.js, MIT). A changed section is sent as a patch message, so
 * models that accept later system messages keep their prompt cache.
 */
import fs from "node:fs";
import path from "node:path";

import type { SystemMessage, Tool } from "@earendil-works/pi-ai";
import { getCurrentSystemMessage, getCurrentTools, getToolStateChanges, toToolDeclaration } from "@earendil-works/pi-ai";

import type { AgentMessage } from "./messages";
import { formatSkillsForPrompt, type Skill } from "./skills";
import type { ToolDef } from "./tools/types";

export const CAPYSPARK_PREAMBLE =
  "You are CapySpark, an agent running inside CapyDesk on the user's Ubuntu computer. Help users get things done with the shell, files and, when you have one, the graphical desktop.";

const SECTION_NAME = /^[a-z][a-z0-9_-]*$/;

export interface ContextFile {
  path: string;
  content: string;
}

const CONTEXT_FILE_NAMES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];

function contextFileIn(dir: string): ContextFile | null {
  for (const name of CONTEXT_FILE_NAMES) {
    const file = path.join(dir, name);
    try {
      if (!fs.statSync(file).isFile()) continue;
      return { path: file, content: fs.readFileSync(file, "utf8").replace(/^﻿/, "") };
    } catch {
      /* not there */
    }
  }
  return null;
}

/** `dir` is `root` or inside it. */
function within(dir: string, root: string): boolean {
  const relative = path.relative(root, dir);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** The model the next request goes to, as the prompt names it. */
export interface PromptModel {
  id: string;
  name: string;
  provider: string;
}

/**
 * The model section's text (pi's): some models reason far less on agent
 * turns when the prompt does not name them. It changes with the model, also
 * in the middle of a run (`withModel`).
 */
function renderModel({ id, name, provider }: PromptModel): string {
  const details = name === id ? `provider: ${provider}` : `id: ${id}, provider: ${provider}`;
  return `You are powered by the model ${name} (${details}).`;
}

/** The sections with the model section naming `model`, in its place. */
export function withModel(sections: Record<string, string>, model: PromptModel): Record<string, string> {
  return sections.model === undefined ? sections : { ...sections, model: wrapSection("model", renderModel(model)) };
}

function wrapSection(name: string, content: string): string {
  return `<${name}>\n${content}\n</${name}>`;
}

/**
 * Context files as pi finds them: CapySpark's directory's first, then one per
 * directory from the root down to the working directory.
 * (pi also skips a git worktree's copy of its main repository's file; CapySpark does not.)
 *
 * A working directory inside CapyDesk's state directory (a managed
 * workspace, `<stateDir>/workspaces/<id>/files`) is a project of its own:
 * the search stops below the state directory, so the folders around it
 * (e.g. the CapyDesk checkout holding `.capydesk/`) are not read.
 */
export function loadContextFiles(capySparkDir: string, cwd: string, stateDir?: string): ContextFile[] {
  const files: ContextFile[] = [];
  const seen = new Set<string>();
  // Keyed by real path: CapySpark's directory can name an ancestor's file through a link, and one file goes in once.
  const global = contextFileIn(path.resolve(capySparkDir));
  if (global) {
    files.push(global);
    seen.add(realOrResolved(global.path));
  }
  const ancestors: ContextFile[] = [];
  let dir = path.resolve(cwd);
  const state = stateDir ? realOrResolved(stateDir) : undefined;
  const stopAt = state && within(realOrResolved(dir), state) ? state : undefined;
  for (;;) {
    if (stopAt && within(stopAt, realOrResolved(dir))) break;
    const file = contextFileIn(dir);
    if (file && !seen.has(realOrResolved(file.path))) {
      ancestors.unshift(file);
      seen.add(realOrResolved(file.path));
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return [...files, ...ancestors];
}

function realOrResolved(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

/** Read SYSTEM.md / APPEND_SYSTEM.md from CapySpark's directory (empty files count as none). */
export function readPromptFile(capySparkDir: string, name: "SYSTEM.md" | "APPEND_SYSTEM.md"): string | undefined {
  try {
    const text = fs.readFileSync(path.join(capySparkDir, name), "utf8").replace(/^﻿/, "").trim();
    return text || undefined;
  } catch {
    return undefined;
  }
}

export interface PromptInput {
  /** Replaces the preamble and drops the tools and rules sections (profile "replace" instructions, or SYSTEM.md). */
  customPrompt?: string;
  /** The addendum (profile "append" instructions, or APPEND_SYSTEM.md). */
  appendPrompt?: string;
  tools: ToolDef[];
  contextFiles: ContextFile[];
  skills: Skill[];
  model?: PromptModel;
  cwd: string;
  /** Sections from modules (mcp_servers, capydesk_*), in order; null or empty leaves them out. */
  sections: Record<string, string | null | undefined>;
}

function buildRules(tools: ToolDef[]): string {
  const rules: string[] = [];
  const seen = new Set<string>();
  const add = (rule: string) => {
    const text = rule.trim();
    if (!text || seen.has(text)) return;
    seen.add(text);
    rules.push(text);
  };
  const names = new Set(tools.map((tool) => tool.name));
  if (names.has("bash") && !names.has("grep") && !names.has("find") && !names.has("ls")) {
    add("Use bash for file operations like ls, rg, find");
  }
  for (const tool of tools) for (const rule of tool.promptGuidelines ?? []) add(rule);
  add("Be concise in your responses");
  add("Show file paths clearly when working with files");
  return rules.map((rule) => `- ${rule}`).join("\n");
}

/** The prompt's sections, in order; every section but the preamble is wrapped in its tag. */
export function buildSections(input: PromptInput): Record<string, string> {
  const raw: Record<string, string> = {};
  if (input.customPrompt) {
    raw.preamble = input.customPrompt;
  } else {
    raw.preamble = CAPYSPARK_PREAMBLE;
    const visible = input.tools.filter((tool) => tool.promptSnippet);
    raw.tools = `${visible.length ? visible.map((tool) => `- ${tool.name}: ${tool.promptSnippet}`).join("\n") : "(none)"}\n\nAdditional tools may be available.`;
    raw.rules = buildRules(input.tools);
  }
  if (input.appendPrompt) raw.addendum = input.appendPrompt;
  if (input.contextFiles.length) {
    raw.project_context = [
      "Project-specific instructions and guidelines:",
      ...input.contextFiles.map((file) => `<project_instructions path="${file.path}">\n${file.content}\n</project_instructions>`),
    ].join("\n\n");
  }
  const names = new Set(input.tools.map((tool) => tool.name));
  const reader = names.has("read") ? "read" : names.has("bash") ? "bash" : undefined;
  if (reader && input.skills.length) {
    const skills = formatSkillsForPrompt(input.skills, reader).trim();
    if (skills) raw.skills = skills;
  }
  if (input.model) raw.model = renderModel(input.model);
  raw.cwd = input.cwd.replace(/\\/g, "/");
  for (const [name, content] of Object.entries(input.sections)) {
    if (!SECTION_NAME.test(name) || name === "preamble") throw new Error(`Invalid system prompt section name: ${name}`);
    if (content) raw[name] = content;
  }
  const sections: Record<string, string> = { preamble: raw.preamble };
  for (const [name, content] of Object.entries(raw)) {
    if (name !== "preamble") sections[name] = wrapSection(name, content);
  }
  return sections;
}

/** The sections the model has now, replayed from the conversation's system messages. */
export function currentSections(messages: AgentMessage[]): Record<string, string> {
  const current = getCurrentSystemMessage(messages as never) as SystemMessage | undefined;
  const sections: Record<string, string> = {};
  for (const [name, text] of Object.entries(current?.sections ?? {})) if (typeof text === "string") sections[name] = text;
  return sections;
}

/** A section patch: changed sections, and null for removed ones; undefined when nothing changed. */
export function diffSections(previous: Record<string, string>, next: Record<string, string>): Record<string, string | null> | undefined {
  const patch: Record<string, string | null> = {};
  for (const [name, text] of Object.entries(next)) if (previous[name] !== text) patch[name] = text;
  for (const name of Object.keys(previous)) if (next[name] === undefined) patch[name] = null;
  return Object.keys(patch).length ? patch : undefined;
}

export function toolDeclaration(tool: ToolDef): Tool {
  return toToolDeclaration({ name: tool.name, description: tool.description, parameters: tool.parameters, constrainedSampling: tool.constrainedSampling });
}

/**
 * The system message to add before the next request, if the prompt sections or
 * the tool loadout changed since the conversation last declared them: a patch
 * (`content: ""`, changed `sections`, `toolsAdded`/`toolsRemoved`), or for a
 * conversation without one, the first system message with every section.
 */
export function systemUpdate(messages: AgentMessage[], sections: Record<string, string>, tools: ToolDef[]): SystemMessage | null {
  const declared = getCurrentTools(messages as never);
  const changes = getToolStateChanges(declared, tools.map(toolDeclaration));
  const hasSystem = messages.some((message) => message.role === "system");
  const patch = hasSystem ? diffSections(currentSections(messages), sections) : sections;
  if (!patch && !changes.toolsAdded.length && !changes.toolsRemoved.length) return null;
  return {
    role: "system",
    content: "",
    ...(patch ? { sections: patch } : {}),
    ...(changes.toolsAdded.length ? { toolsAdded: changes.toolsAdded } : {}),
    ...(changes.toolsRemoved.length ? { toolsRemoved: changes.toolsRemoved } : {}),
    timestamp: Date.now(),
  } as SystemMessage;
}
