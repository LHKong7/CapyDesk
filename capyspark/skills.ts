/**
 * Skills (docs/agent-runtime-design.md, "技能"): Agent Skills directories,
 * discovered, validated and offered to the model exactly as pi does it
 * (pi-coding-agent dist/core/skills.js and utils/frontmatter.js, MIT). The
 * system prompt lists each skill's name, description and SKILL.md location;
 * the model reads the file itself when a task matches. `/skill:name args`
 * expands to the skill's body.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import ignore, { type Ignore } from "ignore";
import { parse as parseYaml } from "yaml";

export interface Skill {
  name: string;
  description: string;
  /** Absolute path of SKILL.md (or of a standalone .md skill). */
  filePath: string;
  /** The skill's directory: relative references resolve against it. */
  baseDir: string;
  disableModelInvocation: boolean;
}

export interface SkillDiagnostic {
  type: "warning" | "collision";
  message: string;
  path: string;
}

const MAX_NAME_LENGTH = 64;
const MAX_DESCRIPTION_LENGTH = 1024;
const IGNORE_FILE_NAMES = [".gitignore", ".ignore", ".fdignore"];

const toPosix = (p: string) => p.split(path.sep).join("/");

/** Split frontmatter from the body, as pi's parseFrontmatter (YAML between leading `---` lines). */
export function parseFrontmatter(content: string): { frontmatter: Record<string, unknown>; body: string } {
  const normalized = content.replace(/^﻿/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!normalized.startsWith("---")) return { frontmatter: {}, body: normalized };
  const end = normalized.indexOf("\n---", 3);
  if (end === -1) return { frontmatter: {}, body: normalized };
  const parsed: unknown = parseYaml(normalized.slice(4, end));
  return {
    frontmatter: parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {},
    body: normalized.slice(end + 4).trim(),
  };
}

function prefixIgnorePattern(line: string, prefix: string): string | null {
  const trimmed = line.trim();
  if (!trimmed || (trimmed.startsWith("#") && !trimmed.startsWith("\\#"))) return null;
  let pattern = line;
  let negated = false;
  if (pattern.startsWith("!")) {
    negated = true;
    pattern = pattern.slice(1);
  } else if (pattern.startsWith("\\!")) {
    pattern = pattern.slice(1);
  }
  if (pattern.startsWith("/")) pattern = pattern.slice(1);
  const prefixed = `${prefix}${pattern}`;
  return negated ? `!${prefixed}` : prefixed;
}

function addIgnoreRules(ig: Ignore, dir: string, root: string) {
  const relativeDir = path.relative(root, dir);
  const prefix = relativeDir ? `${toPosix(relativeDir)}/` : "";
  for (const name of IGNORE_FILE_NAMES) {
    try {
      const patterns = fs.readFileSync(path.join(dir, name), "utf8").split(/\r?\n/)
        .map((line) => prefixIgnorePattern(line, prefix))
        .filter((line): line is string => Boolean(line));
      if (patterns.length) ig.add(patterns);
    } catch {
      /* no such file */
    }
  }
}

function validateName(name: string): string[] {
  const errors: string[] = [];
  if (name.length > MAX_NAME_LENGTH) errors.push(`name exceeds ${MAX_NAME_LENGTH} characters (${name.length})`);
  if (!/^[a-z0-9-]+$/.test(name)) errors.push("name contains invalid characters (must be lowercase a-z, 0-9, hyphens only)");
  if (name.startsWith("-") || name.endsWith("-")) errors.push("name must not start or end with a hyphen");
  if (name.includes("--")) errors.push("name must not contain consecutive hyphens");
  return errors;
}

function loadSkillFile(filePath: string, diagnostics: SkillDiagnostic[]): Skill | null {
  const declared = path.basename(filePath) === "SKILL.md";
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    diagnostics.push({ type: "warning", message: (error as Error).message, path: filePath });
    return null;
  }
  let frontmatter: Record<string, unknown>;
  try {
    ({ frontmatter } = parseFrontmatter(raw));
  } catch (error) {
    if (declared) diagnostics.push({ type: "warning", message: (error as Error).message, path: filePath });
    return null;
  }
  const description = frontmatter.description;
  const hasDescription = typeof description === "string" && description.trim() !== "";
  if (!declared && !hasDescription) return null;
  if (!hasDescription) diagnostics.push({ type: "warning", message: "description is required", path: filePath });
  else if (description.length > MAX_DESCRIPTION_LENGTH) {
    diagnostics.push({ type: "warning", message: `description exceeds ${MAX_DESCRIPTION_LENGTH} characters (${description.length})`, path: filePath });
  }
  const baseDir = path.dirname(filePath);
  const name = (typeof frontmatter.name === "string" && frontmatter.name) || path.basename(baseDir);
  for (const message of validateName(name)) diagnostics.push({ type: "warning", message, path: filePath });
  if (!hasDescription) return null;
  return { name, description: description as string, filePath, baseDir, disableModelInvocation: frontmatter["disable-model-invocation"] === true };
}

/**
 * A directory with SKILL.md is a skill and is not searched further; otherwise
 * its .md files (top level only) are standalone skills, and its subfolders are
 * searched (not dot folders or node_modules, honoring .gitignore/.ignore/.fdignore).
 */
function loadDir(dir: string, includeRootFiles: boolean, diagnostics: SkillDiagnostic[], ig: Ignore = ignore(), root = dir): Skill[] {
  if (!fs.existsSync(dir)) return [];
  addIgnoreRules(ig, dir, root);
  const skills: Skill[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return skills;
  }
  const isKind = (entry: fs.Dirent, full: string) => {
    if (!entry.isSymbolicLink()) return { file: entry.isFile(), dir: entry.isDirectory() };
    try {
      const stat = fs.statSync(full);
      return { file: stat.isFile(), dir: stat.isDirectory() };
    } catch {
      return { file: false, dir: false };
    }
  };
  const skillFile = entries.find((entry) => entry.name === "SKILL.md");
  if (skillFile) {
    const full = path.join(dir, "SKILL.md");
    if (isKind(skillFile, full).file && !ig.ignores(toPosix(path.relative(root, full)))) {
      const skill = loadSkillFile(full, diagnostics);
      if (skill) skills.push(skill);
      return skills;
    }
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    const kind = isKind(entry, full);
    const relative = toPosix(path.relative(root, full));
    if (ig.ignores(kind.dir ? `${relative}/` : relative)) continue;
    if (kind.dir) {
      skills.push(...loadDir(full, false, diagnostics, ig, root));
    } else if (kind.file && includeRootFiles && entry.name.endsWith(".md")) {
      const skill = loadSkillFile(full, diagnostics);
      if (skill) skills.push(skill);
    }
  }
  return skills;
}

/** Where installed skills are found: the agent directory's and the Agent Skills standard location. */
export function installedSkillDirs(capySparkDir: string): string[] {
  return [path.join(capySparkDir, "skills"), path.join(os.homedir(), ".agents", "skills")];
}

/**
 * Load skills: installed ones first (when `installed`), then the given
 * directories. The first skill with a name wins; the same file reached twice
 * (symlinks) counts once.
 */
export function loadSkills(options: { capySparkDir: string; dirs: string[]; installed: boolean }): { skills: Skill[]; diagnostics: SkillDiagnostic[] } {
  const diagnostics: SkillDiagnostic[] = [];
  const byName = new Map<string, Skill>();
  const seen = new Set<string>();
  const add = (skills: Skill[]) => {
    for (const skill of skills) {
      let real = skill.filePath;
      try {
        real = fs.realpathSync(skill.filePath);
      } catch {
        /* keep the path */
      }
      if (seen.has(real)) continue;
      const existing = byName.get(skill.name);
      if (existing) {
        diagnostics.push({ type: "collision", message: `name "${skill.name}" collision (kept ${existing.filePath})`, path: skill.filePath });
        continue;
      }
      byName.set(skill.name, skill);
      seen.add(real);
    }
  };
  if (options.installed) for (const dir of installedSkillDirs(options.capySparkDir)) add(loadDir(dir, true, diagnostics));
  for (const dir of options.dirs) {
    if (!fs.existsSync(dir)) {
      diagnostics.push({ type: "warning", message: "skill path does not exist", path: dir });
      continue;
    }
    if (fs.statSync(dir).isDirectory()) add(loadDir(dir, true, diagnostics));
    else if (dir.endsWith(".md")) {
      const skill = loadSkillFile(dir, diagnostics);
      if (skill) add([skill]);
    }
  }
  return { skills: [...byName.values()], diagnostics };
}

const escapeXml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

/**
 * The skills section of the system prompt, exactly as pi writes it.
 * `reader`: the tool that loads skill files ("read", "bash"), or "indirect".
 */
export function formatSkillsForPrompt(skills: Skill[], reader: "read" | "bash" | "indirect" = "read"): string {
  const visible = skills.filter((skill) => !skill.disableModelInvocation);
  if (!visible.length) return "";
  const lines = [
    "\n\nThe following skills provide specialized instructions for specific tasks.",
    reader === "read"
      ? "Use the read tool to load a skill's file when the task matches its description."
      : reader === "bash"
        ? "Use bash to load a skill's file when the task matches its description."
        : "Load a skill's file when the task matches its description.",
    "Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
    "",
    "<available_skills>",
  ];
  for (const skill of visible) {
    lines.push("  <skill>");
    lines.push(`    <name>${escapeXml(skill.name)}</name>`);
    lines.push(`    <description>${escapeXml(skill.description)}</description>`);
    lines.push(`    <location>${escapeXml(skill.filePath)}</location>`);
    lines.push("  </skill>");
  }
  lines.push("</available_skills>");
  return lines.join("\n");
}

/**
 * `/skill:name args` → the skill's body (as pi's _expandSkillCommand); other
 * text, and unknown skills, unchanged.
 */
export function expandSkillCommand(text: string, skills: Skill[], onError?: (skill: string, error: string) => void): string {
  if (!text.startsWith("/skill:")) return text;
  const space = text.indexOf(" ");
  const name = space === -1 ? text.slice(7) : text.slice(7, space);
  const args = space === -1 ? "" : text.slice(space + 1).trim();
  const skill = skills.find((candidate) => candidate.name === name);
  if (!skill) return text;
  let content: string;
  try {
    content = fs.readFileSync(skill.filePath, "utf8");
  } catch (error) {
    // As pi: report it and send the message as written (a skill removed or renamed meanwhile).
    onError?.(skill.name, error instanceof Error ? error.message : String(error));
    return text;
  }
  const body = parseFrontmatter(content).body.trim();
  const block = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
  return args ? `${block}\n\n${args}` : block;
}
