/**
 * CapyDesk CLI — manage the headless, CPU-rendered Ubuntu desktop.
 *
 *   npm run desktop -- start [--resolution 1600x900] [--session xfce]
 *   npm run desktop -- status
 *   npm run desktop -- stop
 */
import { parseArgs } from "node:util";

import { findBrowser } from "../lib/desktop/browser";
import { KNOWN_SESSIONS } from "../lib/desktop/config";
import {
  checkDependencies,
  DesktopError,
  getDesktopStatus,
  readLogs,
  startDesktop,
  stopDesktop,
  type DesktopStatus,
  type ProcessName,
} from "../lib/desktop/manager";
import { sandboxAvailable } from "../lib/workspace/sandbox";

const HELP = `CapyDesk — headless Ubuntu desktop rendered on the CPU

Usage: npm run desktop -- <command> [options]

Commands:
  start       Start Xvfb + desktop session + x11vnc (no-op if already running)
  stop        Stop the desktop
  restart     Stop, then start
  status      Show whether the desktop is running
  logs [name] Show recent output of xvfb, session or vnc (default: all)
  doctor      Check that the required system packages are installed

Options:
  --display <:N>            X display number              (default :99,  env CAPYDESK_DISPLAY)
  --resolution <WxH[xD]>    Screen size and color depth   (default 1920x1080x24, env CAPYDESK_RESOLUTION)
  --session <name|command>  auto | ${Object.keys(KNOWN_SESSIONS).join(" | ")} | "<command>"
                            (default auto,  env CAPYDESK_SESSION)
  --vnc-port <port>         Local VNC port                (default 5900 + display, env CAPYDESK_VNC_PORT)
  --password <password>     Require a VNC password        (env CAPYDESK_VNC_PASSWORD)
  --lines <n>               Lines to show for \`logs\`      (default 40)
  --json                    Machine-readable output for \`status\`
  -h, --help                Show this help
`;

function printStatus(status: DesktopStatus) {
  const s = status.state;
  if (!status.running || !s) {
    console.log("Desktop: stopped");
    if (s) console.log("  (stale state found; run `stop` to clean up or `start` to restart)");
    return;
  }
  const p = status.processes!;
  const mark = (ok: boolean) => (ok ? "running" : "NOT RUNNING");
  console.log(`Desktop: running${status.healthy ? "" : " (degraded)"}`);
  console.log(`  display      :${s.display}  ${s.width}x${s.height}x${s.depth}`);
  console.log(`  session      ${s.session.label}  (pid ${s.pids.session}, ${mark(p.session)})`);
  console.log(`  Xvfb         pid ${s.pids.xvfb}, ${mark(p.xvfb)}`);
  console.log(`  x11vnc       127.0.0.1:${s.vncPort}  (pid ${s.pids.vnc}, ${mark(p.vnc)})`);
  console.log(`  password     ${s.passwordProtected ? "yes" : "no"}`);
  console.log(`  started      ${new Date(s.startedAt).toLocaleString()}`);
  console.log(`  logs         ${status.stateDir}/logs/`);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      display: { type: "string" },
      resolution: { type: "string" },
      session: { type: "string" },
      "vnc-port": { type: "string" },
      password: { type: "string" },
      lines: { type: "string", default: "40" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  const [command, ...rest] = positionals;
  if (values.help || !command) {
    console.log(HELP);
    return;
  }

  const overrides = {
    display: values.display,
    resolution: values.resolution,
    session: values.session,
    vncPort: values["vnc-port"],
    vncPassword: values.password,
  };

  switch (command) {
    case "start": {
      if ((await getDesktopStatus()).running) {
        if (Object.values(overrides).some((value) => value !== undefined)) {
          console.log("Desktop is already running; use `restart` to apply new options.\n");
        }
      } else {
        console.log("Starting headless desktop…");
      }
      printStatus(await startDesktop(overrides));
      console.log("\nOpen the web UI (npm run dev) to view it in your browser.");
      break;
    }
    case "stop": {
      await stopDesktop();
      console.log("Desktop stopped.");
      break;
    }
    case "restart": {
      await stopDesktop();
      printStatus(await startDesktop(overrides));
      break;
    }
    case "status": {
      const status = await getDesktopStatus();
      if (values.json) console.log(JSON.stringify(status, null, 2));
      else printStatus(status);
      process.exitCode = status.running ? 0 : 3;
      break;
    }
    case "logs": {
      const names: ProcessName[] = rest.length ? (rest as ProcessName[]) : ["xvfb", "session", "vnc"];
      for (const name of names) {
        if (!["xvfb", "session", "vnc"].includes(name)) {
          throw new DesktopError(`Unknown log "${name}". Use xvfb, session or vnc.`);
        }
        console.log(`==> ${name} <==`);
        console.log(readLogs(name, Number(values.lines)) || "(empty)");
        console.log();
      }
      break;
    }
    case "doctor": {
      const deps = checkDependencies();
      for (const dep of deps) {
        const icon = dep.path ? "✔" : dep.kind === "required" ? "✘" : "·";
        console.log(`${icon} ${dep.name.padEnd(16)} ${dep.purpose}${dep.path ? `  (${dep.path})` : ""}`);
      }
      // bubblewrap may be installed but unable to run (containers often forbid user namespaces).
      if (deps.some((dep) => dep.name === "bwrap" && dep.path) && !sandboxAvailable()) {
        console.log("! bwrap is installed but can't create a sandbox here (user namespaces not allowed);\n  shell commands of agents kept to their workspaces run unsandboxed. See README → Sandbox.");
      }
      const browser = findBrowser();
      if (!browser && process.env.CAPYDESK_BROWSER) {
        console.log(`! CAPYDESK_BROWSER=${process.env.CAPYDESK_BROWSER} is not an executable; agents get no browser tools.`);
      } else if (!browser) {
        console.log("· No Chrome or Chromium: agents get no browser tools (they can still use a browser on the desktop).\n  Install one with: sudo ./scripts/install-ubuntu-deps.sh --chrome");
      } else if (browser.snap) {
        console.log(`! ${browser.path} is the Chromium snap, which usually fails in containers.\n  Install a deb build with: sudo ./scripts/install-ubuntu-deps.sh --chrome (or set CAPYDESK_BROWSER).`);
      }
      const ok =
        deps.every((dep) => dep.kind !== "required" || dep.path) &&
        deps.some((dep) => dep.kind === "session" && dep.path);
      console.log(
        ok
          ? "\nAll set. Run `npm run desktop:start`."
          : "\nMissing packages. Run: sudo ./scripts/install-ubuntu-deps.sh",
      );
      process.exitCode = ok ? 0 : 1;
      break;
    }
    default:
      throw new DesktopError(`Unknown command "${command}".`, "Run with --help for usage.");
  }
}

main().catch((err) => {
  console.error(`error: ${err.message}`);
  if (err instanceof DesktopError && err.hint) console.error(`hint:  ${err.hint}`);
  process.exit(1);
});
