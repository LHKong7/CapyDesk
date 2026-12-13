/**
 * Standalone, installed under root ownership. systemd starts one instance per
 * local connection. Never import files from the app or a writable workspace.
 */
import { spawn } from "node:child_process";
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { Socket } from "node:net";
import { fileURLToPath } from "node:url";

const APPROVAL_MS = 120_000;
const COMMAND_MS = 600_000;
const MAX_OUTPUT = 50 * 1024;

export function approvalKey(spki) {
  const key = createPublicKey({ key: Buffer.from(spki, "base64"), format: "der", type: "spki" });
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new Error("Expected a P-256 approval public key.");
  }
  return key;
}

function readApproval(line, key, challenge) {
  const { payload, signature } = JSON.parse(line);
  if (typeof payload !== "string" || typeof signature !== "string") return null;
  const bytes = Buffer.from(signature, "base64");
  if (bytes.length !== 64 || !verify("sha256", Buffer.from(payload), { key, dsaEncoding: "ieee-p1363" }, bytes)) return null;
  const fields = JSON.parse(payload);
  if (!Array.isArray(fields) || fields.length !== 8) return null;
  const [operation, version, id, hostId, agentId, command, reason, expiresAt] = fields;
  if (operation !== "capydesk-sudo-root" || version !== 1 || id !== challenge.id || hostId !== challenge.hostId
      || expiresAt !== challenge.expiresAt || Date.now() >= expiresAt) return null;
  if (typeof agentId !== "string" || !/^[a-z0-9-]{1,40}$/.test(agentId)
      || typeof command !== "string" || !command.trim() || command.length > 32768
      || typeof reason !== "string" || !reason.trim() || reason.length > 500
      || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(command.replace(/[\n\t]/g, "") + reason)) return null;
  return { agentId, command };
}

function runCommand(command, signal, done) {
  const child = spawn("/bin/bash", ["--noprofile", "--norc", "-c", command], {
    cwd: "/",
    env: { HOME: "/root", PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C.UTF-8" },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  let output = Buffer.alloc(0);
  let truncated = false;
  function append(chunk) {
    if (output.length + chunk.length > MAX_OUTPUT) truncated = true;
    output = Buffer.concat([output, chunk]).subarray(-MAX_OUTPUT);
  }
  child.stdout.on("data", append);
  child.stderr.on("data", append);
  child.on("error", () => append(Buffer.from("无法启动管理员命令。")));
  let timedOut = false;
  function stop() {
    // Commands can start subprocesses. systemd also reaps the entire cgroup on exit.
    if (child.pid) {
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
    }
  }
  signal.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, COMMAND_MS);
  child.once("close", (exitCode) => {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    const message = (truncated ? "（仅保留最后 50 KiB 输出）\n" : "") + output.toString("utf8");
    done(exitCode, timedOut ? message + "\n命令执行超过 10 分钟，已停止。" : message);
  });
}

/** A fresh challenge lives only on this socket. No replay cache or reusable grant. */
export function serveSudo(socket, { hostId, publicKey }, log = console.error) {
  const key = approvalKey(publicKey);
  const id = randomBytes(32).toString("hex");
  const challenge = { id, hostId, expiresAt: Date.now() + APPROVAL_MS };
  const controller = new AbortController();
  const expire = setTimeout(() => socket.destroy(), APPROVAL_MS);
  socket.on("error", () => socket.destroy());
  socket.once("close", () => {
    clearTimeout(expire);
    controller.abort();
  });
  socket.once("end", () => socket.destroy());
  socket.write(JSON.stringify(challenge) + "\n");
  let line = "";
  socket.setEncoding("utf8");
  function receive(chunk) {
    line += chunk;
    if (line.length > 256 * 1024) return socket.destroy();
    if (!line.includes("\n")) return;
    socket.off("data", receive);
    clearTimeout(expire);
    let signed;
    try {
      signed = readApproval(line, key, challenge);
    } catch { /* treat all malformed envelopes as a denial */ }
    if (!signed) {
      log("sudo denied request=" + id);
      socket.end(JSON.stringify({ approved: false, exitCode: null, output: "sudo 签名无效或已过期，请使用服务器已登记的浏览器。" }) + "\n");
      return;
    }
    const digest = createHash("sha256").update(signed.command).digest("hex");
    const audit = "request=" + id + " agent=" + signed.agentId + " sha256=" + digest;
    log("sudo approved " + audit);
    runCommand(signed.command, controller.signal, (exitCode, output) => {
      log("sudo finished " + audit + " exit=" + exitCode);
      if (!socket.destroyed) socket.end(JSON.stringify({ approved: true, exitCode, output }) + "\n");
    });
  }
  socket.on("data", receive);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const config = JSON.parse(readFileSync("/etc/capydesk-sudo/host.json", "utf8"));
  serveSudo(new Socket({ fd: 0, readable: true, writable: true }), config);
}
