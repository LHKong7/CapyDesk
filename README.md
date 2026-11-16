# anywhere

A headless Ubuntu desktop that runs on the CPU and shows up in your browser.

`anywhere` is a Next.js app with a small CLI. On an Ubuntu machine it starts a
virtual desktop with no monitor or GPU: Xvfb draws into RAM, Xfce runs on top,
and x11vnc serves the framebuffer. The web UI streams that desktop to your
browser with [noVNC](https://github.com/novnc/noVNC). Mouse, keyboard and
clipboard all work.

```
 Browser (Next.js UI + noVNC canvas)
        │  HTTP: /, /api/desktop          WebSocket: /websockify
        ▼
 server.ts (Next.js custom server + WebSocket→TCP bridge)
        │                                         │ RFB over TCP, 127.0.0.1 only
        │ spawns / stops (lib/desktop/manager.ts) ▼
        ├──────────────► x11vnc ◄── reads framebuffer ──┐
        ├──────────────► Xfce session (dbus-launch) ──► Xvfb :99 (CPU, in RAM)
        └──────────────► Xvfb ──────────────────────────┘
```

## Requirements

- Ubuntu 22.04 or 24.04 (Debian should work too)
- Node.js 20.9 or newer
- System packages: `xvfb`, `x11vnc`, `dbus-x11` and a desktop session (Xfce by default)

## Quick start

```bash
# 1. System packages (Xvfb, x11vnc, Xfce). Use --minimal for Openbox + xterm.
sudo ./scripts/install-ubuntu-deps.sh

# 2. Node dependencies
npm install

# 3. Check that everything is in place
npm run desktop:doctor

# 4. Start the web app, then open http://localhost:3000 and click "Start desktop"
npm run dev
```

You can also start the desktop from the CLI before opening the page. The UI
picks up whatever is running:

```bash
npm run desktop:start
```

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

The desktop runs on its own, separate from the web server. Restarting or
stopping `npm run dev` leaves it running. Stop it with
`npm run desktop:stop` or the ■ button in the UI.

## Configuration

Every CLI flag has a matching environment variable. The web server reads the
same variables, for example when you click Start in the UI.

| Variable                   | Default            | Description                                                     |
| -------------------------- | ------------------ | --------------------------------------------------------------- |
| `ANYWHERE_DISPLAY`         | `:99`              | X display number of the virtual desktop                         |
| `ANYWHERE_RESOLUTION`      | `1920x1080x24`     | `WIDTHxHEIGHT[xDEPTH]`, where depth is 16 or 24                 |
| `ANYWHERE_SESSION`         | `auto`             | `auto`, `xfce`, `lxqt`, `mate`, `openbox`, `fluxbox`, `xterm`, or any shell command (CLI and env only) |
| `ANYWHERE_VNC_PORT`        | `5900 + display`   | Local x11vnc port, always bound to 127.0.0.1                    |
| `ANYWHERE_VNC_PASSWORD`    | none               | Require a VNC password. Classic VNC auth uses only the first 8 characters |
| `ANYWHERE_STATE_DIR`       | `./.anywhere`      | Where pid files and logs are kept                               |
| `ANYWHERE_AUTOSTART`       | off                | `1` makes the web server start the desktop when it boots        |
| `ANYWHERE_ALLOWED_ORIGINS` | none               | Extra allowed browser origins, comma-separated (e.g. behind a proxy on another host) |
| `HOST` / `PORT`            | `127.0.0.1` / `3000` | Where the web server listens                                  |

With `auto`, the first installed session wins, in this order: Xfce, LXQt,
MATE, Openbox, Fluxbox, xterm.

## Production

```bash
npm run build
ANYWHERE_AUTOSTART=1 npm start
```

## Accessing it from another machine

Anyone who can open this page controls the desktop, and through it a shell on
the server. For that reason the server listens on `127.0.0.1` by default.

- **Recommended: SSH tunnel.** Run `ssh -L 3000:localhost:3000 you@server`,
  then open http://localhost:3000 on your laptop.
- **Exposing it directly:** set `HOST=0.0.0.0`, set `ANYWHERE_VNC_PASSWORD`,
  and put it behind a TLS-terminating reverse proxy that adds its own
  authentication. The proxy must forward WebSocket upgrades on `/websockify`.

Built-in protections:

- x11vnc only listens on 127.0.0.1. The browser reaches it only through the
  `/websockify` bridge.
- WebSocket handshakes and `POST /api/desktop` reject foreign `Origin`s. This
  stops other websites from driving your desktop through your browser
  (cross-site WebSocket hijacking and CSRF).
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
components/
  desktop-app.tsx        Toolbar, start screen, overlays, clipboard panel
  vnc-viewer.tsx         noVNC (RFB) wrapper
lib/desktop/
  config.ts              Defaults + ANYWHERE_* env parsing
  manager.ts             Spawns/stops Xvfb, session, x11vnc; pid/state files
  vnc-proxy.ts           WebSocket ⇄ TCP bridge (websockify equivalent)
  origin.ts              Same-origin checks
  types.ts               Types shared with the browser
cli/anywhere.ts          `npm run desktop -- …`
server.ts                Custom Next.js server (UI + /websockify)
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

## License

MIT
