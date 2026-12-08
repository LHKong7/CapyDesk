/**
 * The browser gate (docs/browser-gate-design.md): one agent's own Chrome,
 * reachable over a token-checked CDP endpoint from that agent's sandbox, for
 * browser-harness. The commands are in browser-gate/cli.ts.
 *
 *   npm run browser-gate -- run <agent id> [--allow-unsandboxed] [--managed]
 *   npm run browser-gate -- login <agent id> [--done]
 *   npm run browser-gate -- status <agent id> [--json]
 *   npm run browser-gate -- stop <agent id>
 *
 * Production runs the bundle, build/capyspark/browser-gate.mjs: started by
 * CapyDesk's server for agents set to use browser-harness (`--managed`), or
 * under systemd (scripts/capydesk-browser-gate@.service).
 */
import { EXIT, main } from "./browser-gate/cli";

/** Exit once what was written has gone out: pipes can be asynchronous (macOS), and the server reads the reason from stderr. */
function exit(code: number) {
  setTimeout(() => process.exit(code), 1_000).unref();
  process.stdout.write("", () => process.stderr.write("", () => process.exit(code)));
}

main(process.argv.slice(2)).then(
  (code) => exit(code),
  (error: Error) => {
    process.stderr.write(`browser-gate: ${error.stack ?? error.message}\n`);
    exit(EXIT.failed);
  },
);
