/**
 * The WebSocket heartbeat of /agent and /websockify (lib/desktop/heartbeat.ts):
 * a client that answers pings stays, one that stops answering is closed, so
 * what the server keeps for it goes.
 */
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

import WebSocket, { WebSocketServer } from "ws";

import { keepAlive } from "../lib/desktop/heartbeat";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("the heartbeat closes a connection that stops answering pings and keeps one that answers", async (t) => {
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  const stop = keepAlive(wss, 50);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    stop();
    for (const client of wss.clients) client.terminate();
    wss.close();
    server.close();
  });
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const open = (options: WebSocket.ClientOptions = {}) => new Promise<WebSocket>((resolve, reject) => {
    const socket = new WebSocket(url, options);
    socket.once("open", () => resolve(socket));
    socket.once("error", reject);
  });

  const answering = await open();
  // A peer that is gone (a laptop asleep) never answers.
  const silent = await open({ autoPong: false });
  const closed = new Promise<void>((resolve) => silent.once("close", () => resolve()));
  await closed;
  await sleep(150);
  assert.equal(answering.readyState, WebSocket.OPEN, "the answering client stays");
  assert.equal(wss.clients.size, 1, "the server let go of the silent one");
  answering.close();
});
