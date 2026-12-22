import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { HistoryMedia, parseRange } from "../lib/agent/history-media";
import type { AgentEvent, ChatMessage, ContentBlock } from "../lib/agent/protocol";

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
const image = (bytes = jpeg, mimeType = "image/jpeg") => ({ type: "image" as const, mimeType, data: bytes.toString("base64") });
const imageUrl = (message: ChatMessage) => (message.content as (ContentBlock & { url?: string })[])[0].url!;

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "capydesk-history-media-"));
  return { dir, media: new HistoryMedia(dir), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test("projection stores original image bytes privately and reuses their immutable URL", () => {
  const { dir, media, cleanup } = fixture();
  try {
    const original: ChatMessage = { role: "toolResult", toolCallId: "screenshot-1", content: [image()], details: { width: 1 } };
    const before = JSON.stringify(original);
    Object.freeze((original.content as ContentBlock[])[0]);
    Object.freeze(original.content);
    Object.freeze(original);
    const projected = media.projectMessage(original);
    assert.notEqual(projected, original);
    assert.equal(JSON.stringify(original), before);
    assert.equal((projected.content as ContentBlock[])[0].type, "image");
    assert.equal((projected.content as ReturnType<typeof image>[])[0].data, "");
    const id = `${createHash("sha256").update(jpeg).digest("hex")}.jpeg`;
    assert.equal(imageUrl(projected), `/agent-images/${id}`);
    const file = path.join(dir, "history-images", id);
    assert.deepEqual(fs.readFileSync(file), jpeg);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    fs.utimesSync(file, 10, 10);
    assert.equal(imageUrl(media.projectMessage(original)), imageUrl(projected));
    assert.equal(fs.statSync(file).mtimeMs, 10_000);
    assert.equal(imageUrl(media.projectMessage(projected)), imageUrl(projected));
    const serialized = JSON.stringify(projected);
    assert.ok(!serialized.includes(jpeg.toString("base64")));
    const transcript = path.join(dir, "transcript.jsonl");
    fs.writeFileSync(transcript, serialized);
    assert.ok(!fs.readFileSync(transcript, "utf8").includes(jpeg.toString("base64")));
    assert.deepEqual(fs.readdirSync(path.dirname(file)), [id]);
  } finally { cleanup(); }
});

test("all message and tool-result event paths project image data without changing pi events", () => {
  const { media, cleanup } = fixture();
  try {
    const content = [image(), { type: "text" as const, text: "screenshot taken" }];
    const events: AgentEvent[] = [
      { type: "message_start", message: { role: "user", content } },
      { type: "message_end", message: { role: "toolResult", toolCallId: "call-1", content } },
      { type: "tool_execution_update", toolCallId: "call-1", toolName: "screenshot", args: {}, partialResult: { content, details: { width: 1280 } } },
      { type: "tool_execution_end", toolCallId: "call-1", toolName: "screenshot", result: { content, details: { width: 1280 } }, isError: false, durationMs: 12 },
    ];
    const before = JSON.stringify(events);
    const projected = events.map((event) => media.projectEvent(event));
    assert.equal(JSON.stringify(events), before);
    for (const event of projected) {
      assert.ok(!JSON.stringify(event).includes(jpeg.toString("base64")));
      assert.ok(JSON.stringify(event).includes("/agent-images/"));
      assert.ok(JSON.stringify(event).includes("screenshot taken"));
    }
    assert.equal(projected[3].type === "tool_execution_end" && projected[3].durationMs, 12);
    const delta: AgentEvent = { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hello" } };
    assert.equal(media.projectEvent(delta), delta);
    for (const mime of ["image/png", "image/jpeg", "image/gif", "image/webp"]) {
      assert.match(imageUrl(media.projectMessage({ role: "user", content: [image(jpeg, mime)] })), /\.(png|jpeg|gif|webp)$/);
    }
    assert.throws(() => media.projectMessage({ role: "user", content: [image(jpeg, "image/svg+xml")] }), /Unsupported/);
    assert.throws(() => media.projectMessage({ role: "user", content: [{ ...image(), data: "bad$base64" }] }), /Invalid/);
    assert.throws(() => media.projectMessage({ role: "user", content: [{ ...image(), data: "", url: "https://outside.test/tracker" } as ContentBlock] }), /Invalid/);
  } finally { cleanup(); }
});

function get(server: Server, url: string, headers: Record<string, string> = {}, method = "GET") {
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer; chunks: number }>((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port: address.port, path: url, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.once("error", reject);
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks), chunks: chunks.length }));
    });
    req.once("error", reject);
    req.end();
  });
}

test("HTTP streams exact bytes with private headers and permits same-origin image requests without Origin", { timeout: 10_000 }, async () => {
  const { media, cleanup } = fixture();
  const bytes = Buffer.alloc(1024 * 1024, 0x45);
  jpeg.copy(bytes);
  const url = imageUrl(media.projectMessage({ role: "user", content: [image(bytes)] }));
  const server = createServer((req, res) => { if (!media.handle(req, res)) res.writeHead(418).end(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const response = await get(server, url, { "sec-fetch-site": "same-origin" });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, bytes);
    assert.ok(response.chunks > 1);
    assert.equal(response.headers["content-type"], "image/jpeg");
    assert.equal(response.headers["content-length"], String(bytes.length));
    assert.equal(response.headers["cache-control"], "private, no-store");
    assert.equal(response.headers["x-content-type-options"], "nosniff");
    assert.equal(response.headers["cross-origin-resource-policy"], "same-origin");
    const head = await get(server, url, {}, "HEAD");
    assert.equal(head.status, 200);
    assert.equal(head.body.length, 0);
    assert.equal(head.headers["content-length"], String(bytes.length));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    assert.equal((await get(server, url, { origin: `http://127.0.0.1:${address.port}` })).status, 200);
    assert.equal((await get(server, "/unrelated")).status, 418);
  } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); cleanup(); }
});

test("HTTP rejects cross-origin requests, invalid IDs, traversal, symlinks and unsupported methods", { timeout: 10_000 }, async () => {
  const { dir, media, cleanup } = fixture();
  const url = imageUrl(media.projectMessage({ role: "user", content: [image()] }));
  const server = createServer((req, res) => { if (!media.handle(req, res)) res.writeHead(418).end(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const deniedHeaders: Record<string, string>[] = [
      { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" },
      { origin: "https://outside.test" }, { referer: "https://outside.test/page" },
      { host: "rebind.invalid" }, { origin: "null" },
    ];
    for (const headers of deniedHeaders) assert.equal((await get(server, url, headers)).status, 403);
    const post = await get(server, url, {}, "POST");
    assert.equal(post.status, 405);
    assert.equal(post.headers.allow, "GET, HEAD");
    for (const invalid of [
      "../transcript.jsonl", "%2e%2e%2ftranscript.jsonl", "not-a-hash.jpeg",
      `${"0".repeat(64)}.jpeg`, `${"a".repeat(64)}.svg`, `${"a".repeat(64)}.jpeg/extra`,
    ]) assert.equal((await get(server, `/agent-images/${invalid}`)).status, 404);
    const privateFile = path.join(dir, "private.txt");
    fs.writeFileSync(privateFile, "private fixture");
    const linkId = `${"b".repeat(64)}.jpeg`;
    fs.symlinkSync(privateFile, path.join(dir, "history-images", linkId));
    assert.equal((await get(server, `/agent-images/${linkId}`)).status, 404);
  } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); cleanup(); }
});

test("recordings are stored and served like images, in parts when asked (Safari plays nothing else)", { timeout: 10_000 }, async () => {
  const { dir, media, cleanup } = fixture();
  const wav = Buffer.concat([Buffer.from("RIFF"), Buffer.from(Array.from({ length: 996 }, (_, i) => i % 256))]);
  const projected = media.projectMessage({ role: "user", content: [{ type: "text", text: "听" }, { type: "audio", mimeType: "audio/wav", data: wav.toString("base64") }] });
  const block = (projected.content as ContentBlock[])[1] as { type: string; data: string; url?: string };
  const id = `${createHash("sha256").update(wav).digest("hex")}.wav`;
  assert.deepEqual(block, { type: "audio", mimeType: "audio/wav", data: "", url: `/agent-images/${id}` });
  assert.deepEqual(fs.readFileSync(path.join(dir, "history-images", id)), wav);
  const server = createServer((req, res) => { if (!media.handle(req, res)) res.writeHead(418).end(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const whole = await get(server, block.url!);
    assert.equal(whole.status, 200);
    assert.deepEqual(whole.body, wav);
    assert.equal(whole.headers["content-type"], "audio/wav");
    assert.equal(whole.headers["accept-ranges"], "bytes");
    const first = await get(server, block.url!, { range: "bytes=0-1" });
    assert.equal(first.status, 206);
    assert.deepEqual(first.body, wav.subarray(0, 2));
    assert.equal(first.headers["content-range"], "bytes 0-1/1000");
    assert.equal(first.headers["content-length"], "2");
    assert.deepEqual((await get(server, block.url!, { range: "bytes=900-" })).body, wav.subarray(900));
    const beyond = await get(server, block.url!, { range: "bytes=1000-" });
    assert.equal(beyond.status, 416);
    assert.equal(beyond.headers["content-range"], "bytes */1000");
    assert.equal((await get(server, block.url!, { range: "bytes=0-1", "sec-fetch-site": "cross-site" })).status, 403);
  } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); cleanup(); }

  assert.deepEqual(parseRange("bytes=-100", 1000), { start: 900, end: 999 });
  assert.deepEqual(parseRange("bytes=10-5000", 1000), { start: 10, end: 999 });
  assert.equal(parseRange("bytes=5-2", 1000), "invalid");
  assert.equal(parseRange("bytes=0-1,5-6", 1000), null, "several parts: the whole file");
  assert.equal(parseRange(undefined, 1000), null);
});
