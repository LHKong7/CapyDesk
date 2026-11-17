import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createHistoryController, EMPTY_HISTORY_VIEW } from "./history-controller";
import type { ClientMessage, HistoryPage } from "./protocol";

type Request = Extract<ClientMessage, { type: "load_history" }>;

function page(id: string, olderCursor: string | null = null): HistoryPage {
  return { messages: [{ id, role: "user", content: id }], reviews: {}, olderCursor };
}

function harness(t: TestContext, timeoutMs = 30_000) {
  let view = EMPTY_HISTORY_VIEW;
  let sequence = 0;
  let connected = true;
  const requests: Request[] = [];
  const controller = createHistoryController(
    (next) => { view = next; },
    (request) => { requests.push(request); return connected; },
    () => `request-${++sequence}`,
    timeoutMs,
  );
  controller.setEpoch("first");
  t.after(() => controller.dispose());
  return {
    controller,
    requests,
    view: () => view,
    connected(value: boolean) { connected = value; },
    reply(result: HistoryPage, request = requests.at(-1)!) {
      controller.receive({ type: "history_page", requestId: request.requestId, epoch: request.epoch, page: result });
    },
  };
}

test("paging replaces the visible body and navigates back using cursors only", (t) => {
  const h = harness(t);
  h.controller.browse();
  assert.equal(h.requests[0].cursor, undefined);
  const latest = page("latest", "before-latest");
  h.reply(latest);
  assert.equal(h.view().page, latest);
  assert.equal(h.view().canLoadNewer, false);

  h.controller.earlier();
  assert.equal(h.view().page, latest, "Keep the current page while loading");
  assert.equal(h.requests[1].cursor, "before-latest");
  const middle = page("middle", "before-middle");
  h.reply(middle);
  assert.equal(h.view().page, middle);
  assert.equal(h.view().page?.messages.length, 1, "Do not prepend or retain previous page bodies");
  assert.equal(h.view().navigation.edge, "bottom");

  h.controller.earlier();
  assert.equal(h.requests[2].cursor, "before-middle");
  h.reply(page("oldest"));
  h.controller.newer();
  assert.equal(h.requests[3].cursor, "before-latest");
  h.reply(middle);
  assert.equal(h.view().navigation.edge, "top");
  h.controller.newer();
  assert.equal(h.requests[4].cursor, undefined);
  h.reply(latest);
  assert.equal(h.view().canLoadNewer, false);
  assert.equal(h.view().page, latest);
});

test("same-epoch snapshots preserve the history page and a new epoch discards it", (t) => {
  const h = harness(t);
  h.controller.browse();
  h.reply(page("first-page", "older"));
  const before = h.view();
  h.controller.setEpoch("first");
  assert.equal(h.view(), before);

  h.controller.earlier();
  const oldRequest = h.requests.at(-1)!;
  h.controller.setEpoch("second");
  assert.equal(h.view().active, false);
  assert.equal(h.view().page, null);
  assert.equal(h.view().loading, false);
  h.reply(page("stale"), oldRequest);
  assert.equal(h.view().page, null);
  h.controller.browse();
  assert.equal(h.requests.at(-1)?.epoch, "second");
  assert.equal(h.requests.at(-1)?.cursor, undefined);
});

test("responses must match the pending request and epoch", (t) => {
  const h = harness(t);
  h.controller.browse();
  const firstRequest = h.requests[0];
  h.reply(page("first", "older"));
  h.controller.earlier();
  const pending = h.requests.at(-1)!;
  h.reply(page("out-of-order"), firstRequest);
  h.controller.receive({ type: "history_page", requestId: pending.requestId, epoch: "wrong", page: page("wrong-session") });
  assert.equal(h.view().page?.messages[0].id, "first");
  assert.equal(h.view().loading, true);
  h.reply(page("correct"));
  assert.equal(h.view().page?.messages[0].id, "correct");
  h.reply(page("duplicate"));
  assert.equal(h.view().page?.messages[0].id, "correct");
});

test("errors retain the current page and retry the failed destination with a new id", (t) => {
  const h = harness(t);
  h.controller.browse();
  const current = page("current", "older");
  h.reply(current);
  h.controller.earlier();
  const failed = h.requests.at(-1)!;
  h.controller.receive({ type: "history_error", requestId: failed.requestId, epoch: failed.epoch, message: "暂时无法读取" });
  assert.equal(h.view().page, current);
  assert.equal(h.view().error, "暂时无法读取");
  assert.equal(h.view().loading, false);
  h.controller.retry();
  assert.equal(h.requests.at(-1)?.cursor, failed.cursor);
  assert.notEqual(h.requests.at(-1)?.requestId, failed.requestId);
  h.reply(page("retry-ok"));
  assert.equal(h.view().error, null);
  assert.equal(h.view().page?.messages[0].id, "retry-ok");
});

test("disconnect cancels pending work; late replies cannot replace the saved page", (t) => {
  const h = harness(t);
  h.controller.browse();
  const current = page("current", "older");
  h.reply(current);
  h.controller.earlier();
  const disconnected = h.requests.at(-1)!;
  h.controller.disconnect();
  assert.equal(h.view().loading, false);
  h.reply(page("late"), disconnected);
  assert.equal(h.view().page, current);
  h.controller.setEpoch("first");
  h.controller.retry();
  h.reply(page("reconnected"));
  assert.equal(h.view().page?.messages[0].id, "reconnected");
});

test("returning to live clears the page and cursor history and rejects late responses", (t) => {
  const h = harness(t);
  h.controller.browse();
  h.reply(page("history", "older"));
  h.controller.earlier();
  const late = h.requests.at(-1)!;
  h.controller.returnToLatest();
  assert.equal(h.view().active, false);
  assert.equal(h.view().page, null);
  assert.equal(h.view().canLoadNewer, false);
  assert.equal(h.view().navigation.edge, "bottom");
  h.reply(page("late"), late);
  assert.equal(h.view().page, null);
  h.controller.browse();
  assert.equal(h.requests.at(-1)?.cursor, undefined);
});

test("failed sends and timeouts stop the loading indicator and can be retried", async (t) => {
  const h = harness(t, 5);
  h.connected(false);
  h.controller.browse();
  assert.equal(h.view().loading, false);
  assert.match(h.view().error ?? "", /未连接/);
  h.connected(true);
  h.controller.retry();
  assert.equal(h.view().loading, true);
  await delay(15);
  assert.equal(h.view().loading, false);
  assert.match(h.view().error ?? "", /超时/);
  h.controller.retry();
  h.reply(page("ok"));
  assert.equal(h.view().error, null);
});

test("disposing ignores all subsequent responses and navigation", (t) => {
  const h = harness(t);
  h.controller.browse();
  const before = h.view();
  h.controller.dispose();
  h.reply(page("late"));
  h.controller.browse();
  h.controller.setEpoch("other");
  assert.equal(h.view(), before);
  assert.equal(h.requests.length, 1);
});
