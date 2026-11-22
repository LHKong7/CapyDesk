/**
 * Image processing against pi's own (utils/image-process.js, imported by
 * path): the same images, with resizing on and off, give the same result.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import { processImage } from "./tools/images";
import { DEFAULT_IMAGE_LIMITS } from "./tools/types";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const piImages = async (): Promise<Json> => import(pathToFileURL(path.join(
  import.meta.dirname, "..", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "utils", "image-process.js",
)).href);

const canConvert = spawnSync("convert", ["-version"]).status === 0;

function image(t: TestContext, name: string, args: string[]): Buffer {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "capyspark-images-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, name);
  assert.equal(spawnSync("convert", [...args, file]).status, 0);
  return fs.readFileSync(file);
}

test("the same images give the same result as pi's, resizing on and off", { skip: !canConvert && "needs ImageMagick" }, async (t) => {
  const pi = await piImages();
  const cases = [
    { label: "a BMP", bytes: image(t, "a.bmp", ["-size", "40x20", "xc:red"]), mimeType: "image/bmp" },
    { label: "a large PNG", bytes: image(t, "big.png", ["-size", "3000x1000", "gradient:blue-white"]), mimeType: "image/png" },
    { label: "a small JPEG", bytes: image(t, "small.jpg", ["-size", "64x64", "xc:green"]), mimeType: "image/jpeg" },
  ];
  for (const { label, bytes, mimeType } of cases) {
    for (const autoResize of [true, false]) {
      const ours = await processImage(bytes, mimeType, { ...DEFAULT_IMAGE_LIMITS, autoResize });
      const theirs = await pi.processImage(bytes, mimeType, { autoResizeImages: autoResize });
      const summary = (result: Json) => result.ok
        ? { ok: true, mimeType: result.mimeType, hints: result.hints, size: Buffer.from(result.data, "base64").length > 0 }
        : { ok: false, message: result.message };
      assert.deepEqual(summary(ours), summary(theirs), `${label}, autoResize ${autoResize}`);
      if (!autoResize && ours.ok && theirs.ok) assert.equal(ours.data, theirs.data, `${label}: passed through or converted alike`);
    }
  }
});
