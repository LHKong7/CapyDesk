/**
 * `/agent` WebSocket endpoint: JSON messages between the chat UI and the
 * AgentBridge (see protocol.ts for the message shapes).
 */
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

import { WebSocketServer } from "ws";

import { isAllowedOrigin } from "../desktop/origin";
import type { AgentBridge } from "./bridge";
import { AGENT_WEBSOCKET_PATH, APPROVAL_MODES, type ClientMessage, type ServerMessage } from "./protocol";

const MAX_MESSAGE_BYTES = 25 * 1024 * 1024; // room for pasted screenshots
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;

/** Validate the shape of a browser message before it reaches the bridge. */
export function parseClientMessage(raw: string): ClientMessage | null {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  const str = (value: unknown) => typeof value === "string";
  switch (data?.type) {
    case "prompt":
      if (!str(data.text)) return null;
      if (data.behavior !== undefined && data.behavior !== "steer" && data.behavior !== "followUp") return null;
      if (data.images !== undefined) {
        if (!Array.isArray(data.images)) return null;
        for (const image of data.images) {
          if (image?.type !== "image" || !str(image.data) || !/^image\/(png|jpeg|gif|webp)$/.test(image.mimeType)) {
            return null;
          }
        }
      }
      return data as ClientMessage;
    case "abort":
    case "restart":
    case "new_session":
    case "take_over":
      return { type: data.type };
    case "hand_back":
      return { type: "hand_back", note: str(data.note) ? (data.note as string) : undefined };
    case "set_model":
      return str(data.provider) && str(data.id) ? (data as ClientMessage) : null;
    case "set_approval_mode":
      return APPROVAL_MODES.includes(data.mode as never) ? (data as ClientMessage) : null;
    case "set_api_key":
      return str(data.provider) && str(data.key) ? (data as ClientMessage) : null;
    case "set_custom_provider": {
      if (!data.config || typeof data.config !== "object" || Array.isArray(data.config)) return null;
      const config = data.config as Record<string, unknown>;
      if (![config.provider, config.baseUrl, config.api, config.modelId, config.key].every(str)) return null;
      if (typeof config.supportsImages !== "boolean" || typeof config.noAuth !== "boolean") return null;
      if (typeof config.contextWindow !== "number" || typeof config.maxTokens !== "number") return null;
      return data as ClientMessage;
    }
    case "load_history":
      return typeof data.requestId === "string" && data.requestId.length > 0 && data.requestId.length <= 128
        && typeof data.epoch === "string" && data.epoch.length > 0 && data.epoch.length <= 128
        && (data.cursor === undefined || (typeof data.cursor === "string" && data.cursor.length <= 4096))
        ? data as ClientMessage : null;
    case "ui_response":
      return str(data.id) ? (data as ClientMessage) : null;
    default:
      return null;
  }
}

export function createAgentSocket(
  bridge: AgentBridge,
  { allowedOrigins = [], log = () => {} }: { allowedOrigins?: string[]; log?: (m: string) => void } = {},
) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });

  wss.on("connection", (ws) => {
    let snapshotAllowance = 0;
    const client = {
      send(message: ServerMessage) {
        if (ws.readyState !== ws.OPEN) return;
        const buffered = ws.bufferedAmount;
        if (buffered <= MAX_BUFFERED_BYTES) snapshotAllowance = 0;
        if (buffered > MAX_BUFFERED_BYTES + snapshotAllowance) {
          // Stop queuing for a stalled tab. Let the queued frame drain before
          // closing; reconnect supplies a fresh snapshot without losing the run.
          log("agent client is too slow; reconnecting with a fresh snapshot");
          ws.close(1013, "Client too slow; reconnect for the latest state");
          return;
        }
        const payload = JSON.stringify(message);
        // A history snapshot may itself exceed the streaming watermark. Give
        // one in-flight snapshot extra room so its next small delta does not
        // force a reconnect loop. Further snapshots cannot add more allowance;
        // release it once the socket drains back to the normal watermark.
        // The check happens before sending, so one final frame may exceed it.
        if (message.type === "snapshot" && snapshotAllowance === 0) {
          snapshotAllowance = Buffer.byteLength(payload);
        }
        ws.send(payload);
      },
    };
    const remove = bridge.addClient(client);
    ws.on("close", remove);
    ws.on("error", remove);
    ws.on("message", (data) => {
      const message = parseClientMessage(data.toString());
      if (!message) {
        client.send({ type: "error", message: "无效的消息。" });
        return;
      }
      bridge.handle(message, client).catch((err: Error) => {
        log(`agent command "${message.type}" failed: ${err.message}`);
        client.send({ type: "error", message: err.message });
      });
    });
  });

  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    if (!isAllowedOrigin(req.headers.origin, req.headers.host, allowedOrigins)) {
      log(`rejected agent connection from origin ${req.headers.origin}`);
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  }

  return {
    path: AGENT_WEBSOCKET_PATH,
    handleUpgrade,
    close: () => {
      for (const client of wss.clients) client.terminate();
      wss.close();
    },
  };
}
