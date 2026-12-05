/**
 * Attested computations (docs/okf-knowledge-design.md, "计算证明"; OKF §10):
 * the server runs a concept's sanctioned computation with typed parameters,
 * keeps the run's receipt, and has the concept's attester check it. The agent
 * only supplies parameter values; it never sees the receipt or the database
 * credentials, and cannot change what runs.
 *
 * - The computation is read from disk here (§10.3: the `computation` file, or
 *   the first fenced block of the Computation section).
 * - Parameters are checked against `parameters` (§10.2): unknown ones and
 *   missing required ones are refused, values must have the declared type.
 * - Runtimes: `sqlite` (a database file in the bundle, `x-capydesk-database:
 *   /data/x.db`, or a data source the user set up, `source:<name>`), opened
 *   read-only in a child process with a time limit, so a slow query never
 *   blocks the server.
 * - Attesters: CapyDesk's own (`BUILTIN_SQL_ATTESTER`, which the concept form
 *   copies into the bundle) is recognized by its bytes and run here; any other
 *   is the bundle's code and runs only in bubblewrap with Python, without
 *   network, the home and state directories hidden.
 *
 * Node-only and free of Next/React.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { bundleFile, isStale, readConceptDetail, resolveRef, type BundleIndex, type ConceptSummary } from "./bundle";
import { asText, conceptId, parseTimestamp, type ComputationParameter } from "./okf";

/** Runtimes CapyDesk can run. */
export const RUNTIMES = ["sqlite"] as const;
export const PARAMETER_TYPES = ["string", "integer", "number", "boolean", "date", "timestamp"] as const;
/** Where a computation's database is named (an extension key, §4.1). */
export const DATABASE_KEY = "x-capydesk-database";
/** Where the concept form puts CapyDesk's attester in a bundle. */
export const BUILTIN_ATTESTER_PATH = "references/attesters/capydesk-sql.py";
/** What CapyDesk's runner returns (`executor.receipt`). */
export const SQLITE_RECEIPT = ["run_id", "executed_sql", "parameters", "result", "row_count", "database", "ran_at"];

const RUN_TIMEOUT_MS = 30_000;
const ATTEST_TIMEOUT_MS = 10_000;
const MAX_ROWS = 200;
const OUTPUT_LIMIT = 8 * 1024 * 1024;

/**
 * CapyDesk's attester for SQL computations, written into bundles as
 * BUILTIN_ATTESTER_PATH. Other OKF tools can run it on a receipt; CapyDesk
 * recognizes it by its bytes and runs the same check itself (attestSql).
 */
export const BUILTIN_SQL_ATTESTER = `"""CapyDesk's attester for SQL computations (OKF attested computations).

Given the sanctioned computation, a run's receipt and the value about to be
shown, it checks that the SQL that ran is the sanctioned SQL (comments and
whitespace aside), that the run used the parameters claimed, and that the value
is the first cell of the result. Deterministic; no model, no network.
"""
import re

_COMMENT_BLOCK = re.compile(r"/\\*.*?\\*/", re.S)
_COMMENT_LINE = re.compile(r"--[^\\n]*")
_SPACE = re.compile(r"\\s+")


def _canonical(sql):
    text = _COMMENT_BLOCK.sub(" ", sql)
    text = _COMMENT_LINE.sub(" ", text)
    return _SPACE.sub(" ", text).strip().rstrip(";").strip()


def attest(*, sanctioned_sql, receipt, claimed_value, parameters=None):
    executed = receipt.get("executed_sql")
    if not executed:
        return {"ok": False, "reason": "the receipt has no executed_sql"}
    if _canonical(executed) != _canonical(sanctioned_sql):
        return {"ok": False, "reason": "the SQL that ran is not the sanctioned computation"}
    if parameters is not None and receipt.get("parameters") != parameters:
        return {"ok": False, "reason": "the run used other parameters"}
    result = receipt.get("result")
    if result is None:
        return {"ok": False, "reason": "the receipt has no result"}
    first = result[0] if isinstance(result, list) and result else result
    if first != claimed_value:
        return {"ok": False, "reason": "the value does not match the result"}
    return {"ok": True, "reason": None}
`;

/** The same check as BUILTIN_SQL_ATTESTER, run in-process for it. */
export function attestSql(input: { sanctionedSql: string; receipt: Receipt; claimedValue: unknown; parameters?: Record<string, unknown> }): Verdict {
  const canonical = (sql: string) => sql.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ").replace(/\s+/g, " ").trim().replace(/;$/, "").trim();
  const executed = input.receipt.executed_sql;
  if (!executed) return { ok: false, reason: "the receipt has no executed_sql" };
  if (canonical(executed) !== canonical(input.sanctionedSql)) return { ok: false, reason: "the SQL that ran is not the sanctioned computation" };
  if (input.parameters && JSON.stringify(input.receipt.parameters) !== JSON.stringify(input.parameters)) return { ok: false, reason: "the run used other parameters" };
  const result = input.receipt.result;
  if (result === null || result === undefined) return { ok: false, reason: "the receipt has no result" };
  const first = Array.isArray(result) && result.length ? result[0] : result;
  if (first !== input.claimedValue) return { ok: false, reason: "the value does not match the result" };
  return { ok: true, reason: null };
}

/** Runs the attester module's `attest` with the keyword arguments it accepts; prints its verdict as JSON. */
const ATTESTER_SHIM = `import importlib.util, inspect, json, sys
spec = importlib.util.spec_from_file_location("attester", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
data = json.load(sys.stdin)
accepted = inspect.signature(module.attest).parameters
anything = any(p.kind == p.VAR_KEYWORD for p in accepted.values())
verdict = module.attest(**{k: v for k, v in data.items() if anything or k in accepted})
if not isinstance(verdict, dict):
    verdict = {"ok": False, "reason": "the attester did not return a mapping"}
print(json.dumps({"ok": verdict.get("ok") is True, "reason": verdict.get("reason")}, default=str))
`;

/** Opens the database read-only and runs one statement with named parameters; prints JSON. */
const SQLITE_RUNNER = `
const { DatabaseSync } = require("node:sqlite");
let input = "";
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  try {
    const { database, sql, params, maxRows } = JSON.parse(input);
    const db = new DatabaseSync(database, { readOnly: true });
    db.exec("PRAGMA query_only = 1");
    const statement = db.prepare(sql);
    const columns = statement.columns().map((column) => column.name);
    const rows = [];
    let count = 0;
    for (const row of statement.iterate(params)) {
      count += 1;
      if (rows.length < maxRows) rows.push(columns.map((name) => row[name]));
    }
    db.close();
    process.stdout.write(JSON.stringify({ ok: true, columns, rows, count }, (_, value) => (typeof value === "bigint" ? Number(value) : value instanceof Uint8Array ? "(binary)" : value)));
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, error: String(error && error.message || error) }));
  }
});
`;

export type ParameterValue = string | number | boolean | null;

export interface Receipt {
  run_id: string;
  runtime: string;
  executed_sql: string;
  parameters: Record<string, ParameterValue>;
  /** The first row's values, in column order. */
  result: unknown[] | null;
  row_count: number;
  database: string;
  ran_at: string;
}

export interface Verdict {
  ok: boolean;
  reason: string | null;
}

export interface ComputeOutcome {
  concept: {
    id: string;
    path: string;
    title: string;
    tier: ConceptSummary["tier"];
    confirmedHere: boolean;
    status: string;
    stale: boolean;
    staleAfter: number | null;
  };
  runtime: string;
  parameters: Record<string, ParameterValue>;
  /** The value to show: only when the run succeeded and the attestation didn't fail. */
  value?: unknown;
  columns?: string[];
  rows?: unknown[][];
  rowCount?: number;
  /** The attester passed: the value is attested. */
  attested: boolean;
  /** The attester's verdict, and which one ran. */
  verdict?: Verdict & { attester: "builtin" | "sandbox"; file: string };
  /** Why the value is not attested (no attester, no sandbox, …) when it isn't. */
  notAttested?: string;
  receipt?: Pick<Receipt, "run_id" | "database" | "ran_at" | "row_count">;
  /** Why it did not run, or why no value is shown. */
  error?: string;
}

export interface DataSource {
  name: string;
  runtime: "sqlite";
  path: string;
}

export interface ComputeContext {
  index: BundleIndex;
  /** Data sources the user set up (`source:<name>`). */
  dataSources: DataSource[];
  /** CapyDesk's state directory (real path), hidden from sandboxed attesters. */
  stateDir: string;
  now?: number;
  /** For tests: whether bubblewrap and Python can run attesters. */
  sandbox?: boolean;
}

/** Check and convert parameter values to their declared types (§10.2). */
export function bindParameters(declared: ComputationParameter[], values: Record<string, unknown>): Record<string, ParameterValue> {
  const known = new Map(declared.map((parameter) => [parameter.name, parameter]));
  for (const name of Object.keys(values)) {
    if (!known.has(name)) throw new Error(`Unknown parameter "${name}". Parameters: ${declared.map((parameter) => parameter.name).join(", ") || "none"}.`);
  }
  const bound: Record<string, ParameterValue> = {};
  for (const parameter of declared) {
    const value = values[parameter.name];
    if (value === undefined || value === null || value === "") {
      if (parameter.required) throw new Error(`Parameter "${parameter.name}" (${parameter.type}) is required.`);
      bound[parameter.name] = null;
      continue;
    }
    const wrong = () => new Error(`Parameter "${parameter.name}" must be ${parameter.type === "integer" ? "an integer" : `a ${parameter.type}`}; got ${JSON.stringify(value)}.`);
    switch (parameter.type) {
      case "integer": {
        const number = typeof value === "string" && /^-?\d+$/.test(value.trim()) ? Number(value) : value;
        if (typeof number !== "number" || !Number.isSafeInteger(number)) throw wrong();
        bound[parameter.name] = number;
        break;
      }
      case "number": {
        const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
        if (typeof number !== "number" || !Number.isFinite(number)) throw wrong();
        bound[parameter.name] = number;
        break;
      }
      case "boolean":
        if (typeof value === "boolean") bound[parameter.name] = value;
        else if (value === "true" || value === "false") bound[parameter.name] = value === "true";
        else throw wrong();
        break;
      case "date":
        if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || parseTimestamp(value) === null) throw wrong();
        bound[parameter.name] = value;
        break;
      case "timestamp":
        if (typeof value !== "string" || parseTimestamp(value) === null) throw wrong();
        bound[parameter.name] = value;
        break;
      case "string":
        if (typeof value !== "string" && typeof value !== "number") throw wrong();
        bound[parameter.name] = String(value);
        break;
      default:
        // A runtime-specific type: passed as text.
        if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") throw wrong();
        bound[parameter.name] = value;
    }
  }
  return bound;
}

/** The database a sqlite computation names: a file in the bundle, or a data source. */
function databaseOf(context: ComputeContext, frontmatter: Record<string, unknown>, conceptPath: string): { file: string; shown: string } {
  const value = asText(frontmatter[DATABASE_KEY])?.trim();
  if (!value) throw new Error(`This computation names no database (${DATABASE_KEY}: a .db file in the knowledge base, or source:<name>).`);
  if (value.startsWith("source:")) {
    const name = value.slice("source:".length);
    const source = context.dataSources.find((item) => item.name === name);
    if (!source) throw new Error(`No data source "${name}" is set up in CapyDesk.`);
    if (!fs.existsSync(source.path)) throw new Error(`The data source "${name}" points to a file that no longer exists.`);
    return { file: source.path, shown: value };
  }
  const index = context.index;
  const resolved = resolveRef(index, value, conceptPath, true);
  if (resolved.kind !== "file") throw new Error(`The database ${value} is not a file in the knowledge base.`);
  return { file: bundleFile(index.root, resolved.path), shown: `/${resolved.path}` };
}

/** Run a child process with input on stdin; its stdout, or an error after the time limit. */
function run(command: string, args: string[], input: string, timeoutMs: number, env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.length > OUTPUT_LIMIT) child.kill("SIGKILL");
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 64 * 1024) stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
    child.stdin.end(input);
  });
}

/** A clean environment for child processes: no loaders (tsx) or Node options from the server. */
function childEnv(): NodeJS.ProcessEnv {
  const env: Record<string, string> = { NODE_NO_WARNINGS: "1" };
  for (const key of ["PATH", "LANG", "LC_ALL", "HOME"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env as unknown as NodeJS.ProcessEnv;
}

/** Run a SQL statement read-only against a sqlite file. */
export async function runSqlite(database: string, sql: string, params: Record<string, ParameterValue>): Promise<{ columns: string[]; rows: unknown[][]; count: number }> {
  const result = await run(process.execPath, ["--no-warnings", "-e", SQLITE_RUNNER], JSON.stringify({ database, sql, params, maxRows: MAX_ROWS }), RUN_TIMEOUT_MS, childEnv());
  if (result.timedOut) throw new Error(`The query took longer than ${RUN_TIMEOUT_MS / 1000} seconds and was stopped.`);
  let parsed: { ok: boolean; error?: string; columns?: string[]; rows?: unknown[][]; count?: number };
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new Error(`The query could not run: ${result.stderr.trim().split("\n").at(-1) || "no output"}`);
  }
  if (!parsed.ok) throw new Error(`The query failed: ${parsed.error}`);
  return { columns: parsed.columns ?? [], rows: parsed.rows ?? [], count: parsed.count ?? 0 };
}

let sandboxReady: boolean | undefined;

/** Whether bundle attesters can run: bubblewrap without network, and python3. */
export function attesterSandboxAvailable(): boolean {
  if (sandboxReady === undefined) {
    const bwrap = spawnSync("bwrap", ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-net", "true"], { timeout: 5_000, stdio: "ignore" });
    const python = spawnSync("python3", ["-c", "pass"], { timeout: 5_000, stdio: "ignore" });
    sandboxReady = bwrap.status === 0 && python.status === 0;
  }
  return sandboxReady;
}

/**
 * Run a bundle's attester (Python) on a receipt, in bubblewrap: the system
 * read-only, no network, the home and state directories hidden, a private
 * /tmp; only the attester and the shim are mounted in.
 */
export async function runSandboxedAttester(attesterFile: string, input: Record<string, unknown>, stateDir: string): Promise<Verdict> {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "capydesk-attest-"));
  try {
    const shim = path.join(work, "shim.py");
    fs.writeFileSync(shim, ATTESTER_SHIM);
    const home = os.homedir();
    const args = [
      "--ro-bind", "/", "/",
      "--dev", "/dev",
      "--proc", "/proc",
      "--tmpfs", "/tmp",
      ...(home && home !== "/" ? ["--tmpfs", home] : []),
      "--tmpfs", stateDir,
      "--ro-bind", attesterFile, "/tmp/attester.py",
      "--ro-bind", shim, "/tmp/shim.py",
      "--unshare-net",
      "--unshare-pid",
      "--die-with-parent",
      "--new-session",
      "--chdir", "/tmp",
      "--setenv", "HOME", "/tmp",
      "--",
      "python3", "-I", "/tmp/shim.py", "/tmp/attester.py",
    ];
    const result = await run("bwrap", args, JSON.stringify(input), ATTEST_TIMEOUT_MS, childEnv());
    if (result.timedOut) return { ok: false, reason: `the attester took longer than ${ATTEST_TIMEOUT_MS / 1000} seconds` };
    try {
      const verdict = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "") as Verdict;
      return { ok: verdict.ok === true, reason: typeof verdict.reason === "string" ? verdict.reason.slice(0, 500) : null };
    } catch {
      return { ok: false, reason: `the attester failed: ${result.stderr.trim().split("\n").at(-1)?.slice(0, 300) || "no verdict"}` };
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/**
 * Run an Attested Computation with these parameter values and attest the run.
 * Throws for what the agent must fix (an unknown concept, a bad parameter);
 * otherwise reports the outcome, with a value only when it may be shown.
 */
export async function computeConcept(context: ComputeContext, conceptName: string, values: Record<string, unknown>): Promise<ComputeOutcome> {
  const now = context.now ?? Date.now();
  const { index } = context;
  const summary = index.byPath.get(conceptName) ?? index.byPath.get(`${conceptName.replace(/^\/+/, "").replace(/\.md$/i, "")}.md`);
  if (!summary) throw new Error(`No concept "${conceptName}" in this knowledge base.`);
  if (!summary.computation) throw new Error(`${summary.id} is a ${summary.type}, not an Attested Computation.`);
  const detail = readConceptDetail(index, summary.path, now);
  if (!detail?.computation) throw new Error(`${summary.id} could not be read.`);
  const concept = {
    id: conceptId(summary.path),
    path: summary.path,
    title: summary.title,
    tier: summary.tier,
    confirmedHere: summary.confirmedHere,
    status: summary.status.value,
    stale: isStale(summary, now),
    staleAfter: summary.staleAfter,
  };
  if (!summary.status.current) {
    const replacement = detail.supersededBy?.kind === "concept" ? ` Use its replacement, ${conceptId(detail.supersededBy.path)}.` : "";
    throw new Error(`${summary.id} is ${summary.status.value}, not current.${replacement}`);
  }
  const computation = detail.computation;
  const runtime = computation.runtime ?? "";
  if (!(RUNTIMES as readonly string[]).includes(runtime)) {
    throw new Error(`${summary.id} uses the runtime "${runtime || "(none)"}", which CapyDesk cannot run (it runs: ${RUNTIMES.join(", ")}).`);
  }
  // The sanctioned computation, from disk.
  let sql: string;
  if (computation.location === "inline" && computation.code !== undefined) {
    sql = computation.code;
  } else if (computation.location === "file" && (computation.file?.kind === "file" || computation.file?.kind === "concept")) {
    sql = fs.readFileSync(bundleFile(index.root, computation.file.path), "utf8");
  } else {
    throw new Error(`${summary.id} has no computation (no computation file and no code block in its Computation section): it is not attestable.`);
  }
  const parameters = bindParameters(computation.parameters, values);
  const database = databaseOf(context, detail.frontmatter, summary.path);
  const ranAt = new Date(now).toISOString();
  const outcome: ComputeOutcome = { concept, runtime, parameters, attested: false };
  let data: { columns: string[]; rows: unknown[][]; count: number };
  try {
    data = await runSqlite(database.file, sql, parameters);
  } catch (error) {
    return { ...outcome, error: (error as Error).message };
  }
  const receipt: Receipt = {
    run_id: `run-${randomBytes(6).toString("hex")}`,
    runtime,
    executed_sql: sql,
    parameters,
    result: data.rows[0] ?? null,
    row_count: data.count,
    database: database.shown,
    ran_at: ranAt,
  };
  const claimed = data.rows[0]?.[0] ?? null;
  const result: ComputeOutcome = {
    ...outcome,
    columns: data.columns,
    rows: data.rows.slice(0, 20),
    rowCount: data.count,
    receipt: { run_id: receipt.run_id, database: receipt.database, ran_at: receipt.ran_at, row_count: receipt.row_count },
  };
  // The attestation (§10.5): CapyDesk's own attester here, any other in the sandbox.
  const attester = computation.attester;
  if (!attester || (attester.kind !== "file" && attester.kind !== "concept")) {
    return { ...result, value: claimed, notAttested: attester ? "its attester file is missing" : "it has no attester" };
  }
  const attesterFile = bundleFile(index.root, attester.path);
  const code = fs.readFileSync(attesterFile, "utf8");
  let verdict: Verdict;
  let kind: "builtin" | "sandbox";
  if (code === BUILTIN_SQL_ATTESTER) {
    kind = "builtin";
    verdict = attestSql({ sanctionedSql: sql, receipt, claimedValue: claimed, parameters });
  } else {
    kind = "sandbox";
    if (!(context.sandbox ?? attesterSandboxAvailable())) {
      return { ...result, value: claimed, notAttested: "its attester is the knowledge base's own code, which runs only in the sandbox (bubblewrap and python3), not available here" };
    }
    verdict = await runSandboxedAttester(attesterFile, { sanctioned_sql: sql, receipt, claimed_value: claimed, parameters }, context.stateDir);
  }
  const withVerdict = { ...result, verdict: { ...verdict, attester: kind, file: `/${attester.path}` } };
  if (!verdict.ok) return { ...withVerdict, attested: false, error: `The attestation failed: ${verdict.reason ?? "no reason given"}. The value is not shown.` };
  return { ...withVerdict, attested: true, value: claimed };
}
