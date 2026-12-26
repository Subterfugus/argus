/**
 * Automatic backups of jarvis.db (chats, memories, lists, calendar, timers, paired devices: everything lives in that
 * one SQLite file), plus a few small files kept beside it: mail\state.json (rules, triage, cursors), mail\accounts.json
 * (the mail sign-ins) and tls\ (this PC's pairing identity). Other secrets (the Google voice key, the local token,
 * sign-in folders) are not copied.
 *
 * - Once a day (checked hourly, skipped while a reply is running, retried later) and on "Back up now": SQLite's online
 *   backup (node:sqlite backup(), page by page off the main thread), so a reply is never blocked and the copy is
 *   consistent. Not VACUUM INTO: that may renumber rowids, which the chat-search indexes key on (db.ts v6).
 * - Before a schema migration (db.ts): the WAL is checkpointed and the file copied, at startup before anything runs.
 * - Every new copy must pass `PRAGMA quick_check`; a copy that doesn't is deleted and nothing older is rotated out.
 * - Kept in <data dir>\backups: the newest 7 daily ones, one a week for the 4 weeks before those, and each manual,
 *   before-restore and before-update copy up to its own cap (KEEP). Skipped when the disk is nearly full.
 * - Optionally copied to a second folder too (another drive, OneDrive; <data dir>\backup-settings.json, set in
 *   Settings → Backups), pruned the same way. The mail sign-ins and the pairing key never go there.
 * - Restore: the chosen copy must open and pass an integrity check; the current database is backed up first; the copy
 *   is staged as restore-pending.db and core restarts (its own clean shutdown; the desktop's supervisor starts it
 *   again). The swap happens on the next start, before the database is opened (applyPendingRestore), so a file in use
 *   is never replaced. The desktop app can stage one too while core can't start (a damaged database,
 *   core_proc.rs). The live paired devices and remembered tool grants are carried into the restored copy (a revoked
 *   phone stays revoked, one paired since the backup keeps working); the side files are restored only where the
 *   live ones are missing or unreadable.
 */
import fs from "node:fs";
import { fileWork } from "./file-work.ts";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import type { BackupInfo, BackupRestoreResult } from "@jarvis/protocol";
import type { Db, Row } from "./db.ts";
import type { Client, Hub } from "./server.ts";
import { freeDiskMiB } from "./hardware.ts";
import type { Logger } from "./util/log.ts";
import { errMsg } from "./util/misc.ts";

/** How many of each kind are kept (daily: the newest 7, then `weekly` older ones, one per week). */
export const KEEP = { daily: 7, weekly: 4, manual: 10, "before-restore": 5, "before-update": 5 } as const;
/** The newest daily copies kept (older code and tests). */
export const BACKUP_KEEP = KEEP.daily;
const DAY_MS = 24 * 3600_000;
const WEEK_MS = 7 * DAY_MS;
const MiB = 1024 * 1024;
/** Free space a backup must leave on the disk, on top of its own size. */
const DISK_RESERVE_MiB = 1024;
const PENDING = "restore-pending.db";
const PENDING_INFO = "restore-pending.json";
const REJECTED = "restore-rejected.db";
const SETTINGS_FILE = "backup-settings.json";
const NAME_RE = /^jarvis-(\d{8})-(\d{6})-(daily|manual|before-update|before-restore)\.db$/;
const LAST_RESTORE_META = "backup.lastRestore";

/** Files beside jarvis.db that a backup carries (in <name>.files). `mirror: false` = never into the second folder. */
const SIDE_FILES: { rel: string; mirror: boolean; json?: boolean; group?: string }[] = [
  { rel: "mail/state.json", mirror: true, json: true },
  { rel: "mail/accounts.json", mirror: false, json: true },
  { rel: "tls/key.pem", mirror: false, group: "tls" },
  { rel: "tls/cert.pem", mirror: false, group: "tls" },
];

export const backupsDir = (dataDir: string) => path.join(dataDir, "backups");
const filesDir = (dir: string, name: string) => path.join(dir, `${name}.files`);

function stamp(t: number): string {
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

/** "jarvis-20261122-031500-daily.db" → its time and kind (null for any other file). */
export function parseBackupName(name: string): { at: number; kind: BackupInfo["kind"] } | null {
  const m = NAME_RE.exec(name);
  if (!m) return null;
  const [d, t] = [m[1]!, m[2]!];
  const at = Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8), +t.slice(0, 2), +t.slice(2, 4), +t.slice(4, 6));
  // Only a real time: "20261340-250000" would otherwise roll over into another day.
  return Number.isFinite(at) && stamp(at) === `${d}-${t}` ? { at, kind: m[3] as BackupInfo["kind"] } : null;
}

/** A new backup file name; never one that exists (two in the same second get a later second). */
function newName(dir: string, kind: BackupInfo["kind"], now = Date.now()): string {
  for (let t = now; ; t += 1000) {
    const n = `jarvis-${stamp(t)}-${kind}.db`;
    if (!fs.existsSync(path.join(dir, n))) return n;
  }
}

/** Backups in `dir`, newest first. */
export function listBackups(dir: string): BackupInfo[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: BackupInfo[] = [];
  for (const name of names) {
    const p = parseBackupName(name);
    if (!p) continue;
    try {
      out.push({ name, at: p.at, kind: p.kind, bytes: fs.statSync(path.join(dir, name)).size });
    } catch {}
  }
  return out.sort((a, b) => b.at - a.at || b.name.localeCompare(a.name));
}

/** Monday-based week number (UTC) of `t`. */
const weekOf = (t: number) => Math.floor((t - Date.UTC(1970, 0, 5)) / WEEK_MS);

/** The names to keep from `list` (any order): see KEEP. */
export function keepSet(list: BackupInfo[]): Set<string> {
  const sorted = [...list].sort((a, b) => b.at - a.at || b.name.localeCompare(a.name));
  const keep = new Set<string>();
  const daily = sorted.filter((b) => b.kind === "daily");
  const weeks = new Set<number>();
  for (const b of daily.slice(0, KEEP.daily)) {
    keep.add(b.name);
    weeks.add(weekOf(b.at));
  }
  let weekly = 0;
  for (const b of daily.slice(KEEP.daily)) {
    if (weekly >= KEEP.weekly) break;
    const w = weekOf(b.at);
    if (weeks.has(w)) continue;
    weeks.add(w);
    keep.add(b.name);
    weekly++;
  }
  for (const kind of ["manual", "before-restore", "before-update"] as const) for (const b of sorted.filter((x) => x.kind === kind).slice(0, KEEP[kind])) keep.add(b.name);
  return keep;
}

/** Remove what keepSet doesn't keep (never `protect`), with its side files. */
export function pruneBackups(dir: string, protect?: string, restoring?: string): void {
  const all = listBackups(dir);
  const keep = keepSet(all);
  for (const b of all) {
    if (keep.has(b.name) || b.name === protect || b.name === restoring) continue;
    try {
      fs.rmSync(path.join(dir, b.name), { force: true });
      fs.rmSync(filesDir(dir, b.name), { recursive: true, force: true });
    } catch {}
  }
}

function dbBytes(file: string): number {
  let n = 0;
  for (const f of [file, `${file}-wal`]) {
    try {
      n += fs.statSync(f).size;
    } catch {}
  }
  return n;
}

/** Throws a readable error when the disk is too full for a copy of `file`. */
function checkDisk(dir: string, file: string): void {
  const free = freeDiskMiB(dir);
  const need = dbBytes(file) / MiB + DISK_RESERVE_MiB;
  if (free !== null && free < need) throw new Error(`Not enough free disk space for a backup (${(free / 1024).toFixed(1)} GB free).`);
}

/** SQLite's quick check of a closed copy; the problem (or null when it is fine). */
export function quickCheck(file: string): string | null {
  let sql: DatabaseSync | null = null;
  try {
    sql = new DatabaseSync(file, { readOnly: true });
    const rows = sql.prepare("PRAGMA quick_check").all() as { quick_check: string }[];
    return rows.length === 1 && rows[0]!.quick_check === "ok" ? null : String(rows[0]?.quick_check ?? "failed").slice(0, 160);
  } catch (e) {
    return errMsg(e).slice(0, 160);
  } finally {
    try {
      sql?.close();
    } catch {}
  }
}

/**
 * Check that `file` is an Argus database this version can open: it opens, passes SQLite's integrity check, and isn't
 * from a newer Argus. Throws a readable error otherwise.
 */
export function verifyBackup(file: string, schemaVersion: number): void {
  let sql: DatabaseSync | null = null;
  try {
    sql = new DatabaseSync(file, { readOnly: true });
    const rows = sql.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[];
    if (rows.length !== 1 || rows[0]!.integrity_check !== "ok") throw new Error("That backup is damaged (it fails SQLite's integrity check).");
    const v = sql.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string } | undefined;
    if (!v) throw new Error("That file isn't an Argus database.");
    if (Number(v.value) > schemaVersion) throw new Error("That backup was made by a newer Argus. Update Argus first.");
  } catch (e) {
    if (/damaged|isn't an Argus|newer Argus/.test(errMsg(e))) throw e;
    throw new Error(`That backup can't be opened: ${errMsg(e).slice(0, 160)}`);
  } finally {
    try {
      sql?.close();
    } catch {}
  }
}

/** Copy the side files that exist into `<dir>/<name>.files` (`mirrorOnly`: only those allowed in the second folder). */
function copySideFiles(dataDir: string, dest: string, mirrorOnly = false): void {
  for (const f of SIDE_FILES) {
    if (mirrorOnly && !f.mirror) continue;
    const src = path.join(dataDir, f.rel);
    try {
      if (!fs.statSync(src).isFile()) continue;
      fs.mkdirSync(path.dirname(path.join(dest, f.rel)), { recursive: true });
      fs.copyFileSync(src, path.join(dest, f.rel));
    } catch {}
  }
}

/** The quick check failed: drop the copy (and its files) and say so; nothing older is rotated out. */
function rejectCopy(dir: string, name: string, problem: string): never {
  fs.rmSync(path.join(dir, name), { force: true });
  fs.rmSync(filesDir(dir, name), { recursive: true, force: true });
  throw new Error(`The new backup failed SQLite's check (${problem}), so it wasn't kept and no older backup was removed. The database itself may be damaged.`);
}

/**
 * db.ts, before migrating an existing database: a plain copy after a full checkpoint (startup, nothing else writes).
 * Never throws: a failed copy is logged by the caller's console and the migration goes ahead (as before backups).
 */
export function backupBeforeMigration(sql: DatabaseSync, file: string): string | null {
  try {
    const dir = backupsDir(path.dirname(file));
    fs.mkdirSync(dir, { recursive: true });
    checkDisk(dir, file);
    sql.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const name = newName(dir, "before-update");
    fs.copyFileSync(file, path.join(dir, `${name}.part`));
    fs.renameSync(path.join(dir, `${name}.part`), path.join(dir, name));
    const bad = quickCheck(path.join(dir, name));
    if (bad) rejectCopy(dir, name, bad);
    copySideFiles(path.dirname(file), filesDir(dir, name));
    pruneBackups(dir, name);
    return name;
  } catch {
    return null;
  }
}

/** What happened to a staged restore at this start (none = there was none). */
export interface PendingRestoreResult {
  result: "restored" | "none" | "failed";
  /** The backup's name, when known (restore-pending.json). */
  name?: string;
  at: number;
  /** Why it failed (readable). */
  error?: string;
  /** True only if both live lists were carried over, even when they were empty. */
  carried?: boolean;
  carriedLists?: BackupRestoreResult["carriedLists"];
  /** Side files filled in from the backup (missing or unreadable ones). */
  files?: string[];
}

/** Columns two tables share (so an older backup's table takes the live rows it has room for). */
function sharedColumns(a: DatabaseSync, b: DatabaseSync, table: string): string[] {
  const cols = (s: DatabaseSync) => (s.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  const inB = new Set(cols(b));
  return cols(a).filter((c) => inB.has(c));
}

/**
 * The restored copy gets the live database's paired devices and remembered tool grants: a device revoked after the
 * backup stays revoked, one paired since keeps working, a grant taken back stays taken back. If one live
 * table is missing or damaged the backup's list stands for that table alone.
 */
function carryLiveTrust(live: string, pending: string): NonNullable<BackupRestoreResult["carriedLists"]> {
  const fallback = { devices: false, grants: false };
  if (!fs.existsSync(live)) return fallback;
  let src: DatabaseSync | null = null;
  let dst: DatabaseSync | null = null;
  try {
    src = new DatabaseSync(live, { readOnly: true });
    dst = new DatabaseSync(pending);
    const carried = { ...fallback };
    dst.exec("BEGIN");
    try {
      for (const table of ["devices", "tool_grants"]) {
        let cols: string[];
        let rows: Row[];
        try {
          cols = sharedColumns(src, dst, table);
          if (!cols.length) continue; // Includes a zero-byte file, which SQLite opens as an empty database.
          // A lost page can mean a short read with no error. Check the table before trusting even an empty list.
          const check = src.prepare(`PRAGMA quick_check(${table})`).all() as { quick_check: string }[];
          if (check.length !== 1 || check[0].quick_check !== "ok") continue;
          rows = src.prepare(`SELECT ${cols.join(", ")} FROM ${table}`).all();
        } catch {
          continue;
        }
        dst.exec(`DELETE FROM ${table}`);
        const ins = dst.prepare(`INSERT INTO ${table}(${cols.join(", ")}) VALUES(${cols.map(() => "?").join(", ")})`);
        for (const r of rows) ins.run(...cols.map((c) => r[c]!));
        carried[table === "devices" ? "devices" : "grants"] = true;
      }
      dst.exec("COMMIT");
    } catch (e) {
      dst.exec("ROLLBACK");
      throw e;
    }
    dst.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    return carried;
  } catch {
    return fallback;
  } finally {
    try {
      dst?.close();
    } catch {}
    try {
      src?.close();
    } catch {}
  }
}

const readable = (file: string, json?: boolean): boolean => {
  try {
    const text = fs.readFileSync(file, "utf8");
    if (json) JSON.parse(text);
    return text.length > 0;
  } catch {
    return false;
  }
};

/** Put the backup's side files where the live ones are missing or unreadable (a tls pair only as a pair). */
function restoreSideFiles(dataDir: string, from: string): string[] {
  if (!fs.existsSync(from)) return [];
  const done: string[] = [];
  const groups = new Map<string, typeof SIDE_FILES>();
  for (const f of SIDE_FILES) {
    const g = f.group ?? f.rel;
    groups.set(g, [...(groups.get(g) ?? []), f]);
  }
  for (const files of groups.values()) {
    const liveOk = files.every((f) => readable(path.join(dataDir, f.rel), f.json));
    const backupOk = files.every((f) => readable(path.join(from, f.rel), f.json));
    if (liveOk || !backupOk) continue;
    try {
      for (const f of files) {
        const dest = path.join(dataDir, f.rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        if (fs.existsSync(dest)) fs.renameSync(dest, `${dest}.replaced`);
        fs.copyFileSync(path.join(from, f.rel), dest);
        done.push(f.rel);
      }
    } catch {}
  }
  return done;
}

/**
 * db.ts, before opening `file`: put a staged restore in place. The staged copy is checked first (the desktop app can
 * stage one without core); a bad one is set aside as restore-rejected.db. The live paired devices and grants are
 * carried into it; then the live database (and its -wal/-shm, which belong to it and would corrupt the restored copy)
 * is moved aside; if anything can't be moved, nothing changes and the restore waits for the next start.
 */
export function applyPendingRestore(file: string, schemaVersion: number): PendingRestoreResult {
  const dataDir = path.dirname(file);
  const pending = path.join(dataDir, PENDING);
  const infoFile = path.join(dataDir, PENDING_INFO);
  const at = Date.now();
  if (!fs.existsSync(pending)) {
    fs.rmSync(infoFile, { force: true });
    return { result: "none", at };
  }
  let name: string | undefined;
  try {
    const info = JSON.parse(fs.readFileSync(infoFile, "utf8")) as { name?: unknown };
    if (typeof info.name === "string" && NAME_RE.test(info.name)) name = info.name;
  } catch {}
  const base = { at, ...(name ? { name } : {}) };
  try {
    verifyBackup(pending, schemaVersion);
  } catch (e) {
    try {
      fs.rmSync(path.join(dataDir, REJECTED), { force: true });
      fs.renameSync(pending, path.join(dataDir, REJECTED));
    } catch {
      fs.rmSync(pending, { force: true });
    }
    fs.rmSync(infoFile, { force: true });
    return { ...base, result: "failed", error: errMsg(e) };
  }
  // The copy can't say what was done after it was made, so what it had waiting must not run again by itself: due
  // routines and calling reminders are skipped at the first start (timers.ts catchUp reads restore.routinesBefore),
  // waiting chat messages are held for the owner (QueuedMessage.held, chat.ts), and calls waiting on an unanswered
  // reminder are dropped. Marked in the staged copy before the swap, so a crash before that first start (or a second
  // restart) can't turn the restore into an ordinary restart that runs them.
  try {
    const staged = new DatabaseSync(pending);
    try {
      const has = (table: string) => !!staged.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
      staged.exec("BEGIN");
      staged.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES('restore.routinesBefore', ?)").run(String(at));
      // created_at 0: 1.19.0 (the installer the owner may go back to) knows no `held` and would send them; old ones it drops.
      if (has("chat_queue")) staged.prepare(`UPDATE chat_queue SET data = json_set(data, '$.view.held', json('true'), '$.heldAt', ?), created_at = 0 WHERE json_valid(data)`).run(at);
      if (has("reminder_calls")) staged.exec("DELETE FROM reminder_calls");
      staged.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      staged.close();
    }
  } catch (e) {
    return { ...base, result: "failed", error: `Could not pause the restored actions (${errMsg(e).slice(0, 120)}). Argus will retry at the next start.` };
  }
  const carriedLists = carryLiveTrust(file, pending);
  const carried = carriedLists.devices && carriedLists.grants;
  for (const s of ["-wal", "-shm"]) fs.rmSync(`${pending}${s}`, { force: true });
  const old = `${file}.replaced`;
  const side = [`${file}-wal`, `${file}-shm`];
  try {
    fs.rmSync(old, { force: true });
    for (const f of side) fs.rmSync(`${f}.replaced`, { force: true });
    if (fs.existsSync(file)) fs.renameSync(file, old);
    try {
      for (const f of side) if (fs.existsSync(f)) fs.renameSync(f, `${f}.replaced`);
      fs.renameSync(pending, file);
    } catch (e) {
      // Put the live database back as it was.
      for (const f of side) if (fs.existsSync(`${f}.replaced`) && !fs.existsSync(f)) fs.renameSync(`${f}.replaced`, f);
      if (fs.existsSync(old) && !fs.existsSync(file)) fs.renameSync(old, file);
      throw e;
    }
    for (const f of [old, ...side.map((s) => `${s}.replaced`)]) fs.rmSync(f, { force: true });
  } catch (e) {
    return { ...base, result: "failed", error: `The restored copy couldn't be put in place (${errMsg(e).slice(0, 120)}); Argus tries again at the next start.` };
  }
  fs.rmSync(infoFile, { force: true });
  const files = name ? restoreSideFiles(dataDir, filesDir(backupsDir(dataDir), name)) : [];
  // The picked copy was kept past its turn (BackupService.restore's safety copy may have pushed it out) only until its
  // side files were read: now the usual rotation applies (after the desktop's banner restore, which makes no safety
  // copy, that is only what the next backup would have pruned).
  if (name) {
    try {
      pruneBackups(backupsDir(dataDir));
    } catch {}
  }
  return { ...base, result: "restored", carried, carriedLists, ...(files.length ? { files } : {}) };
}

/** Leftovers of an interrupted copy (`*.part`) in the backups folder and the data dir. */
export function cleanPartials(dataDir: string): number {
  let n = 0;
  for (const dir of [backupsDir(dataDir), dataDir]) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const f of names) {
      if (!f.endsWith(".part") || !/^(jarvis-|restore-pending)/.test(f)) continue;
      try {
        fs.rmSync(path.join(dir, f), { force: true });
        n++;
      } catch {}
    }
  }
  return n;
}

export interface BackupSettings {
  /** A second folder every new backup is copied to (another drive, OneDrive); null = none. */
  mirrorDir: string | null;
}

export function readBackupSettings(dataDir: string): BackupSettings {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(dataDir, SETTINGS_FILE), "utf8")) as { mirrorDir?: unknown };
    return { mirrorDir: typeof s.mirrorDir === "string" && s.mirrorDir ? s.mirrorDir : null };
  } catch {
    return { mirrorDir: null };
  }
}

/** A second folder must be an absolute path that isn't the backups folder (or inside the data dir). */
export function checkMirrorDir(dir: string, dataDir: string): string {
  const d = path.resolve(dir.trim());
  if (!dir.trim() || !path.isAbsolute(dir.trim())) throw new Error("Pick a folder (a full path, like D:\\Backups).");
  if (/^\\\\[.?]\\/.test(d)) throw new Error("That isn't a folder.");
  const rel = path.relative(path.resolve(dataDir), d);
  if (!rel || (!rel.startsWith("..") && !path.isAbsolute(rel))) throw new Error("Pick a folder outside Argus's own data folder (another drive or OneDrive).");
  return d;
}

export interface BackupDeps {
  /** A reply is running: the daily backup waits (it never holds a turn up, but it needn't compete with one). */
  busy?: () => boolean;
  /** Stop core cleanly so it starts again (the desktop's supervisor restarts it); absent = the user restarts. */
  restart?: () => void;
  schemaVersion: number;
}

export interface MirrorStatus {
  dir: string | null;
  /** When the newest copy reached it. */
  lastAt: number | null;
  lastError: string | null;
}

export class BackupService {
  readonly dir: string;
  private dataDir: string;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<BackupInfo> | null = null;
  private restoring?: string;
  /** ADDITIVE (system monitor): why the last daily backup failed; null once one succeeds. */
  lastError: string | null = null;
  private mirrorError: string | null = null;
  private mirrorAt: number | null = null;

  constructor(
    private db: Db,
    private file: string,
    private log: Logger,
    private d: BackupDeps,
  ) {
    this.dataDir = path.dirname(file);
    this.dir = backupsDir(this.dataDir);
    const partials = cleanPartials(this.dataDir);
    if (partials) log.info("removed unfinished backup copies", { count: partials });
    const r = db.restoreInfo;
    if (db.restore === "restored") log.warn("restored the database from a backup", { name: r?.name, carriedLists: r?.carriedLists, files: r?.files });
    else if (db.restore === "failed") log.error("couldn't restore the backup", { name: r?.name, err: r?.error });
    if (r && r.result !== "none") {
      try {
        db.setMeta(LAST_RESTORE_META, JSON.stringify(r));
      } catch {}
    }
    if (db.migrationBackup) log.info("backed up the database before updating it", { name: db.migrationBackup });
  }

  list(): BackupInfo[] {
    return listBackups(this.dir);
  }

  /** The last restore that was attempted at a start (shown in Settings → Backups), or null. */
  lastRestore(): PendingRestoreResult | null {
    try {
      const v = this.db.getMeta(LAST_RESTORE_META);
      return v ? (JSON.parse(v) as PendingRestoreResult) : null;
    } catch {
      return null;
    }
  }

  settings(): BackupSettings {
    return readBackupSettings(this.dataDir);
  }

  mirror(): MirrorStatus {
    const dir = this.settings().mirrorDir;
    return { dir, lastAt: dir ? (this.mirrorAt ?? listBackups(dir)[0]?.at ?? null) : null, lastError: dir ? this.mirrorError : null };
  }

  /** Set (or clear, null) the second folder; the newest backup is copied there at once. */
  async setMirror(dir: string | null): Promise<MirrorStatus> {
    const mirrorDir = dir === null || dir.trim() === "" ? null : checkMirrorDir(dir, this.dataDir);
    if (mirrorDir) {
      try {
        fs.mkdirSync(mirrorDir, { recursive: true });
        fs.accessSync(mirrorDir, fs.constants.W_OK);
      } catch (e) {
        throw new Error(`Argus can't write to that folder: ${errMsg(e).slice(0, 120)}`);
      }
    }
    const tmp = path.join(this.dataDir, `${SETTINGS_FILE}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify({ mirrorDir }, null, 2));
    fs.renameSync(tmp, path.join(this.dataDir, SETTINGS_FILE));
    this.mirrorError = null;
    this.mirrorAt = null;
    this.log.info("second backup folder", { set: !!mirrorDir });
    const newest = this.list()[0];
    if (mirrorDir && newest) await this.copyToMirror(newest.name);
    return this.mirror();
  }

  /** Copy one backup (and its mirror-safe side files) to the second folder and prune it. Never throws. */
  private async copyToMirror(name: string): Promise<void> {
    const dir = this.settings().mirrorDir;
    if (!dir) return;
    try {
      fs.mkdirSync(dir, { recursive: true });
      const part = path.join(dir, `${name}.part`);
      await fs.promises.copyFile(path.join(this.dir, name), part);
      fs.renameSync(part, path.join(dir, name));
      copySideFiles(this.dataDir, filesDir(dir, name), true);
      pruneBackups(dir, name);
      this.mirrorError = null;
      this.mirrorAt = parseBackupName(name)?.at ?? Date.now();
    } catch (e) {
      this.mirrorError = `Couldn't copy the backup to the second folder: ${errMsg(e).slice(0, 140)}`;
      this.log.warn("second backup folder copy failed", { err: errMsg(e) });
    }
  }

  /** The daily check: first a few minutes after start, then hourly. */
  start(firstMs = 3 * 60_000): void {
    if (this.timer) return;
    const tick = () => {
      this.timer = setTimeout(tick, 3600_000);
      this.timer.unref?.();
      void this.daily();
    };
    this.timer = setTimeout(tick, firstMs);
    this.timer.unref?.();
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** A backup if the newest daily one is a day old (or there is none). Never throws. */
  async daily(now = Date.now()): Promise<BackupInfo | null> {
    const last = this.list().find((b) => b.kind === "daily");
    if (last && now - last.at < DAY_MS) return null;
    if (this.d.busy?.() || this.restoring) return null; // next hour
    try {
      const b = await this.backupNow("daily");
      this.lastError = null;
      return b;
    } catch (e) {
      this.log.warn("daily backup skipped", { err: errMsg(e) });
      this.lastError = errMsg(e);
      return null;
    }
  }

  /** Write a consistent copy now (one at a time; a second request waits for the first and gets its result). */
  backupNow(kind: BackupInfo["kind"] = "manual"): Promise<BackupInfo> {
    if (this.running) return this.running;
    this.running = this.write(kind).finally(() => (this.running = null));
    return this.running;
  }

  private async write(kind: BackupInfo["kind"]): Promise<BackupInfo> {
    fs.mkdirSync(this.dir, { recursive: true });
    checkDisk(this.dir, this.file);
    const name = newName(this.dir, kind);
    const part = path.join(this.dir, `${name}.part`);
    const t0 = performance.now();
    try {
      await backup(this.db.sql, part, { rate: 200 });
      // Keep an in-progress check out of the list of restorable backups.
      const bad = await fileWork({ kind: "check", file: part }, () => quickCheck(part));
      if (bad) {
        this.log.error("new backup failed its check; kept the older ones", { name, problem: bad });
        throw new Error("The new backup failed SQLite's check (" + bad + "). The database itself may be damaged. No older backup was removed.");
      }
      fs.renameSync(part, path.join(this.dir, name));
    } catch (e) {
      fs.rmSync(part, { force: true });
      throw new Error(`The backup failed: ${errMsg(e).slice(0, 160)}`);
    }
    copySideFiles(this.dataDir, filesDir(this.dir, name));
    // The selected copy's side files are needed until applyPendingRestore has read them.
    pruneBackups(this.dir, name, this.restoring);
    const info = this.list().find((b) => b.name === name) ?? { name, kind, at: parseBackupName(name)!.at, bytes: 0 };
    this.log.info("database backed up", { name, kind, bytes: info.bytes, ms: Math.round(performance.now() - t0) });
    await this.copyToMirror(name);
    return info;
  }

  /**
   * Restore `name`: verify it, back up the current database, stage the copy and restart core. The swap itself happens
   * on the next start. Returns whether core is restarting by itself.
   */
  async restore(name: string): Promise<{ restarting: boolean }> {
    if (typeof name !== "string" || !NAME_RE.test(name)) throw new Error("Pick a backup from the list.");
    const src = path.join(this.dir, name);
    if (!fs.existsSync(src)) throw new Error("That backup isn't there any more.");
    if (this.restoring) throw new Error("A restore is already under way.");
    this.restoring = name;
    const staged = path.join(this.dataDir, PENDING);
    const info = path.join(this.dataDir, PENDING_INFO);
    try {
      verifyBackup(src, this.d.schemaVersion);
      // Staged first, so pruning after the safety copy below can't remove the one being restored.
      fs.copyFileSync(src, `${staged}.part`);
      fs.renameSync(`${staged}.part`, staged);
      fs.writeFileSync(info, JSON.stringify({ name, source: "core", at: Date.now() }));
      if (this.running) await this.running;
      await this.backupNow("before-restore");
    } catch (e) {
      fs.rmSync(staged, { force: true });
      fs.rmSync(`${staged}.part`, { force: true });
      fs.rmSync(info, { force: true });
      this.restoring = undefined;
      throw e;
    }
    this.log.warn("restoring a backup; restarting core", { name });
    if (!this.d.restart) return { restarting: false };
    // After the reply has gone out.
    setTimeout(() => this.d.restart!(), 400).unref?.();
    return { restarting: true };
  }
}

/**
 * backups.list / backups.create / backups.restore: the desktop app on this PC, and a paired PC while
 * Settings.trustPcs is on (`admin`); never a phone. backups.setMirror (where copies go) only from this PC's own
 * desktop app (`local`): a paired PC must not pick a folder (or a network share) on this one.
 */
export function registerBackupRpc(h: Hub, svc: BackupService, admin: (c: Client) => void, local: (c: Client) => void = admin): void {
  h.rpc("backups.list", (_p, c) => (admin(c), { backups: svc.list(), lastError: svc.lastError, lastRestore: svc.lastRestore(), mirror: svc.mirror() }));
  h.rpc("backups.create", (_p, c) => (admin(c), svc.backupNow("manual")));
  h.rpc("backups.restore", (p, c) => (admin(c), svc.restore(String(p?.name ?? ""))));
  h.rpc("backups.setMirror", (p, c) => {
    local(c);
    const dir = p?.dir;
    return svc.setMirror(typeof dir === "string" ? dir : null);
  });
}
