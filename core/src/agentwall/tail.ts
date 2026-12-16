/**
 * Reads a JSONL transcript as it grows: only the bytes appended since the last read, never the whole file again.
 * A new reader starts near the end (SEED_BYTES), so opening the wall on a 20 MB transcript reads ~1 MB once.
 */
import fs from "node:fs/promises";

/** How much of an existing transcript the first read takes (its tail). */
export const SEED_BYTES = 1024 * 1024;
/** The most one read takes; a burst bigger than this skips ahead to the newest part. */
export const MAX_READ = 2 * 1024 * 1024;
/** A single line longer than this (a Write of a huge file) is dropped instead of held in memory. */
export const MAX_LINE = 8 * 1024 * 1024;

export class JsonlTail {
  private offset = -1;
  /** The start of a line not finished yet (kept as bytes: a character may be split between reads). */
  private partial: Buffer[] = [];
  /** Bytes of the current partial line (to drop a giant one without keeping it). */
  private partialBytes = 0;
  private skipping = false;
  size = 0;
  mtimeMs = 0;

  constructor(
    readonly file: string,
    private readonly seedBytes = SEED_BYTES,
  ) {}

  /** Stats the file; returns the new complete lines since the last call ([] when nothing changed). */
  async read(): Promise<string[]> {
    const st = await fs.stat(this.file);
    this.mtimeMs = st.mtimeMs;
    if (this.offset >= 0 && st.size === this.offset) return [];
    let start: number;
    if (this.offset < 0 || st.size < this.offset) {
      // First read, or the file was replaced/truncated: start from its tail, after the first line break.
      start = Math.max(0, st.size - this.seedBytes);
      this.partial = [];
      this.partialBytes = 0;
      this.skipping = start > 0;
    } else start = this.offset;
    if (st.size - start > MAX_READ) {
      start = st.size - MAX_READ;
      this.partial = [];
      this.partialBytes = 0;
      this.skipping = true;
    }
    const len = st.size - start;
    this.offset = st.size;
    this.size = st.size;
    if (len <= 0) return [];
    const buf = Buffer.allocUnsafe(len);
    const fh = await fs.open(this.file, "r");
    let got = 0;
    try {
      while (got < len) {
        const { bytesRead } = await fh.read(buf, got, len - got, start + got);
        if (!bytesRead) break;
        got += bytesRead;
      }
    } finally {
      await fh.close();
    }
    // The file may have been read short (another process truncating it): next time starts from what we got.
    this.offset = start + got;
    return this.split(buf.subarray(0, got));
  }

  private split(chunk: Buffer): string[] {
    const out: string[] = [];
    let from = 0;
    while (from < chunk.length) {
      const nl = chunk.indexOf(10, from);
      if (nl < 0) {
        const rest = chunk.subarray(from);
        if (!this.skipping) {
          this.partialBytes += rest.length;
          if (this.partialBytes > MAX_LINE) {
            this.partial = [];
            this.skipping = true;
          } else this.partial.push(Buffer.from(rest));
        }
        break;
      }
      const piece = chunk.subarray(from, nl);
      if (this.skipping) {
        // The rest of a line we joined in the middle of (or one too long to keep): drop it.
        this.skipping = false;
      } else if (this.partialBytes + piece.length <= MAX_LINE) {
        const line = (this.partial.length ? Buffer.concat([...this.partial, piece]) : piece).toString("utf8").replace(/\r$/, "");
        if (line) out.push(line);
      }
      this.partial = [];
      this.partialBytes = 0;
      from = nl + 1;
    }
    return out;
  }
}
