# CapySpark: technical reference

<img src="../public/brand/capydesk-icon-flame.png" alt="CapySpark mascot" width="112" />

[Mascot, PNGs and ASCII brand assets](brand/README.md)

CapySpark is CapyDesk's agent runtime: the program that runs each chat agent, talks to the model, runs tools and keeps the conversation on disk. This document describes how it works as built. The design and the reasoning behind it (why a runtime of our own, what was ported from pi and why, the phases) are in Chinese in [`agent-runtime-design.md`](agent-runtime-design.md). Where the two disagree, the code and this document are current.

CapySpark is a port of the pi coding agent (`@earendil-works/pi-coding-agent`, ported from 1.5.2 and followed up to 1.11, MIT). Its agent loop, session, compaction, skills, prompt templates, tools and session files keep pi's semantics, event shapes and on-disk format, and parity tests hold them there ("Tests" below). Three of pi's packages stay as libraries:
- **pi-ai**: the provider layer and message types.
- **pi-coding-agent**: its `ModelRuntime`, used in the model gateway for credentials, `models.json` and remote catalogs.
- **pi-mcp**: the MCP client.

The pi agent itself is no longer used CapyDesk.

CapySpark was called Igor until it was renamed (capybaras keep calm, sparks bring the energy). Only the name changed: the directory `<stateDir>/igor/` is moved on the first start (below).

## Contents

1. [Processes](#processes)
2. [Protocol](#protocol)
3. [The agent loop](#the-agent-loop)
4. [The session](#the-session)
5. [System prompt](#system-prompt)
6. [Tools](#tools)
7. [Permission pipeline](#permission-pipeline)
8. [Workspace boundary and sandbox](#workspace-boundary-and-sandbox)
9. [Agent Terminal](#agent-terminal)
10. [Modules](#modules)
11. [MCP](#mcp)
12. [Model gateway](#model-gateway)
13. [Session files](#session-files)
14. [Compaction and screenshot pruning](#compaction-and-screenshot-pruning)
15. [Skills and prompt templates](#skills-and-prompt-templates)
16. [Configuration and files](#configuration-and-files)
17. [Tests](#tests)
18. [Extending CapySpark](#extending-capyspark)
19. [Troubleshooting](#troubleshooting)

## Processes

```
 browser ──/agent WebSocket──┐
                             ▼
 ┌──────────────── server.ts (one Node process) ─────────────────┐
 │ AgentRegistry ── AgentBridge (one per agent / group member)   │
 │      │                 │  stdio JSONL: commands, events,      │
 │      │                 │  host_request / host_response        │
 │ ModelGateway (client)  │                                      │
 └──────┼─────────────────┼──────────────────────────────────────┘
        │ stdio JSONL     ▼
        │ (admin)    ┌───────────────────────┐   Unix socket JSONL   ┌──────────────────────┐
        └──────────▶ │ capyspark/gateway.ts  │ ◀──────────────────── │ capyspark/worker.ts  │
                     │ one per server        │  token per worker     │ one per agent        │
                     │ pi ModelRuntime, keys │                       │ AgentSession, tools, │
                     │ OAuth, MCP config     │ ──▶ provider APIs     │ modules, terminal    │
                     └───────────────────────┘                       └──────────────────────┘
                                                                        │ tmux, bwrap, xdotool
                                                                        ▼
                                                                  Agent Terminal, desktop
```

- **Worker** (`capyspark/worker.ts`): one process per agent, and one per group member instance. It holds one `AgentSession`, its modules and its Agent Terminal. It never reads stored credentials.
- **Model gateway** (`capyspark/gateway.ts`): one process per server. It holds pi's `ModelRuntime` (`auth.json`, `models.json`, OAuth refresh, catalogs), signs requests with CapySpark's identity and streams replies back to the workers. It also serves MCP configuration and MCP OAuth tokens.
- **Server side**:
  - `lib/agent/capyspark-process.ts` (`CapySparkProcess`, on `JsonlProcess` in `agent-process.ts`) starts and talks to a worker.
  - `lib/agent/model-gateway.ts` (`ModelGateway`) starts and talks to the gateway.
  - `lib/agent/bridge.ts` connects one worker to the chat.
  - `lib/agent/registry.ts` owns all of them.

### Which code runs

`lib/agent/capyspark-entry.ts` picks the entry point:

| Situation | Worker / gateway entry |
|---|---|
| `NODE_ENV=production` and `build/capyspark/*.mjs` exist | the esbuild bundles from `npm run build` (`scripts/build-capyspark.mjs`, npm packages external) |
| development (sources present) | `capyspark/worker.ts` / `capyspark/gateway.ts` through tsx's loader (by absolute URL, since the worker runs in the agent's working directory) |
| `CAPYDESK_CAPYSPARK_ENTRY` / `CAPYDESK_GATEWAY_ENTRY` set | that file (`.ts` gets the tsx loader) |

A running process keeps the code it started with. After changing `capyspark/*`, restart the agent; after changing the gateway, restart the server.

### Starting an agent

1. The bridge asks the registry to admit the agent. This checks the memory limits and may stop the least recently active idle agent (`lib/system/memory.ts`).
2. If the agent has a desktop, the bridge starts it.
3. The registry makes sure the gateway is running (`ensureStarted`). It then issues the agent a token (`issueToken(agentId, groupId, mcpServers)`): 24 random bytes, registered with the gateway together with the agent's identity and its allowed MCP servers.
4. `buildCapySparkConfig` (`lib/agent/profile.ts`) turns the agent's profile, paths, workspaces, desktop and token into a `CapySparkConfig`.
5. `CapySparkProcess.start()` spawns the worker:
   - It runs in the primary workspace, with the server's environment plus `DISPLAY` for the agent's desktop (no `DISPLAY` without one).
   - The worker prints `{type:"ready", protocol}`, and the server sends `init` with the configuration.
6. In `init`, the worker:
   - checks the protocol version and `chdir`s to `config.cwd`;
   - builds the boundary rules (`capyspark/sandbox.ts`), the Agent Terminal and the gateway client (`SocketGateway`);
   - creates the modules and the `AgentSession`;
   - opens the session file: `open` a given file (restart), `continue` the newest in `sessionDir`, or `new`.

### Restarts, exits and reconnects

- **Profile change.** A change that needs a restart (`needsRestart`) restarts the worker. This happens right away when idle, or after the current run. Every restart passes the bridge's current session file (`session.mode: "open"`), so the conversation goes on.
- **Idle stop.** An idle agent is stopped after 10 minutes on machines under 4 GiB, after 30 minutes otherwise. The next message starts it again and it continues the newest session.
- **Worker exits.** When a worker exits unexpectedly, the bridge revokes its token, closes its open approval cards, releases its desktop turn and shows the error. The next command starts a new worker, which reopens the same session file. A run that was going is over:
  - its changes still become a version;
  - in a group, the member's turn ends with a notice ("… 没有完成回答"), and the group goes on with the next member or request.

  A restart during a run ends it the same way.
- **Deleted while starting.** An agent deleted while its worker starts, or while it waits for a run slot, never starts: the bridge is disposed, checks after every step of the start, and stops what it started.
- **Gateway exits.** The server starts it again after 1 s, waiting twice as long each time it exits again soon after starting (up to 30 s), and re-registers every token it handed out. A gateway that doesn't come up within a minute is stopped, not kept. A worker's model request that finds the socket gone fails with "Model gateway service is temporarily unavailable (…)". That wording is what pi-ai counts as a transient error, so the session's retry covers a gateway restart. The next request reconnects.

## Protocol

`lib/agent/capyspark-protocol.ts` (types) and `capyspark/worker.ts` (handler). JSONL on the worker's stdin and stdout; stderr is a log. Command names and event shapes are pi's RPC mode's where pi had them.

```
server → CapySpark   { id, type: <command>, … }
                     { type: "host_response", id, reply }
CapySpark → server   { type: "ready", protocol }                       once, at start
                     { type: "response", id, command, success, data | error }
                     { type: <event>, … }                              pi's event shapes, plus CapySpark's
                     { type: "host_request", id, request }
                     { type: "host_cancel", id }
```

### Commands

| Command | Fields | Does |
|---|---|---|
| `init` | `config: CapySparkConfig` | First command; replies with `get_state`'s data |
| `prompt` | `message`, `images?`, `audio?` (recordings, [Voice messages](#voice-messages)), `streamingBehavior?: "steer" \| "followUp"`, `budget?` | Starts a run, or queues the message when one is running (behavior required then); replies `{disposition: "started" \| "queued"}`. The answer comes before the run's first event, so the bridge always sends a behavior and counts the agent as working from a "started" |
| `inject` | `messages: InjectedMessage[]`, `deliver: "context" \| "followUp"`, `budget?` | Custom messages (group messages); see [Injected messages](#injected-messages) |
| `abort` | | Cancels open host requests, aborts the run and waits until it settles |
| `clear_queue` | | Drops queued steering and follow-ups |
| `new_session` | | Aborts, clears the queue, starts a new session file |
| `switch_session` | `sessionPath` | Aborts, clears the queue and continues another session file of the agent's session directory (pi's `switch_session`); refused for files elsewhere |
| `set_model` | `provider`, `modelId` | Fails when unknown or without credentials; clamps the thinking level |
| `set_thinking_level` | `level` | Clamped to what the model supports |
| `compact` | `customInstructions?` | Aborts a run, then compacts now. Fails with pi's messages ("Nothing to compact (session too small)", "Already compacted", "Compaction cancelled"); `abort` cancels it, and a `prompt` meanwhile is refused |
| `configure` | `config: CapySparkConfigPatch` | Changes `model`, `thinking`, `instructions`, `tools`, `skills`, `contextFiles`, `mcp`, `limits`, `parallelSessions`; applies from the next run or turn (modules hear of it through `onConfigure`) |
| `get_state` | | `{sessionFile, sessionId, model, thinkingLevel, isStreaming}` |
| `get_entries` | `since?` | Session entries after an entry id, and the leaf id |
| `get_session_stats` | | Token and cost totals of the session file, context usage |
| `get_last_assistant_text` | | Text of the last reply of the latest run, skipping replies without text that did not end normally (aborted, failed, tool calls only), as pi 1.6 does; null when the run said nothing |
| `get_available_models` | | Models with credentials, from the gateway |
| `get_capabilities` | | `CapySparkCapabilities`: the active tools (names and labels), the skills the next run loads, skill warnings, the model; the agent test asks |

Closing stdin, `SIGTERM` or `SIGHUP` shuts the worker down: it cancels host requests, aborts, disposes modules and exits.

### Events

pi's: `agent_start`, `agent_end`, `turn_start`, `turn_end`, `message_start`, `message_update` (pi-ai's stream event, without the growing `partial`), `message_end`, `tool_execution_start`, `tool_execution_update`, `tool_execution_end`, `queue_update`, `auto_retry_start`, `auto_retry_end`, `compaction_start`, `compaction_end`.

CapySpark's own:

| Event | Meaning |
|---|---|
| `agent_settled` | `{aborted, report: RunReport}` after every run, once retries, compaction and queued messages are done |
| `entry_appended` | A custom session entry was written (approval decisions, `REVIEW_ENTRY_TYPE`) |
| `audio_refused` | `{provider, id}`: the provider refused a recording and answered without it; the model counts as one that doesn't hear |
| `notice` | `{level, message}` for the chat (a run that could not start, a module's message) |
| `module_error` | `{mod, error}`: a module hook threw; the run goes on |

`RunReport`:
- `sessionId`, `turns`;
- `usage`: every reply in the run, retried and aborted ones included;
- `lastAssistantText`: what `get_last_assistant_text` returns;
- `stopReason`: `stop`, `aborted`, `error`, `max_turns` (`limits.maxTurnsPerRun`) or `budget` (the `budget` passed with `prompt`/`inject`, used by group rounds);
- `errorMessage?`.

### Host requests

A worker asks the server with `host_request` and waits for `host_response`. A `host_cancel` from the worker withdraws one, on an abort, a new session or a shutdown. The server then closes the approval card. Requests:

- `{kind: "permission", toolCallId, toolName, args, reason: "approval" | "boundary" | "app", title, choices}`: shown as an approval card. The reply is `{choice: "allow" | "allow_session" | "deny"}`.
- `{kind: "sudo", toolCallId, command, reason}` opens a one-time signing card. The worker receives `{sudo: {approved, output, exitCode}}`. If the connection drops after submission, `approved` is null and the worker must check the outcome before retrying.
- `{kind: "server", request: ServerRequest}`: answered by the registry and never shown. `ServerRequest` (`lib/agent/approval-shared.ts`) covers:
  - the desktop lease (`acquire`, `saw`);
  - file activity (`file_read`, `files_changed`, `check_write`);
  - groups (`group_context`, `group_sync`).

`{cancelled: true}` answers a request nobody can answer. A permission request that is cancelled blocks the call. A server request falls back to a safe default (`HostClient.server(request, fallback)`).

### CapySparkConfig

| Field | Content |
|---|---|
| `protocol` | `1` |
| `sudo` | Optional. Enables the signed command tool in direct chats with `bash` access |
| `agent` | `{id, name, groupId?}` |
| `gateway` | `{socket, token}`; the token only travels over stdin |
| `paths` | `stateDir`, `capySparkDir`, `sessionDir`, `settingsFile` (approval mode), `terminalDir`, `terminalRunner`, `tmuxSocket`, `tmp`, `home` (the sandbox's) |
| `session` | `{mode: "continue" \| "open" \| "new", file?}` |
| `cwd`, `workspaces` | The primary workspace, and every workspace with its access |
| `boundary` | `{mode: off \| confirm \| strict, allowedApps, sandbox}` (`sandbox`: bwrap works and the boundary is on) |
| `desktop` | `{mode: none \| shared \| dedicated, display?, terminalTitle}` |
| `model?`, `thinking?` | Override what the session file says |
| `instructions?` | `{mode: append \| replace, text}` from the profile |
| `tools?` | `{preset}` or `{custom: [...]}` |
| `skills` | `{dirs, installed}` |
| `contextFiles` | Load `AGENTS.md`/`CLAUDE.md` files |
| `mcp` | `{servers?}`; undefined means every enabled server |
| `limits` | `{maxTurnsPerRun?}`; no limit by default |
| `selfTest?` | An agent test's instance (`lib/agent/agent-test.ts`): the worker wraps the gateway in a `ScriptedGateway` (`capyspark/script-model.ts`), which adds the scripted model `capydesk-test/script` (it replays the latest user message's `PLAN: [...]`, no network, no tokens); every other model still goes to the gateway |

## The agent loop

`capyspark/loop.ts`, `runLoop(messages, prompts, hooks, signal, options)`. It follows pi-agent-core's `runAgentLoop` structure for structure. The loop knows nothing about approvals, desktops or groups; the session fills its hooks (`LoopHooks`).

```
agent_start, turn_start, emit prompts
pending = skipInitialSteeringPoll ? [] : pollSteering()
outer: loop
  inner: while (tool calls to answer) or (pending steering)
    if not the first turn:
      prepared = prepareNextTurn()          compaction check, system-message patch
      if pending is empty: pending = pollSteering()
      turn_start
    emit prepared + pending; pending = []
    reply = stream one model reply          message_start / update / end
    if reply is error or aborted: finishTurn, turn_end, agent_end, return
    run the reply's tool calls              see below
    decision = finishTurn(reply, results)   turn limit, budget
    turn_end
    if decision == "end": agent_end, return
    pending = pollSteering()
  followUps = pollFollowUp()
  if none: break
  pending = followUps
agent_end
```

- **Steering** messages enter before the next model call. **Follow-ups** enter only when the agent would otherwise stop.
- `prepareNextTurn` can take long (it may compact), so steering is polled again after it, but only when none was already taken. In `one-at-a-time` mode a turn never receives two steering messages.
- **Tool calls:**
  - Each call is first prepared one at a time: look up the tool, `prepareArguments`, validate against the schema (pi-ai's `validateToolArguments`), run the `beforeToolCall` hooks.
  - The allowed calls then run in parallel, unless one of the batch's tools is `executionMode: "sequential"`, in which case they all run one after another.
  - In parallel, `tool_execution_end` events follow completion order, while the result messages follow the model's order.
  - An unknown tool, invalid arguments or a blocked call becomes an error result the model reads.
- If every result of a batch sets `terminate`, the run stops without the follow-up model call.
- **Truncated replies.** If a reply stopped with `length`, its tool calls are not run. Each gets the error "the response hit the output token limit … Re-issue the tool call", because its arguments may be cut off.
- **Aborts.** An aborted reply ends the run. An abort during tool execution does not end it directly, as in pi: every call of the batch that has not started (parallel or sequential) ends with an "Operation aborted" result, so none is left without one, and none asks for approval (pi 1.6, #9986). The loop then makes its next request, which the aborted signal turns into an aborted reply.

## The session

`capyspark/session.ts`, `AgentSession`. It holds the context (the messages the model sees), the session file, the model, the thinking level, both queues and the modules. It runs one run at a time.

### A run

`prompt()` while idle starts a run (`startRun` → `execute`):

1. `requireModel()`. Without a usable model the run fails with "没有可用的模型".
2. A threshold compaction check.
3. Each module's `beforeRun()`.
4. `refreshSections()`: reload skills, prompt templates, context files and module sections, and rebuild the system prompt sections ([System prompt](#system-prompt)).
5. Build the user message. `/skill:name args` expands to the skill, then `/template args` to a prompt template. The images are fitted to the model's limits (`processImage`), and their notes follow the text. Recordings come last.
6. Put a system message first if the sections or the tool loadout changed (`systemUpdate`), then run the loop.
7. After each loop run, the post-run checks, in pi's order. Each can continue the agent with another loop run:
   - **Retry.** A transient error reply (pi-ai's `isRetryableAssistantError`, not a context overflow) is hidden from the context and retried after 2, 4, then 8 s, capped at 60 s. `auto_retry_start` comes before each wait, and `auto_retry_end` when a reply succeeds or the attempts run out. An abort during the wait ends the retry with "Retry cancelled".
   - **Overflow.** A context overflow, or a `length` stop caused by a context-clamped output limit, triggers one compaction followed by one retry. A second overflow ends the run with pi's message.
   - **Threshold.** Otherwise, compact if the context passed the threshold.
   - **Queued messages.** Steering first (taken according to its mode; the run continues from them with `skipInitialSteeringPoll`), else follow-ups.
8. `agent_settled` with the run's report.

### Queues

`prompt()` while a run is going needs `streamingBehavior`:
- `steer` adds to the steering queue;
- `followUp` adds to the follow-up queue.

Each queue drains as `settings.json` says: `steeringMode` and `followUpMode` are `one-at-a-time` (the default) or `all`. `queue_update` reports the queued texts for the chat, and a message leaves the list when it starts. `clear_queue` and `new_session` empty both queues.

The user's message is built (skills, templates, images) before it is queued. If the run ended in the meantime, the message starts a new run instead.

### Injected messages

`inject` adds custom messages, as pi's `sendMessage` does; the group feature uses it.

| `deliver` | Idle | Working |
|---|---|---|
| `context` | Stored in the session and context at once | Steered in before the next model call |
| `followUp` | Starts a run | Taken after the current run |

### Limits and budgets

`finishTurn` counts turns.
- **Turn limit.** With `limits.maxTurnsPerRun`, the run ends with `max_turns` after the turn that reaches the limit, if that turn called tools. The chat says so. Messages still queued stay queued and reach the next run (steering at its first poll, follow-ups at its end), as pi does with messages left after an abort.
- **Budget.** With a `budget` (`maxTokens`, `maxCost`), the run ends with `budget` once the run's usage reaches it.

Either way the current turn finishes first.

### Other commands

- **`abort`**: aborts the run's controller and waits for it to settle.
- **`new_session`**: aborts, clears the queue, creates a new session file and reloads (modules get `onSessionStart`).
- **`switch_session`**: the conversation list's "open" (lib/agent/session-list.ts, `AgentBridge.openSession`): the file must be a `.jsonl` directly in `paths.sessionDir`; it aborts, clears the queue, opens the file (`SessionFile.open`) and reloads as `new_session` does. Opening the current file again changes nothing.
- **`set_model` / `set_thinking_level`**: append `model_change` / `thinking_level_change` entries, so the session reopens with them. A new session records both at once.
- **`compact`**: aborts a run, then compacts with optional instructions. While it runs, `abort` cancels it and a prompt is refused, as in pi.

## System prompt

`capyspark/prompt.ts`. The system prompt is a set of named sections stored in the conversation's system messages (pi-ai's `SystemMessage` with `sections`, `toolsAdded`, `toolsRemoved`).
- The first run writes every section.
- Later runs and turns send only a patch: changed sections, removed ones as `null`, and added or removed tools.

Providers that accept later system messages keep their prompt cache, and pi-ai flattens the messages for the ones that don't.

Sections, in order:

| Section | Source |
|---|---|
| `preamble` | `CAPYSPARK_PREAMBLE`, or the profile's `replace` instructions, or the CapySpark directory's `SYSTEM.md` (these drop `tools` and `rules`) |
| `tools` | Each active tool's `promptSnippet` |
| `rules` | Each tool's `promptGuidelines`, plus pi's general rules |
| `addendum` | The profile's `append` instructions, or `APPEND_SYSTEM.md` |
| `project_context` | Context files: the CapySpark directory's, then one per directory from `/` down to `cwd` (`AGENTS.override.md`, `AGENTS.md`, `CLAUDE.md`, …), unless `contextFiles` is off. For a managed workspace (inside the state directory) the search stops below the state directory, so the folders around it (e.g. the CapyDesk checkout) are not read |
| `skills` | Each skill's name, description and location (when `read` or `bash` is active) |
| `model` | The model the next request goes to (name, ID and provider), as pi 1.11 tells it; rewritten when the model changes, also in the middle of a run |
| `cwd` | The working directory |
| `mcp_servers` | MCP module: connected servers and how to reach their tools |
| `capydesk_group` | Group module: the group's context from the server (`group_context`), member instances only |
| `capydesk_workspaces` | Workspaces module: the workspaces and boundary (`capyspark/workspace-guide.ts`); left out for the plain home setup |
| `capydesk_desktop` | Desktop module: the desktop guide, or the no-desktop guide |
| `capydesk_browser` | Browser module: when to use the browser tools and how (only when a browser is installed and the agent has browser tools) |

Every section except the preamble is wrapped in `<name>…</name>`. As in pi run with `--no-approve` (how CapyDesk ran it), a workspace's own `.pi/` settings, prompts and `.agents/skills` are not read.

## Tools

`capyspark/tools/types.ts`. A `ToolDef` declares its schema and runs itself. It also declares how the permission pipeline treats it, so the pipeline needs no list of tool names:

- `access`: `read`, `write`, `exec`, `gui` or `observe`, used by the boundary and the change records.
- `approval`:
  - `never`: never asked;
  - `user`: asked in "我来审批", passes in "智能体自审" (coordinates mean nothing to a reviewer);
  - `review`: asked in "我来审批", checked by the reviewer model in "智能体自审".
  - `signed` requires the host to verify a fresh device signature on each invocation.
- `paths(args)`: which paths a call reads or writes.
- `executionMode: "sequential"`: forces its batch to run one call at a time.
- `promptSnippet` and `promptGuidelines`: its lines in the system prompt.

A tool throws to fail, or returns `isError: true` to keep its `details`. It streams partial output with `ctx.onUpdate`. `ToolContext` gives:
- `cwd`, `signal`;
- `env`: `CAPYSPARK_SESSION_ID`, `CAPYSPARK_SESSION_FILE`, `CAPYSPARK_PROVIDER`, `CAPYSPARK_MODEL`, `CAPYSPARK_REASONING_LEVEL`, and `DISPLAY`;
- the agent's `tmpDir`;
- the terminal backend;
- whether the model takes images, and its image limits.

### Paths

Tools take a path as written: only a leading `~`, a `file://` URL and a path relative to `cwd` are resolved (`lib/workspace/paths.ts`, as pi 1.11 does). No "@" is stripped and no Unicode space replaced, so a file with such a name can be read, written and created. When the path as written doesn't exist, tools that work on an existing file (`read`, `edit`, `grep`, `find`, `ls`, the document tools) try the spellings pi knows (`toolPathCandidates`: without the "@", with ordinary spaces, macOS screenshot names, NFD, curly quotes) and say which one they used. The permission, activity and knowledge modules judge the same file with `toolTarget`.

### Built-in tools

pi's tools (`capyspark/tools/`), in pi's order:

| Tool | Access / approval | Notes |
|---|---|---|
| `read` | read / never | Text with line offset/limit (2000 lines or 50 KB per call); images returned as images when the model takes them |
| `bash` | exec / review | Runs in the Agent Terminal; output streamed; the last 2000 lines or 50 KB returned, the full output saved to a file in `tmp`; optional timeout in seconds |
| `edit` | write / review | Text replacements (exact, then pi's fuzzy matching; several per call), with a diff in `details`; line endings and BOM kept; edits of one file queued |
| `write` | write / review | Creates or overwrites a file, making parent directories |
| `grep` | read / never | ripgrep, or a built-in fallback; 100 matches, lines cut at 500 characters, `.gitignore` respected |
| `find` | read / never | fd, or a built-in fallback; 1000 results |
| `ls` | read / never | 500 entries, dotfiles included |

### Administrator commands

The optional `sudo` tool (`exec` / `signed`, `capyspark/modules/sudo.ts`) asks
the server to open one connection to `/run/capydesk-sudo.sock`. The verifier
issues a challenge tied to that connection. The browser signs the host ID,
agent ID, command, reason, nonce and expiry together. The verifier checks the
signature and runs the signed text under Bash. The worker only gets the result.
See [host setup and limitations](../README.md#optional-sudo-approvals-on-linux).

### Desktop tools

`capyspark/modules/desktop.ts` over `capyspark/x11.ts` (xdotool and ImageMagick). Not present for `desktop.mode: "none"`.

| Tool | Access / approval |
|---|---|
| `screenshot`, `wait` | observe / never |
| `click`, `press_keys`, `drag` | gui / user |
| `scroll`, `move_mouse` | gui / never |
| `type_text`, `open_app` | gui / review |

- **Keys.** `press_keys` refuses a key that is an xdotool command name (`exec`, `type`, `sleep`, `get…`, `window…`, …): xdotool chains commands, so `a exec sh x` would run `sh x`.
- **Screenshots** are scaled to fit 1280×800 (`lib/agent/coords.ts`). The model gives coordinates in screenshot pixels, which are mapped back to the desktop.
- **After an action**, the tool waits 600 ms and returns a fresh screenshot unless asked not to.
- **Shared desktop.** Every action first asks for the agent's turn (`acquire`). It is refused (`stale`) when someone else used the desktop since this agent's last screenshot.

### Browser tools

`capyspark/modules/browser.ts` over `capyspark/browser/`. The agent's own Chrome or Chromium, driven over the Chrome DevTools Protocol (CDP). Offered to every agent when a browser is found (`findBrowser` in `lib/desktop/browser.ts`: `CAPYDESK_BROWSER`, else `google-chrome`, `google-chrome-stable`, `chromium`, `chromium-browser`, `microsoft-edge` on `PATH`, a deb build before Ubuntu's snap wrapper, else the macOS app bundles); looked for again before each run.

| Tool | Access / approval | Arguments |
|---|---|---|
| `browser_navigate` | gui / review | `url` (http, https, about:blank; a bare host gets `https://`, `localhost:…` `http://`), or `action`: `back`, `forward`, `reload` |
| `browser_snapshot` | observe / never | `offset` (characters), `links` (show link URLs), `wait_for` (text to wait for, up to 10 s) |
| `browser_click` | gui / review | `ref`, `double` |
| `browser_type` | gui / review | `ref`, `text`, `clear` (default true: replace), `submit` (press Enter) |
| `browser_select` | gui / review | `ref`, `value` (an option's text or value; native `<select>` only) |
| `browser_scroll` | gui / never | `direction`, `amount` (screens), or `ref` (into view) |
| `browser_press` | gui / review | `keys` ("Enter", "ctrl+a", "shift+Tab Tab", …), `ref` (focused first) |
| `browser_screenshot` | observe / never | none (the viewport, fitted to 1280×800, as JPEG) |
| `browser_tabs` | observe / never | `action`: `list`, `select`, `new` (blank), `close`; `index` (1-based) |

- **The process.** Started on first use (`launch.ts`) with a profile of its own (`<agent dir>/browser`, next to the sandbox `tmp/`), no first-run, default-browser, keyring, translate or password prompts, a 1280×800 window, and `about:blank`. Visible on the agent's X display when it has a desktop (Linux only), `--headless=new` otherwise. `--no-sandbox` is added when running as root; `CAPYDESK_BROWSER_ARGS` adds switches. One browser per worker; if it dies or is closed, the next tool starts it again (and says so). `dispose` sends `Browser.close`, then kills its process group. Before each start the module asks the server for room (`browser_start`; the registry allows at most `maxBrowsers` agent browsers and, on Linux, needs about 384 MiB free, stopping idle agents to make room): a refusal is the tool's error, with the reason. When the process is gone it reports `browser_stopped` (`onClosed`).
- **The connection.** By default a pipe (`--remote-debugging-pipe`, NUL-separated JSON on fds 3 and 4): no local port that another process (another agent's shell, which shares the network) could drive this browser and its cookies through, and the browser quits on its own when the worker dies, however it dies. `CAPYDESK_BROWSER_TRANSPORT=port` uses `--remote-debugging-port=0` and the WebSocket in `DevToolsActivePort` instead; a browser left running on the profile then (its worker was killed) is found by its `SingletonLock` and stopped before the next start. `cdp.ts` is the client: one connection with flat sessions (`Target.attachToTarget` with `flatten`).
- **Reading a page** (`page-script.ts`). A script runs in an isolated world (`Page.createIsolatedWorld`): the page's scripts can't see or change it, and it changes nothing in the DOM. It walks the composed tree (open shadow roots, slots, same-origin iframes; other iframes are named but not read), skips what isn't shown (`display: none`, `visibility: hidden`, `aria-hidden`, collapsed overflow), and gives every link and control a ref kept in a `WeakMap`. Refs count up per worker, so a ref of an earlier page is refused rather than taken for an element of a later one. `snapshot.ts` renders the result: one line per block, headings as `#`, list items as `-`, cells joined with ` | `, links inline as `[text](e5)`, other controls as `role "name" [e7]` with value, placeholder, state and options; form fields get a line each. Controls are links, buttons, inputs, selects, text areas, `summary`, editable content, elements with interactive ARIA roles, and elements made clickable by a pointer cursor or `onclick` (`clickable`). A label whose input is hidden (a styled checkbox) stands for the input. Long pages come in pieces of 12 000 characters, ending at a line break, with a note giving the next `offset`.
- **Acting.** Clicks are `Input.dispatchMouseEvent` at the element's center after `scrollIntoView`; when another element would get the click there (an overlay, a cookie banner), the click is refused and that element named. An element without visible area is clicked by script. Typing focuses the field, selects its content (unless `clear: false`) and uses `Input.insertText`; date and time fields get their value set. Keys are `Input.dispatchKeyEvent` (`keys.ts`). Nothing touches the X pointer or keyboard, so the browser tools ask for no desktop turn. `Emulation.setFocusEmulationEnabled` keeps pages behaving as focused when the window isn't the active one.
- **Waiting.** After an action: up to 4 s (20 s while a document loads; 30 s for `browser_navigate`) until the main frame has stopped loading and no request (other than WebSockets, event streams and requests older than 5 s) started in the last 400 ms. A new tab the action opened becomes the current tab. The result is the action, notes (dialogs, downloads, new tabs, a closed browser), and the page: whole after a navigation, otherwise the lines that changed (`+`/`-`, from the `diff` package), or the page again when that list would be long.
- **Dialogs and files.** `alert` and "leave page?" are accepted, `confirm` and `prompt` dismissed, and the result says so. File choosers are intercepted (uploads are not supported). Downloads (`allowAndName` into `<agent dir>/browser-downloads`, then moved) are saved in the primary workspace's `downloads/` (`Downloads/` for the home workspace) and reported with `files_changed`; up to 500 MB each. With a read-only primary workspace downloads are refused. PDFs are downloaded rather than shown (the viewer has no text to read).
- **URL policy** (`policy.ts`), checked in `beforeToolCall` and again in `execute`: only http, https and about:blank; no credentials in the URL; not CapyDesk's own UI (a loopback host on the server's `PORT`), so an agent can't answer its own approval cards through it. Pages can still link wherever Chrome itself lets web pages go.
- **Approvals.** The module runs before the permission module. For `browser_click`, `browser_type`, `browser_select` and `browser_press` it describes the element the ref names (`button "Place order"`, `link "Next" (https://…)`, the focused element for `browser_press` without a ref) and adds it to the call's arguments as `target` (they are a copy; the transcript keeps the model's), so the approval card and the reviewer see what would be acted on. That is why clicks are `review`, unlike the desktop's `click`. An unknown or stale ref is refused there, before anyone is asked. Results carry `details.target`, which the tool card shows. Browser tools are not file tools: the workspace boundary doesn't apply to them, and the browser runs outside bwrap like `open_app` (it opens no `file:` URLs and saves only into the primary workspace).
- **Shared desktop.** A visible browser asks for the agent's turn (`acquire` with `force`) before it starts and before `browser_tabs` opens a tab or brings one to the front (`Target.createTarget`, `Target.activateTarget` raise the window, which takes the keyboard focus; a tab a page opens on a click is shown by Chrome itself), and reports its pid with `opened`, so the window is attributed to the agent.

### Choosing tools

`selectTools` follows pi's `--tools` rules:
- no selection, or the `full` preset, gives everything;
- `terminal` is `read`, `bash`, `edit`, `write`, the document tools and the browser tools;
- `readonly` is `read`, `grep`, `find`, `ls`, `screenshot`, `read_document` and the browser tools that only look (`browser_navigate`, `browser_snapshot`, `browser_scroll`, `browser_screenshot`, `browser_tabs`);
- `custom` is a list with `*` patterns.

The `sudo` tool requires a separate profile opt-in and a selection that allows `bash`.

MCP tools stay unless an entry starts with `mcp__`, and `tool_search` always stays. The set is computed before every request, so MCP tools that appear later are declared with a system message patch.

## Permission pipeline

`capyspark/modules/permission.ts`, in `beforeToolCall`, first among the modules. For every call:

1. **Workspace boundary** (every approval mode; `lib/workspace/boundary.ts`):
   - `bash` is checked with `checkCommand`, `open_app` with `checkOpenApp`, file tools with `checkFileTool` on the real path.
   - An app on the profile's `allowedApps` opens without a card only when the command is plain (no shell syntax), a program given by path is the one PATH finds, and every file it is asked to open (`/…`, `~/…`, `./…`, `file://…`) is in the agent's workspaces.
   - The result is `allow`, `deny` (blocked, recorded as "越界", noted in the Agent Terminal) or `ask`. `ask` shows a card with allow/deny, and for `open_app` also "本次会话都允许".
   - A path that can't be resolved is refused unless the boundary is off.
2. **Write guard:**
   - Before `write`, `check_write` asks the server whether someone else changed the file since this agent last read it.
   - If so, the call is refused: "<名称> 在你上次读取之后改过这个文件，请先重新读取". This holds after an out-of-bounds write the user allowed too; the user's answer only stands in for the approval mode.
3. **Approval mode**, read from the agent's settings file on every call, so a change in the chat applies to the next call:
   - `approval: "never"` tools pass.
   - `signed` tools request a device signature through the host in every mode.
   - `auto` lets the remaining tools pass.
   - `user` asks with a card ("允许 Agent 执行这个操作吗？"), unless the tool was allowed for the session.
   - `agent` sends `review` tools to the reviewer: one `complete()` call to the current model with a fixed English prompt, the last three user requests and the arguments, answering with JSON `{decision, reason}`. The reviewer reads every character of the action: arguments longer than one review reads (`reviewPartChars`: a third of what the model's context window leaves after 8000 tokens, from 4000 to 60000 characters of JSON) are split into overlapping parts, each reviewed in full with an outline of the arguments (at most three at a time); the action is allowed only if every part is, and the first denial stops the rest. If a review fails, the user is asked (fail closed).

Every decision is appended to the session as a `REVIEW_ENTRY_TYPE` custom entry. The chat draws badges from these, live and from history. A cancelled request (abort, new session) blocks the call with "The approval request was cancelled". "Allow for this session" is per tool name, and resets with a new session.

## Workspace boundary and sandbox

`capyspark/sandbox.ts` builds both from the configuration.

**Rules** (`BoundaryRules`): the boundary mode, the workspaces as real paths with their access, the state directory (always refused), the home directory, the agent's skill folders (read-only, readable whatever the boundary) and its own `tmp` (writable, though it lies in the state directory). File tools are judged by the deepest zone that contains the real path.
- `confirm` asks before writes outside writable workspaces.
- `strict` refuses those writes, and refuses reads outside too.

**Sandbox.** With a boundary and working bubblewrap, shell commands and stdio MCP servers run under `bwrap` (`sandboxArgs` in `lib/workspace/sandbox.ts`):
- the system read-only;
- the agent's `tmp` as `/tmp`;
- the state directory hidden, and in `strict` the home directory too (`HOME` is the agent's sandbox `home`);
- the workspaces mounted back with their access, shallow to deep.

The terminal runner stays outside the sandbox and wraps only the command. Without bwrap, `strict` asks before every command. `npm run desktop:doctor` reports whether bwrap works.

**What the file tools check themselves.** The permission module checks a call before it runs; under a boundary the tools also get two checks in their context:
- `checkPath`: `read`, `write` and `edit` check the real path again right before they open the file. A path that became a symlink into the state directory while the call waited (an approval card) is refused.
- `hidden`: `grep` and `find` leave results in the state directory out, for a workspace that contains it.

**/tmp.** In the sandbox, commands see the agent's `tmp` as `/tmp`, and long outputs are saved there under that name. A file tool given a `/tmp/…` path that exists only in the agent's `tmp` opens it there; other `/tmp` paths keep meaning the real `/tmp`.

**Known limits** (deliberate for now):
- The sandbox shares the host's network, so a command can reach the CapyDesk server on 127.0.0.1 and the X display.
- Processes a command starts in the background outlive it; they are not in a PID namespace of their own.
- Credential variables in the server's environment reach the agents' commands (by choice: they are not stripped).

## Agent Terminal

`capyspark/terminal.ts` with `capyspark/terminal-runner.sh`; the backend of the `bash` tool.

- **tmux session.** Commands run in a tmux session (socket `paths.tmuxSocket`, `capydesk-agent` for `main`). It is shown as the "Agent Terminal" window on the agent's desktop, so the user watches each command run. Agents without a desktop get no window.
- **Jobs.** Each command is a job file in `terminalDir`, handed to the runner through a FIFO.
  - The job runs in a session (process group) of its own, its output going to `<job>.out`, which `tail` shows in the window. A command is done when its shell exits, whatever it leaves in the background (`npm run dev &`).
  - The runner then writes the exit code and, for writable workspaces other than home, the files changed, created or deleted (`<job>.changed`: `find -newer` plus a before/after listing, so `mv` and `tar x` count; at most 200, skipping `.git`, `node_modules` and the like). The worker reports them with `files_changed`.
  - A working directory that no longer exists refuses the command ("Working directory does not exist", pi's message); nothing runs elsewhere.
  - `DISPLAY` is set for agents with a desktop and unset for the others (the tmux server keeps the environment it started with).
- **Desktop turn.** Before opening its window on a shared desktop, the terminal asks for the desktop turn. The wait ends with the command's abort, and notes (`[read] file` lines) wait at most 3 s.
- **Stale sessions.** A session whose runner serves another job directory (another state directory using the same socket name) is replaced.
- **Timeouts and aborts.** A timeout throws `timeout:<seconds>`, and an abort throws `aborted`. Both send SIGINT to the job's process group (its id is in `<job>.pid`), then SIGKILL after 5 s; Ctrl+C in the window interrupts the job the same way.
- **A dead runner.** While a command runs, the terminal checks every second that its tmux session is alive. If the runner died (an agent ran `tmux kill-server`), the command fails at once and the next one gets a new session.

## Modules

`capyspark/modules/`. Modules are what CapyDesk's pi extension used to do, compiled in. `worker.ts` loads them in this order:

| Module | Does |
|---|---|
| `documents` | The document tools (below); first, so `read`/`write` on an Office file are turned to them before anyone is asked about the call |
| `knowledge` | The knowledge tools (`knowledge_load`, `knowledge_search`, `knowledge_read`, `knowledge_compute`) and the `capydesk_knowledge` section listing the mounted knowledge bases; only for agents with one mounted. The server answers them (`kb_*` server requests). For a base mounted `write`, a guard on file tools writing there (no verifications, human authorship, review dates or computations; read before overwrite), the authorship stamp and OKF check after the write, and `kb_changed` |
| `browser` | The browser tools and the `capydesk_browser` section; before `permission`, so it refuses URLs and names the element a ref points at before anyone is asked |
| `permission` | The permission pipeline above |
| `activity` | `[read]`/`[write]`/`[edit]` lines (with a colored diff; the document tools too) and denied actions in the Agent Terminal; `file_read` and `files_changed` reports for the change records |
| `mcp` | MCP servers, their tools, `tool_search`, the resource tools, the `mcp_servers` section |
| `profile` | The user profile, with `config.userProfile` (`full` or `basic`; the profile's `userProfile`, default `full`, `off` leaves the module out; test instances get `basic`): the `user_profile` section from the `profile_context` server request at the run's start (kept as the conversation has it when the request fails), and the tools `user_profile_read` (`full` only) and `user_profile_propose` (approval `never`; at most 3 proposals a run, a conversation that used a web tool says so). Reading an entry the user marked "on request" raises a `permission` host request of its own in every approval mode ("允许一次 / 本次会话都允许 / 拒绝", `labels`), recorded as a `REVIEW_ENTRY_TYPE` entry; "for this session" is kept until the next session. A proposal is only stored for the user to accept: the server's `ProfileStore` merges it with a similar pending one, or answers that the profile already says it or that the user declined one like it |
| `group` | The `capydesk_group` section (member instances only) |
| `memory` | The agent's memory, with `config.memory` (its profile turns memory on): the `agent_memory` section (its notes within a token budget) and `recent_sessions` (its latest earlier conversations, kept as the conversation first got them), from the `memory_context` server request at the run's start; the tools `memory_save` and `memory_forget` (only with `config.memory.writable`: chats, not group members or tasks; at most 10 changes a run), `memory_search`, `session_search` and `session_read` (approval `never`), all answered by the server's `MemoryStore`. It remembers the revision of every entry the agent saw and sends it with a change, so the model names only the id; an entry it hasn't seen can't be changed. A conversation that used a web tool marks what it saves `web`. In a dream's tidying run (`config.memory.dream`, the dream instance `d-<agent id>`, lib/memory/dream.ts) `memory_save` cites the conversations it comes from (`sessions`, required) instead of pinning, there is no `recent_sessions` section and the limit is `dream.changes` (40); the server applies the dream's write rules |
| `dream` | Only in a dream's tidying run (`config.memory.dream`): `dream_suggest` (approval `never`, at most 5 a run) puts a scheduled task or a skill the user could set up into the wake report through the `dream_suggest` server request; nothing is set up |
| `sessions` | Parallel sessions: while the agent has other chat tabs open (`config.parallelSessions`, switched with `configure` as tabs open and close), the `parallel_sessions` section (each other tab's id, conversation, status, current step and the files its run changed, from the `sessions_context` server request at the run's start) and the tools `sessions_list` and `session_send` (approval `never`; at most 5 notes a run). A note reaches the other tab as a `capydesk-session-note` custom message, injected as `context`: read before its next step, never starting a run, and kept by the server for the next start when that tab isn't running. Never for group members |
| `subsessions` | Sub-sessions: with `config.subSessions` (the profile's `subSessions`; never for group members, tasks, tests, dreams or sub-sessions), `session_spawn` (approval `review`; at most 3 a run; sends a `subsession_spawn` server request with the title, the task, whether it needs the desktop and what the run's budget has left, `AgentSession.runBudget`) and `session_wait` (approval `never`; `subsession_wait` with the ids and a timeout, default 600 s, at most 1800 s; adds what each finished sub-session used to the run once, `AgentSession.addRunUsage`, which `finishTurn`'s budget check counts). In a sub-session (`config.subSession`) only the `sub_session` section: whose task it does, that the task comes from that session and not the user, and that its last message is the answer |
| `workspaces` | The `capydesk_workspaces` section |
| `desktop` | The desktop tools and the `capydesk_desktop` section |

A module (`CapySparkModule`, `capyspark/modules/types.ts`) may implement these hooks:
- `tools()`: asked before every request;
- `promptSections()`: asked when a run starts;
- `beforeRun()`;
- `beforeToolCall()`: the first block wins; a throw blocks the call;
- `afterToolCall()`: overrides merge in order;
- `onSessionStart()`, `onConfigure(patch)` (`configure` changed these fields; `context.config` keeps the values the process started with), `onEvent()`, `dispose()`.

Its `ModuleContext` gives:
- the configuration;
- `host` (permission and server requests);
- `session`: the messages, `appendCustomEntry`, `complete` (one model call outside the conversation), `notify`;
- `gateway` requests other than model calls.

A hook that throws is reported as `module_error` and the run continues, except in `beforeToolCall`, where the throw blocks the call.

## MCP

`capyspark/modules/mcp.ts` (adapted from pi's MCP extension), `capyspark/mcp-config.ts`, `capyspark/mcp-search.ts`, `capyspark/mcp-http.ts`, and the gateway's `capyspark/gateway/mcp.ts`.

- **Configuration.** Servers are configured in the CapySpark directory's `mcp.json` (pi-mcp's `mcpServers` shape plus pi's `exposure`, `toolExposure`, `approval`, `toolApproval`). The worker never reads the file: it asks the gateway (`mcp.config`), which validates it, resolves `${VAR}` and `!command` values, and returns only the servers the agent's token allows (`profile.mcp.servers`).
- **Exposure:**
  - `direct` tools are declared like built-in tools.
  - `deferred` tools, and pi's default `codemode` (CapySpark has no code mode), become available once `tool_search` finds them. They then stay declared for the rest of the session, also after a restart.
  - `hidden` tools are never offered. Neither is a tool whose parameter names a model provider would refuse (pi-mcp's `isMcpInputSchemaDeclarable`): one such tool would fail every request. The agent's log names it, and the MCP settings' connection test marks it.
- **Connections:**
  - HTTP servers, and stdio servers with `direct` tools, connect when the module starts. The first run waits up to 10 s for servers whose tools are declared.
  - A stdio server whose tools are all deferred starts when first needed.
  - A stdio server unused for 10 minutes is stopped, and the next call starts it again.
  - A stdio server that refuses `initialize` (a stateless server of MCP 2026-07-28) is started again with that protocol version, and its tool changes come over `subscriptions/listen`.
  - stdio servers run in the agent's sandbox, in the primary workspace, with the workspaces as MCP roots.
- **Approval.** MCP tools have `approval: "review"` unless configured otherwise, so they go through the same pipeline. Tool names are `mcp__<server>__<tool>`.
- **OAuth.** HTTP servers that sign in get access tokens from the gateway (`mcp.authorize`). Refresh tokens stay in the gateway.
- **Restarts.** Changing a server's configuration restarts the agents that use it (`mcpChanged` in the registry).

## Model gateway

`capyspark/gateway.ts` (process), `lib/agent/model-gateway.ts` (server's client), `capyspark/llm.ts` (worker's client).

- **Compatibility.** The gateway runs pi's `ModelRuntime` with pi-ai's providers, `auth.json`, `models.json`, OAuth refresh and the remote catalogs, so every vendor pi supports works the same way. A llama.cpp provider is added (`capyspark/gateway/llama/`, pi 1.11's own, which pi doesn't export): the models a router can load on first use, thinking levels read from the chat template.
- **Identity.** Requests carry CapySpark's own identity: user agent `CapySpark/<version> (<platform>; node/<version>; <arch>)`, and no pi attribution headers.
- **Request options.** Options come from `settings.json` with pi's defaults: transport, timeouts, provider retries, thinking budgets. A caller may set `reasoning`, `sessionId`, `maxTokens`, `temperature`, `cacheRetention`, `toolChoice`.
- **Worker socket** (`<stateDir>/run/gateway.sock`, JSONL; requests other than model calls time out after a minute):
  - Each connection first says hello with its token; unknown tokens are refused.
  - Then `models.list`, `models.get`, `llm.stream` (events without pi-ai's growing `partial`, then the final message), `llm.complete`, `llm.cancel`, `mcp.config`, `mcp.authorize`.
  - Every finished reply's usage goes to the server as a `usage` record, tagged with the agent and group.
- **Server admin (stdio):** `register_token`/`revoke_token`, `providers.list`, `auth.login`/`auth.answer`/`auth.cancel`/`auth.logout` (the settings page's sign-in flows), `mcp.*`, `credentials_changed`, `catalog.refresh`.
- **Credentials.** Keys stay in the gateway: `lib/agent/settings.ts` writes `auth.json` (mode 600), and only the gateway reads it. Keys starting with `!` are rejected, because `ModelRuntime` would run them as a command. A saved key or custom model refreshes every agent's model list without a restart (`credentialsSaved`).
- **`CAPYSPARK_OFFLINE`** is passed on as pi's `PI_OFFLINE` (no catalog fetches).

### Voice messages

A user message can hold recordings (`AudioContent` in `lib/agent/audio.ts`: 16 kHz mono WAV); what was said is in its text (`withVoice`). pi-ai's messages have no audio, so `capyspark/gateway/audio.ts` replaces each recording by a marker in the text and puts the provider's audio part in its place in `onPayload`, just before the request is sent:

| API | Part |
|---|---|
| Chat Completions | `input_audio` with base64 and `format: "wav"`; a data URL for DashScope and Xiaomi; Qwen's omni models are asked for text only (`modalities`) |
| Responses (OpenAI, Codex) | `input_audio` with a data URL in `audio_url` |
| Gemini, Vertex | `inlineData` |
| Mistral | `input_audio` with the base64 |

- **Which models hear** (`Hearing`): the `audio` field of the model in `models.json` if it is there, else `takesAudio` (by API and id). `models.list` and `models.get` say so in `audio`. Other models get a note in place of the recording.
- **A refusal.** Events are held back until the model answers. When the request fails with an error that can mean the audio (400, 415, 422, "not supported", not a login or a limit), it is sent again without recordings; if that works, the model counts as deaf until its credentials or settings change, and the caller gets `llm.notice` `audio_refused`.
- **Transcripts** come from `voice.transcribe` (server only, `capyspark/gateway/voice.ts`).

## Session files

`capyspark/session-file.ts`. This is pi's version 3 format, so sessions pi wrote continue under CapySpark, and `lib/agent/history-store.ts` reads both.

- **Format.** An append-only JSONL tree. The first line is `{type: "session", version: 3, id, timestamp, cwd}`. Each entry is `{type, id, parentId, timestamp, …}`, a child of the current leaf.
- **Entry types:** `message`, `custom_message` (injected messages), `custom` (app records such as approvals; never in the model's context), `model_change`, `thinking_level_change`, `compaction`, `context_edit` (hide or replace an entry's content, used for failed retries), `branch_summary`, `label`, `session_info`, `usage`.
- **Writes.** The file is created only once the session holds a user or assistant message. Each later entry is one synchronous append, so it is on disk before any event reports it.
- **Damage.** A partial last line (a write cut short by a kill or a full disk) is skipped. Opening adds the missing newline, as pi does, and after a failed append the next entry starts a line of its own, so nothing after the damage is lost.
- **Size.** Files are read in 1 MiB chunks, so a session past V8's longest string (about 512 MiB) still opens.
- **Location.** `<sessionDir>/<timestamp>_<id>.jsonl`. For `main` this is `<capySparkDir>/sessions/--<cwd with dashes>--/`, where pi kept it; other agents use `agents/<id>/sessions/`, and group members `groups/<id>/members/<agent>/sessions/`. `continue` opens the newest file, passing over files that aren't sessions. `open` (a restart) reopens the file; a session that never reached the disk (new, no message yet), or an empty file, begins again at that path with its id, so a restart never falls back to an older conversation.
- **Projection.** `projection()` rebuilds the context from the active branch: messages, context edits applied, compaction summaries in place of older entries, and the current model and thinking level.
- **Images and recordings.** `releaseImages()` replaces their data with a marker once they left the context, so large base64 strings don't stay in memory. The file keeps them. A recording is a content block of CapyDesk's own, `{type: "audio", mimeType: "audio/wav", data}`, which pi doesn't have.

## Compaction and screenshot pruning

**Compaction** (`capyspark/compaction.ts`, pi's prompts, constants and algorithms):

- **When.** The context is compacted when its projected size passes the model's window minus `reserveTokens` (16384). The check runs before a run and between turns (`prepareNextTurn`); an overflow also triggers it.
- **What.** The newest ~`keepRecentTokens` (20000) stay as they are. The older part is summarized by the model into a structured checkpoint, with tool results shortened and images left out.
- **Storage.** The result is a `compaction` entry with the summary, the first kept entry, `tokensBefore` and the system message in effect, and the context is rebuilt from it.
- **Failures** use pi's wording: "Auto-compaction failed: …" or "Context overflow recovery failed: …".
- **Settings.** `settings.json` `compaction.enabled` turns it off.

**Screenshot pruning** (`capyspark/pruning.ts`) changes only what is sent, never the file.
- Only the newest tool-result images are sent; older ones become a line of text.
- With K = 3, nothing is pruned below 6 results with images. From then on the oldest multiples of 3 are pruned, so between 3 and 5 stay, and the request prefix (and the provider's cache) changes only every few screenshots.
- `releasePrunedScreenshots` also drops the pruned base64 from memory.

`settings.json` `images.blockImages` replaces every image with a note.

**Recordings** of voice messages are pruned the same way (`releaseOldRecordings`): past 6 of them, or 10 MB of base64, the oldest go until 3 (5 MB) are left; the newest message always keeps its own. Their transcripts stay in the text. For compaction a second counts as 32 tokens.

## Skills and prompt templates

**Skills** (`capyspark/skills.ts`, pi's discovery, validation and format):
- **Sources.** Skills load from the profile's library skills (`<stateDir>/skills/<name>/`, passed as `skills.dirs`) and, unless `installedSkills` is off, from the CapySpark directory's `skills/` and `~/.agents/skills`.
- **Format.** A skill is a directory with `SKILL.md`: YAML frontmatter with `name` and `description`, then the body.
- **Use.** The system prompt lists each skill's name, description and file location, and the model reads the file when a task matches. `/skill:name args` in a message expands to the skill's body; if the file can't be read, a notice says so and the message is sent as written (pi's behavior).
- **`disable-model-invocation`** leaves a skill out of the prompt but keeps the command.

**Prompt templates** (`capyspark/prompt-templates.ts`, pi's): `<capySparkDir>/prompts/*.md` with optional frontmatter (`description`, `argument-hint`). A message `/name args` expands the template. Arguments are split as a shell does with quotes, and placed with `$1`, `$@`, `$ARGUMENTS`, `${N:-default}` and `${@:N:L}`.

## Configuration and files

### The CapySpark directory

The CapySpark directory is `<stateDir>/capyspark/` (`capySparkDir()` in `lib/agent/settings.ts`; `CAPYDESK_CAPYSPARK_DIR` overrides). The first start after a rename moves the older directory here: Igor's `<stateDir>/igor/`, or pi's `<stateDir>/pi/` on a state directory that never ran Igor. It is one rename, sessions included, and a link with the old name stays (`igor → capyspark`; an older `pi → igor` link keeps working through it) (`migrateCapySparkDir`).

| File | Read by | Content |
|---|---|---|
| `auth.json` | gateway | Credentials (mode 600) |
| `models.json` | gateway | Custom providers and models (pi's format, `docs/models-configuration.md` in pi's package) |
| `settings.json` | worker, gateway | The keys below |
| `mcp.json` | gateway | MCP servers |
| `AGENTS.md` | worker | Global context file |
| `SYSTEM.md`, `APPEND_SYSTEM.md` | worker | Replace / extend the system prompt (a profile's instructions take precedence) |
| `skills/` | worker | Installed skills |
| `prompts/` | worker | Prompt templates |
| `sessions/` | worker | `main`'s sessions |
| `device-id` | gateway | Installation id for sign-in flows that need one |

`settings.json` keys CapySpark honors (pi's names and defaults; read again on use, so edits apply without a restart):

| Key | Default |
|---|---|
| `compaction.enabled`, `.reserveTokens`, `.keepRecentTokens` | `true`, `16384`, `20000` |
| `retry.enabled`, `.maxRetries`, `.baseDelayMs`, `.maxAgentDelayMs` (session) | `true`, `3`, `2000`, `60000` |
| `retry.provider.maxRetries`, `.timeoutMs`, `.maxRetryDelayMs` (provider SDK) | SDK default, idle timeout, `60000` |
| `steeringMode`, `followUpMode` | `one-at-a-time` |
| `images.autoResize`, `images.blockImages` | `true`, `false` |
| `transport` | `auto` |
| `httpIdleTimeoutMs` (0: none), `websocketConnectTimeoutMs`, `thinkingBudgets` | pi's |

### Per agent

Per-agent locations come from `agentPaths` and `memberPaths` in `lib/agent/profile.ts`. `main` keeps the original locations, which `scripts/test-agent-profile.ts` pins:

| | `main` | other agents | group members |
|---|---|---|---|
| Settings (approval mode, profile) | `agent.json` | `agents/<id>/agent.json` | the agent's |
| Sessions | `capyspark/sessions/--<cwd>--/` | `agents/<id>/sessions/` | `groups/<g>/members/<id>/sessions/` |
| Agent Terminal jobs | `agent-terminal/` | `agents/<id>/agent-terminal/` | under the member directory |
| tmux socket | `capydesk-agent` | `capydesk-agent-<id>` | `capydesk-agent-g-<g>-<id>` |
| Instructions, sandbox `tmp/` and `home/`, browser profile `browser/` | `agents/main/` | `agents/<id>/` | `groups/<g>/members/<id>/` |

### Environment variables

| Variable | Effect |
|---|---|
| `CAPYDESK_CAPYSPARK_DIR` | The CapySpark directory |
| `CAPYDESK_CAPYSPARK_ENTRY`, `CAPYDESK_GATEWAY_ENTRY` | Run another worker or gateway file |
| `CAPYDESK_AGENT_CWD` | The home workspace (default: the home directory) |
| `CAPYDESK_BROWSER` | The Chrome/Chromium for the browser tools (a path or command) |
| `CAPYDESK_BROWSER_ARGS` | Extra browser switches, e.g. `--no-sandbox` |
| `CAPYDESK_BROWSER_TRANSPORT` | `port`: connect over `--remote-debugging-port` instead of a pipe |
| `CAPYSPARK_OFFLINE` | No remote catalog fetches (pi's `PI_OFFLINE`) |
| `CAPYSPARK_NO_RG=1`, `CAPYSPARK_NO_FD=1` | `grep`/`find` use their built-in fallbacks instead of rg/fd |
| `LLAMA_BASE_URL` | The llama.cpp provider's server |

Commands the agent runs see `CAPYSPARK_SESSION_ID`, `CAPYSPARK_SESSION_FILE`, `CAPYSPARK_PROVIDER`, `CAPYSPARK_MODEL`, `CAPYSPARK_REASONING_LEVEL` and `DISPLAY`.

## Tests

Tests use `node:test` through tsx. `npm run test:capyspark` runs `scripts/test-capyspark-*.ts` and `capyspark/*.test.ts`.

| File | Covers |
|---|---|
| `capyspark/pi-parity.test.ts` | 40 scenarios run on pi's own `AgentSession` (built in-process with its SDK, `--no-approve`) and on CapySpark's, against pi-ai's faux provider. They must give the same events and session entries, and the same outcomes for commands sent between runs (`after`). Covers both loops, both queues and their modes, aborts at every stage, retries, automatic and manual compaction, templates, project resources ignored |
| `capyspark/session.test.ts` | The session on its own: persistence, tool runs, steering, retries, turn limits, budgets, inject, approvals, continuing a session, screenshot pruning and image release |
| `capyspark/prompt-templates.test.ts`, `capyspark/images.test.ts` | Ported code against pi's compiled files (imported by path) |
| `scripts/test-capyspark-tools.ts` | The built-in tools, including rg/fd against their fallbacks |
| `scripts/test-capyspark-compaction.ts` | Token estimates, where the cut falls, split turns, repeated compaction, failures |
| `scripts/test-capyspark-gateway.ts` | The gateway: providers from `ModelRuntime`, streaming over the socket, unknown tokens, reconnecting after a restart |
| `scripts/test-capyspark-audio.ts` | Voice messages: which models hear, the request for each provider API, a provider that refuses, a worker with a recording in its session, pruning |
| `scripts/test-capyspark-voice.ts` | Dictation through the gateway: providers that take audio, the requests of each kind |
| `scripts/test-capyspark-mcp.ts` | MCP: configuration and values, OAuth files, exposure and `tool_search`, results, resources, the sandbox, real stdio and HTTP servers |
| `scripts/test-capyspark-documents.ts` | `lib/document/` (XML and ZIP round trips, Word and PowerPoint edits across runs, Excel cells, shared formulas and recalculation, new documents) and the document tools and module |
| `scripts/test-capyspark-browser.ts` | Browser discovery, the URL policy, keys, snapshot rendering, pieces and change lists; with a Chrome or Chromium installed (else skipped), the browser itself, headless, against a local site: reading (shadow DOM, iframes, hidden parts), clicks, a covered element, styled radio buttons, dialogs, forms, refs of an earlier page, new tabs, scrolling, screenshots, long pages, downloads, a browser that dies, the WebSocket transport, and the module's checks before approval |
| `scripts/test-capyspark-process.ts` | Worker and gateway as real processes: gateway death and reconnect, restart, a crash mid-tool, aborts with pending permissions and in flight |
| `capyspark/session-file.test.ts` | Session files under damage and growth (partial lines, long lines, reopening a session that never reached the disk); context files around the state directory; unreadable skills |
| `capyspark/jsonl.test.ts` | Line splitting across chunks and in linear time; requests that time out |
| `scripts/test-capyspark-terminal.ts` | Agent Terminal: stale sessions, abortable waits, background children, aborts by process group, a dead runner, a missing folder, moved files, `DISPLAY` |
| `scripts/test-capyspark-requests.ts` | The HTTP requests sent to each vendor API, against requests recorded from pi (`scripts/fixtures/capyspark-requests/`) |
| `scripts/test-capyspark-conformance.ts` | Events, session entries and history for `PLAN:` scenarios, against pi's (`scripts/fixtures/capyspark-conformance/`) |
| `scripts/e2e-app.ts` (`npm run test:app`) | 18 scenarios through the registry, bridges, desktop and bwrap, against pi's results (`scripts/fixtures/capyspark-app/pi.json`); needs the Ubuntu packages, about a minute |

Two files in `npm run test:agents` cover CapySpark from the server's side: `scripts/test-agent-lifecycle.ts` (a real registry with a stand-in worker, `scripts/fixtures/fake-capyspark-worker.mjs`: deleting while starting, stopping a group while a member starts, a crash mid-run, saving a key while a member waits, a second message right after the first) and `scripts/test-agent-boundary-tools.ts` (the ways around the boundary and the approval modes that review found).

The last three in the table compare with results recorded from pi 1.5.2 before it was removed. They can't be re-recorded: after an intended change, check the difference and update the fixture by hand. A change to `capyspark/loop.ts` or `capyspark/session.ts` should keep `pi-parity` green.

For manual runs, `npm run mock:llm -- --install` adds a scripted OpenAI-compatible model.
- The prompt `演示` tours every tool.
- `PLAN: [{"tool":"bash","args":{"command":"ls"}}, {"say":"done"}]` replays exact steps.

## Extending CapySpark

**A built-in tool.**
1. Write `capyspark/tools/<name>.ts` returning a `ToolDef` with `access`, `approval`, `paths` (if it touches files) and `promptSnippet`.
2. Add it to `createBuiltinTools`.
3. Add its display to `lib/agent/tool-meta.ts`.
4. The boundary checks file tools through `paths()`. Check `checkFileTool` covers the new tool's arguments.

**A module.**
1. Write a `ModuleFactory` in `capyspark/modules/`.
2. Add it to the list in `worker.ts`. The order matters: `beforeToolCall` hooks run in it, and prompt sections follow it.
3. Section names must match `[a-z][a-z0-9_-]*`.

**A protocol command.**
1. Add the type in `lib/agent/capyspark-protocol.ts` and a case in `worker.ts` `handle()`.
2. Add the caller in `lib/agent/bridge.ts`.
3. If the browser sends it, add it to `ClientMessage` in `lib/agent/protocol.ts` and to `parseClientMessage` in `agent-ws.ts`.

**A server request.**
1. Add it to `ServerRequest` / `ServerReply` in `lib/agent/approval-shared.ts` (dependency-free).
2. Answer it in the registry's `serverRequest`.
3. Call it with `host.server(request, fallback, signal)`, so it degrades when no server answers.

Rules:
- `capyspark/` is an ES module package and must not import Next or React. Shared code goes in dependency-free `lib/agent/*` or `lib/workspace/*` modules.
- The model's prompts are in English; user-facing text is in Chinese.

## Troubleshooting

| Symptom | Where to look |
|---|---|
| "模型网关不可用" / "Model gateway service is temporarily unavailable" | The gateway's stderr in the server log; it restarts itself after 1 s and workers retry |
| "没有可用的模型" | No model selected, or its provider has no credentials (settings page, `auth.json`, `models.json`) |
| A change to `capyspark/*` doesn't show | The running worker keeps its code: restart the agent (the server for the gateway or `bridge.ts`) |
| Commands don't run in the sandbox | `npm run desktop:doctor` (bwrap), and whether the agent's boundary is `off` |
| An approval card stays open | The worker cancels its requests on abort, new session and exit; check the bridge log for a worker that exited |
| The desktop turn never comes | Someone took over the desktop (`take_over`); hand it back, or abort the run |
| `[capyspark] …` lines in the server log | The worker's stderr: uncaught errors, module errors, failed hides |
| No browser tools | `npm run desktop:doctor` shows the browser found (none, or Ubuntu's snap, which fails in containers); `scripts/install-ubuntu-deps.sh --chrome` |
| "The browser exited while starting" | Its last stderr lines are in the error; a sandbox error needs `CAPYDESK_BROWSER_ARGS=--no-sandbox` |
