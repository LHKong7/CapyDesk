import type { Metadata } from "next";
import { Suspense } from "react";

import { LoginFallback, LoginForm } from "@/components/login-form";

export const metadata: Metadata = {
  title: "登录 · CapyDesk",
  robots: { index: false, follow: false },
};

/**
 * The access code's login page (docs/remote-access.md). The server sends
 * every request without a session here (lib/auth/access.ts) and a signed-in
 * visit on to the app. The page scrolls on its own (the app's body doesn't),
 * so a phone's keyboard never hides the button.
 */
export default function LoginPage() {
  return (
    <main className="flex h-dvh flex-col overflow-y-auto bg-zinc-950 bg-[radial-gradient(ellipse_at_top,rgba(14,165,233,0.12),transparent_60%)]">
      <div className="m-auto w-full max-w-sm px-4 py-8 sm:px-0">
        <Suspense fallback={<LoginFallback />}>
          <LoginForm />
        </Suspense>
      </div>
    </main>
  );
}
