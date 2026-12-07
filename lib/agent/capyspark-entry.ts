/**
 * Where CapySpark's programs are: the bundles `npm run build` writes to
 * build/capyspark/ (production), or the TypeScript sources run through tsx
 * (development, about 60 MB more per process). Server-only.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export interface NodeEntry {
  entry: string;
  /** Arguments for node itself. */
  nodeArgs: string[];
}

/**
 * tsx's loader by absolute URL: the child runs in the agent's working
 * directory, where `--import tsx` would not resolve.
 */
function tsxLoader(): string[] {
  const loader = path.join(process.cwd(), "node_modules", "tsx", "dist", "loader.mjs");
  return ["--import", fs.existsSync(loader) ? pathToFileURL(loader).href : "tsx"];
}

function resolveEntry(name: "worker" | "gateway" | "browser-gate", override: string | undefined): NodeEntry {
  if (override) return { entry: override, nodeArgs: override.endsWith(".ts") ? tsxLoader() : [] };
  const built = path.join(process.cwd(), "build", "capyspark", `${name}.mjs`);
  const source = path.join(process.cwd(), "capyspark", `${name}.ts`);
  // Production runs the bundle; development the sources, so an old bundle never runs stale code.
  const production = process.env.NODE_ENV === "production";
  if (fs.existsSync(built) && (production || !fs.existsSync(source))) return { entry: built, nodeArgs: [] };
  if (!fs.existsSync(source)) throw new Error(`Cannot find CapySpark's ${name} (${built} or ${source}).`);
  return { entry: source, nodeArgs: tsxLoader() };
}

/** The CapySpark process run for each agent (capyspark/worker.ts). CAPYDESK_CAPYSPARK_ENTRY overrides. */
export function capySparkWorkerEntry(): NodeEntry {
  return resolveEntry("worker", process.env.CAPYDESK_CAPYSPARK_ENTRY);
}

/** The model gateway (capyspark/gateway.ts). CAPYDESK_GATEWAY_ENTRY overrides. */
export function gatewayEntry(): NodeEntry {
  return resolveEntry("gateway", process.env.CAPYDESK_GATEWAY_ENTRY);
}

/** An agent's browser gate (capyspark/browser-gate.ts). CAPYDESK_BROWSER_GATE_ENTRY overrides. */
export function browserGateEntry(): NodeEntry {
  return resolveEntry("browser-gate", process.env.CAPYDESK_BROWSER_GATE_ENTRY);
}
