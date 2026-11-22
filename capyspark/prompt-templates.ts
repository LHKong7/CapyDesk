/**
 * Prompt templates, as pi has them (pi-coding-agent's prompt-templates.js,
 * MIT): Markdown files in `<capySparkDir>/prompts/`; a prompt `/name args` becomes
 * the file's text with the arguments put in ($1, $@, $ARGUMENTS,
 * ${N:-default}, ${@:N}, ${@:N:L}). Like pi as CapyDesk ran it
 * (`--no-approve`), a working directory's own `.pi/prompts` are not read.
 */
import fs from "node:fs";
import path from "node:path";

import { parseFrontmatter } from "./skills";

export interface PromptTemplate {
  name: string;
  description: string;
  argumentHint?: string;
  content: string;
  filePath: string;
}

/** pi's parseCommandArgs: bash-style arguments; quotes only open at the start of one. */
export function parseCommandArgs(argsString: string): string[] {
  const args: string[] = [];
  let current = "";
  let hasToken = false;
  let inQuote: string | null = null;
  let quoteStart = 0;
  for (let i = 0; i < argsString.length; i++) {
    const char = argsString[i];
    if (inQuote) {
      if (char === "\\" && argsString[i + 1] === inQuote) {
        current += inQuote;
        i++;
      } else if (char === inQuote) {
        inQuote = null;
      } else {
        current += char;
      }
    } else if ((char === '"' || char === "'") && !hasToken) {
      inQuote = char;
      quoteStart = i;
      hasToken = true;
    } else if (/\s/.test(char)) {
      if (hasToken) {
        args.push(current);
        current = "";
        hasToken = false;
      }
    } else {
      current += char;
      hasToken = true;
    }
    if (inQuote && i === argsString.length - 1) {
      // An unclosed quote is text: read again from it.
      inQuote = null;
      current = argsString[quoteStart];
      i = quoteStart;
    }
  }
  if (hasToken) args.push(current);
  return args;
}

/** pi's substituteArgs; values are not substituted again. */
export function substituteArgs(content: string, args: string[]): string {
  const allArgs = args.join(" ");
  return content.replace(
    /\$\{(\d+|ARGUMENTS|@):-([^}]*)\}|\$\{@:(\d+)(?::(\d+))?\}|\$(ARGUMENTS|@|\d+)/g,
    (_match, defaultTarget: string | undefined, defaultValue: string | undefined, sliceStart: string | undefined, sliceLength: string | undefined, simple: string | undefined) => {
      if (defaultTarget) {
        const value = defaultTarget === "@" || defaultTarget === "ARGUMENTS" ? allArgs : args[parseInt(defaultTarget, 10) - 1];
        return value ? value : (defaultValue ?? "");
      }
      if (sliceStart) {
        const start = Math.max(0, parseInt(sliceStart, 10) - 1);
        return sliceLength ? args.slice(start, start + parseInt(sliceLength, 10)).join(" ") : args.slice(start).join(" ");
      }
      if (simple === "ARGUMENTS" || simple === "@") return allArgs;
      return args[parseInt(simple!, 10) - 1] ?? "";
    },
  );
}

function loadTemplate(filePath: string): PromptTemplate | null {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  let frontmatter: Record<string, unknown>;
  let body: string;
  try {
    ({ frontmatter, body } = parseFrontmatter(raw));
  } catch {
    return null;
  }
  let description = typeof frontmatter.description === "string" ? frontmatter.description : "";
  if (!description) {
    const firstLine = body.split("\n").find((line) => line.trim());
    if (firstLine) description = firstLine.length > 60 ? `${firstLine.slice(0, 60)}...` : firstLine;
  }
  const hint = frontmatter["argument-hint"];
  return {
    name: path.basename(filePath).replace(/\.md$/, ""),
    description,
    ...(typeof hint === "string" && hint ? { argumentHint: hint } : {}),
    content: body,
    filePath,
  };
}

/** The `.md` files of one directory (not recursive; symlinks to files count). */
function loadDir(dir: string): PromptTemplate[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const templates: PromptTemplate[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    let isFile = entry.isFile();
    if (entry.isSymbolicLink()) {
      try {
        isFile = fs.statSync(full).isFile();
      } catch {
        continue;
      }
    }
    if (!isFile || !entry.name.endsWith(".md")) continue;
    const template = loadTemplate(full);
    if (template) templates.push(template);
  }
  return templates;
}

/** pi's loadPromptTemplates for the user's directory: `<capySparkDir>/prompts/*.md`. */
export function loadPromptTemplates(capySparkDir: string): PromptTemplate[] {
  return loadDir(path.join(capySparkDir, "prompts"));
}

/** pi's expandPromptTemplate: `/name args` becomes the template; anything else stays as it is. */
export function expandPromptTemplate(text: string, templates: PromptTemplate[]): string {
  if (!text.startsWith("/")) return text;
  const match = text.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
  if (!match) return text;
  const template = templates.find((candidate) => candidate.name === match[1]);
  return template ? substituteArgs(template.content, parseCommandArgs(match[2] ?? "")) : text;
}
