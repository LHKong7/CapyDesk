/**
 * The browser gate (docs/browser-gate-design.md): its rules and file checks,
 * and the gate itself against a real Chrome (skipped when none is installed;
 * set CAPYDESK_BROWSER to run that part).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";

import { createLocalFile } from "../capyspark/browser-gate/files";
import { checkRequest, type FileVerdict, type RuleContext } from "../capyspark/browser-gate/rules";

const context = (localFile: RuleContext["localFile"] = (file) => ({ ok: true, path: `/host${file}` })): RuleContext => ({ capyDeskPort: 3000, localFile });

describe("the gate's rules", () => {
  test("allowed domains pass as they are", () => {
    for (const method of ["Page.enable", "Runtime.evaluate", "DOM.getDocument", "Input.dispatchMouseEvent", "Target.attachToTarget", "Network.enable", "Accessibility.getFullAXTree", "Browser.getVersion"]) {
      assert.deepEqual(checkRequest(method, { x: 1 }, context()), { allow: true }, method);
    }
  });

  test("other domains and listed methods are refused", () => {
    for (const method of ["Browser.close", "Browser.setDownloadBehavior", "Browser.grantPermissions", "Storage.getCookies", "SystemInfo.getInfo", "Tracing.start", "IO.read", "Extensions.loadUnpacked"]) {
      const verdict = checkRequest(method, {}, context());
      assert.equal(verdict.allow, false, method);
    }
    for (const method of ["Page.setDownloadBehavior", "Page.handleFileChooser", "Network.loadNetworkResource", "Network.getAllCookies", "Target.exposeDevToolsProtocol", "Target.sendMessageToTarget", "Target.createBrowserContext", "Target.openDevTools", "Target.setRemoteLocations"]) {
      const verdict = checkRequest(method, {}, context());
      assert.equal(verdict.allow, false, method);
      assert.ok(!verdict.allow && verdict.reason.length > 0);
    }
    assert.equal(checkRequest("Runtime.evaluate;rm", {}, context()).allow, false);
    assert.equal(checkRequest("evaluate", {}, context()).allow, false);
  });

  test("navigation URLs are checked and replaced by the checked form", () => {
    assert.deepEqual(checkRequest("Page.navigate", { url: "https://example.com/a b" }, context()), { allow: true, params: { url: "https://example.com/a%20b" } });
    assert.deepEqual(checkRequest("Page.navigate", { url: "example.com", frameId: "F" }, context()), { allow: true, params: { url: "https://example.com/", frameId: "F" } });
    assert.deepEqual(checkRequest("Page.navigate", { url: "about:blank" }, context()), { allow: true, params: { url: "about:blank" } });
    for (const url of ["file:///etc/passwd", "FILE:///etc/passwd", "chrome://settings", "javascript:alert(1)", "data:text/html,hi", "view-source:https://a.b", "https://u:p@example.com/", "http://127.0.0.1:3000/", "localhost:3000"]) {
      assert.equal(checkRequest("Page.navigate", { url }, context()).allow, false, url);
    }
    assert.equal(checkRequest("Page.navigate", {}, context()).allow, false);
    assert.equal(checkRequest("Page.navigate", { url: 7 }, context()).allow, false);
    // Chrome drops tabs and newlines from URLs: what goes on is never the original text.
    const sneaky = checkRequest("Page.navigate", { url: "fil\te:///etc/passwd" }, context());
    assert.ok(!sneaky.allow || !String(sneaky.params?.url).startsWith("file:"));
  });

  test("new tabs: the same check, an empty url is about:blank", () => {
    assert.deepEqual(checkRequest("Target.createTarget", { url: "" }, context()), { allow: true, params: { url: "about:blank" } });
    assert.deepEqual(checkRequest("Target.createTarget", { url: "about:blank", background: true }, context()), { allow: true, params: { url: "about:blank", background: true } });
    assert.equal(checkRequest("Target.createTarget", { url: "file:///" }, context()).allow, false);
    assert.equal(checkRequest("Target.createTarget", {}, context()).allow, false);
  });

  test("interception may not send a request somewhere else unchecked", () => {
    assert.deepEqual(checkRequest("Fetch.continueRequest", { requestId: "r" }, context()), { allow: true });
    assert.equal(checkRequest("Fetch.continueRequest", { requestId: "r", url: "file:///etc/passwd" }, context()).allow, false);
    assert.equal(checkRequest("Network.continueInterceptedRequest", { interceptionId: "i", url: "chrome://version" }, context()).allow, false);
  });

  test("uploads and drops: every path goes through localFile and is replaced by its answer", () => {
    assert.deepEqual(checkRequest("DOM.setFileInputFiles", { files: ["/tmp/a.png", "/w/b.txt"], nodeId: 4 }, context()), {
      allow: true,
      params: { files: ["/host/tmp/a.png", "/host/w/b.txt"], nodeId: 4 },
    });
    const refuse = (file: string): FileVerdict => (file.includes("secret") ? { ok: false, reason: `${file} is outside` } : { ok: true, path: file });
    assert.deepEqual(checkRequest("DOM.setFileInputFiles", { files: ["/tmp/a", "/state/secret"] }, context(refuse)), { allow: false, reason: "/state/secret is outside" });
    assert.equal(checkRequest("DOM.setFileInputFiles", { files: "/tmp/a" }, context()).allow, false);
    assert.equal(checkRequest("DOM.setFileInputFiles", {}, context()).allow, false);
    assert.deepEqual(checkRequest("Input.dispatchDragEvent", { type: "drop", x: 1, y: 2, data: { items: [], files: ["/tmp/a"], dragOperationsMask: 1 } }, context()), {
      allow: true,
      params: { type: "drop", x: 1, y: 2, data: { items: [], files: ["/host/tmp/a"], dragOperationsMask: 1 } },
    });
    assert.deepEqual(checkRequest("Input.dispatchDragEvent", { type: "dragEnter", x: 1, y: 2, data: { items: [], dragOperationsMask: 1 } }, context()), { allow: true });
    assert.equal(checkRequest("Input.dispatchDragEvent", { type: "drop", data: { items: [], files: ["/state/secret"] } }, context(refuse)).allow, false);
  });
});

describe("which files Chrome may read", () => {
  let root: string;
  let stateDir: string;
  let tmpDir: string;
  let workspace: string;
  let outside: string;

  before(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gate-files-")));
    stateDir = path.join(root, "state");
    tmpDir = path.join(stateDir, "agents", "a1", "tmp");
    workspace = path.join(stateDir, "workspaces", "w1", "files");
    outside = path.join(root, "outside");
    for (const dir of [tmpDir, workspace, outside, path.join(stateDir, "capyspark")]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "shot.png"), "png");
    fs.writeFileSync(path.join(workspace, "report.pdf"), "pdf");
    fs.writeFileSync(path.join(outside, "notes.txt"), "notes");
    fs.writeFileSync(path.join(stateDir, "capyspark", "auth.json"), "{}");
    fs.symlinkSync(path.join(stateDir, "capyspark", "auth.json"), path.join(tmpDir, "link.json"));
    fs.mkdirSync(path.join(tmpDir, "folder"));
  });
  after(() => fs.rmSync(root, { recursive: true, force: true }));

  const localFile = (sandboxed = true) =>
    createLocalFile({ stateDir, tmpDir, workspaces: () => [{ name: "Work", path: workspace, access: "read" }], sandboxed });

  test("/tmp is the agent's tmp folder in the sandbox", () => {
    assert.deepEqual(localFile()("/tmp/shot.png"), { ok: true, path: path.join(tmpDir, "shot.png") });
    assert.deepEqual(localFile()("/tmp/../tmp/shot.png"), { ok: true, path: path.join(tmpDir, "shot.png") });
  });

  test("workspaces are readable, read-only ones too", () => {
    assert.deepEqual(localFile()(path.join(workspace, "report.pdf")), { ok: true, path: path.join(workspace, "report.pdf") });
  });

  test("the state directory and everything outside are not, through links neither", () => {
    for (const file of [path.join(stateDir, "capyspark", "auth.json"), path.join(outside, "notes.txt"), "/tmp/link.json", path.join(tmpDir, "link.json")]) {
      const verdict = localFile()(file);
      assert.equal(verdict.ok, false, file);
    }
  });

  test("relative paths, missing files and folders are refused", () => {
    assert.equal(localFile()("shot.png").ok, false);
    assert.equal(localFile()("/tmp/missing.png").ok, false);
    assert.equal(localFile()("/tmp/folder").ok, false);
  });

  test("without a sandbox /tmp is the system's: the agent's tmp only by its own path", () => {
    assert.equal(localFile(false)("/tmp/shot.png").ok, false);
    assert.deepEqual(localFile(false)(path.join(tmpDir, "shot.png")), { ok: true, path: path.join(tmpDir, "shot.png") });
  });
});
