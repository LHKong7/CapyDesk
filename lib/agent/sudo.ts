import { createConnection } from "node:net";

import type { HostReply } from "./capyspark-protocol";
import { lineSplitter } from "./line-splitter";
import { sudoPayload, type SudoChallenge } from "./sudo-shared";

type SudoResult = Extract<HostReply, { sudo: unknown }>["sudo"];

export function sudoDenied(output: string): SudoResult {
  return { approved: false, output, exitCode: null };
}

export function sudoUnconfirmed(): SudoResult {
  return { approved: null, output: "sudo 已提交，执行结果未知。请先核实执行情况，勿自动重试。", exitCode: null };
}

/**
 * One connection per tool call. The root-owned service generates the challenge
 * and accepts exactly one signed reply on this connection. Never reconnect or
 * retry a submitted command: its side effects could already have occurred.
 */
export function requestSudo(
  input: Pick<SudoChallenge, "agentId" | "command" | "reason">,
  signal: AbortSignal,
  present: (challenge: SudoChallenge, submit: (signature?: string) => void) => void,
  socketPath = "/run/capydesk-sudo.sock",
): Promise<SudoResult> {
  return new Promise((resolve) => {
    const socket = createConnection(socketPath);
    let timer: NodeJS.Timeout;
    let shown = false;
    let submitted = false;
    let done = false;
    function finish(result: SudoResult) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      socket.destroy();
      resolve(result);
    }
    function cancel() {
      finish(submitted ? sudoUnconfirmed() : sudoDenied("sudo 请求已取消。"));
    }
    function failed() {
      finish(submitted ? sudoUnconfirmed() : sudoDenied("无法连接 sudo 授权服务，请在 Agent 设置中查看服务器配对步骤。"));
    }
    const expired = () => finish(sudoDenied("sudo 授权已过期。"));
    timer = setTimeout(failed, 10_000);
    socket.on("error", failed);
    socket.on("close", failed);
    if (signal.aborted) return cancel();
    signal.addEventListener("abort", cancel, { once: true });
    socket.setEncoding("utf8");
    socket.on("data", lineSplitter((line) => {
      if (done) return;
      try {
        const frame = JSON.parse(line);
        if (!shown) {
          const { id, hostId, expiresAt } = frame;
          const remaining = expiresAt - Date.now();
          if (!/^[0-9a-f]{64}$/.test(id) || !/^[0-9a-f]{32}$/.test(hostId)
              || !Number.isSafeInteger(expiresAt) || remaining > 120_000) return failed();
          if (remaining <= 0) return expired();
          const challenge: SudoChallenge = { version: 1, id, hostId, expiresAt, ...input };
          shown = true;
          clearTimeout(timer);
          timer = setTimeout(expired, remaining);
          present(challenge, (signature) => {
            if (done || submitted) return;
            if (!signature) return finish(sudoDenied("用户拒绝了本次 sudo 请求。"));
            if (Date.now() >= expiresAt) return expired();
            submitted = true;
            clearTimeout(timer);
            timer = setTimeout(failed, 615_000);
            socket.write(JSON.stringify({ payload: sudoPayload(challenge), signature }) + "\n");
          });
          return;
        }
        if (!submitted || typeof frame.approved !== "boolean" || typeof frame.output !== "string"
            || !(frame.exitCode === null || Number.isInteger(frame.exitCode))) return failed();
        finish({ approved: frame.approved, exitCode: frame.exitCode, output: frame.output });
      } catch {
        failed();
      }
    }));
  });
}
