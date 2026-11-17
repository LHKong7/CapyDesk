import type { ClientMessage, HistoryPage, ServerMessage } from "./protocol";

type HistoryRequest = Extract<ClientMessage, { type: "load_history" }>;
type HistoryResponse = Extract<ServerMessage, { type: "history_page" | "history_error" }>;
type Edge = "top" | "bottom";

export interface HistoryView {
  active: boolean;
  page: HistoryPage | null;
  loading: boolean;
  error: string | null;
  canLoadNewer: boolean;
  /** Changes only for explicit navigation, never for live agent updates. */
  navigation: { revision: number; edge: Edge };
}

export const EMPTY_HISTORY_VIEW: HistoryView = {
  active: false,
  page: null,
  loading: false,
  error: null,
  canLoadNewer: false,
  navigation: { revision: 0, edge: "bottom" },
};

interface Destination {
  cursors: (string | undefined)[];
  edge: Edge;
}

/** Keep only the displayed page; the navigation stack contains cursors, not messages. */
export function createHistoryController(
  publish: (view: HistoryView) => void,
  send: (request: HistoryRequest) => boolean,
  requestId?: () => string,
  timeoutMs = 30_000,
) {
  let view = EMPTY_HISTORY_VIEW;
  let epoch: string | undefined;
  let cursors: (string | undefined)[] = [];
  let pending: (Destination & { requestId: string; epoch: string }) | null = null;
  let retryDestination: Destination | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let sequence = 0;
  // Correlation only, not an authentication token. Works on HTTP deployments
  // too, where crypto.randomUUID may be unavailable outside secure contexts.
  const nextRequestId = requestId ?? (() => `history-${Date.now().toString(36)}-${++sequence}`);

  const update = (patch: Partial<HistoryView>) => {
    if (disposed) return;
    view = { ...view, ...patch };
    publish(view);
  };

  const cancelPending = () => {
    clearTimeout(timer);
    timer = undefined;
    pending = null;
  };

  const fail = (message: string) => {
    if (!pending) return;
    retryDestination = { cursors: pending.cursors, edge: pending.edge };
    cancelPending();
    update({ loading: false, error: message });
  };

  const navigate = (destination: Destination) => {
    if (disposed || !epoch || pending) return;
    const id = nextRequestId();
    pending = { ...destination, requestId: id, epoch };
    retryDestination = null;
    update({ active: true, loading: true, error: null });
    try {
      if (!send({ type: "load_history", requestId: id, epoch, cursor: destination.cursors.at(-1) })) {
        fail("未连接到服务器，请重新连接后重试。");
        return;
      }
    } catch {
      fail("无法发送历史记录请求，请重试。");
      return;
    }
    if (pending?.requestId === id) {
      timer = setTimeout(() => {
        if (pending?.requestId === id) fail("加载历史记录超时，请重试。");
      }, timeoutMs);
    }
  };

  const returnToLatest = () => {
    if (disposed) return;
    cancelPending();
    cursors = [];
    retryDestination = null;
    update({
      ...EMPTY_HISTORY_VIEW,
      navigation: { revision: view.navigation.revision + 1, edge: "bottom" },
    });
  };

  return {
    setEpoch(next: string | undefined) {
      if (disposed || next === epoch) return;
      epoch = next;
      returnToLatest();
    },
    browse() {
      navigate({ cursors: [undefined], edge: "bottom" });
    },
    earlier() {
      if (!view.page?.olderCursor) return;
      navigate({ cursors: [...cursors, view.page.olderCursor], edge: "bottom" });
    },
    newer() {
      if (cursors.length < 2) return;
      navigate({ cursors: cursors.slice(0, -1), edge: "top" });
    },
    retry() {
      if (retryDestination) navigate(retryDestination);
    },
    returnToLatest,
    receive(message: HistoryResponse) {
      if (disposed || !pending || message.requestId !== pending.requestId || message.epoch !== epoch) return;
      if (message.type === "history_error") {
        fail(message.message);
        return;
      }
      const destination = pending;
      cancelPending();
      cursors = destination.cursors;
      retryDestination = null;
      update({
        page: message.page,
        loading: false,
        error: null,
        canLoadNewer: cursors.length > 1,
        navigation: { revision: view.navigation.revision + 1, edge: destination.edge },
      });
    },
    disconnect() {
      if (!disposed) fail("连接已断开，重新连接后可重试加载历史记录。");
    },
    dispose() {
      disposed = true;
      cancelPending();
      cursors = [];
      retryDestination = null;
      view = EMPTY_HISTORY_VIEW;
    },
  };
}
