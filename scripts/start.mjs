/**
 * `npm start`: the production server. Runs build/server.mjs, the bundle
 * `npm run build` writes (scripts/build-server.mjs), in this same process, so
 * the server needs no tsx (about 80 MB less). Without the bundle (built before
 * it existed), it registers tsx and runs server.ts as before.
 */
import fs from "node:fs";

const bundle = new URL("../build/server.mjs", import.meta.url);

if (fs.existsSync(bundle)) {
  await import(bundle.href);
} else {
  console.warn("[capydesk] build/server.mjs not found: starting server.ts through tsx (about 80 MB more). Run `npm run build` to bundle it.");
  await import("tsx");
  await import(new URL("../server.ts", import.meta.url).href);
}
