/**
 * The pi engine (`pi --mode rpc` with agent/extension.ts) behind the common
 * agent-process interface (lib/agent/agent-process.ts).
 *
 * pi's RPC client cannot answer extension UI requests, which we need for
 * in-chat approvals, so this is our own minimal JSONL client. It also adapts
 * pi to the protocol Igor speaks: the extension's dialogs whose titles carry
 * JSON (APPROVAL_TITLE_PREFIX, SERVER_TITLE_PREFIX) become typed host requests,
 * other dialogs become `dialog` requests, and `notify` becomes a `notice` event.
 */
import fs from "node:fs";
import path from "node:path";

import { JsonlProcess, type AgentProcess } from "./agent-process";
import { APPROVAL_TITLE_PREFIX, SERVER_TITLE_PREFIX, type ServerRequest } from "./approval-shared";
import type { HostReply, HostRequest, PermissionChoice } from "./igor-protocol";

type Json = Record<string, unknown>;

export interface PiProcessOptions {
  cwd: string;
  args: string[];
  env: Record<string, string | undefined>;
}

/** Resolve pi's CLI entry point (overridable with ANYWHERE_PI_CLI). */
export function resolvePiCli(): string {
  if (process.env.ANYWHERE_PI_CLI) return process.env.ANYWHERE_PI_CLI;
  const local = path.join(
    process.cwd(),
    "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
  );
  if (fs.existsSync(local)) return local;
  throw new Error(
    "Cannot find @earendil-works/pi-coding-agent. Run `npm install`, or set ANYWHERE_PI_CLI.",
  );
}

/** How a pi dialog is answered: what the open request expects back. */
type OpenRequest =
  | { kind: "server" }
  | { kind: "permission"; options: string[]; choices: PermissionChoice[] }
  | { kind: "dialog"; method: string };

/** The choice an approval option of agent/approval.ts stands for. */
function optionChoice(option: string): PermissionChoice {
  if (option === "拒绝") return "deny";
  if (option.startsWith("本次会话都允许")) return "allow_session";
  return "allow";
}

export class PiProcess extends JsonlProcess implements AgentProcess {
  readonly engine = "pi" as const;
  private open = new Map<string, OpenRequest>();

  constructor(options: PiProcessOptions) {
    super({ entry: resolvePiCli(), args: ["--mode", "rpc", ...options.args], cwd: options.cwd, env: options.env, label: "pi" });
  }

  /** pi accepts commands as soon as it runs; the first `get_state` doubles as the readiness wait. */
  async start() {
    this.spawnChild();
  }

  protected onClosed() {
    this.open.clear();
  }

  protected route(record: Json) {
    if (record.type === "extension_ui_request") {
      this.onUIRequest(record);
      return;
    }
    this.emit("event", record);
  }

  private onUIRequest(request: Json) {
    const id = String(request.id);
    const method = String(request.method);
    const title = String(request.title ?? "");

    if (method === "notify") {
      const level = request.notifyType === "error" || request.notifyType === "warning" ? request.notifyType : "info";
      this.emit("event", { type: "notice", level, message: String(request.message ?? "") });
      return;
    }
    if (method === "input" && title.startsWith(SERVER_TITLE_PREFIX)) {
      let parsed: ServerRequest;
      try {
        parsed = JSON.parse(title.slice(SERVER_TITLE_PREFIX.length)) as ServerRequest;
      } catch {
        this.respondUI({ id, value: JSON.stringify({ ok: false, error: "unreadable request" }) });
        return;
      }
      this.open.set(id, { kind: "server" });
      this.emit("host_request", { id, request: { kind: "server", request: parsed } });
      return;
    }
    if (!["select", "confirm", "input", "editor"].includes(method)) return; // TUI-only widgets.

    const options = Array.isArray(request.options) ? request.options.map(String) : undefined;
    if (method === "select" && title.startsWith(APPROVAL_TITLE_PREFIX) && options?.length) {
      try {
        const info = JSON.parse(title.slice(APPROVAL_TITLE_PREFIX.length)) as Json;
        const choices = options.map(optionChoice);
        const hostRequest: HostRequest = {
          kind: "permission",
          toolCallId: String(info.toolCallId),
          toolName: String(info.toolName),
          args: (info.args && typeof info.args === "object" ? info.args : {}) as Record<string, unknown>,
          reason: "approval",
          title: String(info.title ?? "允许 Agent 执行这个操作吗？"),
          choices,
        };
        this.open.set(id, { kind: "permission", options, choices });
        this.emit("host_request", { id, request: hostRequest });
        return;
      } catch {
        /* shown as a plain dialog */
      }
    }
    this.open.set(id, { kind: "dialog", method });
    this.emit("host_request", {
      id,
      request: {
        kind: "dialog",
        method: method as "select" | "confirm" | "input" | "editor",
        title,
        message: typeof request.message === "string" ? request.message : undefined,
        options,
        placeholder: typeof request.placeholder === "string" ? request.placeholder : undefined,
        timeout: typeof request.timeout === "number" ? request.timeout : undefined,
      },
    });
  }

  respondHost(id: string, reply: HostReply) {
    const open = this.open.get(id);
    if (!open) return;
    this.open.delete(id);
    if ("cancelled" in reply) {
      this.respondUI({ id, cancelled: true });
      return;
    }
    if (open.kind === "server" && "server" in reply) {
      this.respondUI({ id, value: JSON.stringify(reply.server) });
    } else if (open.kind === "permission" && "choice" in reply) {
      const index = open.choices.indexOf(reply.choice);
      if (index === -1) this.respondUI({ id, cancelled: true });
      else this.respondUI({ id, value: open.options[index] });
    } else if (open.kind === "dialog" && ("value" in reply || "confirmed" in reply)) {
      this.respondUI({ id, value: reply.value, confirmed: reply.confirmed });
    } else {
      this.respondUI({ id, cancelled: true });
    }
  }

  /** Answer an `extension_ui_request` directly. */
  respondUI(response: { id: string; value?: string; confirmed?: boolean; cancelled?: boolean }) {
    const record: Json = { type: "extension_ui_response", id: response.id };
    if (response.cancelled) record.cancelled = true;
    else if (response.confirmed !== undefined) record.confirmed = response.confirmed;
    else record.value = response.value ?? "";
    try {
      this.write(record);
    } catch {
      /* pi already gone */
    }
  }
}
