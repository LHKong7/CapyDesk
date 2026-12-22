import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";

import "./globals.css";

export const metadata: Metadata = {
  title: "CapyDesk",
  description: "A headless Ubuntu desktop, rendered on the CPU and streamed to your browser.",
};

export const viewport: Viewport = {
  themeColor: "#09090b",
  // Reach under a phone's notch and home indicator; the layout keeps clear of them (env(safe-area-inset-*)).
  viewportFit: "cover",
  // Android: the keyboard shrinks the page. iOS ignores this (components/use-app-viewport.ts).
  interactiveWidget: "resizes-content",
};

export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="zh-CN" className="h-full antialiased">
      <body className="h-full overflow-hidden">{children}</body>
    </html>
  );
}
