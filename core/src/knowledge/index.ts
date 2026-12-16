/**
 * Answers from the user's own files: a local, incremental index of the folders they pick (Settings → My files).
 *
 * - Scan: on start (after a short delay) and every few hours, walk each folder and compare size + modified time
 *   with the index; new and changed files are queued, gone ones removed. fs.watch (recursive) picks up changes
 *   in between.
 * - Read: one file at a time, only while the user isn't busy with Argus (no turn running, voice idle), with a
 *   pause between files. Text comes from docs/extract.ts (PDF, Word, PowerPoint, Excel, text, Markdown); pictures
 *   and scanned PDFs from Windows' OCR (docs/ocr.ts) when it's there, stopped and retried later if the user
 *   starts using Argus mid-file. OneDrive online-only files are never opened (that would download them), and
 *   code projects (a folder below a picked one with a .git in it) are left out unless the config includes them.
 * - Embed: chunks get vectors from the same local embedding model memory uses (Ollama, on the CPU while the
 *   local LLM holds the GPU), in small batches, also only when idle. Nothing is uploaded. Without the model the
 *   index still works by keyword, and the vectors are filled in later.
 * - Search: hybrid. Keyword (FTS5 bm25), meaning (cosine) and file-name matches, fused by reciprocal rank.
 */
import fs from "node:fs";
import path from "node:path";
import type { FileIndexStatus } from "@jarvis/protocol";
import type { Logger } from "../util/log.ts";
import { errMsg } from "../util/misc.ts";
import { extractFile, type Extracted } from "../docs/extract.ts";
import { chunkText } from "./chunk.ts";
import { IndexStore, type ChunkHit } from "./store.ts";
import { IMAGE_EXT, isExcludedPath, isInside, MAX_FILES, maxBytes, sanitizeConfig, skipDir, suggestedFolders, type FileIndexConfig } from "./rules.ts";
import { looksScanned, OCR_MAX_PAGES, type OcrEngine } from "../docs/ocr.ts";
import { isOnlineOnly, oneDriveRoots } from "../util/knownfolders.ts";

/** What the index needs from fs.stat (tests fake `blocks` for online-only files). */
export type StatLike = Pick<fs.Stats, "size" | "mtimeMs" | "blocks" | "isFile" | "isDirectory">;

/** A PDF with no text layer, read before OCR was available: read again once it is. */
const NO_TEXT_SCAN = "No text in it (a scan?)";

export type Embedder = (texts: string[]) => Promise<number[][]>;

export interface FileIndexDeps {
  dataDir: string;
  log: Logger;
  /** The memory embedder (throws when the model is off or paused). Null = keyword only. */
  embed: Embedder | null;
  embedModel: () => string;
  /** True while a turn or voice interaction is running: indexing waits. */
  busy: () => boolean;
  /** Stored config (JSON), and where to save it. */
  load: () => string | undefined;
  save: (json: string) => void;
  emit?: (s: FileIndexStatus) => void;
  /** Tests: a different text extractor, timings. */
  extract?: (name: string, buf: Buffer) => Promise<Extracted>;
  /** Pause between files, ms (default 120). */
  gapMs?: number;
  /** In-memory index (tests). */
  memory?: boolean;
  /** Watch folders for changes (default true). */
  watch?: boolean;
  /** Windows' OCR for pictures and scanned PDFs. Absent or unavailable: pictures are left out, scans stay unread. */
  ocr?: OcrEngine | null;
  /** Tests: fs.stat and the OneDrive folders. */
  stat?: (p: string) => Promise<StatLike>;
  oneDriveRoots?: string[];
}

export interface SearchHit extends ChunkHit {
  score: number;
  /** Which searches found it. */
  via: ("keyword" | "meaning" | "name")[];
}

const RESCAN_MS = 4 * 3600_000;
const BUSY_RETRY_MS = 4000;
const EMBED_BATCH = 16;
const EMBED_GAP_MS = 250;
const EMBED_RETRY_MS = 10 * 60_000;
const RELEASE_MS = 10 * 60_000;
const RRF_K = 60;

interface Found {
  p: string;
  mtime: number;
  size: number;
  /** A OneDrive online-only file (not on this PC until opened). */
  online?: boolean;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const yieldNow = () => new Promise<void>((r) => setImmediate(r));

export class FileIndex {
  private _store: IndexStore | null = null;
  private cfg: FileIndexConfig;
  private queue = new Map<string, string>(); // path → folder
  private state: FileIndexStatus["state"] = "off";
  private current: string | undefined;
  private lastScanAt: number | undefined;
  private lastError: string | undefined;
  private keywordOnly = false;
  private embedRetryAt = 0;
  private pumping = false;
  private scanning: Promise<void> | null = null;
  private stopped = false;
  private timers: NodeJS.Timeout[] = [];
  private watchers: fs.FSWatcher[] = [];
  private touched = new Set<string>();
  private touchTimer: NodeJS.Timeout | null = null;
  private emitTimer: NodeJS.Timeout | null = null;
  private releaseTimer: NodeJS.Timeout | null = null;
  private wake: (() => void) | null = null;
  /** OCR checked and working (set at each scan). */
  private ocrOn = false;
  /** Online-only files the last scan found and left alone. */
  private onlineOnly = 0;
  /** Folder (lower case) → whether it's a code project root (has a .git). Cleared at each scan. */
  private projects = new Map<string, boolean>();

  constructor(private deps: FileIndexDeps) {
    let raw: unknown;
    try {
      raw = JSON.parse(deps.load() ?? "{}");
    } catch {}
    this.cfg = sanitizeConfig(raw);
    this.state = this.cfg.folders.length ? "idle" : "off";
  }

  /** The index database, opened on first use (a core that never indexes never creates the file). */
  get store(): IndexStore {
    this._store ??= new IndexStore(this.deps.memory ? ":memory:" : path.join(this.deps.dataDir, "file-index.db"));
    return this._store;
  }

  config(): FileIndexConfig {
    return { folders: [...this.cfg.folders], exclude: [...this.cfg.exclude], ...(this.cfg.includeCode ? { includeCode: true } : {}) };
  }

  private stat(p: string): Promise<StatLike> {
    return this.deps.stat ? this.deps.stat(p) : fs.promises.stat(p);
  }

  private online(st: StatLike, p: string): boolean {
    return isOnlineOnly(st, p, this.deps.oneDriveRoots ?? oneDriveRoots());
  }

  /** Start watching and catch up with changes made while Argus was off (after `delayMs`, so startup stays quick). */
  start(delayMs = 45_000): void {
    this.stopped = false;
    const t = setTimeout(() => void this.rescan(), delayMs);
    t.unref?.();
    const i = setInterval(() => void this.rescan(), RESCAN_MS);
    i.unref?.();
    this.timers.push(t, i);
    this.watchAll();
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    this.unwatch();
    if (this.touchTimer) clearTimeout(this.touchTimer);
    if (this.emitTimer) clearTimeout(this.emitTimer);
    if (this.releaseTimer) clearTimeout(this.releaseTimer);
    this.wake?.();
    this._store?.close();
    this._store = null;
  }

  /** Change the folders and/or exclude list. Folders dropped leave the index; new ones are scanned. */
  setConfig(patch: { folders?: string[]; exclude?: string[]; includeCode?: boolean }): FileIndexStatus {
    const next = sanitizeConfig({ folders: patch.folders ?? this.cfg.folders, exclude: patch.exclude ?? this.cfg.exclude, includeCode: patch.includeCode ?? this.cfg.includeCode });
    for (const f of next.folders) {
      let ok = false;
      try {
        ok = fs.statSync(f).isDirectory();
      } catch {}
      if (!ok && !this.cfg.folders.some((x) => x.toLowerCase() === f.toLowerCase())) throw new Error(`There's no folder at ${f}.`);
    }
    this.cfg = next;
    this.deps.save(JSON.stringify(this.cfg));
    for (const f of this.store.folders()) if (!this.cfg.folders.some((x) => x.toLowerCase() === f.toLowerCase())) this.store.removeFolder(f);
    for (const p of [...this.queue.keys()]) if (!this.covered(p)) this.queue.delete(p);
    this.state = this.cfg.folders.length ? "idle" : "off";
    this.watchAll();
    void this.rescan();
    return this.status();
  }

  status(): FileIndexStatus {
    const c = this.store.counts();
    const per = this.store.filesPerFolder();
    return {
      state: this.state,
      folders: this.cfg.folders.map((p) => {
        let exists = false;
        try {
          exists = fs.statSync(p).isDirectory();
        } catch {}
        return { path: p, exists, files: per.get(p.toLowerCase()) ?? 0 };
      }),
      exclude: [...this.cfg.exclude],
      suggested: suggestedFolders().filter((s) => !this.cfg.folders.some((f) => isInside(s, f))),
      files: c.files - c.failed,
      chunks: c.chunks,
      embedded: c.embedded,
      queued: this.queue.size,
      failed: c.failed,
      keywordOnly: !this.deps.embed || this.keywordOnly,
      ...(this.lastScanAt ? { lastScanAt: this.lastScanAt } : {}),
      ...(this.current ? { current: this.current } : {}),
      bytes: this.store.bytes(),
      ...(this.lastError ? { error: this.lastError } : {}),
      ...(this.cfg.includeCode ? { includeCode: true } : {}),
      ...(this.onlineOnly ? { onlineOnly: this.onlineOnly } : {}),
      ...(this.ocrOn ? { ocr: true } : {}),
    };
  }

  /** The folder (from the config) that covers `p`, or null when it isn't indexed / is excluded. */
  covered(p: string): string | null {
    const folder = this.cfg.folders.find((f) => isInside(p, f));
    if (!folder) return null;
    if (isExcludedPath(p, folder, this.cfg.exclude, this.ocrOn)) return null;
    return this.inProject(p, folder) ? null : folder;
  }

  /** A folder between `folder` (not included: a picked folder is never skipped) and `p` is a code project. */
  private inProject(p: string, folder: string): boolean {
    if (this.cfg.includeCode) return false;
    const top = path.resolve(folder).toLowerCase();
    for (let d = path.dirname(path.resolve(p)); d.toLowerCase() !== top && isInside(d, folder); d = path.dirname(d)) {
      const key = d.toLowerCase();
      let hit = this.projects.get(key);
      if (hit === undefined) {
        hit = fs.existsSync(path.join(d, ".git"));
        this.projects.set(key, hit);
      }
      if (hit) return true;
      if (path.dirname(d) === d) break;
    }
    return false;
  }

  /** An indexed file (for files.open: only files Argus indexed may be opened from a result). */
  isIndexed(p: string): boolean {
    return !!this.store.file_(path.resolve(p)) && !!this.covered(path.resolve(p));
  }

  private changed(): void {
    if (this.emitTimer || !this.deps.emit) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      try {
        this.deps.emit?.(this.status());
      } catch {}
    }, 1000);
    this.emitTimer.unref?.();
  }

  // ───────────── scanning ─────────────

  /** Walk every folder, queue what changed, drop what's gone. One scan at a time. */
  rescan(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.scanning) return this.scanning;
    this.scanning = this.scan()
      .catch((e) => {
        this.lastError = errMsg(e);
        this.deps.log.warn("file index scan failed", { err: this.lastError });
      })
      .finally(() => {
        this.scanning = null;
        this.changed();
      });
    return this.scanning;
  }

  private async scan(): Promise<void> {
    if (!this.cfg.folders.length) {
      this.state = "off";
      return;
    }
    this.state = "scanning";
    this.changed();
    this.projects.clear();
    this.ocrOn = !!this.deps.ocr && (await this.deps.ocr.available().catch(() => false));
    let total = 0;
    let online = 0;
    for (const folder of this.cfg.folders) {
      if (this.stopped) return;
      const known = this.store.filesIn(folder);
      const seen = new Set<string>();
      const found: Found[] = [];
      try {
        await this.walk(folder, folder, found);
      } catch (e) {
        // A folder that's gone (unplugged drive) keeps its index until it's removed from the list.
        this.deps.log.debug("file index: folder unreadable", { folder, err: errMsg(e) });
        continue;
      }
      // Online-only files are never opened (that would download them); what was read while they were on the PC stays.
      const local: Found[] = [];
      for (const f of found) {
        if (!f.online) local.push(f);
        else {
          online++;
          if (known.has(f.p.toLowerCase())) seen.add(f.p.toLowerCase());
        }
      }
      // Too many files: keep the most recently changed.
      local.sort((a, b) => b.mtime - a.mtime);
      const room = Math.max(0, MAX_FILES - total);
      for (const f of local.slice(0, room)) {
        const key = f.p.toLowerCase();
        seen.add(key);
        const k = known.get(key);
        if (!k || k.size !== f.size || Math.abs(k.mtime - f.mtime) > 1500 || (this.ocrOn && k.error === NO_TEXT_SCAN)) this.queue.set(f.p, folder);
      }
      total += Math.min(local.length, room);
      for (const [key, row] of known) {
        if (!seen.has(key)) this.store.removeFile(this.pathOf(row.id) ?? key);
      }
    }
    this.onlineOnly = online;
    this.lastScanAt = Date.now();
    this.lastError = undefined;
    this.state = this.queue.size ? "indexing" : "idle";
    void this.pump();
  }

  private pathOf(id: number): string | undefined {
    return (this.store.sql.prepare("SELECT path FROM files WHERE id = ?").get(id) as { path: string } | undefined)?.path;
  }

  private async walk(dir: string, folder: string, out: Found[]): Promise<void> {
    const d = await fs.promises.opendir(dir);
    const entries: fs.Dirent[] = [];
    for await (const e of d) {
      if (this.stopped) return;
      entries.push(e);
      if (entries.length % 200 === 0) await yieldNow();
    }
    // A code project (its own .git: a folder, or a file in a worktree) below the picked folder is left out whole.
    if (path.resolve(dir).toLowerCase() !== path.resolve(folder).toLowerCase()) {
      const project = entries.some((e) => e.name.toLowerCase() === ".git");
      this.projects.set(path.resolve(dir).toLowerCase(), project);
      if (project && !this.cfg.includeCode) return;
    }
    let n = 0;
    const subdirs: string[] = [];
    for (const e of entries) {
      if (this.stopped) return;
      if (++n % 200 === 0) await yieldNow();
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!skipDir(e.name) && !this.cfg.exclude.some((x) => path.isAbsolute(x) && isInside(full, x))) subdirs.push(full);
        continue;
      }
      if (!e.isFile() || isExcludedPath(full, folder, this.cfg.exclude, this.ocrOn)) continue;
      try {
        const st = await this.stat(full);
        if (st.size === 0 || st.size > maxBytes(path.extname(full).toLowerCase())) continue;
        out.push({ p: full, mtime: st.mtimeMs, size: st.size, ...(this.online(st, full) ? { online: true } : {}) });
      } catch {}
      if (out.length > MAX_FILES * 2) return;
    }
    for (const s of subdirs) {
      try {
        await this.walk(s, folder, out);
      } catch {} // a folder we may not read
    }
  }

  // ───────────── watching ─────────────

  private watchAll(): void {
    this.unwatch();
    if (this.deps.watch === false || this.stopped) return;
    for (const folder of this.cfg.folders) {
      try {
        const w = fs.watch(folder, { recursive: true, persistent: false }, (_ev, name) => {
          if (name) this.touch(path.join(folder, String(name)));
        });
        w.on("error", () => {}); // a folder that disappears; the next scan sorts it out
        this.watchers.push(w);
      } catch (e) {
        this.deps.log.debug("file index: can't watch", { folder, err: errMsg(e) });
      }
    }
  }

  private unwatch(): void {
    for (const w of this.watchers) {
      try {
        w.close();
      } catch {}
    }
    this.watchers = [];
  }

  /** A path changed (from the watcher): look at it a few seconds later, once saving has settled. */
  touch(p: string): void {
    this.touched.add(p);
    if (this.touchTimer) return;
    this.touchTimer = setTimeout(() => {
      this.touchTimer = null;
      const paths = [...this.touched];
      this.touched.clear();
      void this.recheck(paths);
    }, 3000);
    this.touchTimer.unref?.();
  }

  async recheck(paths: string[]): Promise<void> {
    for (const p of paths) {
      let st: StatLike | null = null;
      try {
        st = await this.stat(p);
      } catch {}
      if (!st) {
        // Gone: the file, or a folder with files in it.
        if (!this.store.removeFile(p)) {
          const rows = this.store.sql.prepare("SELECT path FROM files WHERE lower(path) LIKE ?").all(`${p.toLowerCase().replace(/[\\/]+$/, "")}${path.sep}%`) as { path: string }[];
          for (const r of rows) this.store.removeFile(r.path);
        }
        this.queue.delete(p);
        continue;
      }
      if (st.isDirectory() || path.basename(p).toLowerCase() === ".git") {
        void this.rescan(); // a folder moved or copied in (or a project made): a scan finds what's inside
        continue;
      }
      const folder = this.covered(p);
      if (!folder || !st.isFile() || st.size === 0 || st.size > maxBytes(path.extname(p).toLowerCase())) {
        if (this.store.file_(p)) this.store.removeFile(p);
        continue;
      }
      if (this.online(st, p)) continue; // freed up to the cloud: keep what was read, never download it
      const row = this.store.file_(p);
      if (!row || row.size !== st.size || Math.abs(Number(row.mtime) - st.mtimeMs) > 1500) this.queue.set(p, folder);
    }
    this.changed();
    void this.pump();
  }

  // ───────────── reading and embedding ─────────────

  private async idle(): Promise<boolean> {
    while (!this.stopped && this.deps.busy()) {
      if (this.state !== "waiting") {
        this.state = "waiting";
        this.changed();
      }
      await new Promise<void>((r) => {
        this.wake = r;
        setTimeout(r, BUSY_RETRY_MS).unref?.();
      });
      this.wake = null;
    }
    return !this.stopped;
  }

  /** Read queued files, then embed chunks that have no vector yet. One pump at a time. */
  async pump(): Promise<void> {
    if (this.pumping || this.stopped) return;
    this.pumping = true;
    try {
      while (this.queue.size) {
        if (!(await this.idle())) return;
        this.state = "indexing";
        const [p, folder] = this.queue.entries().next().value as [string, string];
        this.queue.delete(p);
        this.current = p;
        this.changed();
        await this.indexFile(p, folder);
        this.current = undefined;
        await sleep(this.deps.gapMs ?? 120);
      }
      await this.embedPending();
    } finally {
      this.pumping = false;
      this.current = undefined;
      if (!this.stopped) {
        this.state = !this.cfg.folders.length ? "off" : this.queue.size ? "indexing" : "idle";
        this.changed();
        if (this.queue.size) void this.pump();
      }
    }
  }

  async indexFile(p: string, folder: string): Promise<void> {
    let st: StatLike;
    try {
      st = await this.stat(p);
    } catch {
      this.store.removeFile(p);
      return;
    }
    if (this.online(st, p)) return; // never read (download) an online-only file
    // Already read as it is now (a scan that overlapped the read queued it again): don't read (or OCR) it twice.
    const had = this.store.file_(p);
    if (had && had.size === st.size && Math.abs(Number(had.mtime) - st.mtimeMs) <= 1500 && !(this.ocrOn && had.error === NO_TEXT_SCAN)) return;
    const ext = path.extname(p).toLowerCase();
    const row = { path: p, folder, mtime: st.mtimeMs, size: st.size };
    try {
      if (IMAGE_EXT.has(ext)) {
        if (!this.ocrOn) return;
        const text = await this.ocrWhileIdle(p, folder);
        if (text === null) return; // the user started something: read again later
        const chunks = chunkText(text, ext);
        // A picture without words is still remembered (no error), so it isn't read again until it changes.
        this.store.putFile({ ...row, note: chunks.length ? "Picture, text read by OCR" : "Picture, no text in it" }, chunks);
        return;
      }
      const buf = await fs.promises.readFile(p);
      let ex = await (this.deps.extract ?? ((n, b) => extractFile(n, "", b)))(path.basename(p), buf);
      const pages = Number(/^PDF, (\d+) page/.exec(ex.note ?? "")?.[1] ?? 0);
      let ocrEmpty = false;
      if (ext === ".pdf" && this.ocrOn && looksScanned(ex.text, pages)) {
        const text = await this.ocrWhileIdle(p, folder);
        if (text === null) return;
        const bare = (t: string) => t.replace(/\[Page \d+\]/g, "").trim().length;
        if (bare(text) > bare(ex.text)) {
          ex = { ...ex, text, note: `PDF, ${pages} page${pages === 1 ? "" : "s"}, text read by OCR${pages > OCR_MAX_PAGES ? ` (the first ${OCR_MAX_PAGES} pages)` : ""}` };
        } else ocrEmpty = true;
      }
      const chunks = chunkText(ex.text, ext);
      if (!chunks.length) {
        const error = ocrEmpty ? "No text in it, even with OCR" : ex.note?.includes("no text layer") ? NO_TEXT_SCAN : "No text in it";
        this.store.putFile({ ...row, error, ...(ex.note ? { note: ex.note } : {}) }, []);
        return;
      }
      this.store.putFile({ ...row, ...(ex.note ? { note: ex.note } : {}) }, chunks);
    } catch (e) {
      if (this.stopped) return;
      this.store.putFile({ ...row, error: errMsg(e).slice(0, 200) }, []);
    }
  }

  /** OCR one file, stopped (null, and queued again) as soon as the user starts using Argus or the index stops. */
  private async ocrWhileIdle(p: string, folder: string): Promise<string | null> {
    const ocr = this.deps.ocr;
    if (!ocr) return "";
    const ac = new AbortController();
    const check = setInterval(() => (this.stopped || this.deps.busy()) && ac.abort(), 500);
    check.unref?.();
    try {
      return await ocr.read(p, { signal: ac.signal });
    } catch (e) {
      if (!ac.signal.aborted) throw e;
      if (!this.stopped) this.queue.set(p, folder);
      return null;
    } finally {
      clearInterval(check);
    }
  }

  private async embedPending(): Promise<void> {
    const embed = this.deps.embed;
    if (!embed || Date.now() < this.embedRetryAt) return;
    const model = this.deps.embedModel();
    for (;;) {
      if (this.queue.size || !(await this.idle())) return;
      const batch = this.store.unembedded(model, EMBED_BATCH);
      if (!batch.length) {
        this.keywordOnly = false;
        return;
      }
      this.state = "indexing";
      let vecs: number[][];
      try {
        // embeddinggemma reads up to 2k tokens; a chunk is ~300.
        vecs = await embed(batch.map((b) => b.text));
      } catch (e) {
        this.keywordOnly = true;
        this.embedRetryAt = Date.now() + EMBED_RETRY_MS;
        this.deps.log.debug("file index: embeddings unavailable, keyword search only for now", { err: errMsg(e) });
        const t = setTimeout(() => void this.pump(), EMBED_RETRY_MS);
        t.unref?.();
        this.timers.push(t);
        return;
      }
      this.store.setVectors(
        model,
        batch.map((b, i) => ({ id: b.id, vec: vecs[i] ?? [] })).filter((x) => x.vec.length),
      );
      this.keywordOnly = false;
      this.changed();
      await sleep(EMBED_GAP_MS);
    }
  }

  // ───────────── search ─────────────

  /** Hybrid search: keyword, meaning and file-name ranks fused (RRF); at most 2 chunks per file. */
  async search(query: string, k = 5, opts: { folder?: string } = {}): Promise<SearchHit[]> {
    const q = query.trim();
    if (!q) return [];
    const wide = Math.max(30, k * 6);
    const lists: { via: SearchHit["via"][number]; ids: number[] }[] = [];
    lists.push({ via: "keyword", ids: this.store.keyword(q, wide).map((h) => h.chunkId) });
    lists.push({ via: "name", ids: this.store.byName(q, 10).map((h) => h.chunkId) });
    if (this.deps.embed && this.store.counts().embedded) {
      try {
        const [qv] = await this.deps.embed([q]);
        if (qv?.length) lists.push({ via: "meaning", ids: this.store.semantic(qv, this.deps.embedModel(), wide).map((h) => h.chunkId) });
        this.scheduleRelease();
      } catch {
        // keyword only this time
      }
    }
    const score = new Map<number, { s: number; via: Set<SearchHit["via"][number]> }>();
    for (const l of lists) {
      const w = l.via === "name" ? 0.8 : 1;
      l.ids.forEach((id, rank) => {
        const e = score.get(id) ?? { s: 0, via: new Set() };
        e.s += w / (RRF_K + rank + 1);
        e.via.add(l.via);
        score.set(id, e);
      });
    }
    const ranked = [...score.entries()].sort((a, b) => b[1].s - a[1].s);
    const rows = this.store.chunks(ranked.slice(0, wide).map(([id]) => id));
    const perFile = new Map<number, number>();
    const out: SearchHit[] = [];
    for (const [id, e] of ranked) {
      const r = rows.get(id);
      if (!r) continue;
      if (opts.folder && !isInside(r.path, opts.folder)) continue;
      const n = perFile.get(r.fileId) ?? 0;
      if (n >= 2) continue;
      perFile.set(r.fileId, n + 1);
      out.push({ ...r, score: e.s, via: [...e.via] });
      if (out.length >= k) break;
    }
    return out;
  }

  private scheduleRelease(): void {
    if (this.releaseTimer) clearTimeout(this.releaseTimer);
    this.releaseTimer = setTimeout(() => this.store.release(), RELEASE_MS);
    this.releaseTimer.unref?.();
  }
}
