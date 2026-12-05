/**
 * KnowledgeService — the server side of knowledge bases (server-only;
 * docs/okf-knowledge-design.md): the knowledge page's requests, and what the
 * agents' knowledge tools ask for. The store keeps the files; this adds the
 * bundle index, validation, version history (one shadow git repository per
 * base, as for workspaces), generated index.md and log.md after changes, and
 * the messages that keep every tab up to date.
 */
import path from "node:path";

import type { KnowledgeRequest, ServerMessage } from "../agent/protocol";
import { deletePath, downloadFile, listDir, makeDir, movePath, previewOf, readFile, type FileScope } from "../workspace/files";
import { versionsAvailable, WorkspaceVersions, type VersionScope } from "../workspace/versions";
import { KEEP_DAYS } from "../workspace/workspace-config";
import {
  bundleCounts,
  BundleIndexer,
  isStale,
  readConceptDetail,
  type BundleIndex,
  type TrustPolicy,
} from "./bundle";
import { linkPath, type KnowledgeSummary } from "./knowledge-config";
import { basenameOf } from "./okf";
import { bundlePathOf, KnowledgeStore } from "./store";
import { validateBundle } from "./validate";
import { computeConcept, attesterSandboxAvailable, type ComputeOutcome } from "./compute";

export interface KnowledgeServiceOptions {
  stateDir: string;
  log?: (message: string) => void;
  /** Agents and groups that mount a base. */
  usedBy: (id: string) => KnowledgeSummary["usedBy"];
  /** Send to every tab. */
  broadcast: (message: ServerMessage) => void;
  /** PDF text for uploads (tests replace it). */
  pdfToText?: (file: string) => Promise<string>;
  now?: () => number;
}

const USER = "用户";

export class KnowledgeService {
  readonly store: KnowledgeStore;
  readonly indexer = new BundleIndexer();
  readonly versions: WorkspaceVersions;
  private readonly log: (message: string) => void;
  private readonly usedBy: KnowledgeServiceOptions["usedBy"];
  private readonly broadcast: KnowledgeServiceOptions["broadcast"];
  private readonly now: () => number;

  constructor(options: KnowledgeServiceOptions) {
    this.log = options.log ?? (() => {});
    this.store = new KnowledgeStore({ stateDir: options.stateDir, log: this.log, ...(options.pdfToText ? { pdfToText: options.pdfToText } : {}) });
    this.versions = new WorkspaceVersions((id) => this.store.recordDir(id), this.log);
    this.usedBy = options.usedBy;
    this.broadcast = options.broadcast;
    this.now = options.now ?? Date.now;
  }

  has(id: string): boolean {
    return this.store.has(id);
  }

  /**
   * Which `human:` verifications count in a base: all of them (trustDeclared),
   * or only those confirmed in CapyDesk for the content as it is now.
   */
  policy(id: string): TrustPolicy {
    const ledger = this.store.ledger(id);
    return {
      trustDeclared: this.store.settings(id).trustDeclared,
      confirmed: (concept, by, at, hash) => ledger.has(concept, by, at, hash),
    };
  }

  /** The bundle as it is on disk now, its tiers under the base's trust policy. */
  index(id: string): BundleIndex {
    return this.indexer.index(this.store.root(id), this.policy(id));
  }

  /** Run an Attested Computation of a base with these parameter values, and attest the run. */
  compute(id: string, concept: string, params: Record<string, unknown>): Promise<ComputeOutcome> {
    return computeConcept({ index: this.index(id), dataSources: this.store.dataSources(), stateDir: this.store.realState, now: this.now() }, concept, params);
  }

  /** Confirm a concept as the user, and record it in the ledger with the content hash. */
  private async verify(id: string, conceptPath: string): Promise<{ path: string; by: string; at: string }> {
    const result = this.store.verify(id, conceptPath, new Date(this.now()));
    const concept = this.index(id).byPath.get(result.path);
    if (concept) this.store.ledger(id).append({ concept: result.path, by: result.by, at: result.at, hash: concept.hash }, this.now());
    return result;
  }

  /** Every knowledge base, for every tab (on connect and after changes). */
  list(): ServerMessage {
    const now = this.now();
    const bases: KnowledgeSummary[] = this.store.ids().map((id) => {
      const index = this.index(id);
      return {
        ...this.store.info(id, index.meta),
        counts: bundleCounts(index, now),
        usedBy: this.usedBy(id),
        historySize: this.versions.size(id),
      };
    });
    return { type: "knowledge", bases, identity: this.store.identity(), versions: versionsAvailable() };
  }

  broadcastList() {
    this.broadcast(this.list());
  }

  private scope(id: string): FileScope {
    return { root: this.store.root(id), stateDir: this.store.realState, trashDir: this.store.trashDir(id), hideDotfiles: true };
  }

  private versionScope(id: string): VersionScope | null {
    if (!versionsAvailable()) return null;
    return { id, root: this.store.root(id), keepDays: this.store.settings(id).keepDays ?? KEEP_DAYS.default };
  }

  /** Start the history (a first version of the files as they are) before a change. */
  private async ensureVersions(id: string) {
    const scope = this.versionScope(id);
    if (scope) await this.versions.ensure(scope).catch((error) => this.log(`could not start the versions of knowledge base ${id}: ${error.message}`));
  }

  /**
   * The user changed files: regenerate index.md files and add to log.md (when
   * the base does that), keep a version, tell the tabs.
   */
  private async changed(id: string, paths: string[], label: string, log: string[] = [], by: { author: string; kind: "user" | "run" } = { author: USER, kind: "user" }): Promise<string[]> {
    const settings = this.store.settings(id);
    const all = new Set(paths);
    if (settings.autoIndex) {
      try {
        for (const file of this.store.regenerateIndexes(id, this.index(id))) all.add(file);
      } catch (error) {
        this.log(`could not regenerate the index files of ${id}: ${(error as Error).message}`);
      }
    }
    if (settings.autoLog && log.length) {
      const file = this.store.appendLog(id, log, new Date(this.now()));
      if (file) all.add(file);
    }
    const files = [...all];
    const scope = this.versionScope(id);
    if (scope) {
      await this.versions.snapshot(scope, files, { author: by.author, message: label, kind: by.kind })
        .catch((error) => this.log(`could not record a version of knowledge base ${id}: ${error.message}`));
    }
    this.broadcast({ type: "knowledge_changed", knowledgeId: id, paths: files });
    this.broadcastList();
    return files;
  }

  /** The concept at a bundle path, for log entries: its title as a link, or the path. */
  private logLink(id: string, bundlePath: string): string {
    const concept = this.index(id).byPath.get(bundlePath);
    return concept ? `[${concept.title.replace(/([[\]])/g, "\\$1")}](${linkPath(bundlePath)})` : `\`${bundlePath}\``;
  }

  /** The knowledge page's requests (deleting a base is the registry's: it updates the agents first). */
  async request(message: Exclude<KnowledgeRequest, { type: "delete_knowledge" }>): Promise<unknown> {
    switch (message.type) {
      case "create_knowledge": {
        const info = this.store.create(message);
        await this.ensureVersions(info.id);
        this.broadcastList();
        return info;
      }
      case "update_knowledge": {
        const before = this.store.settings(message.knowledgeId).keepDays;
        const metaChanged = message.name !== undefined || message.description !== undefined || message.license !== undefined;
        if (metaChanged) await this.ensureVersions(message.knowledgeId);
        const info = this.store.update(message.knowledgeId, message);
        const scope = this.versionScope(info.id);
        if (scope && info.settings.keepDays !== before) {
          await this.versions.prune(scope, { force: true }).catch((error) => this.log(`could not prune the versions of ${info.id}: ${error.message}`));
        }
        if (metaChanged) await this.changed(info.id, ["index.md"], "修改知识库名称和说明");
        else this.broadcastList();
        return info;
      }
      case "import_knowledge": {
        const data = Buffer.from(message.data, "base64");
        if (message.into) await this.ensureVersions(message.into);
        const { info, written } = this.store.importZip(data, {
          into: message.into,
          name: message.name,
          filename: message.filename,
          overwrite: message.overwrite,
          trustDeclared: message.trustDeclared,
        });
        if (message.into) await this.changed(info.id, written, `导入 ${message.filename}`, [`**Import**: ${message.filename}（${written.length} 个文件）`]);
        else {
          await this.ensureVersions(info.id);
          this.broadcastList();
        }
        return { info, written: written.length };
      }
      case "export_knowledge": {
        const { name, data } = this.store.exportZip(message.knowledgeId);
        return { name, mimeType: "application/zip", size: data.length, data: data.toString("base64") };
      }
      case "set_knowledge_identity": {
        const identity = this.store.setIdentity(message.identity);
        this.broadcastList();
        return { identity };
      }
      case "kb_overview": {
        const index = this.index(message.knowledgeId);
        const types = [...new Set(index.concepts.map((concept) => concept.type))].sort();
        return {
          info: this.store.info(message.knowledgeId, index.meta),
          counts: bundleCounts(index, this.now()),
          types,
          notConcepts: index.notConcepts,
          truncated: index.truncated,
        };
      }
      case "kb_validate":
        return validateBundle(this.store.root(message.knowledgeId), this.now());
      case "kb_list_dir": {
        const listing = listDir(this.scope(message.knowledgeId), message.path);
        const index = this.index(message.knowledgeId);
        const now = this.now();
        return {
          ...listing,
          entries: listing.entries.map((entry) => {
            const bundlePath = listing.path ? `${listing.path}/${entry.name}` : entry.name;
            const concept = entry.type === "file" ? index.byPath.get(bundlePath) : undefined;
            return concept
              ? { ...entry, concept: { type: concept.type, title: concept.title, tier: concept.tier, local: concept.confirmedHere, status: concept.status.value, current: concept.status.current, stale: isStale(concept, now) } }
              : entry;
          }),
        };
      }
      case "kb_concept": {
        const root = this.store.root(message.knowledgeId);
        const bundlePath = bundlePathOf(message.path);
        const detail = readConceptDetail(this.index(message.knowledgeId), bundlePath, this.now());
        if (!detail) throw new Error("这个文件不是概念（没有 frontmatter 或 type）。");
        const findings = validateBundle(root, this.now(), { only: new Set([bundlePath]) }).findings;
        return { ...detail, stale: isStale(detail.summary, this.now()), findings };
      }
      case "kb_read_file":
        return readFile(this.scope(message.knowledgeId), message.path);
      case "kb_read_source":
        return this.store.readSource(message.knowledgeId, message.path);
      case "kb_save_concept": {
        const id = message.knowledgeId;
        await this.ensureVersions(id);
        const result = this.store.saveConcept(id, message.concept, { previousPath: message.previousPath, leaveStub: message.leaveStub, create: message.create });
        if (message.verify) {
          // "保存并确认": the user wrote it and confirms it in one step.
          const verified = await this.verify(id, result.path);
          await this.changed(id, [result.path, ...(result.moved ? [result.moved] : [])], `${message.create ? "新建" : "修改"}并确认 ${result.path}`, [
            `${message.create ? "**Creation**" : "**Update**"}: ${this.logLink(id, result.path)}`,
            `**Verification**: ${this.logLink(id, result.path)} (${verified.by})`,
          ]);
          return { ...result, verified };
        }
        if (!result.changed && !result.moved) return result;
        const created = message.create === true;
        const files = [result.path, ...(result.moved ? [result.moved] : [])];
        const verb = result.moved ? "**Move**" : created ? "**Creation**" : message.concept.status === "deprecated" ? "**Deprecation**" : "**Update**";
        const entry = result.moved ? `${verb}: \`${result.moved}\` → ${this.logLink(id, result.path)}` : `${verb}: ${this.logLink(id, result.path)}`;
        await this.changed(id, files, `${created ? "新建" : "修改"} ${result.path}`, [entry]);
        return result;
      }
      case "kb_verify": {
        await this.ensureVersions(message.knowledgeId);
        const verified = await this.verify(message.knowledgeId, message.path);
        await this.changed(message.knowledgeId, [verified.path], `确认 ${verified.path}`, [`**Verification**: ${this.logLink(message.knowledgeId, verified.path)} (${verified.by})`]);
        return verified;
      }
      case "kb_set_review": {
        await this.ensureVersions(message.knowledgeId);
        const result = this.store.setReview(message.knowledgeId, message.path, message.staleAfter);
        await this.changed(message.knowledgeId, [result.path], `复核日期 ${result.path}`, [
          `**Review**: ${this.logLink(message.knowledgeId, result.path)} ${result.staleAfter ? `due ${result.staleAfter}` : "has no review date"}`,
        ]);
        return result;
      }
      case "kb_compute":
        return this.compute(message.knowledgeId, message.path, message.params ?? {});
      case "kb_graph": {
        const index = this.index(message.knowledgeId);
        const now = this.now();
        return {
          nodes: index.concepts.map((concept) => ({
            path: concept.path, title: concept.title, type: concept.type, tier: concept.tier,
            status: concept.status.value, stale: isStale(concept, now),
          })),
          edges: [...index.links].flatMap(([from, targets]) => targets.filter((to) => index.byPath.has(to)).map((to) => [from, to])),
        };
      }
      case "kb_data_sources":
        return { sources: this.store.dataSources(), sandbox: attesterSandboxAvailable() };
      case "kb_set_data_source":
        return { sources: this.store.setDataSource(message.name, message.path) };
      case "kb_write_file": {
        await this.ensureVersions(message.knowledgeId);
        const result = this.store.writeSource(message.knowledgeId, message.path, message.text);
        const name = basenameOf(result.path);
        const log = name === "log.md" || name === "index.md" ? [] : [`**Update**: ${this.logLink(message.knowledgeId, result.path)}`];
        await this.changed(message.knowledgeId, [result.path], `编辑 ${result.path}`, log);
        return result;
      }
      case "kb_upload": {
        await this.ensureVersions(message.knowledgeId);
        const data = Buffer.from(message.data, "base64");
        const result = await this.store.upload(message.knowledgeId, message.path, [{ name: message.name, data }], { asReference: message.asReference });
        await this.changed(message.knowledgeId, result.written, `上传 ${message.name}`, [`**Upload**: ${message.name}${result.references.length ? `（${result.references.map((file) => this.logLink(message.knowledgeId, file)).join("、")}）` : ""}`]);
        return result;
      }
      case "kb_make_dir": {
        const made = makeDir(this.scope(message.knowledgeId), message.path, message.name);
        this.broadcast({ type: "knowledge_changed", knowledgeId: message.knowledgeId, paths: [made] });
        return { path: made };
      }
      case "kb_move": {
        await this.ensureVersions(message.knowledgeId);
        const moved = movePath(this.scope(message.knowledgeId), message.from, message.to);
        await this.changed(message.knowledgeId, [String(message.from), moved], `移动 ${String(message.from)}`, [`**Move**: \`${String(message.from)}\` → \`${moved}\``]);
        return { path: moved };
      }
      case "kb_delete_path": {
        await this.ensureVersions(message.knowledgeId);
        deletePath(this.scope(message.knowledgeId), message.path);
        await this.changed(message.knowledgeId, [String(message.path)], `删除 ${String(message.path)}`, [`**Deletion**: \`${String(message.path)}\``]);
        return {};
      }
      case "kb_download":
        return downloadFile(this.scope(message.knowledgeId), message.path);
      case "kb_history": {
        const scope = this.versionScope(message.knowledgeId);
        if (!scope) return { versions: [] };
        return { versions: await this.versions.list(scope, { path: message.path ? bundlePathOf(message.path) : undefined }) };
      }
      case "kb_read_version": {
        const scope = this.versionScope(message.knowledgeId);
        if (!scope) throw new Error("没有版本记录。");
        const bundlePath = bundlePathOf(message.path);
        const data = await this.versions.read(scope, bundlePath, message.commit);
        if (!data) return { path: bundlePath, kind: "missing" };
        return previewOf(bundlePath, data, data.length, 0);
      }
      case "kb_restore": {
        const scope = this.versionScope(message.knowledgeId);
        if (!scope) throw new Error("没有版本记录。");
        const bundlePath = bundlePathOf(message.path);
        const version = await this.versions.restoreFile(scope, bundlePath, message.commit, USER);
        this.broadcast({ type: "knowledge_changed", knowledgeId: message.knowledgeId, paths: [bundlePath] });
        this.broadcastList();
        return { version };
      }
    }
  }

  /**
   * An agent changed files of a base it maintains (its write guard let them
   * through): regenerate index.md files, log it and keep a version under the agent's name.
   */
  async agentChanged(id: string, paths: string[], author: string): Promise<string[]> {
    const files = paths.map((value) => {
      try {
        return bundlePathOf(value);
      } catch {
        return null;
      }
    }).filter((file): file is string => !!file);
    if (!files.length) return [];
    const index = this.index(id);
    const log = files.map((file) => (index.byPath.has(file) ? `**Update**: ${this.logLink(id, file)} (${author})` : `**Update**: \`${file}\` (${author})`));
    return this.changed(id, files, `${author} 修改了 ${files.join("、")}`, log, { author, kind: "run" });
  }

  /** Delete a base (the registry has already taken it off every agent and group). */
  delete(id: string): { trashed: string } {
    const root = this.store.root(id);
    const trashed = this.store.delete(id);
    this.indexer.forget(root);
    this.broadcastList();
    return { trashed: path.basename(trashed) };
  }
}
