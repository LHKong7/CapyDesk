/**
 * Office documents (lib/document/) and CapySpark's document tools
 * (capyspark/modules/documents.ts): the XML and ZIP layers keep what they
 * don't touch; Word and PowerPoint text edits work across runs and keep the
 * formatting; Excel edits keep styles, expand shared formulas and ask for a
 * recalculation; new documents read back; the tools write files whole and
 * turn read/write on documents to the document tools.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { createDocumentTools, documentsModule } from "../capyspark/modules/documents";
import type { ModuleContext } from "../capyspark/modules/types";
import { DEFAULT_IMAGE_LIMITS, type ToolContext, type ToolDef, type ToolResult } from "../capyspark/tools/types";
import { readZip, writeZip } from "../lib/agent/zip";
import { createDocx, createXlsx, documentFormat, documentMarkdown, documentView, editDocument, editXlsx } from "../lib/document/index";
import { parseInline, parseMarkdown } from "../lib/document/markdown";
import { OfficePackage } from "../lib/document/package";
import { interpretInput, shiftFormula } from "../lib/document/xlsx";
import { parseXml, serializeXml } from "../lib/document/xml";
import { checkFileTool, type BoundaryRules } from "../lib/workspace/boundary";

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const RELS = 'xmlns="http://schemas.openxmlformats.org/package/2006/relationships"';
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n';

function zip(parts: Record<string, string | Buffer>): Buffer {
  return writeZip(Object.entries(parts).map(([name, data]) => ({ path: name, data: Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8") })));
}

function part(buffer: Buffer, name: string): string {
  const entry = readZip(buffer, { maxEntries: 100, maxBytes: 10 * 1024 * 1024 }).find((item) => item.path === name);
  assert.ok(entry, `${name} is in the package`);
  return entry.data.toString("utf8");
}

/** A Word document the way Word writes one: localized style ids, runs split mid-word, a header, an image part. */
function wordFixture(): Buffer {
  const body = [
    '<w:p><w:pPr><w:pStyle w:val="1"/></w:pPr><w:r><w:t>年度报告</w:t></w:r></w:p>',
    '<w:p w14:paraId="1A2B3C4D" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"><w:r><w:t xml:space="preserve">Hello </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>wor</w:t></w:r><w:proofErr w:type="spellStart"/><w:r><w:t>ld</w:t></w:r><w:r><w:t>!</w:t></w:r></w:p>',
    '<w:p><w:r><w:t>Tab</w:t><w:tab/><w:t xml:space="preserve">here </w:t></w:r><w:hyperlink r:id="rId9"><w:r><w:rPr><w:rStyle w:val="Hyperlink"/></w:rPr><w:t>a link</w:t></w:r></w:hyperlink></w:p>',
    '<w:tbl><w:tblPr/><w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>项目</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>金额</w:t></w:r></w:p></w:tc></w:tr>',
    '<w:tr><w:tc><w:p><w:r><w:t>房租</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>3000</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
    '<w:p><w:r><w:t>Repeat me</w:t></w:r></w:p><w:p><w:r><w:t>Repeat me</w:t></w:r></w:p>',
    '<w:p><w:pPr><w:sectPr/></w:pPr><w:r><w:t>Section end</w:t></w:r></w:p>',
    '<w:p><w:r><w:t>Last “quoted” line</w:t></w:r></w:p>',
    '<w:sectPr><w:headerReference w:type="default" r:id="rId3"/></w:sectPr>',
  ].join("");
  return zip({
    "[Content_Types].xml": `${DECL}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    "_rels/.rels": `${DECL}<Relationships ${RELS}><Relationship Id="rId1" Type="${REL}/officeDocument" Target="word/document.xml"/></Relationships>`,
    "word/document.xml": `${DECL}<w:document ${W}><w:body>${body}</w:body></w:document>`,
    "word/_rels/document.xml.rels": `${DECL}<Relationships ${RELS}><Relationship Id="rId1" Type="${REL}/styles" Target="styles.xml"/><Relationship Id="rId3" Type="${REL}/header" Target="header1.xml"/><Relationship Id="rId4" Type="${REL}/image" Target="media/image1.png"/><Relationship Id="rId9" Type="${REL}/hyperlink" Target="https://example.com" TargetMode="External"/></Relationships>`,
    "word/styles.xml": `${DECL}<w:styles ${W}><w:style w:type="paragraph" w:default="1" w:styleId="a"><w:name w:val="Normal"/></w:style><w:style w:type="paragraph" w:styleId="1"><w:name w:val="heading 1"/><w:basedOn w:val="a"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style></w:styles>`,
    "word/header1.xml": `${DECL}<w:hdr ${W}><w:p><w:r><w:t>ACME 公司</w:t></w:r></w:p></w:hdr>`,
    "word/media/image1.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 255]),
  });
}

function presentationFixture(): Buffer {
  const P = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
  const shape = (placeholder: string, paragraphs: string) =>
    `<p:sp><p:nvSpPr><p:cNvPr id="2" name="x"/><p:cNvSpPr/><p:nvPr>${placeholder}</p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/>${paragraphs}</p:txBody></p:sp>`;
  const slide = (content: string) => `${DECL}<p:sld ${P}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${content}</p:spTree></p:cSld></p:sld>`;
  return zip({
    "[Content_Types].xml": `${DECL}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>`,
    "_rels/.rels": `${DECL}<Relationships ${RELS}><Relationship Id="rId1" Type="${REL}/officeDocument" Target="ppt/presentation.xml"/></Relationships>`,
    "ppt/presentation.xml": `${DECL}<p:presentation ${P}><p:sldIdLst><p:sldId id="257" r:id="rId3"/><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>`,
    "ppt/_rels/presentation.xml.rels": `${DECL}<Relationships ${RELS}><Relationship Id="rId2" Type="${REL}/slide" Target="slides/slide1.xml"/><Relationship Id="rId3" Type="${REL}/slide" Target="slides/slide2.xml"/></Relationships>`,
    // Listed second in the presentation: slide 2 of the deck.
    "ppt/slides/slide1.xml": slide(shape('<p:ph type="title"/>', '<a:p><a:r><a:rPr lang="zh-CN"/><a:t>第二页</a:t></a:r></a:p>')),
    "ppt/slides/slide2.xml": slide(
      shape('<p:ph type="ctrTitle"/>', '<a:p><a:r><a:rPr lang="en-US" b="1"/><a:t>Quarterly </a:t></a:r><a:r><a:rPr lang="en-US" i="1"/><a:t>Review</a:t></a:r><a:endParaRPr lang="en-US"/></a:p>')
      + shape('<p:ph idx="1"/>', '<a:p><a:pPr lvl="1"/><a:r><a:rPr sz="2000"/><a:t>Line one</a:t></a:r><a:br><a:rPr sz="2000"/></a:br><a:r><a:rPr sz="2000"/><a:t>line two</a:t></a:r></a:p>'),
    ),
    "ppt/slides/_rels/slide2.xml.rels": `${DECL}<Relationships ${RELS}><Relationship Id="rId1" Type="${REL}/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>`,
    "ppt/notesSlides/notesSlide1.xml": `${DECL}<p:notes ${P}><p:cSld><p:spTree>${shape('<p:ph type="body" idx="1"/>', "<a:p><a:r><a:t>Say hello first</a:t></a:r></a:p>")}</p:spTree></p:cSld></p:notes>`,
  });
}

function workbookFixture(): Buffer {
  const S = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  return zip({
    "[Content_Types].xml": `${DECL}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/calcChain.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.calcChain+xml"/></Types>`,
    "_rels/.rels": `${DECL}<Relationships ${RELS}><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    "xl/workbook.xml": `${DECL}<workbook ${S}><workbookPr/><sheets><sheet name="数据" sheetId="1" r:id="rId1"/><sheet name="Hidden" sheetId="2" state="hidden" r:id="rId2"/></sheets><definedNames/></workbook>`,
    "xl/_rels/workbook.xml.rels": `${DECL}<Relationships ${RELS}><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL}/worksheet" Target="/xl/worksheets/sheet2.xml"/><Relationship Id="rId3" Type="${REL}/sharedStrings" Target="sharedStrings.xml"/><Relationship Id="rId4" Type="${REL}/styles" Target="styles.xml"/><Relationship Id="rId5" Type="${REL}/calcChain" Target="calcChain.xml"/></Relationships>`,
    "xl/sharedStrings.xml": `${DECL}<sst ${S}><si><t>名称</t></si><si><t>数量</t></si><si><r><t>苹</t></r><r><rPr><b/></rPr><t>果</t></r><rPh><t>ping</t></rPh></si><si><t>日期</t></si></sst>`,
    "xl/styles.xml": `${DECL}<styleSheet ${S}><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd;@"/></numFmts><cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="3" fontId="1"/></cellXfs></styleSheet>`,
    "xl/calcChain.xml": `${DECL}<calcChain ${S}><c r="C2" i="1"/></calcChain>`,
    "xl/worksheets/sheet1.xml": `${DECL}<worksheet ${S}><dimension ref="A1:D3"/><sheetData>`
      + '<row r="1" spans="1:4"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="D1" t="s"><v>3</v></c></row>'
      + '<row r="2" spans="1:4"><c r="A2" t="s"><v>2</v></c><c r="B2" s="2"><v>3</v></c><c r="C2"><f t="shared" ref="C2:C3" si="0">B2*2</f><v>6</v></c><c r="D2" s="1"><v>46082</v></c></row>'
      + '<row r="3" spans="1:4"><c r="A3" t="inlineStr"><is><t>梨</t></is></c><c r="B3" s="2"><v>4.0999999999999996</v></c><c r="C3"><f t="shared" si="0"/><v>8.2</v></c><c r="D3" s="1"><v>46083.5</v></c></row>'
      + "</sheetData></worksheet>",
    "xl/worksheets/sheet2.xml": `${DECL}<worksheet ${S}><sheetData/></worksheet>`,
  });
}

// --- XML and ZIP --------------------------------------------------------------------

test("XML: parsing and writing back keeps declarations, comments, entities and attribute order", () => {
  const source = `<?xml version="1.0" encoding="UTF-8"?>\n<!-- top --><a:root xmlns:a="urn:a" z="1" b='q"uote'><a:t xml:space="preserve"> x &amp; y &lt;z&gt; </a:t><!-- in --><e attr="a&gt;b"/><f>&#20013;&#x6587;</f></a:root>\n`;
  const doc = parseXml(source);
  assert.equal(doc.root.name, "a:root");
  assert.deepEqual(doc.root.attrs, [["xmlns:a", "urn:a"], ["z", "1"], ["b", 'q"uote']]);
  const again = serializeXml(doc);
  assert.equal(serializeXml(parseXml(again)), again, "stable after one round");
  assert.match(again, /<!-- top -->/);
  assert.match(again, /<a:t xml:space="preserve"> x &amp; y &lt;z&gt; <\/a:t>/);
  assert.match(again, /<f>中文<\/f>/);
  assert.throws(() => parseXml("<a><b></a>"), /Invalid XML/);
  assert.throws(() => parseXml("<a/><b/>"), /more than one root/);
});

test("ZIP: entries written are read back, stored or deflated, with UTF-8 names", () => {
  const entries = [
    { path: "word/document.xml", data: Buffer.from("<x>".repeat(1000)) },
    { path: "media/图片.bin", data: Buffer.from([1, 2, 3]) },
    { path: "empty.txt", data: Buffer.alloc(0) },
  ];
  const back = readZip(writeZip(entries));
  assert.deepEqual(back.map((entry) => entry.path), entries.map((entry) => entry.path));
  back.forEach((entry, index) => assert.ok(entry.data.equals(entries[index].data)));
});

test("formats are known by extension", () => {
  assert.equal(documentFormat("a/报告.DOCX"), "docx");
  assert.equal(documentFormat("x.xlsm"), "xlsx");
  assert.equal(documentFormat("deck.potx"), "pptx");
  assert.equal(documentFormat("scan.pdf"), "pdf");
  assert.equal(documentFormat("notes.md"), null);
  assert.equal(documentFormat("old.doc"), null);
});

// --- Word ----------------------------------------------------------------------------

test("Word: the view numbers blocks, names styles, shows tables and the header", () => {
  const view = documentView("docx", wordFixture());
  assert.match(view.text, /\[1 · heading 1\] 年度报告/);
  assert.match(view.text, /\[2\] Hello world!/);
  assert.match(view.text, /\[3\] Tab\there a link/);
  assert.match(view.text, /\[4\] Table, 2 rows × 2 columns:\n {4}\| 项目 \| 金额 \|\n {4}\| --- \| --- \|\n {4}\| 房租 \| 3000 \|/);
  assert.match(view.text, /\[header\] ACME 公司/);
  const paged = documentView("docx", wordFixture(), { offset: 2, limit: 2 });
  assert.doesNotMatch(paged.text, /年度报告/);
  assert.match(paged.text, /\[3\]/);
  assert.match(paged.more ?? "", /offset: 4/);
  assert.match(documentMarkdown("docx", wordFixture()), /^# 年度报告\n\nHello \*\*wor\*\*ld!/);
});

test("Word: a replacement across runs takes the first replaced character's formatting; other parts keep their bytes", () => {
  const before = wordFixture();
  const { buffer, changes } = editDocument("docx", before, [{ op: "replace", find: "world", text: "Earth" }]);
  assert.deepEqual(changes, [{ where: "body", before: "Hello world!", after: "Hello Earth!" }]);
  const xml = part(buffer, "word/document.xml");
  assert.match(xml, /<w:r><w:t xml:space="preserve">Hello <\/w:t><\/w:r><w:r><w:rPr><w:b\/><\/w:rPr><w:t xml:space="preserve">Earth<\/w:t><\/w:r><w:proofErr w:type="spellStart"\/><w:r><w:t>!<\/w:t><\/w:r>/);
  assert.match(xml, /w14:paraId="1A2B3C4D"/, "untouched attributes stay");
  assert.ok(readZip(buffer).find((entry) => entry.path === "word/media/image1.png")!.data.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 255])));
  assert.equal(part(buffer, "word/styles.xml"), part(before, "word/styles.xml"));
  assert.match(part(buffer, "word/_rels/document.xml.rels"), /TargetMode="External"/);
});

test("Word: tabs, line breaks, headers and typographic quotes", () => {
  const { buffer } = editDocument("docx", wordFixture(), [
    { op: "replace", find: "Tab\there", text: "One\ttwo\nthree" },
    { op: "replace", find: "ACME", text: "Capy" },
    { op: "replace", find: 'Last "quoted"', text: "最后" },
  ]);
  const xml = part(buffer, "word/document.xml");
  assert.match(xml, /<w:t xml:space="preserve">One<\/w:t><w:tab\/><w:t xml:space="preserve">two<\/w:t><w:br\/><w:t xml:space="preserve">three<\/w:t>/);
  assert.match(part(buffer, "word/header1.xml"), /Capy 公司/);
  assert.match(documentView("docx", buffer).text, /最后 line/);
});

test("Word: inserting paragraphs with the anchor's formatting or a style the document lacks", () => {
  const { buffer } = editDocument("docx", wordFixture(), [
    { op: "insert_after", find: "Hello world", text: "First new\nSecond new" },
    { op: "insert_before", find: "年度报告", text: "Overview", style: "标题 2" },
    { op: "insert_after", find: "年度报告", text: "Plain", style: "正文" },
  ]);
  const view = documentView("docx", buffer).text;
  assert.match(view, /\[1 · heading 2\] Overview\n\[2 · heading 1\] 年度报告\n\[3\] Plain\n\[4\] Hello world!\n\[5\] First new\n\[6\] Second new/);
  const styles = part(buffer, "word/styles.xml");
  assert.match(styles, /<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"\/><w:basedOn w:val="a"\/>/);
  assert.equal(styles.match(/w:styleId="Heading2"/g)?.length, 1);
  // New paragraphs copy the anchor's first run formatting (bold "Hello "? no: the first run is plain).
  assert.match(part(buffer, "word/document.xml"), /<w:p><w:r><w:t xml:space="preserve">First new<\/w:t><\/w:r><\/w:p>/);
  assert.throws(() => editDocument("docx", wordFixture(), [{ op: "insert_after", find: "Hello", text: "x", style: "No Such Style" }]), /Unknown paragraph style "No Such Style". Styles in this document: Normal, heading 1/);
});

test("Word: deleting paragraphs, but clearing ones a cell or section needs", () => {
  const { buffer } = editDocument("docx", wordFixture(), [
    { op: "delete", find: "Hello" },
    { op: "delete", find: "3000" },
    { op: "delete", find: "Section end" },
  ]);
  const xml = part(buffer, "word/document.xml");
  assert.doesNotMatch(xml, /Hello/);
  assert.match(xml, /<w:tc><w:p\/><\/w:tc>/, "the cell keeps an empty paragraph");
  assert.match(xml, /<w:p><w:pPr><w:sectPr\/><\/w:pPr><\/w:p>/, "the section break stays");
});

test("Word: table rows are added like the row they follow, or removed", () => {
  const added = editDocument("docx", wordFixture(), [{ op: "insert_row_after", find: "项目", cells: ["水电", "200"] }]);
  assert.match(documentView("docx", added.buffer).text, /\| 项目 \| 金额 \|\n {4}\| --- \| --- \|\n {4}\| 水电 \| 200 \|\n {4}\| 房租 \| 3000 \|/);
  const xml = part(added.buffer, "word/document.xml");
  assert.equal(xml.match(/<w:tblHeader\/>/g)?.length, 1, "the copy is not a header row");
  assert.match(xml, /<w:tc><w:p><w:r><w:rPr><w:b\/><\/w:rPr><w:t xml:space="preserve">水电<\/w:t><\/w:r><\/w:p><\/w:tc>/);
  const removed = editDocument("docx", wordFixture(), [{ op: "delete_row", find: "房租" }]);
  assert.match(documentView("docx", removed.buffer).text, /Table, 1 rows × 2 columns/);
  assert.throws(() => editDocument("docx", wordFixture(), [{ op: "insert_row_after", find: "项目", cells: ["a", "b", "c"] }]), /the row has 2 cells/);
});

test("Word: a find that is missing or ambiguous fails the whole edit with the edit's number", () => {
  assert.throws(() => editDocument("docx", wordFixture(), [{ op: "replace", find: "Repeat me", text: "x" }]),
    /Edit 1 \(replace "Repeat me"\): found 2 times .* set all: true/);
  assert.throws(() => editDocument("docx", wordFixture(), [{ op: "replace", find: "Hello", text: "Hi" }, { op: "delete", find: "nowhere" }]),
    /Edit 2 \(delete "nowhere"\): the text was not found/);
  const all = editDocument("docx", wordFixture(), [{ op: "replace", find: "Repeat me", text: "Done", all: true }]);
  assert.equal(all.changes.length, 2);
  assert.throws(() => editDocument("docx", wordFixture(), [{ op: "replace", find: "", text: "x" }]), /`find` is empty/);
});

test("Word: Markdown becomes headings, lists, tables, quotes and code, and reads back", () => {
  const markdown = [
    "# 年度报告", "", "这是**第一段**，有*斜体*、`代码`和[链接](https://example.com)。", "第二行。", "",
    "Setext", "------", "",
    "- 一", "- 二", "  - 二点一", "", "3. 三", "4. 四", "",
    "| 项目 | 金额 |", "| --- | ---: |", "| 房租 | 3000 |", "", "> 引用", "", "```", "code", "```", "", "\\pagebreak", "", "完",
  ].join("\n");
  const buffer = createDocx(markdown, new Date("2026-01-02T03:04:05Z"));
  const view = documentView("docx", buffer).text;
  assert.match(view, /\[1 · heading 1\] 年度报告\n\[2\] 这是第一段，有斜体、代码和链接。第二行。\n\[3 · heading 2\] Setext/);
  assert.match(view, /\[6 · List Paragraph · list item, level 2\] 二点一/);
  assert.match(view, /\| 房租 \| 3000 \|/);
  assert.match(view, /\[\d+ · Quote\] 引用/);
  assert.match(view, /\[\d+ · Code\] code/);
  const xml = part(buffer, "word/document.xml");
  assert.match(xml, /<w:hyperlink r:id="rId10" w:history="1">/);
  assert.match(xml, /<w:br w:type="page"\/>/);
  assert.match(xml, /<w:jc w:val="right"\/>/);
  const numbering = part(buffer, "word/numbering.xml");
  assert.match(numbering, /<w:abstractNum w:abstractNumId="2">.*?<w:start w:val="3"\/><w:numFmt w:val="decimal"\/>/);
  assert.match(part(buffer, "docProps/core.xml"), /<dc:title>年度报告<\/dc:title>.*2026-01-02T03:04:05Z/);
  for (const entry of readZip(buffer)) parseXml(entry.data.toString("utf8"));
});

test("Markdown: inline formatting, escapes and lone markers", () => {
  assert.deepEqual(parseInline("a **b *c*** d"), [{ text: "a " }, { text: "b ", bold: true }, { text: "c", bold: true, italic: true }, { text: " d" }]);
  assert.deepEqual(parseInline("5 * 3 = 15, snake_case_name, \\*lit\\*"), [{ text: "5 * 3 = 15, snake_case_name, *lit*" }]);
  assert.deepEqual(parseInline("[x](<http://a.b>)"), [{ text: "x", link: "http://a.b" }]);
  const blocks = parseMarkdown("中文第一行\n中文第二行\nand English\n\n1. a\n1. b");
  assert.deepEqual(blocks[0], { type: "paragraph", content: [{ text: "中文第一行中文第二行 and English" }] });
  assert.deepEqual(blocks.slice(1).map((block) => block.type === "item" && [block.ordered, block.list, block.start]), [[true, 1, 1], [true, 1, 1]]);
});

// --- PowerPoint ----------------------------------------------------------------------

test("PowerPoint: slides in presentation order, titles and notes, edits across runs and breaks", () => {
  const view = documentView("pptx", presentationFixture()).text;
  assert.match(view, /## Slide 1\n\(title\) Quarterly Review\nLine one\n {4}line two\nNotes: Say hello first\n\n## Slide 2\n\(title\) 第二页/);
  const { buffer, changes } = editDocument("pptx", presentationFixture(), [
    { op: "replace", find: "Quarterly Review", text: "年度回顾" },
    { op: "replace", find: "one\nline", text: "1\nand line" },
    { op: "insert_after", find: "and line two", text: "Line three" },
    { op: "replace", find: "hello", text: "hi" },
  ]);
  assert.equal(changes.length, 4);
  const xml = part(buffer, "ppt/slides/slide2.xml");
  assert.match(xml, /<a:p><a:r><a:rPr lang="en-US" b="1"\/><a:t>年度回顾<\/a:t><\/a:r><a:endParaRPr lang="en-US"\/><\/a:p>/);
  // The replacement takes the first run's formatting; what is left of the last run stays.
  assert.match(xml, /<a:r><a:rPr sz="2000"\/><a:t>Line 1<\/a:t><\/a:r><a:br><a:rPr sz="2000"\/><\/a:br><a:r><a:rPr sz="2000"\/><a:t>and line<\/a:t><\/a:r><a:r><a:rPr sz="2000"\/><a:t> two<\/a:t><\/a:r>/);
  assert.match(xml, /<a:p><a:pPr lvl="1"\/><a:r><a:rPr sz="2000"\/><a:t>Line three<\/a:t><\/a:r><\/a:p>/);
  assert.match(part(buffer, "ppt/notesSlides/notesSlide1.xml"), /Say hi first/);
  assert.throws(() => editDocument("pptx", presentationFixture(), [{ op: "insert_after", find: "Line one", text: "x", style: "Heading 1" }]), /only applies to Word/);
  assert.throws(() => editDocument("pptx", presentationFixture(), [{ op: "delete_row", find: "Line one" }]), /only be changed in Word tables/);
  assert.match(documentMarkdown("pptx", presentationFixture()), /^## 1\. Quarterly Review\n- Line one {2}\n {2}line two\n\n> 备注：Say hello first/);
});

// --- Excel ---------------------------------------------------------------------------

test("Excel: the view resolves shared strings, dates, shared formulas and short numbers", () => {
  const view = documentView("xlsx", workbookFixture()).text;
  assert.match(view, /2 sheets \("数据", "Hidden" \(hidden\)\)/);
  assert.match(view, /## Sheet "数据" \(A1:D3, 3 rows with content; rows 1–3 shown\)/);
  assert.match(view, /\| 1 \| 名称 \| 数量 \| {2}\| 日期 \|/);
  assert.match(view, /\| 2 \| 苹果 \| 3 \| =B2\*2 → 6 \| 2026-03-01 \|/);
  assert.match(view, /\| 3 \| 梨 \| 4\.1 \| =B3\*2 → 8\.2 \| 2026-03-02 12:00 \|/);
  assert.match(view, /## Sheet "Hidden" \(empty\)/);
  const one = documentView("xlsx", workbookFixture(), { sheet: "数据", offset: 2, limit: 1 });
  assert.doesNotMatch(one.text, /\| 1 \|/);
  assert.match(one.more ?? "", /sheet: "数据", offset: 3/);
  assert.throws(() => documentView("xlsx", workbookFixture(), { sheet: "Nope" }), /No sheet named "Nope". Sheets: "数据", "Hidden"/);
});

test("Excel: edits keep styles, expand a shared formula, update the range and drop the calculation chain", () => {
  const { buffer, changes } = editXlsx(workbookFixture(), {
    cells: [
      { cell: "C2", value: "=B2*10" },
      { cell: "B3", value: "5" },
      { cell: "D2", value: "2026-12-31" },
      { cell: "E2", value: "'007" },
      { cell: "A1", value: "" },
    ],
    appendRows: [["桃", "6", "=B4*2", "2027-01-01"]],
  });
  assert.deepEqual(changes.map((change) => change.after), ["C2: =B2*10", "B3: 5", "D2: 2026-12-31", "E2: '007", "A1: (empty)", "row 4: 桃 | 6 | =B4*2 | 2027-01-01"]);
  const sheet = part(buffer, "xl/worksheets/sheet1.xml");
  assert.match(sheet, /<c r="C2"><f>B2\*10<\/f><\/c>/);
  assert.match(sheet, /<c r="C3"><f>B3\*2<\/f><v>8.2<\/v><\/c>/, "the cell that shared C2's formula has its own now");
  assert.match(sheet, /<c r="B3" s="2"><v>5<\/v><\/c>/);
  assert.match(sheet, /<c r="D2" s="1"><v>46387<\/v><\/c>/, "a date into a date cell stays a date");
  assert.match(sheet, /<c r="E2" t="inlineStr"><is><t>007<\/t><\/is><\/c><\/row>/);
  assert.doesNotMatch(sheet, /r="A1"/);
  // Appended after the last row with content, formatted like it.
  assert.match(sheet, /<row r="4"><c r="A4" t="inlineStr">.*<c r="B4" s="2"><v>6<\/v><\/c><c r="C4"><f>B4\*2<\/f><\/c><c r="D4" s="1"><v>46388<\/v><\/c><\/row>/);
  assert.match(sheet, /<dimension ref="A1:E4"\/>/);
  assert.doesNotMatch(sheet, /spans=/);
  assert.equal(readZip(buffer).some((entry) => entry.path === "xl/calcChain.xml"), false);
  assert.doesNotMatch(part(buffer, "xl/_rels/workbook.xml.rels"), /calcChain/);
  assert.doesNotMatch(part(buffer, "[Content_Types].xml"), /calcChain/);
  assert.match(part(buffer, "xl/workbook.xml"), /<definedNames\/><calcPr calcId="191029" fullCalcOnLoad="1"\/><\/workbook>/);
  assert.equal(part(buffer, "xl/sharedStrings.xml"), part(workbookFixture(), "xl/sharedStrings.xml"));
  assert.throws(() => editXlsx(workbookFixture(), { cells: [{ cell: "ZZZZ1", value: "x" }] }), /not a cell reference/);
});

test("Excel: values are read as typed into Excel; formulas move with their cell", () => {
  assert.deepEqual(interpretInput("42"), { kind: "number", value: 42 });
  assert.deepEqual(interpretInput("-3.5e2"), { kind: "number", value: -350 });
  assert.deepEqual(interpretInput("007"), { kind: "text", value: "007" });
  assert.deepEqual(interpretInput("110101199001011234"), { kind: "text", value: "110101199001011234" });
  assert.deepEqual(interpretInput("true"), { kind: "boolean", value: true });
  assert.deepEqual(interpretInput("=A1"), { kind: "formula", value: "A1" });
  assert.deepEqual(interpretInput("'=A1"), { kind: "text", value: "=A1" });
  assert.deepEqual(interpretInput(""), { kind: "empty" });
  assert.deepEqual(interpretInput(null), { kind: "empty" });
  assert.equal(shiftFormula("SUM(A1:$B$2)+'Sheet 1'!C3+\"A1\"+LOG10(A2)+Table1[Col1]", 2, 1), "SUM(B3:$B$2)+'Sheet 1'!D5+\"A1\"+LOG10(B4)+Table1[Col1]");
  assert.equal(shiftFormula("A1", -1, 0), "#REF!");
});

test("Excel: a new workbook with typed values, a bold frozen header and sanitized sheet names", () => {
  const buffer = createXlsx([
    { name: "销售/2026", header: true, rows: [["名称", "数量", "合计"], ["苹果", "3", "=B2*2"], ["ID", "0012", "TRUE"]] },
    { name: "销售_2026", rows: [] },
  ]);
  const view = documentView("xlsx", buffer).text;
  assert.match(view, /2 sheets \("销售_2026", "销售_2026 \(2\)"\)/);
  assert.match(view, /\| 2 \| 苹果 \| 3 \| =B2\*2 \|/);
  assert.match(view, /\| 3 \| ID \| 0012 \| TRUE \|/);
  const sheet = part(buffer, "xl/worksheets/sheet1.xml");
  assert.match(sheet, /<c r="A1" s="1" t="inlineStr">/);
  assert.match(sheet, /state="frozen"/);
  assert.match(sheet, /<col min="1" max="1" width="8" customWidth="1"\/>/);
  for (const entry of readZip(buffer)) parseXml(entry.data.toString("utf8"));
});

test("a package resolves relationship targets, absolute or relative", () => {
  assert.equal(OfficePackage.resolve("xl/workbook.xml", "worksheets/sheet1.xml"), "xl/worksheets/sheet1.xml");
  assert.equal(OfficePackage.resolve("xl/workbook.xml", "/xl/worksheets/sheet2.xml"), "xl/worksheets/sheet2.xml");
  assert.equal(OfficePackage.resolve("ppt/slides/slide1.xml", "../notesSlides/notesSlide1.xml"), "ppt/notesSlides/notesSlide1.xml");
  assert.equal(OfficePackage.resolve("", "word/document.xml"), "word/document.xml");
  assert.equal(OfficePackage.relsPart("word/document.xml"), "word/_rels/document.xml.rels");
  assert.throws(() => OfficePackage.open(Buffer.from("not a zip")), /Not a valid Office document/);
});

// --- the tools -----------------------------------------------------------------------

function temp(t: TestContext): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "capyspark-documents-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function context(cwd: string, overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    cwd,
    signal: new AbortController().signal,
    onUpdate: () => undefined,
    env: {},
    tmpDir: path.join(cwd, ".tmp"),
    tmpDirShown: "/tmp",
    terminal: { exec: () => Promise.reject(new Error("no terminal")) },
    modelAcceptsImages: true,
    imageLimits: DEFAULT_IMAGE_LIMITS,
    ...overrides,
  };
}

const tools = Object.fromEntries(createDocumentTools().map((tool) => [tool.name, tool])) as Record<string, ToolDef>;
const run = (name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => tools[name].execute("call", args, ctx);
const text = (result: ToolResult) => result.content.map((block) => (block.type === "text" ? block.text : "")).join("");

test("tools: create, read, edit and refuse what they don't handle", async (t) => {
  const cwd = temp(t);
  const ctx = context(cwd);
  assert.equal(text(await run("create_document", { path: "out/报告.docx", content: "# 标题\n\n正文第一段。" }, ctx)), "Created out/报告.docx (" + `${(fs.statSync(path.join(cwd, "out/报告.docx")).size / 1024).toFixed(1)}KB).`);
  await assert.rejects(run("create_document", { path: "out/报告.docx", content: "x" }, ctx), /already exists\. Change it with edit_document/);
  fs.chmodSync(path.join(cwd, "out/报告.docx"), 0o600);
  const edited = text(await run("edit_document", { path: "out/报告.docx", edits: [{ op: "replace", find: "第一段", text: "第一段（改）" }] }, ctx));
  assert.equal(edited, "Saved out/报告.docx: 1 change.\n\n(body)\n- 正文第一段。\n+ 正文第一段（改）。");
  assert.equal(fs.statSync(path.join(cwd, "out/报告.docx")).mode & 0o777, 0o600, "the file keeps its mode");
  assert.deepEqual(fs.readdirSync(path.join(cwd, "out")), ["报告.docx"], "no temporary file is left");
  assert.match(text(await run("read_document", { path: "out/报告.docx" }, ctx)), /\[2\] 正文第一段（改）。/);

  await run("create_document", { path: "表.xlsx", sheets: [{ name: "S", rows: [["a", "1"], ["b", "2"]] }] }, ctx);
  assert.match(text(await run("edit_spreadsheet", { path: "表.xlsx", cells: [{ cell: "B3", value: "=SUM(B1:B2)" }] }, ctx)), /\+ B3: =SUM\(B1:B2\)/);
  assert.match(text(await run("read_document", { path: "表.xlsx", sheet: "S" }, ctx)), /\| 3 \| {2}\| =SUM\(B1:B2\) \|/);

  await assert.rejects(run("edit_document", { path: "表.xlsx", edits: [{ op: "delete", find: "a" }] }, ctx), /Excel workbook: change it with edit_spreadsheet/);
  await assert.rejects(run("edit_spreadsheet", { path: "out/报告.docx", cells: [{ cell: "A1", value: "x" }] }, ctx), /Word file: change it with edit_document/);
  await assert.rejects(run("create_document", { path: "deck.pptx", content: "x" }, ctx), /Creating PowerPoint files is not supported/);
  await assert.rejects(run("read_document", { path: "old.doc" }, ctx), /soffice --headless --convert-to docx/);
  await assert.rejects(run("read_document", { path: "notes.md" }, ctx), /use read for text files/);
  await assert.rejects(run("read_document", { path: "missing.docx" }, ctx), /missing.docx does not exist/);

  // A failing edit leaves the file as it was.
  const before = fs.readFileSync(path.join(cwd, "out/报告.docx"));
  await assert.rejects(run("edit_document", { path: "out/报告.docx", edits: [{ op: "replace", find: "正文", text: "x" }, { op: "delete", find: "nothing" }] }, ctx), /Edit 2/);
  assert.ok(fs.readFileSync(path.join(cwd, "out/报告.docx")).equals(before));

  // The boundary is checked once more right before the file is opened.
  const refusing = context(cwd, { checkPath: (_file, mode) => {
    if (mode === "write") throw new Error("refused by the boundary");
  } });
  await assert.rejects(run("edit_document", { path: "out/报告.docx", edits: [{ op: "replace", find: "正文", text: "x" }] }, refusing), /refused by the boundary/);
  assert.ok(fs.readFileSync(path.join(cwd, "out/报告.docx")).equals(before));
});

test("tools: a long document is cut with a hint to read on", async (t) => {
  const cwd = temp(t);
  const ctx = context(cwd);
  const lines = Array.from({ length: 3000 }, (_, index) => `Paragraph ${index + 1} ${"x".repeat(20)}`).join("\n\n");
  await run("create_document", { path: "long.docx", content: lines }, ctx);
  const first = text(await run("read_document", { path: "long.docx" }, ctx));
  assert.match(first, /\[Output cut at 50\.0KB \/ 2000 lines\. Read the rest with offset\/limit\.\]$/);
  const paged = text(await run("read_document", { path: "long.docx", offset: 2990, limit: 5 }, ctx));
  assert.match(paged, /\[2990\] Paragraph 2990/);
  assert.match(paged, /\[Blocks 2990–2994 of 3000 shown\. Continue with offset: 2995\.\]$/);
});

test("tools: PDFs are read through pdftotext, or the agent is told it is missing", async (t) => {
  const cwd = temp(t);
  fs.writeFileSync(path.join(cwd, "a.pdf"), "%PDF-1.4\n%%EOF\n");
  const result = await run("read_document", { path: "a.pdf" }, context(cwd)).then(text, (error: Error) => error.message);
  // Either poppler is installed (the file is not a real PDF, so it fails or finds no pages) or it says what to install.
  assert.match(result, /poppler-utils|pdfinfo failed|PDF: 0 pages/);
  await assert.rejects(run("edit_document", { path: "a.pdf", edits: [{ op: "delete", find: "x" }] }, context(cwd)), /PDF files can only be read/);
});

test("the module turns read and write on documents to the document tools, when the agent has them", async () => {
  const blockFor = async (tools: ModuleContext["config"]["tools"], name: string, file: string) => {
    const documents = documentsModule({ config: { tools } } as ModuleContext);
    const call = { tool: { name }, args: { path: file }, toolCall: { id: "1" } } as never;
    return documents.beforeToolCall!(call, new AbortController().signal);
  };
  assert.match((await blockFor(undefined, "read", "a.docx"))?.reason ?? "", /Use read_document instead/);
  assert.match((await blockFor(undefined, "write", "b.xlsx"))?.reason ?? "", /broken Excel file. Use create_document .* or edit_spreadsheet/);
  assert.equal(await blockFor(undefined, "read", "notes.md"), undefined);
  assert.equal(await blockFor(undefined, "write", "deck.pptx"), undefined, "no tool creates presentations");
  assert.equal(await blockFor({ custom: ["read", "write"] }, "read", "a.docx"), undefined, "without the document tools read works as before");
  assert.equal(await blockFor({ preset: "terminal" }, "write", "a.docx") !== undefined, true);
});

test("the boundary treats the document tools as file reads and writes", () => {
  const rules: BoundaryRules = {
    mode: "strict",
    workspaces: [{ name: "工作区", path: "/srv/work", access: "write" }],
    stateDir: "/srv/state",
    home: "/home/u",
  };
  assert.equal(checkFileTool(rules, "edit_document", { path: "/srv/work/a.docx" }, "/srv/work").action, "allow");
  assert.equal(checkFileTool(rules, "create_document", { path: "/etc/a.docx" }, "/srv/work").action, "deny");
  assert.equal(checkFileTool(rules, "read_document", { path: "/etc/a.docx" }, "/srv/work").action, "deny");
  assert.equal(checkFileTool(rules, "edit_spreadsheet", { path: "/srv/state/x.xlsx" }, "/srv/work").action, "deny");
});
