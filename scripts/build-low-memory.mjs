import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { constants } from "node:os";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const cwd = fileURLToPath(new URL("../", import.meta.url));
const next = require.resolve("next/dist/bin/next");
const tsc = require.resolve("typescript/bin/tsc");
const env = { ...process.env, CAPYDESK_LOW_MEMORY_BUILD: "1" };
delete env.CAPYDESK_BUILD_TYPECHECKED;

let activeChild;
let cancelled;
let killTimer;

function signalTree(child, signal) {
  if (!child?.pid) return;
  try {
    // A separate process group includes Next's workers when the runner is cancelled.
    if (process.platform === "win32") child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

function cancel(signal) {
  if (cancelled) {
    signalTree(activeChild, "SIGKILL");
    return;
  }
  cancelled = signal;
  signalTree(activeChild, signal);
  killTimer = setTimeout(() => signalTree(activeChild, "SIGKILL"), 5000);
  killTimer.unref();
}

const onInterrupt = () => cancel("SIGINT");
const onTerminate = () => cancel("SIGTERM");
process.on("SIGINT", onInterrupt);
process.on("SIGTERM", onTerminate);

async function run(label, args, stageEnv = env) {
  if (cancelled) return false;
  console.log(`\n[low-memory build] ${label}`);
  const child = spawn(process.execPath, args, {
    cwd,
    env: stageEnv,
    stdio: "inherit",
    detached: process.platform !== "win32",
  });
  activeChild = child;
  const result = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  if (cancelled || result.code !== 0) signalTree(child, "SIGKILL");
  activeChild = undefined;
  clearTimeout(killTimer);
  if (cancelled) return false;
  if (result.code !== 0) {
    process.exitCode = result.code ?? 128 + (constants.signals[result.signal] ?? 1);
    console.error(`[low-memory build] ${label} failed; stopping.`);
    return false;
  }
  return true;
}

try {
  // Next 16.4 supports route generation before a full external TypeScript check.
  // Separate processes release compiler memory before Turbopack is loaded.
  if (
    (await run("Bundle CapySpark", [fileURLToPath(new URL("./build-capyspark.mjs", import.meta.url))])) &&
    (await run("Bundle the server", [fileURLToPath(new URL("./build-server.mjs", import.meta.url))])) &&
    (await run("Generate route types", [next, "typegen"])) &&
    (await run("Check TypeScript", [tsc, "--noEmit"]))
  ) {
    await run("Build production bundle", [next, "build"], {
      ...env,
      CAPYDESK_BUILD_TYPECHECKED: "1",
    });
  }
} catch (error) {
  signalTree(activeChild, "SIGKILL");
  console.error(error);
  process.exitCode = 1;
} finally {
  clearTimeout(killTimer);
  process.off("SIGINT", onInterrupt);
  process.off("SIGTERM", onTerminate);
  if (cancelled) process.exitCode = 128 + constants.signals[cancelled];
}
