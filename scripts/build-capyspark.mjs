/**
 * Bundle CapySpark's two programs for production (docs/agent-runtime-design.md,
 * "启动和打包"): build/capyspark/worker.mjs (one per agent) and
 * build/capyspark/gateway.mjs (the model gateway). npm packages stay external and
 * load from node_modules; anywhere's own TypeScript is bundled, so the
 * processes need no tsx (about 60 MB less each). lib/agent/capyspark-entry.ts
 * picks these up when NODE_ENV=production.
 */
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

await build({
  absWorkingDir: root,
  entryPoints: { worker: "capyspark/worker.ts", gateway: "capyspark/gateway.ts" },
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
