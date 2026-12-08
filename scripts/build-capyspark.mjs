/**
 * Bundle CapySpark's programs for production (docs/agent-runtime-design.md,
 * "启动和打包"): build/capyspark/worker.mjs (one per agent) and
 * build/capyspark/gateway.mjs (the model gateway), plus build/capyspark/image-worker.mjs,
 * the thread the worker resizes images in, and build/capyspark/browser-gate.mjs
 * (docs/browser-gate-design.md). npm packages stay external and
 * load from node_modules; CapyDesk's own TypeScript is bundled, so the
 * processes need no tsx (about 60 MB less each). lib/agent/capyspark-entry.ts
 * picks these up when NODE_ENV=production.
 */
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

await build({
  absWorkingDir: root,
  // image-worker: the thread capyspark/tools/images.ts runs Photon in, next to worker.mjs.
  // browser-gate: the browser gate (docs/browser-gate-design.md), run by systemd, not by the server.
  entryPoints: {
    worker: "capyspark/worker.ts",
    gateway: "capyspark/gateway.ts",
    "image-worker": "capyspark/tools/image-worker.ts",
    "browser-gate": "capyspark/browser-gate.ts",
  },
  outdir: "build/capyspark",
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  // npm packages load from node_modules as they are: each keeps its own nested dependencies.
  packages: "external",
  treeShaking: true,
  sourcemap: "linked",
  logLevel: "warning",
});
console.log("CapySpark bundled into build/capyspark/");
