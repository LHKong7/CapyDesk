/**
 * CapySpark's built-in tools (docs/agent-runtime-design.md, "内置工具"), in pi's
 * order: read, bash, edit, write, then grep, find, ls.
 */
import { createBashTool } from "./bash";
import { createEditTool } from "./edit";
import { createFindTool, type FindToolOptions } from "./find";
import { createGrepTool, type GrepToolOptions } from "./grep";
import { createLsTool } from "./ls";
import { createReadTool } from "./read";
import type { ToolDef } from "./types";
import { createWriteTool } from "./write";

export const BUILTIN_TOOL_NAMES = ["read", "bash", "edit", "write", "grep", "find", "ls"] as const;

export type BuiltinToolName = (typeof BUILTIN_TOOL_NAMES)[number];

export interface BuiltinToolOptions {
  grep?: GrepToolOptions;
  find?: FindToolOptions;
}

export function createBuiltinTools(options: BuiltinToolOptions = {}): ToolDef[] {
  return [
    createReadTool(),
    createBashTool(),
    createEditTool(),
    createWriteTool(),
    createGrepTool(options.grep),
    createFindTool(options.find),
    createLsTool(),
  ];
}

export { createBashTool, createEditTool, createFindTool, createGrepTool, createLsTool, createReadTool, createWriteTool };
