/**
 * An Office Open XML package (.docx, .xlsx, .pptx): its ZIP parts, parsed
 * on demand, relationships and content types. Saving writes back every
 * part in its original order; only parts that were changed are serialized
 * again, the others keep their bytes.
 */
import path from "node:path";

import { readZip, writeZip, type ZipEntry } from "../agent/zip";
import { attr, childElements, el, parseXml, serializeXml, XML_DECLARATION, type XmlDocument, type XmlElement } from "./xml";

/** Documents unpack bigger than skills: a spreadsheet's XML compresses ten to twenty times. */
export const DOCUMENT_ZIP_LIMITS = { maxEntries: 5000, maxBytes: 150 * 1024 * 1024 };

export interface Relationship {
  id: string;
  /** The relationship type's last segment, e.g. "officeDocument", "styles", "slide". */
  kind: string;
  target: string;
  external: boolean;
}

const RELATIONSHIPS_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
const CONTENT_TYPES_NS = "http://schemas.openxmlformats.org/package/2006/content-types";
export const REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

export class OfficePackage {
  private readonly order: string[];
  private readonly data = new Map<string, Buffer>();
  private readonly parsed = new Map<string, XmlDocument>();
  private readonly dirty = new Set<string>();

  private constructor(entries: ZipEntry[]) {
    this.order = entries.map((entry) => entry.path);
    for (const entry of entries) this.data.set(entry.path, entry.data);
  }

  static open(buffer: Buffer): OfficePackage {
    let entries: ZipEntry[];
    try {
      entries = readZip(buffer, DOCUMENT_ZIP_LIMITS);
    } catch (error) {
      throw new Error(`Not a valid Office document (${(error as Error).message}).`);
    }
    const pkg = new OfficePackage(entries);
    if (!pkg.has("[Content_Types].xml")) throw new Error("Not a valid Office document ([Content_Types].xml is missing).");
    return pkg;
  }

  /** A new, empty package (`create_document`). */
  static empty(): OfficePackage {
    return new OfficePackage([]);
  }

  has(part: string): boolean {
    return this.data.has(part) || this.parsed.has(part);
  }

  parts(): string[] {
    return this.order.filter((part) => this.has(part));
  }

  bytes(part: string): Buffer | undefined {
    if (this.dirty.has(part)) return Buffer.from(serializeXml(this.parsed.get(part)!), "utf8");
    return this.data.get(part);
  }

  /** A part parsed as XML (cached; changes to it are saved after `touch`). */
  xml(part: string): XmlDocument {
    const cached = this.parsed.get(part);
    if (cached) return cached;
    const bytes = this.data.get(part);
    if (!bytes) throw new Error(`The document has no part ${part}.`);
    let doc: XmlDocument;
    try {
      doc = parseXml(bytes.toString("utf8"));
    } catch (error) {
      throw new Error(`${part}: ${(error as Error).message}`);
    }
    this.parsed.set(part, doc);
    return doc;
  }

  tryXml(part: string): XmlDocument | undefined {
    return this.has(part) ? this.xml(part) : undefined;
  }

  /** Mark a parsed part as changed. */
  touch(part: string) {
    if (!this.parsed.has(part)) throw new Error(`${part} was not parsed.`);
    this.dirty.add(part);
  }

  setXml(part: string, root: XmlElement) {
    const doc = parseXml(`${XML_DECLARATION}<x/>`);
    doc.root = root;
    if (!this.order.includes(part)) this.order.push(part);
    this.parsed.set(part, doc);
    this.dirty.add(part);
  }

  setBytes(part: string, bytes: Buffer) {
    if (!this.order.includes(part)) this.order.push(part);
    this.parsed.delete(part);
    this.dirty.delete(part);
    this.data.set(part, bytes);
  }

  remove(part: string) {
    this.data.delete(part);
    this.parsed.delete(part);
    this.dirty.delete(part);
  }

  /** Where the relationships of `part` are kept: word/document.xml → word/_rels/document.xml.rels. */
  static relsPart(part: string): string {
    const dir = path.posix.dirname(part);
    return path.posix.join(dir === "." ? "" : dir, "_rels", `${path.posix.basename(part)}.rels`);
  }

  /** A relationship's target as a part name, relative to the part it belongs to (or absolute: "/xl/…"). */
  static resolve(fromPart: string, target: string): string {
    let clean = target.split("#")[0];
    try {
      clean = decodeURI(clean);
    } catch {
      /* keep it as written */
    }
    if (clean.startsWith("/")) return path.posix.normalize(clean.slice(1));
    const dir = path.posix.dirname(fromPart);
    return path.posix.normalize(path.posix.join(dir === "." ? "" : dir, clean));
  }

  /** The relationships of a part ("" for the package's own, _rels/.rels). */
  rels(part: string): Relationship[] {
    const relsPart = part ? OfficePackage.relsPart(part) : "_rels/.rels";
    const doc = this.tryXml(relsPart);
    if (!doc) return [];
    return childElements(doc.root).filter((item) => item.name.endsWith("Relationship")).map((item) => {
      const type = attr(item, "Type") ?? "";
      return {
        id: attr(item, "Id") ?? "",
        kind: type.slice(type.lastIndexOf("/") + 1),
        target: attr(item, "Target") ?? "",
        external: attr(item, "TargetMode") === "External",
      };
    });
  }

  /** The parts `part` points to with relationships of one kind, in the order listed. */
  related(part: string, kind: string): string[] {
    return this.rels(part).filter((rel) => rel.kind === kind && !rel.external).map((rel) => OfficePackage.resolve(part, rel.target));
  }

  /** Add a relationship; returns its id. */
  addRel(part: string, type: string, target: string, external = false): string {
    const relsPart = part ? OfficePackage.relsPart(part) : "_rels/.rels";
    if (!this.has(relsPart)) this.setXml(relsPart, el("Relationships", { xmlns: RELATIONSHIPS_NS }));
    const doc = this.xml(relsPart);
    const used = new Set(childElements(doc.root).map((item) => attr(item, "Id")));
    let n = used.size + 1;
    while (used.has(`rId${n}`)) n++;
    const id = `rId${n}`;
    doc.root.children.push(el("Relationship", { Id: id, Type: type, Target: target, ...(external ? { TargetMode: "External" } : {}) }));
    this.touch(relsPart);
    return id;
  }

  removeRels(part: string, predicate: (rel: Relationship) => boolean) {
    const relsPart = part ? OfficePackage.relsPart(part) : "_rels/.rels";
    const doc = this.tryXml(relsPart);
    if (!doc) return;
    const before = doc.root.children.length;
    doc.root.children = doc.root.children.filter((item) => {
      if (item.type !== "element") return true;
      const type = attr(item, "Type") ?? "";
      return !predicate({
        id: attr(item, "Id") ?? "",
        kind: type.slice(type.lastIndexOf("/") + 1),
        target: attr(item, "Target") ?? "",
        external: attr(item, "TargetMode") === "External",
      });
    });
    if (doc.root.children.length !== before) this.touch(relsPart);
  }

  /** The main part (word/document.xml, xl/workbook.xml, ppt/presentation.xml). */
  mainPart(): string | undefined {
    return this.related("", "officeDocument")[0];
  }

  /** The content type of a part, from [Content_Types].xml. */
  contentType(part: string): string | undefined {
    const types = this.xml("[Content_Types].xml").root;
    const override = childElements(types).find((item) => item.name.endsWith("Override") && attr(item, "PartName") === `/${part}`);
    if (override) return attr(override, "ContentType");
    const extension = path.posix.extname(part).slice(1).toLowerCase();
    const fallback = childElements(types).find((item) => item.name.endsWith("Default") && attr(item, "Extension")?.toLowerCase() === extension);
    return fallback ? attr(fallback, "ContentType") : undefined;
  }

  setOverride(part: string, contentType: string | null) {
    if (!this.has("[Content_Types].xml")) this.setXml("[Content_Types].xml", el("Types", { xmlns: CONTENT_TYPES_NS }));
    const doc = this.xml("[Content_Types].xml");
    doc.root.children = doc.root.children.filter((item) => !(item.type === "element" && item.name.endsWith("Override") && attr(item, "PartName") === `/${part}`));
    if (contentType) doc.root.children.push(el("Override", { PartName: `/${part}`, ContentType: contentType }));
    this.touch("[Content_Types].xml");
  }

  save(): Buffer {
    const entries: ZipEntry[] = [];
    for (const part of this.order) {
      const bytes = this.bytes(part);
      if (bytes) entries.push({ path: part, data: bytes });
    }
    return writeZip(entries);
  }
}

/** The namespace prefix ("w:", "x:" or "") a document uses for the namespace whose URI contains `marker`. */
export function prefixFor(root: XmlElement, marker: string, fallback: string): string {
  for (const [name, value] of root.attrs) {
    if (!value.includes(marker) || !/\/main$/.test(value)) continue;
    if (name === "xmlns") return "";
    if (name.startsWith("xmlns:")) return `${name.slice(6)}:`;
  }
  return fallback;
}
