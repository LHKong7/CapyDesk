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

`node --import tsx scripts/verify-pi-team.ts` checks the pi behaviors the Agent Team design relies on (extension commands over RPC, `sendMessage` delivery, `get_last_assistant_text`, the `tool_call` hook, bubblewrap) against the installed pi with a scripted in-process model; re-run it after upgrading pi.

A new test file only runs in CI-style checks if it matches a script: `test:history` globs `scripts/test-history-*.ts` and `test:agents` globs `scripts/test-agent-*.ts`, while `test:memory` and `test:providers` list their files explicitly in `package.json`.

The README asks for `lint`, `test:providers`, `test:memory`, `test:history` and `test:agents` before a deployment.

Desktop and agent, end to end (Ubuntu only: needs `xvfb`, `x11vnc`, `tmux`, `xdotool`, `imagemagick` (and `bubblewrap` for the workspace sandbox) from `scripts/install-ubuntu-deps.sh`; on macOS only lint, typecheck, unit tests and build work):

```bash
npm run desktop -- start|stop|restart|status|logs [xvfb|session|vnc]|doctor
npm run mock:llm -- --install   # scripted OpenAI-compatible model on :4010, no API key needed
```

With the mock selected in the chat, the prompt `演示` runs a tour of every tool, and `PLAN: [{"tool":"bash","args":{"command":"ls"}}, {"say":"done"}]` replays exact steps.

## Architecture

### Three process tiers

1. **`server.ts`**: one Node process. Next.js serves the UI and `app/api/desktop/route.ts`. The server itself handles WebSocket upgrades for `/agent` (`lib/agent/agent-ws.ts`) and `/websockify` (`lib/desktop/vnc-proxy.ts`), and serves screenshots from `/agent-images/` (`lib/agent/history-media.ts`) before Next sees the request.
2. **One pi child process per agent.** `AgentRegistry` (`lib/agent/registry.ts`) holds one `AgentBridge` (`lib/agent/bridge.ts`) per agent the user has; every browser tab shares them. A bridge starts pi on demand as `pi --mode rpc -e agent/extension.ts --no-approve …` (arguments from `buildPiArgs`) and speaks JSONL to it (`lib/agent/pi-process.ts`). It passes `DISPLAY` (none for agents without a desktop), `PI_CODING_AGENT_DIR`, `ANYWHERE_STATE_DIR` and the `ANYWHERE_AGENT_*` variables, and starts the shared desktop first if the agent uses it. Before a pi starts, the registry checks the memory limits (`lib/system/memory.ts`) and stops the least recently active idle agent if needed.
3. **Desktop processes** (Xvfb, session, x11vnc), started detached by `lib/desktop/manager.ts` with pids in `.anywhere/desktop.json`. They outlive server restarts; the CLI and the web API control the same desktop through that file.

### Chat event pipeline

pi event → `bridge.onPiEvent` → `toUiEvent` (`ui-event.ts`, shrinks pi's events and drops the repeated payloads in `turn_end`/`agent_end`) → `HistoryMedia.projectEvent` (swaps base64 images for `/agent-images/<sha256>.<ext>` URLs) → `applyEvent` on the server's transcript, then broadcast; the registry tags each message with `agentId` → browser `components/use-agents.ts` (drops messages for agents other than the selected one) → `message-batcher.ts` (reduces each message at once, publishes only the latest state per frame) → the same `applyEvent`.

- `lib/agent/transcript.ts` is a pure reducer that the server and browser both run. Changes to it affect both sides. It enforces a soft bound (`LIVE_MESSAGE_LIMIT` 40 messages / 1 MiB) and never splits a tool-call group or active message.
- `lib/agent/protocol.ts` defines `ClientMessage`/`ServerMessage`. Each client message is shape-checked in `parseClientMessage` (`agent-ws.ts`) before it reaches the registry, so a new message type needs both. Agent profiles are only checked to be objects there; `normalizeProfile` (`lib/agent/agent-config.ts`) validates them fully.
- One `/agent` socket serves all agents. Agent commands (`AgentCommand`) carry an optional `agentId` (default `main`) and work without subscribing, e.g. answering another agent's approval. A tab sends `subscribe { agentIds }` for the agents it shows; only those stream `snapshot` (full state), `meta` (partial `AgentMeta` patch), `event` and `history_page`/`history_error`. Every tab also gets `agents`: every agent's `AgentSummary` (status, current step, open requests), coalesced by the registry. Agent management messages (`create_agent`, `update_agent`, `duplicate_agent`, `delete_agent`) and the desktop-wide `take_over`/`hand_back` are handled by the registry itself.

### Approvals across the process boundary

`agent/approval.ts` runs inside pi. It rereads the mode from `ANYWHERE_AGENT_SETTINGS` (`.anywhere/agent.json`) on every tool call, so a UI change applies to the very next call. `READ_ONLY` tools skip review; in `agent` mode only `SELF_REVIEWED` tools get a reviewer-model call. To ask the user, it calls `ctx.ui.select` with a title of `APPROVAL_TITLE_PREFIX` + JSON. pi forwards that as an `extension_ui_request`, and `bridge.onUIRequest` recognizes the prefix and turns it into an approval card. Each decision is appended to the session as a custom entry of type `REVIEW_ENTRY_TYPE`, which the bridge and `history-store.ts` read back to draw badges. The shared constants live in the dependency-free `lib/agent/approval-shared.ts`.

### History

Conversations are pi session files: append-only JSONL trees under `.anywhere/pi/sessions`. `lib/agent/history-store.ts` reads them backwards in bounded pages, following the active branch, with HMAC-signed cursors tied to the file's identity (the `epoch`). It parses pi 1.5.2's on-disk format directly, as does `ui-event.ts` for RPC events, so a pi upgrade needs both re-checked. `history-controller.ts` is the browser's navigation state for older pages, kept apart from the live transcript. After a run settles, the bridge reloads the latest page from disk (`refreshSettledHistory`) and uses `eventRevision` to avoid overwriting live deltas that arrived in the meantime.

### Agent profiles

Users create their own agents (design and phases: `docs/custom-agents-design.md`). A profile (`AgentProfile` in the client-safe `lib/agent/agent-config.ts`, with its validation and templates) is stored under the `profile` key of the agent's settings file by `lib/agent/profile-store.ts`. `lib/agent/profile.ts` is the single source for one agent's file locations (`agentPaths`) and its pi command line (`buildPiArgs`); both the bridge and the extension import it. Changing a profile field that affects how pi starts (`needsRestart`) restarts pi with the same session, right away when idle or after the current run. `AgentBridge` takes an optional `profile` and defaults to the agent `main`. `main` must keep the original locations (`agent.json`, `pi/sessions`, `agent-terminal/`, tmux socket `anywhere-agent`, `desktop.json`) and the exact original pi arguments; `scripts/test-agent-profile.ts` pins this. Other agents live under `agents/<id>/`. The extension learns which agent it is from `ANYWHERE_AGENT_ID`; `ANYWHERE_AGENT_DESKTOP=none` makes it skip the GUI tools, the terminal window and the desktop instructions. Agent Team groups and workspaces (`docs/agent-team-design.md`) have their own sections below.

### Agent Team groups

A group (`lib/group/`, design: `docs/agent-team-design.md`) is a chat between the user and several agents. Each member works in a **member instance**: another `AgentBridge` in the registry with id `g-<group id>-<agent id>`, the agent's profile and settings file (so approval mode and model are the agent's), but its own sessions, instructions file and Agent Terminal under `groups/<id>/members/<agent id>/` (`memberPaths` in `profile.ts`). Instances appear in the `agents` roster with a `group` field, so approvals, desktop marks and "查看工作过程" (subscribing to the instance) need nothing extra; the rail filters them out. `GroupManager` (`lib/group/manager.ts`) is the only writer of group state (`group.json`, append-only `messages.jsonl`, `delivery.json`; `store.ts`): a user post starts a round; mentioned members (`findMentions`, by name; code and quoted lines don't count, and a group can't have two members whose names compare equal, `duplicateName`/`nameClash`) or else the host answer. To ask a member, the bridge sends the RPC prompt `/anywhere-group-sync` (`deliverGroup`); the extension's command (`agent/group.ts`, only loaded with `ANYWHERE_GROUP_ID`) asks the server (`group_sync`) for the messages waiting since the member's delivery cursor and adds them as `anywhere-group` custom messages, with `triggerTurn` when another member mentioned it. Only the user's own message is then sent as a real prompt. When the instance settles, the bridge's `onSettled` takes `get_last_assistant_text` and the run's usage (the change in pi's `get_session_stats` totals since the last read, `usageMark`; a new session counts from zero) and the manager posts it as the member's message, with `usage`; its @mentions trigger others, within the per-round and @-chain limits and the optional round budget (`limits.tokens`/`limits.cost`: once a round's runs, aborted ones included, used that much, nothing new starts in it, queued requests included; running ones finish). A request for a member that is still working waits in `waiting` and starts as a run of its own when the member is done (`drain`), so answers never merge; a member-to-member mention waits at most once, and queued requests are left out of the member's context until their run. The member's system prompt section comes from `group_context` (`lib/group/prompt.ts`). Shared content: a group has a group workspace (a managed one created with it, `workspaceCreated`, unless one is chosen; `NOTES.md` is put there), optional extra workspaces, `memberWorkspaces` (whether members keep their own) and group skills; the registry's `instanceProfile` turns these into each member instance's profile (`workspaces.primary` is the group workspace, skills are the agent's plus the group's), so pi's arguments and working directory follow from the usual `buildPiArgs`/`launchWorkspaces`. With `replyMode: "all"` the members answer an unaddressed message in turn (`Round.turns`); later ones get the earlier answers as context before the user's message. A member instance that finds the machine full doesn't fail: the registry's `admit` waits on a `CapacityError` until another agent stops or goes idle (`waiting`, `wakeWaiting`), the group shows it in `queued` ("等待运行名额"), and stopping the group cancels the wait (`AdmitCancelled`). Members never take the last slot (when there is more than one), so a private chat can always start; other agents still get the error at once when the machine is truly full. "新话题" (`group_new_topic`, `GroupManager.newTopic`) stops the members, has the registry's `startOver` stop each instance's pi and move its `sessions/` to the trash (`AgentBridge.startOver`, `GroupStore.trashSessions`; pi's `--continue` then finds nothing and starts a new session, also after a server restart), and posts a `topic` message whose seq becomes `topicSince`: delivery never goes back past it, also for members added later. Older messages page in with `load_group_history`; unread counts are per browser (`useUnread` in `components/workspace.tsx`). `scripts/mock-llm.mjs` takes the last top-level `PLAN:` in a message, so a plan's `say` text can script what the next member does.

### Workspaces

A workspace is a named folder agents work in (`lib/workspace/`): managed (anywhere creates `<stateDir>/workspaces/<id>/files/`) or attached (an existing directory under `ANYWHERE_WORKSPACE_ROOTS`, default the home directory; never `/`, a system directory or the state directory). `WorkspaceManager` (`manager.ts`) stores them as `workspaces/<id>/workspace.json`; the built-in `home` workspace is not stored and is always `ANYWHERE_AGENT_CWD` or the home directory. A profile's `workspaces` (`{ primary, extra? }`, client-safe types in `workspace-config.ts`) replaces the old `cwd`: the registry turns a stored `cwd` into an attached workspace when it starts (`upgrade`), gives every new agent a managed workspace (marked `createdFor`, so deleting the agent with `deleteWorkspace` can take it along when nothing else uses it), and passes the agent's workspaces to the bridge (`launchWorkspaces`), which starts pi in the primary one and sets `ANYWHERE_AGENT_WORKSPACES` for the extension's prompt section (`agent/workspaces.ts`; left out for the plain home setup, so `main` is unchanged). The file panel's requests (`list_dir`, `read_file`, `upload_file`, …, see `WorkspaceRequest` in `protocol.ts`) go through `lib/workspace/files.ts`, which resolves every path on the server (`paths.ts`: no `..`, real paths, symlinks out of the root refused) and never exposes the state directory, even inside an attached workspace, nor credential folders such as `.ssh` and `.aws` (checked on the real path too); the home workspace also hides every dotfile.

**Boundary.** A profile's `boundary` (`off`, the default for existing agents and `main`; `confirm`, given to new agents; `strict`; in a group a member works under `memberBoundary`: by default at least `confirm`, or the group's explicit mode, or with `inherit` the agent's own) keeps an agent to its workspaces. The bridge passes it with `ANYWHERE_AGENT_BOUNDARY`, whether bubblewrap works (`ANYWHERE_AGENT_SANDBOX`, from `sandboxAvailable()` in `lib/workspace/sandbox.ts`) and the agent's sandbox `tmp/` and `home/` (next to its instructions file). In the extension the approval hook checks the boundary before the approval mode (`agent/approval.ts` → `lib/workspace/boundary.ts`): file tools are judged by the real path's deepest zone (a workspace with its access, or the state directory, which is always refused); writes outside writable workspaces ask with a "越界写入" card (allow/deny only, in every approval mode) or, in `strict`, are refused, as are reads outside; `open_app` asks too, but offers "本次会话都允许", and apps in the profile's `allowedApps` (`ANYWHERE_AGENT_ALLOWED_APPS`) pass without asking when the command is a plain one (`simpleProgram`: no shell syntax, since open_app runs `sh -c`); without a sandbox `strict` asks for every command. Shell commands run under bwrap (`sandboxArgs`): the system read-only, the agent's tmp as `/tmp`, the state directory (and in `strict` the home directory) hidden, the workspaces mounted back, mounts ordered shallow to deep; the runner (`agent/terminal-runner.sh`) stays outside and wraps only the command, whose file is mounted alone (never the job directory with its FIFO). `npm run desktop:doctor` reports whether bwrap can run.

**Change records.** `WorkspaceActivity` (`lib/workspace/activity.ts`) keeps `workspaces/<id>/activity.jsonl` and, in memory, each file's newest change. The extension reports over the server channel: `file_read` and `files_changed` from its `tool_result` hook (read, write, edit), and `files_changed` for shell commands, which the runner finds with `find -newer` in the agent's writable workspaces (not the home workspace; `.git`, `node_modules` and the like skipped, at most 200) and writes to `<job>.changed`. The file panel's own actions are recorded as the user. Before a `write`, the approval hook's `guard` asks `check_write`: if someone else changed the file since this agent last read it, the write is refused ("<名称> 在你上次读取之后改过这个文件，请先重新读取"); reads and changes are ordered by a counter, not timestamps. `list_dir` replies carry each entry's last change, `files_changed` messages make open file panels refresh, and tool cards show paths as "工作区名 / 相对路径" (`PathLabelContext` in `components/chat/tool-card.tsx`). The runner also lists the watched files before and after each command, so deletions are reported too.

**Versions.** A workspace with `snapshots` (default on for managed, off for attached; needs git, `versionsAvailable()`) keeps a shadow repository `workspaces/<id>/history.git` with the workspace as its work tree (`lib/workspace/versions.ts`; the user's `.git` is untouched, `.gitignore` is honored, files over 10 MiB and `node_modules` and the like are excluded, the user's global git config is ignored). The history starts (`ensure`: a first version of the current files) when the workspace is created or switched on, before each run (`onRunStarted`) and before file panel changes. `WorkspaceActivity.beginRun`/`endRun` collect the files an agent changed during a run; at the run's end (`snapshotRun`) they become one commit per workspace, authored by the agent, with the run's prompt as message, and the bridge's `meta.lastRun` lets the chat offer "撤销这一轮的修改". File panel changes are commits by the user. `file_history`, `read_version`, `restore_file` and `undo_run` serve the file panel's versions view; a restore or an undo first commits the files' current state and is a commit itself, so it can be undone in turn.

### Skill library

Skills live in `<stateDir>/skills/<name>/` (`lib/agent/skills.ts`); a profile lists the ones its agent loads, passed to pi as `--skill <dir>` (plus `--no-skills` when `installedSkills` is false). The web UI edits them through request/reply messages (`get_skill`, `save_skill`, `delete_skill`, `upload_skill` → `reply` with the same `requestId`); uploads are base64 over the `/agent` socket, unpacked by the strict reader in `lib/agent/zip.ts`. Saving strips the `allowed-tools` frontmatter field so skills can't pre-approve tools. Editing, renaming or deleting a skill updates the profiles that use it and restarts those agents (`AgentBridge.requestRestart`).

### Shared desktop

Agents with `desktop.mode: "shared"` take turns on the one desktop. Before each GUI action the tool calls `takeDesktopTurn` (`agent/desktop-channel.ts`), which asks the server over the server channel (`agent/server-channel.ts`): an extension dialog titled `SERVER_TITLE_PREFIX` + JSON (`lib/agent/approval-shared.ts`; group requests use it too). `bridge.onUIRequest` intercepts those, never shows them, and the registry (`serverRequest`) answers desktop requests from `DesktopLease` (`lib/desktop/lease.ts`): wait in line, and refuse (`stale`) when someone else acted since this agent's last reported screenshot. A run ending (`onRunEnded`) releases the turn; take-over pauses the lease. `WindowTracker` (`lib/desktop/windows.ts`) polls xdotool only while a tab sends `watch_desktop`, and attributes windows to agents; the browser draws marks, window tags and the status strip from `agents` summaries and `desktop_windows`, never into the X desktop itself (agents' screenshots stay clean).

### Dedicated desktops and resources

`desktop.mode: "dedicated"` gives an agent its own Xvfb/session/x11vnc in `<stateDir>/desktops/<agentId>/` on a display from :100 (`lib/desktop/pool.ts`); the bridge asks the registry's `prepareDesktop` which desktop to start. Dedicated agents skip the shared lease, and `take_over`/`hand_back` carry a `desktopId` to address one desktop. `/api/desktop?desktop=<id>` and `/websockify?desktop=<id>` accept "main" or an agent whose profile is dedicated (`isKnownDesktopId`). Limits come from `memoryLimits()` (`lib/system/memory.ts`): `admit` refuses or stops the least recently active idle agent, and a timer stops agents idle for 10/30 minutes (machines under/over 4 GiB).

### Desktop tools

- `agent/terminal.ts`: pi's bash tool with a different backend. Commands run in a tmux session (socket `anywhere-agent`) shown as the "Agent Terminal" window, with jobs handed to `agent/terminal-runner.sh` through files and a FIFO.
- `agent/tools.ts` + `agent/desktop.ts`: screenshot, click, type and the other GUI tools, via xdotool and ImageMagick. Screenshots are scaled to fit 1280×800 (`lib/agent/coords.ts`); the model gives coordinates in screenshot pixels, which are mapped back to the desktop.
- The desktop system prompt is injected in `agent/extension.ts` (`before_agent_start`).

### Security boundary

`lib/desktop/origin.ts` checks `Origin` and `Host` (against CSWSH and DNS rebinding) on `/agent`, `/websockify`, `POST /api/desktop` and `/agent-images/`. A new endpoint needs the same check. API keys are write-only from the browser (`lib/agent/settings.ts` writes `.anywhere/pi/auth.json` with mode 600), and keys starting with `!` are rejected because pi would run them as a command. The web API accepts only known session names; arbitrary session commands are CLI-only. Agents with a workspace boundary can't read the state directory through file tools or sandboxed commands (see "Workspaces"); agents without one still run as the server's user and can.

## Conventions

- Runtime state goes in `ANYWHERE_STATE_DIR` (default `./.anywhere/`, gitignored): `desktop.json`, `logs/`, `agent.json`, `pi/` (`auth.json`, `models.json`, `sessions/`), `history-images/`, `agent-terminal/`, per-agent `agents/<id>/` (`agent.json`, `instructions.md`, `sessions/`, `agent-terminal/`), `workspaces/<id>/` (`workspace.json`, `files/`, `activity.jsonl`, `history.git/`, `trash/`), and `groups/<id>/` (`group.json`, `messages.jsonl`, `delivery.json`, `members/<agent id>/`).
- UI text and messages sent to the agent for the user (e.g. the hand-back prompt in `bridge.ts`) are in Chinese. The model's system prompts (desktop guide, reviewer) are in English.
- `app/` and `components/` import with the `@/` alias. `lib/` and `agent/` use relative imports, and `agent/` must not pull in anything Next- or React-specific.
- `next.config.ts` and `scripts/build-low-memory.mjs` coordinate through `ANYWHERE_LOW_MEMORY_BUILD` / `ANYWHERE_BUILD_TYPECHECKED`. Only the runner sets them; do not set them yourself.
