/**
 * A run report as a self-contained HTML page (exports and share links: no
 * scripts, inline styles, images as data URLs) or as Markdown.
 * Dependency-free; everything from the session is escaped.
 */
import { durationText, REPORT_STATUS_TEXT, type ReportStep, type RunReportData } from "./report-config";

const escapeHtml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const time = (at: number) => new Date(at).toLocaleString("zh-CN", { hour12: false });

function usageLine(data: RunReportData): string {
  const tokens = data.usage.tokens >= 1000 ? `${(data.usage.tokens / 1000).toFixed(1)}k` : String(data.usage.tokens);
  return `${tokens} tokens${data.usage.cost > 0 ? ` · US$${data.usage.cost.toFixed(data.usage.cost < 1 ? 4 : 2)}` : ""}`;
}

/** Inline Markdown: code, bold, http(s) links; the text is escaped first. */
function inline(text: string): string {
  const parts = text.split(/(`[^`\n]+`)/g);
  return parts.map((part) => {
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
    let html = escapeHtml(part);
    html = html.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
    html = html.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_match, label: string, url: string) =>
      `<a href="${url}" rel="noopener noreferrer nofollow" target="_blank">${label}</a>`);
    return html;
  }).join("");
}

/** A small, safe subset of Markdown for the agent's answer: paragraphs, headings, lists, code blocks, quotes. */
export function markdownToHtml(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let paragraph: string[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;
  const flushParagraph = () => {
    if (paragraph.length) out.push(`<p>${paragraph.map(inline).join("<br>")}</p>`);
    paragraph = [];
  };
  const flushList = () => {
    if (list) out.push(`<${list.ordered ? "ol" : "ul"}>${list.items.map((item) => `<li>${inline(item)}</li>`).join("")}</${list.ordered ? "ol" : "ul"}>`);
    list = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^\s*```/.exec(line);
    if (fence) {
      flushParagraph();
      flushList();
      const code: string[] = [];
      for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) code.push(lines[i]);
      out.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flushParagraph();
      flushList();
      const level = Math.min(6, heading[1].length + 2);
      out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      continue;
    }
    const item = /^\s*(?:([-*+])|(\d+)[.)])\s+(.*)$/.exec(line);
    if (item) {
      flushParagraph();
      const ordered = Boolean(item[2]);
      if (list && list.ordered !== ordered) flushList();
      list ??= { ordered, items: [] };
      list.items.push(item[3]);
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      flushParagraph();
      flushList();
      out.push(`<blockquote>${inline(line.replace(/^\s*>\s?/, ""))}</blockquote>`);
      continue;
    }
    if (!line.trim()) {
      flushParagraph();
      flushList();
      continue;
    }
    flushList();
    paragraph.push(line);
  }
  flushParagraph();
  flushList();
  return out.join("\n");
}

function argsText(args: Record<string, unknown>): string {
  return Object.keys(args).length ? JSON.stringify(args, null, 2) : "";
}

function stepHtml(step: ReportStep, index: number): string {
  const when = step.at ? `<span class="muted">${escapeHtml(new Date(step.at).toLocaleTimeString("zh-CN", { hour12: false }))}</span>` : "";
  switch (step.kind) {
    case "text":
      return `<li class="step text"><div class="say">${markdownToHtml(step.text)}</div></li>`;
    case "note":
      return `<li class="step note"><span class="muted">${escapeHtml(step.text)}</span></li>`;
    case "message":
      return `<li class="step message"><div class="quote"><span class="muted">${step.from === "group" ? "群消息" : "用户补充"}</span>${markdownToHtml(step.text)}</div></li>`;
    case "tool": {
      const state = step.result === undefined ? `<span class="badge warn">未完成</span>` : step.isError ? `<span class="badge bad">失败</span>` : `<span class="badge ok">完成</span>`;
      const review = step.review
        ? `<span class="badge ${step.review.decision === "allow" ? "ok" : "bad"}">${step.review.decision === "allow" ? "已批准" : "已拒绝"}</span>`
        : "";
      const duration = step.durationMs !== undefined ? `<span class="muted">${escapeHtml(durationText(step.durationMs))}</span>` : "";
      const args = argsText(step.args);
      const details = args || step.result
        ? `<details><summary>参数和结果</summary>${args ? `<pre>${escapeHtml(args)}</pre>` : ""}${step.result ? `<pre>${escapeHtml(step.result)}</pre>` : ""}${step.review?.reason ? `<p class="muted">审批理由：${escapeHtml(step.review.reason)}</p>` : ""}</details>`
        : "";
      const images = step.images
        .filter((image) => image.data && /^image\/(png|jpeg|gif|webp)$/.test(image.mimeType) && /^[A-Za-z0-9+/=]+$/.test(image.data))
        .map((image) => `<img loading="lazy" alt="截图" src="data:${image.mimeType};base64,${image.data}">`)
        .join("");
      return `<li class="step tool"><div class="head"><span class="index">${index}</span><strong>${escapeHtml(step.label)}</strong><code>${escapeHtml(step.summary)}</code>${state}${review}${duration}${when}</div>${details}${images ? `<div class="shots">${images}</div>` : ""}</li>`;
    }
  }
}

/** The report as one HTML file: no scripts, no external resources. */
export function renderReportHtml(data: RunReportData, generatedAt = Date.now()): string {
  let toolIndex = 0;
  const steps = data.steps.map((step) => stepHtml(step, step.kind === "tool" ? ++toolIndex : 0)).join("\n");
  const files = data.files.length
    ? `<section><h2>修改的文件</h2><ul class="files">${data.files.map((file) => `<li><code>${escapeHtml(file.path)}</code> <span class="muted">${escapeHtml(file.tool)}</span></li>`).join("")}</ul><p class="muted">只列出文件工具写过的文件；终端命令改动的文件见工作区的版本记录。</p></section>`
    : "";
  const omitted = data.counts.omittedImages ? `<p class="muted">另有 ${data.counts.omittedImages} 张截图没有放进报告。</p>` : "";
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(`运行报告 · ${data.title}`)}</title>
<style>
:root { color-scheme: light dark; --bg: #fafafa; --fg: #18181b; --muted: #71717a; --card: #ffffff; --line: #e4e4e7; --accent: #0284c7; --ok: #15803d; --bad: #b91c1c; --warn: #b45309; --code: #f4f4f5; }
@media (prefers-color-scheme: dark) { :root { --bg: #09090b; --fg: #f4f4f5; --muted: #a1a1aa; --card: #18181b; --line: #27272a; --accent: #38bdf8; --ok: #4ade80; --bad: #f87171; --warn: #fbbf24; --code: #27272a; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
main { max-width: 860px; margin: 0 auto; padding: 32px 16px 64px; }
header .brand { color: var(--muted); font-size: 13px; letter-spacing: .02em; }
h1 { font-size: 24px; line-height: 1.35; margin: 6px 0 12px; word-break: break-word; }
h2 { font-size: 16px; margin: 32px 0 10px; }
.meta { display: flex; flex-wrap: wrap; gap: 6px 16px; color: var(--muted); font-size: 13px; }
.card, .step { background: var(--card); border: 1px solid var(--line); border-radius: 10px; }
.card { padding: 14px 16px; white-space: pre-wrap; word-break: break-word; }
ol.steps { list-style: none; padding: 0; margin: 0; display: grid; gap: 8px; }
.step { padding: 10px 14px; }
.step.note { background: transparent; border-style: dashed; font-size: 13px; }
.step.text { border-left: 3px solid var(--accent); }
.head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; }
.head code { font-size: 13px; color: var(--muted); word-break: break-all; }
.index { display: inline-flex; min-width: 22px; height: 22px; align-items: center; justify-content: center; border-radius: 99px; background: var(--code); font-size: 12px; color: var(--muted); }
.badge { font-size: 12px; padding: 0 7px; border-radius: 99px; border: 1px solid currentColor; }
.badge.ok { color: var(--ok); } .badge.bad { color: var(--bad); } .badge.warn { color: var(--warn); }
.muted { color: var(--muted); font-size: 13px; }
details { margin-top: 8px; } summary { cursor: pointer; color: var(--muted); font-size: 13px; }
pre { background: var(--code); border-radius: 8px; padding: 10px 12px; overflow: auto; font-size: 12.5px; line-height: 1.5; white-space: pre-wrap; word-break: break-word; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
p code, li code { background: var(--code); padding: 1px 5px; border-radius: 5px; font-size: 13px; }
.shots { display: grid; gap: 8px; margin-top: 10px; }
.shots img { max-width: 100%; border: 1px solid var(--line); border-radius: 8px; }
.quote { border-left: 3px solid var(--line); padding-left: 10px; }
.answer { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 4px 16px; word-break: break-word; }
.answer a, .say a { color: var(--accent); }
ul.files { padding-left: 20px; }
footer { margin-top: 40px; color: var(--muted); font-size: 12px; }
</style>
</head>
<body>
<main>
<header>
<div class="brand">CapyDesk · 运行报告${data.task ? ` · 定时任务「${escapeHtml(data.task.name)}」` : ""}</div>
<h1>${escapeHtml(data.title)}</h1>
<div class="meta">
<span>Agent：${escapeHtml(data.agent.name)}</span>
${data.model ? `<span>模型：${escapeHtml(data.model)}</span>` : ""}
<span>开始：${escapeHtml(time(data.startedAt))}</span>
<span>用时：${escapeHtml(durationText(data.endedAt - data.startedAt))}</span>
<span>状态：${escapeHtml(REPORT_STATUS_TEXT[data.status])}</span>
<span>用量：${escapeHtml(usageLine(data))}</span>
<span>工具调用：${data.counts.tools}${data.counts.errors ? `（${data.counts.errors} 次失败）` : ""}</span>
${data.task ? `<span>触发：${escapeHtml(data.task.trigger)}</span>` : ""}
</div>
</header>
<section><h2>任务</h2><div class="card">${escapeHtml(data.prompt || "（没有文字）")}</div>${data.attachments.length ? `<p class="muted">附件：${data.attachments.map((file) => `<code>${escapeHtml(file)}</code>`).join("、")}</p>` : ""}</section>
<section><h2>过程</h2>${steps ? `<ol class="steps">${steps}</ol>` : `<p class="muted">没有中间步骤。</p>`}${omitted}</section>
${files}
<section><h2>结果</h2>${data.error ? `<div class="card" style="color: var(--bad)">${escapeHtml(data.error)}</div>` : ""}${data.answer ? `<div class="answer">${markdownToHtml(data.answer)}</div>` : `<p class="muted">没有文字回答。</p>`}</section>
<footer>由 CapyDesk 生成于 ${escapeHtml(time(generatedAt))}</footer>
</main>
</body>
</html>
`;
}

/** The report as Markdown (images left out). */
export function renderReportMarkdown(data: RunReportData, generatedAt = Date.now()): string {
  const lines: string[] = [];
  lines.push(`# 运行报告：${data.title}`, "");
  if (data.task) lines.push(`- 定时任务：${data.task.name}（${data.task.trigger}）`);
  lines.push(
    `- Agent：${data.agent.name}`,
    ...(data.model ? [`- 模型：${data.model}`] : []),
    `- 开始：${time(data.startedAt)}，用时 ${durationText(data.endedAt - data.startedAt)}`,
    `- 状态：${REPORT_STATUS_TEXT[data.status]}`,
    `- 用量：${usageLine(data)}`,
    `- 工具调用：${data.counts.tools}${data.counts.errors ? `（${data.counts.errors} 次失败）` : ""}`,
    "",
    "## 任务",
    "",
    data.prompt || "（没有文字）",
    "",
  );
  if (data.attachments.length) lines.push(`附件：${data.attachments.map((file) => `\`${file}\``).join("、")}`, "");
  lines.push("## 过程", "");
  let index = 0;
  for (const step of data.steps) {
    if (step.kind === "tool") {
      const state = step.result === undefined ? "未完成" : step.isError ? "失败" : "完成";
      const extra = [
        state,
        ...(step.review ? [step.review.decision === "allow" ? "已批准" : "已拒绝"] : []),
        ...(step.durationMs !== undefined ? [durationText(step.durationMs)] : []),
        ...(step.images.length ? [`${step.images.length} 张截图`] : []),
      ].join("，");
      lines.push(`${++index}. **${step.label}** \`${step.summary.replace(/`/g, "'")}\`（${extra}）`);
      if (step.result) {
        const result = step.result.length > 800 ? `${step.result.slice(0, 800)}…` : step.result;
        lines.push("", "   ```text", ...result.split("\n").map((line) => `   ${line}`), "   ```", "");
      }
    } else if (step.kind === "text") {
      lines.push("", ...step.text.split("\n").map((line) => `> ${line}`), "");
    } else if (step.kind === "message") {
      lines.push("", `> **${step.from === "group" ? "群消息" : "用户补充"}**：${step.text.replace(/\n/g, " ")}`, "");
    } else {
      lines.push("", `*${step.text}*`, "");
    }
  }
  if (!data.steps.length) lines.push("没有中间步骤。");
  if (data.counts.images) lines.push("", `*Markdown 不含截图（共 ${data.counts.images + data.counts.omittedImages} 张），导出 HTML 可以看到。*`);
  if (data.files.length) {
    lines.push("", "## 修改的文件", "", ...data.files.map((file) => `- \`${file.path}\`（${file.tool}）`));
  }
  lines.push("", "## 结果", "");
  if (data.error) lines.push(`**出错：** ${data.error}`, "");
  lines.push(data.answer ?? "没有文字回答。", "", "---", "", `由 CapyDesk 生成于 ${time(generatedAt)}`, "");
  return lines.join("\n");
}
