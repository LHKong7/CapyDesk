import type { AgentSnapshot, ServerMessage } from "./protocol";
import { applyEvent } from "./transcript";

interface Scheduler {
  /** Schedule asynchronously and return a cancellation function. */
  frame(callback: () => void): () => void;
  fallback(callback: () => void): () => void;
}

function reduce(state: AgentSnapshot | null, message: ServerMessage): AgentSnapshot | null {
  switch (message.type) {
    case "snapshot":
      return message.snapshot;
    case "meta":
      return state && { ...state, ...message.meta };
    case "event":
      return state && { ...state, transcript: applyEvent(state.transcript, message.event) };
    case "history_page":
    case "history_error":
      return state; // History browsing is independent of the live transcript.
    default:
      return state;
  }
}

/**
 * Reduce messages immediately, retaining only the newest complete state. Hidden
 * tabs can stop animation frames while WebSocket messages keep arriving, so
 * queued raw events must not be used as the buffer between React renders.
 */
export function createAgentMessageBatcher(
  publish: (state: AgentSnapshot | null) => void,
  scheduler: Scheduler,
) {
  let latest: AgentSnapshot | null = null;
  let pending = false;
  let disposed = false;
  let cancelFrame: (() => void) | undefined;
  let cancelFallback: (() => void) | undefined;

  const cancel = () => {
    cancelFrame?.();
    cancelFallback?.();
    cancelFrame = undefined;
    cancelFallback = undefined;
  };

  const flush = () => {
    if (disposed || !pending) return;
    cancel();
    pending = false;
    publish(latest);
  };

  return {
    push(message: ServerMessage) {
      if (disposed) return;
      const next = reduce(latest, message);
      if (next === latest) return;
      latest = next;
      if (pending) return;
      pending = true;
      cancelFrame = scheduler.frame(flush);
      cancelFallback = scheduler.fallback(flush);
    },
    dispose() {
      disposed = true;
      pending = false;
      latest = null;
      cancel();
    },
  };
}
