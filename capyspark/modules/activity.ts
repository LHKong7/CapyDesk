/**
 * What file tools did, made visible and recorded, as CapyDesk's pi extension
 * did: `[read]`, `[write]` and `[edit]` lines (with a colored diff) in
 * the Agent Terminal, denied actions noted there too, and reads and changes
 * reported to the server's change records (lib/workspace/activity.ts).
 */
import type { ActivityReply, ActivityRequest } from "../../lib/agent/approval-shared";
import { describeTool } from "../../lib/agent/tool-meta";
import { realpathDeep, toolTarget } from "../../lib/workspace/paths";
import type { DeniedAction } from "./permission";
import type { CapySparkModule, ModuleContext } from "./types";

/** Document tools that change files (capyspark/modules/documents.ts). */
const DOCUMENT_WRITES = new Set(["edit_document", "edit_spreadsheet", "create_document"]);

/** Somewhere to print a line in the Agent Terminal. */
export interface TerminalNotes {
  note(text: string): Promise<void>;
}

function colorDiff(diff: string) {
  return diff
    .split("\n")
    .slice(0, 60)
    .map((line) => (line.startsWith("+") ? `\x1b[32m${line}\x1b[0m` : line.startsWith("-") ? `\x1b[31m${line}\x1b[0m` : line))
    .join("\n");
}

/** Tell the server about reads and changes. Best effort. */
export function reportActivity(context: ModuleContext, request: ActivityRequest) {
  void context.host.server<ActivityReply>(request, { ok: true }).catch(() => {});
}

/** A denied action, for someone watching only the desktop. */
export function deniedNote({ toolName, input, by, reason }: DeniedAction): string {
  const { label, summary } = describeTool(toolName, input);
  const what = toolName === "bash" ? `$ ${String(input.command ?? "")}` : `${label} ${summary}`;
  const who = by === "user" ? "用户拒绝" : by === "boundary" ? "超出工作区" : "自审拒绝";
  return `\x1b[1;31m[denied]\x1b[0m ${what}\n\x1b[31m  ${who}${reason ? `：${reason}` : ""}\x1b[0m`;
}

export function activityModule(context: ModuleContext, terminal: TerminalNotes): CapySparkModule {
  const absolute = (tool: string, input: unknown) => {
    if (typeof input !== "string" || !input) return null;
    try {
      return realpathDeep(toolTarget(tool, input, context.config.cwd));
    } catch {
      return null;
    }
  };
  return {
    name: "activity",
    async afterToolCall(call, result, isError) {
      const file = typeof call.args.path === "string" ? call.args.path : "";
      const target = isError ? null : absolute(call.tool.name, file);
      let note: string | null = null;
      if (call.tool.name === "edit" && !isError) {
        const diff = (result.details as { diff?: string } | undefined)?.diff ?? "";
        note = `\x1b[1;33m[edit]\x1b[0m ${file}\n${colorDiff(diff)}`;
        if (target) reportActivity(context, { op: "files_changed", paths: [target], tool: "edit" });
      } else if (call.tool.name === "write" && !isError) {
        note = `\x1b[1;33m[write]\x1b[0m ${file}`;
        if (target) reportActivity(context, { op: "files_changed", paths: [target], tool: "write" });
      } else if (call.tool.name === "read" || call.tool.name === "read_document") {
        note = `\x1b[2m[${call.tool.name}] ${file}\x1b[0m`;
        if (target) reportActivity(context, { op: "file_read", path: target });
      } else if (DOCUMENT_WRITES.has(call.tool.name) && !isError) {
        const text = result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
        note = `\x1b[1;33m[${call.tool.name}]\x1b[0m ${file}\n${colorDiff(text.split("\n").slice(1).join("\n").trim())}`;
        if (target) reportActivity(context, { op: "files_changed", paths: [target], tool: call.tool.name });
      }
      if (note) terminal.note(note).catch(() => {});
      return undefined;
    },
  };
}
