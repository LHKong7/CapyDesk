"use client";

import type RFB from "@novnc/novnc";
import { useEffect, useEffectEvent, useImperativeHandle, useRef, useState, type Ref, type RefObject } from "react";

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
  /** Type text on the desktop's keyboard, for devices without one. */
  typeText(text: string): void;
  pressKey(key: VncKey): void;
  focus(): void;
}

/** X11 keysyms of the keys offered next to the text field (X11/keysymdef.h). */
const KEYSYMS = {
  Escape: 0xff1b,
  Tab: 0xff09,
  Backspace: 0xff08,
  Enter: 0xff0d,
  ArrowLeft: 0xff51,
  ArrowUp: 0xff52,
  ArrowRight: 0xff53,
  ArrowDown: 0xff54,
} as const;
export type VncKey = keyof typeof KEYSYMS;

/** The keysym of a character: Latin-1 is its own, the rest of Unicode is offset. */
function keysymOf(char: string): number {
  if (char === "\n") return KEYSYMS.Enter;
  if (char === "\t") return KEYSYMS.Tab;
  const code = char.codePointAt(0)!;
  return code <= 0xff ? code : 0x01000000 + code;
}

/** Fit the desktop to the pane, or show it 1:1: with scrollbars, or by touch by dragging it (a tap still clicks). */
function applyScale(rfb: RFB, scale: "fit" | "actual") {
  const drag = scale === "actual" && window.matchMedia("(pointer: coarse)").matches;
  rfb.scaleViewport = scale === "fit";
  rfb.clipViewport = drag;
  rfb.dragViewport = drag;
}

interface VncViewerProps {
  /** Path of the WebSocket proxy on this host, e.g. "/websockify". */
  path: string;
  /** Change this value to force a fresh connection. */
  connectKey: number;
  /** "fit" scales the desktop to the window; "actual" shows it 1:1. */
  scale: "fit" | "actual";
  viewOnly: boolean;
  ref?: Ref<VncViewerHandle>;
  onStateChange(state: ViewerState): void;
  onClipboard?(text: string): void;
}

/** How long the desktop may stay out of sight before the connection closes (it opens again when it is shown). */
const HIDDEN_DISCONNECT_MS = 60_000;

/**
 * False once the desktop has been out of sight for HIDDEN_DISCONNECT_MS (a
 * background tab, a minimized window, another view on a phone), and before
 * it is first shown: nobody sees it, so neither x11vnc nor the browser need
 * to keep encoding and decoding its frames, nor a phone to download them.
 */
function useInSight(container: RefObject<HTMLElement | null>): boolean {
  const [inSight, setInSight] = useState(false);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let shown = false;
    const update = () => {
      clearTimeout(timer);
      if (shown && document.visibilityState !== "hidden") setInSight(true);
      else timer = setTimeout(() => setInSight(false), HIDDEN_DISCONNECT_MS);
    };
    const observer = new IntersectionObserver((entries) => {
      shown = entries.at(-1)!.isIntersecting;
      update();
    });
    observer.observe(container.current!);
    document.addEventListener("visibilitychange", update);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
      document.removeEventListener("visibilitychange", update);
    };
  }, [container]);
  return inSight;
}

/**
 * Renders a VNC session into a canvas using noVNC. The RFB client is created
 * on mount (noVNC is browser-only, so it is imported lazily) and torn down on
 * unmount or when `connectKey` changes; while the desktop is out of sight for
 * long, it is closed, and a new one connects when it is shown again.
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
  const inSight = useInSight(containerRef);

  const emitState = useEffectEvent((state: ViewerState) => onStateChange(state));
  const emitClipboard = useEffectEvent((text: string) => onClipboard?.(text));
  const initialSettings = useEffectEvent(() => ({ scale, viewOnly }));

  useImperativeHandle(
    ref,
    () => ({
      sendCtrlAltDel: () => rfbRef.current?.sendCtrlAltDel(),
      sendPassword: (password) => rfbRef.current?.sendCredentials({ password }),
      pasteText: (text) => rfbRef.current?.clipboardPasteFrom(text),
      typeText: (text) => {
        for (const char of text) rfbRef.current?.sendKey(keysymOf(char), null);
      },
      pressKey: (key) => rfbRef.current?.sendKey(KEYSYMS[key], key),
      focus: () => rfbRef.current?.focus({ preventScroll: true }),
    }),
    [],
  );

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !inSight) return;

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
        applyScale(rfb, settings.scale);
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
  }, [path, connectKey, inSight]);

  // Apply display settings to the live connection without reconnecting.
  useEffect(() => {
    if (rfbRef.current) applyScale(rfbRef.current, scale);
  }, [scale]);
  useEffect(() => {
    if (rfbRef.current) rfbRef.current.viewOnly = viewOnly;
  }, [viewOnly]);

  return <div ref={containerRef} className="absolute inset-0 overflow-hidden" />;
}
