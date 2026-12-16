/**
 * Splitting a file's extracted text into search chunks, each with where it is in the file: the PDF page
 * ("[Page 3]" markers from extract.ts), the PowerPoint slide ("Slide 2:"), the Excel sheet ("Sheet: Budget"),
 * or the nearest Markdown heading. Plain text without any of those gets a line range.
 */

export interface Chunk {
  text: string;
  /** "page 3", "slide 2", "sheet Budget", "section Install › Windows", "lines 40–78". */
  loc: string;
}

export const CHUNK_CHARS = 1200;
const OVERLAP = 150;
export const MAX_CHUNKS_PER_FILE = 400;

interface Block {
  text: string;
  loc: string;
  /** First line number in the file (1-based), for plain text. */
  line: number;
}

/** Cut the text into located blocks (one per page, slide, sheet or heading section). */
function blocks(text: string, ext: string): Block[] {
  const lines = text.split(/\r?\n/);
  const out: Block[] = [];
  let cur: Block = { text: "", loc: "", line: 1 };
  const flush = () => {
    if (cur.text.trim()) out.push(cur);
  };
  const isMd = ext === ".md" || ext === ".markdown";
  const heads: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    let m: RegExpMatchArray | null;
    let loc: string | null = null;
    if ((m = l.match(/^\[Page (\d+)\]$/))) loc = `page ${m[1]}`;
    else if (ext === ".pptx" && (m = l.match(/^Slide (\d+):$/))) loc = `slide ${m[1]}`;
    else if ((ext === ".xlsx" || ext === ".xlsm") && (m = l.match(/^Sheet: (.+)$/))) loc = `sheet ${m[1].trim()}`;
    else if (isMd && (m = l.match(/^(#{1,4})\s+(.+?)\s*#*\s*$/))) {
      const depth = m[1].length;
      heads.length = depth - 1;
      heads[depth - 1] = m[2].replace(/[*_`]/g, "").trim();
      loc = `section ${heads.filter(Boolean).slice(-2).join(" › ")}`;
    }
    if (loc !== null) {
      flush();
      // A heading line stays in its section's text (it's often what a search matches on); markers don't.
      cur = { text: isMd && loc.startsWith("section") ? `${l}\n` : "", loc, line: i + 1 };
      continue;
    }
    cur.text += `${l}\n`;
  }
  flush();
  return out;
}

/** Split one block into overlapping windows near CHUNK_CHARS, breaking at paragraph, line or sentence ends. */
function windows(text: string): { text: string; start: number }[] {
  const t = text.trim();
  if (t.length <= CHUNK_CHARS) return [{ text: t, start: 0 }];
  const out: { text: string; start: number }[] = [];
  let i = 0;
  while (i < t.length) {
    let end = Math.min(t.length, i + CHUNK_CHARS);
    if (end < t.length) {
      const slice = t.slice(i, end);
      const min = CHUNK_CHARS * 0.55;
      const at = [slice.lastIndexOf("\n\n"), slice.lastIndexOf("\n"), slice.search(/[.!?]\s[^.!?]*$/)].find((x) => x > min);
      if (at !== undefined) end = i + at + 1;
    }
    out.push({ text: t.slice(i, end).trim(), start: i });
    if (end >= t.length) break;
    i = Math.max(end - OVERLAP, i + 1);
    // Start the overlap at a word boundary.
    const sp = t.indexOf(" ", i);
    if (sp > 0 && sp < end) i = sp + 1;
  }
  return out.filter((w) => w.text);
}

/** Chunks of a file's text. `ext` is the lower-case extension with its dot. */
export function chunkText(text: string, ext: string): Chunk[] {
  const out: Chunk[] = [];
  for (const b of blocks(text, ext)) {
    for (const w of windows(b.text)) {
      let loc = b.loc;
      if (!loc) {
        const first = b.line + (b.text.slice(0, w.start).match(/\n/g)?.length ?? 0);
        const last = first + (w.text.match(/\n/g)?.length ?? 0);
        loc = first === last ? `line ${first}` : `lines ${first}–${last}`;
      }
      out.push({ text: w.text, loc });
      if (out.length >= MAX_CHUNKS_PER_FILE) return out;
    }
  }
  return out;
}
