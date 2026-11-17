"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import {
  AGENT_WEBSOCKET_PATH,
  type AgentSnapshot,
  type ClientMessage,
  type ServerMessage,
} from "@/lib/agent/protocol";
import { createAgentMessageBatcher } from "@/lib/agent/message-batcher";

export interface AgentConnection {
  state: AgentSnapshot | null;
  connected: boolean;
  /** "connecting" until the first attempt succeeds or fails; "lost" while reconnecting. */
  connection: "connecting" | "open" | "lost";
  /** Last error reported for a command sent from this tab. */
  error: string | null;
  clearError(): void;
  send(message: ClientMessage): boolean;
}

/**
 * Connects to the agent bridge over `/agent`, keeps the shared agent state in
 * sync and reconnects with backoff. Incoming messages update one latest state;
 * React renders at most once per animation frame, with a background-tab timer.
 */
export function useAgent(): AgentConnection {
  const [state, setState] = useState<AgentSnapshot | null>(null);
  const [connection, setConnection] = useState<"connecting" | "open" | "lost">("connecting");
  const [error, setError] = useState<string | null>(null);
  const socketRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    let disposed = false;
    let retry = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const batcher = createAgentMessageBatcher(setState, {
      frame(callback) {
        const frame = requestAnimationFrame(callback);
        return () => cancelAnimationFrame(frame);
      },
      fallback(callback) {
        const timer = setTimeout(callback, 100);
        return () => clearTimeout(timer);
      },
    });

    const connect = () => {
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(`${protocol}//${window.location.host}${AGENT_WEBSOCKET_PATH}`);
      socketRef.current = socket;

      socket.onopen = () => {
        if (disposed || socketRef.current !== socket) return;
        retry = 0;
        setConnection("open");
      };
      socket.onmessage = (event) => {
        if (disposed || socketRef.current !== socket) return;
        let message: ServerMessage;
        try {
          message = JSON.parse(event.data);
        } catch {
          return;
        }
        if (message.type === "error") {
          setError(message.message);
          return;
        }
        batcher.push(message);
      };
      socket.onclose = () => {
        if (disposed || socketRef.current !== socket) return;
        socketRef.current = null;
        setConnection("lost");
        const delay = Math.min(10_000, 500 * 2 ** retry++);
        retryTimer = setTimeout(connect, delay);
      };
    };

    connect();
    return () => {
      disposed = true;
      clearTimeout(retryTimer);
      batcher.dispose();
      const socket = socketRef.current;
      socketRef.current = null;
      socket?.close();
    };
  }, []);

  const send = useCallback((message: ClientMessage) => {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      setError("未连接到服务器，请稍后再试。");
      return false;
    }
    socket.send(JSON.stringify(message));
    return true;
  }, []);

  const clearError = useCallback(() => setError(null), []);

  return { state, connected: connection === "open", connection, error, clearError, send };
}
