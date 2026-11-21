/**
 * Per-file mutation queue: write and edit calls to one file run one at a
 * time, even when a batch of tool calls runs in parallel. Files are keyed by
 * their real path, so two names for one file share a queue; calls for
 * different files still run in parallel.
 *
 * Adapted from pi-coding-agent (MIT), dist/core/tools/file-mutation-queue.js.
 */
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";

const queues = new Map<string, Promise<void>>();
/** Keys are computed one call at a time, so two calls never both see an empty queue. */
let registration: Promise<void> = Promise.resolve();

function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function queueKey(filePath: string): Promise<string> {
  const resolved = resolve(filePath);
  try {
    return await realpath(resolved);
  } catch (error) {
    if (isMissingPathError(error)) return resolved;
    throw error;
  }
}

/** Run `fn` once every earlier mutation of the same file has settled. */
export async function withFileMutationQueue<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const registered = registration.then(async () => {
    const key = await queueKey(filePath);
    const previous = queues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((done) => {
      release = done;
    });
    const chained = previous.then(() => mine);
    queues.set(key, chained);
    return { key, previous, chained, release };
  });
  registration = registered.then(
    () => undefined,
    () => undefined,
  );

  const { key, previous, chained, release } = await registered;
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (queues.get(key) === chained) queues.delete(key);
  }
}
