/**
 * The browser tools (capyspark/browser/, capyspark/modules/browser.ts):
 * binary discovery, the URL policy, key names, snapshot rendering, pieces
 * and change lists, the launch arguments, and — when a Chrome or Chromium is
 * installed — the browser itself, headless, against a local test site:
 * navigate, read, click (shadow DOM, iframe, covered elements), type,
 * select, keys, scroll, dialogs, new tabs, downloads, screenshots, refs that
 * outlive their page, a browser that dies, and the WebSocket transport;
 * then the module: what it checks and names before a call is approved.
 *
 *   node --import tsx --test scripts/test-capyspark-browser.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";

import { BROWSER_READ_TOOLS, BROWSER_TOOLS } from "../lib/agent/agent-config";
import { describeTool } from "../lib/agent/tool-meta";
import { findBrowser, isSnapBrowser } from "../lib/desktop/browser";
import { parseKeys } from "../capyspark/browser/keys";
import { browserArgs, parseExtraArgs, prepareProfile } from "../capyspark/browser/launch";
import { BrowserError, BrowserManager, downloadName, uniquePath } from "../capyspark/browser/manager";
import type { SnapshotToken } from "../capyspark/browser/page-script";
import { capyDeskPort, checkUrl } from "../capyspark/browser/policy";
import { diffSnapshots, formatSnapshot, renderTokens, snapshotPiece } from "../capyspark/browser/snapshot";
import { browserModule, downloadDir } from "../capyspark/modules/browser";
import { selectTools } from "../capyspark/tools/select";
import type { ToolDef } from "../capyspark/tools/types";
import type { CapySparkConfig } from "../lib/agent/capyspark-protocol";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "capyspark-browser-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));

// --- finding the browser -------------------------------------------------------------

describe("findBrowser", () => {
  const files = (list: string[]) => (file: string) => list.includes(file);

  test("takes the first deb build on PATH, preferring it to a snap earlier in the list", () => {
    const env = { PATH: "/usr/bin:/snap/bin" };
    const found = findBrowser({
      env,
      platform: "linux",
      isExecutable: files(["/usr/bin/chromium-browser", "/usr/bin/microsoft-edge"]),
      isSnap: (file) => file === "/usr/bin/chromium-browser",
    });
    assert.deepEqual(found, { path: "/usr/bin/microsoft-edge", source: "path", snap: false });
  });

  test("falls back to a snap, flagged as one, when nothing else is there", () => {
    const found = findBrowser({ env: { PATH: "/usr/bin" }, platform: "linux", isExecutable: files(["/usr/bin/chromium-browser"]), isSnap: () => true });
    assert.deepEqual(found, { path: "/usr/bin/chromium-browser", source: "path", snap: true });
  });

  test("google-chrome comes first", () => {
    const found = findBrowser({ env: { PATH: "/opt/bin:/usr/bin" }, platform: "linux", isExecutable: files(["/usr/bin/chromium", "/opt/bin/google-chrome"]), isSnap: () => false });
    assert.equal(found?.path, "/opt/bin/google-chrome");
  });

  test("CAPYDESK_BROWSER wins, as a path or a command, and is not replaced when it is wrong", () => {
    const isExecutable = files(["/custom/chrome", "/usr/bin/google-chrome", "/usr/bin/brave"]);
    assert.equal(findBrowser({ env: { PATH: "/usr/bin", CAPYDESK_BROWSER: "/custom/chrome" }, isExecutable, isSnap: () => false })?.source, "env");
    assert.equal(findBrowser({ env: { PATH: "/usr/bin", CAPYDESK_BROWSER: "brave" }, isExecutable, isSnap: () => false })?.path, "/usr/bin/brave");
    assert.equal(findBrowser({ env: { PATH: "/usr/bin", CAPYDESK_BROWSER: "/missing/chrome" }, isExecutable, isSnap: () => false }), null);
  });

  test("macOS app bundles only on macOS", () => {
    const isExecutable = files(["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]);
    assert.equal(findBrowser({ env: { PATH: "" }, platform: "darwin", isExecutable })?.source, "app");
    assert.equal(findBrowser({ env: { PATH: "" }, platform: "linux", isExecutable }), null);
  });

  test("a script that runs the snap counts as a snap", () => {
    const wrapper = path.join(tmp, "chromium-browser");
    fs.writeFileSync(wrapper, "#!/bin/sh\nexec /snap/bin/chromium \"$@\"\n", { mode: 0o755 });
    const deb = path.join(tmp, "google-chrome");
    fs.writeFileSync(deb, "#!/bin/bash\nexec -a \"$0\" \"$HERE/chrome\" \"$@\"\n", { mode: 0o755 });
    assert.equal(isSnapBrowser(wrapper), true);
    assert.equal(isSnapBrowser(deb), false);
  });
});

// --- the URL policy -----------------------------------------------------------------

describe("checkUrl", () => {
  test("http, https and about:blank; bare hosts get a scheme", () => {
    assert.deepEqual(checkUrl("https://example.com/a?b=1"), { ok: true, url: "https://example.com/a?b=1" });
    assert.deepEqual(checkUrl("example.com/docs"), { ok: true, url: "https://example.com/docs" });
    assert.deepEqual(checkUrl("localhost:5173/app"), { ok: true, url: "http://localhost:5173/app" });
    assert.deepEqual(checkUrl("127.0.0.1:8080"), { ok: true, url: "http://127.0.0.1:8080/" });
    assert.deepEqual(checkUrl("about:blank"), { ok: true, url: "about:blank" });
  });

  test("local files, browser pages, extensions, DevTools, scripts and data are refused", () => {
    for (const url of [
      "file:///etc/passwd", "chrome://settings", "chrome-extension://abc/page.html", "devtools://devtools/bundled/inspector.html",
      "view-source:https://example.com", "javascript:alert(1)", "data:text/html,<b>x</b>", "about:config", "ftp://example.com/x", "blob:https://x/y",
    ]) {
      const verdict = checkUrl(url);
      assert.equal(verdict.ok, false, url);
    }
    assert.match((checkUrl("file:///tmp/x") as { reason: string }).reason, /file tools/);
  });

  test("credentials in the URL and CapyDesk's own interface are refused", () => {
    assert.equal(checkUrl("https://user:pw@example.com").ok, false);
    assert.equal(checkUrl("http://127.0.0.1:3000/", { capyDeskPort: 3000 }).ok, false);
    assert.equal(checkUrl("localhost:3000", { capyDeskPort: 3000 }).ok, false);
    assert.equal(checkUrl("http://[::1]:3000/x", { capyDeskPort: 3000 }).ok, false);
    assert.equal(checkUrl("http://localhost:3001/", { capyDeskPort: 3000 }).ok, true);
    assert.equal(checkUrl("https://example.com:3000/", { capyDeskPort: 3000 }).ok, true);
    assert.equal(capyDeskPort({ PORT: "4000" }), 4000);
    assert.equal(capyDeskPort({}), 3000);
  });

  test("garbage is refused", () => {
    assert.equal(checkUrl("").ok, false);
    assert.equal(checkUrl("http://").ok, false);
  });
});

// --- keys -------------------------------------------------------------------------------

describe("parseKeys", () => {
  test("names, aliases, chords and what they type", () => {
    const [enter, ctrlA, shiftA, tab, up] = parseKeys("Return ctrl+a shift+a Tab Up");
    assert.deepEqual(enter, { modifiers: 0, held: [], key: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" } });
    assert.equal(ctrlA.modifiers, 2);
    assert.equal(ctrlA.key.text, undefined, "a shortcut types nothing");
    assert.equal(ctrlA.held[0].key, "Control");
    assert.equal(shiftA.key.text, "A");
    assert.equal(tab.key.key, "Tab");
    assert.equal(up.key.key, "ArrowUp");
    assert.equal(parseKeys("ctrl++")[0].key.key, "+");
    assert.equal(parseKeys("cmd+shift+z")[0].modifiers, 4 | 8);
    assert.equal(parseKeys("F5")[0].key.keyCode, 116);
  });

  test("unknown keys and modifiers are refused", () => {
    assert.throws(() => parseKeys("hyper+a"), /Unknown modifier/);
    assert.throws(() => parseKeys("Enterr"), /Unknown key/);
    assert.throws(() => parseKeys("   "), /No keys/);
  });
});

// --- rendering ---------------------------------------------------------------------------

describe("renderTokens", () => {
  const text = (s: string): SnapshotToken => ({ t: "text", s });
  const br: SnapshotToken = { t: "br" };

  test("blocks, headings, list items, inline links and controls", () => {
    const rendered = renderTokens([
      br, { t: "heading", level: 1 }, text("Docs  "), br,
      br, text("Read the "), { t: "el", ref: "e1", role: "link", name: "guide" }, text(" first."), br,
      br, { t: "item", depth: 0, marker: "-" }, text("One"), br,
      br, { t: "item", depth: 1, marker: "2." }, text("Nested"), br,
      { t: "el", ref: "e2", role: "textbox", name: "Email", placeholder: "you@example.com" },
      { t: "el", ref: "e3", role: "button", name: "Send", states: ["disabled"] },
      br,
      { t: "el", ref: "e4", role: "select", name: "Color", value: "Red", options: ["Red", "Green"], moreOptions: 3 },
      br,
      { t: "el", ref: "e5", role: "checkbox", name: "I agree", states: ["checked"] },
      text("Text right after"),
      br,
      { t: "img", alt: "A capybara" },
      { t: "frame", name: "youtube.com" },
    ]);
    assert.equal(rendered, [
      "# Docs",
      "Read the [guide](e1) first.",
      "- One",
      "  2. Nested",
      // Form fields get a line each; buttons and links stay in the text.
      'textbox "Email" [e2] (placeholder "you@example.com")',
      'button "Send" [e3] (disabled)',
      'select "Color" [e4] = "Red" options: Red | Green (+3 more)',
      'checkbox "I agree" [e5] (checked)',
      "Text right after",
      "[image: A capybara]",
      "[frame: youtube.com — its content is from another site and can't be read]",
    ].join("\n"));
  });

  test("table rows join their cells; preformatted text keeps its lines and indentation", () => {
    const rendered = renderTokens([
      br, { t: "cell" }, text("Name"), { t: "cell" }, text("Qty"), br,
      br, { t: "cell" }, text("Apple"), { t: "cell" }, text("3"), br,
      br, { t: "text", s: "def f():\n    return 1\n", pre: true }, br,
      br, text("   "), br,
    ]);
    assert.equal(rendered, "Name | Qty\nApple | 3\ndef f():\n    return 1");
  });

  test("links show their URL when asked, brackets in names don't break them", () => {
    assert.equal(renderTokens([{ t: "el", ref: "e9", role: "link", name: "[1] Source", href: "https://example.com/a" }]), "[(1) Source](e9 https://example.com/a)");
    assert.equal(renderTokens([{ t: "el", ref: "e9", role: "link", name: "" }]), "[link](e9)");
  });
});

describe("snapshot pieces and changes", () => {
  const lines = Array.from({ length: 2_000 }, (_, i) => `line ${i} ${"x".repeat(20)}`);
  const page = lines.join("\n");

  test("a long page comes in pieces that end at a line break, with a note how to read on", () => {
    const first = snapshotPiece(page, 0, 1_000);
    assert.ok(first.text.endsWith("\n"));
    assert.ok(first.end <= 1_000 && first.end > 500);
    const formatted = formatSnapshot({ title: "Long", url: "https://x/", cut: false }, page, 0, 1_000);
    assert.match(formatted, /^Page: Long\nURL: https:\/\/x\/\n\nline 0 /);
    assert.match(formatted, new RegExp(`Call browser_snapshot with offset=${first.end} to read on`));
    const last = formatSnapshot({ title: "Long", url: "https://x/", cut: false }, page, page.length - 100, 1_000);
    assert.match(last, /End of the page text/);
    assert.match(formatSnapshot({ title: "", url: "about:blank", cut: false }, ""), /\(no title\)[\s\S]*The page shows no text/);
    assert.match(formatSnapshot({ title: "T", url: "u", cut: false }, "abc", 50), /Nothing after offset 50/);
    assert.doesNotMatch(formatSnapshot({ title: "T", url: "u", cut: false }, "short page"), /cut|End of/);
  });

  test("changes are listed line by line; a page that changed a lot is shown again", () => {
    assert.equal(diffSnapshots("a\nb", "a\nb").text, "No change in the page text.");
    const small = diffSnapshots("a\nOriginal\nc", "a\nChanged!\nc");
    assert.equal(small.large, false);
    assert.equal(small.text, "Changes on the page (+ added, - removed):\n- Original\n+ Changed!");
    const large = diffSnapshots(lines.slice(0, 100).join("\n"), lines.slice(100, 200).join("\n"));
    assert.equal(large.large, true);
  });
});

// --- launching ---------------------------------------------------------------------------

describe("launch arguments and profile", () => {
  test("pipe or port, headless or not, extra switches last before the page", () => {
    const headless = browserArgs({ userDataDir: "/p", headless: true, transport: "pipe", extraArgs: ["--no-sandbox"] });
    assert.ok(headless.includes("--user-data-dir=/p"));
    assert.ok(headless.includes("--remote-debugging-pipe"));
    assert.ok(headless.includes("--headless=new"));
    assert.ok(headless.includes("--no-first-run") && headless.includes("--no-default-browser-check"));
    assert.deepEqual(headless.slice(-2), ["--no-sandbox", "about:blank"]);
    const visible = browserArgs({ userDataDir: "/p", headless: false, transport: "port" });
    assert.ok(visible.includes("--remote-debugging-port=0"));
    assert.ok(!visible.some((arg) => arg.startsWith("--headless")));
    assert.deepEqual(parseExtraArgs("--no-sandbox  --user-data-dir=/x --remote-debugging-port=9 junk --lang=de"), ["--no-sandbox", "--lang=de"]);
  });

  test("the profile is settled before each start, keeping what it had", () => {
    const dir = path.join(tmp, "profile");
    fs.mkdirSync(path.join(dir, "Default"), { recursive: true });
    fs.writeFileSync(path.join(dir, "Default", "Preferences"), JSON.stringify({ profile: { exit_type: "Crashed", name: "Kept" }, other: 1 }));
    prepareProfile(dir);
    const prefs = JSON.parse(fs.readFileSync(path.join(dir, "Default", "Preferences"), "utf8"));
    assert.equal(prefs.profile.exit_type, "Normal");
    assert.equal(prefs.profile.name, "Kept");
    assert.equal(prefs.other, 1);
    assert.equal(prefs.plugins.always_open_pdf_externally, true);
    assert.equal(prefs.credentials_enable_service, false);
  });

  test("download names and places", () => {
    assert.equal(downloadName("../../etc/passwd"), "passwd");
    assert.equal(downloadName("a\u0000b:c?.pdf"), "a_b_c_.pdf");
    assert.equal(downloadName("..."), "download");
    const dir = path.join(tmp, "dl");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "report.pdf"), "");
    assert.equal(uniquePath(dir, "report.pdf"), path.join(dir, "report (2).pdf"));
    const config = (workspaces: CapySparkConfig["workspaces"]) => ({ cwd: "/w", workspaces }) as unknown as CapySparkConfig;
    assert.equal(downloadDir(config([{ id: "abc", name: "W", path: "/w", access: "write", primary: true }])), "/w/downloads");
    assert.equal(downloadDir(config([{ id: "home", name: "Home", path: "/w", access: "write", primary: true }])), "/w/Downloads");
    assert.equal(downloadDir(config([{ id: "abc", name: "W", path: "/w", access: "read", primary: true }])), null);
    assert.equal(downloadDir(config([])), "/w/Downloads");
  });
});

describe("tool lists", () => {
  const tools = BROWSER_TOOLS.map((name) => ({ name }) as ToolDef);
  test("the terminal preset has every browser tool; the read-only one only those that look", () => {
    assert.deepEqual(selectTools(tools, { preset: "terminal" }).map((tool) => tool.name), [...BROWSER_TOOLS]);
    assert.deepEqual(selectTools(tools, { preset: "readonly" }).map((tool) => tool.name), [...BROWSER_READ_TOOLS]);
    assert.equal(selectTools(tools, { preset: "full" }).length, BROWSER_TOOLS.length);
  });

  test("tool cards and approval cards say what is done to which element", () => {
    assert.deepEqual(describeTool("browser_navigate", { url: "https://example.com" }), { label: "打开网页", summary: "https://example.com" });
    assert.deepEqual(describeTool("browser_navigate", { action: "back" }), { label: "网页后退", summary: "" });
    assert.deepEqual(describeTool("browser_click", { ref: "e5", target: 'button "Pay"' }), { label: "点击网页元素", summary: 'button "Pay" [e5]' });
    assert.deepEqual(describeTool("browser_type", { ref: "e7", text: "hello", target: 'textbox "Q"' }), { label: "网页输入", summary: '“hello” → textbox "Q" [e7]' });
    for (const name of BROWSER_TOOLS) assert.notEqual(describeTool(name).label, name, name);
  });
});

// --- the real browser ------------------------------------------------------------------------

const binary = findBrowser();
const skip = binary ? false : "no Chrome or Chromium installed (set CAPYDESK_BROWSER to run this part)";

const PAGE = `<!doctype html>
<html><head><title>Browser test</title></head>
<body>
<h1>Browser test</h1>
<p>Welcome to the <a href="/second">second page</a> test.</p>
<form action="/submitted" method="get">
  <label for="name">Name</label> <input id="name" name="name" placeholder="Your name">
  <label>Color <select name="color"><option value="r">Red</option><option value="g">Green</option><option value="b">Blue</option></select></label>
  <label><input type="checkbox" name="agree"> I agree</label>
  <button type="submit">Send</button>
</form>
<p>Size: <input type="radio" id="size-m" name="size" style="display:none"><label for="size-m" style="border:1px solid">Medium</label></p>
<button onclick="document.getElementById('out').textContent = 'Changed!'">Change text</button>
<p id="out">Original</p>
<div style="cursor:pointer" onclick="this.textContent = 'custom clicked'">Custom clickable</div>
<button onclick="document.getElementById('out').textContent = confirm('Really?') ? 'confirmed' : 'not confirmed'">Ask</button>
<a href="/second" target="_blank">Open in new tab</a>
<a href="/file.txt">Download file</a>
<my-widget></my-widget>
<iframe src="/frame" title="inner" style="width:300px;height:80px"></iframe>
<div style="display:none">Hidden text</div>
<div aria-hidden="true">Also hidden</div>
<div style="position:relative;height:40px"><button id="under">Under cover</button><div style="position:absolute;inset:0;background:white">Cover</div></div>
<div style="height:3000px"></div>
<p>Bottom of page</p>
<script>
customElements.define("my-widget", class extends HTMLElement {
  connectedCallback() {
    const root = this.attachShadow({ mode: "open" });
    root.innerHTML = '<button id="b">Shadow button</button> <span id="s">shadow idle</span>';
    root.getElementById("b").onclick = () => { root.getElementById("s").textContent = "shadow clicked"; };
  }
});
</script>
</body></html>`;

function site(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const html = (body: string) => {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(body);
    };
    switch (url.pathname) {
      case "/":
        return html(PAGE);
      case "/second":
        return html("<title>Second</title><h1>Second page</h1><input aria-label='Query'>");
      case "/frame":
        return html("<button onclick=\"this.textContent = 'frame clicked'\">Frame button</button>");
      case "/submitted":
        return html(`<title>Done</title><p>Submitted: name=${url.searchParams.get("name")} color=${url.searchParams.get("color")} agree=${url.searchParams.get("agree")}</p>`);
      case "/long":
        return html(`<title>Long</title>${Array.from({ length: 1_500 }, (_, i) => `<p>Paragraph ${i} of a long page.</p>`).join("")}`);
      case "/slow":
        setTimeout(() => html("<title>Slow</title><p>Loaded at last</p>"), 700);
        return;
      case "/file.txt":
        response.writeHead(200, { "content-type": "text/plain", "content-disposition": 'attachment; filename="notes.txt"' });
        return response.end("downloaded content\n");
      default:
        response.writeHead(404);
        response.end("not found");
    }
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({ url: `http://127.0.0.1:${port}`, close: () => new Promise((done) => server.close(() => done())) });
    });
  });
}

const refOf = (text: string, pattern: RegExp): string => {
  const match = pattern.exec(text);
  assert.ok(match, `no ${pattern} in:\n${text}`);
  return match[1];
};

describe("the browser", { skip }, () => {
  let web: Awaited<ReturnType<typeof site>>;
  let manager: BrowserManager;
  const work = path.join(tmp, "work");
  const downloads = path.join(work, "downloads");
  const launched: number[] = [];
  const saved: string[] = [];
  const signal = new AbortController().signal;

  before(async () => {
    web = await site();
    fs.mkdirSync(work, { recursive: true });
    manager = new BrowserManager({
      executable: () => binary!.path,
      userDataDir: path.join(tmp, "agent", "browser"),
      headless: true,
      transport: "pipe",
      extraArgs: parseExtraArgs(process.env.CAPYDESK_BROWSER_ARGS),
      cwd: work,
      downloadDir: downloads,
      onLaunched: (pid) => launched.push(pid),
      onDownloaded: (file) => saved.push(file),
    });
  });
  after(async () => {
    await manager?.close();
    await web?.close();
  });

  let first = "";
  test("navigate: the page as text, with refs for its controls, hidden parts left out", { timeout: 60_000 }, async () => {
    const { text } = await manager.navigate({ url: `${web.url}/` }, signal);
    first = text;
    assert.equal(launched.length, 1);
    assert.match(text, new RegExp(`^Opened ${web.url}/\\.`));
    assert.match(text, /Page: Browser test\nURL: http:\/\/127\.0\.0\.1:\d+\//);
    assert.match(text, /^# Browser test$/m);
    assert.match(text, /^Welcome to the \[second page\]\(e\d+\) test\.$/m);
    assert.match(text, /^textbox "Name" \[e\d+\] \(placeholder "Your name"\)$/m, "a field on its own line, its label not repeated");
    assert.match(text, /^radio "Medium" \[e\d+\] \(unchecked\)$/m, "a styled radio button: the label stands for its hidden input");
    assert.match(text, /select "Color" \[e\d+\] = "Red" options: Red \| Green \| Blue/);
    assert.match(text, /checkbox "I agree" \[e\d+\] \(unchecked\)/);
    assert.match(text, /button "Send" \[e\d+\]/);
    assert.match(text, /clickable "Custom clickable" \[e\d+\]/);
    assert.match(text, /button "Shadow button" \[e\d+\] shadow idle/, "open shadow roots are read");
    assert.match(text, /button "Frame button" \[e\d+\]/, "same-origin frames are read");
    assert.match(text, /^Bottom of page$/m, "the whole page, not only what is on screen");
    assert.doesNotMatch(text, /Hidden text|Also hidden/);
  });

  test("click: what changed on the page", { timeout: 30_000 }, async () => {
    const ref = refOf(first, /button "Change text" \[(e\d+)\]/);
    assert.equal(await manager.describe(ref), 'button "Change text"');
    const { text, target } = await manager.click({ ref }, signal);
    assert.equal(target, 'button "Change text"');
    assert.match(text, new RegExp(`^Clicked button "Change text" \\[${ref}\\]\\.`));
    assert.match(text, /Changes on the page \(\+ added, - removed\):\n- Original\n\+ Changed!/);
  });

  test("clicks reach shadow DOM, iframes and plain clickable elements; a covered element is not clicked", { timeout: 30_000 }, async () => {
    assert.match((await manager.click({ ref: refOf(first, /button "Shadow button" \[(e\d+)\]/) }, signal)).text, /\+ .*shadow clicked/);
    assert.match((await manager.click({ ref: refOf(first, /button "Frame button" \[(e\d+)\]/) }, signal)).text, /\+ button "frame clicked"/);
    assert.match((await manager.click({ ref: refOf(first, /clickable "Custom clickable" \[(e\d+)\]/) }, signal)).text, /\+ .*custom clicked/);
    await assert.rejects(manager.click({ ref: refOf(first, /button "Under cover" \[(e\d+)\]/) }, signal), /is covered by/);
  });

  test("a styled radio button is clicked through its label", { timeout: 30_000 }, async () => {
    const { text } = await manager.click({ ref: refOf(first, /radio "Medium" \[(e\d+)\]/) }, signal);
    assert.match(text, /\+ radio "Medium" \[e\d+\] \(checked\)/);
  });

  test("dialogs are answered and reported", { timeout: 30_000 }, async () => {
    const { text } = await manager.click({ ref: refOf(first, /button "Ask" \[(e\d+)\]/) }, signal);
    assert.match(text, /a confirm dialog \("Really\?"\); it was dismissed/);
    assert.match(text, /\+ not confirmed/);
  });

  test("type, select and tick a form, then send it", { timeout: 60_000 }, async () => {
    const name = refOf(first, /textbox "Name" \[(e\d+)\]/);
    const typed = await manager.type({ ref: name, text: "Ada" }, signal);
    assert.match(typed.text, /\+ textbox "Name" \[e\d+\] = "Ada"/);
    const again = await manager.type({ ref: name, text: "Ada Lovelace" }, signal);
    assert.match(again.text, /= "Ada Lovelace"/, "typing replaces the field's content");
    const appended = await manager.type({ ref: name, text: "!", clear: false }, signal);
    assert.match(appended.text, /= "Ada Lovelace!"/);
    const pressed = await manager.press({ keys: "Backspace", ref: name }, signal);
    assert.match(pressed.text, /= "Ada Lovelace"$/m);
    const selected = await manager.select({ ref: refOf(first, /select "Color" \[(e\d+)\]/), value: "green" }, signal);
    assert.match(selected.text, /^Selected "Green"/);
    assert.match(selected.text, /\+ .*select "Color" \[e\d+\] = "Green"/);
    await assert.rejects(manager.select({ ref: refOf(first, /select "Color" \[(e\d+)\]/), value: "Purple" }, signal), /no option "Purple"\. Its options: Red \| Green \| Blue/);
    await assert.rejects(manager.select({ ref: name, value: "x" }, signal), /is not a <select> list/);
    const ticked = await manager.click({ ref: refOf(first, /checkbox "I agree" \[(e\d+)\]/) }, signal);
    assert.match(ticked.text, /\+ .*checkbox "I agree" \[e\d+\] \(checked\)/);
    const sent = await manager.click({ ref: refOf(first, /button "Send" \[(e\d+)\]/) }, signal);
    assert.match(sent.text, /Page: Done/, "a navigation shows the new page whole");
    assert.match(sent.text, /Submitted: name=Ada Lovelace color=g agree=on/);
  });

  test("refs of an earlier page are refused, not mistaken for elements of this one", { timeout: 30_000 }, async () => {
    const ref = refOf(first, /button "Change text" \[(e\d+)\]/);
    await assert.rejects(manager.describe(ref), /not on the current page/);
    await assert.rejects(manager.click({ ref }, signal), /not on the current page/);
    await assert.rejects(manager.click({ ref: "button" }, signal), /is not a ref/);
  });

  test("back, a submit with Enter, and a page that opens a new tab", { timeout: 60_000 }, async () => {
    const back = await manager.navigate({ action: "back" }, signal);
    assert.match(back.text, /Page: Browser test/);
    const link = refOf(back.text, /\[Open in new tab\]\((e\d+)\)/);
    const opened = await manager.click({ ref: link }, signal);
    assert.match(opened.text, /opened a new tab; you are now in it \(tab 2 of 2\)/);
    assert.match(opened.text, /Page: Second/);
    const query = refOf(opened.text, /textbox "Query" \[(e\d+)\]/);
    const submitted = await manager.type({ ref: query, text: "capybara", submit: true }, signal);
    assert.match(submitted.text, /and pressed Enter/);
    const list = await manager.tabs({ action: "list" }, signal);
    assert.match(list, /1\. Browser test — http.*\n2\. \(current\) Second — http/);
    const selected = await manager.tabs({ action: "select", index: 1 }, signal);
    assert.match(selected, /Switched to tab 1\.[\s\S]*Page: Browser test/);
    assert.match(await manager.tabs({ action: "close", index: 2 }, signal), /Closed the tab\.\nTabs:\n1\. \(current\) Browser test/);
    assert.match(await manager.tabs({ action: "new" }, signal), /2\. \(current\) {2}?\(no title\)|2\. \(current\)/);
    await assert.rejects(manager.tabs({ action: "select", index: 9 }, signal), /There is no tab 9/);
    await manager.tabs({ action: "close" }, signal);
    assert.match(await manager.tabs({ action: "list" }, signal), /^Tabs:\n1\. \(current\) Browser test/);
  });

  test("scroll, a screenshot, and a long page read in pieces", { timeout: 60_000 }, async () => {
    const scrolled = await manager.scroll({ direction: "down", amount: 2 }, signal);
    assert.match(scrolled.text, /^Scrolled down; the view shows \d+–\d+ px of the page's \d+ px\./);
    const shot = await manager.screenshot(signal);
    assert.equal(shot.mimeType, "image/jpeg");
    assert.ok(shot.width <= 1280 && shot.height <= 800 && shot.width > 0);
    assert.equal(Buffer.from(shot.data, "base64").subarray(0, 2).toString("hex"), "ffd8");
    await manager.navigate({ url: `${web.url}/long` }, signal);
    const piece = await manager.snapshot({}, signal);
    const offset = Number(/offset=(\d+)/.exec(piece)?.[1]);
    assert.ok(offset > 0 && piece.length < 13_000, piece.slice(-300));
    const next = await manager.snapshot({ offset }, signal);
    assert.doesNotMatch(next, /^Paragraph 0 of/m);
    assert.match(next, /^Paragraph \d+ of a long page\.$/m);
    const links = await manager.snapshot({ links: true }, signal);
    assert.match(links, /Page: Long/);
  });

  test("waiting: a slow page loads before the snapshot; wait_for gives up after a while", { timeout: 60_000 }, async () => {
    const slow = await manager.navigate({ url: `${web.url}/slow` }, signal);
    assert.match(slow.text, /Loaded at last/);
    const waited = await manager.snapshot({ waitFor: "never there" }, signal);
    assert.match(waited, /"never there" did not appear within 10 s/);
  });

  test("a download is saved in the workspace's downloads folder", { timeout: 60_000 }, async () => {
    const page = await manager.navigate({ url: `${web.url}/` }, signal);
    const result = await manager.click({ ref: refOf(page.text, /\[Download file\]\((e\d+)\)/) }, signal);
    assert.match(result.text, /Downloaded "notes\.txt" \(19 B\) to downloads\/notes\.txt\./);
    assert.equal(fs.readFileSync(path.join(downloads, "notes.txt"), "utf8"), "downloaded content\n");
    assert.deepEqual(saved, [path.join(downloads, "notes.txt")]);
    const direct = await manager.navigate({ url: `${web.url}/file.txt` }, signal);
    assert.match(direct.text, /is a file download[\s\S]*to downloads\/notes \(2\)\.txt/);
  });

  test("a browser that dies is started again by the next tool", { timeout: 60_000 }, async () => {
    process.kill(launched.at(-1)!, "SIGKILL");
    for (let i = 0; i < 50 && manager.running; i++) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(manager.running, false);
    await assert.rejects(manager.describe("e1"), /browser is not open/);
    const { text } = await manager.navigate({ url: `${web.url}/second` }, signal);
    assert.equal(launched.length, 2);
    assert.match(text, /The browser closed/);
    assert.match(text, /Page: Second/);
  });

  test("closing stops the browser's process", { timeout: 30_000 }, async () => {
    const pid = launched.at(-1)!;
    await manager.close();
    assert.equal(manager.running, false);
    let alive = true;
    for (let i = 0; i < 30 && alive; i++) {
      try {
        process.kill(pid, 0);
        await new Promise((resolve) => setTimeout(resolve, 100));
      } catch {
        alive = false;
      }
    }
    assert.equal(alive, false);
  });

  test("the server is asked before a browser starts: a refusal is the tool's error, starts and stops are reported", { timeout: 60_000 }, async () => {
    const events: string[] = [];
    let allow = false;
    const guarded = new BrowserManager({
      executable: () => binary!.path,
      userDataDir: path.join(tmp, "agent-guarded", "browser"),
      headless: true,
      transport: "pipe",
      extraArgs: parseExtraArgs(process.env.CAPYDESK_BROWSER_ARGS),
      cwd: work,
      downloadDir: null,
      beforeLaunch: async () => {
        events.push("ask");
        if (!allow) throw new BrowserError("There is not enough free memory for a browser.");
      },
      onClosed: () => events.push("closed"),
    });
    try {
      await assert.rejects(guarded.navigate({ url: `${web.url}/second` }, signal), /not enough free memory/);
      assert.equal(guarded.running, false);
      assert.deepEqual(events, ["ask"], "refused before anything started, so nothing to report as closed");
      allow = true;
      const { text } = await guarded.navigate({ url: `${web.url}/second` }, signal);
      assert.match(text, /# Second page/);
      await guarded.navigate({ url: `${web.url}/` }, signal);
      assert.deepEqual(events, ["ask", "ask"], "asked once per start, not per action");
    } finally {
      await guarded.close();
    }
    assert.deepEqual(events, ["ask", "ask", "closed"]);
  });

  test("the WebSocket transport (DevToolsActivePort) works as well", { timeout: 60_000 }, async () => {
    const other = new BrowserManager({
      executable: () => binary!.path,
      userDataDir: path.join(tmp, "agent-port", "browser"),
      headless: true,
      transport: "port",
      extraArgs: parseExtraArgs(process.env.CAPYDESK_BROWSER_ARGS),
      cwd: work,
      downloadDir: null,
    });
    try {
      const { text } = await other.navigate({ url: `${web.url}/second` }, signal);
      assert.match(text, /# Second page/);
    } finally {
      await other.close();
    }
  });
});

describe("a visible browser", { skip }, () => {
  test("asks for the desktop turn before its window opens or a tab comes to the front, not for page actions", { timeout: 60_000 }, async () => {
    const web = await site();
    const turns: string[] = [];
    let current = "start";
    // Visible as far as the manager knows; --headless=new keeps a window off this machine's screen.
    const visible = new BrowserManager({
      executable: () => binary!.path,
      userDataDir: path.join(tmp, "agent-visible", "browser"),
      headless: false,
      transport: "pipe",
      extraArgs: ["--headless=new", ...parseExtraArgs(process.env.CAPYDESK_BROWSER_ARGS)],
      cwd: tmp,
      downloadDir: null,
      beforeFocus: async () => void turns.push(current),
    });
    const signal = new AbortController().signal;
    try {
      current = "launch";
      const page = await visible.navigate({ url: `${web.url}/` }, signal);
      current = "click";
      await visible.click({ ref: refOf(page.text, /button "Change text" \[(e\d+)\]/) }, signal);
      current = "new tab from the page";
      await visible.click({ ref: refOf(page.text, /\[Open in new tab\]\((e\d+)\)/) }, signal);
      current = "select";
      await visible.tabs({ action: "select", index: 1 }, signal);
      current = "new";
      await visible.tabs({ action: "new" }, signal);
      current = "close current";
      await visible.tabs({ action: "close" }, signal);
      // Tabs now: 1. the test page, 2. (current) the page it opened.
      current = "close other";
      assert.match(await visible.tabs({ action: "close", index: 1 }, signal), /^Closed the tab\.\nTabs:\n1\. \(current\) Second/);
      assert.deepEqual(turns, ["launch", "select", "new", "close current"]);
    } finally {
      await visible.close();
      await web.close();
    }
  });
});

// --- the module: what is checked before a call is approved ------------------------------------------

describe("the browser module", { skip }, () => {
  let web: Awaited<ReturnType<typeof site>>;
  const requests: unknown[] = [];
  const work = path.join(tmp, "module-work");
  const config = {
    agent: { id: "browser-test", name: "Browser test" },
    paths: { tmp: path.join(tmp, "module-agent", "tmp"), stateDir: tmp },
    cwd: work,
    workspaces: [{ id: "w1", name: "W", path: work, access: "write", primary: true }],
    desktop: { mode: "none", terminalTitle: "x" },
  } as unknown as CapySparkConfig;
  const mod = browserModule({
    config,
    host: {
      request: async () => ({ cancelled: true }),
      server: async (request, fallback) => {
        requests.push(request);
        return fallback;
      },
    },
    session: {} as never,
    log: () => {},
  });
  const tool = (name: string) => mod.tools!().find((item) => item.name === name)!;
  const call = (name: string, args: Record<string, unknown>) => ({ toolCall: { id: "c1", name, arguments: args }, tool: tool(name) ?? { name }, args, assistant: {} }) as never;
  const argsOf = (value: unknown) => (value as { args: Record<string, unknown> }).args;
  const ctx = { signal: new AbortController().signal } as never;

  before(async () => {
    web = await site();
    fs.mkdirSync(work, { recursive: true });
  });
  after(async () => {
    await mod.dispose?.();
    await web?.close();
  });

  test("its tools, how they are approved, and its guide", () => {
    assert.deepEqual(mod.tools!().map((item) => item.name), [...BROWSER_TOOLS]);
    const approvals = Object.fromEntries(mod.tools!().map((item) => [item.name, item.approval]));
    assert.deepEqual(approvals, {
      browser_navigate: "review", browser_snapshot: "never", browser_click: "review", browser_type: "review", browser_select: "review",
      browser_scroll: "never", browser_press: "review", browser_screenshot: "never", browser_tabs: "never",
    });
    const sections = mod.promptSections!() as Record<string, string>;
    assert.match(sections.capydesk_browser, /prefer these tools over screenshots/);
    assert.match(sections.capydesk_browser, /saved in downloads\//);
  });

  test("URLs are completed or refused before anyone is asked", async () => {
    const bare = call("browser_navigate", { url: "example.com/docs" });
    assert.equal(await mod.beforeToolCall!(bare, ctx), undefined);
    assert.equal(argsOf(bare).url, "https://example.com/docs");
    assert.match((await mod.beforeToolCall!(call("browser_navigate", { url: "file:///etc/passwd" }), ctx))!.reason, /file: URLs can't be opened/);
    assert.match((await mod.beforeToolCall!(call("browser_navigate", {}), ctx))!.reason, /Give a url/);
    // Not running yet: a ref can't name anything.
    assert.match((await mod.beforeToolCall!(call("browser_click", { ref: "e1" }), ctx))!.reason, /browser is not open/);
    assert.equal(await mod.beforeToolCall!(call("read", { path: "x" }), ctx), undefined, "other tools are not its business");
  });

  test("a ref is named for the approval, and a click reports its element", { timeout: 60_000 }, async () => {
    const opened = await tool("browser_navigate").execute("c1", { url: `${web.url}/` }, ctx);
    const text = (opened.content[0] as { text: string }).text;
    const ref = refOf(text, /button "Change text" \[(e\d+)\]/);
    const click = call("browser_click", { ref });
    assert.equal(await mod.beforeToolCall!(click, ctx), undefined);
    assert.equal(argsOf(click).target, 'button "Change text"');
    const link = call("browser_click", { ref: refOf(text, /\[second page\]\((e\d+)\)/) });
    await mod.beforeToolCall!(link, ctx);
    assert.match(String(argsOf(link).target), /^link "second page" \(http:\/\/127\.0\.0\.1:\d+\/second\)$/, "a link shows where it goes");
    assert.match((await mod.beforeToolCall!(call("browser_type", { ref: "e999", text: "x" }), ctx))!.reason, /not on the current page/);
    const result = await tool("browser_click").execute("c1", { ref }, ctx);
    assert.deepEqual(result.details, { target: 'button "Change text"' });
    const shot = await tool("browser_screenshot").execute("c1", {}, ctx);
    assert.equal(shot.content[1].type, "image");
    // Headless: no window, so nothing to tell the desktop about; only the memory check before it started.
    assert.deepEqual(requests, [{ op: "browser_start" }]);
  });
});
