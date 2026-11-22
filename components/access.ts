"use client";

/**
 * The browser's side of the access code (lib/auth/access.ts,
 * docs/remote-access.md): whether this server asks for one, signing out,
 * and back to the login page when the session has ended.
 */
import { useEffect, useState } from "react";

export interface AccessStatus {
  /** The server asks for an access code. */
  enabled: boolean;
  authenticated: boolean;
  expiresAt: number | null;
}

export async function fetchAccessStatus(): Promise<AccessStatus | null> {
  try {
    const response = await fetch("/api/auth/status", { cache: "no-store", credentials: "same-origin" });
    return response.ok ? ((await response.json()) as AccessStatus) : null;
  } catch {
    return null;
  }
}

/** The login page, coming back here afterwards. */
export function loginUrl(): string {
  const here = `${window.location.pathname}${window.location.search}`;
  return here === "/" ? "/login" : `/login?next=${encodeURIComponent(here)}`;
}

/**
 * After a connection failed: if the session has ended (expired, signed out
 * in another tab), go to the login page. Whether it did.
 */
export async function redirectIfSignedOut(): Promise<boolean> {
  const status = await fetchAccessStatus();
  if (!status?.enabled || status.authenticated) return false;
  window.location.replace(loginUrl());
  return true;
}

export async function signOut() {
  try {
    await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" });
  } finally {
    window.location.replace("/login");
  }
}

/** The server's access status, once fetched (null until then, or when it can't be read). */
export function useAccessStatus(): AccessStatus | null {
  const [status, setStatus] = useState<AccessStatus | null>(null);
  useEffect(() => {
    let cancelled = false;
    void fetchAccessStatus().then((value) => {
      if (!cancelled) setStatus(value);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return status;
}
