/**
 * Text extraction for attachments and read_file: PDF (unpdf, the serverless PDF.js build — pure JS),
 * Word / PowerPoint / Excel (unzip with fflate, then read the XML), CSV / TXT / Markdown / JSON / code
 * as text. Everything is bounded: unzipped parts are capped (zip bombs) and output is truncated.
 */
import path from "node:path";
import { isMainThread } from "node:worker_threads";
import { fileWork } from "../file-work.ts";
import { unzipSync } from "fflate";

export type DocKind = "image" | "document" | "text";

export const MAX_EXTRACT_CHARS = 400_000;
const MAX_PART_BYTES = 60 * 1024 * 1024;
/** Total unzipped bytes and parts read from one Office file. */
const MAX_UNZIPPED_BYTES = 160 * 1024 * 1024;
const MAX_PARTS = 2000;

const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]);
const DOC_EXT = new Set([".pdf", ".docx", ".pptx", ".xlsx", ".xlsm"]);
const TEXT_EXT = new Set(
  ".txt .md .markdown .csv .tsv .json .jsonl .xml .yaml .yml .toml .ini .cfg .conf .log .html .htm .css .scss .js .mjs .cjs .ts .tsx .jsx .py .rb .go .rs .java .kt .kts .c .h .cpp .hpp .cc .cs .swift .php .sh .bash .ps1 .psm1 .bat .cmd .sql .r .lua .dart .vue .svelte .tex .srt .vtt .env.example .gradle .properties .rtf".split(" "),
);

/** Which pipeline a file goes through, from its name and MIME type. */
export function docKind(name: string, mime: string): DocKind | "binary" {
  const ext = path.extname(name).toLowerCase();
  const m = (mime || "").toLowerCase();
  if (IMAGE_EXT.has(ext) || /^image\/(png|jpe?g|gif|webp|bmp)$/.test(m)) return "image";
  if (DOC_EXT.has(ext) || m === "application/pdf" || /officedocument\.(wordprocessingml|presentationml|spreadsheetml)/.test(m)) return "document";
  if (TEXT_EXT.has(ext) || m.startsWith("text/") || /json|xml|yaml|csv|javascript|typescript|x-sh|x-python/.test(m)) return "text";
  if (!ext && !m) return "text"; // try; decodeText rejects binary
  return "binary";
}

/** Decode a buffer as text, or return null when it looks binary. Handles UTF-8/UTF-16 BOMs. */
export function decodeText(buf: Buffer): string | null {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString("utf16le");
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const sw = Buffer.from(buf.subarray(2));
    sw.swap16();
    return sw.toString("utf16le");
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString("utf8");
  const head = buf.subarray(0, 8192);
  let nul = 0;
  let ctrl = 0;
  let oddNul = 0;
  for (let i = 0; i < head.length; i++) {
    const b = head[i];
    if (b === 0) {
      nul++;
      if (i % 2 === 1) oddNul++;
    } else if (b < 8 || (b > 13 && b < 32 && b !== 27)) ctrl++;
  }
  // UTF-16LE without BOM: mostly ASCII → every odd byte is NUL
  if (head.length >= 16 && oddNul > head.length * 0.4 && nul - oddNul < head.length * 0.02) return buf.toString("utf16le");
  if (nul > 0 || ctrl > head.length * 0.1) return null;
  const s = buf.toString("utf8");
  const bad = (s.match(/�/g) ?? []).length;
  if (bad > s.length * 0.05) return buf.toString("latin1");
  return s;
}

// ───────────────────────────── XML helpers ─────────────────────────────

export function decodeXmlEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, (m, e: string) => {
    const k = e.toLowerCase();
    if (k === "lt") return "<";
    if (k === "gt") return ">";
    if (k === "amp") return "&";
    if (k === "quot") return '"';
    if (k === "apos") return "'";
    const n = k.startsWith("#x") ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
    try {
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    } catch {
      return m;
    }
  });
}

const tidy = (s: string) =>
  s
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

/** Unzipped parts of an Office file, plus how many wanted parts were left out because it unpacks too large. */
interface Parts {
  files: Record<string, string>;
  skipped: number;
}

function unzip(buf: Buffer, want: (name: string) => boolean): Parts {
  let files: Record<string, Uint8Array>;
  // fflate allocates each part at its DECLARED size, so cap the total as well as each part: a small zip
  // can declare hundreds of 60 MB slides.
  let total = 0;
  let count = 0;
  let skipped = 0;
  try {
    files = unzipSync(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), {
      filter: (f) => {
        if (!want(f.name)) return false;
        if (f.originalSize > MAX_PART_BYTES || count >= MAX_PARTS || total + f.originalSize > MAX_UNZIPPED_BYTES) {
          skipped++;
          return false;
        }
        total += f.originalSize;
        count++;
        return true;
      },
    });
  } catch {
    throw new Error("The file is damaged or isn't a real Office document.");
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(files)) out[k] = Buffer.from(v).toString("utf8");
  return { files: out, skipped };
}

const TOO_LARGE = "This file unpacks too large to read.";
const tooBig = (p: Parts, what: string) => (p.skipped ? `\n\n[… ${p.skipped} more ${what} not read: the file unpacks too large]` : "");

/** Word: paragraphs from word/document.xml (plus footnotes), tabs and breaks kept. */
export function docxXmlToText(xml: string): string {
  const body = xml
    .replace(/<w:tab\/>/g, "\t")
    .replace(/<w:(br|cr)\b[^>]*\/>/g, "\n")
    .replace(/<\/w:p>/g, "\n")
    .replace(/<\/w:tc>/g, "\t")
    .replace(/<w:delText\b[^>]*>[\s\S]*?<\/w:delText>/g, "") // tracked deletions
    .replace(/<w:instrText\b[^>]*>[\s\S]*?<\/w:instrText>/g, ""); // field codes
  let out = "";
  const re = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|(\n|\t)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) out += m[1] !== undefined ? decodeXmlEntities(m[1]) : m[2];
  return tidy(out);
}

export function extractDocx(buf: Buffer): string {
  const z = unzip(buf, (n) => n === "word/document.xml" || n === "word/footnotes.xml");
  const parts = z.files;
  if (!parts["word/document.xml"]) throw new Error(z.skipped ? TOO_LARGE : "This doesn't look like a Word (.docx) document.");
  const main = docxXmlToText(parts["word/document.xml"]);
  const notes = parts["word/footnotes.xml"] ? docxXmlToText(parts["word/footnotes.xml"]) : "";
  return (notes ? `${main}\n\nFootnotes:\n${notes}` : main) + tooBig(z, "parts");
}

/** PowerPoint: text of each slide in order (and speaker notes), "Slide N:" headings. */
export function extractPptx(buf: Buffer): string {
  const z = unzip(buf, (n) => /^ppt\/(slides|notesSlides)\/(slide|notesSlide)\d+\.xml$/.test(n));
  const parts = z.files;
  const num = (n: string) => Number(n.match(/(\d+)\.xml$/)?.[1] ?? 0);
  const slides = Object.keys(parts)
    .filter((n) => n.startsWith("ppt/slides/"))
    .sort((a, b) => num(a) - num(b));
  if (!slides.length) throw new Error(z.skipped ? TOO_LARGE : "This doesn't look like a PowerPoint (.pptx) file.");
  const text = (xml: string) => {
    let out = "";
    const re = /<a:t>([\s\S]*?)<\/a:t>|<\/a:p>|<a:br\/>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(xml))) out += m[1] !== undefined ? decodeXmlEntities(m[1]) : "\n";
    return tidy(out);
  };
  const body = slides
    .map((s) => {
      const n = num(s);
      const notes = parts[`ppt/notesSlides/notesSlide${n}.xml`];
      const nt = notes ? text(notes).replace(/^\d+$/m, "").trim() : "";
      return `Slide ${n}:\n${text(parts[s])}${nt ? `\nNotes: ${nt}` : ""}`;
    })
    .join("\n\n");
  return body + tooBig(z, "slides or notes");
}

/** "AB12" → 27 (0-based column index). */
function colIndex(ref: string): number {
  const letters = ref.match(/^[A-Z]+/i)?.[0].toUpperCase() ?? "A";
  let n = 0;
  for (const c of letters) n = n * 26 + (c.charCodeAt(0) - 64);
  return n - 1;
}

const csvCell = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

/** Excel: every sheet as CSV under a "Sheet: name" heading (values, not formulas). */
export function extractXlsx(buf: Buffer, maxChars = MAX_EXTRACT_CHARS): string {
  const z = unzip(buf, (n) => n === "xl/workbook.xml" || n === "xl/sharedStrings.xml" || n === "xl/_rels/workbook.xml.rels" || /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
  const parts = z.files;
  if (!parts["xl/workbook.xml"]) throw new Error(z.skipped ? TOO_LARGE : "This doesn't look like an Excel (.xlsx) workbook.");
  const shared: string[] = [];
  for (const si of (parts["xl/sharedStrings.xml"] ?? "").match(/<si>[\s\S]*?<\/si>/g) ?? []) {
    shared.push(decodeXmlEntities([...si.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join("")));
  }
  const rels = new Map<string, string>();
  for (const m of (parts["xl/_rels/workbook.xml.rels"] ?? "").matchAll(/<Relationship\b[^>]*>/g)) {
    const id = m[0].match(/\bId="([^"]+)"/)?.[1];
    const target = m[0].match(/\bTarget="([^"]+)"/)?.[1];
    if (id && target) rels.set(id, target.replace(/^\/?(xl\/)?/, "xl/"));
  }
  const sheets: { name: string; file: string }[] = [];
  let i = 0;
  for (const m of parts["xl/workbook.xml"].matchAll(/<sheet\b[^>]*>/g)) {
    i++;
    const name = decodeXmlEntities(m[0].match(/\bname="([^"]*)"/)?.[1] ?? `Sheet${i}`);
    const rid = m[0].match(/\br:id="([^"]+)"/)?.[1];
    const file = (rid && rels.get(rid)) || `xl/worksheets/sheet${i}.xml`;
    sheets.push({ name, file });
  }
  const out: string[] = [];
  let used = 0;
  for (const s of sheets) {
    const xml = parts[s.file];
    if (!xml) continue;
    const rows: string[] = [];
    for (const row of xml.match(/<row\b[\s\S]*?<\/row>/g) ?? []) {
      const cells: string[] = [];
      for (const c of row.match(/<c\b[^>]*?(?:\/>|>[\s\S]*?<\/c>)/g) ?? []) {
        const attrs = c.match(/^<c\b([^>]*?)\/?>/)?.[1] ?? "";
        const ref = attrs.match(/\br="([A-Z]+)\d+"/i)?.[1];
        const t = attrs.match(/\bt="([^"]+)"/)?.[1];
        let v = "";
        if (t === "inlineStr") v = decodeXmlEntities([...c.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join(""));
        else {
          const raw = c.match(/<v>([\s\S]*?)<\/v>/)?.[1];
          if (raw !== undefined) v = t === "s" ? (shared[Number(raw)] ?? "") : t === "b" ? (raw === "1" ? "TRUE" : "FALSE") : decodeXmlEntities(raw);
        }
        const idx = ref ? colIndex(ref) : cells.length;
        while (cells.length < idx) cells.push("");
        cells[idx] = csvCell(v);
      }
      while (cells.length && cells[cells.length - 1] === "") cells.pop();
      if (cells.length) rows.push(cells.join(","));
    }
    const block = `Sheet: ${s.name}\n${rows.join("\n")}`;
    out.push(block);
    used += block.length;
    if (used > maxChars) break;
  }
  return out.join("\n\n").trim() + tooBig(z, "sheets");
}

export async function extractPdf(buf: Buffer): Promise<{ text: string; pages: number }> {
  const { getDocumentProxy, extractText } = await import("unpdf");
  let pdf;
  try {
    pdf = await getDocumentProxy(new Uint8Array(buf), { isEvalSupported: false, verbosity: 0 } as never);
  } catch (e) {
    if (/password/i.test(String((e as Error)?.message ?? e))) throw new Error("The PDF is password-protected.");
    throw new Error("The PDF couldn't be opened (it may be damaged).");
  }
  try {
    const { totalPages, text } = await extractText(pdf, { mergePages: false });
    const pages = (text as string[]).map((t, i) => `[Page ${i + 1}]\n${tidy(t)}`);
    return { text: pages.join("\n\n"), pages: totalPages };
  } finally {
    void (pdf as unknown as { destroy?(): Promise<void> }).destroy?.()?.catch(() => {});
  }
}

export interface Extracted {
  kind: DocKind;
  text: string;
  /** "PDF, 12 pages", "Word document", … */
  note?: string;
}

/** Text of a document or text file. Throws a readable Error when it can't be read. */
export async function extractFile(name: string, mime: string, buf: Buffer): Promise<Extracted> {
  const kind = docKind(name, mime);
  if (isMainThread && kind === "document" && (buf.length >= 128 * 1024 || /\.pdf$/i.test(name) || mime === "application/pdf"))
    return fileWork({ kind: "document", name, mime, bytes: buf }, () => extractInline(name, mime, buf, kind));
  return extractInline(name, mime, buf, kind);
}

async function extractInline(name: string, mime: string, buf: Buffer, kind: DocKind | "binary"): Promise<Extracted> {
  const ext = path.extname(name).toLowerCase();
  if (kind === "image") return { kind, text: "" };
  if (kind === "document") {
    const m = (mime || "").toLowerCase();
    if (ext === ".pdf" || m === "application/pdf") {
      const r = await extractPdf(buf);
      const empty = !r.text.replace(/\[Page \d+\]/g, "").trim();
      return { kind, text: empty ? "" : r.text, note: `PDF, ${r.pages} page${r.pages === 1 ? "" : "s"}${empty ? ", no text layer (scanned?)" : ""}` };
    }
    if (ext === ".docx" || /wordprocessingml/.test(m)) return { kind, text: extractDocx(buf), note: "Word document" };
    if (ext === ".pptx" || /presentationml/.test(m)) return { kind, text: extractPptx(buf), note: "PowerPoint" };
    if (ext === ".xlsx" || ext === ".xlsm" || /spreadsheetml/.test(m)) return { kind, text: extractXlsx(buf), note: "Excel workbook, as CSV" };
  }
  const text = decodeText(buf);
  if (text === null) throw new Error(`${name} is a binary file, so there's no text to read.`);
  return { kind: "text", text: text.length > MAX_EXTRACT_CHARS ? text.slice(0, MAX_EXTRACT_CHARS) : text };
}

/**
 * The context block added to a turn for attached documents. Each file is clearly delimited; the total is
 * kept near `budget` characters by giving every file a fair share (short files give theirs to long ones).
 */
export function attachmentBlock(files: { name: string; text: string; note?: string }[], budget = 60_000): string {
  const docs = files.filter((f) => f.text.trim());
  const empty = files.filter((f) => !f.text.trim());
  if (!docs.length && !empty.length) return "";
  const share = new Map<number, number>();
  let left = budget;
  let pending = docs.map((f, i) => ({ i, len: f.text.length }));
  while (pending.length) {
    const each = Math.floor(left / pending.length);
    const fits = pending.filter((p) => p.len <= each);
    if (!fits.length) {
      for (const p of pending) share.set(p.i, each);
      break;
    }
    for (const p of fits) {
      share.set(p.i, p.len);
      left -= p.len;
    }
    pending = pending.filter((p) => p.len > each);
  }
  const blocks = docs.map((f, i) => {
    const max = share.get(i) ?? f.text.length;
    let body = f.text;
    let cut = "";
    if (body.length > max) {
      body = body.slice(0, max);
      const nl = body.lastIndexOf("\n");
      if (nl > max * 0.8) body = body.slice(0, nl);
      cut = `\n[… truncated: showing the first ${body.length.toLocaleString("en-US")} of ${f.text.length.toLocaleString("en-US")} characters]`;
    }
    return `===== Attached file: ${f.name}${f.note ? ` (${f.note})` : ""} =====\n${body}${cut}\n===== End of ${f.name} =====`;
  });
  for (const f of empty) blocks.push(`===== Attached file: ${f.name}${f.note ? ` (${f.note})` : ""} =====\n(No readable text could be extracted from this file.)\n===== End of ${f.name} =====`);
  return blocks.join("\n\n");
}
