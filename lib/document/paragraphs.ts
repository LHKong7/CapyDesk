/**
 * Text in Word and PowerPoint paragraphs, which both split a paragraph's
 * text into runs of equal formatting (w:r / a:r). A paragraph is read as a
 * list of atoms (a piece of text, a tab, a line break) so text can be found
 * across run boundaries and replaced while the formatting stays: new text
 * takes the formatting of the first character it replaces.
 */
import { clone, el, firstChild, removeNode, textContent, xmlSafe, type XmlElement, type XmlNode } from "./xml";

export interface Atom {
  /** The element holding the text: w:t, w:tab, w:br, … or a:t, a:br. */
  node: XmlElement;
  /** Where `node` sits: a run, or (a:br) the paragraph itself. */
  parent: XmlElement;
  /** The run's own parent (the paragraph, or a hyperlink, insertion, … in Word), for removing a run left empty. */
  runParent?: XmlElement;
  text: string;
  /** A text element (part of it can change); otherwise one character standing for an element. */
  editable: boolean;
}

export interface Paragraph {
  element: XmlElement;
  /** Where the paragraph is (a body, table cell, text box, shape's text body), for inserting next to it. */
  parent: XmlElement;
  atoms: Atom[];
  text: string;
  /** What the views and errors call the paragraph's place ("slide 3", "header"). */
  where: string;
}

/** How one format writes paragraphs. */
export interface Dialect {
  atoms(paragraph: XmlElement): Atom[];
  /** Replace characters [start, end) of a paragraph's text with `text` (which may contain "\n" and "\t"). */
  splice(paragraph: Paragraph, start: number, end: number, text: string): void;
  /** A new paragraph formatted like `anchor` (or with `style`, in Word) holding `text`. */
  newParagraph(anchor: XmlElement, text: string, style?: string): XmlElement;
  /** Remove a paragraph's content but keep its formatting (a cell or text box needs one paragraph). */
  clear(paragraph: XmlElement): void;
  /** Whether a paragraph may not be removed from its parent (only one left, ends a section). */
  mustKeep(paragraph: XmlElement, parent: XmlElement): boolean;
}

export function paragraphOf(dialect: Dialect, element: XmlElement, parent: XmlElement, where: string): Paragraph {
  const atoms = dialect.atoms(element);
  return { element, parent, atoms, text: atoms.map((atom) => atom.text).join(""), where };
}

function setText(node: XmlElement, text: string) {
  node.children = text ? [{ type: "text", text: xmlSafe(text) }] : [];
}

/** The atoms covering [start, end), with the offsets inside the first and the last. */
function locate(atoms: Atom[], start: number, end: number) {
  let position = 0;
  let first = -1;
  let last = -1;
  let startIn = 0;
  let endIn = 0;
  for (let index = 0; index < atoms.length; index++) {
    const length = atoms[index].text.length;
    if (first < 0 && start < position + length) {
      first = index;
      startIn = start - position;
    }
    if (first >= 0 && end <= position + length) {
      last = index;
      endIn = end - position;
      break;
    }
    position += length;
  }
  if (first < 0 || last < 0) throw new Error("The text to change is not in the paragraph.");
  return { first, last, startIn, endIn };
}

/** Whether a run has nothing left but its formatting. */
function isEmptyRun(run: XmlElement, properties: string): boolean {
  return !run.children.some((child) => child.type === "element" && child.name !== properties);
}

/**
 * Remove what the range covers after its first atom: atoms in between
 * entirely, the last one up to `endIn`. Runs left empty go too.
 */
function trimRest(atoms: Atom[], first: number, last: number, endIn: number, properties: string) {
  const touched = new Set<Atom>();
  for (let index = first + 1; index <= last; index++) {
    const atom = atoms[index];
    if (index === last && atom.editable && endIn < atom.text.length) {
      setText(atom.node, atom.text.slice(endIn));
      continue;
    }
    removeNode(atom.parent, atom.node);
    touched.add(atom);
  }
  for (const atom of touched) {
    if (atom.runParent && isEmptyRun(atom.parent, properties)) removeNode(atom.runParent, atom.parent);
  }
}

// --- Word ------------------------------------------------------------------------

/** Elements inside a Word paragraph whose runs are part of its text. */
const WORD_CONTAINERS = ["hyperlink", "ins", "moveTo", "smartTag", "fldSimple", "customXml", "sdt", "sdtContent", "dir", "bdo"];

export function wordDialect(w: string, styleId: (name: string) => string): Dialect {
  const containers = new Set(WORD_CONTAINERS.map((name) => `${w}${name}`));
  const textNodes = (text: string): XmlElement[] =>
    text.split(/(\t|\n)/).filter(Boolean).map((part) =>
      part === "\t" ? el(`${w}tab`) : part === "\n" ? el(`${w}br`) : el(`${w}t`, { "xml:space": "preserve" }, [xmlSafe(part)]));
  const runOf = (properties: XmlElement | undefined, text: string) =>
    el(`${w}r`, {}, [...(properties ? [clone(properties)] : []), ...textNodes(text)]);

  const dialect: Dialect = {
    atoms(paragraph) {
      const atoms: Atom[] = [];
      const visit = (container: XmlElement) => {
        for (const child of container.children) {
          if (child.type !== "element") continue;
          if (child.name === `${w}r`) {
            for (const part of child.children) {
              if (part.type !== "element") continue;
              const atom = (text: string, editable: boolean) => atoms.push({ node: part, parent: child, runParent: container, text, editable });
              if (part.name === `${w}t`) atom(textContent(part), true);
              else if (part.name === `${w}tab` || part.name === `${w}ptab`) atom("\t", false);
              else if (part.name === `${w}br` || part.name === `${w}cr`) atom("\n", false);
              else if (part.name === `${w}noBreakHyphen`) atom("-", false);
            }
          } else if (containers.has(child.name)) {
            visit(child);
          }
        }
      };
      visit(paragraph);
      return atoms;
    },

    splice(paragraph, start, end, text) {
      const { atoms } = paragraph;
      if (!atoms.length) {
        // An empty paragraph: a new run after the paragraph's properties.
        const run = runOf(undefined, text);
        paragraph.element.children.push(run);
        return;
      }
      if (start === end) {
        // Pure insertion at `start`: into the atom before it (its formatting), or the first.
        const { first, startIn } = start === 0 ? { first: 0, startIn: 0 } : locate(atoms, start - 1, start);
        const atom = atoms[first];
        const at = start === 0 ? 0 : startIn + 1;
        if (atom.editable) {
          const nodes = textNodes(atom.text.slice(0, at) + text + atom.text.slice(at));
          atom.parent.children.splice(atom.parent.children.indexOf(atom.node), 1, ...nodes);
        } else {
          const index = atom.parent.children.indexOf(atom.node);
          atom.parent.children.splice(at === 0 ? index : index + 1, 0, ...textNodes(text));
        }
        return;
      }
      const { first, last, startIn, endIn } = locate(atoms, start, end);
      const atom = atoms[first];
      const prefix = atom.editable ? atom.text.slice(0, startIn) : "";
      const suffix = first === last && atom.editable ? atom.text.slice(endIn) : "";
      const nodes = textNodes(prefix + text + suffix);
      trimRest(atoms, first, last, endIn, `${w}rPr`);
      atom.parent.children.splice(atom.parent.children.indexOf(atom.node), 1, ...nodes);
      if (!nodes.length && atom.runParent && isEmptyRun(atom.parent, `${w}rPr`)) removeNode(atom.runParent, atom.parent);
    },

    newParagraph(anchor, text, style) {
      const anchorProperties = firstChild(anchor, `${w}pPr`);
      const properties = anchorProperties ? clone(anchorProperties) : el(`${w}pPr`);
      // A copied section break would start a new section.
      properties.children = properties.children.filter((child) => !(child.type === "element" && child.name === `${w}sectPr`));
      let runProperties: XmlElement | undefined;
      if (style) {
        const id = styleId(style);
        properties.children = properties.children.filter((child) => !(child.type === "element" && (child.name === `${w}pStyle` || child.name === `${w}numPr`)));
        properties.children.unshift(el(`${w}pStyle`, { [`${w}val`]: id }));
      } else {
        const firstRun = dialect.atoms(anchor)[0]?.parent;
        runProperties = firstRun?.name === `${w}r` ? firstChild(firstRun, `${w}rPr`) : undefined;
      }
      return el(`${w}p`, {}, [...(properties.children.length ? [properties] : []), ...(text ? [runOf(runProperties, text)] : [])]);
    },

    clear(paragraph) {
      paragraph.children = paragraph.children.filter((child) => child.type === "element" && child.name === `${w}pPr`);
    },

    mustKeep(paragraph, parent) {
      const properties = firstChild(paragraph, `${w}pPr`);
      if (properties && firstChild(properties, `${w}sectPr`)) return true;
      const blocks = parent.children.filter((child): child is XmlElement => child.type === "element" && (child.name === `${w}p` || child.name === `${w}tbl`));
      if (blocks.filter((child) => child.name === `${w}p`).length <= 1) return true;
      // Word needs a paragraph (not a table) last in a body or cell.
      return blocks.at(-1) === paragraph && blocks.at(-2)?.name === `${w}tbl`;
    },
  };
  return dialect;
}

// --- PowerPoint (DrawingML) -----------------------------------------------------

export function drawingDialect(a: string): Dialect {
  const textOf = (properties: XmlElement | undefined, text: string) =>
    el(`${a}r`, {}, [...(properties ? [{ ...clone(properties), name: `${a}rPr` }] : []), el(`${a}t`, {}, [xmlSafe(text)])]);
  const breakOf = (properties: XmlElement | undefined) => el(`${a}br`, {}, properties ? [{ ...clone(properties), name: `${a}rPr` }] : []);
  /** Runs and breaks for text with "\n" in it. */
  const pieces = (properties: XmlElement | undefined, text: string): XmlElement[] => {
    const nodes: XmlElement[] = [];
    text.split("\n").forEach((line, index) => {
      if (index > 0) nodes.push(breakOf(properties));
      if (line) nodes.push(textOf(properties, line));
    });
    return nodes;
  };
  /** Before a:endParaRPr (which must come last). */
  const append = (paragraph: XmlElement, nodes: XmlNode[]) => {
    const end = paragraph.children.findIndex((child) => child.type === "element" && child.name === `${a}endParaRPr`);
    paragraph.children.splice(end < 0 ? paragraph.children.length : end, 0, ...nodes);
  };

  const dialect: Dialect = {
    atoms(paragraph) {
      const atoms: Atom[] = [];
      for (const child of paragraph.children) {
        if (child.type !== "element") continue;
        if (child.name === `${a}r` || child.name === `${a}fld`) {
          const text = firstChild(child, `${a}t`);
          if (text) atoms.push({ node: text, parent: child, runParent: paragraph, text: textContent(text), editable: true });
        } else if (child.name === `${a}br`) {
          atoms.push({ node: child, parent: paragraph, text: "\n", editable: false });
        }
      }
      return atoms;
    },

    splice(paragraph, start, end, text) {
      const { atoms, element } = paragraph;
      const propertiesOf = (atom: Atom) => firstChild(atom.editable ? atom.parent : atom.node, `${a}rPr`);
      if (!atoms.length) {
        append(element, pieces(firstChild(element, `${a}endParaRPr`), text));
        return;
      }
      let first: number;
      let last: number;
      let startIn: number;
      let endIn: number;
      if (start === end) {
        // Pure insertion: a zero-length range inside the atom before it (or the first).
        if (start === 0) ({ first, last, startIn, endIn } = { first: 0, last: 0, startIn: 0, endIn: 0 });
        else {
          ({ first, startIn } = locate(atoms, start - 1, start));
          startIn += 1;
          last = first;
          endIn = startIn;
        }
      } else {
        ({ first, last, startIn, endIn } = locate(atoms, start, end));
      }
      const atom = atoms[first];
      const properties = propertiesOf(atom);
      const prefix = atom.editable ? atom.text.slice(0, startIn) : "";
      const suffix = atom.editable && first === last ? atom.text.slice(endIn) : "";
      // A break the insertion lands after (or before, at 0) stays.
      const keepBreak = !atom.editable && start === end;
      const nodes = pieces(properties, keepBreak ? text : prefix + text + suffix);
      if (start !== end) trimRest(atoms, first, last, endIn, `${a}rPr`);
      const container = atom.editable ? atom.parent : atom.node;
      const index = element.children.indexOf(container);
      if (keepBreak) element.children.splice(startIn === 0 ? index : index + 1, 0, ...nodes);
      else element.children.splice(index, 1, ...nodes);
    },

    newParagraph(anchor, text) {
      const properties = firstChild(anchor, `${a}pPr`);
      const firstRun = dialect.atoms(anchor).find((atom) => atom.editable)?.parent;
      const end = firstChild(anchor, `${a}endParaRPr`);
      const runProperties = (firstRun && firstChild(firstRun, `${a}rPr`)) ?? end;
      return el(`${a}p`, {}, [
        ...(properties ? [clone(properties)] : []),
        ...pieces(runProperties, text),
        ...(end ? [clone(end)] : []),
      ]);
    },

    clear(paragraph) {
      paragraph.children = paragraph.children.filter((child) => child.type === "element" && (child.name === `${a}pPr` || child.name === `${a}endParaRPr`));
    },

    mustKeep(_paragraph, parent) {
      return parent.children.filter((child) => child.type === "element" && child.name === `${a}p`).length <= 1;
    },
  };
  return dialect;
}

// --- finding text -----------------------------------------------------------------

/** One-to-one substitutions tried when the exact text isn't found (typographic quotes, spaces, dashes). */
const LOOSE: Record<string, string> = {
  "\u2018": "'", "\u2019": "'", "\u201a": "'", "\u201b": "'", "\u2032": "'",
  "\u201c": '"', "\u201d": '"', "\u201e": '"', "\u201f": '"', "\u2033": '"',
  "\u00a0": " ", "\u2002": " ", "\u2003": " ", "\u2009": " ", "\u202f": " ", "\u3000": " ",
  "\u2010": "-", "\u2011": "-", "\u2012": "-", "\u2013": "-", "\u2014": "-", "\u2212": "-",
};

function loose(text: string): string {
  let out = "";
  for (const char of text) out += char.length === 1 ? LOOSE[char] ?? char : char;
  return out;
}

export interface Match {
  paragraph: Paragraph;
  start: number;
  end: number;
}

function occurrences(haystack: string, needle: string): number[] {
  const found: number[] = [];
  let from = 0;
  for (;;) {
    const index = haystack.indexOf(needle, from);
    if (index < 0) return found;
    found.push(index);
    from = index + needle.length;
  }
}

/** Where `find` occurs, paragraph by paragraph; with no exact match, ignoring quote, space and dash variants. */
export function findText(paragraphs: Paragraph[], find: string): Match[] {
  const collect = (map: (text: string) => string) => {
    const matches: Match[] = [];
    const needle = map(find);
    for (const paragraph of paragraphs) {
      for (const start of occurrences(map(paragraph.text), needle)) matches.push({ paragraph, start, end: start + find.length });
    }
    return matches;
  };
  const exact = collect((text) => text);
  return exact.length ? exact : collect(loose);
}

/** Paragraphs whose text contains `find` (for inserting next to or deleting them). */
export function findParagraphs(paragraphs: Paragraph[], find: string): Paragraph[] {
  const exact = paragraphs.filter((paragraph) => paragraph.text.includes(find));
  if (exact.length) return exact;
  const needle = loose(find);
  return paragraphs.filter((paragraph) => loose(paragraph.text).includes(needle));
}

/** A short excerpt of a paragraph for messages. */
export function excerpt(text: string, max = 60): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
