/**
 * Bundle server.ts for production: build/server.mjs, which `npm start`
 * (scripts/start.mjs) runs instead of server.ts through tsx. That is about
 * 80 MB less for the server process (measured 102 MiB against 186 MiB right
 * after start), which counts on a 2 GiB machine. npm packages, Next included,
 * stay external and load from node_modules; CapyDesk's own TypeScript (server.ts
 * and lib/) is bundled. Nothing there finds files relative to its own source
 * (paths come from the working directory and the state directory), so moving it
 * into build/ changes nothing. Development (`npm run dev`) still runs the sources.
 */
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

await build({
  absWorkingDir: root,
  entryPoints: { server: "server.ts" },
  outdir: "build",
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  packages: "external",
  treeShaking: true,
  sourcemap: "linked",
  logLevel: "warning",
});
console.log("Server bundled into build/server.mjs");
