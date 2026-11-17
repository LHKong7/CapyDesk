"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import {
  AGENT_WEBSOCKET_PATH,
  type AgentSnapshot,
  type ClientMessage,
  type ServerMessage,
} from "@/lib/agent/protocol";
import { createAgentMessageBatcher } from "@/lib/agent/message-batcher";
import { createHistoryController, EMPTY_HISTORY_VIEW, type HistoryView } from "@/lib/agent/history-controller";

export interface AgentConnection {
  state: AgentSnapshot | null;
  connected: boolean;
  /** "connecting" until the first attempt succeeds or fails; "lost" while reconnecting. */
  connection: "connecting" | "open" | "lost";
  /** Last error reported for a command sent from this tab. */
  error: string | null;
  clearError(): void;
  send(message: ClientMessage): boolean;
  history: HistoryView;
  browseHistory(): void;
  loadEarlierHistory(): void;
  loadNewerHistory(): void;
  retryHistory(): void;
  returnToLatest(): void;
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
  const [history, setHistory] = useState<HistoryView>(EMPTY_HISTORY_VIEW);
  const socketRef = useRef<WebSocket | null>(null);
  const historyRef = useRef<ReturnType<typeof createHistoryController> | null>(null);

  useEffect(() => {
    let disposed = false;
    let retry = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const historyController = createHistoryController(setHistory, (request) => {
      const socket = socketRef.current;
      if (!socket || socket.readyState !== WebSocket.OPEN) return false;
      socket.send(JSON.stringify(request));
      return true;
    });
    historyRef.current = historyController;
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
        if (message.type === "history_page" || message.type === "history_error") {
          historyController.receive(message);
          return;
        }
        if (message.type === "snapshot") historyController.setEpoch(message.snapshot.history?.epoch);
        else if (message.type === "meta" && message.meta.history) {
          historyController.setEpoch(message.meta.history.epoch);
        }
        batcher.push(message);
      };
      socket.onclose = () => {
        if (disposed || socketRef.current !== socket) return;
        socketRef.current = null;
        historyController.disconnect();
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
      historyController.dispose();
      if (historyRef.current === historyController) historyRef.current = null;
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
    if (message.type === "prompt" || message.type === "new_session") historyRef.current?.returnToLatest();
    return true;
  }, []);

  const clearError = useCallback(() => setError(null), []);
  const browseHistory = useCallback(() => historyRef.current?.browse(), []);
  const loadEarlierHistory = useCallback(() => historyRef.current?.earlier(), []);
  const loadNewerHistory = useCallback(() => historyRef.current?.newer(), []);
  const retryHistory = useCallback(() => historyRef.current?.retry(), []);
  const returnToLatest = useCallback(() => historyRef.current?.returnToLatest(), []);

  return {
    state, connected: connection === "open", connection, error, clearError, send,
    history, browseHistory, loadEarlierHistory, loadNewerHistory, retryHistory, returnToLatest,
  };
}
