import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { createDocx } from "../lib/document/docx";
import { readZip, writeZip } from "../lib/agent/zip";
import { BundleIndexer } from "../lib/knowledge/bundle";
import { appendLog, writeBundleMeta, writeConcept } from "../lib/knowledge/edit";
import { linkPath, normalizeKnowledgeGrants } from "../lib/knowledge/knowledge-config";
import { parseMarkdown, trustOf } from "../lib/knowledge/okf";
import { conceptPathOf, IMPORT_ACTOR, KnowledgeStore } from "../lib/knowledge/store";
import { validateBundle } from "../lib/knowledge/validate";

const FIXTURES = path.join(__dirname, "fixtures", "okf");
const WHEN = new Date("2026-12-01T08:00:00Z");

function tempState(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "capydesk-knowledge-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function storeWithIdentity(t: TestContext, options: Partial<ConstructorParameters<typeof KnowledgeStore>[0]> = {}) {
  const store = new KnowledgeStore({ stateDir: tempState(t), ...options });
  store.setIdentity("human:tester");
  return store;
}

const readFile = (store: KnowledgeStore, id: string, file: string) => fs.readFileSync(path.join(store.root(id), file), "utf8");

// ---- writing files ----------------------------------------------------------

test("concept form: a new file in the usual order, with generated and quoted values", () => {
  const { text, changed } = writeConcept({
    path: "metrics/revenue.md",
    type: "Metric",
    title: "Revenue",
    description: "Recognized revenue\nfor a year.",
    tags: ["finance", "finance", "true"],
    sources: [{ id: "policy", resource: "/policies/revenue.md", title: "Policy", author: "team:fpa", lastModified: "2026-06-01" }],
    body: "\n\n# Definition\nText.[^policy]\n\n[^policy]: Policy\n\n",
  }, null, { by: "human:tester", at: WHEN });
  assert.equal(changed, true);
  assert.equal(text, [
    "---",
    "type: Metric",
    "title: Revenue",
    "description: Recognized revenue for a year.",
    "tags: [ finance, \"true\" ]",
    "generated: { by: \"human:tester\", at: \"2026-12-01T08:00:00Z\" }",
    "sources:",
    "  - id: policy",
    "    resource: /policies/revenue.md",
    "    title: Policy",
    "    author: \"team:fpa\"",
    "    last_modified: \"2026-06-01\"",
    "---",
    "",
    "# Definition",
    "Text.[^policy]",
    "",
    "[^policy]: Policy",
    "",
  ].join("\n"));
  const parsed = parseMarkdown(text);
  assert.deepEqual(parsed.frontmatter?.tags, ["finance", "true"]);
});

test("concept form: editing keeps unknown keys, comments, verifications and the file's form", () => {
  const existing = [
    "---",
    "type: Metric",
    "# a comment the author wrote",
    "title: Revenue",
    "x-acme-owner: finance",
    "status: stable",
    "generated: { by: reference_agent/gemini, at: 2026-06-20T14:00:00Z }",
    "verified:",
    "  - { by: human:jsmith@acme, at: 2026-06-25T09:00:00Z }",
    "stale_after: 2026-12-31T00:00:00Z",
    "---",
    "",
    "Body.",
    "",
  ].join("\n");
  const same = writeConcept({ path: "m.md", type: "Metric", title: "Revenue", status: "stable", body: "Body.\n" }, existing, { by: "human:tester", at: WHEN });
  assert.equal(same.changed, false, "nothing the form holds changed");
  assert.equal(same.text, existing, "an unchanged save writes the same bytes");

  const edited = writeConcept({ path: "m.md", type: "Metric", title: "Revenue (FY)", status: "stable", body: "Body, edited." }, existing, { by: "human:tester", at: WHEN });
  assert.equal(edited.changed, true);
  assert.match(edited.text, /# a comment the author wrote/);
  assert.match(edited.text, /x-acme-owner: finance/);
  assert.match(edited.text, /verified:\n  - \{ by: human:jsmith@acme, at: 2026-06-25T09:00:00Z \}/);
  assert.match(edited.text, /stale_after: 2026-12-31T00:00:00Z/);
  assert.match(edited.text, /generated: \{ by: "human:tester", at: "2026-12-01T08:00:00Z" \}/);
  const fm = parseMarkdown(edited.text).frontmatter!;
  assert.equal(trustOf(fm).tier, "unverified", "the old review predates the new content");
  assert.equal(fm.status, "stable", "a stated status stays");
});

test("concept form: status, replacement and sources", () => {
  const deprecated = writeConcept({ path: "a.md", type: "Metric", status: "deprecated", supersededBy: "/b.md", body: "" }, null, { by: "human:t", at: WHEN });
  assert.deepEqual(parseMarkdown(deprecated.text).frontmatter?.superseded_by, "/b.md");
  const restored = writeConcept({ path: "a.md", type: "Metric", status: "stable", supersededBy: "/b.md", body: "", sources: [] }, deprecated.text, { by: "human:t", at: WHEN });
  const fm = parseMarkdown(restored.text).frontmatter!;
  assert.equal(fm.superseded_by, undefined, "superseded_by goes with deprecated");
  assert.equal(fm.status, "stable");
  assert.throws(() => writeConcept({ path: "a.md", type: " ", body: "" }, null, { by: "human:t", at: WHEN }), /类型/);
  assert.throws(() => writeConcept({ path: "a.md", type: "X", body: "" }, "---\ntype: [\n---\n", { by: "human:t", at: WHEN }), /源文件/);
});

test("bundle metadata: set in the root index.md; a missing frontmatter is added; the body stays", () => {
  const fresh = writeBundleMeta(null, { title: "Finance", description: "Use it for revenue questions.", okfVersion: true });
  assert.equal(fresh, "---\nokf_version: \"0.3\"\ntitle: Finance\ndescription: Use it for revenue questions.\n---\n");
  const legacy = writeBundleMeta("# Index\n\n* [a](a.md)\n", { title: "Old" });
  assert.equal(legacy, "---\ntitle: Old\n---\n# Index\n\n* [a](a.md)\n", "a bundle that declares no version keeps declaring none");
  const renamed = writeBundleMeta(fresh, { title: "Finance 2", description: "" });
  assert.equal(renamed, "---\nokf_version: \"0.3\"\ntitle: Finance 2\n---\n");
});

test("log: newest date first; entries of the same day stay together", () => {
  const first = appendLog(null, "2026-12-01", ["**Creation**: [A](a.md)"]);
  assert.equal(first, "# 更新记录\n\n## 2026-12-01\n\n* **Creation**: [A](a.md)\n");
  const same = appendLog(first, "2026-12-01", ["**Update**: [B](b.md)"]);
  assert.equal(same, "# 更新记录\n\n## 2026-12-01\n\n* **Creation**: [A](a.md)\n* **Update**: [B](b.md)\n");
  const next = appendLog(same, "2026-12-02", ["**Deletion**: a.md"]);
  assert.equal(next, "# 更新记录\n\n## 2026-12-02\n\n* **Deletion**: a.md\n\n## 2026-12-01\n\n* **Creation**: [A](a.md)\n* **Update**: [B](b.md)\n");
});

test("paths and grants", () => {
  assert.equal(conceptPathOf("metrics/revenue"), "metrics/revenue.md");
  assert.equal(conceptPathOf("/metrics/revenue.md"), "metrics/revenue.md");
  for (const bad of ["index.md", "a/log.md", "../x.md", ".hidden/x.md", "a//../../b", "", 3]) assert.throws(() => conceptPathOf(bad), String(bad));
  assert.equal(linkPath("references/季度 报告(1).md"), "references/季度%20报告%281%29.md");
  assert.deepEqual(normalizeKnowledgeGrants([{ id: "finance" }, { id: "finance", access: "write" }, { id: "ops", access: "write" }]), [
    { id: "finance", access: "read" }, { id: "ops", access: "write" },
  ]);
  assert.throws(() => normalizeKnowledgeGrants([{ id: "Bad Id" }]));
  assert.throws(() => normalizeKnowledgeGrants([{ id: "x", access: "admin" }]));
});

// ---- the store --------------------------------------------------------------

test("store: create, rename, settings, list after a restart, delete to the trash", (t) => {
  const state = tempState(t);
  const store = new KnowledgeStore({ stateDir: state });
  const finance = store.create({ name: "Finance Metrics", description: "Revenue and margin. Use it for finance questions." });
  assert.equal(finance.id, "finance-metrics");
  assert.equal(finance.origin, "created");
  assert.deepEqual(finance.settings, { trustDeclared: false, autoIndex: true, autoLog: true });
  const chinese = store.create({ name: "运营手册" });
  assert.match(chinese.id, /^kb-[0-9a-f]{6}$/);
  assert.throws(() => store.create({ name: "x", id: "finance-metrics" }), /已被使用/);
  assert.throws(() => store.create({ name: " " }), /名称/);

  const meta = parseMarkdown(readFile(store, finance.id, "index.md")).frontmatter;
  assert.deepEqual(meta, { okf_version: "0.3", title: "Finance Metrics", description: "Revenue and margin. Use it for finance questions." });
  assert.deepEqual(validateBundle(store.root(finance.id)).findings, []);

  const updated = store.update(finance.id, { name: "Finance", settings: { autoLog: false, keepDays: 7 } });
  assert.equal(updated.name, "Finance");
  assert.deepEqual(updated.settings, { trustDeclared: false, autoIndex: true, autoLog: false, keepDays: 7 });

  const again = new KnowledgeStore({ stateDir: state });
  assert.deepEqual(again.list().map((info) => [info.id, info.name]), [[finance.id, "Finance"], [chinese.id, "运营手册"]]);
  const trashed = again.delete(chinese.id);
  assert.ok(fs.existsSync(path.join(trashed, "files", "index.md")));
  assert.ok(!again.has(chinese.id));
});

test("store: the user's identity is needed to write, and is a human: actor", (t) => {
  const store = new KnowledgeStore({ stateDir: tempState(t) });
  const base = store.create({ name: "kb" });
  assert.equal(store.identity(), null);
  assert.throws(() => store.saveConcept(base.id, { path: "a.md", type: "Metric", body: "" }), /OKF 身份/);
  assert.throws(() => store.setIdentity("human:two words"));
  assert.equal(store.setIdentity("linghan"), "human:linghan");
  assert.equal(store.identity(), "human:linghan");
});

test("store: save, edit, move with a stub, and the source editor", (t) => {
  const store = storeWithIdentity(t);
  const { id } = store.create({ name: "kb" });
  assert.deepEqual(store.saveConcept(id, { path: "metrics/revenue", type: "Metric", title: "Revenue", body: "# Definition\nSum." }, { create: true }), { path: "metrics/revenue.md", changed: true });
  assert.throws(() => store.saveConcept(id, { path: "metrics/revenue.md", type: "Metric", body: "" }, { create: true }), /已经存在/);
  const written = parseMarkdown(readFile(store, id, "metrics/revenue.md")).frontmatter!;
  assert.equal((written.generated as { by: string }).by, "human:tester");

  const moved = store.saveConcept(id, { path: "metrics/sales.md", type: "Metric", title: "Sales", body: "Sum." }, { previousPath: "metrics/revenue.md", leaveStub: true });
  assert.deepEqual(moved, { path: "metrics/sales.md", changed: true, moved: "metrics/revenue.md" });
  const stub = parseMarkdown(readFile(store, id, "metrics/revenue.md")).frontmatter!;
  assert.equal(stub.status, "deprecated");
  assert.equal(stub.superseded_by, "/metrics/sales.md");

  assert.deepEqual(store.readSource(id, "metrics/sales.md").path, "metrics/sales.md");
  assert.throws(() => store.writeSource(id, "metrics/sales.md", "---\ntype: [\n---\n"), /frontmatter 有错误/);
  assert.throws(() => store.writeSource(id, "log.md", "---\na: 1\n---\n"), /log\.md/);
  assert.throws(() => store.writeSource(id, "metrics/index.md", "---\na: 1\n---\n"), /index\.md/);
  store.writeSource(id, "notes/readme.md", "# Notes\n");
  assert.equal(readFile(store, id, "notes/readme.md"), "# Notes\n");
  assert.throws(() => store.writeSource(id, "../escape.md", "x"), /路径无效/);

  fs.symlinkSync("/etc", path.join(store.root(id), "etc"));
  assert.throws(() => store.writeSource(id, "etc/x.md", "# x\n"), /不在这个知识库里/);
});

test("store: uploads — concepts kept, documents converted to references, assets kept", async (t) => {
  const store = storeWithIdentity(t, { pdfToText: async () => "--- Page 1 ---\nPDF text here" });
  const { id } = store.create({ name: "kb" });
  const concept = "---\ntype: Playbook\ntitle: On call\n---\n\nSteps.\n";
  const docx = createDocx("# Quarterly report\n\nRevenue grew.\n");
  const result = await store.upload(id, "", [
    { name: "on-call.md", data: Buffer.from(concept) },
    { name: "Q3 report.docx", data: docx },
    { name: "scan.pdf", data: Buffer.from("%PDF-1.4") },
    { name: "notes.md", data: Buffer.from("# Meeting notes\n\nDecisions.\n") },
    { name: "chart.png", data: Buffer.from("png") },
  ], { asReference: true });
  assert.deepEqual(result.written, [
    "on-call.md",
    "references/files/Q3 report.docx",
    "references/Q3 report.md",
    "references/files/scan.pdf",
    "references/scan.md",
    "notes.md",
    "chart.png",
  ]);
  assert.deepEqual(result.references, ["references/Q3 report.md", "references/scan.md", "notes.md"]);
  assert.equal(readFile(store, id, "on-call.md"), concept, "a concept is kept byte for byte");

  const reference = parseMarkdown(readFile(store, id, "references/Q3 report.md"));
  assert.equal(reference.frontmatter?.type, "Reference");
  assert.equal(reference.frontmatter?.status, "draft");
  assert.equal((reference.frontmatter?.generated as { by: string }).by, IMPORT_ACTOR);
  assert.deepEqual(reference.frontmatter?.sources, [{ id: "original", resource: "/references/files/Q3%20report.docx", title: "Q3 report.docx" }]);
  assert.match(reference.body, /Revenue grew\./);
  assert.match(readFile(store, id, "references/scan.md"), /PDF text here/);
  assert.equal(parseMarkdown(readFile(store, id, "notes.md")).frontmatter?.title, "Meeting notes");

  // The same names again get free names.
  const again = await store.upload(id, "", [{ name: "chart.png", data: Buffer.from("png") }]);
  assert.deepEqual(again.written, ["chart (2).png"]);
  const plain = await store.upload(id, "docs", [{ name: "plain.md", data: Buffer.from("# Plain\n") }]);
  assert.deepEqual(plain.written, ["docs/plain.md"], "without asReference, plain Markdown stays plain");
  await assert.rejects(store.upload(id, "", [{ name: ".env", data: Buffer.from("x") }]), /无效/);

  const failing = storeWithIdentity(t, { pdfToText: async () => { throw new Error("pdftotext missing"); } });
  const other = failing.create({ name: "kb2" });
  const note = await failing.upload(other.id, "", [{ name: "a.pdf", data: Buffer.from("%PDF") }]);
  assert.deepEqual(note.written, ["references/files/a.pdf"]);
  assert.match(note.notes[0], /pdftotext missing/);

  const report = validateBundle(store.root(id));
  assert.equal(report.errors, 0, JSON.stringify(report.findings));
});

test("store: import a bundle from a .zip, merge into one, export it again", (t) => {
  const store = storeWithIdentity(t);
  const source = path.join(FIXTURES, "acme_retail");
  const walk = (dir: string, prefix = ""): { path: string; data: Buffer }[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory()
    ? walk(path.join(dir, entry.name), `${prefix}${entry.name}/`)
    : [{ path: `acme_retail/${prefix}${entry.name}`, data: fs.readFileSync(path.join(dir, entry.name)) }]));
  const files = walk(source);
  const zip = writeZip([...files, { path: "README-outside.md", data: Buffer.from("# not in the bundle") }, { path: "acme_retail/.git/config", data: Buffer.from("x") }]);
  const { info, written } = store.importZip(zip, { filename: "acme.zip" });
  assert.equal(info.name, "Acme Retail");
  assert.equal(info.origin, "imported");
  assert.equal(info.settings.trustDeclared, true);
  assert.equal(written.length, files.length);
  assert.ok(!written.includes("README-outside.md") && !written.some((file) => file.includes(".git")));
  const index = new BundleIndexer().index(store.root(info.id));
  assert.equal(index.concepts.length, 9);

  // Merging the same files clashes unless overwrite.
  const target = store.create({ name: "target" });
  const sub = writeZip([{ path: "metrics/a.md", data: Buffer.from("---\ntype: Metric\n---\n") }]);
  store.importZip(sub, { into: target.id });
  assert.throws(() => store.importZip(sub, { into: target.id }), /已经存在/);
  store.importZip(sub, { into: target.id, overwrite: true });

  const exported = store.exportZip(info.id);
  assert.equal(exported.name, `${info.id}.zip`);
  const names = readZip(exported.data, { maxEntries: 5000, maxBytes: 100 * 1024 * 1024 }).map((entry) => entry.path).sort();
  assert.deepEqual(names, files.map((file) => file.path.replace(/^acme_retail\//, `${info.id}/`)).sort());

  assert.throws(() => store.importZip(writeZip([{ path: "../x.md", data: Buffer.from("x") }])), /\.\./);
});

test("store: generated index.md files and log entries", (t) => {
  const store = storeWithIdentity(t);
  const { id } = store.create({ name: "kb", description: "Test base." });
  store.saveConcept(id, { path: "metrics/revenue.md", type: "Metric", title: "Revenue", description: "Recognized revenue.", body: "" });
  store.saveConcept(id, { path: "metrics/margin.md", type: "Metric", title: "Gross [margin]", body: "" });
  store.saveConcept(id, { path: "playbooks/on call.md", type: "Playbook", title: "On call", body: "" });
  store.saveConcept(id, { path: "glossary.md", type: "Glossary Term", title: "Glossary", body: "" });
  fs.mkdirSync(path.join(store.root(id), "empty"));
  const index = new BundleIndexer().index(store.root(id));
  const changed = store.regenerateIndexes(id, index).sort();
  assert.deepEqual(changed, ["index.md", "metrics/index.md", "playbooks/index.md"]);
  assert.equal(readFile(store, id, "index.md"), [
    "---",
    "okf_version: \"0.3\"",
    "title: kb",
    "description: Test base.",
    "---",
    "",
    "# Subdirectories",
    "",
    "* [metrics](metrics/index.md) - 2 个概念",
    "* [playbooks](playbooks/index.md) - 1 个概念",
    "",
    "# Glossary Term",
    "",
    "* [Glossary](glossary.md)",
    "",
  ].join("\n"));
  assert.equal(readFile(store, id, "metrics/index.md"), "# Metric\n\n* [Gross \\[margin\\]](margin.md)\n* [Revenue](revenue.md) - Recognized revenue.\n");
  assert.match(readFile(store, id, "playbooks/index.md"), /\[On call\]\(on%20call\.md\)/);
  assert.deepEqual(store.regenerateIndexes(id, new BundleIndexer().index(store.root(id))), [], "nothing changes the second time");

  store.appendLog(id, ["**Creation**: [Revenue](metrics/revenue.md)"], WHEN);
  assert.match(readFile(store, id, "log.md"), /^# 更新记录\n\n## 2026-12-01\n\n\* \*\*Creation\*\*/);
  const report = validateBundle(store.root(id), WHEN.getTime());
  assert.deepEqual(report.findings, []);
});
