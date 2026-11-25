/**
 * Shared run reports: a report rendered once (lib/report/render.ts) and kept
 * as `<stateDir>/shares/<id>.html` until it expires, served read-only at
 * `/share/<id>` without signing in. The id is the secret (144 random bits);
 * the page has no scripts and may load nothing (Content-Security-Policy).
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";

import type { ShareInfo } from "./report-config";

export const SHARE_PREFIX = "/share/";
const SHARE_ID = /^[A-Za-z0-9_-]{24}$/;
const MAX_SHARES = 200;
const DAY_MS = 86_400_000;

interface Index {
  version: 1;
  shares: ShareInfo[];
}

export class ShareStore {
  private readonly dir: string;

  constructor(stateDir: string, private readonly now: () => number = Date.now) {
    this.dir = path.join(stateDir, "shares");
  }

  private indexFile() {
    return path.join(this.dir, "index.json");
  }

  private htmlFile(id: string) {
    return path.join(this.dir, `${id}.html`);
  }

  private read(): ShareInfo[] {
    try {
      const data = JSON.parse(fs.readFileSync(this.indexFile(), "utf8")) as Index;
      return Array.isArray(data?.shares) ? data.shares.filter((share) => SHARE_ID.test(share.id)) : [];
    } catch {
      return [];
    }
  }

  private write(shares: ShareInfo[]) {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const temporary = `${this.indexFile()}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify({ version: 1, shares } satisfies Index, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, this.indexFile());
  }

  /** The shares still valid; expired ones are deleted on the way. */
  list(): ShareInfo[] {
    const all = this.read();
    const now = this.now();
    const valid = all.filter((share) => share.expiresAt > now);
    if (valid.length !== all.length) {
      for (const share of all) if (share.expiresAt <= now) fs.rmSync(this.htmlFile(share.id), { force: true });
      this.write(valid);
    }
    return valid.sort((a, b) => b.createdAt - a.createdAt);
  }

  create(input: { html: string; title: string; agentName: string; days: number }): ShareInfo {
    const shares = this.list();
    if (shares.length >= MAX_SHARES) throw new Error(`最多保留 ${MAX_SHARES} 个分享链接，请先删除一些旧的。`);
    const id = randomBytes(18).toString("base64url");
    const createdAt = this.now();
    const share: ShareInfo = {
      id,
      title: input.title,
      agentName: input.agentName,
      createdAt,
      expiresAt: createdAt + Math.max(1, Math.min(input.days, 365)) * DAY_MS,
      size: Buffer.byteLength(input.html),
    };
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.htmlFile(id), input.html, { mode: 0o600 });
    this.write([share, ...shares]);
    return share;
  }

  delete(id: string) {
    if (!SHARE_ID.test(id)) throw new Error("分享链接无效。");
    fs.rmSync(this.htmlFile(id), { force: true });
    this.write(this.read().filter((share) => share.id !== id));
  }

  /** Serve `GET /share/<id>`; false for other paths. */
  handle(req: IncomingMessage, res: ServerResponse): boolean {
    const pathname = (req.url ?? "").split("?", 1)[0];
    if (!pathname.startsWith(SHARE_PREFIX)) return false;
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD" }).end();
      return true;
    }
    const id = pathname.slice(SHARE_PREFIX.length);
    const share = SHARE_ID.test(id) ? this.list().find((item) => item.id === id) : undefined;
    let html: Buffer | null = null;
    if (share) {
      try {
        html = fs.readFileSync(this.htmlFile(id));
      } catch {
        html = null;
      }
    }
    if (!html) {
      res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" })
        .end("<!doctype html><meta charset=utf-8><title>链接已失效</title><p style=\"font-family:sans-serif;padding:2rem\">这个分享链接不存在或已过期。</p>");
      return true;
    }
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": html.length,
      "Content-Security-Policy": "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      "Cross-Origin-Opener-Policy": "same-origin",
    });
    res.end(req.method === "HEAD" ? undefined : html);
    return true;
  }
}
