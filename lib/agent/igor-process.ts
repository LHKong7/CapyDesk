/**
 * The Igor engine (igor/worker.ts) behind the common agent-process interface
 * (lib/agent/agent-process.ts). Igor speaks the protocol natively: it says
 * `ready`, receives its configuration with `init`, and sends typed host
 * requests. Server-only.
 */
import { JsonlProcess, type AgentProcess } from "./agent-process";
import { igorWorkerEntry } from "./igor-entry";
import type { HostReply, HostRequest, IgorConfig } from "./igor-protocol";

type Json = Record<string, unknown>;

export interface IgorProcessOptions {
  cwd: string;
  env: Record<string, string | undefined>;
  config: IgorConfig;
}

export class IgorProcess extends JsonlProcess implements AgentProcess {
  readonly engine = "igor" as const;
  private ready!: () => void;
  private readonly readyPromise: Promise<void>;
  private readonly config: IgorConfig;

  constructor(options: IgorProcessOptions) {
    const { entry, nodeArgs } = igorWorkerEntry();
    super({ entry, nodeArgs, args: [], cwd: options.cwd, env: options.env, label: "Igor" });
    this.config = options.config;
    this.readyPromise = new Promise((resolve) => {
      this.ready = resolve;
    });
  }

  /** Start Igor, wait until it listens, and hand it its configuration. */
  async start() {
    this.spawnChild();
    const exited = new Promise<never>((_, reject) => {
      this.once("exit", (exit) => reject(new Error(`Igor exited while starting.${exit.stderr ? `\n${exit.stderr}` : ""}`)));
    });
    exited.catch(() => {});
    const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Igor did not start in time.")), 60_000).unref?.());
    await Promise.race([this.readyPromise, exited, timeout]);
    await Promise.race([this.send({ type: "init", config: this.config as unknown as Json }, 60_000), exited]);
  }

  protected route(record: Json) {
    switch (record.type) {
      case "ready":
        this.ready();
        return;
      case "host_request":
        this.emit("host_request", { id: String(record.id), request: record.request as HostRequest });
        return;
      case "host_cancel":
        // Igor withdrew a request (its run was aborted): the card goes away.
        this.emit("event", { type: "host_request_cancelled", id: String(record.id) });
        return;
      default:
        this.emit("event", record);
    }
  }

  respondHost(id: string, reply: HostReply) {
    try {
      this.write({ type: "host_response", id, reply: reply as unknown as Json });
    } catch {
      /* Igor already gone */
    }
  }
}
