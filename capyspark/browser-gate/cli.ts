/**
 * The browser gate's command line (docs/browser-gate-design.md); the entry
 * is capyspark/browser-gate.ts. `run` serves one agent's Chrome to
 * browser-harness in that agent's sandbox; `login`, `status` and `stop` talk
 * to a running gate over its control socket. It reads the server's
 * environment (CAPYDESK_STATE_DIR, PORT, CAPYDESK_BROWSER,
 * CAPYDESK_BROWSER_ARGS, CAPYDESK_BROWSER_GATE_IDLE) and never prints the
 * address's token.
 *
 * `run --managed` is how CapyDesk's server runs it (lib/agent/browser-gates.ts):
 * one JSON object per line on stdin and stdout, logs on stderr, and it stops
 * when stdin closes. Out: `ready` and `status` (with the status), `request`
 * (`browser_start`, before Chrome starts; answered with `response` and data
 * `{ ok, error? }`) and `browser_stopped`. In: `login`, `login_done` and
 * `status` (with an id; answered with `response`).
 */
import { readProfile } from "../../lib/agent/profile-store";
import { resolveStateDir } from "../../lib/desktop/config";
import { parseExtraArgs } from "../browser/launch";
import { capyDeskPort } from "../browser/policy";
import { JsonlRequester, readJsonl, response, writeJsonl, type Json } from "../jsonl";
import {
  GateConfigError,
  agentWorkspaces,
  controlSocketPath,
  downloadDirOf,
  loginDisplayOf,
  profileProblem,
  resolveGateAgent,
  type GateAgent,
} from "./agent";
import { GateNotRunningError, GateRunningError, controlRequest, serveControl, type ControlServer } from "./control";
import { createLocalFile } from "./files";
import { BrowserGate, type GateOptions, type GateStatus, type LoginWhere } from "./gate";

const USAGE = `Usage: npm run browser-gate -- <command> <agent id> [options]

Commands:
  run <agent id> [--allow-unsandboxed] [--managed]
                                        Run the gate in the foreground (under systemd: capydesk-browser-gate@<agent id>;
                                        --managed: CapyDesk's server runs it, talking over stdin and stdout)
  login <agent id> [--done]             Open a Chrome window on the agent's browser profile to sign in to sites; --done ends it
  status <agent id> [--json]            Show whether the gate, its Chrome and a client are there
  stop <agent id>                       Stop a gate started by hand (under systemd use systemctl stop)

Environment: CAPYDESK_STATE_DIR, PORT, CAPYDESK_BROWSER, CAPYDESK_BROWSER_ARGS,
CAPYDESK_BROWSER_GATE_IDLE (minutes without requests before Chrome closes; default 15, 0: never).`;

/** Exit statuses: 2 means the gate can't serve this agent as configured (systemd doesn't restart it). */
export const EXIT = { ok: 0, failed: 1, config: 2 } as const;

export interface RunOptions {
  env?: Record<string, string | undefined>;
  log?: (message: string) => void;
  /** How often the agent's profile is checked again (deleted, or its boundary turned off). */
  checkEveryMs?: number;
  /** Replaces where login mode shows its window (tests). */
  loginDisplay?: GateOptions["loginDisplay"];
  /** Run by CapyDesk: Chrome's start is asked first, and changes are reported. */
  hooks?: Pick<GateOptions, "beforeLaunch" | "onBrowserStopped" | "onChange">;
}

export interface RunningGate {
  gate: BrowserGate;
  /** Settles with the exit status once the gate has stopped. */
  done: Promise<number>;
  shutdown(code?: number): Promise<number>;
}

/** Start the gate and its control socket for a checked agent. */
export async function runGate(agent: GateAgent, options: RunOptions = {}): Promise<RunningGate> {
  const env = options.env ?? process.env;
  const log = options.log ?? (() => {});
  const { stateDir, agentId } = agent;
  const workspaces = () => agentWorkspaces(stateDir, agentId, log);
  const gate = new BrowserGate({
    agentId,
    executable: agent.browser.path,
    profileDir: agent.profileDir,
    tokenFile: agent.tokenFile,
    extraArgs: parseExtraArgs(env.CAPYDESK_BROWSER_ARGS),
    capyDeskPort: capyDeskPort(env),
    localFile: createLocalFile({ stateDir, tmpDir: agent.tmpDir, workspaces, sandboxed: agent.sandboxed }),
    downloadDir: () => downloadDirOf(workspaces()),
    loginDisplay: options.loginDisplay ?? (() => loginDisplayOf(stateDir)),
    idleMs: agent.idleMs,
    ...options.hooks,
    log,
  });

  let resolveDone!: (code: number) => void;
  const done = new Promise<number>((resolve) => (resolveDone = resolve));
  let control: ControlServer | null = null;
  let stopping: Promise<number> | null = null;
  // The agent may be deleted, or its boundary turned off, while the gate runs: then it stops (twice in a row, not on a passing read).
  let strikes = 0;
  const check = setInterval(() => {
    const problem = profileProblem(readProfile(stateDir, agentId), agentId);
    strikes = problem ? strikes + 1 : 0;
    if (problem && strikes >= 2) {
      log(`stopping: ${problem}`);
      void shutdown(EXIT.config);
    }
  }, options.checkEveryMs ?? 30_000);
  check.unref();
  const shutdown = (code: number = EXIT.ok): Promise<number> => {
    stopping ??= (async () => {
      clearInterval(check);
      await Promise.all([gate.stop(), control?.close()]);
      resolveDone(code);
      return code;
    })();
    return stopping;
  };

  // The control socket first: it refuses to start a second gate for the same agent before that one's address is touched.
  try {
    control = await serveControl(
      agent.controlSocket,
      {
        status: () => ({ ...gate.status(), pid: process.pid, sandboxed: agent.sandboxed }),
        login: () => gate.startLogin(),
        loginDone: () => gate.finishLogin("the user is done"),
        stop: () => void shutdown(EXIT.ok),
      },
      log,
    );
    await gate.start();
  } catch (error) {
    clearInterval(check);
    await Promise.all([gate.stop(), control?.close()]);
    throw error;
  }

  if (!agent.sandboxed) log("warning: running without the sandbox: any process of this user can read the gate's address");
  if (agent.browser.snap) log(`warning: ${agent.browser.path} is a snap, which often can't use a profile outside the home directory; set CAPYDESK_BROWSER to a deb build`);
  return { gate, done, shutdown };
}

// ---------------------------------------------------------------------------
// The command line
// ---------------------------------------------------------------------------

function span(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 90 ? `${seconds} s` : seconds < 5400 ? `${Math.round(seconds / 60)} min` : `${Math.round(seconds / 3600)} h`;
}

function ago(iso: string | null): string {
  return iso ? `${iso} (${span(Date.now() - Date.parse(iso))} ago)` : "none yet";
}

/** The status as lines for a person. */
export function describeStatus(status: GateStatus & { pid?: number; sandboxed?: boolean }): string {
  const browser = status.browser
    ? `running (pid ${status.browser.pid}${status.browser.mode === "login" ? ", open for signing in" : ", headless"})`
    : "not running (starts on the next connection)";
  return [
    `Browser gate for agent ${status.agentId}: running${status.pid ? ` (pid ${status.pid})` : ""}, listening on 127.0.0.1:${status.port}`,
    `Chrome: ${browser}`,
    `Client: ${status.client ? "connected" : "none"}`,
    `Login mode: ${status.login ? "on (the agent is kept out)" : "off"}`,
    `Last request: ${ago(status.lastActivity)}`,
    `Closes Chrome after: ${status.idleMs ? `${span(status.idleMs)} without requests` : "never"}`,
    ...(status.sandboxed === false ? ["Warning: running without the sandbox"] : []),
  ].join("\n");
}

function whereText(where: LoginWhere): string {
  if (where.headless) return "a headless Chrome";
  if (where.display) return `a Chrome window on display ${where.display} (open the desktop in CapyDesk to see it)`;
  return "a Chrome window on this screen";
}

/** Timestamps unless journald (or the server, which runs a managed gate) adds its own. */
function consoleLog(agentId: string, managed: boolean): (message: string) => void {
  if (managed) return (message) => void process.stderr.write(`${message}\n`);
  const journal = Boolean(process.env.JOURNAL_STREAM);
  return (message) => {
    const prefix = journal ? "" : `${new Date().toISOString()} `;
    process.stdout.write(`${prefix}[browser-gate ${agentId}] ${message}\n`);
  };
}

/** How often a managed gate reports a new last-request time (other changes go at once). */
const ACTIVITY_EVERY_MS = 10_000;

/** A gate run by CapyDesk's server: requests and reports over stdio (see the header). */
function managedChannel() {
  const send = (record: Json) => writeJsonl(process.stdout, record);
  process.stdout.on("error", () => {}); // the server is gone: stdin closes too, and the gate stops
  const requester = new JsonlRequester(send, "g");
  let gate: BrowserGate | null = null;
  let sent = "";
  const report = (type: "ready" | "status") => {
    if (!gate) return;
    const status = gate.status();
    const text = JSON.stringify(status);
    if (type === "status" && text === sent) return;
    sent = text;
    send({ type, status });
  };
  const hooks: RunOptions["hooks"] = {
    beforeLaunch: async (mode) => {
      const reply = await requester.request<{ ok: boolean; error?: string }>({ type: "request", op: "browser_start", mode }, { timeoutMs: 120_000 });
      if (!reply?.ok) throw new Error(reply?.error || "CapyDesk did not allow the browser to start");
    },
    onBrowserStopped: () => void send({ type: "browser_stopped" }),
    onChange: () => queueMicrotask(() => report("status")),
  };
  return {
    hooks,
    /** Start answering the server once the gate runs; `stop` when stdin closes. */
    attach(running: RunningGate) {
      gate = running.gate;
      const timer = setInterval(() => report("status"), ACTIVITY_EVERY_MS);
      timer.unref();
      void running.done.then(() => clearInterval(timer));
      readJsonl(process.stdin, (record) => {
        if (requester.handle(record)) return;
        const id = record.id;
        const answer = (command: string, work: () => unknown) => {
          Promise.resolve()
            .then(work)
            .then(
              (data) => send(response(id, command, { data })),
              (error: Error) => send(response(id, command, { error: error.message })),
            );
        };
        if (record.type === "login") answer("login", () => running.gate.startLogin());
        else if (record.type === "login_done") answer("login_done", () => running.gate.finishLogin("the user is done"));
        else if (record.type === "status") answer("status", () => running.gate.status());
        else if (typeof id === "string") send(response(id, String(record.type), { error: `unknown command ${String(record.type)}` }));
      }, () => {
        requester.failAll(new Error("CapyDesk's server is gone"));
        void running.shutdown(EXIT.ok);
      });
      report("ready");
    },
  };
}

/** Run a command; resolves with the exit status. */
export async function main(argv: string[]): Promise<number> {
  const [command, agentId, ...rest] = argv;
  const flags = new Set(rest);
  const known: Record<string, string[]> = { run: ["--allow-unsandboxed", "--managed"], login: ["--done"], status: ["--json"], stop: [] };
  if (command === "help" || command === "--help" || command === "-h") {
    process.stdout.write(`${USAGE}\n`);
    return EXIT.ok;
  }
  if (!command || !(command in known) || !agentId || agentId.startsWith("-") || [...flags].some((flag) => !known[command].includes(flag))) {
    process.stderr.write(`${USAGE}\n`);
    return EXIT.config;
  }
  const stateDir = resolveStateDir();
  const socket = controlSocketPath(stateDir, agentId);

  if (command === "run") {
    const managed = flags.has("--managed");
    const log = consoleLog(agentId, managed);
    const channel = managed ? managedChannel() : null;
    let agent: GateAgent;
    let running: RunningGate;
    try {
      agent = resolveGateAgent({ stateDir, agentId, allowUnsandboxed: flags.has("--allow-unsandboxed") });
      running = await runGate(agent, { log, hooks: channel?.hooks });
    } catch (error) {
      process.stderr.write(`browser-gate: ${(error as Error).message}\n`);
      // Another gate for this agent is a setup problem too: restarting wouldn't help.
      return error instanceof GateConfigError || error instanceof GateRunningError ? EXIT.config : EXIT.failed;
    }
    const onSignal = (signal: NodeJS.Signals) => {
      log(`${signal}: stopping`);
      // A gate that doesn't stop in time is left to the exit, which takes its Chrome along (the pipe closes).
      setTimeout(() => process.exit(EXIT.failed), 10_000).unref();
      void running.shutdown(EXIT.ok);
    };
    process.once("SIGTERM", onSignal);
    process.once("SIGINT", onSignal);
    channel?.attach(running);
    return running.done;
  }

  try {
    if (command === "status") {
      const status = await controlRequest<GateStatus & { pid: number; sandboxed: boolean }>(socket, "status", 10_000);
      process.stdout.write(flags.has("--json") ? `${JSON.stringify(status, null, 2)}\n` : `${describeStatus(status)}\n`);
      return EXIT.ok;
    }
    if (command === "login" && flags.has("--done")) {
      await controlRequest(socket, "login_done", 10_000);
      process.stdout.write("Login mode ended: Chrome closes, and the agent can use the browser again.\n");
      return EXIT.ok;
    }
    if (command === "login") {
      const where = await controlRequest<LoginWhere>(socket, "login", 60_000);
      process.stdout.write(
        `Login mode: ${whereText(where)} uses agent ${agentId}'s browser profile; the agent is kept out meanwhile.\n` +
          "Sign in to the sites there, then close the window (or run this command again with --done). It ends by itself after 30 minutes.\n" +
          "Don't sign in to accounts the agent shouldn't use: it can use every session in this profile.\n",
      );
      return EXIT.ok;
    }
    await controlRequest(socket, "stop", 20_000);
    process.stdout.write(`The browser gate for agent ${agentId} is stopping.\n`);
    return EXIT.ok;
  } catch (error) {
    if (error instanceof GateNotRunningError) {
      process.stderr.write(`The browser gate for agent ${agentId} is not running (no ${socket}).\n`);
      return EXIT.failed;
    }
    process.stderr.write(`browser-gate: ${(error as Error).message}\n`);
    return EXIT.failed;
  }
}
