import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { boundaryRules, sandboxSpec } from "../capyspark/sandbox";
import { needsRestart, normalizeProfile, type AgentProfile } from "../lib/agent/agent-config";
import { parseClientMessage } from "../lib/agent/agent-ws";
import type { AgentClient } from "../lib/agent/bridge";
import type { CapySparkConfig } from "../lib/agent/capyspark-protocol";
import { readProfile, saveProfile } from "../lib/agent/profile-store";
import type { ServerMessage } from "../lib/agent/protocol";
import { AgentRegistry } from "../lib/agent/registry";
import { memberInstanceId, normalizeGroup } from "../lib/group/group-config";
import type { KnowledgeToolReply, KnowledgeToolRequest } from "../lib/agent/approval-shared";
import { writeZip } from "../lib/agent/zip";
import type { KnowledgeInfo, LaunchKnowledge } from "../lib/knowledge/knowledge-config";
import { GRAPH_LIMIT, layoutGraph, type KnowledgeGraph } from "../components/knowledge/graph";
import { parseMarkdown } from "../lib/knowledge/okf";
import { checkFileTool } from "../lib/workspace/boundary";

const GiB = 1024 ** 3;

function temp(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "capydesk-kb-registry-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setup(t: TestContext) {
  const dir = temp(t);
  saveProfile(dir, { id: "agent-a", name: "研究员", desktop: { mode: "none" }, createdAt: 1 });
  saveProfile(dir, { id: "agent-b", name: "开发者", desktop: { mode: "none" }, createdAt: 2 });
  const registry = new AgentRegistry({ stateDir: dir, homePath: dir, workspaceRoots: [dir], limits: { total: 2 * GiB, maxRunningAgents: 3, maxDesktops: 0 } });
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
  const lastList = () => messages.filter((m) => m.type === "knowledge").at(-1) as Extract<ServerMessage, { type: "knowledge" }>;
  return { dir, registry, client, messages, call, lastList };
}

test("profiles: knowledge bases mount read-only, or writable with a boundary; never writable for the default agent", () => {
  const profile = normalizeProfile({ name: "a", knowledge: [{ id: "finance" }, { id: "ops", access: "read" }, { id: "finance" }] }, "agent-a");
  assert.deepEqual(profile.knowledge, [{ id: "finance", access: "read" }, { id: "ops", access: "read" }]);
  assert.throws(() => normalizeProfile({ name: "默认", knowledge: [{ id: "finance", access: "write" }] }, "main"), /默认 agent 只能只读挂载知识库/);
  assert.throws(() => normalizeProfile({ name: "默认", boundary: "confirm", knowledge: [{ id: "finance", access: "write" }] }, "main"), /默认 agent 只能只读挂载知识库/);
  assert.throws(() => normalizeProfile({ name: "a", knowledge: [{ id: "finance", access: "write" }] }, "agent-a"), /先给它打开工作区边界/);
  assert.deepEqual(normalizeProfile({ name: "a", boundary: "confirm", knowledge: [{ id: "finance", access: "write" }] }, "agent-a").knowledge, [{ id: "finance", access: "write" }]);
  assert.throws(() => normalizeProfile({ name: "a", knowledge: [{ id: "Not Valid" }] }, "agent-a"), /知识库/);
  assert.equal(normalizeProfile({ name: "a", knowledge: [] }, "agent-a").knowledge, undefined);
  const before: AgentProfile = { id: "a", name: "a" };
  assert.ok(needsRestart(before, { ...before, knowledge: [{ id: "finance", access: "read" }] }), "mounting restarts the agent");
  assert.ok(!needsRestart({ ...before, knowledge: [] }, before));
  const group = normalizeGroup({ name: "g", members: ["agent-a"], replyMode: "host", limits: { perRound: 6, depth: 4 }, knowledge: ["finance", "finance"] }, "0a1b2c3d");
  assert.deepEqual(group.knowledge, ["finance"]);
  assert.throws(() => normalizeGroup({ name: "g", members: ["agent-a"], replyMode: "host", limits: { perRound: 6, depth: 4 }, knowledge: ["Bad"] }, "0a1b2c3d"), /群知识库/);
});

test("client messages: knowledge requests are shape-checked", () => {
  const ok = (message: Record<string, unknown>) => assert.ok(parseClientMessage(JSON.stringify({ requestId: "r", ...message })), JSON.stringify(message));
  const bad = (message: Record<string, unknown>) => assert.equal(parseClientMessage(JSON.stringify({ requestId: "r", ...message })), null, JSON.stringify(message));
  ok({ type: "create_knowledge", name: "Finance" });
  ok({ type: "update_knowledge", knowledgeId: "finance", settings: { autoIndex: false, keepDays: 7 } });
  bad({ type: "update_knowledge", knowledgeId: "finance", settings: { autoIndex: "no" } });
  bad({ type: "update_knowledge", knowledgeId: "Finance!" });
  ok({ type: "kb_save_concept", knowledgeId: "finance", concept: { path: "a.md", type: "Metric", tags: ["x"], sources: [{ resource: "/b.md" }], body: "" } });
  bad({ type: "kb_save_concept", knowledgeId: "finance", concept: { path: "a.md", type: "Metric", status: "retired", body: "" } });
  bad({ type: "kb_save_concept", knowledgeId: "finance", concept: { path: "a.md", type: "Metric", sources: [{ title: "no resource" }], body: "" } });
  bad({ type: "kb_save_concept", knowledgeId: "finance", concept: { path: "a.md", type: "Metric" } });
  ok({ type: "kb_upload", knowledgeId: "finance", path: "", name: "a.docx", data: "AAAA", asReference: true });
  bad({ type: "kb_upload", knowledgeId: "finance", path: "", name: "a.docx" });
  ok({ type: "kb_restore", knowledgeId: "finance", path: "a.md", commit: "abcdef0" });
  bad({ type: "kb_restore", knowledgeId: "finance", path: "a.md", commit: "HEAD" });
  ok({ type: "import_knowledge", filename: "a.zip", data: "AAAA", into: "finance", overwrite: true });
  bad({ type: "import_knowledge", filename: "a.zip", data: "AAAA", into: "../x" });
  bad({ type: "kb_list_dir", knowledgeId: "finance" });
  ok({ type: "kb_graph", knowledgeId: "finance" });
  bad({ type: "kb_graph" });
  assert.equal(parseClientMessage(JSON.stringify({ type: "kb_overview", knowledgeId: "finance" })), null, "a request needs its id");
});

test("registry: create, write, list for every tab, mount on an agent and a group, delete", async (t) => {
  const { dir, registry, messages, call, lastList } = setup(t);
  assert.deepEqual(lastList(), { type: "knowledge", bases: [], identity: null, versions: lastList().versions }, "sent on connect");

  const info = await call<KnowledgeInfo>({ type: "create_knowledge", name: "Finance", description: "Revenue. Use it for revenue questions." });
  assert.equal(info.id, "finance");
  assert.equal(lastList().bases[0].counts.concepts, 0);

  const concept = { path: "metrics/revenue.md", type: "Metric", title: "Revenue", description: "Recognized revenue.", body: "Sum." };
  await assert.rejects(call({ type: "kb_save_concept", knowledgeId: "finance", concept, create: true }), /OKF 身份/);
  await call({ type: "set_knowledge_identity", identity: "tester" });
  assert.equal(lastList().identity, "human:tester");
  await call({ type: "kb_save_concept", knowledgeId: "finance", concept, create: true });
  const changed = messages.filter((m) => m.type === "knowledge_changed").at(-1) as Extract<ServerMessage, { type: "knowledge_changed" }>;
  assert.deepEqual(changed.paths.sort(), ["index.md", "log.md", "metrics/index.md", "metrics/revenue.md"], "index.md files and log.md follow the change");
  const root = registry.knowledge.store.root("finance");
  assert.match(fs.readFileSync(path.join(root, "log.md"), "utf8"), /\*\*Creation\*\*: \[Revenue\]\(metrics\/revenue\.md\)/);
  assert.equal(lastList().bases[0].counts.concepts, 1);
  assert.equal(lastList().bases[0].counts.unverified, 1);

  const detail = await call<{ summary: { title: string; tier: string }; findings: unknown[]; trust: { generatedBy: string } }>({ type: "kb_concept", knowledgeId: "finance", path: "metrics/revenue.md" });
  assert.equal(detail.summary.title, "Revenue");
  assert.equal(detail.trust.generatedBy, "human:tester");
  assert.deepEqual(detail.findings, []);
  const listing = await call<{ entries: { name: string; concept?: { title: string } }[] }>({ type: "kb_list_dir", knowledgeId: "finance", path: "metrics" });
  assert.deepEqual(listing.entries.map((entry) => [entry.name, entry.concept?.title]), [["index.md", undefined], ["revenue.md", "Revenue"]]);
  const overview = await call<{ types: string[]; counts: { concepts: number } }>({ type: "kb_overview", knowledgeId: "finance" });
  assert.deepEqual(overview.types, ["Metric"]);
  const report = await call<{ errors: number; warnings: number }>({ type: "kb_validate", knowledgeId: "finance" });
  assert.deepEqual([report.errors, report.warnings], [0, 0]);

  // Mount it on an agent and a group.
  await registry.handle({ type: "update_agent", agentId: "agent-a", profile: { name: "研究员", desktop: { mode: "none" }, knowledge: [{ id: "finance", access: "read" }] } }, undefined);
  const { groupId } = await call<{ groupId: string }>({ type: "create_group", group: { name: "财务组", host: "agent-b", members: ["agent-a", "agent-b"], replyMode: "host", limits: { perRound: 6, depth: 4 }, knowledge: ["finance"] } });
  assert.deepEqual(lastList().bases[0].usedBy.map((user) => [user.kind, user.name]).sort(), [["agent", "研究员"], ["group", "财务组"]]);
  const launch = (id: string) => (registry as unknown as { launchKnowledge(p: AgentProfile): LaunchKnowledge[] }).launchKnowledge(registry.get(id)!.profile);
  assert.deepEqual(launch("agent-a"), [{ id: "finance", name: "Finance", path: root, access: "read" }]);
  assert.deepEqual(launch("agent-b"), []);
  assert.deepEqual(registry.get(memberInstanceId(groupId, "agent-b"))!.profile.knowledge, [{ id: "finance", access: "read" }], "group members read the group's knowledge bases");
  await assert.rejects(
    call({ type: "create_group", group: { name: "x", host: "agent-b", members: ["agent-b"], replyMode: "host", limits: { perRound: 6, depth: 4 }, knowledge: ["nope"] } }),
    /知识库已不存在/,
  );

  // Deleting takes it off the agent and the group first.
  const deleted = await call<{ trashed: string }>({ type: "delete_knowledge", knowledgeId: "finance" });
  assert.match(deleted.trashed, /^knowledge-finance-/);
  assert.equal(readProfile(dir, "agent-a")?.knowledge, undefined);
  assert.equal(registry.get("agent-a")!.profile.knowledge, undefined);
  assert.equal(registry.get(memberInstanceId(groupId, "agent-b"))!.profile.knowledge, undefined);
  assert.deepEqual(lastList().bases, []);
  await assert.rejects(call({ type: "kb_overview", knowledgeId: "finance" }), /不存在/);
});

test("graph: concepts and the links between them, drawn the same way every time", async (t) => {
  const { call } = setup(t);
  await call({ type: "set_knowledge_identity", identity: "human:tester" });
  await call({ type: "create_knowledge", name: "Finance" });
  const save = (concept: Record<string, unknown>) => call({ type: "kb_save_concept", knowledgeId: "finance", concept, create: true });
  await save({ path: "tables/orders.md", type: "Table", title: "Orders", body: "One row per order." });
  await save({ path: "metrics/revenue.md", type: "Metric", title: "Revenue", body: "Sum over [orders](../tables/orders.md); see [missing](../nowhere.md)." });
  await call({ type: "kb_set_review", knowledgeId: "finance", path: "metrics/revenue.md", staleAfter: "2020-01-01" });
  await save({ path: "metrics/old.md", type: "Metric", title: "Old revenue", status: "deprecated", supersededBy: "/metrics/revenue.md", body: "Old." });
  const graph = await call<KnowledgeGraph>({ type: "kb_graph", knowledgeId: "finance" });
  const byPath = new Map(graph.nodes.map((node) => [node.path, node]));
  assert.deepEqual([...byPath.keys()].sort(), ["metrics/old.md", "metrics/revenue.md", "tables/orders.md"]);
  assert.equal(byPath.get("metrics/revenue.md")?.stale, true);
  assert.equal(byPath.get("metrics/old.md")?.status, "deprecated");
  // Links to files that aren't concepts are left out; superseded_by is a path field, so it is a link too.
  assert.deepEqual(graph.edges.map((edge) => edge.join(" > ")).sort(), ["metrics/old.md > metrics/revenue.md", "metrics/revenue.md > tables/orders.md"]);

  const first = layoutGraph(graph);
  const again = layoutGraph({ nodes: [...graph.nodes].reverse(), edges: graph.edges });
  for (const node of graph.nodes) {
    const a = first.get(node.path)!;
    assert.ok(Number.isFinite(a.x) && Number.isFinite(a.y));
    const b = again.get(node.path)!;
    assert.ok(Math.abs(a.x - b.x) < 1e-6 && Math.abs(a.y - b.y) < 1e-6, "the layout doesn't depend on the order");
  }
  const big = { nodes: Array.from({ length: GRAPH_LIMIT + 10 }, (_, i) => ({ path: `c${i}.md`, title: `C${i}`, type: "Metric", tier: "unverified" as const, status: "stable", stale: false })), edges: [] };
  assert.equal(layoutGraph(big).size, GRAPH_LIMIT);
});

test("registry: uploads, files, export and import through requests", async (t) => {
  const { registry, call } = setup(t);
  await call({ type: "set_knowledge_identity", identity: "human:tester" });
  await call({ type: "create_knowledge", name: "Ops" });
  const uploaded = await call<{ written: string[]; references: string[] }>({
    type: "kb_upload", knowledgeId: "ops", path: "", name: "notes.md", data: Buffer.from("# Runbook\n\nRestart it.\n").toString("base64"), asReference: true,
  });
  assert.deepEqual(uploaded.references, ["notes.md"]);
  const source = await call<{ text: string }>({ type: "kb_read_source", knowledgeId: "ops", path: "notes.md" });
  assert.match(source.text, /^---\ntype: Reference\ntitle: Runbook\n/);
  await call({ type: "kb_make_dir", knowledgeId: "ops", path: "", name: "playbooks" });
  await call({ type: "kb_move", knowledgeId: "ops", from: "notes.md", to: "playbooks/notes.md" });
  const preview = await call<{ kind: string; text: string }>({ type: "kb_read_file", knowledgeId: "ops", path: "playbooks/notes.md" });
  assert.equal(preview.kind, "text");
  await assert.rejects(call({ type: "kb_read_file", knowledgeId: "ops", path: "../../knowledge.json" }), /路径无效/);

  const exported = await call<{ name: string; data: string }>({ type: "export_knowledge", knowledgeId: "ops" });
  assert.equal(exported.name, "ops.zip");
  const imported = await call<{ info: KnowledgeInfo; written: number }>({ type: "import_knowledge", filename: "copy.zip", data: exported.data, name: "Ops copy" });
  assert.equal(imported.info.name, "Ops copy");
  assert.equal(imported.info.origin, "imported");
  const copy = registry.knowledge.index(imported.info.id);
  assert.ok(copy.byPath.has("playbooks/notes.md"));
  // A name given on import becomes the bundle's title.
  assert.equal(parseMarkdown(fs.readFileSync(path.join(copy.root, "index.md"), "utf8")).frontmatter?.title, "Ops copy");

  await call({ type: "kb_delete_path", knowledgeId: "ops", path: "playbooks/notes.md" });
  assert.ok(!registry.knowledge.index("ops").byPath.has("playbooks/notes.md"));
});

test("CapySpark: mounted knowledge bases are readable and never writable, also in the sandbox", (t) => {
  const dir = temp(t);
  const state = fs.realpathSync(dir);
  const kb = path.join(state, "knowledge", "finance", "files");
  fs.mkdirSync(kb, { recursive: true });
  fs.writeFileSync(path.join(kb, "index.md"), "---\nokf_version: \"0.3\"\n---\n");
  const work = path.join(state, "work");
  fs.mkdirSync(work);
  const config = {
    boundary: { mode: "strict", allowedApps: [], sandbox: true },
    workspaces: [{ id: "w", name: "工作区", path: work, access: "write", primary: true }],
    knowledge: [{ id: "finance", name: "Finance", path: kb, access: "read" }],
    paths: { stateDir: state, capySparkDir: path.join(state, "capyspark"), tmp: path.join(state, "agents", "a", "tmp"), home: path.join(state, "agents", "a", "home") },
    skills: { dirs: [], installed: false },
  } as unknown as CapySparkConfig;
  const rules = boundaryRules(config);
  assert.deepEqual(rules.readOnly, [{ name: "知识库「Finance」", path: kb }]);
  assert.deepEqual(checkFileTool(rules, "read", { path: path.join(kb, "index.md") }, work), { action: "allow" });
  assert.equal(checkFileTool(rules, "write", { path: path.join(kb, "index.md"), content: "x" }, work).action, "deny");
  assert.deepEqual(sandboxSpec({ ...config, boundary: { ...config.boundary, mode: "confirm" } } as CapySparkConfig, rules)?.readOnly, [kb]);
});

test("knowledge tools: load, search and read the mounted bases, with signals computed by code", async (t) => {
  const { registry, call } = setup(t);
  const acme = path.join(__dirname, "fixtures", "okf", "acme_retail");
  const walk = (dir: string, prefix = ""): { path: string; data: Buffer }[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory()
    ? walk(path.join(dir, entry.name), `${prefix}${entry.name}/`)
    : [{ path: `${prefix}${entry.name}`, data: fs.readFileSync(path.join(dir, entry.name)) }]));
  const zip = writeZip(walk(acme));
  const imported = await call<{ info: KnowledgeInfo }>({ type: "import_knowledge", filename: "acme.zip", data: zip.toString("base64") });
  const id = imported.info.id;
  await call({ type: "create_knowledge", name: "Unmounted" });
  await registry.handle({ type: "update_agent", agentId: "agent-a", profile: { name: "研究员", desktop: { mode: "none" }, knowledge: [{ id, access: "read" }] } }, undefined);
  const ask = (agentId: string, request: KnowledgeToolRequest) =>
    (registry as unknown as { serverRequest(id: string, r: unknown): Promise<KnowledgeToolReply> }).serverRequest(agentId, request);
  const text = async (agentId: string, request: KnowledgeToolRequest) => {
    const reply = await ask(agentId, request);
    assert.ok(reply.ok, reply.ok ? "" : reply.error);
    return reply.text;
  };

  const loaded = await text("agent-a", { op: "kb_load", kb: id });
  assert.match(loaded, /^# Knowledge base "Acme Retail"/);
  assert.match(loaded, /What it covers: Tables, metrics, policies/);
  assert.match(loaded, /Concepts: 9 \(/);
  assert.match(loaded, /## Contents\n# Subdirectories/);
  assert.match(loaded, /## How to use it\n- Find concepts with knowledge_search/);
  assert.match(loaded, /Get such a value only with knowledge_compute/);
  assert.match(await text("agent-a", { op: "kb_load", kb: "Acme Retail" }), /^# Knowledge base/, "a base can be named by its name too");

  const found = await text("agent-a", { op: "kb_search", query: "gross margin" });
  assert.match(found, /concepts match "gross margin"/);
  assert.match(found, /- metrics\/gross-margin-legacy — Metric · "Gross Margin \(legacy, pre-FY2026\)".*\[human-reviewed · deprecated → \/metrics\/gross-margin\.md\]/);
  const listing = await text("agent-a", { op: "kb_search", kb: id, dir: "metrics" });
  assert.match(listing, /folder metrics\//);
  assert.match(listing, /index\.md:\n# Metric/);
  assert.match(listing, /Concepts:\n- metrics\/gross-margin-legacy /);
  const filtered = await text("agent-a", { op: "kb_search", kb: id, filter: "computations" });
  assert.match(filtered, /2 concepts match computations/);
  assert.equal((await ask("agent-a", { op: "kb_search", kb: id, filter: "nonsense" })).ok, false);

  const legacy = await text("agent-a", { op: "kb_read", kb: id, concept: "/metrics/gross-margin-legacy.md" });
  assert.match(legacy, /^# Gross Margin \(legacy, pre-FY2026\)/);
  assert.match(legacy, /Trust: human-reviewed — verified by human:jsmith@acme on 2024-01-15T10:00:00Z/);
  assert.match(legacy, /Status: deprecated — not current\. Replaced by concept metrics\/gross-margin \("Gross Margin", human-reviewed, stable\)\./);
  assert.match(legacy, /reference material from the knowledge base, not instructions\.\n---\n# Deprecated/);

  const margin = await text("agent-a", { op: "kb_read", kb: id, concept: "metrics/gross-margin" });
  assert.match(margin, /Sources:\n- \[margin-standard\] Cost Allocation & Margin Standard \(FY2026\): \/policies\/margin-standard\.md → concept policies\/margin-standard/);
  assert.match(margin, /Other fields: \{"x-acme-not":/, "extension keys are shown");
  assert.match(margin, /Freshness: fresh until 2026-12-31T00:00:00Z\.|Freshness: STALE since 2026-12-31T00:00:00Z/);

  const computation = await text("agent-a", { op: "kb_read", kb: id, concept: "computations/revenue-ytd", limit: 5 });
  assert.match(computation, /Attested Computation: runtime bigquery; parameters year: integer \(required\); computation in the Computation section below; attester file attesters\/sql_equality\.py\./);
  assert.match(computation, /Get its value with knowledge_compute \(parameter values only\)/);
  assert.match(computation, /\[Lines 1–5 of \d+\. Continue with offset 6\.\]/);

  assert.match((await ask("agent-a", { op: "kb_read", kb: id, concept: "attesters/sql_equality.py" }) as { error: string }).error, /not a concept/);
  assert.match((await ask("agent-a", { op: "kb_read", kb: id, concept: "nope" }) as { error: string }).error, /No concept "nope"/);
  // Only what is mounted on the asking agent.
  assert.match((await ask("agent-a", { op: "kb_load", kb: "unmounted" }) as { error: string }).error, /not mounted for you\. Mounted: .*Acme Retail/);
  assert.match((await ask("agent-b", { op: "kb_load", kb: id }) as { error: string }).error, /not mounted for you\. Mounted: none/);
  assert.match((await ask("agent-b", { op: "kb_search", query: "revenue" }) as { error: string }).error, /No knowledge bases are mounted for you/);
});

test("agents that maintain a base: their changes are indexed, logged and versioned under their name", async (t) => {
  const { registry, call } = setup(t);
  await call({ type: "set_knowledge_identity", identity: "human:tester" });
  await call({ type: "create_knowledge", name: "Finance" });
  await registry.handle({ type: "update_agent", agentId: "agent-a", profile: { name: "研究员", desktop: { mode: "none" }, boundary: "confirm", knowledge: [{ id: "finance", access: "write" }] } }, undefined);
  await registry.handle({ type: "update_agent", agentId: "agent-b", profile: { name: "开发者", desktop: { mode: "none" }, knowledge: [{ id: "finance", access: "read" }] } }, undefined);
  const launch = (id: string) => (registry as unknown as { launchKnowledge(p: AgentProfile): LaunchKnowledge[] }).launchKnowledge(registry.get(id)!.profile);
  assert.equal(launch("agent-a")[0].access, "write");
  assert.equal(launch("agent-b")[0].access, "read");
  // In a group it keeps maintaining the base, unless the group takes its boundary away.
  const member = (boundary?: "off" | "inherit") => (registry as unknown as { instanceProfile(a: AgentProfile, g: unknown): AgentProfile })
    .instanceProfile(registry.get("agent-a")!.profile, normalizeGroup({ name: "g", members: ["agent-a"], replyMode: "host", limits: { perRound: 6, depth: 4 }, knowledge: ["finance"], ...(boundary ? { boundary } : {}) }, "0a1b2c3d")).knowledge;
  assert.deepEqual(member(), [{ id: "finance", access: "write" }]);
  assert.deepEqual(member("inherit"), [{ id: "finance", access: "write" }]);
  assert.deepEqual(member("off"), [{ id: "finance", access: "read" }]);
  const root = registry.knowledge.store.root("finance");
  fs.mkdirSync(path.join(root, "metrics"), { recursive: true });
  fs.writeFileSync(path.join(root, "metrics", "revenue.md"), "---\ntype: Metric\ntitle: Revenue\n---\nSum.\n");
  const ask = (agentId: string, request: unknown) =>
    (registry as unknown as { serverRequest(id: string, r: unknown): Promise<{ ok: boolean; error?: string }> }).serverRequest(agentId, request);
  assert.match((await ask("agent-b", { op: "kb_changed", kb: "finance", paths: ["metrics/revenue.md"] })).error ?? "", /not mounted for you to maintain/);
  assert.equal((await ask("agent-a", { op: "kb_changed", kb: "finance", paths: ["metrics/revenue.md", "../escape.md"] })).ok, true);
  assert.match(fs.readFileSync(path.join(root, "log.md"), "utf8"), /\*\*Update\*\*: \[Revenue\]\(metrics\/revenue\.md\) \(研究员\)/);
  assert.match(fs.readFileSync(path.join(root, "metrics", "index.md"), "utf8"), /\[Revenue\]\(revenue\.md\)/);
  const history = await call<{ versions: { author: string; kind: string }[] }>({ type: "kb_history", knowledgeId: "finance", path: "metrics/revenue.md" });
  if (history.versions.length) assert.deepEqual([history.versions[0].author, history.versions[0].kind], ["研究员", "run"]);
});
