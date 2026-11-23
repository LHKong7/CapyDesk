"use client";

/**
 * The login page's form (app/login/page.tsx): the access code, sent to
 * POST /api/auth/login (lib/auth/access.ts). Made for phones first: one
 * large field and button, text at 16px (iOS doesn't zoom in), the keyboard's
 * "go" key submits, and password managers can keep the code. It works
 * before the page's JavaScript has loaded too: the form then posts itself
 * and the server redirects (with `?error=` when the code was wrong).
 */
import { Eye, EyeOff, Loader2, LockKeyhole } from "lucide-react";
import Image from "next/image";
import { useSearchParams } from "next/navigation";
import { useState, type FormEvent } from "react";

const ERRORS: Record<string, string> = {
  wrong: "访问码不正确。",
  locked: "尝试次数过多，请稍后再试。",
  https: "请通过 HTTPS 打开这个页面：访问码不能用明文 HTTP 发送。",
  origin: "请求来源不被允许。",
  invalid: "请求无效，请重试。",
};

/** The form with the URL's `next` and `error` (needs a Suspense boundary: it reads the search params). */
export function LoginForm() {
  const params = useSearchParams();
  return <LoginCard next={params.get("next") ?? "/"} initialError={ERRORS[params.get("error") ?? ""] ?? null} />;
}

/** The same form before the search params are known (the prerendered page). */
export function LoginFallback() {
  return <LoginCard next="/" initialError={null} />;
}

function LoginCard({ next, initialError }: { next: string; initialError: string | null }) {
  const [code, setCode] = useState("");
  const [visible, setVisible] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(initialError);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    if (!code.trim()) {
      setError("请输入访问码。");
      return;
    }
    setPending(true);
    setError(null);
    try {
      const response = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, next }),
        credentials: "same-origin",
        cache: "no-store",
      });
      const body = (await response.json().catch(() => ({}))) as { ok?: boolean; next?: string; error?: string };
      if (response.ok && body.ok) {
        // A full load: the app's WebSockets connect with the new session.
        window.location.replace(body.next ?? "/");
        return;
      }
      setError(body.error ?? `登录失败（${response.status}）。`);
      setCode("");
    } catch {
      setError("连不上服务器，请检查网络后重试。");
    }
    setPending(false);
  }

  return (
    <div className="rounded-2xl border border-white/10 bg-zinc-900/70 p-6 shadow-2xl shadow-black/40 sm:p-8">
      <div className="mb-6 flex flex-col items-center text-center">
        <Image
          src="/brand/capydesk-icon-flame.png"
          alt=""
          width={80}
          height={80}
          sizes="80px"
          preload
          className="mb-3 size-20 rounded-2xl ring-1 ring-white/10"
        />
        <h1 className="text-xl font-semibold tracking-tight text-zinc-50">CapyDesk</h1>
        <p className="mt-1 text-sm text-zinc-400">输入访问码，继续使用这台 CapyDesk</p>
      </div>

      <form method="post" action="/api/auth/login" onSubmit={submit} noValidate>
        <input type="hidden" name="next" value={next} />
        <label htmlFor="access-code" className="mb-2 flex items-center gap-1.5 text-sm font-medium text-zinc-300">
          <LockKeyhole className="size-4 text-zinc-500" aria-hidden />
          访问码
        </label>
        <div className="relative">
          <input
            id="access-code"
            name="code"
            type={visible ? "text" : "password"}
            value={code}
            onChange={(event) => setCode(event.target.value)}
            autoComplete="current-password"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="go"
            autoFocus
            required
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? "access-error" : undefined}
            className="h-12 w-full rounded-xl border border-white/10 bg-zinc-950 px-4 pr-12 text-base text-zinc-100 outline-none placeholder:text-zinc-600 focus:border-sky-500/60 focus:ring-2 focus:ring-sky-500/30"
            placeholder="访问码"
          />
          <button
            type="button"
            onClick={() => setVisible((value) => !value)}
            aria-label={visible ? "隐藏访问码" : "显示访问码"}
            aria-pressed={visible}
            className="absolute inset-y-0 right-0 flex w-12 items-center justify-center rounded-r-xl text-zinc-500 hover:text-zinc-200"
          >
            {visible ? <EyeOff className="size-5" /> : <Eye className="size-5" />}
          </button>
        </div>

        <p id="access-error" role="alert" aria-live="polite" className="mt-3 min-h-5 text-sm text-red-300">
          {error}
        </p>

        <button
          type="submit"
          disabled={pending}
          className="mt-2 inline-flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-sky-500 px-4 text-base font-medium text-zinc-950 transition hover:bg-sky-400 active:bg-sky-600 disabled:opacity-60"
        >
          {pending && <Loader2 className="size-5 animate-spin" aria-hidden />}
          {pending ? "正在登录…" : "登录"}
        </button>
      </form>

      <p className="mt-6 text-center text-xs leading-relaxed text-zinc-500">
        登录状态保存在这台设备上，过期后需要重新输入。
        <br />
        访问码由部署这台服务器的人设置。
      </p>
    </div>
  );
}
