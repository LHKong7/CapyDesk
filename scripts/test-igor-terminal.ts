/**
 * The Agent Terminal (agent/terminal.ts) Igor runs commands in: a tmux
 * session on a socket, a runner that reads jobs from a FIFO, and a window on
 * the desktop that waits for a turn first. These cover how it recovers and
 * how it gives up waiting:
 *   - a session left by another state directory on the same socket is replaced;
 *   - an aborted command stops waiting for the desktop, and never starts;
 *   - a note waits for the desktop a few seconds at most.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { AgentTerminal } from "../agent/terminal";

const RUNNER = path.join(import.meta.dirname, "..", "agent", "terminal-runner.sh");
const canRun = spawnSync("tmux", ["-V"]).status === 0;

function setup(t: TestContext, name: string) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "igor-terminal-")));
  const socket = `igor-terminal-${process.pid}-${name}`;
  t.after(() => {
    spawnSync("tmux", ["-L", socket, "kill-server"]);
    fs.rmSync(path.join(process.env.TMUX_TMPDIR || "/tmp", `tmux-${process.getuid?.() ?? 0}`, socket), { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, socket };
}

async function run(terminal: AgentTerminal, command: string, cwd: string, signal?: AbortSignal) {
  let output = "";
  const { exitCode } = await terminal.operations().exec(command, cwd, { onData: (chunk: Buffer) => (output += chunk.toString()), signal, timeout: 20 } as never);
  return { exitCode, output };
}

test("a session another state directory left on the same socket is replaced, not waited on", { skip: !canRun && "needs tmux" }, async (t) => {
  const { dir, socket } = setup(t, "stale");
  const first = new AgentTerminal(path.join(dir, "state-a", "jobs"), RUNNER, { socket, window: false });
  assert.match((await run(first, "echo from-a", dir)).output, /from-a/);
  // Another server (another state directory) with the same socket name: its runner reads another FIFO.
  const second = new AgentTerminal(path.join(dir, "state-b", "jobs"), RUNNER, { socket, window: false });
  const started = Date.now();
  assert.match((await run(second, "echo from-b", dir)).output, /from-b/);
  assert.ok(Date.now() - started < 2_500, "no 3-second wait for a runner that never reads this FIFO");
});

test("an aborted command stops waiting for the desktop and never starts", { skip: !canRun && "needs tmux" }, async (t) => {
  const { dir, socket } = setup(t, "abort");
  let waited: AbortSignal | undefined;
  const terminal = new AgentTerminal(path.join(dir, "jobs"), RUNNER, {
    socket,
    window: true,
    // The user holds the desktop: the turn comes only when the wait is called off.
    beforeOpenWindow: (signal) => {
      waited = signal;
      return new Promise((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
    },
  });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 200);
  const started = Date.now();
  await assert.rejects(run(terminal, `touch ${path.join(dir, "ran")}`, dir, controller.signal), /aborted/);
  assert.ok(Date.now() - started < 2_000);
  assert.equal(waited, controller.signal, "the wait got the command's signal");
  assert.ok(!fs.existsSync(path.join(dir, "ran")), "the command did not run");
});

test("a note waits for the desktop a few seconds at most", { skip: !canRun && "needs tmux", timeout: 20_000 }, async (t) => {
  const { dir, socket } = setup(t, "note");
  const terminal = new AgentTerminal(path.join(dir, "jobs"), RUNNER, {
    socket,
    window: true,
    beforeOpenWindow: (signal) => new Promise((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true })),
  });
  const started = Date.now();
  await terminal.note("[read] notes.txt");
  const took = Date.now() - started;
  assert.ok(took >= 2_500 && took < 8_000, `gave up after ${took} ms`);
});
