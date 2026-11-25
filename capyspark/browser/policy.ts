/**
 * Where an agent may point its browser (browser_navigate): http, https and
 * about:blank. Local files, browser-internal pages, extensions, DevTools,
 * view-source:, javascript: and data: URLs are refused, and so is
 * CapyDesk's own web UI on this machine (an agent must not answer its own
 * approval cards). Pages the agent opens can still link anywhere Chrome
 * itself allows; web pages can't open file: or chrome: URLs.
 */

export type UrlVerdict = { ok: true; url: string } | { ok: false; reason: string };

const LOOPBACK = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\]|0\.0\.0\.0|\[::\])$/i;

/** CapyDesk's own port (the server's PORT, inherited by CapySpark), or null. */
export function capyDeskPort(env: Record<string, string | undefined> = process.env): number | null {
  const port = Number(env.PORT ?? 3000);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

/**
 * Check (and complete) a URL the model wants to open. A bare host such as
 * "example.com/docs" gets https://; "localhost:5173" gets http://.
 */
export function checkUrl(raw: string, options: { capyDeskPort?: number | null } = {}): UrlVerdict {
  const text = raw.trim();
  if (!text) return { ok: false, reason: "No URL given." };
  if (text === "about:blank") return { ok: true, url: text };
  let url: URL;
  try {
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(text)?.[1]?.toLowerCase();
    // "localhost:3000" parses as scheme "localhost"; only a known scheme counts as one.
    const known = scheme && (text.slice(scheme.length + 1).startsWith("//") || ["about", "data", "javascript", "file", "view-source", "chrome", "blob", "mailto", "tel"].includes(scheme));
    if (known) url = new URL(text);
    else {
      const local = /^(localhost|127\.|\[::1\]|0\.0\.0\.0)/i.test(text);
      url = new URL(`${local ? "http" : "https"}://${text}`);
    }
  } catch {
    return { ok: false, reason: `"${text}" is not a valid URL.` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, reason: `${url.protocol} URLs can't be opened in the browser tools; only http, https and about:blank are allowed.${url.protocol === "file:" ? " Read local files with the file tools instead." : ""}` };
  }
  if (url.username || url.password) return { ok: false, reason: "URLs with a user name or password in them are not allowed." };
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  if (options.capyDeskPort && port === options.capyDeskPort && LOOPBACK.test(url.hostname)) {
    return { ok: false, reason: "That is CapyDesk's own web interface, which agents may not use." };
  }
  return { ok: true, url: url.href };
}
