/**
 * Persistence on built-in node:sqlite (no native addon). WAL mode, versioned migrations.
 */
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { applyPendingRestore, backupBeforeMigration, backupsDir, listBackups, type PendingRestoreResult } from "./backup.ts";
import { FatalError, isDamagedDbError } from "./fatal.ts";

/** SQL, or a step that needs to look first (a column added only if it isn't there yet). */
const MIGRATIONS: (string | ((sql: DatabaseSync) => void))[] = [
  // v1
  `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    titled INTEGER NOT NULL DEFAULT 0,
    session_json TEXT
  );
  CREATE INDEX IF NOT EXISTS conversations_updated ON conversations(updated_at DESC);
  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    provider TEXT,
    model TEXT,
    source TEXT,
    error TEXT,
    tool_calls_json TEXT,
    trace_json TEXT
  );
  CREATE INDEX IF NOT EXISTS messages_conv ON messages(conversation_id, created_at);
  CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY,
    text TEXT NOT NULL,
    kind TEXT NOT NULL,
    source TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    embedding BLOB,
    embed_model TEXT
  );
  CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    app_version TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    paired_at INTEGER NOT NULL,
    last_seen_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS timers (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    label TEXT NOT NULL,
    due_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    fired_at INTEGER,
    cancelled INTEGER NOT NULL DEFAULT 0,
    conversation_id TEXT
  );
  CREATE INDEX IF NOT EXISTS timers_due ON timers(fired_at, cancelled, due_at);
  CREATE TABLE IF NOT EXISTS tool_grants (name TEXT PRIMARY KEY, granted_at INTEGER NOT NULL);
  `,
  // v2: settled chats (moved out of the way in the list until the next message).
  `ALTER TABLE conversations ADD COLUMN settled_at INTEGER;`,
  // v3 (1.3): repeating timers and routines, attachments, activity log, calendar feeds.
  `
  ALTER TABLE timers ADD COLUMN repeat_json TEXT;
  ALTER TABLE timers ADD COLUMN prompt TEXT;
  CREATE TABLE IF NOT EXISTS attachments (
    id TEXT PRIMARY KEY,
    message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    conversation_id TEXT NOT NULL,
    seq INTEGER NOT NULL DEFAULT 0,
    name TEXT NOT NULL,
    mime TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    kind TEXT NOT NULL,
    thumb TEXT,
    text TEXT,
    chars INTEGER,
    data BLOB
  );
  CREATE INDEX IF NOT EXISTS attachments_msg ON attachments(message_id, seq);
  CREATE INDEX IF NOT EXISTS attachments_conv ON attachments(conversation_id);
  CREATE TABLE IF NOT EXISTS activity (
    id TEXT PRIMARY KEY,
    at INTEGER NOT NULL,
    conversation_id TEXT,
    tool TEXT NOT NULL,
    label TEXT NOT NULL,
    risk TEXT NOT NULL,
    status TEXT NOT NULL,
    device TEXT,
    detail TEXT,
    undo_json TEXT
  );
  CREATE INDEX IF NOT EXISTS activity_at ON activity(at DESC);
  CREATE TABLE IF NOT EXISTS calendar_feeds (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_fetched_at INTEGER,
    last_error TEXT,
    event_count INTEGER,
    ics TEXT
  );
  `,
  // v4 (1.5): a chat the user picked a model for keeps it (pinned); others follow the default model.
  // Existing chats start pinned; ChatEngine unpins those on the current default once (meta pinMigrated).
  // model_label: the model that really answered (e.g. the local model's CPU fallback).
  `
  ALTER TABLE conversations ADD COLUMN pinned INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE messages ADD COLUMN model_label TEXT;
  `,
  // v5 (1.6): paused routines/repeating reminders; one-offs missed while core was off (missed = 1 until a briefing mentions them).
  `
  ALTER TABLE timers ADD COLUMN paused INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE timers ADD COLUMN missed INTEGER NOT NULL DEFAULT 0;
  `,
  // v6 (1.7): full-text search over chats (conversations.search). Contentless FTS5 indexes keyed by the
  // source rowid; triggers keep them in sync. Only what the user sees is indexed: user/assistant text
  // (tool payloads live in other columns) minus system-originated prompts, and titles once a chat has one.
  // The backfill is one INSERT … SELECT each, inside the migration's transaction. The indexes key on the
  // implicit rowids of messages/conversations: a VACUUM may renumber those, so never VACUUM without
  // rebuilding both (DELETE FROM msg_fts/conv_fts, then rerun the two backfill INSERTs).
  `
  CREATE VIRTUAL TABLE IF NOT EXISTS msg_fts USING fts5(text, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 2');
  CREATE VIRTUAL TABLE IF NOT EXISTS conv_fts USING fts5(title, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 2');
  INSERT INTO msg_fts(rowid, text) SELECT rowid, text FROM messages WHERE role IN ('user','assistant') AND coalesce(source, '') <> 'system' AND text <> '';
  INSERT INTO conv_fts(rowid, title) SELECT rowid, title FROM conversations WHERE title <> 'New conversation';
  CREATE TRIGGER IF NOT EXISTS msg_fts_ai AFTER INSERT ON messages
    WHEN new.role IN ('user','assistant') AND coalesce(new.source, '') <> 'system' AND new.text <> ''
    BEGIN INSERT INTO msg_fts(rowid, text) VALUES (new.rowid, new.text); END;
  CREATE TRIGGER IF NOT EXISTS msg_fts_ad AFTER DELETE ON messages
    BEGIN DELETE FROM msg_fts WHERE rowid = old.rowid; END;
  CREATE TRIGGER IF NOT EXISTS msg_fts_au AFTER UPDATE OF text, role, source ON messages
    BEGIN
      DELETE FROM msg_fts WHERE rowid = old.rowid;
      INSERT INTO msg_fts(rowid, text) SELECT new.rowid, new.text
        WHERE new.role IN ('user','assistant') AND coalesce(new.source, '') <> 'system' AND new.text <> '';
    END;
  CREATE TRIGGER IF NOT EXISTS conv_fts_ai AFTER INSERT ON conversations
    WHEN new.title <> 'New conversation'
    BEGIN INSERT INTO conv_fts(rowid, title) VALUES (new.rowid, new.title); END;
  CREATE TRIGGER IF NOT EXISTS conv_fts_ad AFTER DELETE ON conversations
    BEGIN DELETE FROM conv_fts WHERE rowid = old.rowid; END;
  CREATE TRIGGER IF NOT EXISTS conv_fts_au AFTER UPDATE OF title ON conversations
    BEGIN
      DELETE FROM conv_fts WHERE rowid = old.rowid;
      INSERT INTO conv_fts(rowid, title) SELECT new.rowid, new.title WHERE new.title <> 'New conversation';
    END;
  `,
  // v7 (1.7): quick-capture lists (lists.ts). key = the loose matching name (listKey), one list per key.
  `
  CREATE TABLE IF NOT EXISTS lists (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    key TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS list_items (
    id TEXT PRIMARY KEY,
    list_id TEXT NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    done INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    done_at INTEGER,
    ord INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS list_items_list ON list_items(list_id, ord);
  `,
  // v8 (1.7): phone sync. list_items.updated_at = when the item last changed (an offline phone edit made
  // earlier loses to it); timers.client_key = a phone's de-duplication key for timers.create (a retried
  // offline reminder never makes two). Columns are added only when missing, so re-running it is harmless.
  (sql) => {
    const has = (table: string, col: string) => (sql.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === col);
    if (!has("list_items", "updated_at")) sql.exec("ALTER TABLE list_items ADD COLUMN updated_at INTEGER");
    if (!has("timers", "client_key")) sql.exec("ALTER TABLE timers ADD COLUMN client_key TEXT");
    sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS timers_client_key ON timers(client_key) WHERE client_key IS NOT NULL");
  },
  // v9 (1.8): Argus's own calendar (calendar/store.ts). Wall-clock times ("2026-11-24T15:00", all-day "2026-11-24")
  // in the IANA zone `tz`; rrule = RFC 5545 RRULE; exdates_json = original starts (epoch ms) taken out of a series;
  // series_id + recurrence_id = an override of one occurrence. Deletes are soft (deleted_at) for undo and phone sync.
  // calendar_alerts_sent: alert runs ("<id>~<dueAt>") already shown (by core or a phone's backup alarm).
  `
  CREATE TABLE IF NOT EXISTS calendar_events (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    start_local TEXT NOT NULL,
    end_local TEXT NOT NULL,
    tz TEXT NOT NULL,
    all_day INTEGER NOT NULL DEFAULT 0,
    location TEXT,
    notes TEXT,
    alerts_json TEXT,
    rrule TEXT,
    exdates_json TEXT,
    series_id TEXT,
    recurrence_id INTEGER,
    client_key TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS calendar_events_series ON calendar_events(series_id);
  CREATE UNIQUE INDEX IF NOT EXISTS calendar_events_client_key ON calendar_events(client_key) WHERE client_key IS NOT NULL;
  CREATE TABLE IF NOT EXISTS calendar_alerts_sent (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
  `,
];

export type Row = Record<string, SQLInputValue>;

/** A file's size in bytes; -1 when it isn't there. */
function sizeOf(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return -1;
  }
}

/** The schema version this Argus writes (a backup from a newer one can't be restored). */
export const SCHEMA_VERSION = MIGRATIONS.length;

export class Db {
  readonly sql: DatabaseSync;
  /** A restore staged by backups.restore was put in place before opening (backup.ts). */
  readonly restore: "restored" | "none" | "failed" = "none";
  /** What the staged restore was and, when it failed, why (backup.ts; shown in Settings → Backups). */
  readonly restoreInfo: PendingRestoreResult | null = null;
  /** The backup written before this start's schema migration, if one ran. */
  readonly migrationBackup: string | null = null;

  /**
   * Throws FatalError (fatal.ts) when the file can't be used at all: damaged ("db-damaged", the desktop offers to
   * restore a backup) or written by a newer Argus ("db-newer": update Argus). Restarting can't fix either.
   */
  constructor(private file: string) {
    if (file !== ":memory:") {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const r = applyPendingRestore(file, SCHEMA_VERSION);
      this.restore = r.result;
      this.restoreInfo = r.result === "none" ? null : r;
      // An empty file where a database was (a crash or a sync tool truncated it): SQLite would quietly make a new one,
      // with no chats, lists or paired phones and no restore offered, and the next daily backups would be of that.
      // Backups beside it say there was a database; with none it's a first start that stopped before SQLite wrote.
      if (sizeOf(file) === 0 && sizeOf(`${file}-wal`) <= 0 && listBackups(backupsDir(path.dirname(file))).length)
        throw new FatalError("db-damaged", `Argus's database (${path.basename(file)}) is empty: it was emptied after Argus last stopped. Restore a backup to start again.`);
    }
    let opened: DatabaseSync | null = null;
    try {
      this.sql = opened = new DatabaseSync(file);
      this.sql.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000;");
      this.migrate();
    } catch (e) {
      try {
        (opened as DatabaseSync | null)?.close();
      } catch {}
      if (e instanceof FatalError || !isDamagedDbError(e)) throw e;
      const why = this.restoreInfo?.result === "failed" ? ` The backup picked to restore couldn't be used either: ${this.restoreInfo.error}` : "";
      throw new FatalError("db-damaged", `Argus's database (${path.basename(file)}) is damaged: ${e instanceof Error ? e.message : String(e)}. Restore a backup to start again.${why}`);
    }
  }

  private migrate(): void {
    this.sql.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    const cur = Number(this.getMeta("schema_version") ?? "0");
    // A newer Argus wrote this (the app was downgraded): opening it would mix two shapes. Refuse.
    if (cur > MIGRATIONS.length) throw new FatalError("db-newer", `This database was written by a newer Argus (data version ${cur}; this Argus knows up to ${MIGRATIONS.length}). Update Argus to the latest version to open it.`);
    // An existing database about to change shape: keep a copy as it was (backup.ts).
    if (cur > 0 && cur < MIGRATIONS.length && this.file !== ":memory:") (this as { migrationBackup: string | null }).migrationBackup = backupBeforeMigration(this.sql, this.file);
    for (let v = cur; v < MIGRATIONS.length; v++) {
      this.sql.exec("BEGIN");
      try {
        const m = MIGRATIONS[v];
        if (typeof m === "string") this.sql.exec(m);
        else m(this.sql);
        this.setMeta("schema_version", String(v + 1));
        this.sql.exec("COMMIT");
      } catch (e) {
        this.sql.exec("ROLLBACK");
        throw e;
      }
    }
  }

  // The same small set of reads and writes runs on every turn. Keep the cache
  // per connection and bounded, even for generated IN lists and one-off SQL.
  private statements = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
  private statement(q: string) {
    if (q.length > 4096) return this.sql.prepare(q);
    let stmt = this.statements.get(q);
    if (!stmt) {
      stmt = this.sql.prepare(q);
      if (this.statements.size >= 192) this.statements.delete(this.statements.keys().next().value!);
      this.statements.set(q, stmt);
    }
    return stmt;
  }

  all<T = Row>(q: string, ...params: SQLInputValue[]): T[] {
    return this.statement(q).all(...params) as T[];
  }
  get<T = Row>(q: string, ...params: SQLInputValue[]): T | undefined {
    return this.statement(q).get(...params) as T | undefined;
  }
  run(q: string, ...params: SQLInputValue[]): { changes: number } {
    // SQLite can retain the last bound blob until the next execution.
    const stmt = params.some(v => ArrayBuffer.isView(v)) ? this.sql.prepare(q) : this.statement(q);
    const r = stmt.run(...params);
    return { changes: Number(r.changes) };
  }

  /** `fn` all or nothing. Inside another transaction it's a savepoint, so callers can nest. */
  tx<T>(fn: () => T): T {
    const nested = this.sql.isTransaction;
    this.sql.exec(nested ? "SAVEPOINT jarvis_tx" : "BEGIN");
    try {
      const r = fn();
      this.sql.exec(nested ? "RELEASE jarvis_tx" : "COMMIT");
      return r;
    } catch (e) {
      this.sql.exec(nested ? "ROLLBACK TO jarvis_tx; RELEASE jarvis_tx" : "ROLLBACK");
      throw e;
    }
  }

  getMeta(key: string): string | undefined {
    const r = this.statement("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
    return r?.value;
  }
  setMeta(key: string, value: string): void {
    this.statement("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  close(): void {
    try {
      this.sql.close();
    } catch {}
  }
}
