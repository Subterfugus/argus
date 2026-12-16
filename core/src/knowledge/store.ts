/**
 * The file index on disk: its own SQLite file (`file-index.db` in the data folder), kept out of jarvis.db so the
 * daily backups stay small; it can always be rebuilt from the files. Keyword search is SQLite FTS5 (bm25);
 * meaning search is cosine over int8-quantised vectors from the same local embedding model memory uses,
 * held in memory only while searches are coming in.
 */
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import type { Chunk } from "./chunk.ts";

export interface FileRow {
  id: number;
  path: string;
  folder: string;
  mtime: number;
  size: number;
  indexed_at: number;
  chunks: number;
  /** Why it couldn't be read, or null. */
  error: string | null;
  note: string | null;
}

export interface ChunkHit {
  chunkId: number;
  fileId: number;
  path: string;
  loc: string;
  text: string;
  mtime: number;
}

/** A normalised vector as int8 plus its scale (v ≈ q * scale). */
export function quantize(v: ArrayLike<number>): { q: Int8Array; scale: number } {
  let norm = 0;
  for (let i = 0; i < v.length; i++) norm += v[i] * v[i];
  norm = Math.sqrt(norm) || 1;
  let max = 0;
  for (let i = 0; i < v.length; i++) max = Math.max(max, Math.abs(v[i] / norm));
  const scale = max / 127 || 1;
  const q = new Int8Array(v.length);
  for (let i = 0; i < v.length; i++) q[i] = Math.round(v[i] / norm / scale);
  return { q, scale };
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL UNIQUE COLLATE NOCASE,
  folder TEXT NOT NULL,
  mtime INTEGER NOT NULL,
  size INTEGER NOT NULL,
  indexed_at INTEGER NOT NULL,
  chunks INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  note TEXT
);
CREATE TABLE IF NOT EXISTS chunks (
  id INTEGER PRIMARY KEY,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  loc TEXT NOT NULL,
  text TEXT NOT NULL,
  vec BLOB,
  scale REAL,
  model TEXT
);
CREATE INDEX IF NOT EXISTS chunks_file ON chunks(file_id, seq);
CREATE INDEX IF NOT EXISTS chunks_unembedded ON chunks(model);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(text, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 2');
`;

/** FTS5 query from free text: each word quoted, OR'ed (bm25 ranks the ones matching more words higher). */
export function ftsQuery(q: string): string {
  const words = [...new Set(q.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").match(/[\p{L}\p{N}]{2,}/gu) ?? [])];
  const STOP = new Set("the and for with that this from what where when which who how does did are was were have has about into your my me our their there here can you of to in on at by is it be an or as do".split(" "));
  const keep = words.filter((w) => !STOP.has(w)).slice(0, 16);
  const use = keep.length ? keep : words.slice(0, 8);
  return use.map((w) => `"${w}"`).join(" OR ");
}

export class IndexStore {
  readonly sql: DatabaseSync;
  private vecs: { ids: Int32Array; data: Int8Array; scales: Float32Array; dim: number; model: string } | null = null;

  constructor(readonly file: string) {
    if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
    this.sql = new DatabaseSync(file);
    this.sql.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000;");
    this.sql.exec(SCHEMA);
  }

  close(): void {
    this.vecs = null;
    try {
      this.sql.close();
    } catch {}
  }

  bytes(): number {
    if (this.file === ":memory:") return 0;
    let n = 0;
    for (const f of [this.file, `${this.file}-wal`]) {
      try {
        n += fs.statSync(f).size;
      } catch {}
    }
    return n;
  }

  file_(p: string): FileRow | undefined {
    return this.sql.prepare("SELECT * FROM files WHERE path = ?").get(p) as FileRow | undefined;
  }

  /** Path, mtime, size and read error of every indexed file under `folder` (for a scan's comparison). */
  filesIn(folder: string): Map<string, { id: number; mtime: number; size: number; error: string | null }> {
    const out = new Map<string, { id: number; mtime: number; size: number; error: string | null }>();
    for (const r of this.sql.prepare("SELECT id, path, mtime, size, error FROM files WHERE folder = ? COLLATE NOCASE").all(folder) as { id: number; path: string; mtime: number; size: number; error: string | null }[]) {
      out.set(r.path.toLowerCase(), { id: r.id, mtime: Number(r.mtime), size: Number(r.size), error: r.error ?? null });
    }
    return out;
  }

  folders(): string[] {
    return (this.sql.prepare("SELECT DISTINCT folder FROM files").all() as { folder: string }[]).map((r) => r.folder);
  }

  /** Replace a file's chunks (or record why it couldn't be read). */
  putFile(f: { path: string; folder: string; mtime: number; size: number; note?: string; error?: string }, chunks: Chunk[]): number {
    this.sql.exec("BEGIN");
    try {
      const old = this.file_(f.path);
      if (old) this.deleteChunks(old.id);
      const r = this.sql
        .prepare(
          `INSERT INTO files(path, folder, mtime, size, indexed_at, chunks, error, note) VALUES(?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(path) DO UPDATE SET folder = excluded.folder, mtime = excluded.mtime, size = excluded.size,
             indexed_at = excluded.indexed_at, chunks = excluded.chunks, error = excluded.error, note = excluded.note
           RETURNING id`,
        )
        .get(f.path, f.folder, Math.round(f.mtime), f.size, Date.now(), chunks.length, f.error ?? null, f.note ?? null) as { id: number };
      const ins = this.sql.prepare("INSERT INTO chunks(file_id, seq, loc, text) VALUES(?, ?, ?, ?) RETURNING id");
      const fts = this.sql.prepare("INSERT INTO chunks_fts(rowid, text) VALUES(?, ?)");
      chunks.forEach((c, i) => {
        const { id } = ins.get(r.id, i, c.loc, c.text) as { id: number };
        fts.run(id, c.text);
      });
      this.sql.exec("COMMIT");
      if (old || chunks.length) this.vecs = null;
      return r.id;
    } catch (e) {
      this.sql.exec("ROLLBACK");
      throw e;
    }
  }

  private deleteChunks(fileId: number): void {
    const ids = this.sql.prepare("SELECT id FROM chunks WHERE file_id = ?").all(fileId) as { id: number }[];
    const del = this.sql.prepare("DELETE FROM chunks_fts WHERE rowid = ?");
    for (const { id } of ids) del.run(id);
    this.sql.prepare("DELETE FROM chunks WHERE file_id = ?").run(fileId);
  }

  removeFile(p: string): boolean {
    const old = this.file_(p);
    if (!old) return false;
    this.sql.exec("BEGIN");
    try {
      this.deleteChunks(old.id);
      this.sql.prepare("DELETE FROM files WHERE id = ?").run(old.id);
      this.sql.exec("COMMIT");
    } catch (e) {
      this.sql.exec("ROLLBACK");
      throw e;
    }
    this.vecs = null;
    return true;
  }

  /** Remove everything under a folder that is no longer indexed. */
  removeFolder(folder: string): number {
    const rows = this.sql.prepare("SELECT path FROM files WHERE folder = ? COLLATE NOCASE").all(folder) as { path: string }[];
    for (const r of rows) this.removeFile(r.path);
    return rows.length;
  }

  counts(): { files: number; chunks: number; embedded: number; failed: number } {
    const f = this.sql.prepare("SELECT count(*) AS n, sum(CASE WHEN error IS NOT NULL THEN 1 ELSE 0 END) AS bad FROM files").get() as { n: number; bad: number | null };
    const c = this.sql.prepare("SELECT count(*) AS n, sum(CASE WHEN vec IS NOT NULL THEN 1 ELSE 0 END) AS v FROM chunks").get() as { n: number; v: number | null };
    return { files: Number(f.n), chunks: Number(c.n), embedded: Number(c.v ?? 0), failed: Number(f.bad ?? 0) };
  }

  filesPerFolder(): Map<string, number> {
    const out = new Map<string, number>();
    for (const r of this.sql.prepare("SELECT folder, count(*) AS n FROM files WHERE error IS NULL GROUP BY folder").all() as { folder: string; n: number }[]) out.set(r.folder.toLowerCase(), Number(r.n));
    return out;
  }

  /** Chunks still without a vector from `model` (oldest files first), at most `n`. */
  unembedded(model: string, n: number): { id: number; text: string }[] {
    return this.sql.prepare("SELECT id, text FROM chunks WHERE model IS NULL OR model <> ? LIMIT ?").all(model, n) as { id: number; text: string }[];
  }

  setVectors(model: string, items: { id: number; vec: ArrayLike<number> }[]): void {
    const up = this.sql.prepare("UPDATE chunks SET vec = ?, scale = ?, model = ? WHERE id = ?");
    this.sql.exec("BEGIN");
    try {
      for (const it of items) {
        const { q, scale } = quantize(it.vec);
        up.run(new Uint8Array(q.buffer, q.byteOffset, q.byteLength), scale, model, it.id);
      }
      this.sql.exec("COMMIT");
    } catch (e) {
      this.sql.exec("ROLLBACK");
      throw e;
    }
    this.vecs = null;
  }

  /** Keyword hits, best first (bm25). */
  keyword(q: string, k: number): { chunkId: number; score: number }[] {
    const m = ftsQuery(q);
    if (!m) return [];
    try {
      return (this.sql.prepare("SELECT rowid AS id, bm25(chunks_fts) AS s FROM chunks_fts WHERE chunks_fts MATCH ? ORDER BY s LIMIT ?").all(m, k) as { id: number; s: number }[]).map((r) => ({
        chunkId: Number(r.id),
        score: -Number(r.s),
      }));
    } catch {
      return [];
    }
  }

  /** Meaning hits for a query vector, best first (cosine ≥ minSim). Loads the vectors on first use. */
  semantic(qv: ArrayLike<number>, model: string, k: number, minSim = 0.3): { chunkId: number; score: number }[] {
    const v = this.loadVecs(model);
    if (!v || v.dim !== qv.length) return [];
    const { q, scale } = quantize(qv);
    const n = v.ids.length;
    const top: { chunkId: number; score: number }[] = [];
    let floor = minSim;
    for (let i = 0; i < n; i++) {
      let dot = 0;
      const off = i * v.dim;
      for (let j = 0; j < v.dim; j++) dot += q[j] * v.data[off + j];
      const s = dot * scale * v.scales[i];
      if (s < floor) continue;
      top.push({ chunkId: v.ids[i], score: s });
      if (top.length > k * 4) {
        top.sort((a, b) => b.score - a.score);
        top.length = k;
        floor = Math.max(minSim, top[k - 1].score);
      }
    }
    return top.sort((a, b) => b.score - a.score).slice(0, k);
  }

  private loadVecs(model: string) {
    if (this.vecs?.model === model) return this.vecs;
    const rows = this.sql.prepare("SELECT id, vec, scale FROM chunks WHERE model = ? AND vec IS NOT NULL").all(model) as { id: number; vec: Uint8Array; scale: number }[];
    if (!rows.length) return null;
    const dim = rows[0].vec.byteLength;
    const ok = rows.filter((r) => r.vec.byteLength === dim);
    const data = new Int8Array(ok.length * dim);
    const ids = new Int32Array(ok.length);
    const scales = new Float32Array(ok.length);
    ok.forEach((r, i) => {
      data.set(new Int8Array(r.vec.buffer, r.vec.byteOffset, dim), i * dim);
      ids[i] = r.id;
      scales[i] = r.scale;
    });
    this.vecs = { ids, data, scales, dim, model };
    return this.vecs;
  }

  /** Drop the in-memory vectors (they come back on the next search). */
  release(): void {
    this.vecs = null;
  }

  chunks(ids: number[]): Map<number, ChunkHit> {
    const out = new Map<number, ChunkHit>();
    if (!ids.length) return out;
    const rows = this.sql
      .prepare(`SELECT c.id, c.file_id, c.loc, c.text, f.path, f.mtime FROM chunks c JOIN files f ON f.id = c.file_id WHERE c.id IN (${ids.map(() => "?").join(",")})`)
      .all(...ids) as { id: number; file_id: number; loc: string; text: string; path: string; mtime: number }[];
    for (const r of rows) out.set(Number(r.id), { chunkId: Number(r.id), fileId: Number(r.file_id), path: r.path, loc: r.loc, text: r.text, mtime: Number(r.mtime) });
    return out;
  }

  /** Files whose name matches every word of the query (a search for "tax return 2025" finds "Tax return 2025.pdf"). */
  byName(q: string, k: number): { fileId: number; chunkId: number }[] {
    const words = q.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [];
    if (!words.length) return [];
    const where = words.map(() => "lower(f.path) LIKE ?").join(" AND ");
    const rows = this.sql
      .prepare(`SELECT f.id AS fid, f.path AS p, (SELECT id FROM chunks WHERE file_id = f.id ORDER BY seq LIMIT 1) AS cid FROM files f WHERE f.error IS NULL AND ${where} LIMIT 200`)
      .all(...words.map((w) => `%${w}%`)) as { fid: number; p: string; cid: number | null }[];
    // Only the file's own name counts (every file's path contains "Users" and "Documents").
    return rows
      .filter((r) => r.cid != null && words.every((w) => path.basename(r.p).toLowerCase().includes(w)))
      .slice(0, k)
      .map((r) => ({ fileId: Number(r.fid), chunkId: Number(r.cid) }));
  }
}
