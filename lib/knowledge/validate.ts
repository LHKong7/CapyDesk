/**
 * Check an OKF bundle (docs/okf-knowledge-design.md): conformance failures
 * (§11.1) are errors, values that don't follow the other sections are
 * warnings (including Markdown files that are not concepts, which §3.2 asks
 * validators to report), and things to know (a stale concept, a verification
 * older than the content) are notes. The codes are those of OKF's own
 * validator (`skills/okf-generate/scripts/validate.py` in the OKF repository),
 * so a finding means the same in both; the messages are CapyDesk's.
 *
 * Node-only and free of Next/React.
 */
import fs from "node:fs";

import { bundleFile, walkBundle } from "./bundle";
import {
  ATTESTED_COMPUTATION,
  KNOWN_KEYS,
  STATUSES,
  asList,
  basenameOf,
  dirnameOf,
  isActor,
  isBlank,
  isDateOnly,
  isRecord,
  isScopeDescriptor,
  locateComputation,
  parseMarkdown,
  parseTimestamp,
  resolveTarget,
  scanBody,
  bundleMetaOf,
  type ParsedMarkdown,
} from "./okf";

export type FindingLevel = "error" | "warning" | "info";

export interface Finding {
  /** Bundle path of the file ("." for the bundle itself). */
  path: string;
  /** 1-based line in the file, when known. */
  line?: number;
  level: FindingLevel;
  code: string;
  message: string;
}

export interface ValidationReport {
  okfVersion?: string;
  filesChecked: number;
  errors: number;
  warnings: number;
  info: number;
  findings: Finding[];
  /** The bundle had more files than are walked. */
  truncated: boolean;
}

const SPDX = /^[A-Za-z0-9.+-]+( (AND|OR|WITH) [A-Za-z0-9.+-]+)*$/;
const LOG_DATE = /^\d{4}-\d{2}-\d{2}$/;
/** At most this many findings are kept (the counts stay exact). */
const MAX_FINDINGS = 2000;

const show = (value: unknown) => (typeof value === "string" ? JSON.stringify(value) : JSON.stringify(value) ?? String(value));
const typeName = (value: unknown) => (Array.isArray(value) ? "list" : value === null ? "null" : typeof value === "object" ? "mapping" : typeof value);

class Checker {
  readonly findings: Finding[] = [];
  readonly counts = { error: 0, warning: 0, info: 0 };
  private readonly existing: Set<string>;
  private readonly legacy: boolean;

  constructor(files: string[], dirs: string[], legacy: boolean, private readonly now: number) {
    this.existing = new Set([...files, ...dirs, ""]);
    this.legacy = legacy;
  }

  add(path: string, line: number | undefined, level: FindingLevel, code: string, message: string) {
    this.counts[level] += 1;
    if (this.findings.length < MAX_FINDINGS) this.findings.push({ path, ...(line ? { line } : {}), level, code, message });
  }

  /** Where a link target or path field leads: outside (URL or outside the root), found, found only through the v0.2 fallback, or missing. */
  resolve(from: string, value: string, field: boolean): "external" | "found" | "fallback" | "missing" {
    const target = resolveTarget(value, from);
    if (target.kind === "url" || target.kind === "outside") return "external";
    if (target.kind === "invalid") return "missing";
    if (this.existing.has(target.path)) return "found";
    if (field && this.legacy && !value.startsWith("/")) {
      const fromRoot = resolveTarget(`/${value}`, from);
      if (fromRoot.kind === "bundle" && this.existing.has(fromRoot.path)) return "fallback";
    }
    return "missing";
  }

  frontmatter(path: string, parsed: ParsedMarkdown) {
    if (parsed.state === "duplicate") this.add(path, parsed.error?.line, "error", "E007", `frontmatter 里有重复的键：${parsed.error?.message.match(/"[^"]*"/)?.[0] ?? ""}，键必须唯一（§4）`);
    else if (parsed.state === "invalid") this.add(path, parsed.error?.line ?? 1, "error", "E002", `frontmatter 不能解析为 YAML 映射：${parsed.error?.message ?? ""}（§4）`);
  }

  checkRootIndex(path: string, parsed: ParsedMarkdown) {
    this.frontmatter(path, parsed);
    if (parsed.state === "absent") {
      this.add(path, 1, "warning", "W125", "根目录的 index.md 应该有 frontmatter，写上 okf_version: \"0.3\"（§8.1）");
      return;
    }
    if (parsed.state !== "ok" || !parsed.frontmatter) return;
    const version = parsed.frontmatter.okf_version;
    if (isBlank(version)) this.add(path, 1, "warning", "W125", "在根目录的 index.md 里写上 okf_version: \"0.3\"（§8.1）");
    else if (typeof version !== "string") this.add(path, 1, "warning", "W117", `okf_version 应该加引号写成字符串，例如 "0.3"（§8.1）；现在是 ${show(version)}`);
    const license = parsed.frontmatter.license;
    if (typeof license === "string" && !SPDX.test(license) && this.resolve(path, license, true) === "missing") {
      this.add(path, 1, "warning", "W116", `license ${show(license)} 既不是 SPDX 表达式，也不是库里的文件（§8.1）`);
    }
  }

  checkLog(path: string, text: string, parsed: ParsedMarkdown) {
    if (parsed.state !== "absent") this.add(path, 1, "error", "E006", "log.md 不能有 frontmatter（§9）");
    const dates: { line: number; date: string }[] = [];
    text.split(/\r?\n/).forEach((line, index) => {
      if (!line.startsWith("## ")) return;
      const heading = line.slice(3).trim();
      if (LOG_DATE.test(heading)) dates.push({ line: index + 1, date: heading });
      else this.add(path, index + 1, "error", "E005", `log.md 的日期标题必须是 YYYY-MM-DD（§9）；现在是 ${show(heading)}`);
    });
    for (let index = 1; index < dates.length; index += 1) {
      if (dates[index].date > dates[index - 1].date) {
        this.add(path, dates[index].line, "warning", "W118", `log.md 要把最新的日期放在最前面（§9）；${dates[index].date} 排在 ${dates[index - 1].date} 之后`);
      }
    }
  }

  checkMarkdown(path: string, parsed: ParsedMarkdown) {
    this.frontmatter(path, parsed);
    if (parsed.state === "absent") {
      this.add(path, 1, "warning", "W120", "不是概念：文件没有 frontmatter（§3.2）");
      return;
    }
    if (parsed.state !== "ok" || !parsed.frontmatter) return;
    const fm = parsed.frontmatter;
    if (typeof fm.type !== "string" || !fm.type.trim()) {
      this.add(path, 1, "warning", "W120", "不是概念：frontmatter 里没有非空的 type（§3.2）");
      return;
    }
    for (const key of ["type", "title", "description", "status"]) {
      const value = fm[key];
      if (value !== undefined && value !== null && typeof value !== "string") {
        this.add(path, 1, "warning", "W117", `${key} 应该写成字符串（加引号）：它现在被读成 ${typeName(value)}（§4）`);
      }
    }
    this.checkTags(path, fm);
    this.checkLifecycle(path, fm);
    const generatedAt = this.checkGenerated(path, fm);
    this.checkVerified(path, fm, generatedAt);
    const sourceIds = this.checkSources(path, fm);
    this.checkStaleAfter(path, fm);
    if (!isBlank(fm.resource)) this.checkPathField(path, "resource", fm.resource);
    this.checkBody(path, parsed, sourceIds);
    if (fm.type === ATTESTED_COMPUTATION) this.checkComputation(path, fm, parsed);
    const unknown = Object.keys(fm).filter((key) => !KNOWN_KEYS.has(key) && !key.startsWith("x-")).sort();
    if (unknown.length) this.add(path, 1, "info", "I203", `这些扩展键没有 x- 前缀：${unknown.join(", ")}（§4.1）`);
  }

  checkTags(path: string, fm: Record<string, unknown>) {
    const tags = fm.tags;
    if (typeof tags === "string" && tags.trim()) {
      const hint = tags.includes(",") ? `；读取方会把它当成一个标签 ${show(tags)}` : "";
      this.add(path, 1, "warning", "W110", `tags 应该写成 YAML 列表（§4.1、§11.2）${hint}`);
    } else if (tags !== undefined && tags !== null && !Array.isArray(tags) && typeof tags !== "string") {
      this.add(path, 1, "warning", "W110", "tags 应该是字符串组成的 YAML 列表（§4.1）");
    }
  }

  checkLifecycle(path: string, fm: Record<string, unknown>) {
    const status = fm.status;
    if (!isBlank(status) && !(STATUSES as readonly unknown[]).includes(status)) {
      this.add(path, 1, "warning", "W105", `status 只能是 draft、stable 或 deprecated；读取方把 ${show(status)} 当作非现行（§5.4）`);
    }
    if (isBlank(fm.superseded_by)) return;
    if (status !== "deprecated") this.add(path, 1, "warning", "W123", "superseded_by 只在 status: deprecated 时有意义（§5.4）");
    this.checkPathField(path, "superseded_by", fm.superseded_by);
  }

  checkGenerated(path: string, fm: Record<string, unknown>): number | null {
    const generated = fm.generated;
    if (isBlank(generated)) return null;
    if (!isRecord(generated) || isBlank(generated.by)) {
      this.add(path, 1, "warning", "W102", "generated 应该是带 by 字段的映射（§5.2）");
      return null;
    }
    this.checkActor(path, "generated.by", generated.by);
    if (isBlank(generated.at)) return null;
    const moment = this.checkTimestamp(path, "generated.at", generated.at);
    if (moment !== null && isDateOnly(generated.at)) {
      this.add(path, 1, "warning", "W122", "generated.at 应该写成日期时间，因为读取方要拿它和 verified[].at 比较（§5）");
    }
    return moment;
  }

  checkVerified(path: string, fm: Record<string, unknown>, generatedAt: number | null) {
    const times: number[] = [];
    asList(fm.verified).forEach((event, index) => {
      const field = `verified[${index}]`;
      if (!isRecord(event) || isBlank(event.by) || isBlank(event.at)) {
        this.add(path, 1, "warning", "W104", `${field} 需要 by 和 at，否则读取方会忽略它（§5.2）`);
        return;
      }
      this.checkActor(path, `${field}.by`, event.by);
      const moment = this.checkTimestamp(path, `${field}.at`, event.at);
      if (moment === null) return;
      times.push(moment);
      if (isDateOnly(event.at)) this.add(path, 1, "warning", "W122", `${field}.at 应该写成日期时间，因为读取方要拿它和 generated.at 比较（§5）`);
    });
    if (times.length && generatedAt !== null && times.every((time) => time < generatedAt)) {
      this.add(path, 1, "info", "I204", "没有有效的确认：每条 verified 都早于 generated.at，所以读取方把它当作未确认（§5.3）");
    }
  }

  checkSources(path: string, fm: Record<string, unknown>): Set<string> {
    const ids = new Set<string>();
    const shared = fm.usage_window;
    if (!isBlank(shared)) this.checkWindow(path, "usage_window", shared);
    asList(fm.sources).forEach((entry, index) => {
      const field = `sources[${index}]`;
      if (!isRecord(entry) || isBlank(entry.resource)) {
        this.add(path, 1, "warning", "W106", `${field} 需要 resource，否则读取方会忽略它（§5.1）`);
        return;
      }
      if (!isBlank(entry.id)) {
        const id = String(entry.id);
        if (ids.has(id)) this.add(path, 1, "warning", "W107", `${field}.id ${show(id)} 不唯一（§5.1）`);
        ids.add(id);
      }
      if (!isBlank(entry.author)) this.checkActor(path, `${field}.author`, entry.author);
      if (!isBlank(entry.last_modified)) this.checkTimestamp(path, `${field}.last_modified`, entry.last_modified);
      if (!isBlank(entry.usage_window)) this.checkWindow(path, `${field}.usage_window`, entry.usage_window);
      if (!isBlank(entry.usage_count) && isBlank(shared) && isBlank(entry.usage_window)) {
        this.add(path, 1, "warning", "W109", `${field}.usage_count 需要一个说明统计时段的 usage_window（§5.1）`);
      }
      if (typeof entry.resource === "string" && !isScopeDescriptor(entry.resource)) this.checkPathField(path, `${field}.resource`, entry.resource);
    });
    return ids;
  }

  checkWindow(path: string, field: string, window: unknown) {
    if (!isRecord(window) || isBlank(window.from) || isBlank(window.to)) {
      this.add(path, 1, "warning", "W101", `${field} 应该是 { from, to } 两个时间组成的映射（§5.1）`);
      return;
    }
    this.checkTimestamp(path, `${field}.from`, window.from);
    this.checkTimestamp(path, `${field}.to`, window.to);
  }

  checkStaleAfter(path: string, fm: Record<string, unknown>) {
    const value = fm.stale_after;
    if (isBlank(value)) return;
    const moment = parseTimestamp(value);
    if (moment === null) this.add(path, 1, "warning", "W101", `stale_after 不能解析，所以读取方永远不会把这个概念当作未过期（§5.5）；现在是 ${show(value)}`);
    else if (this.now >= moment) this.add(path, 1, "info", "I201", `这个概念已过期：stale_after ${String(value)} 已经过去（§5.5）`);
  }

  checkComputation(path: string, fm: Record<string, unknown>, parsed: ParsedMarkdown) {
    if (isBlank(fm.runtime)) this.add(path, 1, "warning", "W111", "计算证明需要 runtime（§10.2）");
    const location = locateComputation({}, scanBody(parsed.body));
    const fences = location.fences;
    if (!isBlank(fm.computation)) {
      this.checkPathField(path, "computation", fm.computation);
      if (fences) this.add(path, 1, "warning", "W112", "有了 computation 字段，Computation 一节里就不要再放代码块（§10.3）");
    } else if (fences === 0) {
      this.add(path, 1, "warning", "W112", "没有计算：既没有 computation 字段，Computation 一节里也没有代码块，所以这个概念无法证明（§10.3）");
    } else if (fences > 1) {
      this.add(path, 1, "warning", "W126", `Computation 一节里只放一个代码块；读取方只用 ${fences} 个里的第一个（§10.3）`);
    }
    asList(fm.parameters).forEach((entry, index) => {
      if (!isRecord(entry) || isBlank(entry.name) || isBlank(entry.type)) {
        this.add(path, 1, "warning", "W113", `parameters[${index}] 需要 name 和 type（§10.2）`);
      }
    });
    for (const key of ["executor", "attester"]) {
      const value = fm[key];
      if (isBlank(value)) continue;
      if (!isRecord(value) || isBlank(value.resource)) {
        this.add(path, 1, "warning", "W114", `${key} 应该是带 resource 字段的映射（§10.2）`);
        continue;
      }
      if (key === "executor" && !Array.isArray(value.receipt)) this.add(path, 1, "warning", "W114", "executor.receipt 应该列出一次运行返回的字段（§10.2）");
      this.checkPathField(path, `${key}.resource`, value.resource);
    }
    if (isBlank(fm.attester)) this.add(path, 1, "info", "I205", "没有 attester，读取方不能把这个计算的结果显示为“已证明”（§10.2）");
  }

  checkBody(path: string, parsed: ParsedMarkdown, sourceIds: Set<string>) {
    const scan = scanBody(parsed.body);
    const reported = new Set<string>();
    const notes = [...scan.footnotes, ...scan.footnoteDefinitions].sort((a, b) => a.line - b.line);
    for (const note of notes) {
      if (sourceIds.has(note.label) || reported.has(note.label)) continue;
      reported.add(note.label);
      this.add(path, parsed.bodyLine + note.line, "warning", "W108", `脚注 [^${note.label}] 在 sources 里没有对应 id 的条目（§5.1）`);
    }
    for (const link of scan.links) {
      if (link.image || link.target.startsWith("#")) continue;
      if (this.resolve(path, link.target, false) === "missing") {
        this.add(path, parsed.bodyLine + link.line, "warning", "W115", `链接目标 ${show(link.target)} 不在库里（§6.1）`);
      }
    }
  }

  checkActor(path: string, field: string, value: unknown) {
    if (!isActor(value)) {
      this.add(path, 1, "warning", "W103", `${field} 应该是一个执行者：<producer>/<version> 或 <scheme>:<id>，例如 human:<id>（§7）；现在是 ${show(value)}`);
    }
  }

  checkTimestamp(path: string, field: string, value: unknown): number | null {
    const moment = parseTimestamp(value);
    if (moment === null) {
      this.add(path, 1, "warning", "W101", `${field} 应该是带时区的 RFC 3339 日期时间（例如 2026-06-30T14:00:00Z）或日期（例如 2026-06-30）（§5）；现在是 ${show(value)}`);
    }
    return moment;
  }

  checkPathField(path: string, field: string, value: unknown) {
    if (typeof value !== "string") return;
    const kind = this.resolve(path, value, true);
    if (kind === "missing") this.add(path, 1, "warning", "W116", `${field} ${show(value)} 指向的文件不在库里（§6.2）`);
    else if (kind === "fallback") this.add(path, 1, "warning", "W119", `${field} ${show(value)} 只能通过 v0.2 的回退规则从根目录找到；请写成 /${value}（§6.2）`);
  }
}

/** Check the bundle at `root` (a real path); `only`: just these files (bundle paths), against the whole bundle. */
export function validateBundle(root: string, now = Date.now(), options: { only?: Set<string> } = {}): ValidationReport {
  const walk = walkBundle(root);
  const read = (bundlePath: string) => {
    try {
      return fs.readFileSync(bundleFile(root, bundlePath), "utf8");
    } catch {
      return null;
    }
  };
  const rootText = walk.files.includes("index.md") ? read("index.md") : null;
  const meta = bundleMetaOf(rootText === null ? null : parseMarkdown(rootText));
  const checker = new Checker(walk.files, walk.dirs, meta.legacy, now);
  if (rootText === null && !options.only) checker.add(".", undefined, "warning", "W125", "在根目录加一个 index.md，写上 okf_version: \"0.3\"（§8.1）");
  let filesChecked = 0;
  for (const bundlePath of walk.files) {
    if (!bundlePath.toLowerCase().endsWith(".md") || (options.only && !options.only.has(bundlePath))) continue;
    const text = read(bundlePath);
    if (text === null) continue;
    filesChecked += 1;
    const parsed = parseMarkdown(text);
    const name = basenameOf(bundlePath);
    if (name === "index.md") {
      if (dirnameOf(bundlePath) === "") checker.checkRootIndex(bundlePath, parsed);
      else if (parsed.state !== "absent") checker.add(bundlePath, 1, "error", "E004", "根目录以下的 index.md 不能有 frontmatter（§8）");
    } else if (name === "log.md") {
      checker.checkLog(bundlePath, text, parsed);
    } else {
      checker.checkMarkdown(bundlePath, parsed);
    }
  }
  return {
    ...(meta.okfVersion ? { okfVersion: meta.okfVersion } : {}),
    filesChecked,
    errors: checker.counts.error,
    warnings: checker.counts.warning,
    info: checker.counts.info,
    findings: checker.findings,
    truncated: walk.truncated,
  };
}
