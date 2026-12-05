/**
 * KnowledgeStore — the knowledge bases on this server (server-only;
 * docs/okf-knowledge-design.md):
 *
 *   <stateDir>/knowledge/
 *     settings.json        the user's OKF identity (`human:<id>`) for what they write
 *     <id>/
 *       knowledge.json     CapyDesk's settings: origin, trustDeclared, autoIndex, autoLog, keepDays
 *       files/             the OKF bundle (its root index.md holds the name and description)
 *       history.git/       versions (lib/workspace/versions.ts)
 *       trash/             files deleted in the knowledge page
 *
 * Everything written into a bundle is checked here: concept paths, the
 * concept form (lib/knowledge/edit.ts), uploads (Markdown kept, documents
 * turned into Reference concepts next to their originals, other files kept
 * as assets), bundles imported from a .zip.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { documentFormat, documentMarkdown, FORMAT_NAMES } from "../document/index";
import { pdfText } from "../document/pdf";
import { readZip, writeZip, type ZipEntry } from "../agent/zip";
import { isWithin } from "../workspace/paths";
import { moveAcross, stamp } from "../workspace/manager";
import { isEntryName, workspaceRelativePath } from "../workspace/workspace-config";
import { bundleFile, walkBundle, type BundleIndex } from "./bundle";
import { addVerification, appendLog, renderIndex, replaceIndexBody, setStaleAfter, writeBundleMeta, writeConcept, type IndexEntry } from "./edit";
import { KnowledgeLedger } from "./confirm";
import { BUILTIN_ATTESTER_PATH, BUILTIN_SQL_ATTESTER, type DataSource } from "./compute";
import {
  DEFAULT_SETTINGS,
  isKnowledgeId,
  KNOWLEDGE_LIMITS,
  knowledgeSettings,
  linkPath,
  type ConceptInput,
  type KnowledgeInfo,
  type KnowledgeSettings,
} from "./knowledge-config";
import { basenameOf, bundleMetaOf, conceptType, dirnameOf, isActor, isHumanActor, parseMarkdown, parseTimestamp, type BundleMeta } from "./okf";

type Json = Record<string, unknown>;

/** Who wrote converted documents (an actor, §7). */
export const IMPORT_ACTOR = "capydesk/import";

interface StoredBase {
  id: string;
  /** The name it was created or imported with (the root index.md's title wins). */
  name: string;
  origin: KnowledgeInfo["origin"];
  settings: KnowledgeSettings;
  createdAt: number;
}

function readJson(file: string): Json | null {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : null;
  } catch {
    return null;
  }
}

function writeJson(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

/** Write a file whole: a temporary file next to it, then a rename. */
function writeFileAtomic(file: string, data: string | Buffer) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(temporary, data);
    fs.renameSync(temporary, file);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

function text(value: unknown, max: number, field: string, required = false): string | undefined {
  if (value === undefined || value === null || (typeof value === "string" && !value.trim())) {
    if (required) throw new Error(`请填写${field}。`);
    return undefined;
  }
  if (typeof value !== "string") throw new Error(`${field}无效。`);
  const result = value.replace(/\s+/g, " ").trim();
  if ([...result].length > max) throw new Error(`${field}最多 ${max} 个字符。`);
  return result;
}

/**
 * A bundle path from the browser: relative, "/" separated, no "." or ".."
 * segments, no hidden segments (not part of a bundle, §3.2), valid names.
 */
export function bundlePathOf(value: unknown, what = "路径"): string {
  const segments = workspaceRelativePath(typeof value === "string" ? value.replace(/^\/+/, "") : value);
  if (!segments || segments.some((segment) => !isEntryName(segment))) throw new Error(`${what}无效。`);
  if (segments.some((segment) => segment.startsWith("."))) throw new Error(`${what}不能以“.”开头（隐藏的文件不属于知识库）。`);
  return segments.join("/");
}

/** A concept's path: a .md file that is not index.md or log.md. */
export function conceptPathOf(value: unknown): string {
  let bundlePath = bundlePathOf(value, "概念路径");
  if (!bundlePath) throw new Error("请填写概念的文件名。");
  if (!bundlePath.toLowerCase().endsWith(".md")) bundlePath = `${bundlePath}.md`;
  const name = basenameOf(bundlePath).toLowerCase();
  if (name === "index.md" || name === "log.md") throw new Error("index.md 和 log.md 是保留的文件名，不能用作概念。");
  return bundlePath;
}

/** A free file name in `dir`: `name`, or "name (2).ext", "name (3).ext", … */
function freeName(dir: string, name: string): string {
  if (!fs.existsSync(path.join(dir, name))) return name;
  const extension = path.extname(name);
  const stem = name.slice(0, name.length - extension.length);
  for (let n = 2; n < 1000; n += 1) {
    const candidate = `${stem} (${n})${extension}`;
    if (!fs.existsSync(path.join(dir, candidate))) return candidate;
  }
  throw new Error("同名文件太多。");
}

const today = (now: Date) => {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
};

export interface UploadedFile {
  name: string;
  data: Buffer;
}

export interface UploadResult {
  /** Bundle paths written (originals, assets, concepts). */
  written: string[];
  /** Reference concepts made from documents and text files. */
  references: string[];
  /** Files that could not be converted (kept as files), with the reason. */
  notes: string[];
}

export interface KnowledgeStoreOptions {
  stateDir: string;
  log?: (message: string) => void;
  /** Read a PDF's text (default: pdftotext); tests replace it. */
  pdfToText?: (file: string) => Promise<string>;
}

export class KnowledgeStore {
  readonly stateDir: string;
  readonly realState: string;
  private readonly log: (message: string) => void;
  private readonly pdfToText: (file: string) => Promise<string>;
  private readonly bases = new Map<string, StoredBase>();
  private lastCreatedAt = 0;

  constructor(options: KnowledgeStoreOptions) {
    this.stateDir = options.stateDir;
    this.log = options.log ?? (() => {});
    this.pdfToText = options.pdfToText ?? ((file) => pdfText(file, 1, 2000));
    fs.mkdirSync(this.stateDir, { recursive: true });
    this.realState = fs.realpathSync(this.stateDir);
    this.load();
  }

  private get directory() {
    return path.join(this.stateDir, "knowledge");
  }

  /** `<stateDir>/knowledge/<id>`: the base's record, bundle, history and trash. */
  recordDir(id: string): string {
    if (!isKnowledgeId(id)) throw new Error("知识库标识无效。");
    return path.join(this.directory, id);
  }

  /** The real path of the bundle root. */
  root(id: string): string {
    this.require(id);
    const dir = path.join(this.recordDir(id), "files");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return fs.realpathSync(dir);
  }

  trashDir(id: string): string {
    return path.join(this.recordDir(id), "trash");
  }

  private readonly ledgers = new Map<string, KnowledgeLedger>();

  /** The confirmations made in CapyDesk (`ledger.jsonl`). */
  ledger(id: string): KnowledgeLedger {
    this.require(id);
    let ledger = this.ledgers.get(id);
    if (!ledger) {
      ledger = new KnowledgeLedger(path.join(this.recordDir(id), "ledger.jsonl"));
      this.ledgers.set(id, ledger);
    }
    return ledger;
  }

  private load() {
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(this.directory);
    } catch {
      /* none yet */
    }
    for (const id of entries) {
      if (!isKnowledgeId(id)) continue;
      const stored = readJson(path.join(this.recordDir(id), "knowledge.json"));
      if (!stored) continue;
      const origin = stored.origin === "imported" ? "imported" : "created";
      this.bases.set(id, {
        id,
        name: typeof stored.name === "string" && stored.name.trim() ? stored.name.trim() : id,
        origin,
        settings: knowledgeSettings(stored.settings, DEFAULT_SETTINGS[origin]),
        createdAt: typeof stored.createdAt === "number" ? stored.createdAt : 0,
      });
    }
  }

  private save(base: StoredBase) {
    writeJson(path.join(this.recordDir(base.id), "knowledge.json"), {
      id: base.id, name: base.name, origin: base.origin, settings: base.settings, createdAt: base.createdAt,
    });
  }

  has(id: string): boolean {
    return this.bases.has(id);
  }

  private require(id: string): StoredBase {
    const base = this.bases.get(id);
    if (!base) throw new Error("这个知识库已不存在。");
    return base;
  }

  ids(): string[] {
    return [...this.bases.values()].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)).map((base) => base.id);
  }

  /** The root index.md's metadata (§8.1). */
  meta(id: string): BundleMeta {
    const file = path.join(this.root(id), "index.md");
    try {
      return bundleMetaOf(parseMarkdown(fs.readFileSync(file, "utf8")));
    } catch {
      return bundleMetaOf(null);
    }
  }

  /** What the knowledge page and the agents show of one base; `meta` when the caller already read it. */
  info(id: string, meta: BundleMeta = this.meta(id)): KnowledgeInfo {
    const base = this.require(id);
    return {
      id,
      name: meta.title?.trim() || base.name,
      ...(meta.description ? { description: meta.description } : {}),
      ...(meta.okfVersion ? { okfVersion: meta.okfVersion } : {}),
      ...(meta.license ? { license: meta.license } : {}),
      origin: base.origin,
      settings: base.settings,
      createdAt: base.createdAt,
    };
  }

  list(): KnowledgeInfo[] {
    return this.ids().map((id) => this.info(id));
  }

  private now(): number {
    this.lastCreatedAt = Math.max(Date.now(), this.lastCreatedAt + 1, ...[...this.bases.values()].map((base) => base.createdAt + 1));
    return this.lastCreatedAt;
  }

  /** An id from a name: its ASCII letters and digits, or kb-<random> (Chinese names, clashes). */
  private newId(name: string, wanted?: unknown): string {
    if (wanted !== undefined && wanted !== null && wanted !== "") {
      if (!isKnowledgeId(wanted)) throw new Error("标识只能用小写字母、数字和中间的连字符，最多 40 个字符。");
      if (this.bases.has(wanted) || fs.existsSync(this.recordDir(wanted))) throw new Error(`标识“${wanted}”已被使用。`);
      return wanted;
    }
    const slug = name.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32).replace(/-+$/, "");
    const free = (id: string) => isKnowledgeId(id) && !this.bases.has(id) && !fs.existsSync(this.recordDir(id));
    if (slug.length >= 2 && free(slug)) return slug;
    for (;;) {
      const id = `kb-${randomBytes(3).toString("hex")}`;
      if (free(id)) return id;
    }
  }

  private checkCount() {
    if (this.bases.size >= KNOWLEDGE_LIMITS.bases) throw new Error(`最多只能有 ${KNOWLEDGE_LIMITS.bases} 个知识库。`);
  }

  /** A new, empty knowledge base: a root index.md with okf_version, title and description. */
  create(input: { id?: unknown; name: unknown; description?: unknown; license?: unknown }): KnowledgeInfo {
    this.checkCount();
    const name = text(input.name, KNOWLEDGE_LIMITS.name, "名称", true)!;
    const description = text(input.description, KNOWLEDGE_LIMITS.description, "说明");
    const license = text(input.license, 100, "许可证");
    const id = this.newId(name, input.id);
    const base: StoredBase = { id, name, origin: "created", settings: { ...DEFAULT_SETTINGS.created }, createdAt: this.now() };
    const files = path.join(this.recordDir(id), "files");
    fs.mkdirSync(files, { recursive: true, mode: 0o700 });
    writeFileAtomic(path.join(files, "index.md"), writeBundleMeta(null, { title: name, description, ...(license ? { license } : {}), okfVersion: true }));
    this.save(base);
    this.bases.set(id, base);
    this.log(`created knowledge base ${id} (${name})`);
    return this.info(id);
  }

  /** Change the name, description or license (the root index.md) and CapyDesk's settings. */
  update(id: string, input: { name?: unknown; description?: unknown; license?: unknown; settings?: unknown }): KnowledgeInfo {
    const base = this.require(id);
    const meta: Parameters<typeof writeBundleMeta>[1] = {};
    if (input.name !== undefined) meta.title = text(input.name, KNOWLEDGE_LIMITS.name, "名称", true)!;
    if (input.description !== undefined) meta.description = text(input.description, KNOWLEDGE_LIMITS.description, "说明") ?? "";
    if (input.license !== undefined) meta.license = text(input.license, 100, "许可证") ?? null;
    if (Object.keys(meta).length) {
      const file = path.join(this.root(id), "index.md");
      const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
      writeFileAtomic(file, writeBundleMeta(existing, meta));
    }
    const next: StoredBase = {
      ...base,
      ...(meta.title ? { name: meta.title } : {}),
      ...(input.settings !== undefined ? { settings: knowledgeSettings(input.settings, base.settings) } : {}),
    };
    this.save(next);
    this.bases.set(id, next);
    return this.info(id);
  }

  /** Move the whole base to `<stateDir>/trash/`. */
  delete(id: string): string {
    this.require(id);
    const trash = path.join(this.stateDir, "trash", `knowledge-${id}-${stamp()}`);
    moveAcross(this.recordDir(id), trash);
    this.bases.delete(id);
    this.log(`deleted knowledge base ${id} (moved to ${trash})`);
    return trash;
  }

  // ---- the user's identity ------------------------------------------------

  private get settingsFile() {
    return path.join(this.directory, "settings.json");
  }

  /** The user's OKF identity (`human:<id>`), which their own edits are written with; null until set. */
  identity(): string | null {
    const value = readJson(this.settingsFile)?.identity;
    return isHumanActor(value) && isActor(value) ? value as string : null;
  }

  setIdentity(value: unknown): string {
    let identity = typeof value === "string" ? value.trim() : "";
    if (identity && !identity.startsWith("human:")) identity = `human:${identity}`;
    if (!isHumanActor(identity) || !isActor(identity) || identity.length > 100) {
      throw new Error("身份写成 human:<你的名字或工号>，不能有空格，例如 human:linghan。");
    }
    writeJson(this.settingsFile, { ...(readJson(this.settingsFile) ?? {}), identity });
    return identity;
  }

  // ---- data sources (attested computations) ----------------------------------

  private get sourcesFile() {
    return path.join(this.directory, "sources.json");
  }

  /** Databases the user set up for computations to name as `source:<name>`. */
  dataSources(): DataSource[] {
    const stored = readJson(this.sourcesFile)?.sources;
    if (!Array.isArray(stored)) return [];
    return stored.filter((item): item is DataSource => typeof item === "object" && item !== null
      && typeof (item as DataSource).name === "string" && (item as DataSource).runtime === "sqlite" && typeof (item as DataSource).path === "string");
  }

  /** Add or replace a data source (`path` an absolute path to a sqlite file), or remove it (`path` null). */
  setDataSource(name: unknown, file: unknown): DataSource[] {
    if (typeof name !== "string" || !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(name)) throw new Error("数据源的名称只能用小写字母、数字、- 和 _，例如 sales。");
    const rest = this.dataSources().filter((source) => source.name !== name);
    if (file === null) {
      writeJson(this.sourcesFile, { sources: rest });
      return rest;
    }
    if (typeof file !== "string" || !path.isAbsolute(file) || file.includes("\0")) throw new Error("请填写 sqlite 数据库文件的绝对路径。");
    let real: string;
    try {
      real = fs.realpathSync(file);
    } catch {
      throw new Error(`文件 ${file} 不存在。`);
    }
    if (!fs.statSync(real).isFile()) throw new Error(`${file} 不是文件。`);
    const header = Buffer.alloc(16);
    const fd = fs.openSync(real, "r");
    try {
      fs.readSync(fd, header, 0, 16, 0);
    } finally {
      fs.closeSync(fd);
    }
    if (header.toString("latin1") !== "SQLite format 3\u0000") throw new Error(`${file} 不是 sqlite 数据库。`);
    const sources = [...rest, { name, runtime: "sqlite" as const, path: real }].sort((a, b) => a.name.localeCompare(b.name));
    writeJson(this.sourcesFile, { sources });
    return sources;
  }

  private author(): string {
    const identity = this.identity();
    if (!identity) throw new Error("请先设置你的 OKF 身份（例如 human:linghan），你写的内容会记在这个名字下。");
    return identity;
  }

  // ---- concepts ------------------------------------------------------------

  private file(id: string, bundlePath: string): string {
    const root = this.root(id);
    const full = bundleFile(root, bundlePath);
    // The deepest existing folder must still be inside the root (no symlinked folders out of it).
    let existing = path.dirname(full);
    while (!fs.existsSync(existing) && existing !== root) existing = path.dirname(existing);
    if (!isWithin(root, fs.realpathSync(existing))) throw new Error("路径不在这个知识库里。");
    if (fs.lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("不能通过符号链接修改文件。");
    return full;
  }

  /** A file's text for the source editor. */
  readSource(id: string, value: unknown): { path: string; text: string; mtime: number } {
    const bundlePath = bundlePathOf(value);
    const file = this.file(id, bundlePath);
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) throw new Error("文件不存在。");
    if (stat.size > KNOWLEDGE_LIMITS.body) throw new Error("文件太大，不能在这里编辑。");
    return { path: bundlePath, text: fs.readFileSync(file, "utf8"), mtime: stat.mtimeMs };
  }

  /**
   * Save the concept form. A new file, or the existing one with the form's
   * fields replaced (`previousPath`: it was at another path, which is moved;
   * `leaveStub`: a short deprecated concept stays at the old path, §5.4).
   */
  saveConcept(id: string, input: ConceptInput, options: { previousPath?: unknown; leaveStub?: boolean; create?: boolean } = {}): { path: string; changed: boolean; moved?: string } {
    const author = this.author();
    const bundlePath = conceptPathOf(input.path);
    if (Buffer.byteLength(input.body ?? "") > KNOWLEDGE_LIMITS.body) throw new Error("正文太长（最多 1 MiB）。");
    if ((input.tags?.length ?? 0) > KNOWLEDGE_LIMITS.tags) throw new Error(`标签最多 ${KNOWLEDGE_LIMITS.tags} 个。`);
    if ((input.sources?.length ?? 0) > KNOWLEDGE_LIMITS.sources) throw new Error(`来源最多 ${KNOWLEDGE_LIMITS.sources} 条。`);
    const previous = options.previousPath === undefined || options.previousPath === null || options.previousPath === "" ? undefined : conceptPathOf(options.previousPath);
    const target = this.file(id, bundlePath);
    const source = previous ?? bundlePath;
    const sourceFile = this.file(id, source);
    if (previous && previous !== bundlePath && fs.existsSync(target)) throw new Error(`${bundlePath} 已经存在。`);
    if (!previous && options.create && fs.existsSync(target)) throw new Error(`${bundlePath} 已经存在。`);
    const existing = fs.existsSync(sourceFile) ? fs.readFileSync(sourceFile, "utf8") : null;
    if (previous && existing === null) throw new Error("要修改的概念已不存在。");
    if (input.computation) {
      if (!input.computation.runtime?.trim()) throw new Error("请选择计算的运行环境（runtime）。");
      // CapyDesk's attester goes into the bundle, so the computation stays checkable by other OKF tools too.
      if (input.computation.attester === "builtin") {
        const attester = this.file(id, BUILTIN_ATTESTER_PATH);
        if (!fs.existsSync(attester)) writeFileAtomic(attester, BUILTIN_SQL_ATTESTER);
      }
    }
    const now = new Date();
    const result = writeConcept({ ...input, path: bundlePath }, existing, { by: author, at: now });
    writeFileAtomic(target, result.text);
    if (previous && previous !== bundlePath) {
      if (options.leaveStub) {
        const title = input.title?.trim() || basenameOf(bundlePath).replace(/\.md$/i, "");
        const stub = writeConcept({
          path: previous, type: input.type, title, status: "deprecated", supersededBy: `/${linkPath(bundlePath)}`,
          body: `已移到 [${title}](/${linkPath(bundlePath)})。`,
        }, null, { by: author, at: now });
        writeFileAtomic(sourceFile, stub.text);
      } else {
        fs.rmSync(sourceFile);
      }
      return { path: bundlePath, changed: true, moved: previous };
    }
    return { path: bundlePath, changed: result.changed };
  }

  /**
   * Confirm a concept as the user (§5.2): add `{ by: <identity>, at: <now> }`
   * to its `verified`. The caller records it in the ledger with the content hash.
   */
  verify(id: string, value: unknown, now = new Date()): { path: string; by: string; at: string } {
    const by = this.author();
    const bundlePath = conceptPathOf(value);
    const file = this.file(id, bundlePath);
    if (!fs.existsSync(file)) throw new Error("这个概念已不存在。");
    const text = fs.readFileSync(file, "utf8");
    if (!conceptType(parseMarkdown(text))) throw new Error("这个文件不是概念（没有 frontmatter 或 type），不能确认。");
    const result = addVerification(text, by, now);
    writeFileAtomic(file, result.text);
    return { path: bundlePath, by, at: result.at };
  }

  /** Set a concept's review date (`stale_after`, §5.5), or remove it with null. */
  setReview(id: string, value: unknown, staleAfter: unknown): { path: string; staleAfter: string | null } {
    const bundlePath = conceptPathOf(value);
    let date: string | null = null;
    if (staleAfter !== null && staleAfter !== undefined && staleAfter !== "") {
      if (typeof staleAfter !== "string" || parseTimestamp(staleAfter.trim()) === null) {
        throw new Error("复核日期写成 2026-12-31，或带时区的时间，例如 2026-12-31T09:00:00Z。");
      }
      date = staleAfter.trim();
    }
    const file = this.file(id, bundlePath);
    if (!fs.existsSync(file)) throw new Error("这个概念已不存在。");
    const text = fs.readFileSync(file, "utf8");
    if (!conceptType(parseMarkdown(text))) throw new Error("这个文件不是概念，不能设置复核日期。");
    writeFileAtomic(file, setStaleAfter(text, date));
    return { path: bundlePath, staleAfter: date };
  }

  /** Save a file from the source editor. Markdown must keep a readable frontmatter block. */
  writeSource(id: string, value: unknown, content: unknown): { path: string } {
    if (typeof content !== "string") throw new Error("文件内容无效。");
    if (Buffer.byteLength(content) > KNOWLEDGE_LIMITS.body) throw new Error("文件太大（最多 1 MiB）。");
    const bundlePath = bundlePathOf(value);
    if (!bundlePath) throw new Error("请填写文件名。");
    if (bundlePath.toLowerCase().endsWith(".md")) {
      const parsed = parseMarkdown(content);
      if (parsed.state === "invalid" || parsed.state === "duplicate") throw new Error(`frontmatter 有错误，没有保存：${parsed.error?.message ?? ""}`);
      const name = basenameOf(bundlePath).toLowerCase();
      if (name === "log.md" && parsed.state !== "absent") throw new Error("log.md 不能有 frontmatter（§9）。");
      if (name === "index.md" && dirnameOf(bundlePath) !== "" && parsed.state !== "absent") throw new Error("根目录以下的 index.md 不能有 frontmatter（§8）。");
    }
    writeFileAtomic(this.file(id, bundlePath), content);
    return { path: bundlePath };
  }

  // ---- uploads -------------------------------------------------------------

  /**
   * Add uploaded files to `folder`: Markdown concepts as they are, Office
   * documents and PDFs as originals in `<folder>/files/` plus a Reference
   * concept with their text (into `references/` when uploaded to the root),
   * plain Markdown and text as Reference concepts when `asReference`,
   * anything else as an asset. Names that exist get " (2)" and so on.
   */
  async upload(id: string, folderValue: unknown, files: UploadedFile[], options: { asReference?: boolean } = {}): Promise<UploadResult> {
    const root = this.root(id);
    const folder = bundlePathOf(folderValue ?? "", "目标文件夹");
    const result: UploadResult = { written: [], references: [], notes: [] };
    for (const upload of files) {
      if (!isEntryName(upload.name) || upload.name.startsWith(".")) throw new Error(`文件名“${upload.name}”无效。`);
      if (upload.data.length > KNOWLEDGE_LIMITS.upload) throw new Error(`${upload.name} 太大（最多 25 MiB）。`);
    }
    for (const upload of files) {
      const extension = path.extname(upload.name).toLowerCase();
      const format = documentFormat(upload.name);
      if (format) {
        const referenceFolder = folder || "references";
        const original = this.place(root, `${referenceFolder}/files`, upload.name, upload.data);
        result.written.push(original);
        let markdown: string;
        try {
          markdown = await this.convert(format, upload.data, bundleFile(root, original));
        } catch (error) {
          result.notes.push(`${upload.name}：没有转换成文字（${(error as Error).message}），只保存了原件。`);
          continue;
        }
        const stem = upload.name.slice(0, upload.name.length - extension.length);
        const concept = this.placeReference(root, referenceFolder, stem, {
          title: stem,
          description: `${FORMAT_NAMES[format]} 文档“${upload.name}”的文字内容，上传后自动转换。`,
          original,
          body: markdown,
          from: upload.name,
        });
        result.written.push(concept);
        result.references.push(concept);
      } else if (extension === ".md" || extension === ".txt" || extension === ".markdown") {
        const content = upload.data.toString("utf8");
        const parsed = parseMarkdown(content);
        if (extension !== ".txt" && parsed.state === "ok" && typeof parsed.frontmatter?.type === "string" && parsed.frontmatter.type.trim()) {
          result.written.push(this.place(root, folder, extension === ".markdown" ? `${upload.name.slice(0, -9)}.md` : upload.name, upload.data));
        } else if (options.asReference && parsed.state !== "invalid" && parsed.state !== "duplicate") {
          const stem = upload.name.slice(0, upload.name.length - extension.length);
          const heading = /^#\s+(.+)$/m.exec(parsed.body)?.[1]?.trim();
          const concept = this.placeReference(root, folder, stem, {
            title: heading || stem,
            body: parsed.body,
            from: upload.name,
          });
          result.written.push(concept);
          result.references.push(concept);
        } else {
          result.written.push(this.place(root, folder, upload.name, upload.data));
        }
      } else {
        result.written.push(this.place(root, folder, upload.name, upload.data));
      }
    }
    return result;
  }

  private async convert(format: NonNullable<ReturnType<typeof documentFormat>>, data: Buffer, file: string): Promise<string> {
    if (format === "pdf") return this.pdfToText(file);
    return documentMarkdown(format, data);
  }

  /** Write a file under a free name in `folder` (created as needed); returns its bundle path. */
  private place(root: string, folder: string, name: string, data: Buffer | string): string {
    const dir = bundleFile(root, folder);
    fs.mkdirSync(dir, { recursive: true });
    if (!isWithin(root, fs.realpathSync(dir))) throw new Error("目标文件夹不在这个知识库里。");
    const free = freeName(dir, name);
    writeFileAtomic(path.join(dir, free), data);
    return folder ? `${folder}/${free}` : free;
  }

  /** A Reference concept for uploaded text (and its original, when there is one). */
  private placeReference(root: string, folder: string, stem: string, input: { title: string; description?: string; original?: string; body: string; from: string }): string {
    const name = `${stem.replace(/^\.+/, "").trim() || "reference"}.md`;
    const sources = input.original ? [{ id: "original", resource: `/${linkPath(input.original)}`, title: input.from }] : [];
    const lead = input.original ? `> 由上传的文件转换而来，原件：[${input.from.replace(/([[\]])/g, "\\$1")}](/${linkPath(input.original)})。[^original]\n\n` : "";
    const notes = input.original ? `\n\n[^original]: ${input.from}` : "";
    const { text: content } = writeConcept({
      path: name,
      type: "Reference",
      title: input.title,
      ...(input.description ? { description: input.description } : {}),
      status: "draft",
      sources,
      body: `${lead}${input.body.trim()}${notes}`,
    }, null, { by: IMPORT_ACTOR, at: new Date() });
    return this.place(root, folder, name, content);
  }

  // ---- bundles as .zip -----------------------------------------------------

  /**
   * Import an OKF bundle from a .zip: into a new knowledge base, or merged
   * into `into` (files that exist are refused unless `overwrite`). The bundle
   * root is the folder of the shallowest index.md that declares okf_version,
   * else the single top folder, else the archive's root.
   */
  importZip(data: Buffer, options: { into?: string; name?: unknown; filename?: string; overwrite?: boolean; trustDeclared?: boolean } = {}): { info: KnowledgeInfo; written: string[] } {
    if (data.length > KNOWLEDGE_LIMITS.zipUpload) throw new Error("压缩包太大（最多 25 MiB）。");
    const entries = readZip(data, { maxEntries: KNOWLEDGE_LIMITS.zipEntries, maxBytes: KNOWLEDGE_LIMITS.zipBytes })
      .filter((entry) => !entry.path.split("/").some((part) => part.startsWith(".")));
    if (!entries.length) throw new Error("压缩包是空的。");
    const prefix = bundlePrefix(entries);
    const files = entries
      .filter((entry) => entry.path.startsWith(prefix))
      .map((entry) => ({ path: entry.path.slice(prefix.length), data: entry.data }))
      .filter((entry) => entry.path);
    for (const entry of files) {
      if (entry.path.split("/").some((part) => !isEntryName(part))) throw new Error(`压缩包里的路径“${entry.path}”无效。`);
    }
    if (options.into) {
      const root = this.root(options.into);
      const clashes = files.filter((entry) => fs.existsSync(bundleFile(root, entry.path)));
      if (clashes.length && !options.overwrite) {
        throw new Error(`这些文件已经存在：${clashes.slice(0, 8).map((entry) => entry.path).join("、")}${clashes.length > 8 ? ` 等 ${clashes.length} 个` : ""}。选择“覆盖”后再导入。`);
      }
      for (const entry of files) this.writeEntry(root, entry);
      return { info: this.info(options.into), written: files.map((entry) => entry.path) };
    }
    this.checkCount();
    const rootIndex = files.find((entry) => entry.path === "index.md");
    const meta = bundleMetaOf(rootIndex ? parseMarkdown(rootIndex.data.toString("utf8")) : null);
    const fallbackName = (options.filename ?? "").replace(/\.zip$/i, "").trim() || "导入的知识库";
    const name = text(options.name, KNOWLEDGE_LIMITS.name, "名称") ?? meta.title?.slice(0, KNOWLEDGE_LIMITS.name) ?? fallbackName.slice(0, KNOWLEDGE_LIMITS.name);
    const id = this.newId(name);
    const base: StoredBase = {
      id,
      name,
      origin: "imported",
      settings: { ...DEFAULT_SETTINGS.imported, ...(typeof options.trustDeclared === "boolean" ? { trustDeclared: options.trustDeclared } : {}) },
      createdAt: this.now(),
    };
    const staging = fs.mkdtempSync(path.join(os.tmpdir(), "capydesk-kb-"));
    try {
      for (const entry of files) this.writeEntry(staging, entry);
      // A name given on import is the base's name: the root index.md's title.
      if (name !== meta.title) {
        const file = path.join(staging, "index.md");
        writeFileAtomic(file, writeBundleMeta(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null, { title: name }));
      }
      fs.mkdirSync(this.recordDir(id), { recursive: true, mode: 0o700 });
      moveAcross(staging, path.join(this.recordDir(id), "files"));
    } catch (error) {
      fs.rmSync(staging, { recursive: true, force: true });
      throw error;
    }
    this.save(base);
    this.bases.set(id, base);
    this.log(`imported knowledge base ${id} (${name}, ${files.length} files)`);
    return { info: this.info(id), written: files.map((entry) => entry.path) };
  }

  private writeEntry(root: string, entry: { path: string; data: Buffer }) {
    const file = bundleFile(root, entry.path);
    const parent = path.dirname(file);
    fs.mkdirSync(parent, { recursive: true });
    if (!isWithin(fs.realpathSync(root), fs.realpathSync(parent))) throw new Error(`“${entry.path}”不在知识库里。`);
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`“${entry.path}”是一个文件夹。`);
    writeFileAtomic(file, entry.data);
  }

  /** The whole bundle as a .zip (hidden files left out). */
  exportZip(id: string): { name: string; data: Buffer } {
    const root = this.root(id);
    const { files } = walkBundle(root);
    let total = 0;
    const entries: ZipEntry[] = [];
    for (const bundlePath of files) {
      const data = fs.readFileSync(bundleFile(root, bundlePath));
      total += data.length;
      if (total > KNOWLEDGE_LIMITS.export) throw new Error("知识库太大（超过 50 MiB），不能打包下载。");
      entries.push({ path: `${id}/${bundlePath}`, data });
    }
    return { name: `${id}.zip`, data: writeZip(entries) };
  }

  // ---- index.md and log.md ---------------------------------------------------

  /**
   * Regenerate the index.md of every folder that holds concepts (or folders
   * that do): subfolders, then concepts by type, each with its description.
   * The root index.md keeps its frontmatter. Files are written only when they change.
   */
  regenerateIndexes(id: string, index: BundleIndex): string[] {
    const root = this.root(id);
    const holds = new Map<string, number>();
    for (const concept of index.concepts) {
      let dir = dirnameOf(concept.path);
      for (;;) {
        holds.set(dir, (holds.get(dir) ?? 0) + 1);
        if (!dir) break;
        dir = dirnameOf(dir);
      }
    }
    const changed: string[] = [];
    const folders = new Set([""]);
    for (const dir of holds.keys()) folders.add(dir);
    for (const dir of folders) {
      const entries: IndexEntry[] = [];
      for (const sub of index.dirs) {
        if (dirnameOf(sub) !== dir || !holds.has(sub)) continue;
        entries.push({ kind: "dir", href: `${linkPath(basenameOf(sub))}/index.md`, title: basenameOf(sub), description: `${holds.get(sub)} 个概念` });
      }
      for (const concept of index.concepts) {
        if (dirnameOf(concept.path) !== dir) continue;
        entries.push({ kind: "concept", href: linkPath(basenameOf(concept.path)), title: concept.title, description: concept.description, group: concept.type });
      }
      const indexPath = dir ? `${dir}/index.md` : "index.md";
      const file = bundleFile(root, indexPath);
      const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
      const body = renderIndex(entries);
      const next = dir ? body : replaceIndexBody(existing, body);
      if (next !== existing && (next || existing !== null)) {
        writeFileAtomic(file, next);
        changed.push(indexPath);
      }
    }
    return changed;
  }

  /** Add entries to the root log.md under today's date. */
  appendLog(id: string, entries: string[], now = new Date()): string | null {
    if (!entries.length) return null;
    const file = path.join(this.root(id), "log.md");
    const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    writeFileAtomic(file, appendLog(existing, today(now), entries));
    return "log.md";
  }

  settings(id: string): KnowledgeSettings {
    return this.require(id).settings;
  }
}

/** The bundle root inside an archive's entries, as a prefix ("" or "folder/…/"). */
function bundlePrefix(entries: ZipEntry[]): string {
  const indexes = entries
    .filter((entry) => basenameOf(entry.path) === "index.md")
    .filter((entry) => bundleMetaOf(parseMarkdown(entry.data.toString("utf8"))).okfVersion !== undefined)
    .sort((a, b) => a.path.split("/").length - b.path.split("/").length);
  if (indexes.length) {
    const dir = dirnameOf(indexes[0].path);
    return dir ? `${dir}/` : "";
  }
  const tops = new Set(entries.map((entry) => entry.path.split("/")[0]));
  if (tops.size === 1 && entries.every((entry) => entry.path.includes("/"))) return `${[...tops][0]}/`;
  return "";
}
