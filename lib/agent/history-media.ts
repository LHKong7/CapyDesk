import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";

import { allowedOriginsFromEnv, isAllowedHost, isAllowedOrigin } from "../desktop/origin";
import type { AgentEvent, ChatMessage, ContentBlock, ToolRun } from "./protocol";

const PREFIX = "/agent-images/";
const TYPES = {
  "image/png": "png",
  "image/jpeg": "jpeg",
  "image/gif": "gif",
  "image/webp": "webp",
} as const;
const IMAGE_ID = /^[a-f0-9]{64}\.(png|jpeg|gif|webp)$/;

type ImageBlock = Extract<ContentBlock, { type: "image" }> & { url?: string };

/** Store UI images outside transcript JSON; the session's original messages stay intact. */
export class HistoryMedia {
  private readonly directory: string;

  constructor(stateDir: string) {
    this.directory = path.join(stateDir, "history-images");
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(this.directory).isDirectory()) throw new Error("Invalid history image directory.");
    fs.chmodSync(this.directory, 0o700);
  }

  private projectImage(image: ImageBlock): ImageBlock {
    if (!image.data) {
      // Only our own immutable image URLs are valid in a projected transcript.
      if (image.url && (!image.url.startsWith(PREFIX) || !IMAGE_ID.test(image.url.slice(PREFIX.length)))) {
        throw new Error("Invalid history image URL.");
      }
      return image;
    }
    const extension = TYPES[image.mimeType as keyof typeof TYPES];
    if (!extension) throw new Error("Unsupported history image type.");
    // Buffer.from alone silently discards malformed characters. Validate with
    // flat scans rather than a repeated-group regex, even for large images.
    const padding = image.data.indexOf("=");
    if (image.data.length % 4 === 1 || /[^A-Za-z0-9+/=]/.test(image.data)
      || (padding !== -1 && (image.data.length % 4 !== 0 || !/^={1,2}$/.test(image.data.slice(padding))))) {
      throw new Error("Invalid history image data.");
    }
    const bytes = Buffer.from(image.data, "base64");
    const id = `${createHash("sha256").update(bytes).digest("hex")}.${extension}`;
    const file = path.join(this.directory, id);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile()) throw new Error("Invalid history image file.");
      if ((stat.mode & 0o777) !== 0o600) fs.chmodSync(file, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const temporary = path.join(this.directory, `.${randomUUID()}.tmp`);
      try {
        fs.writeFileSync(temporary, bytes, { flag: "wx", mode: 0o600 });
        fs.chmodSync(temporary, 0o600);
        fs.renameSync(temporary, file);
      } finally {
        fs.rmSync(temporary, { force: true });
      }
    }
    return { ...image, data: "", url: `${PREFIX}${id}` };
  }

  private projectContent(content: ContentBlock[]): ContentBlock[] {
    return content.map((block) => block.type === "image" ? this.projectImage(block) : block);
  }

  projectMessage(message: ChatMessage): ChatMessage {
    return Array.isArray(message.content)
      ? { ...message, content: this.projectContent(message.content) }
      : message;
  }

  private projectResult(result: ToolRun["result"]): ToolRun["result"] {
    return result?.content ? { ...result, content: this.projectContent(result.content) } : result;
  }

  /** Call after toUiEvent: unused batch events must not reach the browser. */
  projectEvent(event: AgentEvent): AgentEvent {
    switch (event.type) {
      case "message_start":
      case "message_end":
        return { ...event, message: this.projectMessage(event.message) };
      case "tool_execution_update":
        return { ...event, partialResult: this.projectResult(event.partialResult) };
      case "tool_execution_end":
        return { ...event, result: this.projectResult(event.result) };
      default:
        return event;
    }
  }

  handle(req: IncomingMessage, res: ServerResponse): boolean {
    const pathname = (req.url ?? "").split("?", 1)[0];
    if (!pathname.startsWith(PREFIX)) return false;
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");

    const site = req.headers["sec-fetch-site"];
    const host = req.headers.host;
    const allowedOrigins = allowedOriginsFromEnv();
    let sameOrigin = isAllowedHost(host, allowedOrigins)
      && (site === undefined || site === "same-origin" || site === "none")
      && isAllowedOrigin(req.headers.origin, host, allowedOrigins);
    // Configured extra origins may control the app, but image bytes remain
    // same-origin. Referer also protects browsers without Fetch Metadata.
    for (const source of [req.headers.origin, req.headers.referer]) {
      if (!source) continue;
      try { sameOrigin &&= new URL(source).host === host; }
      catch { sameOrigin = false; }
    }
    if (!sameOrigin) {
      res.writeHead(403).end();
      return true;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.setHeader("Allow", "GET, HEAD");
      res.writeHead(405).end();
      return true;
    }
    const id = pathname.slice(PREFIX.length);
    const match = IMAGE_ID.exec(id);
    if (!match) {
      res.writeHead(404).end();
      return true;
    }
    let fd: number | undefined;
    let size: number;
    try {
      fd = fs.openSync(path.join(this.directory, id), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) { fs.closeSync(fd); res.writeHead(404).end(); return true; }
      size = stat.size;
    } catch {
      if (fd !== undefined) fs.closeSync(fd);
      res.writeHead(404).end();
      return true;
    }
    res.setHeader("Content-Type", `image/${match[1]}`);
    res.setHeader("Content-Length", size);
    res.statusCode = 200;
    if (req.method === "HEAD") {
      fs.closeSync(fd);
      res.end();
      return true;
    }
    const stream = fs.createReadStream("", { fd, autoClose: true });
    const closeStream = () => stream.destroy();
    res.once("close", closeStream);
    stream.once("close", () => res.off("close", closeStream));
    stream.once("error", () => res.destroy());
    stream.pipe(res);
    return true;
  }
}
