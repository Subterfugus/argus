import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ActivityLog, ACTIVITY_TABLE, classify, entryFromReport, RETAIN_ROWS } from "../src/activity.ts";
import { Db } from "../src/db.ts";
import { createLogger } from "../src/util/log.ts";
import { ToolRegistry, ToolRunner, type TurnToolState } from "../src/tools/runner.ts";
import { defineTool, type ToolDef, type ToolResult } from "../src/tools/types.ts";
import { defaultSettings } from "../src/settings.ts";
import { fileTools } from "../src/tools/pc/files.ts";
import { TimerService, timerTools } from "../src/timers.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { memoryTools } from "../src/memory/tools.ts";
import { tempDir } from "./tmp-dirs.ts";

function setup() {
  const dir = tempDir("jarvis-act-");
  const db = new Db(":memory:");
  const cancelled: string[] = [];
  const forgotten: string[] = [];
  let clip = "";
  const log = new ActivityLog(db, path.join(dir, "data"), createLogger("act"), {
    cancelTimer: (id) => (cancelled.includes(id) ? false : (cancelled.push(id), true)),
    restoreTimer: () => {},
    forgetMemory: (id) => (forgotten.push(id), true),
    restoreMemories: () => 0,
    setClipboard: async (t) => void (clip = t),
  });
  const added: string[] = [];
  log.onAdded = (i) => added.push(`${i.tool}:${i.status}`);
  return { dir, db, log, cancelled, forgotten, added, clip: () => clip, done: () => (db.close(), fs.rmSync(dir, { recursive: true, force: true })) };
}

function turn(over: Partial<TurnToolState> = {}): TurnToolState {
  return { conversationId: "cv_1", messageId: "m_1", tier: "standard", voice: false, signal: new AbortController().signal, calls: [], emit: () => {}, confirm: async () => true, ...over };
}

test("classification table: actions recorded, reads skipped, denials always kept", () => {
  for (const n of ["write_file", "run_powershell", "phone_send_sms", "phone_shell", "set_routine", "remember", "lights_set", "t3_send_message"]) assert.equal(ACTIVITY_TABLE[n], "act", n);
  for (const n of ["read_file", "weather", "phone_location", "clipboard_read", "list_timers"]) assert.equal(ACTIVITY_TABLE[n], "read", n);
  assert.equal(classify("weather", "safe", "done"), false);
  assert.equal(classify("show_chart", "safe", "done"), false);
  assert.equal(classify("weather", "safe", "denied"), true);
  assert.equal(classify("laptop_write_file", "risky", "done", "write_file"), true);
  assert.equal(classify("laptop_read_file", "safe", "done", "read_file"), false);
  assert.equal(classify("some_new_tool", "risky", "done"), true, "unknown risky tools are recorded");
  assert.equal(classify("some_new_tool", "safe", "done"), false);
});

test("activity paging keeps rows with equal timestamps and accepts old time-only cursors", () => {
  const t = setup();
  try {
    for (const label of ["first", "second", "third"]) t.log.record({ tool: "notice", label, risk: "safe", status: "done" });
    const at = Date.now();
    t.db.run("UPDATE activity SET at = ?", at);
    const page = t.log.list(2);
    assert.deepEqual(page.map(a => a.label), ["third", "second"]);
    assert.deepEqual(t.log.list(2, at, page[1]!.id).map(a => a.label), ["first"]);
    assert.deepEqual(t.log.list(2, at), []);
  } finally {
    t.done();
  }
});

test("runner → activity: done, error and denied calls; results for the model carry no undo data", async () => {
  const t = setup();
  const reg = new ToolRegistry(() => [], async () => ({ ok: true, result: "" }));
  const tools: ToolDef[] = [
    defineTool({ name: "open_app", description: "", parameters: { type: "object", properties: {} }, risk: "safe", label: () => "Opening Notepad", run: async () => ({ text: "Opened.", undo: { kind: "timer", id: "x" } }) }),
    defineTool({ name: "run_powershell", description: "", parameters: { type: "object", properties: {} }, risk: "dangerous", label: () => "Running a command", run: async () => { throw new Error("nope"); } }),
    defineTool({ name: "weather", description: "", parameters: { type: "object", properties: {} }, risk: "safe", label: () => "Weather", run: async () => "sunny" }),
  ] as ToolDef[];
  reg.register(tools);
  const runner = new ToolRunner({
    registry: reg,
    log: createLogger("t"),
    dataDir: t.dir,
    settings: () => ({ ...defaultSettings(), autonomy: "confirm-risky" }),
    isGranted: () => false,
    services: null,
    onActivity: (r) => {
      const e = entryFromReport(r);
      if (e) t.log.record(e);
    },
  });
  const ok = await runner.exec(turn(), "open_app", {});
  assert.equal((ok.result as { undo?: unknown }).undo, undefined, "undo data never reaches the model");
  await runner.exec(turn({ tier: "frontier" }), "run_powershell", {});
  await runner.exec(turn({ confirm: async () => false }), "run_powershell", {});
  await runner.exec(turn(), "weather", {});
  const items = t.log.list();
  assert.deepEqual(items.map((i) => `${i.tool}:${i.status}`), ["run_powershell:denied", "run_powershell:error", "open_app:done"]);
  assert.equal(items[2].label, "Opening Notepad");
  assert.equal(items[2].conversationId, "cv_1");
  assert.equal(items[0].detail, "You declined it.");
  assert.equal(items[2].undoable, true);
  assert.equal(items[1].undoable, undefined);
  assert.deepEqual(t.added, ["open_app:done", "run_powershell:error", "run_powershell:denied"]);
  // Paging
  assert.equal(t.log.list(1).length, 1);
  assert.equal(t.log.list(10, items[1].at + 1).every((i) => i.at <= items[1].at), true);
  t.done();
});

test("write_file undo restores the previous version, deletes a new file, and refuses after a change", async () => {
  const t = setup();
  const write = fileTools.find((x) => x.name === "write_file")!;
  const dataDir = path.join(t.dir, "data");
  const ctx = { dataDir, signal: new AbortController().signal } as never;
  const f = path.join(t.dir, "notes.txt");
  fs.writeFileSync(f, "version 1");
  const r1 = (await write.run({ path: f, content: "version 2", mode: "overwrite" }, ctx)) as unknown as { undo: { kind: "file"; backup?: string }; summary: string };
  assert.equal(r1.undo.kind, "file");
  assert.ok(r1.undo.backup && fs.existsSync(path.join(dataDir, "undo", r1.undo.backup)));
  assert.match(r1.summary, /^Wrote /);
  const a1 = t.log.record({ tool: "write_file", label: r1.summary, risk: "risky", status: "done", undo: r1.undo as never });
  const undone = await t.log.undo(a1.id);
  assert.equal(undone.status, "undone");
  assert.equal(undone.undoable, undefined);
  assert.equal(fs.readFileSync(f, "utf8"), "version 1");
  assert.ok(!fs.existsSync(path.join(dataDir, "undo", r1.undo.backup!)), "backup removed after use");
  await assert.rejects(t.log.undo(a1.id), /already undone/);

  const n = path.join(t.dir, "new.txt");
  const r2 = (await write.run({ path: n, content: "fresh" }, ctx)) as unknown as { undo: never };
  const a2 = t.log.record({ tool: "write_file", label: "w", risk: "risky", status: "done", undo: r2.undo });
  await t.log.undo(a2.id);
  assert.ok(!fs.existsSync(n), "a new file is deleted on undo");

  const r3 = (await write.run({ path: f, content: "v3", mode: "overwrite" }, ctx)) as unknown as { undo: never };
  const a3 = t.log.record({ tool: "write_file", label: "w", risk: "risky", status: "done", undo: r3.undo });
  fs.writeFileSync(f, "edited by hand");
  await assert.rejects(t.log.undo(a3.id), /has changed since/);
  assert.equal(fs.readFileSync(f, "utf8"), "edited by hand");
  t.done();
});

test("timer, memory and clipboard undo", async () => {
  const t = setup();
  const svc = new TimerService(t.db, createLogger("tm"), () => {});
  const setTimer = timerTools(svc).find((x) => x.name === "set_timer")!;
  const r = (await setTimer.run({ duration: "10 minutes" }, { conversationId: "cv" } as never)) as unknown as { undo: never; summary: string };
  const real = new ActivityLog(t.db, t.dir, createLogger("act"), { cancelTimer: (id) => svc.cancel(id), restoreTimer: (id) => void svc.restore(id), forgetMemory: () => true, restoreMemories: () => 0, setClipboard: async () => {} });
  const a = real.record({ tool: "set_timer", label: r.summary, risk: "safe", status: "done", undo: r.undo });
  assert.equal(svc.pending().length, 1);
  await real.undo(a.id);
  assert.equal(svc.pending().length, 0);
  svc.dispose();

  const m = t.log.record({ tool: "remember", label: "Remembered", risk: "safe", status: "done", undo: { kind: "memory", id: "mem_1" } });
  await t.log.undo(m.id);
  assert.deepEqual(t.forgotten, ["mem_1"]);
  const c = t.log.record({ tool: "clipboard_write", label: "Copied", risk: "safe", status: "done", undo: { kind: "clipboard", text: "before" } });
  await t.log.undo(c.id);
  assert.equal(t.clip(), "before");
  const e = t.log.record({ tool: "run_powershell", label: "x", risk: "dangerous", status: "done" });
  await assert.rejects(t.log.undo(e.id), /can't be undone/);
  await assert.rejects(t.log.undo("nope"), /no longer exists/);
  t.done();
});

test("retention: 90 days or 5000 rows", () => {
  const t = setup();
  const now = Date.now();
  t.db.run("INSERT INTO activity(id, at, tool, label, risk, status) VALUES('old', ?, 'x', 'x', 'safe', 'done')", now - 91 * 86400_000);
  t.db.tx(() => {
    for (let i = 0; i < RETAIN_ROWS + 5; i++) t.db.run("INSERT INTO activity(id, at, tool, label, risk, status) VALUES(?, ?, 'x', 'x', 'safe', 'done')", `a${i}`, now - i);
  });
  t.log.prune(now);
  assert.equal(t.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM activity")!.n, RETAIN_ROWS);
  assert.equal(t.db.get("SELECT id FROM activity WHERE id = 'old'"), undefined);
  assert.ok(t.db.get("SELECT id FROM activity WHERE id = 'a0'"), "newest kept");
  t.done();
});

test("forget records an undo that puts the removed memories back", async () => {
  const t = setup();
  const store = new MemoryStore(t.db, createLogger("mem"), null, () => "none");
  const log = new ActivityLog(t.db, t.dir, createLogger("act"), {
    cancelTimer: () => false,
    restoreTimer: () => {},
    forgetMemory: (id) => store.delete(id),
    restoreMemories: (items) => store.restore(items),
    setClipboard: async () => {},
  });
  const kept = (await store.add("Casey's dog is called Rex", "fact")).item;
  await store.add("Casey drinks his coffee black", "preference");
  const forget = memoryTools(store).find((x) => x.name === "forget")!;
  const r = (await forget.run({ query: "dog called Rex" }, { conversationId: "cv" } as never)) as ToolResult;
  assert.equal(store.list().length, 1);
  const entry = entryFromReport({ conversationId: "cv", name: "forget", label: "Forgetting", tool: forget, status: "done", detail: "", result: r })!;
  assert.ok(entry.undo, "forget is recorded with undo data");
  const item = log.record(entry);
  assert.equal(item.undoable, true);
  await log.undo(item.id);
  const back = store.list().find((m) => m.id === kept.id);
  assert.ok(back, "same id restored");
  assert.equal(back.text, kept.text);
  assert.equal(back.createdAt, kept.createdAt);
  assert.equal(log.get(item.id)?.status, "undone");
  t.done();
});
