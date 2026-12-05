import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import {
  BundleIndexer,
  bundleCounts,
  isStale,
  listBundleDir,
  readConceptDetail,
  resolveRef,
  searchBundle,
  type SearchOptions,
} from "../lib/knowledge/bundle";
import {
  asList,
  bundleMetaOf,
  conceptType,
  freshnessOf,
  isActor,
  isBlank,
  isLegacyVersion,
  locateComputation,
  parametersOf,
  parseMarkdown,
  parseTimestamp,
  resolveTarget,
  scanBody,
  sourcesOf,
  statusOf,
  tagsOf,
  trustOf,
} from "../lib/knowledge/okf";
import { validateBundle, type ValidationReport } from "../lib/knowledge/validate";

const FIXTURES = path.join(__dirname, "fixtures", "okf");
const read = (bundle: string, file: string) => fs.readFileSync(path.join(FIXTURES, bundle, file), "utf8");
const at = (text: string) => Date.parse(text);

function concept(source: string) {
  const parsed = parseMarkdown(source);
  assert.equal(parsed.state, "ok", parsed.error?.message);
  return { parsed, fm: parsed.frontmatter! };
}

// ---- frontmatter (§4) -------------------------------------------------------

test("frontmatter: a mapping between --- lines, the body after it", () => {
  const parsed = parseMarkdown("---\ntype: Metric\ntitle: Revenue\n---\n\n# Definition\nText.\n");
  assert.equal(parsed.state, "ok");
  assert.deepEqual(parsed.frontmatter, { type: "Metric", title: "Revenue" });
  assert.equal(parsed.body, "\n# Definition\nText.\n");
  assert.equal(parsed.bodyLine, 5);
  assert.equal(conceptType(parsed), "Metric");
});

test("frontmatter: CRLF line ends and a byte order mark are read", () => {
  const parsed = parseMarkdown("﻿---\r\ntype: Metric\r\n---\r\nBody\r\n");
  assert.equal(parsed.state, "ok");
  assert.equal(parsed.frontmatter?.type, "Metric");
  assert.equal(parsed.body, "Body\r\n");
});

test("frontmatter: absent, unclosed, not a mapping, invalid YAML, duplicate keys", () => {
  assert.equal(parseMarkdown("# Just a README\n").state, "absent");
  assert.equal(parseMarkdown(" ---\ntype: X\n---\n").state, "absent");
  assert.equal(parseMarkdown("").state, "absent");

  const unclosed = parseMarkdown("---\ntype: X\nbody\n");
  assert.equal(unclosed.state, "invalid");
  assert.match(unclosed.error!.message, /closing --- line is missing/);

  const list = parseMarkdown("---\n- a\n- b\n---\n");
  assert.equal(list.state, "invalid");
  assert.match(list.error!.message, /not a YAML mapping/);

  const broken = parseMarkdown("---\ntype: X\ntags: [a, b\n---\n");
  assert.equal(broken.state, "invalid");
  assert.match(broken.error!.message, /invalid YAML/);

  const duplicate = parseMarkdown("---\ntype: X\ntitle: A\ntitle: B\n---\n");
  assert.equal(duplicate.state, "duplicate");
  assert.equal(duplicate.error!.line, 4);
  assert.match(duplicate.error!.message, /"title"/);
  assert.equal(conceptType(duplicate), undefined, "a block with a repeated key is not read as a concept");

  const nested = parseMarkdown("---\ntype: X\ngenerated: { by: a/b, by: c/d }\n---\n");
  assert.equal(nested.state, "duplicate");
});

test("frontmatter: an empty block is an empty mapping, and no type means no concept", () => {
  const parsed = parseMarkdown("---\n---\nText\n");
  assert.equal(parsed.state, "ok");
  assert.deepEqual(parsed.frontmatter, {});
  assert.equal(conceptType(parsed), undefined);
  assert.equal(conceptType(parseMarkdown("---\ntype: '  '\n---\n")), undefined);
  assert.equal(conceptType(parseMarkdown("---\ntype: 12\n---\n")), undefined, "a type must be a string");
});

test("frontmatter: YAML 1.2 core schema (yes stays a string, timestamps stay text)", () => {
  const { fm } = concept("---\ntype: X\nflag: yes\nversion: 0.3\nwhen: 2026-06-30T14:00:00Z\n---\n");
  assert.equal(fm.flag, "yes");
  assert.equal(fm.version, 0.3);
  assert.equal(fm.when, "2026-06-30T14:00:00Z");
});

test("frontmatter: alias expansion is bounded", () => {
  const bomb = ["---", "type: X", "a: &a [x, x, x, x, x, x, x, x, x, x]"];
  for (let level = 1; level <= 6; level += 1) bomb.push(`l${level}: &l${level} [${Array(10).fill(level === 1 ? "*a" : `*l${level - 1}`).join(", ")}]`);
  bomb.push("---");
  assert.equal(parseMarkdown(bomb.join("\n")).state, "invalid");
});

// ---- values (§11.2) ---------------------------------------------------------

test("values: absent, empty and single items", () => {
  assert.ok(isBlank(null) && isBlank("") && isBlank([]) && isBlank(undefined));
  assert.ok(!isBlank(0) && !isBlank(false) && !isBlank({}));
  assert.deepEqual(asList(null), []);
  assert.deepEqual(asList("one"), ["one"]);
  assert.deepEqual(tagsOf({ tags: "sales, orders" }), ["sales, orders"], "a scalar tags value is one tag, not split at commas");
  assert.deepEqual(tagsOf({ tags: ["a", 2, null] }), ["a", "2"]);
});

// ---- timestamps (§5) --------------------------------------------------------

test("timestamps: date-times with an offset and dates (the start of the day in UTC)", () => {
  assert.equal(parseTimestamp("2026-06-30T14:00:00Z"), at("2026-06-30T14:00:00Z"));
  assert.equal(parseTimestamp("2026-06-30t14:00:00z"), at("2026-06-30T14:00:00Z"));
  assert.equal(parseTimestamp("2026-06-30T16:00:00+02:00"), at("2026-06-30T14:00:00Z"));
  assert.equal(parseTimestamp("2026-06-30T14:00:00.250-01:30"), at("2026-06-30T15:30:00.250Z"));
  assert.equal(parseTimestamp("2026-06-30"), at("2026-06-30T00:00:00Z"));
  assert.equal(parseTimestamp("2024-02-29"), at("2024-02-29T00:00:00Z"));
  for (const bad of ["2026-06-30T14:00:00", "2026-06-30 14:00:00Z", "2026-02-30", "2025-02-29", "2026-13-01", "2026-06-30T24:00:00Z", "June 30", 20260630, null]) {
    assert.equal(parseTimestamp(bad), null, String(bad));
  }
});

// ---- actors (§7) ------------------------------------------------------------

test("actors: producer/version or scheme:id", () => {
  for (const good of ["reference_agent/gemini-2.5-pro", "human:ahormati", "team:finance-fpa", "process:nightly", "human:jsmith@acme"]) assert.ok(isActor(good), good);
  for (const bad of ["ahormati", "human: x", "/x", "", 3]) assert.ok(!isActor(bad), String(bad));
});

// ---- trust (§5.3) -----------------------------------------------------------

test("trust: Appendix A's concepts get the tiers its table gives", () => {
  const income = concept(read("appendix_a", "metrics/income-statement.md")).fm;
  const revenue = concept(read("appendix_a", "computations/revenue.md")).fm;
  const profit = concept(read("appendix_a", "computations/profit.md")).fm;
  assert.equal(trustOf(income).tier, "human-reviewed");
  assert.equal(trustOf(revenue).tier, "human-reviewed");
  assert.equal(trustOf(profit).tier, "machine-confirmed");

  // Read on or after 2026-06-15 and before 2026-12-31: revenue fresh, profit stale.
  const now = at("2026-07-01T00:00:00Z");
  assert.equal(freshnessOf(revenue, now).stale, false);
  assert.equal(freshnessOf(income, now).stale, false);
  assert.equal(freshnessOf(profit, now).stale, true);
});

test("trust: only events at or after generated.at count", () => {
  const generated = { by: "agent/x", at: "2026-06-20T00:00:00Z" };
  assert.equal(trustOf({ generated, verified: { by: "human:a", at: "2026-06-19T23:59:59Z" } }).tier, "unverified",
    "a human review before the agent rewrote the concept no longer counts");
  assert.equal(trustOf({ generated, verified: { by: "human:a", at: "2026-06-20T00:00:00Z" } }).tier, "human-reviewed", "at equal to generated.at is current");
  assert.equal(trustOf({ generated, verified: [{ by: "human:a", at: "2026-06-01T00:00:00Z" }, { by: "process:n", at: "2026-06-21T00:00:00Z" }] }).tier, "machine-confirmed");
  assert.equal(trustOf({ generated, verified: { by: "team:fpa", at: "2026-06-21T00:00:00Z" } }).tier, "machine-confirmed", "a team is not a person");
  assert.equal(trustOf({ generated, verified: { by: "human:a", at: "2026-06-21" } }).tier, "human-reviewed", "a date is the start of that day in UTC");
  const history = trustOf({ generated, verified: [{ by: "human:a", at: "2026-06-01T00:00:00Z" }] });
  assert.equal(history.events.length, 1);
  assert.equal(history.events[0].current, false);
});

test("trust: no generated means every well-formed event counts; malformed events are ignored", () => {
  assert.equal(trustOf({}).tier, "unverified");
  assert.equal(trustOf({ verified: { by: "human:a", at: "2026-01-01T00:00:00Z" } }).tier, "human-reviewed");
  const partial = trustOf({ verified: [{ by: "human:a" }, { at: "2026-01-01T00:00:00Z" }, "human:b"] });
  assert.equal(partial.tier, "unverified");
  assert.equal(partial.ignored, 3);
  // generated.at that doesn't parse: no event is current.
  assert.equal(trustOf({ generated: { by: "a/b", at: "yesterday" }, verified: { by: "human:a", at: "2026-01-01T00:00:00Z" } }).tier, "unverified");
});

test("trust: v0.1's timestamp stands in for generated only in legacy bundles", () => {
  const fm = { timestamp: "2026-06-20T00:00:00Z", verified: { by: "human:a", at: "2026-06-01T00:00:00Z" } };
  assert.equal(trustOf(fm).tier, "human-reviewed");
  assert.equal(trustOf(fm, { legacy: true }).tier, "unverified");
});

// ---- lifecycle (§5.4, §5.5) -------------------------------------------------

test("lifecycle: status defaults to stable; unknown values are not current", () => {
  assert.deepEqual(statusOf({}), { value: "stable", declared: false, known: true, current: true });
  assert.equal(statusOf({ status: "draft" }).current, true);
  assert.equal(statusOf({ status: "deprecated" }).current, false);
  const odd = statusOf({ status: "retired" });
  assert.equal(odd.value, "retired");
  assert.equal(odd.known, false);
  assert.equal(odd.current, false);
  assert.equal(statusOf({ status: "deprecated", superseded_by: "/metrics/new.md" }).supersededBy, "/metrics/new.md");
  assert.equal(statusOf({ status: "stable", superseded_by: "/metrics/new.md" }).supersededBy, undefined, "superseded_by means something only when deprecated");
  const legacy = concept(read("acme_retail", "metrics/gross-margin-legacy.md")).fm;
  assert.equal(statusOf(legacy).supersededBy, "/metrics/gross-margin.md");
});

test("lifecycle: stale_after is an instant; empty is absent; malformed is never fresh", () => {
  const now = at("2026-09-23T00:00:00Z");
  assert.equal(freshnessOf({ stale_after: "2026-09-23T00:00:00Z" }, now).stale, true, "stale at the instant itself");
  assert.equal(freshnessOf({ stale_after: "2026-09-24" }, now).stale, false);
  assert.deepEqual(freshnessOf({ stale_after: null }, now), { staleAfter: null, malformed: false, stale: false });
  const bad = freshnessOf({ stale_after: "next quarter" }, now);
  assert.equal(bad.malformed, true);
  assert.equal(bad.stale, true);
});

// ---- paths (§6) -------------------------------------------------------------

test("paths: relative to the file, from the root with /, URLs, outside the root", () => {
  const from = "metrics/revenue.md";
  assert.deepEqual(resolveTarget("../tables/orders.md", from), { kind: "bundle", path: "tables/orders.md" });
  assert.deepEqual(resolveTarget("gross-margin.md", from), { kind: "bundle", path: "metrics/gross-margin.md" });
  assert.deepEqual(resolveTarget("/tables/orders.md", from), { kind: "bundle", path: "tables/orders.md" });
  assert.deepEqual(resolveTarget("./a/../b.md#Schema", from), { kind: "bundle", path: "metrics/b.md", fragment: "Schema" });
  assert.deepEqual(resolveTarget("#schema", from), { kind: "bundle", path: from, fragment: "schema" });
  assert.deepEqual(resolveTarget("my%20concept.md?x=1", from), { kind: "bundle", path: "metrics/my concept.md" });
  assert.deepEqual(resolveTarget("/", from), { kind: "bundle", path: "" });
  assert.deepEqual(resolveTarget("https://example.com/a", from), { kind: "url", url: "https://example.com/a" });
  assert.deepEqual(resolveTarget("mailto:x@y", from), { kind: "url", url: "mailto:x@y" });
  assert.deepEqual(resolveTarget("//cdn.example.com/x", from), { kind: "url", url: "//cdn.example.com/x" });
  assert.deepEqual(resolveTarget("../../etc/passwd", from), { kind: "outside" });
  assert.deepEqual(resolveTarget("/../x.md", from), { kind: "outside" });
  assert.deepEqual(resolveTarget("bad%zz.md", from), { kind: "invalid" });
  assert.deepEqual(resolveTarget("a%00b.md", from), { kind: "invalid" });
  assert.deepEqual(resolveTarget("Orders.md", "tables/x.md"), { kind: "bundle", path: "tables/Orders.md" }, "paths keep their case");
});

// ---- bundle metadata (§8.1, §12) --------------------------------------------

test("bundle metadata: okf_version, title, description, license; older versions are legacy", () => {
  const meta = bundleMetaOf(parseMarkdown(read("appendix_a", "index.md")));
  assert.deepEqual(meta, {
    okfVersion: "0.3",
    title: "Acme finance",
    description: "Income-statement metrics and their sanctioned computations. Use it for revenue and profit questions.",
    license: "CC-BY-4.0",
    legacy: false,
  });
  assert.equal(bundleMetaOf(parseMarkdown("---\nokf_version: 0.3\n---\n")).okfVersion, "0.3", "an unquoted version still reads");
  assert.equal(bundleMetaOf(parseMarkdown("# Index\n")).legacy, true, "no version declared");
  assert.equal(bundleMetaOf(null).legacy, true);
  assert.ok(isLegacyVersion("0.2") && isLegacyVersion("0.1") && isLegacyVersion("x"));
  assert.ok(!isLegacyVersion("0.3") && !isLegacyVersion("1.0") && !isLegacyVersion("0.10"));
});

// ---- sources (§5.1) ---------------------------------------------------------

test("sources: entries with a resource, credibility signals, the shared usage window", () => {
  const { fm } = concept(read("appendix_a", "computations/revenue.md"));
  const { entries, ignored } = sourcesOf(fm);
  assert.equal(ignored, 0);
  assert.deepEqual(entries.map((entry) => entry.id), ["rev-policy", "exec-rev-dash"]);
  assert.deepEqual(entries[1], {
    id: "exec-rev-dash",
    resource: "https://bi.acme.example/dashboards/exec-revenue",
    title: "Executive revenue dashboard",
    author: "team:finance-fpa",
    usageCount: 5000,
    usageWindow: { from: "2026-06-01T00:00:00Z", to: "2026-06-30T00:00:00Z" },
    lastModified: "2026-06-18T00:00:00Z",
    scope: false,
  });
  const scoped = sourcesOf({ sources: [{ resource: "all queries in BigQuery project acme" }, { id: "x" }, "plain"] });
  assert.equal(scoped.entries.length, 1);
  assert.equal(scoped.entries[0].scope, true);
  assert.equal(scoped.ignored, 2);
});

// ---- body (§4.2, §6.1) ------------------------------------------------------

test("body: headings, fences, links, images, reference links and footnotes", () => {
  const scan = scanBody([
    "# Definition",
    "See [orders](../tables/orders.md) and [the docs](<https://x.example/a b> \"title\").",
    "Inline `[not](a-link.md)` code and ![chart](chart.png).",
    "Uses [the policy][policy] and [policy][].[^rev]",
    "",
    "    [indented](not-a-link.md)",
    "",
    "## Example",
    "```sql",
    "SELECT 1 -- [x](y.md)",
    "```",
    "",
    "~~~~",
    "# not a heading",
    "~~~",
    "~~~~",
    "",
    "[policy]: /policies/revenue.md",
    "[^rev]: Revenue policy",
  ].join("\n"));
  assert.deepEqual(scan.headings.map((heading) => [heading.level, heading.text]), [[1, "Definition"], [2, "Example"]]);
  assert.equal(scan.fences.length, 2);
  assert.equal(scan.fences[0].info, "sql");
  assert.equal(scan.fences[0].code, "SELECT 1 -- [x](y.md)");
  assert.equal(scan.fences[1].code, "# not a heading\n~~~", "a shorter run doesn't close a fence");
  assert.deepEqual(scan.links.map((link) => [link.target, link.image]), [
    ["../tables/orders.md", false],
    ["https://x.example/a b", false],
    ["chart.png", true],
    ["/policies/revenue.md", false],
    ["/policies/revenue.md", false],
  ]);
  assert.deepEqual(scan.footnotes.map((note) => note.label), ["rev"]);
  assert.deepEqual(scan.footnoteDefinitions.map((note) => [note.label, note.text]), [["rev", "Revenue policy"]]);
});

// ---- attested computations (§10.3) ------------------------------------------

test("computation: the first fence of the Computation section, or the computation file", () => {
  const revenue = concept(read("appendix_a", "computations/revenue.md"));
  const located = locateComputation(revenue.fm, scanBody(revenue.parsed.body));
  assert.equal(located.kind, "inline");
  assert.ok(located.kind === "inline" && located.code.startsWith("SELECT SUM(amount) AS revenue"));
  assert.deepEqual(parametersOf(revenue.fm), [{ name: "year", type: "integer", required: true }]);

  const body = "# Notes\n```sql\nSELECT 0\n```\n## computation\n### Detail\n```sql\nSELECT 1\n```\n```sql\nSELECT 2\n```\n## Other\n```sql\nSELECT 3\n```\n";
  const nested = locateComputation({}, scanBody(body));
  assert.deepEqual(nested.kind === "inline" && [nested.code, nested.fences], ["SELECT 1", 2], "deeper headings stay in the section; the next ## ends it");

  assert.deepEqual(locateComputation({ computation: "/references/revenue.sql" }, scanBody("")), { kind: "file", target: "/references/revenue.sql", fences: 0 });
  assert.deepEqual(locateComputation({}, scanBody("# Computation\nNo code here.\n# Next\n```\nx\n```\n")), { kind: "missing", fences: 0 });
  assert.deepEqual(parametersOf({ parameters: [{ name: "a" }, { name: "b", type: "date" }] }), [{ name: "b", type: "date", required: false }]);
});

test("the sample bundles parse", () => {
  for (const bundle of ["acme_retail", "crypto_bitcoin", "appendix_a"]) {
    const root = path.join(FIXTURES, bundle);
    const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true })
      .flatMap((entry) => (entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]));
    for (const file of walk(root).filter((name) => name.endsWith(".md"))) {
      const parsed = parseMarkdown(fs.readFileSync(file, "utf8"));
      assert.notEqual(parsed.state, "invalid", `${file}: ${parsed.error?.message}`);
      assert.notEqual(parsed.state, "duplicate", file);
    }
  }
  // Unquoted actors with @ and unquoted timestamps in flow mappings (acme_retail writes them so).
  const { fm } = concept(read("acme_retail", "metrics/revenue.md"));
  assert.equal(trustOf(fm).tier, "human-reviewed");
  assert.equal(trustOf(fm).events[0].by, "human:jsmith@acme");
});

// ---- bundles on disk --------------------------------------------------------

function tempBundle(t: TestContext, files: Record<string, string>): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "capydesk-okf-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  return root;
}

const fixture = (bundle: string) => fs.realpathSync(path.join(FIXTURES, bundle));

test("bundle: concepts, folders, files and what is not a concept", (t) => {
  const root = tempBundle(t, {
    "index.md": "---\nokf_version: \"0.3\"\ntitle: T\n---\n# Index\n",
    "README.md": "# Readme\n",
    "notype.md": "---\ntitle: x\n---\n",
    "broken.md": "---\ntype: [\n---\n",
    "a/one.md": "---\ntype: Metric\n---\n",
    "a/log.md": "# log\n",
    "a/img.png": "png",
    ".hidden/secret.md": "---\ntype: Metric\n---\n",
    "a/.dot.md": "---\ntype: Metric\n---\n",
  });
  fs.symlinkSync("/etc/hostname", path.join(root, "a", "outside.md"));
  fs.symlinkSync(path.join(root, "a", "one.md"), path.join(root, "inside.md"));
  const index = new BundleIndexer().index(root);
  assert.deepEqual(index.concepts.map((concept) => concept.path), ["a/one.md", "inside.md"]);
  assert.deepEqual([...index.dirs], ["a"]);
  assert.ok(index.files.has("a/img.png") && !index.files.has("a/outside.md") && !index.files.has(".hidden/secret.md"));
  assert.deepEqual(index.notConcepts.map((item) => [item.path, item.reason]), [["README.md", "no-frontmatter"], ["broken.md", "invalid"], ["notype.md", "no-type"]]);
  assert.equal(index.meta.okfVersion, "0.3");
  assert.equal(index.byPath.get("a/one.md")?.title, "one", "the title falls back to the file name");
});

test("bundle: a changed file is read again, an unchanged one is not", (t) => {
  const root = tempBundle(t, { "m.md": "---\ntype: Metric\ntitle: First\n---\n" });
  const indexer = new BundleIndexer();
  assert.equal(indexer.index(root).byPath.get("m.md")?.title, "First");
  fs.writeFileSync(path.join(root, "m.md"), "---\ntype: Metric\ntitle: Second one\n---\n");
  assert.equal(indexer.index(root).byPath.get("m.md")?.title, "Second one");
  fs.rmSync(path.join(root, "m.md"));
  assert.equal(indexer.index(root).concepts.length, 0);
});

test("bundle: the Appendix A table (trust, freshness, attestable) from the index and details", () => {
  const indexer = new BundleIndexer();
  const index = indexer.index(fixture("appendix_a"));
  const now = at("2026-07-01T00:00:00Z");
  const row = (bundlePath: string) => {
    const detail = readConceptDetail(index, bundlePath, now)!;
    const attestable = !!detail.computation && detail.computation.location !== "missing" && !!detail.computation.runtime && detail.computation.attester?.kind === "file";
    return [detail.summary.tier, !isStale(detail.summary, now), attestable];
  };
  assert.deepEqual(row("metrics/income-statement.md"), ["human-reviewed", true, false]);
  assert.deepEqual(row("computations/revenue.md"), ["human-reviewed", true, true]);
  assert.deepEqual(row("computations/profit.md"), ["machine-confirmed", false, true]);
  assert.deepEqual(bundleCounts(index, now), { concepts: 5, files: 8, unverified: 2, stale: 1, deprecated: 0, draft: 0, computations: 2 });
});

test("bundle: a concept's sources, footnotes, links, replacement and computation", () => {
  const index = new BundleIndexer().index(fixture("acme_retail"));
  const now = at("2026-12-01T00:00:00Z");
  const legacy = readConceptDetail(index, "metrics/gross-margin-legacy.md", now)!;
  assert.equal(legacy.summary.status.value, "deprecated");
  assert.deepEqual(legacy.supersededBy && legacy.supersededBy.kind === "concept" && [legacy.supersededBy.path, legacy.supersededBy.title], ["metrics/gross-margin.md", "Gross Margin"]);

  const margin = readConceptDetail(index, "computations/gross-margin-period.md", now)!;
  assert.deepEqual(margin.sources.map((source) => source.ref?.kind), ["concept", "concept"]);
  assert.deepEqual(margin.footnotes, [{ label: "margin-standard", source: "margin-standard" }]);
  assert.deepEqual(margin.links.map((link) => [link.target, link.ref.kind]), [["./revenue-ytd.md", "concept"]]);
  assert.equal(margin.computation?.runtime, "bigquery");
  assert.equal(margin.computation?.location, "inline");
  assert.match(margin.computation?.code ?? "", /^WITH recognized_orders AS/);
  assert.deepEqual(margin.computation?.parameters.map((parameter) => parameter.name), ["period_start", "period_end"]);
  assert.deepEqual(margin.computation?.receipt, ["job_id", "executed_sql", "result"]);
  assert.equal(margin.computation?.attester?.kind, "file");
  assert.equal(margin.computation?.executor?.kind, "concept");

  const missing = resolveRef(index, "nowhere.md", "metrics/revenue.md");
  assert.deepEqual(missing, { kind: "missing", path: "metrics/nowhere.md" });
  assert.deepEqual(resolveRef(index, "https://x.example", "metrics/revenue.md"), { kind: "url", url: "https://x.example" });
  assert.deepEqual(resolveRef(index, "../../x.md", "metrics/revenue.md"), { kind: "outside" });
  assert.deepEqual(resolveRef(index, "/metrics/", "metrics/revenue.md"), { kind: "dir", path: "metrics" });
});

test("bundle: v0.2 path fields fall back to the bundle root; v0.3 ones don't", (t) => {
  const files = (version: string) => ({
    "index.md": `---\nokf_version: "${version}"\n---\n`,
    "metrics/m.md": "---\ntype: Metric\nstatus: deprecated\nsuperseded_by: metrics/n.md\n---\n",
    "metrics/n.md": "---\ntype: Metric\n---\n",
  });
  const old = new BundleIndexer().index(tempBundle(t, files("0.2")));
  assert.deepEqual(readConceptDetail(old, "metrics/m.md", 0)?.supersededBy, { kind: "concept", path: "metrics/n.md", title: "n", status: statusOf({}), tier: "unverified", fallback: true });
  const current = new BundleIndexer().index(tempBundle(t, files("0.3")));
  assert.deepEqual(readConceptDetail(current, "metrics/m.md", 0)?.supersededBy, { kind: "missing", path: "metrics/metrics/n.md" });
});

test("search: every word must match; ID and title rank first; filters and folders", () => {
  const indexer = new BundleIndexer();
  const index = indexer.index(fixture("acme_retail"));
  const now = at("2026-12-01T00:00:00Z");
  const ids = (options: Partial<SearchOptions>) => searchBundle(indexer, index, { now, ...options }).results.map((concept) => concept.id);
  assert.deepEqual(ids({ query: "gross margin" }).slice(0, 2).sort(), ["computations/gross-margin-period", "metrics/gross-margin"]);
  assert.equal(ids({ query: "margin legacy" })[0], "metrics/gross-margin-legacy", "a match in the ID and title ranks first");
  assert.deepEqual(ids({ query: "fx_daily_rates" }).sort(), ["computations/gross-margin-period", "computations/revenue-ytd", "policies/revenue-recognition", "tables/orders"], "the body is searched");
  assert.deepEqual(ids({ query: "nothing-like-this" }), []);
  assert.deepEqual(ids({ filter: "deprecated" }), ["metrics/gross-margin-legacy"]);
  assert.deepEqual(ids({ filter: "computations" }), ["computations/gross-margin-period", "computations/revenue-ytd"]);
  assert.deepEqual(ids({ type: "attested computation" }), ["computations/gross-margin-period", "computations/revenue-ytd"], "types compare without case");
  assert.deepEqual(ids({ dir: "metrics", tag: "deprecated" }), ["metrics/gross-margin-legacy"]);
  assert.ok(ids({ filter: "current" }).every((id) => id !== "metrics/gross-margin-legacy"));
  assert.equal(ids({ filter: "stale", now: at("2027-01-01T00:00:00Z") }).length, 7, "seven concepts are due for review on 2026-12-31");
  const page = searchBundle(indexer, index, { now, limit: 2, offset: 1 });
  assert.equal(page.total, index.concepts.length);
  assert.equal(page.results.length, 2);
});

test("listing: a folder's index.md, subfolders with their counts, concepts and files", () => {
  const index = new BundleIndexer().index(fixture("acme_retail"));
  const root = listBundleDir(index, "")!;
  assert.match(root.index ?? "", /^# Subdirectories/);
  assert.ok(!(root.index ?? "").includes("okf_version"), "the root index's frontmatter is left out");
  assert.deepEqual(root.entries.filter((entry) => entry.kind === "dir").map((entry) => entry.kind === "dir" && [entry.name, entry.concepts]), [
    ["attesters", 0], ["computations", 2], ["metrics", 3], ["policies", 2], ["skills", 1], ["tables", 1],
  ]);
  const attesters = listBundleDir(index, "/attesters/")!;
  assert.deepEqual(attesters.entries.map((entry) => entry.kind === "file" ? entry.name : entry.kind), ["sql_equality.py"]);
  assert.equal(listBundleDir(index, "nope"), null);
});

// ---- validation -------------------------------------------------------------

const codes = (report: ValidationReport) => report.findings.map((finding) => `${finding.path}:${finding.line ?? ""} ${finding.code}`);

test("validation: the sample bundles conform; Appendix A's profit is stale", () => {
  const now = at("2026-12-01T00:00:00Z");
  for (const bundle of ["acme_retail", "crypto_bitcoin"]) {
    const report = validateBundle(fixture(bundle), now);
    assert.deepEqual(codes(report), [], bundle);
    assert.equal(report.okfVersion, "0.3");
  }
  const appendix = validateBundle(fixture("appendix_a"), now);
  assert.deepEqual(codes(appendix), ["computations/profit.md:1 I201"]);
  assert.equal(appendix.filesChecked, 6);
});

test("validation: errors and warnings with OKF's codes", (t) => {
  const root = tempBundle(t, {
    "index.md": "---\nokf_version: 0.3\nlicense: Some License!\n---\n",
    "sub/index.md": "---\ntitle: x\n---\n",
    "log.md": "# Log\n\n## 2026-01-01\n* a\n\n## 2026-02-01\n* b\n\n## Yesterday\n",
    "dup.md": "---\ntype: X\ntype: Y\n---\n",
    "bad.md": "---\ntype: [\n---\n",
    "readme.md": "# Hello\n",
    "notype.md": "---\ntitle: X\n---\n",
    "c.md": [
      "---",
      "type: Metric",
      "title: 12",
      "tags: sales, orders",
      "status: retired",
      "superseded_by: gone.md",
      "generated: { by: someone, at: \"2026-06-20\" }",
      "verified:",
      "  - { by: \"human:a\", at: \"2026-06-01T00:00:00Z\" }",
      "  - { by: \"human:b\" }",
      "stale_after: soon",
      "resource: /missing.md",
      "owner: me",
      "x-acme-owner: me",
      "sources:",
      "  - { id: s1, resource: \"https://x.example\", usage_count: 5 }",
      "  - { id: s1, resource: /nowhere.md, author: nobody, last_modified: yesterday }",
      "  - { title: no resource }",
      "  - { resource: \"all queries in project x\", usage_window: { from: \"2026-01-01\" } }",
      "---",
      "",
      "Text[^s1] and[^s9] and [a link](nope.md) and [ok](/index.md) and [anchor](#x).",
      "",
      "[^s9]: Undefined",
    ].join("\n"),
    "comp.md": "---\ntype: Attested Computation\nparameters:\n  - { name: year }\nexecutor: { resource: /run.md }\nattester: /a.py\ncomputation: /q.sql\n---\n\n# Computation\n\n```sql\nSELECT 1\n```\n",
    "comp2.md": "---\ntype: Attested Computation\nruntime: sqlite\n---\n\n# Computation\n```sql\nSELECT 1\n```\n```sql\nSELECT 2\n```\n",
    "comp3.md": "---\ntype: Attested Computation\nruntime: sqlite\nattester: { resource: /a.py }\n---\n\n# Computation\nNo code.\n",
  });
  const report = validateBundle(root, at("2026-12-01T00:00:00Z"));
  assert.deepEqual(codes(report).sort(), [
    "bad.md:2 E002",
    // c.md: stale_after, sources[1].last_modified, sources[3].usage_window
    ...Array(3).fill("c.md:1 W101"),
    // generated.by and sources[1].author are not actors
    ...Array(2).fill("c.md:1 W103"),
    "c.md:1 W104",
    "c.md:1 W105",
    "c.md:1 W106",
    "c.md:1 W107",
    "c.md:1 W109",
    "c.md:1 W110",
    // superseded_by, resource, sources[1].resource
    ...Array(3).fill("c.md:1 W116"),
    "c.md:1 W117",
    "c.md:1 W122",
    "c.md:1 W123",
    "c.md:1 I203",
    "c.md:1 I204",
    "c.md:22 W108",
    "c.md:22 W115",
    "comp.md:1 W111",
    "comp.md:1 W112",
    "comp.md:1 W113",
    // attester isn't a mapping; executor has no receipt
    ...Array(2).fill("comp.md:1 W114"),
    // executor.resource and computation don't exist
    ...Array(2).fill("comp.md:1 W116"),
    "comp2.md:1 I205",
    "comp2.md:1 W126",
    "comp3.md:1 W112",
    "comp3.md:1 W116",
    "dup.md:3 E007",
    "index.md:1 W116",
    "index.md:1 W117",
    "log.md:6 W118",
    "log.md:9 E005",
    "notype.md:1 W120",
    "readme.md:1 W120",
    "sub/index.md:1 E004",
  ].sort());
  assert.equal(report.errors, 4);
  assert.ok(report.findings.every((finding) => /（§[\d.、§]+）/.test(finding.message)), "every message cites its section");
});

test("validation: a bundle without a root index, and v0.2 fallbacks", (t) => {
  const none = validateBundle(tempBundle(t, { "m.md": "---\ntype: Metric\n---\n" }));
  assert.deepEqual(codes(none), [".: W125"]);
  const old = validateBundle(tempBundle(t, {
    "index.md": "---\nokf_version: \"0.2\"\n---\n",
    "metrics/m.md": "---\ntype: Metric\nstatus: deprecated\nsuperseded_by: metrics/n.md\n---\n",
    "metrics/n.md": "---\ntype: Metric\n---\n",
  }));
  assert.deepEqual(codes(old), ["metrics/m.md:1 W119"]);
  const noVersion = validateBundle(tempBundle(t, { "index.md": "# Index\n" }));
  assert.deepEqual(codes(noVersion), ["index.md:1 W125"]);
});
