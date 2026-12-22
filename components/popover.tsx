"use client";

import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { isPhone } from "./use-app-viewport";

/**
 * A menu or panel opened by a button: under it (place it with `className`,
 * from a `relative` parent), or on phones a sheet at the bottom of the screen
 * with `title` above it. Escape closes it, and so does a press outside of the
 * element it is in (which holds the button too, so that can toggle it).
 */
export function Popover({ id, role, title, onClose, className = "", children }: {
  id?: string;
  role?: "menu";
  title: string;
  onClose: () => void;
  /** Position, width and padding under the button; prefix what is only for that with `wide:`. */
  className?: string;
  children: ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  // Popovers only appear after a press, never in server-rendered markup. In a header with a
  // backdrop filter, or a container-query pane, `fixed` would not mean the screen: a sheet goes into <body>.
  const [phone] = useState(isPhone);
  const close = useEffectEvent(onClose);
  useEffect(() => {
    const onPress = (event: PointerEvent) => {
      if (!root.current?.parentElement?.contains(event.target as Node)) close();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    document.addEventListener("pointerdown", onPress);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPress);
      document.removeEventListener("keydown", onKey);
    };
  }, []);

  const content = (
    <div
      ref={root}
      className="wide:contents phone:fixed phone:inset-x-0 phone:top-(--app-top) phone:z-50 phone:flex phone:h-(--app-height) phone:items-end phone:bg-black/60"
      onClick={(event) => event.target === event.currentTarget && onClose()}
    >
      <div
        id={id}
        role={role}
        aria-label={title}
        className={`overflow-y-auto overscroll-contain border-white/10 bg-zinc-900 text-zinc-100 shadow-2xl wide:absolute wide:top-full wide:z-30 wide:mt-2 wide:max-h-[calc(100dvh-5rem)] wide:rounded-lg wide:border ${sheetClass} phone:max-h-[88%] ${className}`}
      >
        <div aria-hidden className="px-1 pb-2 pt-1 text-sm font-medium text-zinc-400 wide:hidden">{title}</div>
        {children}
      </div>
    </div>
  );
  return phone ? createPortal(content, document.body) : content;
}

/** A sheet on phones: full width at the bottom of its (flex) backdrop, clear of the home indicator, sliding in. */
export const sheetClass = "phone:w-full phone:rounded-t-2xl phone:border-t phone:px-4 phone:pt-3 phone:pb-[max(1rem,env(safe-area-inset-bottom))] phone:transition-[translate] phone:duration-200 phone:starting:translate-y-full motion-reduce:transition-none";
