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
export function withFileMutationQueue<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  return withFileMutationQueues([filePath], fn);
}

/**
 * Run `fn` once every earlier mutation of any of `filePaths` has settled, in
 * request order: for a tool that finds its file among a path's spellings
 * (`toolPathCandidates`) inside `fn`, so an edit and a later write of one
 * file never swap. The first is the path as written; one of the others that
 * doesn't resolve is queued under its lexical place.
 */
export async function withFileMutationQueues<T>(filePaths: string[], fn: () => Promise<T>): Promise<T> {
  const registered = registration.then(async () => {
    const [written, ...others] = filePaths;
    const keys = [...new Set(await Promise.all([queueKey(written), ...others.map((file) => queueKey(file).catch(() => resolve(file)))]))];
    const previous = Promise.all(keys.map((key) => queues.get(key)));
    let release!: () => void;
    const mine = new Promise<void>((done) => {
      release = done;
    });
    const chained = previous.then(() => mine);
    for (const key of keys) queues.set(key, chained);
    return { keys, previous, chained, release };
  });
  registration = registered.then(
    () => undefined,
    () => undefined,
  );

  const { keys, previous, chained, release } = await registered;
  await previous;
  try {
    return await fn();
  } finally {
    release();
    for (const key of keys) if (queues.get(key) === chained) queues.delete(key);
  }
}
