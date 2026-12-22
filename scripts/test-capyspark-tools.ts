import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import zlib from "node:zlib";

import { createBashTool, stripAnsi } from "../capyspark/tools/bash";
import { createEditTool, prepareEditArguments } from "../capyspark/tools/edit";
import { createFindTool } from "../capyspark/tools/find";
import { commandExists, createGrepTool } from "../capyspark/tools/grep";
import { detectImageMimeType, loadPhoton, processImage } from "../capyspark/tools/images";
import { BUILTIN_TOOL_NAMES, createBuiltinTools } from "../capyspark/tools/index";
import { createLsTool } from "../capyspark/tools/ls";
import { findExisting } from "../capyspark/tools/path-utils";
import { createReadTool } from "../capyspark/tools/read";
import { formatSize, truncateHead, truncateLine, truncateTail } from "../capyspark/tools/truncate";
import { DEFAULT_IMAGE_LIMITS, type TerminalBackend, type ToolContext, type ToolDef, type ToolResult } from "../capyspark/tools/types";
import { createWriteTool } from "../capyspark/tools/write";
import { checkFileTool } from "../lib/workspace/boundary";

function temp(t: TestContext): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "capyspark-tools-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * The direct backend: bash in its own process group, the whole group killed
 * on abort or timeout.
 */
const directBackend: TerminalBackend = {
  exec(command, cwd, { onData, signal, timeout, env }) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("aborted"));
        return;
      }
      const child = spawn("/bin/bash", ["-c", command], { cwd, env: env as NodeJS.ProcessEnv | undefined, detached: true, stdio: ["ignore", "pipe", "pipe"] });
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      let stopped: string | undefined;
      const killGroup = () => {
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      };
      const timer = timeout ? setTimeout(() => ((stopped = `timeout:${timeout}`), killGroup()), timeout * 1000) : undefined;
      const onAbort = () => {
        stopped = "aborted";
        killGroup();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      child.on("error", (error) => reject(error));
      child.on("close", (code) => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (stopped) reject(new Error(stopped));
        else resolve({ exitCode: code });
      });
    });
  },
};

function context(t: TestContext, overrides: Partial<ToolContext> = {}): ToolContext {
  const cwd = overrides.cwd ?? temp(t);
  return {
    cwd,
    signal: new AbortController().signal,
    onUpdate: () => undefined,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    tmpDir: path.join(cwd, ".agent-tmp"),
    tmpDirShown: "/tmp",
    terminal: directBackend,
    modelAcceptsImages: true,
    imageLimits: DEFAULT_IMAGE_LIMITS,
    ...overrides,
  };
}

function text(result: ToolResult): string {
  return result.content.map((block) => (block.type === "text" ? block.text : `<${block.mimeType}>`)).join("\n");
}

async function run<P>(tool: ToolDef<P, unknown>, args: P, ctx: ToolContext): Promise<ToolResult> {
  const prepared = (tool.prepareArguments ? tool.prepareArguments(args) : args) as P;
  return tool.execute("call-1", prepared, ctx);
}

/** A tiny valid PNG (RGBA), made without an image library. */
function makePng(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 4);
    for (let x = 0; x < width; x++) row.writeUInt32BE(((x * 37 + y * 11) << 8) | 0xff, 1 + x * 4);
    rows.push(row);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// Truncation

test("truncateHead keeps the first 2000 lines or 50KB, whole lines only", () => {
  const lines = Array.from({ length: 3000 }, (_, i) => `line ${i + 1}`).join("\n");
  const byLines = truncateHead(lines);
  assert.equal(byLines.truncated, true);
  assert.equal(byLines.truncatedBy, "lines");
  assert.equal(byLines.outputLines, 2000);
  assert.equal(byLines.totalLines, 3000);
  assert.ok(byLines.content.endsWith("line 2000"));

  const wide = Array.from({ length: 100 }, () => "x".repeat(1000)).join("\n");
  const byBytes = truncateHead(wide);
  assert.equal(byBytes.truncatedBy, "bytes");
  assert.equal(byBytes.outputLines, 51); // 1000 + 50 * 1001 bytes fit in 51200
  assert.ok(byBytes.outputBytes <= 50 * 1024);

  const firstTooLong = truncateHead(`${"y".repeat(60_000)}\nshort`);
  assert.equal(firstTooLong.firstLineExceedsLimit, true);
  assert.equal(firstTooLong.content, "");

  const small = truncateHead("a\nb\n");
  assert.equal(small.truncated, false);
  assert.equal(small.totalLines, 2);
});

test("truncateTail keeps the end, partially for one overlong last line", () => {
  const lines = Array.from({ length: 2500 }, (_, i) => String(i + 1)).join("\n");
  const tail = truncateTail(lines);
  assert.equal(tail.truncatedBy, "lines");
  assert.equal(tail.outputLines, 2000);
  assert.ok(tail.content.startsWith("501\n"));
  assert.ok(tail.content.endsWith("\n2500"));

  const partial = truncateTail(`start\n${"é".repeat(40_000)}`);
  assert.equal(partial.lastLinePartial, true);
  assert.equal(partial.truncatedBy, "bytes");
  assert.ok(partial.outputBytes <= 50 * 1024);
  assert.ok(!partial.content.includes("�"), "cut on a character boundary");

  // An overlong line followed by blank lines: its end is kept, not only the blank lines (pi #12062, #12350).
  const beforeBlank = truncateTail(`start\n${"x".repeat(60_000)}\n\n`);
  assert.equal(beforeBlank.lastLinePartial, true);
  assert.equal(beforeBlank.outputLines, 2);
  assert.match(beforeBlank.content, /^x+\n$/);
  assert.equal(beforeBlank.outputBytes, Buffer.byteLength(beforeBlank.content));
  assert.ok(beforeBlank.outputBytes <= 50 * 1024);

  assert.deepEqual(truncateLine("abc", 5), { text: "abc", wasTruncated: false });
  assert.deepEqual(truncateLine("abcdef", 3), { text: "abc... [truncated]", wasTruncated: true });
  assert.equal(formatSize(512), "512B");
  assert.equal(formatSize(50 * 1024), "50.0KB");
  assert.equal(formatSize(3 * 1024 * 1024), "3.0MB");
});

// ---------------------------------------------------------------------------
// read

test("read pages through long files with pi's continuation hints", async (t) => {
  const ctx = context(t);
  fs.writeFileSync(path.join(ctx.cwd, "big.txt"), Array.from({ length: 3000 }, (_, i) => `line ${i + 1}`).join("\n"));
  const read = createReadTool();

  const first = text(await run(read, { path: "big.txt" }, ctx));
  assert.ok(first.startsWith("line 1\nline 2\n"));
  assert.ok(first.endsWith("line 2000\n\n[Showing lines 1-2000 of 3000. Use offset=2001 to continue.]"));

  const rest = text(await run(read, { path: "big.txt", offset: 2001 }, ctx));
  assert.ok(rest.startsWith("line 2001\n"));
  assert.ok(rest.endsWith("line 3000"));

  const window = text(await run(read, { path: "big.txt", offset: 5, limit: 3 }, ctx));
  assert.equal(window, "line 5\nline 6\nline 7\n\n[2993 more lines in file. Use offset=8 to continue.]");

  await assert.rejects(run(read, { path: "big.txt", offset: 4000 }, ctx), {
    message: "Offset 4000 is beyond end of file (3000 lines total)",
  });

  fs.writeFileSync(path.join(ctx.cwd, "wide.txt"), Array.from({ length: 100 }, () => "x".repeat(1000)).join("\n"));
  const wide = text(await run(read, { path: "wide.txt" }, ctx));
  assert.ok(wide.endsWith("[Showing lines 1-51 of 100 (50.0KB limit). Use offset=52 to continue.]"));

  fs.writeFileSync(path.join(ctx.cwd, "line.txt"), `${"y".repeat(60_000)}\nnext\n`);
  assert.equal(
    text(await run(read, { path: "line.txt" }, ctx)),
    "[Line 1 is 58.6KB, exceeds 50.0KB limit. Use bash: sed -n '1p' line.txt | head -c 51200]",
  );

  await assert.rejects(run(read, { path: "missing.txt" }, ctx), /ENOENT/);
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(run(read, { path: "big.txt" }, { ...ctx, signal: aborted.signal }), { message: "Operation aborted" });
});

test("paths are tried as written first, then as macOS and models spell the same name (pi 1.11)", async (t) => {
  const ctx = context(t);
  const file = (name: string) => path.join(ctx.cwd, name);
  fs.writeFileSync(file("Capture d’écran.txt"), "screenshot");
  assert.equal(text(await run(createReadTool(), { path: "Capture d'écran.txt" }, ctx)), "screenshot");

  // Names that hold a full-width space or start with "@" are found as written, and win over the plain spelling.
  fs.writeFileSync(file("报告\u3000一.txt"), "full-width");
  assert.equal(text(await run(createReadTool(), { path: "报告\u3000一.txt" }, ctx)), "full-width");
  assert.equal(findExisting("报告 一.txt", ctx.cwd).absolutePath, file("报告 一.txt"), "a plain space is not turned into a full-width one");
  fs.writeFileSync(file("报告 一.txt"), "plain");
  assert.equal(text(await run(createReadTool(), { path: "报告\u3000一.txt" }, ctx)), "full-width");
  fs.writeFileSync(file("two words.txt"), "plain");
  assert.equal(text(await run(createReadTool(), { path: "two\u00a0words.txt" }, ctx)), "plain", "a space the model changed");
  fs.mkdirSync(file("@types"));
  fs.writeFileSync(file("@types/x.d.ts"), "types");
  assert.equal(text(await run(createReadTool(), { path: "@types/x.d.ts" }, ctx)), "types");

  // write creates the path as written; edit works on the entry found, and names it as found.
  await run(createWriteTool(), { path: "two\u00a0words.txt", content: "new" }, ctx);
  assert.equal(fs.readFileSync(file("two words.txt"), "utf8"), "plain");
  fs.rmSync(file("two\u00a0words.txt"));
  const edited = await run(createEditTool(), { path: "two\u00a0words.txt", edits: [{ oldText: "plain", newText: "edited" }] }, ctx);
  assert.equal(text(edited), "Successfully replaced 1 block(s) in two words.txt.");
  assert.equal(fs.readFileSync(file("two words.txt"), "utf8"), "edited");

  assert.equal(findExisting("~/notes.txt", ctx.cwd).absolutePath, path.join(os.homedir(), "notes.txt"));
  assert.equal(findExisting("missing\u00a0file.txt", ctx.cwd).absolutePath, file("missing\u00a0file.txt"), "as written when nothing exists");
});

test("the boundary judges the file a tool finds, also under another spelling", (t) => {
  const ctx = context(t);
  const inside = path.join(ctx.cwd, "work");
  const outside = path.join(ctx.cwd, "outside.txt");
  fs.mkdirSync(inside);
  fs.writeFileSync(outside, "secret");
  // The spelling the tool falls back to is a link out of the workspace.
  fs.symlinkSync(outside, path.join(inside, "it’s.txt"));
  const rules = { mode: "strict" as const, workspaces: [{ name: "w", path: inside, access: "write" as const }], stateDir: path.join(ctx.cwd, "state") };
  assert.equal(findExisting("it's.txt", inside).absolutePath, path.join(inside, "it’s.txt"));
  assert.equal(checkFileTool(rules, "read", { path: "it's.txt" }, inside).action, "deny");
  assert.equal(checkFileTool(rules, "edit", { path: "it's.txt" }, inside).action, "deny");
  assert.equal(checkFileTool(rules, "write", { path: "it's.txt" }, inside).action, "allow", "write creates the name as written");
});

test("read detects images by content and returns them as image blocks", async (t) => {
  const ctx = context(t);
  const png = makePng(4, 3);
  assert.equal(detectImageMimeType(png), "image/png");
  assert.equal(detectImageMimeType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0])), "image/jpeg");
  assert.equal(detectImageMimeType(Buffer.from("GIF89a......")), "image/gif");
  assert.equal(detectImageMimeType(Buffer.from("RIFF\0\0\0\0WEBPVP8 ")), "image/webp");
  assert.equal(detectImageMimeType(Buffer.from("just some text")), null);

  // The file name says text; the bytes say PNG.
  fs.writeFileSync(path.join(ctx.cwd, "picture.txt"), png);
  const result = await run(createReadTool(), { path: "picture.txt" }, ctx);
  assert.equal(result.content.length, 2);
  assert.deepEqual(result.content[0], { type: "text", text: "Read image file picture.txt [image/png]" });
  const image = result.content[1];
  assert.equal(image.type, "image");
  if (image.type === "image") {
    assert.equal(image.mimeType, "image/png");
    assert.deepEqual(Buffer.from(image.data, "base64"), png, "small images pass unchanged");
  }

  // Without image input the image is still stored (pi-ai sends that model a placeholder per
  // request), so a later switch to a vision model sees it, and no stale note (pi #12131).
  const noVision = await run(createReadTool(), { path: "picture.txt" }, { ...ctx, modelAcceptsImages: false, modelId: "text-only" });
  assert.deepEqual(noVision.content, result.content);
  assert.deepEqual(noVision.details, { imageUnsupportedByModel: "text-only" });
});

test("images: resized with Photon to the limits, passed unchanged or left out without it", async (t) => {
  const wide = makePng(300, 20);
  const limits = { maxWidth: 100, maxHeight: 100, maxBytes: 1024 * 1024, jpegQuality: 80 };

  const noPhoton = async () => null;
  const unchanged = await processImage(wide, "image/png", limits, noPhoton);
  assert.ok(unchanged.ok);
  if (unchanged.ok) assert.equal(unchanged.data, wide.toString("base64"));
  assert.deepEqual(await processImage(wide, "image/png", { ...limits, maxBytes: 100 }, noPhoton), {
    ok: false,
    message: "[Image omitted: could not be resized below the inline image size limit.]",
  });
  assert.deepEqual(await processImage(wide, "image/bmp", limits, noPhoton), {
    ok: false,
    message: "[Image omitted: could not be converted to a supported inline image format.]",
  });

  if (!(await loadPhoton())) {
    t.skip("Photon is not installed");
    return;
  }
  const resized = await processImage(wide, "image/png", limits);
  assert.ok(resized.ok);
  if (resized.ok) {
    assert.deepEqual(resized.hints, [
      "[Image: original 300x20, displayed at 100x7. Multiply coordinates by 3.00 to map to original image.]",
    ]);
    assert.equal(detectImageMimeType(Buffer.from(resized.data, "base64")), resized.mimeType);
  }
});

// ---------------------------------------------------------------------------
// write and edit

test("write creates parent directories and overwrites", async (t) => {
  const ctx = context(t);
  const write = createWriteTool();
  const result = await run(write, { path: "a/b/c.txt", content: "one" }, ctx);
  assert.equal(text(result), "Successfully wrote to a/b/c.txt");
  assert.equal(fs.readFileSync(path.join(ctx.cwd, "a/b/c.txt"), "utf-8"), "one");
  await run(write, { path: "a/b/c.txt", content: "two" }, ctx);
  assert.equal(fs.readFileSync(path.join(ctx.cwd, "a/b/c.txt"), "utf-8"), "two");
  assert.deepEqual(write.paths?.({ path: "~/x", content: "" }), [{ path: "~/x", mode: "write" }]);
});

test("edit: exact, fuzzy and multiple replacements with a diff", async (t) => {
  const ctx = context(t);
  const edit = createEditTool();
  const file = path.join(ctx.cwd, "f.txt");

  fs.writeFileSync(file, "alpha\nbeta\ngamma\n");
  const exact = await run(edit, { path: "f.txt", edits: [{ oldText: "beta", newText: "BETA" }] }, ctx);
  assert.equal(text(exact), "Successfully replaced 1 block(s) in f.txt.");
  assert.equal(fs.readFileSync(file, "utf-8"), "alpha\nBETA\ngamma\n");
  const details = exact.details as { diff: string; patch: string; firstChangedLine: number };
  assert.equal(details.diff, " 1 alpha\n-2 beta\n+2 BETA\n 3 gamma");
  assert.equal(details.firstChangedLine, 2);
  assert.match(details.patch, /^--- f\.txt\n\+\+\+ f\.txt\n@@ -1,3 \+1,3 @@/);

  // Smart quotes and trailing spaces in the file; the model typed ASCII without them.
  fs.writeFileSync(file, "keep\nsay “hi”   \nend\n");
  await run(edit, { path: "f.txt", edits: [{ oldText: 'say "hi"\nend', newText: "said hi\nend" }] }, ctx);
  assert.equal(fs.readFileSync(file, "utf-8"), "keep\nsaid hi\nend\n");

  fs.writeFileSync(file, "a1\nb2\nc3\nd4\n");
  const multi = await run(edit, { path: "f.txt", edits: [{ oldText: "d4", newText: "D4" }, { oldText: "a1", newText: "A1" }] }, ctx);
  assert.equal(text(multi), "Successfully replaced 2 block(s) in f.txt.");
  assert.equal(fs.readFileSync(file, "utf-8"), "A1\nb2\nc3\nD4\n");
});

test("edit: pi's errors for overlap, not found, duplicates, empty and no change", async (t) => {
  const ctx = context(t);
  const edit = createEditTool();
  fs.writeFileSync(path.join(ctx.cwd, "f.txt"), "abcdef abc\n");
  const attempt = (edits: { oldText: string; newText: string }[]) => run(edit, { path: "f.txt", edits }, ctx);

  await assert.rejects(attempt([{ oldText: "bcd", newText: "x" }, { oldText: "def", newText: "y" }]), {
    message: "edits[0] and edits[1] overlap in f.txt. Merge them into one edit or target disjoint regions.",
  });
  await assert.rejects(attempt([{ oldText: "zzz", newText: "x" }]), {
    message: "Could not find the exact text in f.txt. The old text must match exactly including all whitespace and newlines.",
  });
  await assert.rejects(attempt([{ oldText: "def", newText: "x" }, { oldText: "zzz", newText: "y" }]), {
    message: "Could not find edits[1] in f.txt. The oldText must match exactly including all whitespace and newlines.",
  });
  await assert.rejects(attempt([{ oldText: "abc", newText: "x" }]), {
    message: "Found 2 occurrences of the text in f.txt. The text must be unique. Please provide more context to make it unique.",
  });
  await assert.rejects(attempt([{ oldText: "", newText: "x" }]), { message: "oldText must not be empty in f.txt." });
  await assert.rejects(attempt([{ oldText: "def", newText: "def" }]), {
    message:
      "No changes made to f.txt. The replacement produced identical content. This might indicate an issue with special characters or the text not existing as expected.",
  });
  await assert.rejects(attempt([]), { message: "Edit tool input is invalid. edits must contain at least one replacement." });
  await assert.rejects(run(edit, { path: "missing.txt", edits: [{ oldText: "a", newText: "b" }] }, ctx), {
    message: "Could not edit file: missing.txt. Error code: ENOENT.",
  });
  assert.equal(fs.readFileSync(path.join(ctx.cwd, "f.txt"), "utf-8"), "abcdef abc\n", "nothing written on errors");
});

test("edit keeps CRLF line endings and the byte order mark", async (t) => {
  const ctx = context(t);
  const file = path.join(ctx.cwd, "win.txt");
  fs.writeFileSync(file, "﻿one\r\ntwo\r\nthree\r\n");
  await run(createEditTool(), { path: "win.txt", edits: [{ oldText: "two\nthree", newText: "2\n3\n3.5" }] }, ctx);
  assert.equal(fs.readFileSync(file, "utf-8"), "﻿one\r\n2\r\n3\r\n3.5\r\n");
});

test("edit.prepareArguments accepts the older argument shapes", () => {
  const one = { oldText: "a", newText: "b" };
  assert.deepEqual(prepareEditArguments({ path: "f", oldText: "a", newText: "b" }), { path: "f", edits: [one] });
  assert.deepEqual(prepareEditArguments({ path: "f", edits: JSON.stringify([one]) }), { path: "f", edits: [one] });
  assert.deepEqual(prepareEditArguments({ path: "f", edits: JSON.stringify(one) }), { path: "f", edits: [one] });
  assert.deepEqual(prepareEditArguments({ path: "f", edits: one }), { path: "f", edits: [one] });
  assert.deepEqual(prepareEditArguments({ path: "f", edits: [one], oldText: "c", newText: "d" }), {
    path: "f",
    edits: [one, { oldText: "c", newText: "d" }],
  });
  assert.deepEqual(prepareEditArguments({ path: "f", edits: "not json" }), { path: "f", edits: "not json" });
  assert.equal(prepareEditArguments("raw"), "raw");
});

test("concurrent edits of one file are queued, so none is lost", async (t) => {
  const ctx = context(t);
  const markers = Array.from({ length: 12 }, (_, i) => `marker-${i}-end`);
  fs.writeFileSync(path.join(ctx.cwd, "shared.txt"), `${markers.join("\n")}\n`);
  const edit = createEditTool();
  await Promise.all(
    markers.map((marker) => run(edit, { path: "shared.txt", edits: [{ oldText: marker, newText: marker.toUpperCase() }] }, ctx)),
  );
  assert.equal(fs.readFileSync(path.join(ctx.cwd, "shared.txt"), "utf-8"), `${markers.map((m) => m.toUpperCase()).join("\n")}\n`);
});

// ---------------------------------------------------------------------------
// bash

test("bash returns output, passes only ctx.env, strips ANSI and reports exit codes", async (t) => {
  const ctx = context(t, { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", CAPYSPARK_MODEL: "mock" } });
  const bash = createBashTool();

  const hello = await run(bash, { command: "echo hello" }, ctx);
  assert.equal(text(hello), "hello\n");
  assert.deepEqual(hello.details, { exit_code: 0, truncated: false });
  assert.equal(hello.isError, undefined);

  assert.equal(text(await run(bash, { command: 'echo "$CAPYSPARK_MODEL ${HOME-unset}"' }, ctx)), "mock unset\n");
  assert.equal(text(await run(bash, { command: "true" }, ctx)), "(no output)");
  assert.equal(text(await run(bash, { command: "printf '\\033[1;31mred\\033[0m \\033]0;title\\007done\\n'" }, ctx)), "red done\n");
  assert.equal(stripAnsi("\u001b[32mok\u001b[0m"), "ok");

  const failed = await run(bash, { command: "echo oops >&2; exit 3" }, ctx);
  assert.equal(failed.isError, true);
  assert.equal(text(failed), "oops\n\n\nCommand exited with code 3");
  assert.deepEqual(failed.details, { exit_code: 3, truncated: false });
});

test("bash: timeout and abort", async (t) => {
  const ctx = context(t);
  const bash = createBashTool();
  await assert.rejects(run(bash, { command: "sleep 5", timeout: 0.3 }, ctx), { message: "Command timed out after 0.3 seconds" });

  const controller = new AbortController();
  const running = run(bash, { command: "echo started; sleep 5" }, { ...ctx, signal: controller.signal });
  setTimeout(() => controller.abort(), 300);
  await assert.rejects(running, { message: "started\n\n\nCommand aborted" });
});

test("bash keeps the tail and saves the full output in the agent's tmp directory", async (t) => {
  const ctx = context(t);
  const bash = createBashTool();

  const result = await run(bash, { command: "seq 1 3000" }, ctx);
  const output = text(result);
  assert.ok(output.startsWith("1001\n"));
  const notice = output.match(/\n\n\[Showing lines 1001-3000 of 3000\. Full output: \/tmp\/(capyspark-bash-[0-9a-f]{16}\.log)\]$/);
  assert.ok(notice, output.slice(-200));
  const details = result.details as { exit_code: number; truncated: boolean; full_output_path: string };
  assert.equal(details.truncated, true);
  assert.equal(details.full_output_path, path.join(ctx.tmpDir, notice[1]));
  assert.equal(fs.statSync(details.full_output_path).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(details.full_output_path, "utf-8"), `${Array.from({ length: 3000 }, (_, i) => i + 1).join("\n")}\n`);

  const longLine = text(await run(bash, { command: "head -c 60000 /dev/zero | tr '\\0' z" }, ctx));
  assert.match(longLine, /\n\n\[Showing last 50\.0KB of line 1 \(line is 58\.6KB\)\. Full output: \/tmp\/capyspark-bash-[0-9a-f]{16}\.log\]$/);
});

test("bash streams partial output at most every 100 ms", async (t) => {
  const updates: { at: number; text: string }[] = [];
  const ctx = context(t, { onUpdate: (partial) => updates.push({ at: Date.now(), text: text(partial) }) });
  await run(createBashTool(), { command: "for i in 1 2 3 4; do echo $i; sleep 0.15; done" }, ctx);
  assert.equal(updates[0].text, "", "an empty update first");
  const partials = updates.slice(1);
  assert.ok(partials.length >= 2);
  assert.equal(partials[partials.length - 1].text, "1\n2\n3\n4\n");
  for (let i = 1; i < partials.length; i++) assert.ok(partials[i].at - partials[i - 1].at >= 90);
});

// ---------------------------------------------------------------------------
// grep, find, ls

/**
 * A small git repository:
 *   .git/  .gitignore (ignored.txt, build/, node_modules/)  .hidden  a.txt
 *   src/b.ts  src/deep/c.ts  src/Upper.TS  ignored.txt  build/out.txt  node_modules/x/d.txt
 */
function tree(t: TestContext): string {
  const root = temp(t);
  const files: Record<string, string> = {
    ".gitignore": "ignored.txt\nbuild/\nnode_modules/\n",
    ".hidden": "hello hidden\n",
    "a.txt": "hello\nworld\nhello again\nbye\n",
    "src/b.ts": "const hello = 1;\nconst world = 2;\n",
    "src/deep/c.ts": `${"x".repeat(600)} hello\n`,
    "src/Upper.TS": "HELLO upper\n",
    "ignored.txt": "hello ignored\n",
    "build/out.txt": "hello build\n",
    "node_modules/x/d.txt": "hello module\n",
  };
  fs.mkdirSync(path.join(root, ".git"));
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
  return root;
}

/** rg and fd report files in no fixed order. */
function sortedLines(result: ToolResult): string[] {
  return text(result).split("\n").sort();
}

const GREP_CASES = [
  { pattern: "hello" },
  { pattern: "hello", context: 1 },
  { pattern: "HELLO", ignoreCase: true },
  { pattern: "hello again", literal: true },
  { pattern: "c.nst \\w+ = \\d" },
  { pattern: "hello", glob: "*.ts" },
  { pattern: "hello", glob: "src/**/*.ts" },
  { pattern: "hello", glob: "!*.ts" },
  { pattern: "hello", path: "src" },
  { pattern: "hello", path: "a.txt" },
  { pattern: "nothing here" },
];

test("grep (Node fallback): pi's output format, .gitignore, limits", async (t) => {
  const ctx = context(t, { cwd: tree(t) });
  const grep = createGrepTool({ backend: "node" });

  assert.deepEqual(sortedLines(await run(grep, { pattern: "hello" }, ctx)), [
    "",
    ".hidden:1: hello hidden",
    "[Some lines truncated to 500 chars. Use read tool to see full lines]",
    "a.txt:1: hello",
    "a.txt:3: hello again",
    "src/b.ts:1: const hello = 1;",
    `src/deep/c.ts:1: ${"x".repeat(500)}... [truncated]`,
  ]);
  assert.equal(
    text(await run(grep, { pattern: "hello", path: "a.txt", context: 1 }, ctx)),
    "a.txt:1: hello\na.txt-2- world\na.txt:3: hello again\na.txt-4- bye",
  );
  assert.equal(
    text(await run(grep, { pattern: "hello", path: "a.txt", limit: 1 }, ctx)),
    "a.txt:1: hello\n\n[1 matches limit reached. Use limit=2 for more, or refine pattern]",
  );
  assert.equal(text(await run(grep, { pattern: "nothing" }, ctx)), "No matches found");
  await assert.rejects(run(grep, { pattern: "x", path: "nope" }, ctx), { message: `Path not found: ${path.join(ctx.cwd, "nope")}` });
});

test("grep: rg and the Node fallback give the same output", async (t) => {
  if (!commandExists("rg")) {
    t.skip("rg is not installed");
    return;
  }
  const ctx = context(t, { cwd: tree(t) });
  const rg = createGrepTool({ backend: "rg" });
  const node = createGrepTool({ backend: "node" });
  for (const args of GREP_CASES) {
    assert.deepEqual(sortedLines(await run(node, args, ctx)), sortedLines(await run(rg, args, ctx)), JSON.stringify(args));
  }
  // Within one file the order is fixed, so the limit notice can be compared as is.
  const limited = { pattern: "hello", path: "a.txt", limit: 1, context: 1 };
  assert.equal(text(await run(node, limited, ctx)), text(await run(rg, limited, ctx)));

  const previous = process.env.CAPYSPARK_NO_RG;
  process.env.CAPYSPARK_NO_RG = "1";
  t.after(() => (previous === undefined ? delete process.env.CAPYSPARK_NO_RG : (process.env.CAPYSPARK_NO_RG = previous)));
  assert.deepEqual(sortedLines(await run(createGrepTool(), { pattern: "hello" }, ctx)), sortedLines(await run(node, { pattern: "hello" }, ctx)));
});

const FIND_CASES = [
  { pattern: "*.ts" },
  { pattern: "*.TS" },
  { pattern: "src/**/*.ts" },
  { pattern: "src/*.ts" },
  { pattern: "./src/*.ts" },
  { pattern: "deep/*.ts" },
  { pattern: "**/deep/*.ts" },
  { pattern: "deep" },
  { pattern: "*" },
  { pattern: "*.{txt,ts}" },
  { pattern: "*.md" },
];

test("find (Node fallback): fd's matching rules and pi's output", async (t) => {
  const ctx = context(t, { cwd: tree(t) });
  const find = createFindTool({ backend: "node" });

  // All lowercase: case-insensitive, like fd's smart case.
  assert.deepEqual(sortedLines(await run(find, { pattern: "*.ts" }, ctx)), ["src/Upper.TS", "src/b.ts", "src/deep/c.ts"]);
  assert.deepEqual(sortedLines(await run(find, { pattern: "*.TS" }, ctx)), ["src/Upper.TS"]);
  assert.deepEqual(sortedLines(await run(find, { pattern: "src/**/*.ts" }, ctx)), ["src/Upper.TS", "src/b.ts", "src/deep/c.ts"]);
  // Path patterns start at the search directory, like grep's glob (pi #12066); "./" is dropped (pi #12020).
  assert.deepEqual(sortedLines(await run(find, { pattern: "src/*.ts" }, ctx)), ["src/Upper.TS", "src/b.ts"]);
  assert.deepEqual(sortedLines(await run(find, { pattern: "./src/*.ts" }, ctx)), ["src/Upper.TS", "src/b.ts"]);
  assert.equal(text(await run(find, { pattern: "deep/*.ts" }, ctx)), "No files found matching pattern");
  assert.deepEqual(sortedLines(await run(find, { pattern: "**/deep/*.ts" }, ctx)), ["src/deep/c.ts"]);
  assert.equal(text(await run(find, { pattern: "deep/*.ts", path: "src" }, ctx)), "deep/c.ts");
  assert.deepEqual(sortedLines(await run(find, { pattern: "*" }, ctx)), [
    ".gitignore",
    ".hidden",
    "a.txt",
    "src/",
    "src/Upper.TS",
    "src/b.ts",
    "src/deep/",
    "src/deep/c.ts",
  ]);
  assert.equal(text(await run(find, { pattern: "deep", path: "src" }, ctx)), "deep/");
  assert.equal(text(await run(find, { pattern: "*.md" }, ctx)), "No files found matching pattern");
  assert.equal(
    text(await run(find, { pattern: "*.ts", path: "src/deep", limit: 1 }, ctx)),
    "c.ts",
    "exactly the limit is not reported as cut off",
  );
  assert.match(text(await run(find, { pattern: "*", limit: 2 }, ctx)), /\n\n\[2 results limit reached\. Use limit=4 for more, or refine pattern\]$/);
  await assert.rejects(run(find, { pattern: "*", path: "nope" }, ctx), { message: `Path not found: ${path.join(ctx.cwd, "nope")}` });
});

test("find: fd and the Node fallback give the same output", async (t) => {
  if (!commandExists("fd") && !commandExists("fdfind")) {
    t.skip("fd is not installed");
    return;
  }
  const ctx = context(t, { cwd: tree(t) });
  const fd = createFindTool({ backend: "fd" });
  const node = createFindTool({ backend: "node" });
  for (const args of FIND_CASES) {
    assert.deepEqual(sortedLines(await run(node, args, ctx)), sortedLines(await run(fd, args, ctx)), JSON.stringify(args));
  }
});

test("ls: case-insensitive order, '/' after directories, dotfiles, limits", async (t) => {
  const ctx = context(t);
  const ls = createLsTool();
  for (const name of ["b.txt", "A.txt", ".dot"]) fs.writeFileSync(path.join(ctx.cwd, name), "");
  fs.mkdirSync(path.join(ctx.cwd, "c"));
  fs.mkdirSync(path.join(ctx.cwd, "empty"));
  fs.symlinkSync(path.join(ctx.cwd, "gone"), path.join(ctx.cwd, "dangling"));

  assert.equal(text(await run(ls, {}, ctx)), ".dot\nA.txt\nb.txt\nc/\nempty/");
  assert.equal(text(await run(ls, { limit: 2 }, ctx)), ".dot\nA.txt\n\n[2 entries limit reached. Use limit=4 for more]");
  assert.equal(text(await run(ls, { path: "empty" }, ctx)), "(empty directory)");
  await assert.rejects(run(ls, { path: "b.txt" }, ctx), { message: `Not a directory: ${path.join(ctx.cwd, "b.txt")}` });
  await assert.rejects(run(ls, { path: "nope" }, ctx), { message: `Path not found: ${path.join(ctx.cwd, "nope")}` });
});

// ---------------------------------------------------------------------------
// The tool set

test("createBuiltinTools: pi's order, names, approval classes and paths", () => {
  const tools = createBuiltinTools();
  assert.deepEqual(
    tools.map((tool) => tool.name),
    [...BUILTIN_TOOL_NAMES],
  );
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  for (const name of ["read", "grep", "find", "ls"]) {
    assert.equal(byName[name].access, "read");
    assert.equal(byName[name].approval, "never");
  }
  for (const name of ["write", "edit"]) {
    assert.equal(byName[name].access, "write");
    assert.equal(byName[name].approval, "review");
  }
  assert.equal(byName.bash.access, "exec");
  assert.equal(byName.bash.approval, "review");
  assert.equal(byName.bash.executionMode, "sequential");
  assert.equal(byName.bash.paths, undefined);
  assert.deepEqual(byName.ls.paths?.({}), [{ path: ".", mode: "read" }]);
  assert.deepEqual(byName.edit.paths?.({ path: "@x.ts", edits: [] }), [{ path: "@x.ts", mode: "write" }]);
  assert.equal(byName.read.promptSnippet, "Read file contents");
  assert.equal(byName.grep.promptSnippet, "Search file contents for patterns (respects .gitignore)");
  for (const tool of tools) {
    assert.equal(tool.parameters.type, "object");
    assert.equal(tool.label, tool.name);
  }
});
