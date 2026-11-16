<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Project notes

- `server.ts` is a custom Next.js server (run with `tsx`); it adds the `/websockify` WebSocket→VNC bridge. Restart it manually after changing `server.ts` or `lib/desktop/vnc-proxy.ts`.
- Desktop processes (Xvfb, session, x11vnc) are managed by `lib/desktop/manager.ts`, shared by the CLI (`cli/anywhere.ts`) and `app/api/desktop/route.ts`. State lives in `.anywhere/` so both see the same desktop.
- Checks: `npm run lint`, `npm run typecheck`, `npm run build`. End-to-end needs the Ubuntu packages from `scripts/install-ubuntu-deps.sh`.
