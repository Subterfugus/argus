import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { strToU8, zipSync } from "fflate";
import { attachmentBlock, docKind, extractFile } from "../src/docs/extract.ts";
import { tempDir } from "./tmp-dirs.ts";

const zip = (files: Record<string, string>) => Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)]))));

/** A tiny valid one-page PDF with a text line (xref offsets computed). */
export function tinyPdf(text: string): Buffer {
  const stream = `BT /F1 18 Tf 72 720 Td (${text}) Tj ET`;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offs: number[] = [];
  objs.forEach((o, i) => {
    offs.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

test("docKind routes by extension and MIME", () => {
  assert.equal(docKind("shot.png", "image/png"), "image");
  assert.equal(docKind("x", "image/jpeg"), "image");
  assert.equal(docKind("lecture7.pdf", ""), "document");
  assert.equal(docKind("a.docx", ""), "document");
  assert.equal(docKind("data.csv", "text/csv"), "text");
  assert.equal(docKind("main.rs", ""), "text");
  assert.equal(docKind("setup.exe", "application/octet-stream"), "binary");
});

test("DOCX: paragraphs, tabs, entities; tracked deletions dropped", async () => {
  const xml =
    '<w:document><w:body><w:p><w:r><w:t>Hello &amp; welcome</w:t></w:r></w:p><w:p><w:r><w:t xml:space="preserve">Col A</w:t><w:tab/><w:t>Col B</w:t></w:r><w:del><w:r><w:delText>gone</w:delText></w:r></w:del></w:p></w:body></w:document>';
  const r = await extractFile("notes.docx", "", zip({ "word/document.xml": xml }));
  assert.equal(r.kind, "document");
  assert.equal(r.text, "Hello & welcome\nCol A\tCol B");
  await assert.rejects(extractFile("bad.docx", "", Buffer.from("not a zip")), /damaged/);
});

test("PPTX: slides in numeric order with notes", async () => {
  const slide = (t: string) => `<p:sld><a:p><a:r><a:t>${t}</a:t></a:r></a:p><a:p><a:r><a:t>point</a:t></a:r></a:p></p:sld>`;
  const r = await extractFile("deck.pptx", "", zip({ "ppt/slides/slide10.xml": slide("Ten"), "ppt/slides/slide2.xml": slide("Two"), "ppt/notesSlides/notesSlide2.xml": "<a:p><a:r><a:t>say hi</a:t></a:r></a:p>" }));
  assert.equal(r.text, "Slide 2:\nTwo\npoint\nNotes: say hi\n\nSlide 10:\nTen\npoint");
});

test("XLSX: sheets as CSV with shared strings, inline strings, gaps and booleans", async () => {
  const r = await extractFile(
    "grades.xlsx",
    "",
    zip({
      "xl/workbook.xml": '<workbook><sheets><sheet name="Marks &amp; more" sheetId="1" r:id="rId1"/></sheets></workbook>',
      "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
      "xl/sharedStrings.xml": "<sst><si><t>Name</t></si><si><t>Score, final</t></si><si><r><t>Ada</t></r><r><t> L</t></r></si></sst>",
      "xl/worksheets/sheet1.xml":
        '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="C2"><v>97.5</v></c><c r="D2" t="b"><v>1</v></c><c r="E2" t="inlineStr"><is><t>ok</t></is></c></row></sheetData></worksheet>',
    }),
  );
  assert.equal(r.text, 'Sheet: Marks & more\nName,"Score, final"\nAda L,,97.5,TRUE,ok');
});

test("PDF: text per page through unpdf", async () => {
  const r = await extractFile("lecture.pdf", "application/pdf", tinyPdf("Mitochondria are the powerhouse"));
  assert.equal(r.kind, "document");
  assert.match(r.note!, /PDF, 1 page/);
  assert.match(r.text, /\[Page 1\]\nMitochondria are the powerhouse/);
  await assert.rejects(extractFile("broken.pdf", "", Buffer.from("%PDF-1.4 garbage")), /couldn't be opened/);
});

test("text files decode; binaries are refused", async () => {
  assert.equal((await extractFile("a.md", "", Buffer.from("# Title\nbody"))).text, "# Title\nbody");
  await assert.rejects(extractFile("blob", "", Buffer.from([0, 1, 2, 3, 0, 0, 5])), /binary/);
});

test("attachmentBlock delimits files and shares the budget fairly", () => {
  const block = attachmentBlock(
    [
      { name: "short.txt", text: "tiny" },
      { name: "long.pdf", text: "x".repeat(50_000) + "\n" + "y".repeat(50_000), note: "PDF, 40 pages" },
      { name: "scan.pdf", text: "", note: "PDF, 2 pages, no text layer (scanned?)" },
    ],
    20_000,
  );
  assert.match(block, /===== Attached file: short\.txt =====\ntiny\n===== End of short\.txt =====/);
  assert.match(block, /===== Attached file: long\.pdf \(PDF, 40 pages\) =====/);
  assert.match(block, /truncated: showing the first 19,996 of 100,001 characters/);
  assert.match(block, /scan\.pdf[\s\S]*No readable text/);
  assert.ok(block.length < 21_000);
});

test("read_file reads documents through the same extractors", async () => {
  const { fileTools } = await import("../src/tools/pc/files.ts");
  const read = fileTools.find((t) => t.name === "read_file")!;
  const dir = tempDir("jarvis-read-");
  try {
    const p = path.join(dir, "notes.docx");
    fs.writeFileSync(p, zip({ "word/document.xml": "<w:p><w:r><w:t>Quarterly plan</w:t></w:r></w:p>" }));
    const out = String(await read.run({ path: p }, { dataDir: path.join(dir, "data"), signal: new AbortController().signal } as never));
    assert.match(out, /Word document/);
    assert.match(out, /Quarterly plan/);
    fs.writeFileSync(path.join(dir, "x.pdf"), tinyPdf("Hello PDF"));
    assert.match(String(await read.run({ path: path.join(dir, "x.pdf") }, { dataDir: path.join(dir, "data") } as never)), /Hello PDF/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an Office file that declares huge parts is read only up to a total cap (zip bomb)", async () => {
  const files: Record<string, string> = {};
  for (let i = 1; i <= 300; i++) files[`ppt/slides/slide${i}.xml`] = `<p:sld><a:p><a:t>Slide text ${i}</a:t></a:p></p:sld>`;
  const buf = zip(files);
  // Claim every part unpacks to 59 MB (central directory "uncompressed size"): 300 × 59 MB ≈ 17 GB.
  let patched = 0;
  for (let o = buf.length - 46; o >= 0; o--) {
    if (buf.readUInt32LE(o) === 0x02014b50) {
      buf.writeUInt32LE(59 * 1024 * 1024, o + 24);
      patched++;
    }
  }
  assert.equal(patched, 300);
  const before = process.memoryUsage().arrayBuffers;
  const r = await extractFile("deck.pptx", "", buf);
  assert.ok(process.memoryUsage().arrayBuffers - before < 400 * 1024 * 1024, "memory stays bounded");
  assert.match(r.text, /Slide text 1/);
  assert.match(r.text, /more slides or notes not read: the file unpacks too large/);
});
