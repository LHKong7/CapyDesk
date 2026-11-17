"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import {
  AGENT_WEBSOCKET_PATH,
  type AgentSnapshot,
  type ClientMessage,
  type ServerMessage,
} from "@/lib/agent/protocol";
import { applyEvent } from "@/lib/agent/transcript";

function reduce(state: AgentSnapshot | null, message: ServerMessage): AgentSnapshot | null {
  switch (message.type) {
    case "snapshot":
      return message.snapshot;
    case "meta":
      return state && { ...state, ...message.meta };
    case "event":
      return state && { ...state, transcript: applyEvent(state.transcript, message.event) };
    default:
      return state;
  }
}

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
 * sync and reconnects with backoff. Incoming messages are applied once per
 * animation frame so streaming text doesn't re-render on every token.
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
    let frame = 0;
    let pending: ServerMessage[] = [];

    const flush = () => {
      frame = 0;
      const batch = pending;
      pending = [];
      setState((current) => batch.reduce(reduce, current));
    };

    const connect = () => {
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(`${protocol}//${window.location.host}${AGENT_WEBSOCKET_PATH}`);
      socketRef.current = socket;

      socket.onopen = () => {
        retry = 0;
        setConnection("open");
      };
      socket.onmessage = (event) => {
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
        pending.push(message);
        if (!frame) frame = requestAnimationFrame(flush);
      };
      socket.onclose = () => {
        if (socketRef.current === socket) socketRef.current = null;
        if (disposed) return;
        setConnection("lost");
        const delay = Math.min(10_000, 500 * 2 ** retry++);
        retryTimer = setTimeout(connect, delay);
      };
    };

    connect();
    return () => {
      disposed = true;
      clearTimeout(retryTimer);
      cancelAnimationFrame(frame);
      socketRef.current?.close();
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
