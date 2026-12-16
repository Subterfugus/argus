/** Backups of jarvis.db, on throwaway data dirs only. */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tempDir } from "./tmp-dirs.ts";
import path from "node:path";
import { BACKUP_KEEP, BackupService, listBackups, parseBackupName, registerBackupRpc, verifyBackup } from "../src/backup.ts";
import { requireAdmin } from "../src/autonomy.ts";
import { Db, SCHEMA_VERSION } from "../src/db.ts";
import { createLogger } from "../src/util/log.ts";

const log = createLogger("test");

function setup() {
  const dir = tempDir("jarvis-backup-");
  const file = path.join(dir, "jarvis.db");
  const db = new Db(file);
  let restarts = 0;
  let busy = false;
  const svc = new BackupService(db, file, log, { busy: () => busy, restart: () => restarts++, schemaVersion: SCHEMA_VERSION });
  const addChat = (d: Db, id: string) => d.run("INSERT INTO conversations(id, title, provider, model, created_at, updated_at) VALUES(?, ?, 'claude', 'm', 1, 1)", id, id);
  return { dir, file, db, svc, addChat, restarts: () => restarts, setBusy: (b: boolean) => (busy = b) };
}

test("a backup is a consistent copy in <data dir>\\backups, and the newest 7 daily ones are kept, manual ones apart", async () => {
  const t = setup();
  t.addChat(t.db, "cv_a");
  const b = await t.svc.backupNow();
  assert.equal(b.kind, "manual");
  assert.ok(b.bytes > 0);
  const copy = new Db(path.join(t.dir, "backups", b.name));
  assert.equal(copy.get<{ n: number }>("SELECT COUNT(*) AS n FROM conversations")!.n, 1);
  copy.close();
  // Older ones (made up, a day apart) beyond 7 are removed; never the one just written.
  for (let i = 1; i <= 9; i++) fs.copyFileSync(path.join(t.dir, "backups", b.name), path.join(t.dir, "backups", `jarvis-202601${String(i).padStart(2, "0")}-120000-daily.db`));
  const c = await t.svc.backupNow();
  const left = t.svc.list();
  assert.equal(left.filter((x) => x.kind === "daily").length, BACKUP_KEEP);
  assert.equal(left.length, BACKUP_KEEP + 2, "the two manual copies have their own cap");
  assert.equal(left[0]!.name, c.name);
  assert.ok(left.some((x) => x.name === b.name));
  assert.ok(!left.some((x) => x.name === "jarvis-20260101-120000-daily.db"), "the oldest went");
  t.db.close();
});

test("the daily backup: once a day, not while a reply runs", async () => {
  const t = setup();
  t.setBusy(true);
  assert.equal(await t.svc.daily(), null);
  t.setBusy(false);
  const first = await t.svc.daily();
  assert.equal(first?.kind, "daily");
  assert.equal(await t.svc.daily(), null, "one a day");
  assert.equal((await t.svc.daily(Date.now() + 25 * 3600_000))?.kind, "daily");
  t.db.close();
});

test("restore: checked, the current database kept as one more backup, swapped in on the next start", async () => {
  const t = setup();
  t.addChat(t.db, "cv_before");
  const b = await t.svc.backupNow();
  t.addChat(t.db, "cv_after");
  const r = await t.svc.restore(b.name);
  assert.equal(r.restarting, true);
  await new Promise((res) => setTimeout(res, 500));
  assert.equal(t.restarts(), 1, "core restarts itself");
  const safety = t.svc.list().find((x) => x.kind === "before-restore");
  assert.ok(safety, "the database as it was is a backup too");
  assert.ok(fs.existsSync(path.join(t.dir, "restore-pending.db")));
  t.db.close();
  // Next start.
  const db2 = new Db(t.file);
  assert.equal(db2.restore, "restored");
  assert.deepEqual(db2.all<{ id: string }>("SELECT id FROM conversations ORDER BY id").map((x) => x.id), ["cv_before"]);
  assert.ok(!fs.existsSync(path.join(t.dir, "restore-pending.db")));
  db2.close();
  const back = new Db(path.join(t.dir, "backups", safety.name));
  assert.equal(back.all("SELECT id FROM conversations").length, 2, "nothing lost: the replaced database is in the safety copy");
  back.close();
});

test("restore refuses a damaged file, a newer Argus's database and names outside the list", async () => {
  const t = setup();
  const bad = path.join(t.dir, "backups", "jarvis-20260101-120000-manual.db");
  fs.mkdirSync(path.dirname(bad), { recursive: true });
  fs.writeFileSync(bad, Buffer.alloc(8192, 7));
  await assert.rejects(t.svc.restore("jarvis-20260101-120000-manual.db"), /can't be opened|damaged/);
  const b = await t.svc.backupNow();
  assert.throws(() => verifyBackup(path.join(t.dir, "backups", b.name), SCHEMA_VERSION - 1), /newer Argus/);
  await assert.rejects(t.svc.restore("..\\jarvis.db"), /Pick a backup/);
  assert.ok(!fs.existsSync(path.join(t.dir, "restore-pending.db")), "nothing staged after a refusal");
  assert.equal(t.restarts(), 0);
  t.db.close();
});

test("a schema migration of an existing database is preceded by a backup", () => {
  const dir = tempDir("jarvis-backup-mig-");
  const file = path.join(dir, "jarvis.db");
  const a = new Db(file);
  a.setMeta("schema_version", String(SCHEMA_VERSION - 1)); // the last step is idempotent (CREATE … IF NOT EXISTS)
  a.close();
  const b = new Db(file);
  assert.ok(b.migrationBackup);
  assert.equal(parseBackupName(b.migrationBackup!)?.kind, "before-update");
  assert.equal(listBackups(path.join(dir, "backups")).length, 1);
  b.close();
  const fresh = new Db(path.join(dir, "other.db"));
  assert.equal(fresh.migrationBackup, null, "a brand-new database isn't backed up");
  fresh.close();
});

test("the backup RPCs answer the desktop app, and a paired PC only while Settings.trustPcs is on; never a phone", async () => {
  const t = setup();
  const handlers = new Map<string, (p: unknown, c: unknown) => unknown>();
  let trustPcs = true;
  registerBackupRpc({ rpc: (m: string, h: (p: unknown, c: unknown) => unknown) => handlers.set(m, h) } as never, t.svc, (c) => requireAdmin(c, { trustPcs }));
  const phone = { auth: "device", device: { kind: "android" } };
  const pc = { auth: "device", device: { kind: "pc" } };
  for (const m of ["backups.list", "backups.create", "backups.restore"]) assert.throws(() => handlers.get(m)!({}, phone), /Only the desktop app/);
  assert.deepEqual((handlers.get("backups.list")!({}, pc) as { backups: unknown[] }).backups, []);
  trustPcs = false;
  for (const m of ["backups.list", "backups.create", "backups.restore"]) assert.throws(() => handlers.get(m)!({}, pc), /Only the desktop app/);
  const local = { auth: "local", device: { kind: "desktop" } };
  assert.deepEqual((handlers.get("backups.list")!({}, local) as { backups: unknown[] }).backups, []);
  t.db.close();
});
