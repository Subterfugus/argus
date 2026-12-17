/** Startup failures, restores that keep the live trust lists, backup rotation and the second folder. Temp dirs only. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { BackupInfo } from "@jarvis/protocol";
import { applyPendingRestore, BackupService, checkMirrorDir, cleanPartials, keepSet, KEEP, listBackups, quickCheck } from "../src/backup.ts";
import { Db, SCHEMA_VERSION } from "../src/db.ts";
import { FatalError, fatalLine } from "../src/fatal.ts";
import { createLogger } from "../src/util/log.ts";
import { tempDir } from "./tmp-dirs.ts";

const log = createLogger("test");
const here = path.dirname(fileURLToPath(import.meta.url));

function setup() {
  const dir = tempDir("jarvis-rel-");
  const file = path.join(dir, "jarvis.db");
  const db = new Db(file);
  const svc = new BackupService(db, file, log, { restart: () => {}, schemaVersion: SCHEMA_VERSION });
  return { dir, file, db, svc };
}

const device = (d: Db, id: string) =>
  d.run("INSERT INTO devices(id, name, kind, app_version, token_hash, paired_at) VALUES(?, ?, 'android', '1.11.0', ?, 1)", id, id, `hash-${id}`);
const ids = (d: Db, q: string) => d.all<{ id: string }>(q).map((r) => r.id);

test("a damaged database is a FatalError (db-damaged), not a crash the supervisor retries forever", () => {
  const dir = tempDir("jarvis-rel-bad-");
  const file = path.join(dir, "jarvis.db");
  fs.writeFileSync(file, Buffer.alloc(16384, 0x5a));
  assert.throws(() => new Db(file), (e: unknown) => e instanceof FatalError && e.kind === "db-damaged" && /damaged/.test(e.message) && /Restore a backup/.test(e.message));
});

test("an empty (0-byte) jarvis.db with backups beside it is damaged, not a fresh start that loses everything", async () => {
  const t = setup();
  device(t.db, "phone_a");
  t.db.run("INSERT INTO tool_grants(name, granted_at) VALUES('lights_set', 1)");
  const b = await t.svc.backupNow();
  t.db.close();
  for (const s of ["-wal", "-shm"]) fs.rmSync(`${t.file}${s}`, { force: true });
  fs.writeFileSync(t.file, "");
  // Opened as it was, SQLite would make a new empty database: no chats, lists or paired phones, and no restore offered.
  assert.throws(() => new Db(t.file), (e: unknown) => e instanceof FatalError && e.kind === "db-damaged" && /empty/.test(e.message) && /Restore a backup/.test(e.message));
  assert.equal(fs.statSync(t.file).size, 0, "left as it was for the restore");
  // The desktop's "Restore newest backup": the backup's own phones and grants stand (nothing live to carry).
  fs.copyFileSync(path.join(t.svc.dir, b.name), path.join(t.dir, "restore-pending.db"));
  const db2 = new Db(t.file);
  assert.equal(db2.restore, "restored");
  assert.equal(db2.restoreInfo?.carried, false);
  assert.deepEqual(db2.restoreInfo?.carriedLists, { devices: false, grants: false });
  assert.deepEqual(ids(db2, "SELECT id FROM devices"), ["phone_a"]);
  assert.deepEqual(db2.all<{ name: string }>("SELECT name FROM tool_grants").map((r) => r.name), ["lights_set"]);
  db2.close();
  // A first start that stopped before SQLite wrote anything (no backups yet) is still a new install.
  const fresh = tempDir("jarvis-rel-empty-");
  fs.writeFileSync(path.join(fresh, "jarvis.db"), "");
  const db3 = new Db(path.join(fresh, "jarvis.db"));
  assert.ok(Number(db3.getMeta("schema_version")) > 0);
  db3.close();
});

test("an older Argus refuses a database a newer one wrote (db-newer: update Argus)", () => {
  const dir = tempDir("jarvis-rel-new-");
  const file = path.join(dir, "jarvis.db");
  const a = new Db(file);
  a.setMeta("schema_version", String(SCHEMA_VERSION + 2));
  a.close();
  assert.throws(() => new Db(file), (e: unknown) => e instanceof FatalError && e.kind === "db-newer" && /Update Argus/.test(e.message));
});

test("fatalLine is one clean line", () => {
  assert.equal(fatalLine("db-damaged", "bad\r\nthing\there"), "JARVIS_CORE_FATAL db-damaged bad thing here");
  assert.ok(fatalLine("startup", "x".repeat(2000)).length < 450);
});

test("core with a garbage jarvis.db prints JARVIS_CORE_FATAL and exits 3", () => {
  const dir = tempDir("jarvis-rel-main-");
  fs.writeFileSync(path.join(dir, "jarvis.db"), Buffer.alloc(16384, 0x33));
  const r = spawnSync(process.execPath, ["--experimental-transform-types", "--no-warnings", path.join(here, "..", "src", "main.ts"), "--data-dir", dir, "--port", "7903", "--remote-port", "7904", "--no-voice", "--no-llm"], {
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true,
  });
  assert.equal(r.status, 3, r.stderr.slice(-800));
  assert.match(r.stdout, /^JARVIS_CORE_FATAL db-damaged .*damaged/m);
  assert.doesNotMatch(r.stdout, /JARVIS_CORE_READY/);
});

test("a restore keeps the live paired devices and tool grants: revoked stays revoked, paired since keeps working", async () => {
  const t = setup();
  device(t.db, "phone_old");
  device(t.db, "phone_lost");
  t.db.run("INSERT INTO tool_grants(name, granted_at) VALUES('run_powershell', 1)");
  t.db.run("INSERT INTO conversations(id, title, provider, model, created_at, updated_at) VALUES('cv_then', 't', 'claude', 'm', 1, 1)");
  const b = await t.svc.backupNow();
  // Since the backup: the lost phone revoked, a grant taken back, a new laptop paired, a chat added.
  t.db.run("DELETE FROM devices WHERE id = 'phone_lost'");
  t.db.run("DELETE FROM tool_grants");
  t.db.run("INSERT INTO tool_grants(name, granted_at) VALUES('write_file', 2)");
  device(t.db, "laptop_new");
  t.db.run("INSERT INTO conversations(id, title, provider, model, created_at, updated_at) VALUES('cv_now', 't', 'claude', 'm', 1, 1)");
  await t.svc.restore(b.name);
  t.db.close();
  const db2 = new Db(t.file);
  assert.equal(db2.restore, "restored");
  assert.equal(db2.restoreInfo?.carried, true);
  assert.equal(db2.restoreInfo?.name, b.name);
  assert.deepEqual(ids(db2, "SELECT id FROM conversations ORDER BY id"), ["cv_then"], "the chats are the backup's");
  assert.deepEqual(ids(db2, "SELECT id FROM devices ORDER BY id"), ["laptop_new", "phone_old"]);
  assert.equal(db2.get<{ token_hash: string }>("SELECT token_hash FROM devices WHERE id = 'laptop_new'")?.token_hash, "hash-laptop_new");
  assert.deepEqual(db2.all<{ name: string }>("SELECT name FROM tool_grants").map((r) => r.name), ["write_file"]);
  // The restore is recorded for Settings → Backups.
  const svc2 = new BackupService(db2, t.file, log, { schemaVersion: SCHEMA_VERSION });
  assert.equal(svc2.lastRestore()?.result, "restored");
  db2.close();
});

test("a restore staged without core (the desktop app) is checked first: a bad copy is set aside, the live database kept", () => {
  const t = setup();
  t.db.run("INSERT INTO conversations(id, title, provider, model, created_at, updated_at) VALUES('cv_live', 't', 'claude', 'm', 1, 1)");
  t.db.close();
  fs.writeFileSync(path.join(t.dir, "restore-pending.db"), Buffer.alloc(8192, 1));
  fs.writeFileSync(path.join(t.dir, "restore-pending.json"), JSON.stringify({ name: "jarvis-20261120-101010-daily.db", source: "desktop" }));
  const db2 = new Db(t.file);
  assert.equal(db2.restore, "failed");
  assert.equal(db2.restoreInfo?.name, "jarvis-20261120-101010-daily.db");
  assert.match(db2.restoreInfo?.error ?? "", /can't be opened|damaged/);
  assert.ok(fs.existsSync(path.join(t.dir, "restore-rejected.db")));
  assert.ok(!fs.existsSync(path.join(t.dir, "restore-pending.db")));
  assert.deepEqual(ids(db2, "SELECT id FROM conversations"), ["cv_live"]);
  const svc = new BackupService(db2, t.file, log, { schemaVersion: SCHEMA_VERSION });
  assert.equal(svc.lastRestore()?.result, "failed", "shown in Settings → Backups");
  db2.close();
});

test("restoring over a damaged database: the backup's own devices stand (the live ones can't be read)", async () => {
  const t = setup();
  device(t.db, "phone_a");
  const b = await t.svc.backupNow();
  t.db.close();
  fs.copyFileSync(path.join(t.svc.dir, b.name), path.join(t.dir, "restore-pending.db"));
  for (const s of ["", "-wal", "-shm"]) fs.rmSync(`${t.file}${s}`, { force: true });
  fs.writeFileSync(t.file, Buffer.alloc(16384, 9));
  const r = applyPendingRestore(t.file, SCHEMA_VERSION);
  assert.equal(r.result, "restored");
  assert.equal(r.carried, false);
  const db2 = new Db(t.file);
  assert.deepEqual(ids(db2, "SELECT id FROM devices"), ["phone_a"]);
  db2.close();
});

test("restore preserves each intact list, including an empty one, and warns even when no chats were held", async () => {
  const { Core } = await import("../src/core.ts");
  for (const missing of ["devices", "tool_grants", null]) {
    const t = setup();
    device(t.db, "old");
    t.db.run("INSERT INTO tool_grants(name, granted_at) VALUES('lights_set', 1)");
    const b = await t.svc.backupNow();
    t.db.run("DELETE FROM devices");
    t.db.run("DELETE FROM tool_grants");
    if (missing) t.db.run(`DROP TABLE ${missing}`);
    t.db.close();
    fs.copyFileSync(path.join(t.svc.dir, b.name), path.join(t.dir, "restore-pending.db"));
    const db = new Db(t.file);
    try {
      const flags = { devices: missing !== "devices", grants: missing !== "tool_grants" };
      assert.equal(db.restoreInfo?.carried, !missing);
      assert.deepEqual(db.restoreInfo?.carriedLists, flags);
      assert.deepEqual(ids(db, "SELECT id FROM devices"), flags.devices ? [] : ["old"]);
      assert.deepEqual(ids(db, "SELECT name AS id FROM tool_grants"), flags.grants ? [] : ["lights_set"]);
      const notices: string[] = [];
      (Core.prototype as any).tellRestoreHeld.call({
        db, log, timers: { restoreSkipped: [] }, chat: { queued: () => [] }, settings: { get: () => ({}) },
        notify: (n: { body: string }) => notices.push(n.body),
      });
      assert.equal(notices.length, missing ? 1 : 0);
      if (missing) assert.match(notices[0], missing === "devices" ? /Check Devices/ : /Autonomy/);
    } finally { db.close(); }
  }
});

test("restoring over a live database whose devices table reads back short: the backup's devices stand, no phone dropped", async () => {
  const t = setup();
  device(t.db, "phone_a");
  const b = await t.svc.backupNow();
  // Enough devices for the table to span pages; then the table's root page loses cells (SELECT returns fewer rows, no error).
  for (let i = 0; i < 200; i++) t.db.run("INSERT INTO devices(id, name, kind, app_version, token_hash, paired_at) VALUES(?, ?, 'android', '1', 'h', 1)", `pc_${i}`, "x".repeat(300));
  const root = t.db.get<{ rootpage: number }>("SELECT rootpage FROM sqlite_master WHERE name = 'devices'")!.rootpage;
  t.db.close();
  const buf = fs.readFileSync(t.file);
  const pageSize = buf.readUInt16BE(16) || 65536;
  assert.equal(buf[(root - 1) * pageSize], 5, "the table's root is an interior page");
  buf.writeUInt16BE(1, (root - 1) * pageSize + 3);
  fs.writeFileSync(t.file, buf);
  fs.copyFileSync(path.join(t.svc.dir, b.name), path.join(t.dir, "restore-pending.db"));
  const r = applyPendingRestore(t.file, SCHEMA_VERSION);
  assert.equal(r.result, "restored");
  assert.equal(r.carried, false, "a short read of a damaged table isn't carried over");
  const db2 = new Db(t.file);
  assert.deepEqual(ids(db2, "SELECT id FROM devices"), ["phone_a"]);
  db2.close();
});

test("side files: mail state, mail accounts and the pairing identity are backed up, and restored only where missing", async () => {
  const t = setup();
  fs.mkdirSync(path.join(t.dir, "mail"));
  fs.mkdirSync(path.join(t.dir, "tls"));
  fs.writeFileSync(path.join(t.dir, "mail", "state.json"), JSON.stringify({ v: "then" }));
  fs.writeFileSync(path.join(t.dir, "mail", "accounts.json"), JSON.stringify({ v: "then" }));
  fs.writeFileSync(path.join(t.dir, "tls", "key.pem"), "KEY-THEN");
  fs.writeFileSync(path.join(t.dir, "tls", "cert.pem"), "CERT-THEN");
  const b = await t.svc.backupNow();
  const files = path.join(t.svc.dir, `${b.name}.files`);
  assert.ok(fs.existsSync(path.join(files, "mail", "state.json")));
  assert.ok(fs.existsSync(path.join(files, "tls", "key.pem")));
  // Since: the mail state changed (live wins), accounts.json got damaged, the pairing key was lost.
  fs.writeFileSync(path.join(t.dir, "mail", "state.json"), JSON.stringify({ v: "now" }));
  fs.writeFileSync(path.join(t.dir, "mail", "accounts.json"), "{broken");
  fs.rmSync(path.join(t.dir, "tls", "key.pem"));
  await t.svc.restore(b.name);
  t.db.close();
  const db2 = new Db(t.file);
  assert.deepEqual(db2.restoreInfo?.files?.sort(), ["mail/accounts.json", "tls/cert.pem", "tls/key.pem"]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(t.dir, "mail", "state.json"), "utf8")).v, "now");
  assert.equal(JSON.parse(fs.readFileSync(path.join(t.dir, "mail", "accounts.json"), "utf8")).v, "then");
  assert.equal(fs.readFileSync(path.join(t.dir, "tls", "key.pem"), "utf8"), "KEY-THEN");
  db2.close();
});

test("#14: restoring the oldest safety copy keeps its side files until recovery finishes", async () => {
  const t = setup();
  const file = path.join(t.dir, "mail", "state.json");
  const accounts = path.join(t.dir, "mail", "accounts.json");
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, '{"from":"oldest"}');
  fs.writeFileSync(accounts, '{"from":"oldest"}');
  const oldest = await t.svc.backupNow("before-restore");
  // Since: the mail state was lost, the accounts file changed (healthy: it stays as it is).
  fs.rmSync(file);
  fs.writeFileSync(accounts, '{"from":"now"}');
  for (let i = 1; i < KEEP["before-restore"]; i++) await t.svc.backupNow("before-restore");
  const names = t.svc.list().map((b) => b.name);
  assert.equal(names.length, KEEP["before-restore"], "the limit is full");
  await t.svc.restore(oldest.name);
  // The safety copy pushed the picked one past the limit; it and its side files stay until the restore has read them.
  assert.ok(fs.existsSync(path.join(t.svc.dir, `${oldest.name}.files`, "mail", "state.json")));
  t.db.close();
  const restored = new Db(t.file);
  assert.equal(restored.restore, "restored");
  assert.deepEqual(restored.restoreInfo?.files, ["mail/state.json"]);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).from, "oldest");
  assert.equal(JSON.parse(fs.readFileSync(accounts, "utf8")).from, "now");
  const copies = listBackups(t.svc.dir);
  assert.equal(copies.length, KEEP["before-restore"], "then the usual rotation applies");
  assert.ok(copies.some((b) => !names.includes(b.name)), "the newest safety copy is kept");
  assert.ok(!copies.some((b) => b.name === oldest.name));
  restored.close();
});

test("#6/#14: a restore staged by the desktop app (no core) gets the same treatment: held messages, skipped routines, side files", async () => {
  const t = setup();
  fs.mkdirSync(path.join(t.dir, "mail"));
  fs.writeFileSync(path.join(t.dir, "mail", "state.json"), '{"from":"backup"}');
  t.db.sql.exec("CREATE TABLE IF NOT EXISTS chat_queue (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, seq INTEGER NOT NULL, created_at INTEGER NOT NULL, data TEXT NOT NULL)");
  t.db.run("INSERT INTO chat_queue(id, conversation_id, seq, created_at, data) VALUES('m_1', 'cv_1', 0, 1, ?)", JSON.stringify({ view: { id: "m_1", conversationId: "cv_1", text: "order it", createdAt: 1 } }));
  t.db.sql.exec("CREATE TABLE IF NOT EXISTS reminder_calls (key TEXT PRIMARY KEY, label TEXT NOT NULL, fired_at INTEGER NOT NULL, call_at INTEGER NOT NULL, conversation_id TEXT)");
  t.db.run("INSERT INTO reminder_calls(key, label, fired_at, call_at) VALUES('tm_1~1', 'Pills', 1, 2)");
  const b = await t.svc.backupNow();
  fs.rmSync(path.join(t.dir, "mail", "state.json"));
  t.db.close();
  // What restore_core_backup (core_proc.rs) writes, with core stopped.
  fs.copyFileSync(path.join(t.svc.dir, b.name), path.join(t.dir, "restore-pending.db"));
  fs.writeFileSync(path.join(t.dir, "restore-pending.json"), JSON.stringify({ name: b.name, source: "desktop" }));
  const before = Date.now();
  const db2 = new Db(t.file);
  assert.equal(db2.restore, "restored");
  assert.deepEqual(db2.restoreInfo?.files, ["mail/state.json"]);
  assert.ok(Number(db2.getMeta("restore.routinesBefore")) >= before);
  const row = JSON.parse(db2.get<{ data: string }>("SELECT data FROM chat_queue")!.data);
  assert.equal(row.view.held, true);
  assert.ok(row.heldAt >= before);
  assert.equal(db2.get<{ created_at: number }>("SELECT created_at FROM chat_queue")!.created_at, 0, "1.19.0 (the way back) would send it otherwise");
  assert.equal(db2.all("SELECT key FROM reminder_calls").length, 0, "a call waiting in the copy isn't placed again");
  assert.ok(listBackups(t.svc.dir).some((x) => x.name === b.name), "nothing pushed it out: it stays");
  db2.close();
});

test("rotation: 7 daily, then one a week for 4 weeks, and each other kind up to its own cap", () => {
  const day = 24 * 3600_000;
  const now = Date.UTC(2026, 10, 24, 3);
  const list: BackupInfo[] = [];
  for (let i = 0; i < 60; i++) list.push({ name: `d${i}`, at: now - i * day, kind: "daily", bytes: 1 });
  for (let i = 0; i < 15; i++) list.push({ name: `m${i}`, at: now - i * 3 * day, kind: "manual", bytes: 1 });
  for (let i = 0; i < 8; i++) list.push({ name: `u${i}`, at: now - i * day, kind: "before-update", bytes: 1 });
  const keep = keepSet(list);
  const daily = list.filter((b) => b.kind === "daily" && keep.has(b.name));
  assert.equal(daily.length, KEEP.daily + KEEP.weekly);
  for (let i = 0; i < 7; i++) assert.ok(keep.has(`d${i}`));
  const oldest = Math.min(...daily.map((b) => b.at));
  assert.ok(now - oldest >= 28 * day && now - oldest < 40 * day, "weekly copies reach back about a month");
  assert.equal(list.filter((b) => b.kind === "manual" && keep.has(b.name)).length, KEEP.manual);
  assert.equal(list.filter((b) => b.kind === "before-update" && keep.has(b.name)).length, KEEP["before-update"]);
});

test("quickCheck flags a damaged copy; leftover .part files are removed at start", () => {
  const t = setup();
  const junk = path.join(t.dir, "junk.db");
  fs.writeFileSync(junk, Buffer.alloc(8192, 3));
  assert.ok(quickCheck(junk));
  fs.mkdirSync(t.svc.dir, { recursive: true });
  fs.writeFileSync(path.join(t.svc.dir, "jarvis-20261120-101010-daily.db.part"), "x");
  fs.writeFileSync(path.join(t.dir, "restore-pending.db.part"), "x");
  fs.writeFileSync(path.join(t.dir, "notes.part"), "not ours");
  assert.equal(cleanPartials(t.dir), 2);
  assert.ok(fs.existsSync(path.join(t.dir, "notes.part")));
  t.db.close();
});

test("the second backup folder gets each new copy without the sign-ins or the pairing key", async () => {
  const t = setup();
  const second = tempDir("jarvis-rel-mirror-");
  fs.mkdirSync(path.join(t.dir, "mail"));
  fs.mkdirSync(path.join(t.dir, "tls"));
  fs.writeFileSync(path.join(t.dir, "mail", "state.json"), "{}");
  fs.writeFileSync(path.join(t.dir, "mail", "accounts.json"), "{}");
  fs.writeFileSync(path.join(t.dir, "tls", "key.pem"), "K");
  assert.throws(() => checkMirrorDir("relative\\dir", t.dir), /full path/);
  assert.throws(() => checkMirrorDir(path.join(t.dir, "backups"), t.dir), /outside/);
  await assert.rejects(t.svc.setMirror(t.dir), /outside/);
  const b0 = await t.svc.backupNow();
  const st = await t.svc.setMirror(second);
  assert.equal(st.dir, path.resolve(second));
  assert.deepEqual(listBackups(second).map((b) => b.name), [b0.name], "the newest copy goes there at once");
  const b1 = await t.svc.backupNow();
  assert.ok(listBackups(second).some((b) => b.name === b1.name));
  const files = path.join(second, `${b1.name}.files`);
  assert.ok(fs.existsSync(path.join(files, "mail", "state.json")));
  assert.ok(!fs.existsSync(path.join(files, "mail", "accounts.json")));
  assert.ok(!fs.existsSync(path.join(files, "tls")));
  assert.equal(t.svc.mirror().lastError, null);
  assert.equal((await t.svc.setMirror(null)).dir, null);
  t.db.close();
});

test("the local model's not-ready error says what happened and what to do, never a load note as the reason", async () => {
  const { notReadyMessage } = await import("../src/providers/ollama.ts");
  const crash = notReadyMessage("error", "llama-server keeps crashing (exit 3221225477); see logs/llama-server.log", 1000);
  assert.match(crash, /keeps crashing\. Restart Argus and try again/);
  assert.doesNotMatch(crash, /3221225477|exit|\.log/, "no exit code or log file in the reply");
  assert.match(notReadyMessage("error", "llama-server did not become healthy in time", 1000), /timed out while loading/);
  const slow = notReadyMessage("starting", "only 2.6 GB of RAM free", 300_000);
  assert.match(slow, /still loading after 5 minutes \(only 2\.6 GB of RAM free\)\. Try again/);
  assert.doesNotMatch(slow, /isn't running/);
  assert.match(notReadyMessage("idle", "loads when you use it", 1000), /unloaded before it could answer/);
});

test("Db.tx nests: an inner one that fails undoes only its own writes", () => {
  const db = new Db(":memory:");
  db.run("CREATE TABLE t(x INTEGER)");
  db.tx(() => {
    db.run("INSERT INTO t VALUES (1)");
    assert.throws(() =>
      db.tx(() => {
        db.run("INSERT INTO t VALUES (2)");
        throw new Error("inner");
      }),
    );
    db.tx(() => db.run("INSERT INTO t VALUES (3)"));
  });
  assert.deepEqual(db.all<{ x: number }>("SELECT x FROM t ORDER BY x").map((r) => r.x), [1, 3]);
  assert.throws(() => db.tx(() => { db.run("INSERT INTO t VALUES (4)"); throw new Error("outer"); }));
  assert.deepEqual(db.all<{ x: number }>("SELECT x FROM t ORDER BY x").map((r) => r.x), [1, 3]);
});
