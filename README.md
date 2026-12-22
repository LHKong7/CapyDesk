# CapyDesk

![CapyDesk’s flame-topped capybara at a keyboard beside chat and terminal windows](public/brand/capydesk-cover-flame.jpg)

A general-purpose AI agent that works on a real Ubuntu desktop while you watch
and steer it from a chat.

`CapyDesk` is a Next.js app. On an Ubuntu machine it starts a virtual desktop
with no monitor or GPU (Xvfb draws into RAM, Xfce runs on top, x11vnc serves the
framebuffer) and streams it to your browser with
[noVNC](https://github.com/novnc/noVNC). Next to it is a chat with the agent,
which runs on CapySpark, CapyDesk's own agent runtime modeled on the
[pi](https://github.com/earendil-works/pi) agent. The agent's shell commands run
in a visible "Agent Terminal" window, and it can see the screen and use the
mouse and keyboard. You see every step live, can interrupt or redirect it, and
can take over the desktop at any time.

```
 Browser:  chat panel ──── WS /agent ────┐      desktop (noVNC) ── WS /websockify ──┐
                                         ▼                                          ▼
 server.ts:  AgentBridge ⇄ CapySpark (capyspark/worker.ts) ⇄ model gateway    VNC proxy ⇄ x11vnc
                                 │  bash → tmux "Agent Terminal" window              │
                                 │  screenshot / click / type → xdotool, ImageMagick │
                                 ▼                                                    ▼
                      Virtual desktop DISPLAY=:99  (Xvfb + Xfce, rendered on the CPU)
```

Design notes (Chinese): [docs/agent-design.md](docs/agent-design.md); CapySpark, the agent runtime: [docs/agent-runtime-design.md](docs/agent-runtime-design.md) (design, Chinese) and [docs/capyspark.md](docs/capyspark.md) (technical reference, English).

## Requirements

- Ubuntu 22.04 or 24.04 (Debian should work too)
- Node.js 22.19 or newer
- System packages: `xvfb`, `x11vnc`, `dbus-x11`, a desktop session (Xfce by
  default), and for the agent `tmux`, `xdotool` and `imagemagick` (and
  `poppler-utils` to read PDFs; optionally Chrome or Chromium for the browser
  tools)
- An API key for a model provider. Operating the desktop needs a model that
  accepts images; Claude is recommended.

## Quick start

```bash
# 1. System packages (Xvfb, x11vnc, Xfce, tmux, xdotool, ImageMagick).
#    Use --minimal for Openbox + xterm instead of Xfce; add --chrome for
#    Google Chrome (the agents' browser tools; Ubuntu's chromium is a snap).
sudo ./scripts/install-ubuntu-deps.sh

# 2. Node dependencies
npm install

# 3. Check that everything is in place
npm run desktop:doctor

# 4. Start the web app and open http://localhost:3000
npm run dev
```

On first use the chat asks for an API key (stored in `.capydesk/capyspark/auth.json`,
mode 600). You can instead export the provider's variable before starting, for
example `ANTHROPIC_API_KEY`. The desktop starts automatically with the agent.

The API Key panel includes the built-in providers of pi's model layer, which
CapySpark uses, including Kimi, Moonshot, MiniMax, Qwen, Z.AI, NVIDIA, Together,
Fireworks, Cerebras and Hugging Face. Pick a provider and save its key; its
models appear right away. Providers with a subscription sign-in (OAuth) offer
**订阅登录** there. Providers that need extra cloud configuration still need
pi's provider-specific setup (environment variables of the server).

Choose **自定义接口** for an OpenAI Chat Completions, OpenAI Responses,
Anthropic Messages or Google Gemini compatible endpoint. Enter a unique
provider ID, its Base URL and the exact model ID. For example, Ollama can use
`http://127.0.0.1:11434/v1` with an installed model ID and **无需 API Key**.
The URL must be reachable from the server running CapyDesk: `127.0.0.1`
refers to that server, not to the computer viewing the page. The local model
server must already be running and support tool calls. Enable image input
only for vision-capable models; desktop screenshots require that capability.

Custom model definitions are kept in the CapySpark directory's
`models.json`; credentials stay in `auth.json` with mode 600 and are never
returned to the browser. Saved models can be selected for editing, and
leaving the key blank preserves the existing credential. Models with the
same provider ID share its credential; use separate IDs for different
accounts. Adding a model preserves the other providers and models. The
no-key option supplies a non-secret placeholder for compatible local servers
that ignore authentication. Saving selects the custom model, so wait for any
current task to finish first.

You can also start the desktop from the CLI before opening the page. The UI
picks up whatever is running:

```bash
npm run desktop:start
```

## The agent

<img src="public/brand/capyspark-mascot-flame.png" alt="CapySpark, a waving capybara with a small flame on its head" width="240" />

CapySpark's mascot is the default agent avatar. Custom emoji still take precedence;
clear the avatar field in agent settings to use CapySpark again.
The [brand assets](docs/brand/README.md) include transparent PNGs and terminal-friendly ASCII art.

Each agent is a CapySpark process (`capyspark/`). CapySpark is CapyDesk's own agent
runtime, modeled on [pi](https://github.com/earendil-works/pi): the same agent
loop, file and shell tools, skills, session files and compaction, and pi's
model layer, so the same providers and models work. One model gateway process
holds the stored credentials and makes the model calls for every agent, so
the agent processes don't load them. Its tools:

| Tool | What you see on the desktop |
| ---- | --------------------------- |
| `bash` | The command and its output in the **Agent Terminal** window (tmux) |
| `read` / `write` / `edit` | A `[read]`/`[write]`/`[edit]` line in the Agent Terminal, with a diff for edits |
| `read_document` / `edit_document` / `edit_spreadsheet` / `create_document` | Word, Excel, PowerPoint and PDF files (below), with the changes in the Agent Terminal |
| `screenshot` | The agent looks at the screen (the image appears in the chat) |
| `click`, `type_text`, `press_keys`, `scroll`, `drag`, `move_mouse` | The real pointer and keyboard; the page overlays a ripple at the target and a caption |
| `open_app` | The application window opens |
| `wait` | Waits for something to load, then looks again |
| `browser_navigate`, `browser_snapshot` | The agent's own Chrome window opens a page; the agent reads it as text, with refs like `[e12]` for links and controls |
| `browser_click`, `browser_type`, `browser_select`, `browser_press`, `browser_scroll` | The page reacts in that window; the real pointer and keyboard stay untouched |
| `browser_screenshot`, `browser_tabs` | The visible part of the page as an image; the browser's tabs |

Screenshots are scaled to fit 1280×800. The model gives coordinates in
screenshot pixels and the tools map them back to the desktop.

**Browser.** With a Chrome or Chromium installed (`--chrome` above, or
`CAPYDESK_BROWSER`), every agent gets its own browser, driven over the Chrome
DevTools Protocol: pages are read as text and acted on by element, which is
faster and cheaper than screenshots and clicks, and it needs no desktop turn.
The window shows on the agent's desktop; agents without a desktop get a
headless one. Each agent keeps its own browser profile (cookies, sign-ins) in
its directory, and downloads land in its primary workspace's `downloads/`.
Only http, https and about:blank can be opened (not local files or browser
pages), and opening a page, clicking, typing, choosing and pressing keys go
through the approval mode like the desktop's actions; the approval card names
the element (e.g. `button "Place order"`). JavaScript dialogs are answered
(alerts accepted, confirmations cancelled) and file uploads are not supported.

**Documents.** Attach files in the chat (the paperclip, paste, or drag them
in): images go to the model, other files are saved in the agent's working
directory under `uploads/` and the message says where. Agents read Word,
Excel, PowerPoint and PDF files as text and change Word, PowerPoint and Excel
files in place, keeping their formatting: replace or insert paragraphs (with a
style such as "Heading 2"), add or remove table rows, set cells and formulas,
append rows. They also create Word documents from Markdown and workbooks from
rows. The file panel previews these files and downloads any file. This needs
no Office or LibreOffice (`lib/document/`); reading PDFs needs `pdftotext`
(`poppler-utils`, installed by the install script).

**Voice and images.** When the chat's model hears (Gemini, Qwen-Omni, GPT
audio, Voxtral; the model list marks them), the microphone button sends the
recording itself, together with its transcript, and the chat can play it back.
Images go to models that see; for others they are saved to the working
directory and the chat says so. For a custom endpoint, tick what its model
takes. If a provider refuses a recording, the message is sent as text.

**Voice input.** With other models, and in group chats, the microphone turns
speech into text. By default it uses the browser's own speech recognition
(Chrome, Edge, Safari; text appears as you speak, and Chrome's needs Google's
servers). In the model service settings (语音输入) you can instead have a multimodal
model listen to the recording — GPT-4o audio, Gemini, Qwen-Omni or any
OpenAI-compatible endpoint, with a key already configured there — or a
speech-to-text model such as Whisper. The microphone needs the page to be
opened over HTTPS or on localhost.

Earlier versions ran the pi agent itself (with an extension for CapyDesk).
CapySpark replaced it and pi was removed; conversations, settings, keys and skills
carry over (a `.capydesk/pi` directory, or `.capydesk/igor` from when
CapySpark was called Igor, is moved to `.capydesk/capyspark` on the first
start). Before the switch, every scenario of the app was run on both
and gave the same results; those results are kept as the tests' reference
(`npm run test:app`).

In the chat you can:

- **Steer or queue** while it runs: messages either interrupt after the current
  step or wait until the task is done. **Stop** aborts the run.
- **Take over** the desktop (every agent using it is paused and the view
  becomes interactive), then **hand back**. The agents are asked to re-check
  the screen before continuing.
- Pick the **model** and the **approval mode**, start a **new conversation**,
  and manage **API keys**.
- Open **earlier conversations** (the history button): they are listed
  newest first, titled by their first message or a name you give, searchable
  by what you and the agent said, and the agent continues an opened one with
  its context.
- Open the **run report** of any message you sent: every step with its
  result, approval and screenshots, the files it wrote, time, tokens and
  cost, and the answer. Export it as HTML or Markdown, or create a read-only
  **share link** (`/share/<id>`, valid 1, 7 or 30 days, deletable; it needs
  no sign-in, so send it only to people you trust).

### Agents and skills

Create as many agents as you like from the **+** in the agent list, starting
from a template (desktop assistant, web researcher, developer, read-only
advisor, blank). Each agent has its own conversations, model, approval mode
and settings: instructions appended to (or replacing) the system prompt,
tools, whether it uses the shared desktop, a dedicated desktop of its own or
none, skills, thinking level and workspaces. Agents run side by side; those on the shared desktop take
turns with the mouse and keyboard, and the desktop view marks which agent is
doing what. Approvals from agents you aren't looking at collect in the inbox
in the chat header.

The **技能库** (skill library) holds [Agent Skills](https://agentskills.io/specification):
write one in the editor or upload a `.zip` with a skill folder (or a single
`SKILL.md`), then tick it in an agent's settings. How many agents can run at
once follows the machine's memory (4 on a 2 GiB server); set
`CAPYDESK_MAX_RUNNING_AGENTS` to override.

**工作区** (workspaces) are the folders agents work in. A new agent gets a
folder of its own under `.capydesk/workspaces/`; you can also attach an
existing directory (a git checkout, say) under your home directory, give an
agent extra workspaces read-only or writable, and share one workspace between
agents. The **文件** tab next to the desktop browses the selected agent's
workspaces: view text, Markdown and images, drag files in to upload, create
folders, rename and delete (into the workspace's trash). The default agent
keeps working in `CAPYDESK_AGENT_CWD` (your home directory) as before.

Each agent has a **边界** (boundary). New agents use 越界写需确认: writing
outside their writable workspaces needs your approval every time (even in
完全放行 mode), CapyDesk's own state directory (API keys, other agents'
sessions) is off limits, and shell commands run in a
[bubblewrap](https://github.com/containers/bubblewrap) sandbox where only the
workspaces can be written. 严格 also refuses reading anything outside the
workspaces and hides the home directory from commands. 不限制 (the default
agent, and agents from before workspaces) checks nothing. In a group every
member works under at least 越界写需确认, since other members' messages can
carry text injected from web pages or files; the group settings can choose
another mode or keep each agent's own. Without a usable
`bwrap` (`npm run desktop:doctor` tells you), the file checks still apply and
the settings show that commands aren't sandboxed. Apps opened on the desktop
are never sandboxed, so with a boundary opening an app asks first (allow it
once or for the session), except apps you list in the agent's settings, such
as `firefox`; for real isolation still run CapyDesk as a dedicated user, in a
container or a VM. An explicitly [signed sudo command](#optional-sudo-approvals-on-linux)
runs as root outside all of these workspace restrictions.

#### Sandbox

The sandbox is [bubblewrap](https://github.com/containers/bubblewrap), which
needs unprivileged user namespaces. `npm run desktop:doctor` says whether it
can run; when it can't, the chat shows an amber banner for every agent with a
boundary. Common causes:

- **Not installed**: `sudo apt-get install bubblewrap` (the Ubuntu installer
  script does this).
- **Docker**: the default seccomp profile blocks creating namespaces. Run the
  container with `--security-opt seccomp=unconfined`, and on hosts using
  AppArmor also `--security-opt apparmor=unconfined`. Both loosen the
  container's own confinement, so prefer a dedicated VM if that matters.
- **Ubuntu 23.10 and later**: AppArmor restricts unprivileged user
  namespaces. Either give `bwrap` an AppArmor profile that allows them, or
  turn the restriction off with
  `sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0` (for every
  program, so a profile is the tighter fix).

Restart the CapyDesk server afterwards; it checks once when it starts.

The file panel shows who changed each file last (an agent, a group member, or
you) and refreshes when agents change files; tool cards name files as
"workspace / path". When two agents work on the same file, an agent that wants
to overwrite a file someone else changed since it last read it is told to read
it again first.

Workspaces CapyDesk created keep **versions** (switch them on for attached
folders in the workspace page; needs `git`): each agent run that changed
files becomes a version in a separate history (`.capydesk/workspaces/<id>/history.git`,
never your own `.git`). The chat offers 撤销这一轮的修改 after a run (it
lists who changed those files since and asks before undoing their changes too), and
the file panel's 版本 view lists every run with its files, shows a file's
older versions and restores them. Undoing is itself a version, so it can be
undone too. Versions are kept for 30 days by default (7 days to forever per
workspace; the newest 20 always stay), and the workspace page shows how much
space each history takes.

**群组** (groups) let several agents work together. Create a group in the
left column, pick its members and a host (or start from a template: 调研写作,
开发小组 or 方案评审 create their member agents in the same step), and chat: a message that mentions
`@名称` goes to those members, anything else to the host; members can hand
work to each other with `@`. Each member works in its own session for the
group (separate from its private chat); 查看工作过程 opens it, and approvals
arrive in the inbox as usual. A user message triggers at most a set number of
member replies (6 by default) and @ chains stop after 4 levels, so agents
can't keep replying to each other; ■ stops the whole group. Members share a
group workspace (a new folder per group, or one you pick) with a `NOTES.md`
for conclusions and to-dos, the group's own extra workspaces and skills, and
the group's goal in their instructions; their own workspaces stay out unless
the group settings allow them. A group can also have every member answer in
turn. When the machine can't run another agent, a member waits for a free
slot (等待运行名额) instead of failing, and members leave the last slot free
so your private chats can always start. The rail shows unread messages per
group. Each answer shows the tokens and cost of the run behind it, each round
its total, and a group can have a per-round budget (tokens or US dollars):
once a round has used it, no new answers start until you reply. 新话题 starts
every member's group conversation over (their old sessions go to the trash);
the group's messages, workspace and NOTES.md stay. File names in members'
answers are links that open the file in the 文件 tab.

### A browser for browser-harness

[browser-harness](https://github.com/browser-use/browser-harness) lets an
agent drive Chrome by writing short Python scripts. CapyDesk can give an agent
such a browser through a **browser gate**: a small process of its own that
keeps a headless Chrome for that agent and passes the agent's Chrome DevTools
Protocol traffic on, refusing what would get around the agent's boundary:
opening local files, uploading files from outside its workspaces and `/tmp`,
choosing where downloads go, reading every cookie, and browser-wide commands.
The gate's address carries a token and is written into the agent's sandbox
`/tmp`, so other agents with a boundary can't use it. Design:
[docs/browser-gate-design.md](docs/browser-gate-design.md). The gate is new:
its tests use a CDP client of their own, and the whole path with
browser-harness on Ubuntu is still to be tried out.

It needs an agent with a boundary (越界写需确认 or 严格; not the default
agent), a working `bwrap` (`npm run desktop:doctor`), a Chrome that isn't a
snap (`--chrome` above) and Python 3.11 or newer (or
[uv](https://docs.astral.sh/uv/)) for browser-harness. Install browser-harness
and the `bh` command the agent calls once for the machine:

```bash
sudo ./scripts/install-browser-gate.sh
```

It puts a pinned browser-harness (`BROWSER_HARNESS_VERSION`) in
`/opt/browser-harness` and `bh` in `/usr/local/bin`. Then set the agent's
浏览器 to browser-harness in its settings. CapyDesk runs the agent's gate from
then on (also after a restart), takes away its `browser_*` tools and gives it
the built-in browser-harness skill; consider 智能体自审 too, so the reviewer
sees each script the agent runs. The same settings show whether the gate runs,
why it can't (no bubblewrap, no Chrome, …), whether its Chrome is up and
browser-harness is connected. The gate's Chrome counts towards the machine's
browsers (`CAPYDESK_MAX_BROWSERS`). In groups and scheduled tasks the agent
keeps CapyDesk's browser tools.

Signing in to sites is up to you: 登录网站 in the agent's settings opens a
window of its browser on the desktop (take over first if agents are working
there) and keeps the agent out until you close it, press 登录完成, or 30
minutes pass. Sign-ins stay in `.capydesk/agents/<id>/harness-browser/`, and
the agent can use every one of them, so sign in only where it should act.

Chrome closes after 15 minutes without requests (`CAPYDESK_BROWSER_GATE_IDLE`)
and starts again with the next `bh` call; downloads land in the agent's
primary workspace's `downloads/`. The gate logs into the server's log
(`[browser-gate <id>]`), and `npm run browser-gate -- status <agent id>` asks
it directly. Agents without a boundary (the default agent among them) can read
the gate's address too, as they can read CapyDesk's state directory.

To run a gate outside CapyDesk instead, as a systemd service, give the
installer the agent's id (`sudo ./scripts/install-browser-gate.sh <agent id>
--now`, after `npm run build`) and keep the agent's 浏览器 on CapyDesk's
tools: the script lists what to change by hand. Without systemd,
`npm run browser-gate -- run <agent id>` runs one in a terminal.

### Approval modes

| Mode | Behavior |
| ---- | -------- |
| 我来审批 (user, default) | Risky actions (bash, file changes, opening apps, clicks, typing, keys, drags, opening and acting on web pages, unknown tools) wait for your approval in the chat: allow once, allow that kind for the session, or deny. Read-only actions run directly. |
| 智能体自审 (agent) | The current model reviews bash, file changes, `open_app`, typing, the browser's page actions (with the element they act on) and unknown tools against your recent requests and allows or denies each one with a reason. A long action (a large file write, say) is reviewed in parts and runs only if every part is allowed. If a review fails, you are asked instead. |
| 完全放行 (auto) | Ordinary tools run directly. The sudo tool still requires your signature for each request. |

Every decision appears as a badge on the tool card. The mode applies to the
next tool call immediately.

Conversations are stored in pi's session format in `.capydesk/capyspark/sessions`
(other agents: in their own folders). After a restart
the chat continues the latest one. **浏览历史** opens an older page; use **更早**
and **更新** to navigate, or **返回最新** to follow live messages again. Sending a
message returns to the live conversation. Approvals remain available while
reading history.

### Optional sudo approvals on Linux

An agent can ask to run any non-interactive Bash command as root on the
CapyDesk host. This is off by default and available in direct chats only.
Groups, tasks, board runs, copies of an agent and self-tests do not inherit it.
Keep the CapyDesk service account unprivileged. The installer adds a local
systemd socket and a separate verifier, leaving sudoers unchanged.

1. Use a trusted browser outside the agent's desktop. Open CapyDesk over
   HTTPS or localhost. Protect access to the app and keep the deployed UI
   out of agent-writable directories. Scripts running on this origin can
   use the browser's signing key.
2. In the agent's settings, allow the terminal tool, check **允许此 Agent
   申请执行 sudo 命令** and choose **生成设备密钥**. Verify the Linux service
   account, copy the installation command and save the settings.
3. A server administrator must review and run the copied command once from
   a trusted release directory that the agent cannot edit. It runs
   `sudo bash scripts/install-sudo.sh --user anywhere --public-key <device-public-key>`.
   Keep the printed host ID for comparison with the approval card. Only the
   public key goes to the host. One browser profile is paired per host and
   shared by the enabled agents. Pairing again replaces the previous key
   and stops pending and active commands.

The installer needs systemd and Node.js 22.19 or later. It prefers a
root-owned Node installation. For a user-managed Node, it verifies a private
copy against the pinned Linux x64 v22.23.5 binary digest. For another build,
pass `--node-sha256` with the digest of `bin/node` from a verified distribution.

Check the host ID, agent, reason and entire command before clicking
**签名并批准一次**. The signature expires after two minutes and covers the
command text. Referenced files and downloads can still change. Bash starts
in `/` outside workspace restrictions, with a ten-minute limit. The last
50 KiB of combined output goes to the model and chat history. Avoid commands
that print secrets. Cancelling a running command cannot undo completed changes.

Disable the option to revoke one agent's access. To revoke the pairing
for the whole host, run `sudo bash scripts/install-sudo.sh --uninstall`.
Inspect the verifier's audit records with
`sudo journalctl -u 'capydesk-sudo@*.service'`. They include request IDs,
agent IDs, command hashes and exit codes.

### Scheduled tasks

**定时任务** in the agent list lets an agent work while you are away. A task
is a prompt for one agent, started:

- on a **schedule** (five-field cron in the server's local time, e.g.
  `0 9 * * 1-5`; runs missed while the server was down are not made up),
- by a **webhook**: `POST /api/hooks/<task id>` with
  `Authorization: Bearer <token>` (shown once, regenerable; only its hash is
  stored). The body, up to 64 KiB, is given to the agent as data. With an
  access code set, tokens are accepted only over HTTPS or from the machine,
- when a **new file** lands in a workspace folder (each file once it has
  stopped changing; files already there, and files the task itself wrote,
  don't count),
- or by hand.

Each task runs in its own instance of the agent (the agent's model, tools,
approval mode and budget; its own conversations and terminal), one run at a
time with a short queue. When nobody is watching, approvals are refused and
recorded with the run (or, if you choose, wait in the inbox). Every run is
recorded with its status, summary and usage, and opens as a run report.

```bash
curl -X POST http://127.0.0.1:3000/api/hooks/<task id> \
  -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '{"ticket": 42}'
```

### Usage and budgets

**用量** in the agent list shows what the models used: totals, a daily chart
and breakdowns by agent, model and source (chat, group, task, test), from
every reply's usage (kept in `.capydesk/usage/`). In an agent's advanced
settings you can give it a daily and monthly budget in dollars and/or
tokens, over all its work: once a limit is used up it starts nothing new,
and a run ends after the turn that uses up what was left. Models without
prices (local ones) count tokens only.

### Testing an agent

The flask button in the chat header (or **测试** in the agent settings) tests
the selected agent in a throwaway copy of it: its configuration (model and
key, workspaces, skills, desktop programs, sandbox, MCP servers), then every
tool it has, called once by a built-in scripted model (no tokens), and,
optionally, a small task for its own model. The copy has its own scratch
workspace and session and is deleted afterwards, so the agent's chats and
files are untouched. From a terminal, with the server running:

```bash
npm run agent:test -- --all --model
```

What agents can do, and the latest test results: [docs/agent-capabilities.md](docs/agent-capabilities.md).

### Try it without an API key

`scripts/mock-llm.mjs` is a stand-in model: an OpenAI-compatible endpoint
that replays scripted tool calls. Everything else is real: CapySpark, the tools,
approvals and the desktop. Only the model's decisions are canned.

```bash
npm run mock:llm -- --install   # registers mock/mock-agent in .capydesk/capyspark, then serves on :4010
```

Start (or restart) `npm run dev` in another terminal, pick **mock-agent** in the
chat if it isn't selected, and send:

- `演示`: a guided tour that uses every desktop tool. It looks at the screen,
  runs commands in the Agent Terminal, writes and edits a file, opens the file
  manager and a terminal, types, and right-clicks.
- `PLAN: [{"tool":"bash","args":{"command":"ls"}}, {"say":"done"}]`: exact steps
  of your own. Each step is `{"tool", "args"}` or a final `{"say"}`.

In 智能体自审 mode the mock reviewer denies actions containing `rm -rf` or
`DENY` and allows the rest. Options: `--port`, `--delay <ms>` (pause before each
reply, default 500).

## CLI

```bash
npm run desktop -- <command> [options]
```

| Command       | What it does                                                    |
| ------------- | --------------------------------------------------------------- |
| `start`       | Start Xvfb, the desktop session and x11vnc (no-op if already running) |
| `stop`        | Stop all desktop processes                                      |
| `restart`     | Stop, then start with new options                               |
| `status`      | Show pids, display and resolution (`--json` for scripts)        |
| `logs [name]` | Show recent output of `xvfb`, `session` or `vnc`                |
| `doctor`      | Check that the required system packages are installed           |

Examples:

```bash
npm run desktop -- start --resolution 1600x900
npm run desktop -- restart --session openbox --resolution 1280x720x16
npm run desktop -- start --password 'change-me'
npm run desktop -- logs session --lines 100
```

Shortcuts: `npm run desktop:start`, `desktop:stop`, `desktop:status` and
`desktop:doctor`.

The browser gate has a command of its own, `npm run browser-gate -- run|login|status|stop <agent id>`
(CapyDesk runs the gates of agents set to browser-harness itself); see
[A browser for browser-harness](#a-browser-for-browser-harness).

The desktop runs on its own, separate from the web server. Restarting or
stopping `npm run dev` leaves it running. Stop it with
`npm run desktop:stop` or the ■ button in the UI.

## Configuration

Every CLI flag has a matching environment variable. The web server reads the
same variables, for example when you click Start in the UI.

| Variable                   | Default            | Description                                                     |
| -------------------------- | ------------------ | --------------------------------------------------------------- |
| `CAPYDESK_DISPLAY`         | `:99`              | X display number of the virtual desktop                         |
| `CAPYDESK_RESOLUTION`      | `1920x1080x24`     | `WIDTHxHEIGHT[xDEPTH]`, where depth is 16 or 24                 |
| `CAPYDESK_SESSION`         | `auto`             | `auto`, `xfce`, `lxqt`, `mate`, `openbox`, `fluxbox`, `xterm`, or any shell command (CLI and env only) |
| `CAPYDESK_VNC_PORT`        | `5900 + display`   | Local x11vnc port, always bound to 127.0.0.1                    |
| `CAPYDESK_VNC_PASSWORD`    | none               | Require a VNC password. Classic VNC auth uses only the first 8 characters |
| `CAPYDESK_STATE_DIR`       | `./.capydesk`      | Where pid files, logs and agent settings are kept               |
| `CAPYDESK_AGENT_CWD`       | your home directory | Working directory of the default agent (the built-in 主目录 workspace) |
| `CAPYDESK_WORKSPACE_ROOTS` | your home directory | Directories (separated like `PATH`) under which existing folders can be attached as workspaces |
| `CAPYDESK_BROWSER`         | the first found    | Chrome/Chromium for the browser tools: a path or command. Otherwise `google-chrome`, `google-chrome-stable`, `chromium`, `chromium-browser`, `microsoft-edge` on `PATH` (a deb build before Ubuntu's snap wrapper) |
| `CAPYDESK_BROWSER_ARGS`    | none               | Extra Chrome switches, e.g. `--no-sandbox` where Chrome's sandbox can't run (some containers) |
| `CAPYDESK_BROWSER_TRANSPORT` | `pipe`           | `port` connects over `--remote-debugging-port` and DevToolsActivePort instead of a pipe (a local port other processes could use) |
| `CAPYDESK_BROWSER_GATE_IDLE` | `15`             | Minutes without requests before a browser gate closes its Chrome (`0`: never); see [A browser for browser-harness](#a-browser-for-browser-harness) |
| `CAPYDESK_CAPYSPARK_DIR`        | `./.capydesk/capyspark` | CapySpark's directory: `auth.json`, `models.json`, `settings.json`, `mcp.json`, `AGENTS.md`, `skills/`, sessions. A `.capydesk/igor` (or `.capydesk/pi`) from an older version is moved here on the first start |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, … | none | Provider API keys, read by the model gateway (and left in the agents' environment) |
| `CAPYDESK_AUTOSTART`       | off                | `1` makes the web server start the desktop when it boots        |
| `CAPYDESK_ACCESS_CODE`     | none               | Require this code (at least 8 characters) to use the web UI; see [docs/remote-access.md](docs/remote-access.md) |
| `CAPYDESK_SESSION_DAYS`    | `7`                | How long a login lasts                                          |
| `CAPYDESK_TRUST_PROXY`     | off                | Trust `X-Forwarded-*` from any peer (a reverse proxy on another machine); a proxy on this machine is trusted anyway |
| `CAPYDESK_ALLOW_HTTP_LOGIN` | off               | Accept the access code over plain HTTP from other machines (trusted networks only) |
| `CAPYDESK_MAX_RUNNING_AGENTS` | from memory     | How many agents may run at once (4 on 2 GiB, 16 on 4 GiB); idle ones are stopped to make room, and when memory runs low |
| `CAPYDESK_MAX_DESKTOPS`    | from memory        | How many dedicated desktops may run at once (none on 2 GiB, 4 on 4 GiB) |
| `CAPYDESK_MAX_BROWSERS`    | from memory        | How many agents' browsers (browser tools) may run at once (1 on 2 GiB, 6 on 4 GiB) |
| `CAPYDESK_DEDICATED_SESSION` / `CAPYDESK_DEDICATED_RESOLUTION` | `openbox` if installed / `1280x800x24` | Session and size of dedicated desktops |
| `CAPYDESK_ALLOWED_ORIGINS` | none               | Extra allowed browser origins, comma-separated (e.g. behind a proxy on another host) |
| `CAPYDESK_ALLOWED_HOSTS`   | none               | Host names (besides localhost and IP addresses) this server may be reached by, comma-separated, e.g. a reverse proxy's domain |
| `HOST` / `PORT`            | `127.0.0.1` / `3000` | Where the web server listens                                  |

With `auto`, the first installed session wins, in this order: Xfce, LXQt,
MATE, Openbox, Fluxbox, xterm.

## Production

```bash
npm run build
CAPYDESK_AUTOSTART=1 npm start
```

For a small-memory build machine, use `npm run build:low-memory`. It generates
Next's route types, runs the full TypeScript check in a separate process, and
only then builds the production bundle. This releases the type checker's
memory before loading Turbopack. The bundle phase uses one static-generation
worker, worker threads for build plugins, and no persistent Turbopack build
cache. A failed type check stops the build; the normal `npm run build` retains
Next's integrated type check. Do not set the runner's internal
`CAPYDESK_BUILD_TYPECHECKED` flag yourself.

This reduces the build peak, but is not a limit on total process memory.
On a 2 GiB server also running the desktop, build on a separate Linux machine
with the same architecture, or enforce resource limits on the entire build
process group. A Node heap limit alone does not cover Turbopack's native
allocations or child processes. Run `npm run lint`, `npm run test:providers`,
`npm run test:memory`, `npm run test:history`, `npm run test:agents` and
`npm run test:capyspark` before deployment (and, on a machine with the desktop
packages, `npm run test:app`).

Production runs the server, CapySpark and its model gateway from the bundles
the build writes to `build/` (`build/server.mjs`, `build/capyspark/`), without
tsx: about 80 MB less for the server and 60 MB less per agent than running the
TypeScript sources. For a lightweight desktop, install with `--minimal`
and set `CAPYDESK_SESSION=openbox` and `CAPYDESK_RESOLUTION=1280x720x24`.
The web UI's **服务器默认** resolution respects that setting; an explicitly
selected or previously saved resolution takes precedence.

### On a 2 GiB machine

Measured with the production build (Node 22): the server about 100–120 MB,
the model gateway about 170 MB, each idle agent about 80 MB, an agent's
browser 250–400 MB; the desktop (Xvfb, the session, x11vnc) and the system
take the rest of the 1152 MiB `MEMORY_BUDGET.base`. So:

- **Don't run `npm run dev` there.** Development mode compiles the UI in the
  server (about 700 MB before any agent) and runs every agent from the
  TypeScript sources (about 140 MB each instead of 80). Build (on another
  machine, or with `build:low-memory`) and use `npm start`.
- Use Openbox (`--minimal`, `CAPYDESK_SESSION=openbox`) rather than Xfce.
- The limits keep 256 MiB free: 4 agents, 1 browser, no dedicated desktop.
  When available memory drops under 512 MiB anyway (a build in the Agent
  Terminal, a heavy page), the server stops idle agents at once, those with a
  browser first.
- If memory still runs out, Linux's OOM killer takes an agent's processes
  (its commands, browser, MCP servers, apps it opened) before the server, the
  model gateway or the desktop: agents raise their `oom_score_adj` to 500.
  The chat reports the stopped agent and goes on with the next message.
- A swap file (1–2 GB) turns short peaks into slowness instead of a killed
  process.

Chat streaming omits repeated end-of-turn message batches, retains one latest
state in background tabs, and reconnects clients whose outgoing stream is
backed up. The server and browser retain a recent window of about 40 messages
or 1 MiB of text, plus one older page in the browser. Tool-call groups and
active messages stay intact, so a single large group can exceed those limits.
History pages are read backwards from the session file, following its active
branch, instead of loading the entire conversation through RPC.

Screenshots are served on demand from private files under
`CAPYDESK_STATE_DIR/history-images`; WebSocket messages carry URLs instead of
base64 image copies. Session history and original screenshots are preserved.
CapySpark keeps only what the model still sees in memory: older screenshots are
replaced by a note in batches, and everything before a compaction is released,
so an agent's memory stays bounded in a long session. Desktop log reads inspect
at most the last 256 KiB instead of loading the entire log file.

## Accessing it from another machine

Anyone who can open this page controls the desktop and the agent, and through
them a shell on the server. For that reason the server listens on `127.0.0.1`
by default.

- **Recommended: SSH tunnel.** Run `ssh -L 3000:localhost:3000 you@server`,
  then open http://localhost:3000 on your laptop.
- **From the internet (a cloud server, a phone):** set an access code and
  put the server behind an HTTPS reverse proxy on the same machine, such as
  Caddy:

  ```bash
  CAPYDESK_ACCESS_CODE="$(openssl rand -base64 18)"   # keep it; at least 8 characters
  CAPYDESK_ALLOWED_HOSTS=desk.example.com CAPYDESK_AUTOSTART=1 npm start
  ```

  Every page, API call, screenshot and WebSocket then needs a session. The
  browser gets one from a mobile-friendly login page by entering the code,
  and keeps it for 7 days (`CAPYDESK_SESSION_DAYS`). The code is only
  accepted over HTTPS or from the machine itself, and wrong codes are
  rate-limited. The proxy must forward WebSocket upgrades on `/websockify`
  and `/agent` and set `X-Forwarded-For` and `X-Forwarded-Proto`. Setup,
  design and limits: [docs/remote-access.md](docs/remote-access.md) (Chinese).

The agent runs with the permissions of the user who started the server, and
web pages or files it reads can try to steer it (prompt injection). Approval
modes reduce the risk but are not a sandbox. For anything sensitive, run
CapyDesk as a dedicated user or inside a container or VM.

Built-in protections:

- With `CAPYDESK_ACCESS_CODE` set, nothing is served without a signed
  session cookie (HttpOnly, SameSite=Lax, Secure over HTTPS), and pages can't
  be framed by other sites. A WebSocket is closed when its session ends.
  Two paths carry their own permission instead: shared run reports
  (`/share/<id>`, an unguessable id; static pages that run no scripts and
  expire) and task webhooks (`POST /api/hooks/<task id>` with the task's
  token, accepted only over HTTPS or from the machine).

- x11vnc only listens on 127.0.0.1. The browser reaches it only through the
  `/websockify` bridge.
- WebSocket handshakes (`/websockify` and `/agent`) and `POST /api/desktop`
  reject foreign `Origin`s. This stops other websites from driving your
  desktop or agent through your browser (cross-site WebSocket hijacking and
  CSRF).
- These requests are also refused unless the `Host` is localhost, an IP
  address, or a name in `CAPYDESK_ALLOWED_HOSTS` / `CAPYDESK_ALLOWED_ORIGINS`.
  This blocks DNS rebinding, where a website points its own domain at
  127.0.0.1 to look same-origin.
- API keys stay on the server. The browser can save a key but never reads one
  back, and keys starting with `!` (which the model layer would run as a command) are
  rejected.
- The web API accepts only known session names. Arbitrary session commands
  are allowed from the CLI only.

To run `npm run dev` from another machine, add that host to
[`allowedDevOrigins`](https://nextjs.org/docs/app/api-reference/config/next-config-js/allowedDevOrigins)
in `next.config.ts`. Otherwise Next.js blocks hot reloading.

## How "rendered on the CPU" works

- **Xvfb** is an X server whose screen is a plain memory buffer. Drawing is
  done in software, so no GPU or display is needed.
- The session gets `LIBGL_ALWAYS_SOFTWARE=1` and `GALLIUM_DRIVER=llvmpipe`, so
  OpenGL apps use Mesa's multithreaded CPU rasterizer.
- **x11vnc** watches the framebuffer and sends only the changed regions,
  compressed.
- The browser decodes the RFB stream with noVNC and paints it onto a
  `<canvas>`.

Performance tips: lower the resolution, use 16-bit depth (`1600x900x16`), or
use a lighter session (`--session openbox`). An idle Xfce desktop uses only a
few percent of one core.

## Project layout

```
app/
  page.tsx               UI entry (static shell)
  api/desktop/route.ts   GET status / POST start|stop|restart
capyspark/               CapySpark, the agent runtime (one process per agent)
  worker.ts              the agent process: session, tools, modules
  gateway.ts             the model gateway (pi's ModelRuntime, credentials)
  loop.ts, session.ts    agent loop; runs, queue, retries, compaction
  tools/, modules/       file and shell tools; permissions, desktop, browser, MCP, …
  browser/               the browser tools' Chrome: launch, CDP client, page reading
  x11.ts                 screenshots, mouse and keyboard (xdotool, ImageMagick)
  terminal.ts            bash backend that runs in the visible Agent Terminal
  terminal-runner.sh     job runner inside the Agent Terminal's tmux pane
components/
  workspace.tsx          chat + desktop layout
  use-agents.ts          /agent WebSocket client and state
  chat/                  messages, tool cards, composer, approvals, API keys
  agent-overlay.tsx      the agent's current step drawn over the desktop
  desktop-app.tsx        desktop toolbar, start screen, take over / hand back
  vnc-viewer.tsx         noVNC (RFB) wrapper
lib/agent/
  bridge.ts              owns the agent process; state shared with every tab
  capyspark-process.ts   JSONL client for a CapySpark process
  model-gateway.ts       starts the model gateway, tokens, provider sign-in
  agent-ws.ts            /agent WebSocket endpoint
  protocol.ts            browser ⇄ server message types
  transcript.ts          event reducer shared by server and browser
  coords.ts, tool-meta.ts  screenshot scaling, tool labels for the UI
  settings.ts            approval mode, model and API key storage
  profile.ts             per-agent file locations and CapySpark's configuration
lib/desktop/
  config.ts              Defaults + CAPYDESK_* env parsing
  manager.ts             Spawns/stops Xvfb, session, x11vnc; pid/state files
  browser.ts             Finds the Chrome/Chromium for the browser tools
  vnc-proxy.ts           WebSocket ⇄ TCP bridge (websockify equivalent)
  origin.ts              Same-origin checks
  types.ts               Types shared with the browser
cli/capydesk.ts          `npm run desktop -- …`
server.ts                Custom Next.js server (UI + /websockify + /agent)
scripts/install-ubuntu-deps.sh
types/novnc.d.ts         Typings for @novnc/novnc
```

## Troubleshooting

- **`npm run desktop:doctor`** lists missing packages.
- **`npm run desktop -- logs`** shows the output of Xvfb, the session and
  x11vnc. Startup errors include the last lines of the failing log.
- **"Display :99 is already used"**: another X server owns that display. Pick
  a different one with `--display :100`.
- **Black screen with a cursor**: the session exited. Run
  `npm run desktop -- logs session`. The status pill also shows
  "session exited" in this case.
- **Agent errors**: the chat shows the agent's error output with a restart button.
  Apps started with `open_app` log to `.capydesk/logs/apps.log`.
- **Agent can't see the screen**: the selected model must accept images; the
  model picker shows a warning icon otherwise.
- **No browser tools**: `npm run desktop:doctor` shows which Chrome/Chromium
  was found (none, or Ubuntu's snap, which fails in containers). If Chrome
  exits at once with a sandbox error, set `CAPYDESK_BROWSER_ARGS=--no-sandbox`.

## License

MIT
