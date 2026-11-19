/**
 * Where Igor's programs are: the bundles `npm run build` writes to
 * build/igor/ (production), or the TypeScript sources run through tsx
 * (development, about 60 MB more per process). Server-only.
 */
import fs from "node:fs";
import path from "node:path";

export interface NodeEntry {
  entry: string;
  /** Arguments for node itself. */
  nodeArgs: string[];
}

function resolveEntry(name: "worker" | "gateway", override: string | undefined): NodeEntry {
  if (override) return { entry: override, nodeArgs: override.endsWith(".ts") ? ["--import", "tsx"] : [] };
  const built = path.join(process.cwd(), "build", "igor", `${name}.mjs`);
  const source = path.join(process.cwd(), "igor", `${name}.ts`);
  // Production runs the bundle; development the sources, so an old bundle never runs stale code.
  const production = process.env.NODE_ENV === "production";
  if (fs.existsSync(built) && (production || !fs.existsSync(source))) return { entry: built, nodeArgs: [] };
  if (!fs.existsSync(source)) throw new Error(`Cannot find Igor's ${name} (${built} or ${source}).`);
  return { entry: source, nodeArgs: ["--import", "tsx"] };
}

/** The Igor process run for each agent (igor/worker.ts). ANYWHERE_IGOR_ENTRY overrides. */
export function igorWorkerEntry(): NodeEntry {
  return resolveEntry("worker", process.env.ANYWHERE_IGOR_ENTRY);
}

/** The model gateway (igor/gateway.ts). ANYWHERE_GATEWAY_ENTRY overrides. */
export function gatewayEntry(): NodeEntry {
  return resolveEntry("gateway", process.env.ANYWHERE_GATEWAY_ENTRY);
}
