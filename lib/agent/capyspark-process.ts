/**
 * The CapySpark engine (capyspark/worker.ts) behind the common agent-process interface
 * (lib/agent/agent-process.ts). CapySpark speaks the protocol natively: it says
 * `ready`, receives its configuration with `init`, and sends typed host
 * requests. Server-only.
 */
import { JsonlProcess, type AgentProcess } from "./agent-process";
import { capySparkWorkerEntry } from "./capyspark-entry";
import type { HostReply, HostRequest, CapySparkConfig } from "./capyspark-protocol";

type Json = Record<string, unknown>;

export interface CapySparkProcessOptions {
  cwd: string;
  env: Record<string, string | undefined>;
  config: CapySparkConfig;
}

export class CapySparkProcess extends JsonlProcess implements AgentProcess {
  private ready!: () => void;
  private readonly readyPromise: Promise<void>;
  private readonly config: CapySparkConfig;

  constructor(options: CapySparkProcessOptions) {
    const { entry, nodeArgs } = capySparkWorkerEntry();
    super({ entry, nodeArgs, args: [], cwd: options.cwd, env: options.env, label: "CapySpark" });
    this.config = options.config;
    this.readyPromise = new Promise((resolve) => {
      this.ready = resolve;
    });
  }

  /** Start CapySpark, wait until it listens, and hand it its configuration. */
  async start() {
    this.spawnChild();
    const exited = new Promise<never>((_, reject) => {
      this.once("exit", (exit) => reject(new Error(`CapySpark exited while starting.${exit.stderr ? `\n${exit.stderr}` : ""}`)));
    });
    exited.catch(() => {});
    const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("CapySpark did not start in time.")), 60_000).unref?.());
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
        // CapySpark withdrew a request (its run was aborted): the card goes away.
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
      /* CapySpark already gone */
    }
  }
}
