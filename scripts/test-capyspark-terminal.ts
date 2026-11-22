/**
 * The Agent Terminal (capyspark/terminal.ts) CapySpark runs commands in: a tmux
 * session on a socket, a runner that reads jobs from a FIFO, and a window on
 * the desktop that waits for a turn first. These cover how it recovers and
 * how it gives up waiting:
 *   - a session left by another state directory on the same socket is replaced;
 *   - an aborted command stops waiting for the desktop, and never starts;
 *   - a note waits for the desktop a few seconds at most;
 *   - a command is done when its shell is, whatever it leaves in the background;
 *   - aborts reach the command's process group, also one that ignores Ctrl+C;
 *   - a runner that dies mid-command ends the command, and a missing folder refuses it;
 *   - moved and unpacked files are reported as changed; a stale DISPLAY never leaks in.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { AgentTerminal } from "../capyspark/terminal";

const RUNNER = path.join(import.meta.dirname, "..", "capyspark", "terminal-runner.sh");
const canRun = spawnSync("tmux", ["-V"]).status === 0;

function setup(t: TestContext, name: string) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "capyspark-terminal-")));
  const socket = `capyspark-terminal-${process.pid}-${name}`;
  t.after(() => {
    spawnSync("tmux", ["-L", socket, "kill-server"]);
    fs.rmSync(path.join(process.env.TMUX_TMPDIR || "/tmp", `tmux-${process.getuid?.() ?? 0}`, socket), { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, socket };
}

async function run(terminal: AgentTerminal, command: string, cwd: string, signal?: AbortSignal, env?: Record<string, string>) {
  let output = "";
  const { exitCode } = await terminal.operations().exec(command, cwd, { onData: (chunk: Buffer) => (output += chunk.toString()), signal, timeout: 20, env } as never);
  return { exitCode, output };
}

const abortAfter = (ms: number) => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms);
  return controller.signal;
};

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

test("a command is done when its shell is, whatever it leaves running in the background", { skip: !canRun && "needs tmux", timeout: 20_000 }, async (t) => {
  const { dir, socket } = setup(t, "background");
  const terminal = new AgentTerminal(path.join(dir, "jobs"), RUNNER, { socket, window: false });
  const started = Date.now();
  const { output, exitCode } = await run(terminal, "sleep 8 & echo started", dir);
  assert.match(output, /started/);
  assert.equal(exitCode, 0);
  assert.ok(Date.now() - started < 4_000, `took ${Date.now() - started} ms`);
  assert.match((await run(terminal, "echo next", dir)).output, /next/, "the next command is not held up");
});

test("an abort interrupts the command's process group; one that ignores Ctrl+C is killed", { skip: !canRun && "needs tmux", timeout: 30_000 }, async (t) => {
  const { dir, socket } = setup(t, "kill");
  const terminal = new AgentTerminal(path.join(dir, "jobs"), RUNNER, { socket, window: false });
  let started = Date.now();
  await assert.rejects(run(terminal, "sleep 30", dir, abortAfter(300)), /aborted/);
  assert.ok(Date.now() - started < 3_000, `Ctrl+C took ${Date.now() - started} ms`);
  started = Date.now();
  await assert.rejects(run(terminal, "trap '' INT; sleep 30 & wait", dir, abortAfter(300)), /aborted/);
  assert.ok(Date.now() - started < 10_000, `the kill took ${Date.now() - started} ms`);
  assert.match((await run(terminal, "echo still-here", dir)).output, /still-here/, "the terminal goes on");
});

test("a runner that dies mid-command ends the command; the next one gets a new terminal", { skip: !canRun && "needs tmux", timeout: 30_000 }, async (t) => {
  const { dir, socket } = setup(t, "dead");
  const terminal = new AgentTerminal(path.join(dir, "jobs"), RUNNER, { socket, window: false });
  const started = Date.now();
  // Inside the pane, $TMUX is the Agent Terminal's own tmux server.
  await assert.rejects(run(terminal, "sleep 0.3; tmux kill-server; sleep 30", dir), /closed while the command was running/);
  assert.ok(Date.now() - started < 6_000, `took ${Date.now() - started} ms`);
  assert.match((await run(terminal, "echo again", dir)).output, /again/);
});

test("a working directory that is gone refuses the command instead of running it elsewhere", { skip: !canRun && "needs tmux" }, async (t) => {
  const { dir, socket } = setup(t, "cwd");
  const terminal = new AgentTerminal(path.join(dir, "jobs"), RUNNER, { socket, window: false });
  // The runner used to fall back to the home directory: the file would appear there.
  const name = `capyspark-terminal-made-here-${process.pid}`;
  t.after(() => fs.rmSync(path.join(os.homedir(), name), { force: true }));
  await assert.rejects(run(terminal, `touch ${name}`, path.join(dir, "gone")), /Working directory does not exist/);
  assert.ok(!fs.existsSync(path.join(os.homedir(), name)));
});

test("moved and unpacked files count as changed, not only newly written ones", { skip: !canRun && "needs tmux", timeout: 20_000 }, async (t) => {
  const { dir, socket } = setup(t, "changed");
  const work = path.join(dir, "work");
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, "draft.md"), "draft");
  const old = new Date(Date.now() - 3_600_000);
  fs.utimesSync(path.join(work, "draft.md"), old, old);
  const changed: string[][] = [];
  const terminal = new AgentTerminal(path.join(dir, "jobs"), RUNNER, { socket, window: false, watch: [work], onChanged: (files) => changed.push(files) });
  await run(terminal, "mv draft.md final.md", work);
  assert.deepEqual([...(changed.at(-1) ?? [])].sort(), [path.join(work, "draft.md"), path.join(work, "final.md")]);
});

test("a command sees DISPLAY only when given one, whatever the terminal started with", { skip: !canRun && "needs tmux" }, async (t) => {
  const { dir, socket } = setup(t, "display");
  const previous = process.env.DISPLAY;
  process.env.DISPLAY = ":42"; // the tmux server keeps the environment it started with
  t.after(() => {
    if (previous === undefined) delete process.env.DISPLAY;
    else process.env.DISPLAY = previous;
  });
  const terminal = new AgentTerminal(path.join(dir, "jobs"), RUNNER, { socket, window: false });
  assert.match((await run(terminal, "echo \"[$DISPLAY]\"", dir, undefined, {})).output, /\[\]/);
  assert.match((await run(terminal, "echo \"[$DISPLAY]\"", dir, undefined, { DISPLAY: ":7" })).output, /\[:7\]/);
});
