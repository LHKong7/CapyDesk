/**
 * Shell commands as plain child processes (tests, and agents run without the
 * Agent Terminal): `/bin/bash -c` in its own process group, killed as a group
 * on abort or timeout.
 */
import { spawn } from "node:child_process";

import type { TerminalBackend } from "./types";

export const directBackend: TerminalBackend = {
  exec(command, cwd, { onData, signal, timeout, env }) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("aborted"));
        return;
      }
      const child = spawn("/bin/bash", ["-c", command], {
        cwd,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/", ...env } as unknown as NodeJS.ProcessEnv,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      // A stream waits while the output's consumer catches up.
      const forward = (stream: NodeJS.ReadableStream) => stream.on("data", (data: Buffer) => {
        const waiting = onData(data);
        if (!waiting) return;
        stream.pause();
        void waiting.finally(() => stream.resume());
      });
      forward(child.stdout);
      forward(child.stderr);
      let stopped: "aborted" | "timeout" | undefined;
      const killGroup = () => {
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      };
      const onAbort = () => {
        stopped ??= "aborted";
        killGroup();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const timer = timeout ? setTimeout(() => {
        stopped ??= "timeout";
        killGroup();
      }, timeout * 1000) : null;
      child.on("error", (error) => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      });
      child.on("close", (code) => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (stopped === "aborted") reject(new Error("aborted"));
        else if (stopped === "timeout") reject(new Error(`timeout:${timeout}`));
        else resolve({ exitCode: code });
      });
    });
  },
};
