/**
 * Watchers' tables. Created here (not in db.ts's migrations) so the module stays independent of their order, as
 * errands.ts does. `state_json` holds the kind's own state plus the last value shown; hits are kept 30 days for
 * the briefing and the UI; notices the engine held back wait in `watcher_held` until delivered or expired.
 */
import type { Db } from "../db.ts";
import type { WatcherHit, WatcherKind, WatcherNotice, WatcherStatus } from "./types.ts";

export const HITS_KEEP_MS = 30 * 86400_000;

export interface WatcherRow {
  id: string;
  kind: WatcherKind;
  label: string;
  spec_json: string;
  state_json: string;
  status: WatcherStatus;
  interval_ms: number;
  next_at: number;
  fails: number;
  last_checked: number | null;
  last_note: string | null;
  created_at: number;
}

/** What state_json holds. */
export interface StoredState {
  s: unknown;
  value?: string;
  /** The label was made up (a hostname), so a better one from the page may replace it. */
  autoLabel?: boolean;
  /** Normalised target, to spot duplicates. */
  target: string;
  lastError?: string;
}

interface HitRow {
  id: string;
  watcher_id: string;
  kind: WatcherKind;
  at: number;
  title: string;
  body: string;
  url: string | null;
  key: string | null;
}

export class WatcherStore {
  constructor(private db: Db) {
    db.sql.exec(`CREATE TABLE IF NOT EXISTS watchers (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, label TEXT NOT NULL, spec_json TEXT NOT NULL, state_json TEXT NOT NULL,
      status TEXT NOT NULL, interval_ms INTEGER NOT NULL, next_at INTEGER NOT NULL, fails INTEGER NOT NULL DEFAULT 0,
      last_checked INTEGER, last_note TEXT, created_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS watchers_next ON watchers(status, next_at);
    CREATE TABLE IF NOT EXISTS watcher_hits (
      id TEXT PRIMARY KEY, watcher_id TEXT NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL, title TEXT NOT NULL,
      body TEXT NOT NULL, url TEXT, key TEXT);
    CREATE INDEX IF NOT EXISTS watcher_hits_at ON watcher_hits(at);
    CREATE TABLE IF NOT EXISTS watcher_held (key TEXT PRIMARY KEY, watcher_id TEXT NOT NULL, notice_json TEXT NOT NULL, expires_at INTEGER NOT NULL);`);
  }

  all(): WatcherRow[] {
    return this.db.all<WatcherRow>("SELECT * FROM watchers ORDER BY created_at ASC");
  }

  get(id: string): WatcherRow | undefined {
    return this.db.get<WatcherRow>("SELECT * FROM watchers WHERE id = ?", id);
  }

  due(now: number, limit: number): WatcherRow[] {
    return this.db.all<WatcherRow>("SELECT * FROM watchers WHERE status IN ('active', 'failing') AND next_at <= ? ORDER BY next_at ASC LIMIT ?", now, limit);
  }

  countOpen(): number {
    return Number(this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM watchers WHERE status != 'done'")?.n ?? 0);
  }

  insert(r: WatcherRow): void {
    this.db.run(
      "INSERT INTO watchers(id, kind, label, spec_json, state_json, status, interval_ms, next_at, fails, last_checked, last_note, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      r.id,
      r.kind,
      r.label,
      r.spec_json,
      r.state_json,
      r.status,
      r.interval_ms,
      r.next_at,
      r.fails,
      r.last_checked,
      r.last_note,
      r.created_at,
    );
  }

  update(id: string, p: Partial<Omit<WatcherRow, "id" | "kind" | "created_at">>): void {
    const keys = Object.keys(p) as (keyof typeof p)[];
    if (!keys.length) return;
    this.db.run(`UPDATE watchers SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, ...keys.map((k) => (p[k] ?? null) as string | number | null), id);
  }

  remove(id: string): boolean {
    this.db.run("DELETE FROM watcher_held WHERE watcher_id = ?", id);
    return this.db.run("DELETE FROM watchers WHERE id = ?", id).changes > 0;
  }

  addHit(h: WatcherHit, key: string): boolean {
    if (this.db.get("SELECT 1 FROM watcher_hits WHERE key = ?", key)) return false;
    this.db.run("INSERT INTO watcher_hits(id, watcher_id, kind, at, title, body, url, key) VALUES(?, ?, ?, ?, ?, ?, ?, ?)", h.id, h.watcherId, h.kind, h.at, h.title, h.body, h.url ?? null, key);
    return true;
  }

  lastHit(watcherId: string): { at: number; title: string } | undefined {
    const r = this.db.get<{ at: number; title: string }>("SELECT at, title FROM watcher_hits WHERE watcher_id = ? ORDER BY at DESC LIMIT 1", watcherId);
    return r ? { at: Number(r.at), title: String(r.title) } : undefined;
  }

  hitsSince(ts: number): WatcherHit[] {
    return this.db
      .all<HitRow>("SELECT * FROM watcher_hits WHERE at > ? ORDER BY at ASC", ts)
      .map((r) => ({ id: r.id, watcherId: r.watcher_id, kind: r.kind, at: Number(r.at), title: r.title, body: r.body, ...(r.url ? { url: r.url } : {}) }));
  }

  prune(now: number): void {
    this.db.run("DELETE FROM watcher_hits WHERE at < ?", now - HITS_KEEP_MS);
    this.db.run("DELETE FROM watcher_held WHERE expires_at <= ?", now);
  }

  hold(n: WatcherNotice, watcherId: string, expiresAt: number): void {
    this.db.run(
      "INSERT INTO watcher_held(key, watcher_id, notice_json, expires_at) VALUES(?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET notice_json = excluded.notice_json, expires_at = excluded.expires_at",
      n.key,
      watcherId,
      JSON.stringify(n),
      expiresAt,
    );
  }

  held(now: number): { notice: WatcherNotice; watcherId: string }[] {
    return this.db
      .all<{ watcher_id: string; notice_json: string }>("SELECT watcher_id, notice_json FROM watcher_held WHERE expires_at > ? ORDER BY expires_at ASC", now)
      .map((r) => ({ notice: JSON.parse(r.notice_json) as WatcherNotice, watcherId: r.watcher_id }));
  }

  unhold(key: string): void {
    this.db.run("DELETE FROM watcher_held WHERE key = ?", key);
  }
}
