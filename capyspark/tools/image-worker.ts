/**
 * Photon in a thread of its own (`processImage` in images.ts starts one per
 * image, as pi does): WASM memory only grows, so a large photo decoded in
 * the agent's process would keep its size for the process's life; here it
 * goes with the thread. Bundled as build/capyspark/image-worker.mjs.
 */
import { parentPort, workerData } from "node:worker_threads";

import { processImageHere } from "./images";
import type { ImageResizeLimits } from "./types";

const { bytes, mimeType, limits } = workerData as { bytes: Uint8Array; mimeType: string; limits: ImageResizeLimits };
parentPort?.postMessage(await processImageHere(bytes, mimeType, limits));
