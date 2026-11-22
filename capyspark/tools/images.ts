/**
 * Images for the conversation: detect the type from the file's first bytes
 * (jpg, png, gif, webp, bmp), then convert and shrink to the model's limits
 * (`ImageResizeLimits`) with Photon (Rust/WASM), as pi does for images read
 * from files and attached by the user.
 *
 * Photon (`@silvia-odwyer/photon-node`) is loaded lazily, the way pi loads
 * it. Without it, images already under `maxBytes` pass unchanged, BMP files
 * and larger images are left out with pi's notes. As in pi, `processImage`
 * runs Photon in a thread of its own (image-worker.ts).
 *
 * Adapted from pi-coding-agent (MIT): dist/utils/mime.js, image-process.js,
 * image-resize.js, image-resize-core.js, image-convert.js, exif-orientation.js.
 */
import { existsSync } from "node:fs";
import { open } from "node:fs/promises";
import { isMainThread, Worker } from "node:worker_threads";

import { DEFAULT_IMAGE_LIMITS, type ImageResizeLimits } from "./types";

// ---------------------------------------------------------------------------
// Type detection

const IMAGE_TYPE_SNIFF_BYTES = 4100;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export type ImageMimeType = "image/jpeg" | "image/png" | "image/gif" | "image/webp" | "image/bmp";

/** The image type of `buffer` from its magic bytes, or null (also for JPEG-LS and animated PNG). */
export function detectImageMimeType(buffer: Uint8Array): ImageMimeType | null {
  if (startsWith(buffer, [0xff, 0xd8, 0xff])) return buffer[3] === 0xf7 ? null : "image/jpeg";
  if (startsWith(buffer, PNG_SIGNATURE)) return isPng(buffer) && !isAnimatedPng(buffer) ? "image/png" : null;
  if (startsWithAscii(buffer, 0, "GIF87a") || startsWithAscii(buffer, 0, "GIF89a")) return "image/gif";
  if (startsWithAscii(buffer, 0, "RIFF") && startsWithAscii(buffer, 8, "WEBP")) return "image/webp";
  if (startsWithAscii(buffer, 0, "BM") && isBmp(buffer)) return "image/bmp";
  return null;
}

/** `detectImageMimeType` on the first bytes of a file. */
export async function detectImageMimeTypeFromFile(filePath: string): Promise<ImageMimeType | null> {
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.alloc(IMAGE_TYPE_SNIFF_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, IMAGE_TYPE_SNIFF_BYTES, 0);
    return detectImageMimeType(buffer.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

function isPng(buffer: Uint8Array): boolean {
  return buffer.length >= 16 && readUint32BE(buffer, PNG_SIGNATURE.length) === 13 && startsWithAscii(buffer, 12, "IHDR");
}

function isAnimatedPng(buffer: Uint8Array): boolean {
  let offset = PNG_SIGNATURE.length;
  while (offset + 8 <= buffer.length) {
    const chunkLength = readUint32BE(buffer, offset);
    const typeOffset = offset + 4;
    if (startsWithAscii(buffer, typeOffset, "acTL")) return true;
    if (startsWithAscii(buffer, typeOffset, "IDAT")) return false;
    const next = offset + 8 + chunkLength + 4;
    if (next <= offset || next > buffer.length) return false;
    offset = next;
  }
  return false;
}

function isBmp(buffer: Uint8Array): boolean {
  if (buffer.length < 26) return false;
  const declaredFileSize = readUint32LE(buffer, 2);
  const pixelDataOffset = readUint32LE(buffer, 10);
  const dibHeaderSize = readUint32LE(buffer, 14);
  if (declaredFileSize !== 0 && declaredFileSize < 26) return false;
  if (pixelDataOffset < 14 + dibHeaderSize) return false;
  if (declaredFileSize !== 0 && pixelDataOffset >= declaredFileSize) return false;
  let colorPlanes: number;
  let bitsPerPixel: number;
  if (dibHeaderSize === 12) {
    colorPlanes = readUint16LE(buffer, 22);
    bitsPerPixel = readUint16LE(buffer, 24);
  } else if (dibHeaderSize >= 40 && dibHeaderSize <= 124) {
    if (buffer.length < 30) return false;
    colorPlanes = readUint16LE(buffer, 26);
    bitsPerPixel = readUint16LE(buffer, 28);
  } else {
    return false;
  }
  return colorPlanes === 1 && [1, 4, 8, 16, 24, 32].includes(bitsPerPixel);
}

function readUint16LE(buffer: Uint8Array, offset: number): number {
  return (buffer[offset] ?? 0) + ((buffer[offset + 1] ?? 0) << 8);
}

function readUint32BE(buffer: Uint8Array, offset: number): number {
  return (
    (buffer[offset] ?? 0) * 0x1000000 +
    ((buffer[offset + 1] ?? 0) << 16) +
    ((buffer[offset + 2] ?? 0) << 8) +
    (buffer[offset + 3] ?? 0)
  );
}

function readUint32LE(buffer: Uint8Array, offset: number): number {
  return (
    (buffer[offset] ?? 0) +
    ((buffer[offset + 1] ?? 0) << 8) +
    ((buffer[offset + 2] ?? 0) << 16) +
    (buffer[offset + 3] ?? 0) * 0x1000000
  );
}

function startsWith(buffer: Uint8Array, bytes: number[]): boolean {
  if (buffer.length < bytes.length) return false;
  return bytes.every((byte, index) => buffer[index] === byte);
}

function startsWithAscii(buffer: Uint8Array, offset: number, text: string): boolean {
  if (buffer.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (buffer[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Photon

/** The part of Photon's API used here (photon_rs.d.ts). */
interface PhotonImage {
  get_width(): number;
  get_height(): number;
  get_raw_pixels(): Uint8Array;
  get_bytes(): Uint8Array;
  get_bytes_jpeg(quality: number): Uint8Array;
  free(): void;
}

export interface PhotonModule {
  PhotonImage: {
    new (rawPixels: Uint8Array, width: number, height: number): PhotonImage;
    new_from_byteslice(bytes: Uint8Array): PhotonImage;
  };
  resize(image: PhotonImage, width: number, height: number, filter: number): PhotonImage;
  fliph(image: PhotonImage): void;
  flipv(image: PhotonImage): void;
  SamplingFilter: { Lanczos3: number };
}

/** Kept in a variable so a missing package is a runtime fallback, not a type error. */
const PHOTON_PACKAGE = "@silvia-odwyer/photon-node";
let photonLoad: Promise<PhotonModule | null> | undefined;

/** Photon, loaded once; null when it cannot be loaded. */
export function loadPhoton(): Promise<PhotonModule | null> {
  photonLoad ??= (async () => {
    try {
      const loaded = (await import(PHOTON_PACKAGE)) as Partial<PhotonModule> & { default?: PhotonModule };
      const photon = (loaded.PhotonImage ? loaded : loaded.default) as PhotonModule | undefined;
      return photon?.PhotonImage ? photon : null;
    } catch {
      return null;
    }
  })();
  return photonLoad;
}

// ---------------------------------------------------------------------------
// EXIF orientation

function readOrientationFromTiff(bytes: Uint8Array, tiffStart: number): number {
  if (tiffStart + 8 > bytes.length) return 1;
  const le = ((bytes[tiffStart] << 8) | bytes[tiffStart + 1]) === 0x4949;
  const read16 = (pos: number) => (le ? bytes[pos] | (bytes[pos + 1] << 8) : (bytes[pos] << 8) | bytes[pos + 1]);
  const read32 = (pos: number) =>
    le
      ? bytes[pos] | (bytes[pos + 1] << 8) | (bytes[pos + 2] << 16) | (bytes[pos + 3] << 24)
      : ((bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3]) >>> 0;
  const ifdStart = tiffStart + read32(tiffStart + 4);
  if (ifdStart + 2 > bytes.length) return 1;
  const entryCount = read16(ifdStart);
  for (let i = 0; i < entryCount; i++) {
    const entry = ifdStart + 2 + i * 12;
    if (entry + 12 > bytes.length) return 1;
    if (read16(entry) === 0x0112) {
      const value = read16(entry + 8);
      return value >= 1 && value <= 8 ? value : 1;
    }
  }
  return 1;
}

function hasExifHeader(bytes: Uint8Array, offset: number): boolean {
  return (
    bytes[offset] === 0x45 &&
    bytes[offset + 1] === 0x78 &&
    bytes[offset + 2] === 0x69 &&
    bytes[offset + 3] === 0x66 &&
    bytes[offset + 4] === 0x00 &&
    bytes[offset + 5] === 0x00
  );
}

function findJpegTiffOffset(bytes: Uint8Array): number {
  let offset = 2;
  while (offset < bytes.length - 1) {
    if (bytes[offset] !== 0xff) return -1;
    const marker = bytes[offset + 1];
    if (marker === 0xff) {
      offset++;
      continue;
    }
    if (marker === 0xe1) {
      if (offset + 4 >= bytes.length) return -1;
      const segmentStart = offset + 4;
      if (segmentStart + 6 > bytes.length) return -1;
      if (hasExifHeader(bytes, segmentStart)) return segmentStart + 6;
    }
    if (offset + 4 > bytes.length) return -1;
    offset += 2 + ((bytes[offset + 2] << 8) | bytes[offset + 3]);
  }
  return -1;
}

function findWebpTiffOffset(bytes: Uint8Array): number {
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const chunkId = String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
    const chunkSize = bytes[offset + 4] | (bytes[offset + 5] << 8) | (bytes[offset + 6] << 16) | (bytes[offset + 7] << 24);
    const dataStart = offset + 8;
    if (chunkId === "EXIF") {
      if (dataStart + chunkSize > bytes.length) return -1;
      // Some WebP files put "Exif\0\0" before the TIFF header.
      return chunkSize >= 6 && hasExifHeader(bytes, dataStart) ? dataStart + 6 : dataStart;
    }
    // RIFF chunks are padded to an even size.
    offset = dataStart + chunkSize + (chunkSize % 2);
  }
  return -1;
}

function exifOrientation(bytes: Uint8Array): number {
  let tiffOffset = -1;
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    tiffOffset = findJpegTiffOffset(bytes);
  } else if (bytes.length >= 12 && startsWithAscii(bytes, 0, "RIFF") && startsWithAscii(bytes, 8, "WEBP")) {
    tiffOffset = findWebpTiffOffset(bytes);
  }
  return tiffOffset === -1 ? 1 : readOrientationFromTiff(bytes, tiffOffset);
}

function rotate90(
  photon: PhotonModule,
  image: PhotonImage,
  dstIndex: (x: number, y: number, w: number, h: number) => number,
): PhotonImage {
  const w = image.get_width();
  const h = image.get_height();
  const src = image.get_raw_pixels();
  const dst = new Uint8Array(src.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const from = (y * w + x) * 4;
      const to = dstIndex(x, y, w, h) * 4;
      dst[to] = src[from];
      dst[to + 1] = src[from + 1];
      dst[to + 2] = src[from + 2];
      dst[to + 3] = src[from + 3];
    }
  }
  return new photon.PhotonImage(dst, h, w);
}

/** Apply the EXIF orientation. Flips change `image`; rotations return a new image (the caller frees the old one). */
function applyExifOrientation(photon: PhotonModule, image: PhotonImage, originalBytes: Uint8Array): PhotonImage {
  switch (exifOrientation(originalBytes)) {
    case 2:
      photon.fliph(image);
      return image;
    case 3:
      photon.fliph(image);
      photon.flipv(image);
      return image;
    case 4:
      photon.flipv(image);
      return image;
    case 5: {
      const rotated = rotate90(photon, image, (x, y, _w, h) => x * h + (h - 1 - y));
      photon.fliph(rotated);
      return rotated;
    }
    case 6:
      return rotate90(photon, image, (x, y, _w, h) => x * h + (h - 1 - y));
    case 7: {
      const rotated = rotate90(photon, image, (x, y, w, h) => (w - 1 - x) * h + y);
      photon.fliph(rotated);
      return rotated;
    }
    case 8:
      return rotate90(photon, image, (x, y, w, h) => (w - 1 - x) * h + y);
    default:
      return image;
  }
}

/** Decode with Photon and orient by EXIF. */
function decode(photon: PhotonModule, bytes: Uint8Array): PhotonImage {
  const raw = photon.PhotonImage.new_from_byteslice(bytes);
  const image = applyExifOrientation(photon, raw, bytes);
  if (image !== raw) raw.free();
  return image;
}

// ---------------------------------------------------------------------------
// Resizing

export interface ResizedImage {
  /** Base64. */
  data: string;
  mimeType: string;
  originalWidth: number;
  originalHeight: number;
  width: number;
  height: number;
  wasResized: boolean;
}

interface Candidate {
  data: string;
  encodedSize: number;
  mimeType: string;
}

function encodeCandidate(bytes: Uint8Array, mimeType: string): Candidate {
  const data = Buffer.from(bytes).toString("base64");
  return { data, encodedSize: Buffer.byteLength(data, "utf-8"), mimeType };
}

/**
 * Fit an image into the limits' dimensions and base64 size. Null when it
 * cannot get below `maxBytes`, or when Photon is missing and the image is
 * not already under `maxBytes` (then it is returned unchanged).
 *
 * Strategy (pi's): resize to the maximum dimensions; take the smaller of PNG
 * and JPEG at the configured quality; then lower JPEG qualities; then shrink
 * by a quarter at a time down to 1x1.
 */
export async function resizeImage(
  inputBytes: Uint8Array,
  mimeType: string,
  limits: ImageResizeLimits = DEFAULT_IMAGE_LIMITS,
  photonLoader: () => Promise<PhotonModule | null> = loadPhoton,
): Promise<ResizedImage | null> {
  const opts = { ...DEFAULT_IMAGE_LIMITS, ...limits };
  const inputBase64Size = Math.ceil(inputBytes.byteLength / 3) * 4;
  const photon = await photonLoader();
  if (!photon) {
    if (inputBase64Size >= opts.maxBytes) return null;
    // Dimensions are unknown without a decoder; they are only reported, never used.
    return {
      data: Buffer.from(inputBytes).toString("base64"),
      mimeType,
      originalWidth: 0,
      originalHeight: 0,
      width: 0,
      height: 0,
      wasResized: false,
    };
  }

  let image: PhotonImage | undefined;
  try {
    image = decode(photon, inputBytes);
    const source = image;
    const originalWidth = source.get_width();
    const originalHeight = source.get_height();
    const format = mimeType.split("/")[1] ?? "png";

    if (originalWidth <= opts.maxWidth && originalHeight <= opts.maxHeight && inputBase64Size < opts.maxBytes) {
      return {
        data: Buffer.from(inputBytes).toString("base64"),
        mimeType: mimeType || `image/${format}`,
        originalWidth,
        originalHeight,
        width: originalWidth,
        height: originalHeight,
        wasResized: false,
      };
    }

    let targetWidth = originalWidth;
    let targetHeight = originalHeight;
    if (targetWidth > opts.maxWidth) {
      targetHeight = Math.round((targetHeight * opts.maxWidth) / targetWidth);
      targetWidth = opts.maxWidth;
    }
    if (targetHeight > opts.maxHeight) {
      targetWidth = Math.round((targetWidth * opts.maxHeight) / targetHeight);
      targetHeight = opts.maxHeight;
    }

    const tryEncodings = (width: number, height: number, jpegQualities: number[]): Candidate[] => {
      const resized = photon.resize(source, width, height, photon.SamplingFilter.Lanczos3);
      try {
        const candidates = [encodeCandidate(resized.get_bytes(), "image/png")];
        for (const quality of jpegQualities) candidates.push(encodeCandidate(resized.get_bytes_jpeg(quality), "image/jpeg"));
        return candidates;
      } finally {
        resized.free();
      }
    };

    const qualitySteps = Array.from(new Set([opts.jpegQuality, 85, 70, 55, 40]));
    let width = targetWidth;
    let height = targetHeight;
    for (;;) {
      const [png, jpeg, ...lowerQualityJpegs] = tryEncodings(width, height, qualitySteps);
      // The smaller of PNG and JPEG at the configured quality; lower JPEG qualities only if neither fits.
      const preferred = jpeg && jpeg.encodedSize < png.encodedSize ? [jpeg, png] : [png, jpeg];
      for (const candidate of [...preferred, ...lowerQualityJpegs]) {
        if (candidate && candidate.encodedSize < opts.maxBytes) {
          return {
            data: candidate.data,
            mimeType: candidate.mimeType,
            originalWidth,
            originalHeight,
            width,
            height,
            wasResized: true,
          };
        }
      }
      if (width === 1 && height === 1) break;
      const nextWidth = width === 1 ? 1 : Math.max(1, Math.floor(width * 0.75));
      const nextHeight = height === 1 ? 1 : Math.max(1, Math.floor(height * 0.75));
      if (nextWidth === width && nextHeight === height) break;
      width = nextWidth;
      height = nextHeight;
    }
    return null;
  } catch {
    return null;
  } finally {
    image?.free();
  }
}

/** The note for a resized image, so the model can map coordinates back. */
export function formatDimensionNote(result: ResizedImage): string | undefined {
  if (!result.wasResized) return undefined;
  const scale = result.originalWidth / result.width;
  return `[Image: original ${result.originalWidth}x${result.originalHeight}, displayed at ${result.width}x${result.height}. Multiply coordinates by ${scale.toFixed(2)} to map to original image.]`;
}

// ---------------------------------------------------------------------------
// Processing

export type ProcessedImage =
  | { ok: true; data: string; mimeType: string; hints: string[] }
  | { ok: false; message: string };

function baseMimeType(mimeType: string): string {
  return mimeType.split(";")[0]?.trim().toLowerCase() ?? mimeType.toLowerCase();
}

function supportedInlineMimeType(mimeType: string): string | null {
  switch (baseMimeType(mimeType)) {
    case "image/png":
      return "image/png";
    case "image/jpeg":
    case "image/jpg":
      return "image/jpeg";
    case "image/gif":
      return "image/gif";
    case "image/webp":
      return "image/webp";
    default:
      return null;
  }
}

async function convertToPng(bytes: Uint8Array, photonLoader: () => Promise<PhotonModule | null>): Promise<Uint8Array | null> {
  const photon = await photonLoader();
  if (!photon) return null;
  try {
    const image = decode(photon, bytes);
    try {
      return new Uint8Array(image.get_bytes());
    } finally {
      image.free();
    }
  } catch {
    return null;
  }
}

/**
 * The thread's program: the bundle's (build/capyspark/image-worker.mjs, next
 * to worker.mjs), or in development the source, which the thread runs
 * through tsx (registered in the thread: node's `--import` loaders don't
 * reach worker threads).
 */
function imageWorker(): { file: URL } | { code: string } | null {
  const bundled = new URL("image-worker.mjs", import.meta.url);
  if (existsSync(bundled)) return { file: bundled };
  const source = new URL("image-worker.ts", import.meta.url);
  if (!existsSync(source)) return null;
  try {
    const tsx = import.meta.resolve("tsx/esm/api");
    return { code: `import(${JSON.stringify(tsx)}).then(({ register }) => { register(); return import(${JSON.stringify(source.href)}); })` };
  } catch {
    return null;
  }
}

/** `processImageHere` in a thread of its own (image-worker.ts); null when the thread could not do it. */
function processInThread(bytes: Uint8Array, mimeType: string, limits: ImageResizeLimits): Promise<ProcessedImage | null> {
  const program = imageWorker();
  if (!program) return Promise.resolve(null);
  return new Promise((resolve) => {
    let worker: Worker;
    try {
      const workerData = { bytes, mimeType, limits };
      worker = "file" in program ? new Worker(program.file, { workerData }) : new Worker(program.code, { eval: true, workerData });
    } catch {
      resolve(null);
      return;
    }
    let settled = false;
    const settle = (result: ProcessedImage | null) => {
      if (settled) return;
      settled = true;
      resolve(result);
      void worker.terminate();
    };
    worker.once("message", (result: ProcessedImage) => settle(result));
    worker.once("error", () => settle(null));
    worker.once("exit", () => settle(null));
  });
}

/**
 * Prepare image bytes for the conversation: formats models don't take
 * inline (BMP) become PNG, then the image is fitted into `limits`. `hints`
 * are the notes to put next to it (conversion, original dimensions).
 * With the default Photon, the work happens in a thread of its own, as in
 * pi: Photon's memory (a decoded photo is width × height × 4 bytes, often
 * more than 100 MB) is returned with the thread instead of staying with the
 * agent's process.
 */
export async function processImage(
  bytes: Uint8Array,
  mimeType: string,
  limits: ImageResizeLimits = DEFAULT_IMAGE_LIMITS,
  photonLoader: () => Promise<PhotonModule | null> = loadPhoton,
): Promise<ProcessedImage> {
  if (photonLoader === loadPhoton && isMainThread) {
    const result = await processInThread(bytes, mimeType, limits);
    if (result) return result;
  }
  return processImageHere(bytes, mimeType, limits, photonLoader);
}

/** `processImage` in this thread. */
export async function processImageHere(
  bytes: Uint8Array,
  mimeType: string,
  limits: ImageResizeLimits = DEFAULT_IMAGE_LIMITS,
  photonLoader: () => Promise<PhotonModule | null> = loadPhoton,
): Promise<ProcessedImage> {
  let normalized = { bytes, mimeType: supportedInlineMimeType(mimeType) ?? "", convertedFrom: undefined as string | undefined };
  if (!normalized.mimeType) {
    const png = await convertToPng(bytes, photonLoader);
    if (!png) return { ok: false, message: "[Image omitted: could not be converted to a supported inline image format.]" };
    normalized = { bytes: png, mimeType: "image/png", convertedFrom: baseMimeType(mimeType) };
  }

  if (limits.autoResize === false) {
    // pi: converted when it had to be, otherwise as it came.
    const hints = normalized.convertedFrom && normalized.convertedFrom !== normalized.mimeType
      ? [`[Image converted from ${normalized.convertedFrom} to ${normalized.mimeType}.]`]
      : [];
    return { ok: true, data: Buffer.from(normalized.bytes).toString("base64"), mimeType: normalized.mimeType, hints };
  }

  const resized = await resizeImage(normalized.bytes, normalized.mimeType, limits, photonLoader);
  if (!resized) return { ok: false, message: "[Image omitted: could not be resized below the inline image size limit.]" };

  const hints: string[] = [];
  if (normalized.convertedFrom && normalized.convertedFrom !== resized.mimeType) {
    hints.push(`[Image converted from ${normalized.convertedFrom} to ${resized.mimeType}.]`);
  }
  const dimensionNote = formatDimensionNote(resized);
  if (dimensionNote) hints.push(dimensionNote);
  return { ok: true, data: resized.data, mimeType: resized.mimeType, hints };
}
