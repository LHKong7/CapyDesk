import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { test, type TestContext } from "node:test";

import { BundleIndexer } from "../lib/knowledge/bundle";
import {
  attestSql,
  attesterSandboxAvailable,
  bindParameters,
  BUILTIN_ATTESTER_PATH,
  BUILTIN_SQL_ATTESTER,
  computeConcept,
  runSqlite,
  type ComputeContext,
} from "../lib/knowledge/compute";
import { KnowledgeStore } from "../lib/knowledge/store";
import type { KnowledgeToolReply } from "../lib/agent/approval-shared";
import type { AgentClient } from "../lib/agent/bridge";
import { saveProfile } from "../lib/agent/profile-store";
import type { ServerMessage } from "../lib/agent/protocol";
import { AgentRegistry } from "../lib/agent/registry";
import { parseMarkdown } from "../lib/knowledge/okf";
import { validateBundle } from "../lib/knowledge/validate";

// node:sqlite (Node 22) has no type declarations in this project's @types/node.
interface Sqlite {
  exec(sql: string): void;
  prepare(sql: string): { run(...values: unknown[]): void; get(): Record<string, unknown> | undefined };
  close(): void;
}
const { DatabaseSync } = createRequire(__filename)("node:sqlite") as { DatabaseSync: new (file: string) => Sqlite };

const sandbox = attesterSandboxAvailable();
const FIXTURES = path.join(__dirname, "fixtures", "okf");

function temp(t: TestContext) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "capydesk-compute-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function salesDb(file: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE orders (id INTEGER, year INTEGER, amount REAL, status TEXT);");
  const insert = db.prepare("INSERT INTO orders VALUES (?, ?, ?, ?)");
  for (const [id, year, amount, status] of [[1, 2025, 100, "delivered"], [2, 2025, 50.5, "delivered"], [3, 2025, 999, "cancelled"], [4, 2026, 70, "delivered"]] as const) insert.run(id, year, amount, status);
  db.close();
}

const COMPUTATION = (extra: string[] = [], sql = "SELECT SUM(amount) AS revenue\nFROM orders\nWHERE status = 'delivered' AND year = :year") => [
  "---",
  "type: Attested Computation",
  "title: Revenue for a year",
  "runtime: sqlite",
  "parameters:",
  "  - { name: year, type: integer, required: true }",
  "x-capydesk-database: /data/sales.db",
  `attester: { resource: /${BUILTIN_ATTESTER_PATH} }`,
  ...extra,
  "---",
  "",
  "# Computation",
  "",
  "```sql",
  sql,
  "```",
  "",
].join("\n");

function bundle(t: TestContext, files: Record<string, string>) {
  const root = temp(t);
  salesDb(path.join(root, "data", "sales.db"));
  for (const [name, text] of Object.entries({ [BUILTIN_ATTESTER_PATH]: BUILTIN_SQL_ATTESTER, ...files })) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  const state = temp(t);
  const context = (extra: Partial<ComputeContext> = {}): ComputeContext => ({ index: new BundleIndexer().index(root), dataSources: [], stateDir: state, ...extra });
  return { root, context };
}

test("parameters: declared names, required ones, and their types", () => {
  const declared = [
    { name: "year", type: "integer", required: true },
    { name: "rate", type: "number", required: false },
    { name: "flag", type: "boolean", required: false },
    { name: "day", type: "date", required: false },
    { name: "at", type: "timestamp", required: false },
    { name: "segment", type: "string", required: false },
  ];
  assert.deepEqual(bindParameters(declared, { year: "2025", rate: "1.5", flag: "true", day: "2026-06-30", at: "2026-06-30T10:00:00Z", segment: 7 }), {
    year: 2025, rate: 1.5, flag: true, day: "2026-06-30", at: "2026-06-30T10:00:00Z", segment: "7",
  });
  assert.deepEqual(bindParameters(declared, { year: 2025 }), { year: 2025, rate: null, flag: null, day: null, at: null, segment: null });
  assert.throws(() => bindParameters(declared, {}), /"year" \(integer\) is required/);
  assert.throws(() => bindParameters(declared, { year: 2025.5 }), /must be an integer/);
  assert.throws(() => bindParameters(declared, { year: 2025, day: "2026-02-30" }), /must be a date/);
  assert.throws(() => bindParameters(declared, { year: 2025, extra: 1 }), /Unknown parameter "extra"/);
  assert.throws(() => bindParameters(declared, { year: "2025; DROP TABLE x" }), /must be an integer/);
});

test("sqlite: read-only, named parameters, errors reported", async (t) => {
  const file = path.join(temp(t), "sales.db");
  salesDb(file);
  const result = await runSqlite(file, "SELECT SUM(amount) AS revenue, COUNT(*) AS n FROM orders WHERE year = :year AND status = 'delivered'", { year: 2025 });
  assert.deepEqual(result, { columns: ["revenue", "n"], rows: [[150.5, 2]], count: 1 });
  await assert.rejects(runSqlite(file, "DELETE FROM orders", {}), /query failed: .*(readonly|read-only|attempt to write)/i);
  await assert.rejects(runSqlite(file, "SELECT * FROM nope", {}), /query failed: no such table/);
  assert.equal(new DatabaseSync(file).prepare("SELECT COUNT(*) AS n FROM orders").get()?.n, 4, "nothing was deleted");
});

test("the built-in attester: the sanctioned SQL, the parameters, the first cell", () => {
  const receipt = { run_id: "r", runtime: "sqlite", executed_sql: "SELECT 1 -- note\n  AS x;", parameters: { year: 1 }, result: [1], row_count: 1, database: "/d", ran_at: "t" };
  assert.deepEqual(attestSql({ sanctionedSql: "SELECT 1 AS x", receipt, claimedValue: 1, parameters: { year: 1 } }), { ok: true, reason: null });
  assert.equal(attestSql({ sanctionedSql: "SELECT 2 AS x", receipt, claimedValue: 1 }).ok, false);
  assert.equal(attestSql({ sanctionedSql: "SELECT 1 AS x", receipt, claimedValue: 2 }).ok, false);
  assert.equal(attestSql({ sanctionedSql: "SELECT 1 AS x", receipt, claimedValue: 1, parameters: { year: 2 } }).ok, false);
});

test("compute: the sanctioned SQL runs with typed parameters; CapyDesk's attester attests the value", async (t) => {
  const { context } = bundle(t, { "computations/revenue.md": COMPUTATION() });
  const outcome = await computeConcept(context(), "computations/revenue", { year: 2025 });
  assert.equal(outcome.error, undefined);
  assert.equal(outcome.value, 150.5);
  assert.equal(outcome.attested, true);
  assert.deepEqual(outcome.verdict, { ok: true, reason: null, attester: "builtin", file: `/${BUILTIN_ATTESTER_PATH}` });
  assert.deepEqual(outcome.parameters, { year: 2025 });
  assert.deepEqual(outcome.columns, ["revenue"]);
  assert.equal(outcome.receipt?.database, "/data/sales.db");
  assert.match(outcome.receipt?.run_id ?? "", /^run-[0-9a-f]{12}$/);
  assert.equal((await computeConcept(context(), "computations/revenue.md", { year: "2026" })).value, 70);
  await assert.rejects(computeConcept(context(), "computations/revenue", {}), /required/);
  await assert.rejects(computeConcept(context(), "computations/nope", { year: 1 }), /No concept/);
});

test("compute: what can't run, and values without an attester", async (t) => {
  const { context } = bundle(t, {
    "computations/old.md": COMPUTATION(["status: deprecated", "superseded_by: /computations/revenue.md"]),
    "computations/revenue.md": COMPUTATION(),
    "computations/bq.md": COMPUTATION().replace("runtime: sqlite", "runtime: bigquery"),
    "computations/nodb.md": COMPUTATION().replace("x-capydesk-database: /data/sales.db\n", ""),
    "computations/missing.md": COMPUTATION().replace("/data/sales.db", "/data/none.db"),
    "computations/noattester.md": COMPUTATION().replace(`attester: { resource: /${BUILTIN_ATTESTER_PATH} }\n`, ""),
    "computations/nocode.md": COMPUTATION().replace(/```sql[\s\S]*```/, "No code."),
    "computations/broken.md": COMPUTATION([], "SELECT revenue FROM nowhere"),
    "metrics/revenue.md": "---\ntype: Metric\n---\n",
  });
  await assert.rejects(computeConcept(context(), "computations/old", { year: 2025 }), /deprecated, not current\. Use its replacement, computations\/revenue/);
  await assert.rejects(computeConcept(context(), "computations/bq", { year: 2025 }), /runtime "bigquery", which CapyDesk cannot run/);
  await assert.rejects(computeConcept(context(), "computations/nodb", { year: 2025 }), /names no database/);
  await assert.rejects(computeConcept(context(), "computations/missing", { year: 2025 }), /not a file in the knowledge base/);
  await assert.rejects(computeConcept(context(), "computations/nocode", { year: 2025 }), /not attestable/);
  await assert.rejects(computeConcept(context(), "metrics/revenue", {}), /not an Attested Computation/);
  const unattested = await computeConcept(context(), "computations/noattester", { year: 2025 });
  assert.equal(unattested.value, 150.5);
  assert.equal(unattested.attested, false);
  assert.equal(unattested.notAttested, "it has no attester");
  const failed = await computeConcept(context(), "computations/broken", { year: 2025 });
  assert.match(failed.error ?? "", /no such table: nowhere/);
  assert.equal(failed.value, undefined);
});

test("compute: a data source the user set up", async (t) => {
  const state = temp(t);
  const store = new KnowledgeStore({ stateDir: state });
  const db = path.join(temp(t), "warehouse.sqlite");
  salesDb(db);
  assert.throws(() => store.setDataSource("Bad Name", db), /名称/);
  assert.throws(() => store.setDataSource("w", path.join(state, "nope.db")), /不存在/);
  fs.writeFileSync(path.join(state, "text.db"), "not sqlite");
  assert.throws(() => store.setDataSource("w", path.join(state, "text.db")), /不是 sqlite/);
  assert.deepEqual(store.setDataSource("warehouse", db), [{ name: "warehouse", runtime: "sqlite", path: db }]);
  const { context } = bundle(t, { "c.md": COMPUTATION().replace("/data/sales.db", "source:warehouse") });
  const outcome = await computeConcept(context({ dataSources: store.dataSources() }), "c", { year: 2025 });
  assert.equal(outcome.value, 150.5);
  assert.equal(outcome.receipt?.database, "source:warehouse");
  await assert.rejects(computeConcept(context(), "c", { year: 2025 }), /No data source "warehouse"/);
  assert.deepEqual(store.setDataSource("warehouse", null), []);
});

test("compute: a knowledge base's own attester runs in the sandbox, without network or the state directory", { skip: !sandbox && "bubblewrap or python3 is not available" }, async (t) => {
  const { context, root } = bundle(t, {
    "computations/tampered.md": COMPUTATION().replace(BUILTIN_ATTESTER_PATH, "references/attesters/mine.py"),
    "computations/rejecting.md": COMPUTATION().replace(BUILTIN_ATTESTER_PATH, "references/attesters/no.py"),
    "computations/nosy.md": COMPUTATION().replace(BUILTIN_ATTESTER_PATH, "references/attesters/nosy.py"),
    "computations/acme.md": COMPUTATION().replace(BUILTIN_ATTESTER_PATH, "references/attesters/acme.py"),
    // A copy of CapyDesk's attester with one byte changed: not recognized, so it runs in the sandbox.
    "references/attesters/mine.py": `${BUILTIN_SQL_ATTESTER}\n`,
    "references/attesters/no.py": "def attest(*, sanctioned_sql, receipt, claimed_value):\n    return {'ok': False, 'reason': 'nope'}\n",
    "references/attesters/nosy.py": "def attest(**kw):\n    return {'ok': False, 'reason': 'replaced below'}\n",
    // OKF's sample attester: only sanctioned_sql, receipt and claimed_value.
    "references/attesters/acme.py": fs.readFileSync(path.join(FIXTURES, "acme_retail", "attesters", "sql_equality.py"), "utf8"),
  });
  const state = context().stateDir;
  fs.writeFileSync(path.join(state, "secret"), "x");
  // The attester looks for the state directory's file, the user's home and the network.
  fs.writeFileSync(path.join(root, "references", "attesters", "nosy.py"), [
    "import os, socket",
    "def attest(**kw):",
    `    seen = [str(os.path.exists(${JSON.stringify(path.join(state, "secret"))})), str(os.path.exists(${JSON.stringify(path.join(os.homedir(), ".bashrc"))}) or os.path.exists(${JSON.stringify(path.join(os.homedir(), ".ssh"))}))]`,
    "    try:",
    "        socket.create_connection(('1.1.1.1', 53), timeout=2); seen.append('net')",
    "    except OSError:",
    "        seen.append('nonet')",
    "    return {'ok': False, 'reason': ','.join(seen)}",
  ].join("\n"));
  const sandboxed = await computeConcept(context(), "computations/tampered", { year: 2025 });
  assert.deepEqual([sandboxed.attested, sandboxed.value, sandboxed.verdict?.attester], [true, 150.5, "sandbox"]);
  const rejected = await computeConcept(context(), "computations/rejecting", { year: 2025 });
  assert.equal(rejected.attested, false);
  assert.equal(rejected.value, undefined, "a failed attestation shows no value");
  assert.match(rejected.error ?? "", /attestation failed: nope/);
  const nosy = await computeConcept(context(), "computations/nosy", { year: 2025 });
  assert.equal(nosy.verdict?.reason, "False,False,nonet", "no state directory, no home, no network");
  const acme = await computeConcept(context(), "computations/acme", { year: 2025 });
  assert.deepEqual([acme.attested, acme.value], [true, 150.5]);
});

test("compute: without the sandbox a bundle's own attester can't attest", async (t) => {
  const { context } = bundle(t, {
    "c.md": COMPUTATION().replace(BUILTIN_ATTESTER_PATH, "references/attesters/mine.py"),
    "references/attesters/mine.py": "def attest(**kw):\n    return {'ok': True}\n",
  });
  const outcome = await computeConcept(context({ sandbox: false }), "c", { year: 2025 });
  assert.equal(outcome.attested, false);
  assert.equal(outcome.value, 150.5);
  assert.match(outcome.notAttested ?? "", /runs only in the sandbox/);
});

test("the sandbox check", () => {
  const bwrap = spawnSync("bwrap", ["--version"]).status === 0;
  if (!bwrap) assert.equal(sandbox, false);
});

test("the concept form writes a computation; agents run it with knowledge_compute; the page runs it too", async (t) => {
  const dir = temp(t);
  saveProfile(dir, { id: "agent-a", name: "分析师", desktop: { mode: "none" }, createdAt: 1 });
  const registry = new AgentRegistry({ stateDir: dir, homePath: dir, workspaceRoots: [dir], limits: { total: 2 * 1024 ** 3, maxRunningAgents: 3, maxDesktops: 0 } });
  t.after(() => registry.shutdown());
  const messages: ServerMessage[] = [];
  const client: AgentClient = { send: (message) => { messages.push(message); } };
  registry.addClient(client);
  let next = 0;
  const call = async <T = unknown>(message: Record<string, unknown>): Promise<T> => {
    const requestId = `r${next++}`;
    await registry.handle({ ...message, requestId } as never, client);
    const reply = messages.find((m) => m.type === "reply" && m.requestId === requestId) as Extract<ServerMessage, { type: "reply" }>;
    if (reply.error) throw new Error(reply.error);
    return reply.data as T;
  };
  await call({ type: "set_knowledge_identity", identity: "human:tester" });
  await call({ type: "create_knowledge", name: "Finance" });
  salesDb(path.join(registry.knowledge.store.root("finance"), "data", "sales.db"));
  await call({
    type: "kb_save_concept", knowledgeId: "finance", create: true, verify: true,
    concept: {
      path: "computations/revenue.md", type: "Attested Computation", title: "Revenue for a year",
      computation: { runtime: "sqlite", database: "/data/sales.db", parameters: [{ name: "year", type: "integer", required: true }], attester: "builtin" },
      body: "# Computation\n\n```sql\nSELECT SUM(amount) AS revenue FROM orders WHERE status = 'delivered' AND year = :year\n```\n",
    },
  });
  const root = registry.knowledge.store.root("finance");
  const fm = parseMarkdown(fs.readFileSync(path.join(root, "computations", "revenue.md"), "utf8")).frontmatter!;
  assert.equal(fm.runtime, "sqlite");
  assert.deepEqual(fm.parameters, [{ name: "year", type: "integer", required: true }]);
  assert.equal(fm["x-capydesk-database"], "/data/sales.db");
  assert.deepEqual(fm.attester, { resource: `/${BUILTIN_ATTESTER_PATH}` });
  assert.equal(fs.readFileSync(path.join(root, BUILTIN_ATTESTER_PATH), "utf8"), BUILTIN_SQL_ATTESTER, "CapyDesk's attester is put in the bundle");
  assert.deepEqual(validateBundle(root).findings.filter((finding) => finding.path.startsWith("computations/revenue")), []);

  // From the page.
  const outcome = await call<{ value: number; attested: boolean }>({ type: "kb_compute", knowledgeId: "finance", path: "computations/revenue.md", params: { year: 2025 } });
  assert.deepEqual([outcome.value, outcome.attested], [150.5, true]);

  // An agent with it mounted.
  await registry.handle({ type: "update_agent", agentId: "agent-a", profile: { name: "分析师", desktop: { mode: "none" }, knowledge: [{ id: "finance", access: "read" }] } }, undefined);
  const ask = (request: unknown) => (registry as unknown as { serverRequest(id: string, r: unknown): Promise<KnowledgeToolReply & { details?: Record<string, unknown> }> }).serverRequest("agent-a", request);
  const reply = await ask({ op: "kb_compute", kb: "finance", concept: "computations/revenue", params: { year: 2025 } });
  assert.ok(reply.ok, reply.ok ? "" : reply.error);
  assert.match(reply.text, /^Computation computations\/revenue \("Revenue for a year"\) in "Finance" — runtime sqlite, parameters year=2025\./);
  assert.match(reply.text, /Value: 150\.5 — ATTESTED: CapyDesk's attester confirmed .*\(run run-[0-9a-f]{12}, \/data\/sales\.db, /);
  assert.match(reply.text, /Definition: human-reviewed \(confirmed in CapyDesk\) · stable\./);
  assert.match(reply.text, /\| revenue \|\n\| --- \|\n\| 150\.5 \|/);
  assert.deepEqual([reply.details?.value, reply.details?.attested], [150.5, true]);
  const bad = await ask({ op: "kb_compute", kb: "finance", concept: "computations/revenue", params: { year: "last year" } });
  assert.equal(bad.ok, false);
  assert.match((bad as { error: string }).error, /must be an integer/);
  assert.match(((await ask({ op: "kb_load", kb: "finance" })) as { text: string }).text, /Get such a value only with knowledge_compute/);

  // The agent can't change the computation's file: phase 4's write guard; here the base is read-only for it anyway.
  assert.equal(registry.get("agent-a")!.profile.knowledge?.[0].access, "read");
});
