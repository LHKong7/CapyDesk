/**
 * PowerPoint presentations (.pptx): the slides' text (and speaker notes)
 * for agents and the file panel, and text edits through the paragraph
 * engine Word uses.
 */
import { applyTextEdits, type Change, type TextEdit, type View, type ViewOptions } from "./docx";
import { OfficePackage, prefixFor } from "./package";
import { drawingDialect, paragraphOf, type Dialect, type Paragraph } from "./paragraphs";
import { attr, childElements, descendants, firstChild, parentMap, type XmlElement } from "./xml";

interface Slide {
  part: string;
  notes?: string;
}

class Presentation {
  readonly pkg: OfficePackage;
  readonly main: string;
  readonly a: string;
  readonly p: string;
  readonly dialect: Dialect;
  readonly slides: Slide[];

  constructor(buffer: Buffer) {
    this.pkg = OfficePackage.open(buffer);
    const main = this.pkg.mainPart();
    if (!main || !this.pkg.has(main)) throw new Error("Not a PowerPoint presentation (no main part).");
    this.main = main;
    const root = this.pkg.xml(main).root;
    if (!/(^|:)presentation$/.test(root.name)) throw new Error("Not a PowerPoint presentation.");
    this.p = prefixFor(root, "presentationml", "p:");
    this.a = prefixFor(root, "drawingml", "a:");
    this.dialect = drawingDialect(this.a);
    const rels = new Map(this.pkg.rels(main).map((rel) => [rel.id, rel]));
    const list = firstChild(root, `${this.p}sldIdLst`);
    this.slides = (list ? childElements(list, `${this.p}sldId`) : []).flatMap((item) => {
      const id = item.attrs.find(([name]) => name.endsWith(":id"))?.[1];
      const rel = id ? rels.get(id) : undefined;
      if (!rel || rel.external) return [];
      const part = OfficePackage.resolve(main, rel.target);
      if (!this.pkg.has(part)) return [];
      const notes = this.pkg.related(part, "notesSlide").find((candidate) => this.pkg.has(candidate));
      return [{ part, notes }];
    });
  }

  /** A slide's paragraphs in shape order, with "title" for the title placeholder's. */
  slideParagraphs(part: string, where: string): (Paragraph & { title: boolean })[] {
    const { a, p } = this;
    const root = this.pkg.xml(part).root;
    const parents = parentMap(root);
    const out: (Paragraph & { title: boolean })[] = [];
    for (const element of descendants(root, `${a}p`, (item) => item.name === "mc:Fallback")) {
      const parent = parents.get(element);
      if (!parent) continue;
      let shape: XmlElement | undefined = parent;
      while (shape && shape.name !== `${p}sp` && shape.name !== `${p}graphicFrame`) shape = parents.get(shape);
      const placeholder = shape && descendants(shape, `${p}ph`)[0];
      const type = placeholder ? attr(placeholder, "type") : undefined;
      out.push({ ...paragraphOf(this.dialect, element, parent, where), title: type === "title" || type === "ctrTitle" });
    }
    return out;
  }

  /** Notes text without the slide image and number placeholders. */
  notesText(part: string): string {
    const { a, p } = this;
    const root = this.pkg.xml(part).root;
    const texts: string[] = [];
    for (const shape of descendants(root, `${p}sp`)) {
      const placeholder = descendants(shape, `${p}ph`)[0];
      const type = placeholder ? attr(placeholder, "type") : undefined;
      if (type && type !== "body") continue;
      for (const paragraph of descendants(shape, `${a}p`)) {
        const text = paragraphOf(this.dialect, paragraph, shape, "").text;
        if (text.trim()) texts.push(text);
      }
    }
    return texts.join("\n");
  }

  paragraphs(): Paragraph[] {
    const out: Paragraph[] = [];
    this.slides.forEach((slide, index) => {
      out.push(...this.slideParagraphs(slide.part, `slide ${index + 1}`));
      if (slide.notes) out.push(...this.slideParagraphs(slide.notes, `notes of slide ${index + 1}`));
    });
    return out;
  }

  touchAll() {
    for (const slide of this.slides) {
      this.pkg.touch(slide.part);
      if (slide.notes) this.pkg.touch(slide.notes);
    }
  }
}

/** The slides' text for an agent: numbered slides, paragraphs, the title marked. */
export function pptxView(buffer: Buffer, options: ViewOptions = {}): View {
  const deck = new Presentation(buffer);
  const offset = Math.max(1, options.offset ?? 1);
  const end = Math.min(deck.slides.length, offset - 1 + (options.limit ?? deck.slides.length));
  const lines = [`PowerPoint presentation: ${deck.slides.length} slides.`, ""];
  for (let index = offset - 1; index < end; index++) {
    const slide = deck.slides[index];
    lines.push(`## Slide ${index + 1}`);
    for (const paragraph of deck.slideParagraphs(slide.part, "")) {
      if (!paragraph.text.trim()) continue;
      lines.push(`${paragraph.title ? "(title) " : ""}${paragraph.text.replace(/\n/g, "\n    ")}`);
    }
    const notes = slide.notes ? deck.notesText(slide.notes) : "";
    if (notes) lines.push(`Notes: ${notes.replace(/\n/g, "\n    ")}`);
    lines.push("");
  }
  return {
    text: lines.join("\n").trimEnd(),
    more: end < deck.slides.length ? `Slides ${offset}–${end} of ${deck.slides.length} shown. Continue with offset: ${end + 1}.` : undefined,
  };
}

/** The slides as Markdown for the file panel. */
export function pptxMarkdown(buffer: Buffer): string {
  const deck = new Presentation(buffer);
  const escape = (text: string) => text.replace(/([\\`*_[\]<>#|~])/g, "\\$1");
  return deck.slides.map((slide, index) => {
    const paragraphs = deck.slideParagraphs(slide.part, "").filter((paragraph) => paragraph.text.trim());
    const title = paragraphs.find((paragraph) => paragraph.title);
    const lines = [`## ${index + 1}. ${title ? escape(title.text.replace(/\s+/g, " ")) : "（无标题）"}`];
    for (const paragraph of paragraphs) if (paragraph !== title) lines.push(`- ${escape(paragraph.text).replace(/\n/g, "  \n  ")}`);
    const notes = slide.notes ? deck.notesText(slide.notes) : "";
    if (notes) lines.push("", `> 备注：${escape(notes).replace(/\n/g, "  \n> ")}`);
    return lines.join("\n");
  }).join("\n\n---\n\n");
}

export function editPptx(buffer: Buffer, edits: TextEdit[]): { buffer: Buffer; changes: Change[] } {
  const deck = new Presentation(buffer);
  for (const edit of edits) {
    if (edit.style) throw new Error("`style` only applies to Word documents; new PowerPoint paragraphs take the formatting of the paragraph they are inserted next to.");
  }
  const changes = applyTextEdits(() => deck.paragraphs(), deck.dialect, edits);
  deck.touchAll();
  return { buffer: deck.pkg.save(), changes };
}
