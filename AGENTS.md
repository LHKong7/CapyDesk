<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Project notes

- `server.ts` is a custom Next.js server (run with `tsx` in development; `npm start` runs its bundle `build/server.mjs`, written by `npm run build`); it adds the `/websockify` WebSocket→VNC bridge. Restart it manually after changing `server.ts` or `lib/desktop/vnc-proxy.ts`.
- Desktop processes (Xvfb, session, x11vnc) are managed by `lib/desktop/manager.ts`, shared by the CLI (`cli/capydesk.ts`) and `app/api/desktop/route.ts`. State lives in `.capydesk/` so both see the same desktop.
- The chat agents run on CapySpark (`capyspark/`, design in `docs/agent-runtime-design.md`): one `capyspark/worker.ts` process per agent, started by `lib/agent/bridge.ts`, and one model gateway (`capyspark/gateway.ts`) that uses pi's `ModelRuntime` (`@earendil-works/pi-coding-agent`, kept as a library; the pi agent itself was removed). Files under `capyspark/` run in those processes, not in Next.js: keep them free of Next/React imports (shared code goes in dependency-free `lib/agent/*` modules such as `coords.ts`, `tool-meta.ts`, `approval-shared.ts`, `profile.ts`, `capyspark-protocol.ts`). pi's docs, which CapySpark follows, are in `node_modules/@earendil-works/pi-coding-agent/docs/`.
- Restart the server after changing `capyspark/*`, `lib/agent/bridge.ts` or `lib/agent/model-gateway.ts`; Next's HMR does not reload them (in development, a restarted agent alone picks up changes to `capyspark/worker.ts` and what it imports).
- In development, an edit of `app/globals.css` can show up one edit late, or not at all after a restart (`@tailwindcss/turbopack` compiles the old text and records the new time): stop the server, delete `.next/dev/cache` and start it again.
- Checks: `npm run lint`, `npm run typecheck`, `npm run build`. End-to-end needs the Ubuntu packages from `scripts/install-ubuntu-deps.sh`. Without an API key, point the agents at a local OpenAI-compatible mock via `.capydesk/capyspark/models.json` (`npm run mock:llm -- --install`; format in pi's `docs/models-configuration.md`).
