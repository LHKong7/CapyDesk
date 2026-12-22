/**
 * Which tools an agent gets (its profile's `tools`), apart from the session so
 * modules can ask too (capyspark/modules/documents.ts) without loading it.
 */
import {
  allowsSudoTool,
  BROWSER_READ_TOOLS,
  BROWSER_TOOLS,
  DOCUMENT_TOOLS,
  KNOWLEDGE_TOOLS,
  matchesToolPattern,
  MEMORY_TOOLS,
  PROFILE_TOOLS,
  RECALL_TOOLS,
  SESSION_TOOLS,
  SUBSESSION_TOOLS,
} from "../../lib/agent/agent-config";
import type { CapySparkConfig } from "../../lib/agent/capyspark-protocol";
import type { ToolDef } from "./types";

const PRESETS: Record<string, string[]> = {
  terminal: [
    "read", "bash", "edit", "write", ...DOCUMENT_TOOLS, ...BROWSER_TOOLS, ...KNOWLEDGE_TOOLS,
    ...SESSION_TOOLS, ...SUBSESSION_TOOLS, ...MEMORY_TOOLS, ...RECALL_TOOLS, ...PROFILE_TOOLS,
  ],
  // Reading the web is reading: pages opened by URL, read, scrolled and seen, but nothing clicked or typed.
  // The knowledge tools only read; a note to another session of the agent, to its own memory or a proposal for the user profile changes no file.
  readonly: [
    "read", "grep", "find", "ls", "screenshot", "read_document",
    ...BROWSER_READ_TOOLS, ...KNOWLEDGE_TOOLS, ...SESSION_TOOLS, ...MEMORY_TOOLS, ...RECALL_TOOLS, ...PROFILE_TOOLS,
  ],
};

/** The MCP module's own tools (capyspark/modules/mcp.ts), which count as MCP tools here, as in pi. */
const MCP_RESOURCE_TOOLS = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);
const MCP_TOOL_SEARCH = "tool_search";

/**
 * The tools an agent gets, with pi's `--tools` rules: a preset or list is an
 * allowlist with `*` patterns; MCP tools (and the resource tools) stay unless
 * an entry starts with `mcp__`. `tool_search` always stays, as pi turns it on
 * itself: it exists only while deferred MCP tools do.
 */
export function selectTools(all: ToolDef[], selection: CapySparkConfig["tools"]): ToolDef[] {
  if (!selection || ("preset" in selection && selection.preset === "full")) return all;
  const names = "preset" in selection ? PRESETS[selection.preset] ?? [] : selection.custom;
  const filtersMcp = names.some((name) => name.startsWith("mcp__"));
  return all.filter((tool) => {
    if (tool.name === MCP_TOOL_SEARCH) return true;
    if (tool.name === "sudo") return allowsSudoTool(selection);
    if ((tool.name.startsWith("mcp__") || MCP_RESOURCE_TOOLS.has(tool.name)) && !filtersMcp) return true;
    return names.some((pattern) => matchesToolPattern(pattern, tool.name));
  });
}
