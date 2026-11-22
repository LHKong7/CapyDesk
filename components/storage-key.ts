/**
 * Browser storage keys: `capydesk:<name>`. The project used to be called
 * anywhere; a value saved under `anywhere:<name>` moves to the new key the
 * first time the key is asked for in this browser.
 */
export function storageKey(name: string): string {
  const key = `capydesk:${name}`;
  if (typeof window === "undefined") return key;
  try {
    const legacy = `anywhere:${name}`;
    const saved = window.localStorage.getItem(legacy);
    if (saved !== null) {
      if (window.localStorage.getItem(key) === null) window.localStorage.setItem(key, saved);
      window.localStorage.removeItem(legacy);
    }
  } catch {
    // Storage unavailable (private mode, blocked): nothing to move.
  }
  return key;
}
