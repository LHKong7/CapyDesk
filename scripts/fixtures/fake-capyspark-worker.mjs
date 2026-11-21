// A stand-in for capyspark/worker.ts (ANYWHERE_CAPYSPARK_ENTRY) for scripts/test-agent-lifecycle.ts:
// it speaks CapySpark's JSONL protocol and answers each prompt with a fixed text, like CapySpark:
// `prompt` is answered ("started") before the run's first event, and a prompt without
// `streamingBehavior` while a run is going is refused.
//
// Set in the server's environment before the agent starts:
//   FAKE_LOG           a file each command is appended to (with the process's pid)
//   FAKE_READY_DELAY   ms before saying `ready`
//   FAKE_START_DELAY   ms between answering `prompt` and `agent_start`
//   FAKE_RUN_MS        ms a run takes
//   FAKE_CRASH_ON      agent ids (comma-separated) whose process exits during a run
import fs from "node:fs";
import readline from "node:readline";

const log = process.env.FAKE_LOG;
const note = (record) => {
  if (log) fs.appendFileSync(log, `${JSON.stringify({ pid: process.pid, ...record })}\n`);
};
const out = (record) => process.stdout.write(`${JSON.stringify(record)}\n`);
const respond = (id, command, data = {}) => out({ type: "response", id, command, success: true, data });
const fail = (id, command, error) => out({ type: "response", id, command, success: false, error });

let agentId = "?";
let last = null;
let running = false;
note({ event: "spawned" });
setTimeout(() => out({ type: "ready", protocol: 1 }), Number(process.env.FAKE_READY_DELAY ?? 0));

function run(message) {
  running = true;
  setTimeout(() => {
    out({ type: "agent_start" });
    if ((process.env.FAKE_CRASH_ON ?? "").split(",").includes(agentId)) {
      setTimeout(() => process.exit(3), 50);
      return;
    }
    setTimeout(() => {
      last = `answer from ${agentId} to: ${message}`;
      const reply = { role: "assistant", content: [{ type: "text", text: last }] };
      out({ type: "message_start", message: reply });
      out({ type: "message_end", message: reply });
      out({ type: "agent_end" });
      running = false;
      out({ type: "agent_settled", aborted: false, report: { sessionId: "s1", turns: 1, stopReason: "stop" } });
    }, Number(process.env.FAKE_RUN_MS ?? 30));
  }, Number(process.env.FAKE_START_DELAY ?? 0));
}

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const command = JSON.parse(line);
  if (command.type === "host_response") return;
  note({
    event: "command",
    agentId,
    type: command.type,
    message: command.message,
    behavior: command.streamingBehavior,
    inject: command.type === "inject" ? command.messages?.[0]?.content : undefined,
  });
  switch (command.type) {
    case "init":
      agentId = command.config.agent.id;
      return respond(command.id, command.type, { sessionId: "s1" });
    case "get_state":
      return respond(command.id, command.type, { sessionId: "s1", isStreaming: running });
    case "get_available_models":
      return respond(command.id, command.type, { models: [] });
    case "get_entries":
      return respond(command.id, command.type, { entries: [], leafId: null });
    case "get_session_stats":
      return respond(command.id, command.type, { sessionId: "s1", tokens: { total: 0 }, cost: 0 });
    case "get_last_assistant_text":
      return respond(command.id, command.type, { text: last });
    case "prompt":
      if (running) {
        if (!command.streamingBehavior) return fail(command.id, command.type, "Agent is busy: send it as steer or followUp.");
        return respond(command.id, command.type, { disposition: "queued" });
      }
      respond(command.id, command.type, { disposition: "started" });
      return run(command.message);
    default:
      return respond(command.id, command.type);
  }
}).on("close", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
