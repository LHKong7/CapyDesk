/**
 * The skill library (server-only): Agent Skills directories under
 * `<stateDir>/skills/<name>/` (SKILL.md plus optional scripts/, references/,
 * assets/). Agents load the ones their profile lists (`--skill <dir>`).
 *
 * Skills come from the web editor or an upload (a .zip with one skill, or a
 * single SKILL.md). The `allowed-tools` field is removed: skills never
 * pre-approve anything in anywhere; approvals stay with the agent's mode.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { isSkillName } from "./agent-config";
import { skillsDir } from "./profile";
import type { SkillDetail, SkillInput } from "./protocol";
import { readZip } from "./zip";

export const SKILL_LIMITS = { description: 1024, body: 256 * 1024, markdownUpload: 512 * 1024, zipUpload: 10 * 1024 * 1024 };

const SKILL_FILE = "SKILL.md";
const STRIPPED_FIELDS = new Set(["allowed-tools"]);

export interface ParsedSkill {
  name?: string;
  description?: string;
  body: string;
  /** Other frontmatter fields, verbatim, in order (key and its lines). */
  extra: { key: string; lines: string[] }[];
}

function unquote(value: string): string {
  const text = value.trim();
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    try {
      return JSON.parse(text);
    } catch {
      return text.slice(1, -1);
    }
  }
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) return text.slice(1, -1).replace(/''/g, "'");
  return text;
}

/** Read the frontmatter fields anywhere needs; keep everything else as it was. */
export function parseSkillMarkdown(source: string): ParsedSkill {
  const text = source.replace(/^﻿/, "").replace(/\r\n/g, "\n");
  const match = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text);
  if (!match) return { body: text, extra: [] };
  const blocks: { key: string; lines: string[] }[] = [];
  for (const line of match[1].split("\n")) {
    const key = /^([A-Za-z0-9_-]+):(?:\s|$)/.exec(line);
    if (key) blocks.push({ key: key[1], lines: [line] });
    else if (blocks.length) blocks.at(-1)!.lines.push(line);
  }
  const value = (block: { key: string; lines: string[] } | undefined) => {
    if (!block) return undefined;
    const first = block.lines[0].slice(block.key.length + 1).trim();
    const rest = block.lines.slice(1).map((line) => line.trim()).filter(Boolean);
    if (/^[|>][-+0-9]*$/.test(first)) return rest.join(first.startsWith(">") ? " " : "\n").trim();
    return [unquote(first), ...rest].join(" ").trim();
  };
  return {
    name: value(blocks.find((block) => block.key === "name")),
    description: value(blocks.find((block) => block.key === "description")),
    body: text.slice(match[0].length).replace(/^\n+/, ""),
    extra: blocks.filter((block) => block.key !== "name" && block.key !== "description"),
  };
}

export function serializeSkill(skill: { name: string; description: string; body: string; extra?: ParsedSkill["extra"] }): string {
  const extra = (skill.extra ?? []).flatMap((block) => block.lines);
  return ["---", `name: ${skill.name}`, `description: ${JSON.stringify(skill.description)}`, ...extra, "---", "", skill.body.trimEnd(), ""].join("\n");
}

function validate(input: { name?: string; description?: string; body: string }): { name: string; description: string } {
  const name = input.name?.trim() ?? "";
  if (!isSkillName(name)) throw new Error("技能名只能用小写字母、数字和单个连字符，最多 64 个字符，例如 pdf-tools。");
  const description = (input.description ?? "").replace(/\s+/g, " ").trim();
  if (!description) throw new Error("请填写技能描述：说明它做什么、什么时候用。");
  if ([...description].length > SKILL_LIMITS.description) throw new Error(`技能描述最多 ${SKILL_LIMITS.description} 个字符。`);
  if (Buffer.byteLength(input.body) > SKILL_LIMITS.body) throw new Error("技能正文太长（最多 256 KiB）。");
  return { name, description };
}

/** Drop fields that would mean something we don't honor; report whether anything was removed. */
function strip(extra: ParsedSkill["extra"]) {
  const kept = extra.filter((block) => !STRIPPED_FIELDS.has(block.key));
  return { extra: kept, removedAllowedTools: kept.length !== extra.length };
}

function skillDir(stateDir: string, name: string): string {
  if (!isSkillName(name)) throw new Error(`技能名“${name}”无效。`);
  return path.join(skillsDir(stateDir), name);
}

export function skillExists(stateDir: string, name: string): boolean {
  return isSkillName(name) && fs.existsSync(path.join(skillDir(stateDir, name), SKILL_FILE));
}

function listFiles(dir: string, prefix = ""): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...listFiles(path.join(dir, entry.name), relative));
    else if (entry.isFile()) files.push(relative);
  }
  return files.sort();
}

/** Every skill in the library, by name. Broken directories are left out. */
export function listSkills(stateDir: string): { name: string; description: string; files: number }[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(skillsDir(stateDir)).filter(isSkillName).sort();
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    try {
      const parsed = parseSkillMarkdown(fs.readFileSync(path.join(skillDir(stateDir, name), SKILL_FILE), "utf8"));
      return [{ name, description: parsed.description ?? "", files: listFiles(skillDir(stateDir, name)).length }];
    } catch {
      return [];
    }
  });
}

export function readSkill(stateDir: string, name: string): SkillDetail {
  if (!skillExists(stateDir, name)) throw new Error("这个技能不存在。");
  const dir = skillDir(stateDir, name);
  const parsed = parseSkillMarkdown(fs.readFileSync(path.join(dir, SKILL_FILE), "utf8"));
  return {
    name,
    description: parsed.description ?? "",
    body: parsed.body,
    files: listFiles(dir).filter((file) => file !== SKILL_FILE),
  };
}

function writeFileAtomic(file: string, data: string | Buffer) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(temp, data);
  fs.renameSync(temp, file);
}

/**
 * Create a skill, or update the one named `previousName` (renaming its
 * directory when the name changed). Other frontmatter fields are kept.
 */
export function saveSkill(stateDir: string, input: SkillInput, previousName?: string): { name: string; removedAllowedTools: boolean } {
  const { name, description } = validate(input);
  const target = skillDir(stateDir, name);
  let extra: ParsedSkill["extra"] = [];
  if (previousName) {
    if (!skillExists(stateDir, previousName)) throw new Error("这个技能不存在。");
    const source = skillDir(stateDir, previousName);
    extra = parseSkillMarkdown(fs.readFileSync(path.join(source, SKILL_FILE), "utf8")).extra;
    if (previousName !== name) {
      if (fs.existsSync(target)) throw new Error(`已有名为 ${name} 的技能。`);
      fs.renameSync(source, target);
    }
  } else if (fs.existsSync(target)) {
    throw new Error(`已有名为 ${name} 的技能。`);
  }
  const stripped = strip(extra);
  writeFileAtomic(path.join(target, SKILL_FILE), serializeSkill({ name, description, body: input.body, extra: stripped.extra }));
  return { name, removedAllowedTools: stripped.removedAllowedTools };
}

/** Move a skill to `<stateDir>/trash/`. */
export function deleteSkill(stateDir: string, name: string) {
  if (!skillExists(stateDir, name)) throw new Error("这个技能不存在。");
  const trash = path.join(stateDir, "trash");
  fs.mkdirSync(trash, { recursive: true, mode: 0o700 });
  fs.renameSync(skillDir(stateDir, name), path.join(trash, `skill-${name}-${new Date().toISOString().replace(/[:.]/g, "-")}`));
}

/**
 * Add an uploaded skill: a .zip holding one skill (SKILL.md at its root or in
 * one top-level folder), or a single SKILL.md. Never replaces an existing skill.
 */
export function importSkill(stateDir: string, filename: string, data: Buffer): { name: string; removedAllowedTools: boolean } {
  const isZip = /\.zip$/i.test(filename) || data.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  let files: { path: string; data: Buffer }[];
  if (isZip) {
    if (data.length > SKILL_LIMITS.zipUpload) throw new Error("压缩包太大（最多 10 MiB）。");
    const entries = readZip(data);
    const roots = entries.filter((entry) => /^(?:[^/]+\/)?SKILL\.md$/.test(entry.path));
    if (roots.length !== 1) throw new Error("压缩包里需要正好一个技能：根目录或一个文件夹里有 SKILL.md。");
    const prefix = roots[0].path.slice(0, -SKILL_FILE.length);
    if (entries.some((entry) => !entry.path.startsWith(prefix))) throw new Error("压缩包里有技能文件夹以外的文件。");
    files = entries.map((entry) => ({ path: entry.path.slice(prefix.length), data: entry.data }));
  } else {
    if (data.length > SKILL_LIMITS.markdownUpload) throw new Error("SKILL.md 太大（最多 512 KiB）。");
    files = [{ path: SKILL_FILE, data }];
  }

  const main = files.find((file) => file.path === SKILL_FILE)!;
  const parsed = parseSkillMarkdown(main.data.toString("utf8"));
  const { name, description } = validate({ name: parsed.name, description: parsed.description, body: parsed.body });
  const target = skillDir(stateDir, name);
  if (fs.existsSync(target)) throw new Error(`已有名为 ${name} 的技能，请先删除它或改名后再上传。`);
  const stripped = strip(parsed.extra);

  // Assemble next to the library, then move into place in one step.
  const staging = path.join(skillsDir(stateDir), `.incoming-${randomBytes(6).toString("hex")}`);
  try {
    for (const file of files) {
      if (file.path === SKILL_FILE) continue;
      const destination = path.join(staging, file.path);
      if (!destination.startsWith(staging + path.sep)) throw new Error("压缩包里的路径无效。");
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.writeFileSync(destination, file.data);
    }
    fs.mkdirSync(staging, { recursive: true });
    fs.writeFileSync(path.join(staging, SKILL_FILE), serializeSkill({ name, description, body: parsed.body, extra: stripped.extra }));
    fs.renameSync(staging, target);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  return { name, removedAllowedTools: stripped.removedAllowedTools };
}
