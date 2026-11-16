/**
 * Browsers attach an Origin header to WebSocket handshakes. Rejecting foreign
 * origins prevents any website you visit from silently opening a connection
 * to your desktop (cross-site WebSocket hijacking).
 */
export function isAllowedOrigin(
  origin: string | undefined,
  host: string | undefined,
  allowedOrigins: string[] = [],
): boolean {
  if (!origin) return true; // Non-browser clients don't send Origin.
  try {
    const url = new URL(origin);
    if (host && url.host === host) return true;
    return allowedOrigins.some((allowed) => allowed.replace(/\/$/, "") === url.origin);
  } catch {
    return false;
  }
}

/** Extra allowed origins from ANYWHERE_ALLOWED_ORIGINS (comma separated). */
export function allowedOriginsFromEnv(): string[] {
  return (process.env.ANYWHERE_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
}
