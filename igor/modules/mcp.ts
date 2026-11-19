/**
 * MCP servers (docs/agent-runtime-design.md, "MCP"). Placeholder until the
 * MCP module lands: no servers.
 */
import type { IgorModule, ModuleContext } from "./types";

export function mcpModule(context: ModuleContext): IgorModule | null {
  void context;
  return null;
}
