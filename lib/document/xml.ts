/**
 * A small XML tree for Office documents (server and CapySpark; no
 * dependencies). Parsing keeps everything the editors don't touch —
 * declarations, comments, namespaces, attribute order, whitespace — so a
 * document written back differs only where it was changed.
 *
 * Only the five predefined entities and character references are decoded;
 * a DOCTYPE is kept as it is and never expanded.
 */

export interface XmlElement {
  type: "element";
  name: string;
  attrs: [string, string][];
  children: XmlNode[];
}

export interface XmlText {
  type: "text";
  text: string;
}

/** A declaration, processing instruction, comment or DOCTYPE, kept verbatim. */
export interface XmlRaw {
  type: "raw";
  raw: string;
}

export type XmlNode = XmlElement | XmlText | XmlRaw;

/** A parsed document: what comes before the root (the declaration), the root, what follows it. */
export interface XmlDocument {
  before: XmlNode[];
  root: XmlElement;
  after: XmlNode[];
}

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

function fail(message: string): never {
  throw new Error(`Invalid XML: ${message}`);
}

export function decodeEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (whole, name: string) => {
    if (name[0] === "#") {
      const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name] ?? whole;
  });
}

export function escapeText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function escapeAttr(text: string): string {
  return escapeText(text).replace(/"/g, "&quot;").replace(/\n/g, "&#10;").replace(/\r/g, "&#13;").replace(/\t/g, "&#9;");
}

/** Characters XML 1.0 does not allow at all (control characters other than tab, newline, carriage return). */
const INVALID_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g;

/** Text with the characters XML can't hold removed. */
export function xmlSafe(text: string): string {
  return text.replace(INVALID_CHARS, "");
}

const ATTRIBUTE = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const NAME_END = /[\s/>]/;

export function parseXml(source: string): XmlDocument {
  const text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  const top: XmlNode[] = [];
  const stack: XmlElement[] = [];
  const add = (node: XmlNode) => {
    const parent = stack.at(-1);
    if (parent) parent.children.push(node);
    else top.push(node);
  };
  let i = 0;
  while (i < text.length) {
    const lt = text.indexOf("<", i);
    const end = lt < 0 ? text.length : lt;
    if (end > i) {
      const chunk = text.slice(i, end);
      if (stack.length) add({ type: "text", text: decodeEntities(chunk) });
      else if (chunk.trim()) fail("text outside the root element");
      else top.push({ type: "raw", raw: chunk });
    }
    if (lt < 0) break;
    if (text.startsWith("<!--", lt)) {
      const close = text.indexOf("-->", lt + 4);
      if (close < 0) fail("unterminated comment");
      add({ type: "raw", raw: text.slice(lt, close + 3) });
      i = close + 3;
    } else if (text.startsWith("<![CDATA[", lt)) {
      const close = text.indexOf("]]>", lt + 9);
      if (close < 0) fail("unterminated CDATA section");
      if (!stack.length) fail("CDATA outside the root element");
      add({ type: "text", text: text.slice(lt + 9, close) });
      i = close + 3;
    } else if (text.startsWith("<?", lt)) {
      const close = text.indexOf("?>", lt + 2);
      if (close < 0) fail("unterminated processing instruction");
      add({ type: "raw", raw: text.slice(lt, close + 2) });
      i = close + 2;
    } else if (text.startsWith("<!", lt)) {
      // DOCTYPE (with an internal subset in brackets): kept, never interpreted.
      let depth = 0;
      let j = lt + 2;
      for (; j < text.length; j++) {
        const c = text[j];
        if (c === "[") depth++;
        else if (c === "]") depth--;
        else if (c === ">" && depth <= 0) break;
      }
      if (j >= text.length) fail("unterminated declaration");
      add({ type: "raw", raw: text.slice(lt, j + 1) });
      i = j + 1;
    } else if (text[lt + 1] === "/") {
      const close = text.indexOf(">", lt);
      if (close < 0) fail("unterminated end tag");
      const name = text.slice(lt + 2, close).trim();
      const open = stack.pop();
      if (!open || open.name !== name) fail(`unexpected </${name}>`);
      i = close + 1;
    } else {
      // A start tag; attribute values may contain ">", so find the end outside quotes.
      let j = lt + 1;
      let quote = "";
      for (; j < text.length; j++) {
        const c = text[j];
        if (quote) {
          if (c === quote) quote = "";
        } else if (c === '"' || c === "'") quote = c;
        else if (c === ">") break;
      }
      if (j >= text.length) fail("unterminated start tag");
      const selfClosing = text[j - 1] === "/";
      const inner = text.slice(lt + 1, selfClosing ? j - 1 : j);
      const nameMatch = NAME_END.exec(inner);
      const name = nameMatch ? inner.slice(0, nameMatch.index) : inner;
      if (!name) fail("empty tag name");
      const attrs: [string, string][] = [];
      for (const match of inner.slice(name.length).matchAll(ATTRIBUTE)) {
        attrs.push([match[1], decodeEntities(match[2] ?? match[3] ?? "")]);
      }
      const element: XmlElement = { type: "element", name, attrs, children: [] };
      if (!stack.length && top.some((node) => node.type === "element")) fail("more than one root element");
      add(element);
      if (!selfClosing) stack.push(element);
      i = j + 1;
    }
  }
  if (stack.length) fail(`<${stack.at(-1)!.name}> is not closed`);
  const rootIndex = top.findIndex((node) => node.type === "element");
  if (rootIndex < 0) fail("no root element");
  return { before: top.slice(0, rootIndex), root: top[rootIndex] as XmlElement, after: top.slice(rootIndex + 1) };
}

function writeNode(node: XmlNode, out: string[]) {
  if (node.type === "text") {
    out.push(escapeText(node.text));
    return;
  }
  if (node.type === "raw") {
    out.push(node.raw);
    return;
  }
  out.push("<", node.name);
  for (const [name, value] of node.attrs) out.push(" ", name, '="', escapeAttr(value), '"');
  if (!node.children.length) {
    out.push("/>");
    return;
  }
  out.push(">");
  for (const child of node.children) writeNode(child, out);
  out.push("</", node.name, ">");
}

export function serializeXml(doc: XmlDocument): string {
  const out: string[] = [];
  for (const node of doc.before) writeNode(node, out);
  writeNode(doc.root, out);
  for (const node of doc.after) writeNode(node, out);
  return out.join("");
}

export function serializeElement(element: XmlElement): string {
  const out: string[] = [];
  writeNode(element, out);
  return out.join("");
}

// --- building and querying ------------------------------------------------------

export function el(name: string, attrs: Record<string, string | number | undefined> = {}, children: (XmlNode | string)[] = []): XmlElement {
  return {
    type: "element",
    name,
    attrs: Object.entries(attrs).filter((entry): entry is [string, string | number] => entry[1] !== undefined).map(([key, value]) => [key, String(value)]),
    children: children.map((child) => (typeof child === "string" ? { type: "text", text: child } : child)),
  };
}

export function attr(element: XmlElement, name: string): string | undefined {
  return element.attrs.find(([key]) => key === name)?.[1];
}

export function setAttr(element: XmlElement, name: string, value: string | undefined) {
  const index = element.attrs.findIndex(([key]) => key === name);
  if (value === undefined) {
    if (index >= 0) element.attrs.splice(index, 1);
  } else if (index >= 0) element.attrs[index] = [name, value];
  else element.attrs.push([name, value]);
}

export function isElement(node: XmlNode | undefined, name?: string): node is XmlElement {
  return node?.type === "element" && (name === undefined || node.name === name);
}

export function childElements(element: XmlElement, name?: string): XmlElement[] {
  return element.children.filter((child): child is XmlElement => isElement(child, name));
}

export function firstChild(element: XmlElement, name: string): XmlElement | undefined {
  return element.children.find((child): child is XmlElement => isElement(child, name));
}

/** Elements named `name` below `element` in document order; `skip` stops the descent into an element (and excludes it). */
export function descendants(element: XmlElement, name: string, skip?: (element: XmlElement) => boolean): XmlElement[] {
  const found: XmlElement[] = [];
  const stack: XmlElement[] = [element];
  // Iterative pre-order walk (documents can nest deeply).
  while (stack.length) {
    const current = stack.pop()!;
    if (current !== element && current.name === name) found.push(current);
    for (let index = current.children.length - 1; index >= 0; index--) {
      const child = current.children[index];
      if (child.type === "element" && !(skip?.(child) ?? false)) stack.push(child);
    }
  }
  return found;
}

/** The concatenated text of an element's text nodes, all the way down. */
export function textContent(element: XmlElement): string {
  let text = "";
  const walk = (node: XmlNode) => {
    if (node.type === "text") text += node.text;
    else if (node.type === "element") node.children.forEach(walk);
  };
  walk(element);
  return text;
}

/** Each element's parent, for removing and inserting next to an element found by a search. */
export function parentMap(root: XmlElement): Map<XmlElement, XmlElement> {
  const parents = new Map<XmlElement, XmlElement>();
  const stack = [root];
  while (stack.length) {
    const current = stack.pop()!;
    for (const child of current.children) {
      if (child.type === "element") {
        parents.set(child, current);
        stack.push(child);
      }
    }
  }
  return parents;
}

export function removeNode(parent: XmlElement, node: XmlNode) {
  const index = parent.children.indexOf(node);
  if (index >= 0) parent.children.splice(index, 1);
}

export function insertAfter(parent: XmlElement, reference: XmlNode, ...nodes: XmlNode[]) {
  const index = parent.children.indexOf(reference);
  parent.children.splice(index < 0 ? parent.children.length : index + 1, 0, ...nodes);
}

export function insertBefore(parent: XmlElement, reference: XmlNode, ...nodes: XmlNode[]) {
  const index = parent.children.indexOf(reference);
  parent.children.splice(index < 0 ? 0 : index, 0, ...nodes);
}

export function clone<T extends XmlNode>(node: T): T {
  if (node.type === "element") {
    return { type: "element", name: node.name, attrs: node.attrs.map(([key, value]) => [key, value]), children: node.children.map(clone) } as T;
  }
  return { ...node };
}

export const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
