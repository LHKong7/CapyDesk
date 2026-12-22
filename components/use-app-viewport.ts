"use client";

import { useEffect } from "react";

/** The `phone:` variant's condition (app/globals.css), for code that needs it. */
const PHONE_QUERY = "(width < 48rem) or ((pointer: coarse) and (height < 30rem) and (width < 64rem))";

/** An on-screen keyboard takes at least this much height; a browser's address bar takes less. */
const KEYBOARD_MIN_HEIGHT = 150;

/** The phone layout is showing. For event handlers and dialogs, not for server-rendered markup. */
export function isPhone(): boolean {
  return window.matchMedia(PHONE_QUERY).matches;
}

/** A phone's on-screen keyboard, not a narrow window on a computer: it covers half the screen, and has no Shift+Enter. */
export function hasPhoneKeyboard(): boolean {
  return isPhone() && window.matchMedia("(pointer: coarse)").matches;
}

/**
 * Keeps the app in the part of the screen an on-screen keyboard leaves free.
 * Android shrinks the page itself (`interactiveWidget` in app/layout.tsx), but
 * iOS only shrinks and scrolls the visual viewport, which would leave the
 * composer under the keyboard. While it is open, `<html>` has `data-keyboard`
 * (the `keyboard:` variant) and --app-height and --app-top say where the free
 * part is.
 */
export function useAppViewport(): void {
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const root = document.documentElement;
    const reset = () => {
      root.removeAttribute("data-keyboard");
      root.style.removeProperty("--app-height");
      root.style.removeProperty("--app-top");
    };
    let width = 0;
    let tallest = 0;
    const update = () => {
      // Zoomed in by pinching: the viewport is smaller, but not because of a keyboard.
      if (viewport.scale > 1.01) return;
      if (viewport.width !== width) {
        width = viewport.width;
        tallest = 0;
      }
      tallest = Math.max(tallest, viewport.height, window.innerHeight);
      const touch = window.matchMedia("(pointer: coarse)").matches;
      // Without a focused field it is something else, such as Android's split screen.
      const typing = document.activeElement?.matches("input, textarea, [contenteditable]");
      if (!touch || !typing || tallest - viewport.height < KEYBOARD_MIN_HEIGHT) return reset();
      root.setAttribute("data-keyboard", "");
      root.style.setProperty("--app-height", `${viewport.height}px`);
      root.style.setProperty("--app-top", `${viewport.offsetTop}px`);
    };
    update();
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    return () => {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
      reset();
    };
  }, []);
}
