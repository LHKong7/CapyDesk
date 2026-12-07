/**
 * The browser gate's control socket (docs/browser-gate-design.md, "文件"):
 * `<stateDir>/run/browser-gate-<agent id>.sock`, mode 600, in the state
 * directory that sandboxed agents can't see. One JSONL request per line,
 * answered with a `response` record (capyspark/jsonl.ts):
 *
 * - `status`: the gate's GateStatus, plus the gate's pid.
 * - `login`: start login mode; answers where the window shows.
 * - `login_done`: end login mode.
 * - `stop`: answer, then stop the gate.
 */
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

import { readJsonl, response, writeJsonl, type Json } from "../jsonl";

export const CONTROL_COMMANDS = ["status", "login", "login_done", "stop"] as const;
export type ControlCommand = (typeof CONTROL_COMMANDS)[number];

export interface ControlHandlers {
  status(): unknown;
  login(): Promise<unknown>;
  loginDone(): void;
  /** Called after the answer to `stop` is written. */
  stop(): void;
}

export interface ControlServer {
  close(): Promise<void>;
}

/** The socket file is another gate's, still answering. */
export class GateRunningError extends Error {}

function connect(socketPath: string, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(Object.assign(new Error(`no answer from ${socketPath}`), { code: "ETIMEDOUT" }));
    }, timeoutMs);
    socket.once("connect", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

/** Remove a socket file no one listens on; refuse when a gate answers there or the path is something else. */
async function clearStale(socketPath: string) {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(socketPath);
  } catch {
    return;
  }
  if (!stat.isSocket()) throw new Error(`${socketPath} exists and is not a socket`);
  try {
    const socket = await connect(socketPath, 2_000);
    socket.destroy();
    throw new GateRunningError(`another browser gate is running for this agent (${socketPath})`);
  } catch (error) {
    if (error instanceof GateRunningError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ECONNREFUSED" && code !== "ENOENT") throw error;
  }
  fs.rmSync(socketPath, { force: true });
}

/** Listen on the control socket. */
export async function serveControl(socketPath: string, handlers: ControlHandlers, log: (message: string) => void = () => {}): Promise<ControlServer> {
  const folder = path.dirname(socketPath);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  fs.chmodSync(folder, 0o700);
  await clearStale(socketPath);
  const connections = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    connections.add(socket);
    socket.on("close", () => connections.delete(socket));
    socket.on("error", () => {});
    const answer = (record: Json, result: { data?: unknown } | { error: string }) => writeJsonl(socket, response(record.id, String(record.type), result));
    readJsonl(socket, (record) => {
      const type = record.type;
      if (typeof type !== "string" || !(CONTROL_COMMANDS as readonly string[]).includes(type)) {
        answer(record, { error: `unknown command ${String(type)}` });
        return;
      }
      switch (type as ControlCommand) {
        case "status":
          answer(record, { data: handlers.status() });
          return;
        case "login":
          log("login mode requested");
          handlers.login().then(
            (data) => answer(record, { data }),
            (error: Error) => answer(record, { error: error.message }),
          );
          return;
        case "login_done":
          handlers.loginDone();
          answer(record, {});
          return;
        case "stop":
          log("stop requested");
          answer(record, {});
          socket.end(() => handlers.stop());
          return;
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  fs.chmodSync(socketPath, 0o600);
  let closed: Promise<void> | null = null;
  return {
    // Closing the server removes the socket file.
    close() {
      closed ??= new Promise<void>((resolve) => {
        for (const socket of connections) socket.destroy();
        server.close(() => resolve());
      });
      return closed;
    },
  };
}

/** The gate for this socket isn't running. */
export class GateNotRunningError extends Error {}

/** Send one command and wait for its answer. */
export async function controlRequest<T = unknown>(socketPath: string, type: ControlCommand, timeoutMs = 60_000): Promise<T> {
  let socket: net.Socket;
  try {
    socket = await connect(socketPath, 5_000);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ECONNREFUSED") throw new GateNotRunningError("the browser gate is not running");
    if (code === "EACCES") throw new Error(`no permission to use ${socketPath}: run this as the user CapyDesk runs as`);
    throw error;
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (error: Error | null, data?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(data as T);
    };
    const timer = setTimeout(() => finish(new Error(`the browser gate did not answer ${type} within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
    socket.on("error", (error) => finish(error));
    readJsonl(
      socket,
      (record) => {
        if (record.type !== "response" || record.id !== "1") return;
        if (record.success) finish(null, record.data);
        else finish(new Error(String(record.error ?? `${type} failed`)));
      },
      () => finish(new Error("the browser gate closed the connection")),
    );
    writeJsonl(socket, { type, id: "1" });
  });
}
