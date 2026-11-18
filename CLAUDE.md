# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

@AGENTS.md

AGENTS.md (imported above) holds the Next.js 16 warning and the rules about which changes need a manual server restart. Everything below adds to it.

## What this is

A Next.js app plus a custom Node server that runs the pi coding agent (`@earendil-works/pi-coding-agent`, pinned 1.5.x) against a headless Ubuntu desktop (Xvfb + Xfce + x11vnc). The browser shows a chat next to a live noVNC view of that desktop. Design notes, in Chinese: `docs/agent-design.md`.

## Commands

```bash
npm run dev            # custom server via tsx (NOT `next dev`); UI on http://127.0.0.1:3000
npm run lint
npm run typecheck
npm run build          # or build:low-memory (separate tsc pass, then a 1-worker Next build)
```

Tests use `node:test` run through tsx (no Jest/Vitest). They live in `scripts/test-*.ts` and `lib/agent/*.test.ts`:

```bash
npm run test:providers   # provider catalog, custom endpoints, client message validation
npm run test:memory      # transcript bounds, UI event projection, message batcher
npm run test:history     # session-file paging, media store, bridge refresh races
npm run test:agents      # agent profiles: per-agent paths, pi arguments, settings files, desktop ids
node --import tsx --test scripts/test-history-store.ts                          # one file
node --import tsx --test --test-name-pattern "cursor" scripts/test-history-store.ts  # one test
```

A new test file only runs in CI-style checks if it matches a script: `test:history` globs `scripts/test-history-*.ts` and `test:agents` globs `scripts/test-agent-*.ts`, while `test:memory` and `test:providers` list their files explicitly in `package.json`.

The README asks for `lint`, `test:providers`, `test:memory`, `test:history` and `test:agents` before a deployment.

Desktop and agent, end to end (Ubuntu only: needs `xvfb`, `x11vnc`, `tmux`, `xdotool`, `imagemagick` from `scripts/install-ubuntu-deps.sh`; on macOS only lint, typecheck, unit tests and build work):

```bash
npm run desktop -- start|stop|restart|status|logs [xvfb|session|vnc]|doctor
npm run mock:llm -- --install   # scripted OpenAI-compatible model on :4010, no API key needed
```

With the mock selected in the chat, the prompt `演示` runs a tour of every tool, and `PLAN: [{"tool":"bash","args":{"command":"ls"}}, {"say":"done"}]` replays exact steps.

## Architecture

### Three process tiers

1. **`server.ts`**: one Node process. Next.js serves the UI and `app/api/desktop/route.ts`. The server itself handles WebSocket upgrades for `/agent` (`lib/agent/agent-ws.ts`) and `/websockify` (`lib/desktop/vnc-proxy.ts`), and serves screenshots from `/agent-images/` (`lib/agent/history-media.ts`) before Next sees the request.
2. **The pi child process**, owned by one `AgentBridge` (`lib/agent/bridge.ts`) that every browser tab shares. It is spawned as `pi --mode rpc -e agent/extension.ts --no-approve` and spoken to over JSONL (`lib/agent/pi-process.ts`). The bridge passes `DISPLAY`, `PI_CODING_AGENT_DIR`, `ANYWHERE_AGENT_SETTINGS` and `ANYWHERE_STATE_DIR` in its environment, and starts the desktop first if it is not running.
3. **Desktop processes** (Xvfb, session, x11vnc), started detached by `lib/desktop/manager.ts` with pids in `.anywhere/desktop.json`. They outlive server restarts; the CLI and the web API control the same desktop through that file.

### Chat event pipeline

pi event → `bridge.onPiEvent` → `toUiEvent` (`ui-event.ts`, shrinks pi's events and drops the repeated payloads in `turn_end`/`agent_end`) → `HistoryMedia.projectEvent` (swaps base64 images for `/agent-images/<sha256>.<ext>` URLs) → `applyEvent` on the server's transcript, then broadcast → browser `components/use-agent.ts` → `message-batcher.ts` (reduces each message at once, publishes only the latest state per frame) → the same `applyEvent`.

- `lib/agent/transcript.ts` is a pure reducer that the server and browser both run. Changes to it affect both sides. It enforces a soft bound (`LIVE_MESSAGE_LIMIT` 40 messages / 1 MiB) and never splits a tool-call group or active message.
- `lib/agent/protocol.ts` defines `ClientMessage`/`ServerMessage`. Each client message is shape-checked in `parseClientMessage` (`agent-ws.ts`) before it reaches the bridge, so a new message type needs both.
- Server messages are `snapshot` (full state, sent on connect and after refreshes), `meta` (partial `AgentMeta` patch) and `event` (one transcript event), plus `history_page`/`history_error`.

### Approvals across the process boundary

`agent/approval.ts` runs inside pi. It rereads the mode from `ANYWHERE_AGENT_SETTINGS` (`.anywhere/agent.json`) on every tool call, so a UI change applies to the very next call. `READ_ONLY` tools skip review; in `agent` mode only `SELF_REVIEWED` tools get a reviewer-model call. To ask the user, it calls `ctx.ui.select` with a title of `APPROVAL_TITLE_PREFIX` + JSON. pi forwards that as an `extension_ui_request`, and `bridge.onUIRequest` recognizes the prefix and turns it into an approval card. Each decision is appended to the session as a custom entry of type `REVIEW_ENTRY_TYPE`, which the bridge and `history-store.ts` read back to draw badges. The shared constants live in the dependency-free `lib/agent/approval-shared.ts`.

### History

Conversations are pi session files: append-only JSONL trees under `.anywhere/pi/sessions`. `lib/agent/history-store.ts` reads them backwards in bounded pages, following the active branch, with HMAC-signed cursors tied to the file's identity (the `epoch`). It parses pi 1.5.2's on-disk format directly, as does `ui-event.ts` for RPC events, so a pi upgrade needs both re-checked. `history-controller.ts` is the browser's navigation state for older pages, kept apart from the live transcript. After a run settles, the bridge reloads the latest page from disk (`refreshSettledHistory`) and uses `eventRevision` to avoid overwriting live deltas that arrived in the meantime.

### Agent profiles (multi-agent groundwork)

Multiple user-defined agents are being added in phases (design: `docs/custom-agents-design.md`). `lib/agent/profile.ts` is the single source for one agent's file locations (`agentPaths`) and its pi command line (`buildPiArgs`); both the bridge and the extension import it. `AgentBridge` takes an optional `profile` and defaults to the agent `main`. `main` must keep the original locations (`agent.json`, `pi/sessions`, `agent-terminal/`, tmux socket `anywhere-agent`, `desktop.json`) and the exact original pi arguments; `scripts/test-agent-profile.ts` pins this. Other agents live under `agents/<id>/`. The extension learns which agent it is from `ANYWHERE_AGENT_ID`. Desktops other than `main` are rejected until the desktop pool exists (`isKnownDesktop` in `lib/desktop/config.ts`).

### Desktop tools

- `agent/terminal.ts`: pi's bash tool with a different backend. Commands run in a tmux session (socket `anywhere-agent`) shown as the "Agent Terminal" window, with jobs handed to `agent/terminal-runner.sh` through files and a FIFO.
- `agent/tools.ts` + `agent/desktop.ts`: screenshot, click, type and the other GUI tools, via xdotool and ImageMagick. Screenshots are scaled to fit 1280×800 (`lib/agent/coords.ts`); the model gives coordinates in screenshot pixels, which are mapped back to the desktop.
- The desktop system prompt is injected in `agent/extension.ts` (`before_agent_start`).

### Security boundary

`lib/desktop/origin.ts` checks `Origin` and `Host` (against CSWSH and DNS rebinding) on `/agent`, `/websockify`, `POST /api/desktop` and `/agent-images/`. A new endpoint needs the same check. API keys are write-only from the browser (`lib/agent/settings.ts` writes `.anywhere/pi/auth.json` with mode 600), and keys starting with `!` are rejected because pi would run them as a command. The web API accepts only known session names; arbitrary session commands are CLI-only.

## Conventions

- Runtime state goes in `ANYWHERE_STATE_DIR` (default `./.anywhere/`, gitignored): `desktop.json`, `logs/`, `agent.json`, `pi/` (`auth.json`, `models.json`, `sessions/`), `history-images/`, `agent-terminal/`, and per-agent `agents/<id>/` (`agent.json`, `instructions.md`, `sessions/`, `agent-terminal/`).
- UI text and messages sent to the agent for the user (e.g. the hand-back prompt in `bridge.ts`) are in Chinese. The model's system prompts (desktop guide, reviewer) are in English.
- `app/` and `components/` import with the `@/` alias. `lib/` and `agent/` use relative imports, and `agent/` must not pull in anything Next- or React-specific.
- `next.config.ts` and `scripts/build-low-memory.mjs` coordinate through `ANYWHERE_LOW_MEMORY_BUILD` / `ANYWHERE_BUILD_TYPECHECKED`. Only the runner sets them; do not set them yourself.
