import { allowsSudoTool } from "../../lib/agent/agent-config";
import { validateSudoInput } from "../../lib/agent/sudo-shared";
import { parseTaskInstanceId } from "../../lib/tasks/task-config";
import type { ToolDef } from "../tools/types";
import { recordReview } from "./permission";
import type { CapySparkModule, ModuleContext } from "./types";

export function sudoModule({ config, host, session }: ModuleContext): CapySparkModule | null {
  if (config.sudo !== true || !allowsSudoTool(config.tools) || config.selfTest || config.agent.groupId || parseTaskInstanceId(config.agent.id)) {
    return null;
  }

  const tool: ToolDef<{ command: string; reason: string }, { exitCode: number | null }> = {
    name: "sudo",
    label: "以管理员身份执行",
    description: "Request the user's approval for one non-interactive Bash command or script. If approved, the server runs it as root with / as the starting directory. Supply the script itself, without a sudo prefix, and explain why it needs root privileges.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Non-interactive Bash command or script without a sudo prefix. The starting directory is /." },
        reason: { type: "string", description: "Explain why this specific action needs root privileges in the user's language." },
      },
      required: ["command", "reason"],
      additionalProperties: false,
    },
    access: "exec",
    approval: "signed",
    executionMode: "sequential",
    promptSnippet: "Request manual approval to run a non-interactive Bash command or script as root.",
    promptGuidelines: [
      "Use the sudo tool whenever a shell command needs administrator privileges. Use bash for ordinary commands.",
      "Never ask the user for credentials or include them in a command. If the user declines an administrator command, do not retry it without a new request from them.",
    ],
    async execute(toolCallId, { command, reason }, { signal }) {
      const error = validateSudoInput(command, reason);
      if (error) throw new Error(error);

      const reply = await host.request({ kind: "sudo", toolCallId, command, reason }, signal);
      const result = "sudo" in reply ? reply.sudo : undefined;
      // A disconnect after submission leaves the verifier's decision unknown.
      // The tool error explains what happened. Do not log a false rejection.
      if (result?.approved !== null) {
        recordReview(session, {
          toolCallId,
          toolName: "sudo",
          mode: "user",
          decision: result?.approved ? "allow" : "deny",
          ...(result?.approved ? {} : { reason: result?.output || "已取消" }),
        });
      }

      const exitCode = result?.exitCode ?? null;
      if (!result?.approved) {
        const text = result?.output || (result ? "The administrator command was not approved." : "The administrator command request was cancelled.");
        return { content: [{ type: "text", text }], details: { exitCode }, isError: true };
      }

      if (exitCode === 0) {
        return { content: [{ type: "text", text: result.output || "(no output)" }], details: { exitCode } };
      }

      const status = exitCode === null ? "The administrator command did not return an exit code." : `The administrator command exited with code ${exitCode}.`;
      const text = result.output ? `${result.output}\n${status}` : status;
      return { content: [{ type: "text", text }], details: { exitCode }, isError: true };
    },
  };
  return { name: "sudo", tools: () => [tool] };
}
