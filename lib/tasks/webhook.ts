/**
 * `POST /api/hooks/<task id>`: starts a task with a Webhook trigger. Served
 * by server.ts before Next, after the access guard (which lets this path
 * through: the task's token is the permission). The token comes in
 * `Authorization: Bearer <token>` or `X-CapyDesk-Token`; with an access code
 * set it is accepted only over HTTPS or from this machine, as the code is.
 * The body (up to 64 KiB) reaches the agent as data.
 */
import type { IncomingMessage, ServerResponse } from "node:http";

import type { TaskManager } from "./manager";
import { isTaskId } from "./task-config";

export const HOOK_PREFIX = "/api/hooks/";
const MAX_BODY_BYTES = 64 * 1024;

function reply(res: ServerResponse, status: number, body: Record<string, unknown>) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(text) }).end(text);
}

function tokenOf(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  const bearer = typeof auth === "string" ? /^Bearer\s+(\S+)$/i.exec(auth)?.[1] : undefined;
  const header = req.headers["x-capydesk-token"];
  const token = bearer ?? (typeof header === "string" ? header.trim() : undefined);
  return token && token.length <= 256 ? token : null;
}

/** Handle a webhook request; false for other paths. */
export function handleWebhook(
  req: IncomingMessage,
  res: ServerResponse,
  tasks: TaskManager,
  allowsSecret: (req: IncomingMessage) => boolean,
): boolean {
  const pathname = (req.url ?? "").split("?", 1)[0];
  if (!pathname.startsWith(HOOK_PREFIX)) return false;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  const id = pathname.slice(HOOK_PREFIX.length).replace(/\/+$/, "");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    reply(res, 405, { error: "method not allowed" });
    return true;
  }
  if (!isTaskId(id)) {
    reply(res, 404, { error: "not found" });
    return true;
  }
  if (!allowsSecret(req)) {
    reply(res, 403, { error: "webhook tokens are accepted only over HTTPS" });
    return true;
  }
  const token = tokenOf(req);
  if (!token) {
    reply(res, 401, { error: "missing token (Authorization: Bearer <token>)" });
    return true;
  }
  const declared = Number(req.headers["content-length"] ?? 0);
  if (declared > MAX_BODY_BYTES) {
    reply(res, 413, { error: "body too large (64 KiB at most)" });
    req.resume();
    return true;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  let done = false;
  req.on("data", (chunk: Buffer) => {
    if (done) return;
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      done = true;
      reply(res, 413, { error: "body too large (64 KiB at most)" });
      req.resume();
      return;
    }
    chunks.push(chunk);
  });
  req.on("end", () => {
    if (done) return;
    done = true;
    const result = tasks.webhook(id, token, Buffer.concat(chunks).toString("utf8"));
    reply(res, result.status, result.body);
  });
  req.on("error", () => {
    if (!done) {
      done = true;
      res.destroy();
    }
  });
  return true;
}
