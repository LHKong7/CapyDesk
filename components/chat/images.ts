import type { ImageContent } from "@earendil-works/pi-ai";

/** Images one message can show the model. */
export const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** Larger photos are scaled to this side (models look at no more than about this; CapySpark fits it to the model's limits). */
const MAX_SIDE = 2576;

/** An image waiting to be sent, with the name its file has when the model can't see and it goes as a file. */
export interface PendingImage {
  content: ImageContent;
  name: string;
}

function readBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result);
      resolve(url.slice(url.indexOf(",") + 1));
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/** A photo the browser can draw (large ones, HEIC in Safari, AVIF, BMP) as a JPEG models take. */
async function asJpeg(file: File): Promise<Blob | null> {
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.fillStyle = "#fff"; // JPEG has no transparency
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.9));
  } finally {
    bitmap.close();
  }
}

/** The file as an image a model can look at; null when it isn't one (it is attached as a file then). */
export async function readImage(file: File): Promise<PendingImage | null> {
  if (!file.type.startsWith("image/") || file.type === "image/svg+xml") return null;
  try {
    if (/^image\/(png|jpeg|gif|webp)$/.test(file.type) && file.size <= MAX_IMAGE_BYTES) {
      return { name: file.name, content: { type: "image", mimeType: file.type, data: await readBase64(file) } };
    }
    if (file.type === "image/gif") return null; // it would lose its animation
    const jpeg = await asJpeg(file);
    if (!jpeg || jpeg.size > MAX_IMAGE_BYTES) return null;
    return { name: file.name.replace(/\.[^.]*$/, "") + ".jpg", content: { type: "image", mimeType: "image/jpeg", data: await readBase64(jpeg) } };
  } catch {
    return null;
  }
}

/** The images among `files`, and the rest. */
export async function splitImages(files: File[]): Promise<{ images: PendingImage[]; others: File[] }> {
  const read = await Promise.all(files.map(readImage));
  return { images: read.filter((image) => image !== null), others: files.filter((_, index) => read[index] === null) };
}

/** An image as the file it goes as to a model that can't see. */
export function imageFile({ content, name }: PendingImage, index: number): File {
  const extension = content.mimeType.slice("image/".length);
  const bytes = Uint8Array.from(atob(content.data), (char) => char.charCodeAt(0));
  // Pasted screenshots are all called "image.png".
  const named = name && name !== "image.png" ? name : `图片-${index + 1}.${extension}`;
  return new File([bytes], named, { type: content.mimeType });
}
