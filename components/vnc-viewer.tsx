"use client";

import type RFB from "@novnc/novnc";
import { useEffect, useEffectEvent, useImperativeHandle, useRef, useState, type Ref } from "react";

export type ViewerState =
  | { kind: "connecting" }
  | { kind: "connected" }
  | { kind: "credentials" }
  /** `retryable` is true when the connection dropped unexpectedly. */
  | { kind: "disconnected"; reason?: string; retryable?: boolean };

export interface VncViewerHandle {
  sendCtrlAltDel(): void;
  sendPassword(password: string): void;
  pasteText(text: string): void;
  focus(): void;
}

interface VncViewerProps {
  /** Path of the WebSocket proxy on this host, e.g. "/websockify". */
  path: string;
  /** Change this value to force a fresh connection. */
  connectKey: number;
  /** "fit" scales the desktop to the window; "actual" shows it 1:1 with scrollbars. */
  scale: "fit" | "actual";
  viewOnly: boolean;
  ref?: Ref<VncViewerHandle>;
  onStateChange(state: ViewerState): void;
  onClipboard?(text: string): void;
}

/** How long the page may stay hidden before the connection closes (it opens again when the page is shown). */
const HIDDEN_DISCONNECT_MS = 60_000;

/**
 * True once the page has been hidden (a background tab, a minimized window)
 * for HIDDEN_DISCONNECT_MS: nobody sees the desktop, so neither x11vnc nor
 * the browser need to keep encoding and decoding its frames.
 */
function useLongHidden(): boolean {
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const update = () => {
      clearTimeout(timer);
      if (document.visibilityState === "hidden") timer = setTimeout(() => setHidden(true), HIDDEN_DISCONNECT_MS);
      else setHidden(false);
    };
    update();
    document.addEventListener("visibilitychange", update);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  return hidden;
}

/**
 * Renders a VNC session into a canvas using noVNC. The RFB client is created
 * on mount (noVNC is browser-only, so it is imported lazily) and torn down on
 * unmount or when `connectKey` changes; while the page is hidden for long,
 * it is closed, and a new one connects when the page is shown again.
 */
export function VncViewer({
  path,
  connectKey,
  scale,
  viewOnly,
  ref,
  onStateChange,
  onClipboard,
}: VncViewerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const rfbRef = useRef<RFB | null>(null);
  const paused = useLongHidden();

  const emitState = useEffectEvent((state: ViewerState) => onStateChange(state));
  const emitClipboard = useEffectEvent((text: string) => onClipboard?.(text));
  const initialSettings = useEffectEvent(() => ({ scale, viewOnly }));

  useImperativeHandle(
    ref,
    () => ({
      sendCtrlAltDel: () => rfbRef.current?.sendCtrlAltDel(),
      sendPassword: (password) => rfbRef.current?.sendCredentials({ password }),
      pasteText: (text) => rfbRef.current?.clipboardPasteFrom(text),
      focus: () => rfbRef.current?.focus({ preventScroll: true }),
    }),
    [],
  );

  useEffect(() => {
    const container = containerRef.current;
    if (!container || paused) return;

    let cancelled = false;
    let rfb: RFB | null = null;
    emitState({ kind: "connecting" });

    import("@novnc/novnc")
      .then(({ default: RFBClient }) => {
        if (cancelled) return;
        const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
        rfb = new RFBClient(container, `${protocol}//${window.location.host}${path}`, {
          shared: true,
        });
        rfbRef.current = rfb;

        const settings = initialSettings();
        rfb.scaleViewport = settings.scale === "fit";
        rfb.clipViewport = false;
        rfb.viewOnly = settings.viewOnly;
        rfb.background = "transparent";
        rfb.qualityLevel = 6;
        rfb.compressionLevel = 2;

        rfb.addEventListener("connect", () => {
          if (cancelled) return;
          emitState({ kind: "connected" });
          rfb?.focus({ preventScroll: true });
        });
        // noVNC fires `securityfailure` and then `disconnect`; keep the more
        // useful auth error instead of a generic "connection lost".
        let securityFailure: string | null = null;
        rfb.addEventListener("disconnect", (event) => {
          if (cancelled) return;
          rfbRef.current = null;
          if (securityFailure) {
            emitState({ kind: "disconnected", reason: securityFailure });
          } else if (event.detail.clean) {
            emitState({ kind: "disconnected" });
          } else {
            emitState({
              kind: "disconnected",
              reason: "The connection to the desktop was lost.",
              retryable: true,
            });
          }
        });
        rfb.addEventListener("credentialsrequired", () => {
          if (!cancelled) emitState({ kind: "credentials" });
        });
        rfb.addEventListener("securityfailure", (event) => {
          securityFailure = event.detail.reason || "Authentication failed. Check the password.";
        });
        rfb.addEventListener("clipboard", (event) => emitClipboard(event.detail.text));
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          emitState({
            kind: "disconnected",
            reason: `Failed to load the VNC client: ${err instanceof Error ? err.message : err}`,
          });
        }
      });

    return () => {
      cancelled = true;
      rfbRef.current = null;
      rfb?.disconnect();
    };
  }, [path, connectKey, paused]);

  // Apply display settings to the live connection without reconnecting.
  useEffect(() => {
    if (rfbRef.current) rfbRef.current.scaleViewport = scale === "fit";
  }, [scale]);
  useEffect(() => {
    if (rfbRef.current) rfbRef.current.viewOnly = viewOnly;
  }, [viewOnly]);

  return <div ref={containerRef} className="absolute inset-0 overflow-hidden" />;
}
