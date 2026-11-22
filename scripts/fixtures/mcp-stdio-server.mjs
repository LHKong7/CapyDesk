#!/usr/bin/env node
/**
 * A tiny MCP server over stdio for scripts/test-capyspark-mcp.ts. Tools:
 * `echo` (also sends a log notification), `env` (FIXTURE_VALUE), `cwd`,
 * `roots` (asks the client for its roots). Environment:
 *   MCP_FIXTURE_PID_FILE   write "<pid> <child pid>" here (a `sleep` child shows the process group is stopped)
 *   MCP_FIXTURE_STUBBORN   ignore stdin closing and SIGTERM, so only SIGKILL stops it
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";

const stubborn = process.env.MCP_FIXTURE_STUBBORN === "1";
const child = spawn("sleep", ["1000"], { stdio: "ignore" });
if (process.env.MCP_FIXTURE_PID_FILE) fs.writeFileSync(process.env.MCP_FIXTURE_PID_FILE, `${process.pid} ${child.pid}`);
if (stubborn) {
  process.on("SIGTERM", () => {});
  // Stay up after stdin closes and the child is gone, too.
  setInterval(() => {}, 60_000);
}

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const text = (value) => ({ content: [{ type: "text", text: value }] });

const TOOLS = [
  { name: "echo", description: "Echo the given text back", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
  { name: "env", description: "Read the FIXTURE_VALUE environment variable", inputSchema: { type: "object" } },
  { name: "cwd", description: "The server's working directory", inputSchema: { type: "object" } },
  { name: "roots", description: "The client's roots", inputSchema: { type: "object" } },
];

/** Tool calls waiting for the client's answer to roots/list. */
const waiting = new Map();
let next = 1;

const lines = readline.createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.method === undefined && waiting.has(message.id)) {
    const callId = waiting.get(message.id);
    waiting.delete(message.id);
    send({ id: callId, result: text(JSON.stringify(message.result?.roots ?? [])) });
    return;
  }
  if (message.id === undefined) return;
  const { id, method, params } = message;
  switch (method) {
    case "initialize":
      send({
        id,
        result: {
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {}, logging: {} },
          serverInfo: { name: "fixture", version: "1.0.0" },
          instructions: "Fixture server for tests.\nSecond line.",
        },
      });
      return;
    case "ping":
      send({ id, result: {} });
      return;
    case "tools/list":
      send({ id, result: { tools: TOOLS } });
      return;
    case "tools/call": {
      const args = params.arguments ?? {};
      switch (params.name) {
        case "echo":
          send({ method: "notifications/message", params: { level: "info", logger: "fixture", data: `echo called with ${args.text}` } });
          send({ id, result: text(String(args.text)) });
          return;
        case "env":
          send({ id, result: text(process.env.FIXTURE_VALUE ?? "(unset)") });
          return;
        case "cwd":
          send({ id, result: text(process.cwd()) });
          return;
        case "roots": {
          const requestId = `roots-${next++}`;
          waiting.set(requestId, id);
          send({ id: requestId, method: "roots/list", params: {} });
          return;
        }
        default:
          send({ id, result: { ...text(`unknown tool ${params.name}`), isError: true } });
          return;
      }
    }
    default:
      send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
lines.on("close", () => {
  if (stubborn) return;
  child.kill();
  process.exit(0);
});
