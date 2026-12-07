/**
 * The browser gate (docs/browser-gate-design.md): one agent's own Chrome,
 * reachable over a token-checked CDP endpoint from that agent's sandbox, for
 * browser-harness. The commands are in browser-gate/cli.ts.
 *
 *   npm run browser-gate -- run <agent id> [--allow-unsandboxed]
 *   npm run browser-gate -- login <agent id> [--done]
 *   npm run browser-gate -- status <agent id> [--json]
 *   npm run browser-gate -- stop <agent id>
 *
 * Production runs the bundle, build/capyspark/browser-gate.mjs, under systemd
 * (scripts/capydesk-browser-gate@.service).
 */
import { EXIT, main } from "./browser-gate/cli";

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: Error) => {
    process.stderr.write(`browser-gate: ${error.stack ?? error.message}\n`);
    process.exit(EXIT.failed);
  },
);
