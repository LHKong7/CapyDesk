/**
 * Run reports (lib/report/): picking a run from a session file, its steps,
 * screenshots, files, usage and status; the HTML and Markdown renderings
 * (escaped, no scripts); share links that expire and can be deleted.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { REVIEW_ENTRY_TYPE } from "../lib/agent/approval-shared";
import { withAttachments } from "../lib/agent/attachments";
import { buildRunReport } from "../lib/report/build";
import { markdownToHtml, renderReportHtml, renderReportMarkdown } from "../lib/report/render";
import { ShareStore } from "../lib/report/shares";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da6364f8ffbf1e000502027fc8dcd9e70000000049454e44ae426082", "hex").toString("base64");
const agent = { id: "main", name: "默认" };

let n = 0;
let parent: string | null = null;
function entry(type: string, fields: Record<string, unknown>, minute: number) {
  const id = `e${++n}`;
  const value = { type, id, parentId: parent, timestamp: new Date(2026, 10, 25, 9, minute).toISOString(), ...fields };
  parent = id;
  return value;
}
const usage = (tokens: number, cost: number) => ({ input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens, cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost } });

function sessionFile() {
  n = 0;
  parent = null;
  const lines = [
    { type: "session", version: 3, id: "019a0000-0000-7000-8000-00000000abcd", timestamp: new Date(2026, 10, 25, 9, 0).toISOString(), cwd: "/w" },
    entry("model_change", { provider: "faux", modelId: "m" }, 0),
    entry("message", { message: { role: "user", content: [{ type: "text", text: "first task" }] } }, 1),
    entry("message", { message: { role: "assistant", provider: "faux", model: "m", stopReason: "stop", usage: usage(10, 0.001), content: [{ type: "text", text: "done one" }] } }, 2),
    entry("message", { message: { role: "user", content: [{ type: "text", text: withAttachments("整理 <报告> 并截图", ["uploads/a.docx"]) }] } }, 10),
    entry("message", { message: { role: "assistant", provider: "faux", model: "m", stopReason: "toolUse", usage: usage(100, 0.01), content: [
      { type: "text", text: "先看看桌面。" },
      { type: "toolCall", id: "t1", name: "screenshot", arguments: {} },
      { type: "toolCall", id: "t2", name: "write", arguments: { path: "/w/out.md", content: "x".repeat(5000) } },
    ] } }, 11),
    entry("custom", { customType: REVIEW_ENTRY_TYPE, data: { toolCallId: "t2", toolName: "write", mode: "user", decision: "allow" } }, 11),
    entry("message", { message: { role: "toolResult", toolCallId: "t1", toolName: "screenshot", isError: false, content: [{ type: "text", text: "Screenshot" }, { type: "image", data: PNG, mimeType: "image/png" }] } }, 12),
    entry("message", { message: { role: "toolResult", toolCallId: "t2", toolName: "write", isError: true, content: [{ type: "text", text: "<b>disk full</b>" }] } }, 13),
    entry("message", { message: { role: "assistant", provider: "faux", model: "m", stopReason: "stop", usage: usage(50, 0.005), content: [{ type: "text", text: "## 结果\n\n- 写入失败 <script>alert(1)</script>\n- 见 [文档](https://example.com/a)" }] } }, 15),
  ];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "capydesk-report-"));
  const file = path.join(dir, "s.jsonl");
  fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  return file;
}

test("the latest run: prompt, steps, review, screenshots, files, usage and answer", async () => {
  const file = sessionFile();
  const report = (await buildRunReport(file, {}, { agent, images: "url", toUrl: () => "/agent-images/x.png" }))!;
  assert.equal(report.startEntryId, "e4");
  assert.equal(report.prompt, "整理 <报告> 并截图");
  assert.deepEqual(report.attachments, ["uploads/a.docx"]);
  assert.equal(report.title, "整理 <报告> 并截图");
  assert.equal(report.model, "faux/m");
  assert.equal(report.usage.tokens, 150);
  assert.ok(Math.abs(report.usage.cost - 0.015) < 1e-9);
  assert.equal(report.status, "done");
  assert.equal(report.endedAt - report.startedAt, 5 * 60_000);
  assert.deepEqual(report.steps.map((step) => step.kind), ["text", "tool", "tool"], "the final answer is not repeated as a step");
  const [, shot, write] = report.steps;
  assert.ok(shot.kind === "tool" && write.kind === "tool");
  assert.equal(shot.label, "截图");
  assert.deepEqual(shot.images, [{ mimeType: "image/png", url: "/agent-images/x.png" }]);
  assert.equal(shot.durationMs, 60_000);
  assert.equal(write.isError, true);
  assert.equal(write.review?.decision, "allow");
  assert.match(String(write.args.content), /共 5000 字/, "long arguments are shortened");
  assert.deepEqual(report.files, [{ path: "/w/out.md", tool: "write" }]);
  assert.deepEqual(report.counts, { tools: 2, errors: 1, images: 1, omittedImages: 0 });
  assert.match(report.answer!, /写入失败/);
});

test("runs are picked by entry, by time, or not found", async () => {
  const file = sessionFile();
  const first = (await buildRunReport(file, { entryId: "e3" }, { agent, images: "none" }))!;
  assert.equal(first.startEntryId, "e2");
  assert.equal(first.answer, "done one");
  assert.deepEqual(first.steps, []);
  const byTime = (await buildRunReport(file, { after: new Date(2026, 10, 25, 9, 5).getTime() }, { agent, images: "none" }))!;
  assert.equal(byTime.startEntryId, "e4");
  assert.equal(await buildRunReport(file, { entryId: "nope" }, { agent, images: "none" }), null);
  assert.equal(await buildRunReport(file, { after: new Date(2027, 0, 1).getTime() }, { agent, images: "none" }), null);
  const limited = (await buildRunReport(file, {}, { agent, images: "data", maxImages: 0 }))!;
  assert.equal(limited.counts.omittedImages, 1);
});

test("the HTML page escapes everything and runs nothing; Markdown keeps the text", async () => {
  const report = (await buildRunReport(sessionFile(), {}, { agent, images: "data" }))!;
  const html = renderReportHtml(report, new Date(2026, 10, 25, 10).getTime());
  assert.ok(!/<script/i.test(html), "no script elements");
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&lt;b&gt;disk full&lt;\/b&gt;/);
  assert.match(html, /整理 &lt;报告&gt; 并截图/);
  assert.match(html, /<img loading="lazy" alt="截图" src="data:image\/png;base64,/);
  assert.match(html, /<a href="https:\/\/example.com\/a" rel="noopener noreferrer nofollow" target="_blank">文档<\/a>/);
  const md = renderReportMarkdown(report);
  assert.match(md, /^# 运行报告：整理 <报告> 并截图/);
  assert.match(md, /2\. \*\*写入文件\*\*/);
  assert.match(md, /Markdown 不含截图/);
});

test("markdownToHtml: lists, code, headings, no raw HTML or javascript links", () => {
  const html = markdownToHtml("# T\n\n1. a\n2. **b**\n\n```\n<x>\n```\n[x](javascript:alert(1)) `c<d>`");
  assert.match(html, /<h3>T<\/h3>/);
  assert.match(html, /<ol><li>a<\/li><li><strong>b<\/strong><\/li><\/ol>/);
  assert.match(html, /<pre><code>&lt;x&gt;<\/code><\/pre>/);
  assert.ok(!html.includes("href=\"javascript"));
  assert.match(html, /<code>c&lt;d&gt;<\/code>/);
});

function fakeResponse() {
  const response = { status: 0, headers: {} as Record<string, unknown>, body: "" };
  const res = {
    setHeader(name: string, value: unknown) {
      response.headers[name.toLowerCase()] = value;
    },
    writeHead(status: number, headers: Record<string, unknown> = {}) {
      response.status = status;
      for (const [name, value] of Object.entries(headers)) response.headers[name.toLowerCase()] = value;
      return res;
    },
    end(body?: string | Buffer) {
      response.body = body ? body.toString() : "";
      return res;
    },
  };
  return { res: res as unknown as ServerResponse, response };
}

test("share links: served read-only with a strict policy, until they expire or are deleted", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "capydesk-shares-"));
  let now = Date.now();
  const store = new ShareStore(dir, () => now);
  const share = store.create({ html: "<!doctype html><p>hi</p>", title: "t", agentName: "a", days: 1 });
  assert.match(share.id, /^[A-Za-z0-9_-]{24}$/);
  assert.equal(store.list().length, 1);

  const get = (url: string, method = "GET") => {
    const { res, response } = fakeResponse();
    const handled = store.handle({ url, method } as IncomingMessage, res);
    return { handled, ...response };
  };
  assert.equal(get("/other").handled, false);
  const page = get(`/share/${share.id}`);
  assert.equal(page.status, 200);
  assert.equal(page.body, "<!doctype html><p>hi</p>");
  assert.match(String(page.headers["content-security-policy"]), /default-src 'none'/);
  assert.equal(page.headers["referrer-policy"], "no-referrer");
  assert.equal(get(`/share/${share.id}`, "POST").status, 405);
  assert.equal(get("/share/../../etc/passwd").status, 404);
  assert.equal(get(`/share/${"x".repeat(24)}`).status, 404);

  now += 2 * 86_400_000;
  assert.equal(get(`/share/${share.id}`).status, 404, "expired");
  assert.equal(store.list().length, 0);
  assert.ok(!fs.existsSync(path.join(dir, "shares", `${share.id}.html`)), "the expired page is removed");

  now = Date.now();
  const other = store.create({ html: "x", title: "t", agentName: "a", days: 7 });
  store.delete(other.id);
  assert.equal(get(`/share/${other.id}`).status, 404);
  assert.throws(() => store.delete("bad"), /无效/);
});
