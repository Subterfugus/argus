/**
 * Reminder/timer behaviour that depends on time: skip, undo of a cancel, Snooze on a repeating reminder's
 * notification, one-offs missed while core was off, the wall-clock sweep after the PC sleeps, and changing
 * an item in place. The service takes an injected clock, so "the PC slept for 3 hours" is one assignment.
 */
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ActivityLog } from "../src/activity.ts";
import { Core } from "../src/core.ts";
import { Db } from "../src/db.ts";
import { firedRunId, parseRunKey, runKey, TimerService, CALL_AFTER_UPDATE_HELP, timerTools, type FireInfo, type TimerRow } from "../src/timers.ts";
import { createLogger } from "../src/util/log.ts";
import { tempDir } from "./tmp-dirs.ts";

const H = 3600_000;
const DAILY_8 = { freq: "daily", time: "08:00" } as const;

function setup(start = new Date(2026, 10, 20, 9, 0).getTime()) {
  const db = new Db(":memory:");
  let now = start;
  const fired: { t: TimerRow; info: FireInfo }[] = [];
  const missed: { items: TimerRow[]; why: string }[] = [];
  const svc = new TimerService(db, createLogger("t"), (t, info) => fired.push({ t, info }), () => now);
  svc.onMissed = (items, why) => missed.push({ items, why });
  return {
    db,
    svc,
    fired,
    missed,
    now: () => now,
    advance: (ms: number) => void (now += ms),
    done: () => (svc.dispose(), db.close()),
  };
}

test("editing a paused series into a one-off arms it once", () => {
  const t = setup();
  try {
    const r = t.svc.create("reminder", "check", t.now() + H, { repeat: DAILY_8 });
    t.svc.update(r.id, { paused: true });
    t.svc.update(r.id, { at: t.now() + 2 * H, repeat: null });
    assert.ok(!t.svc.get(r.id)!.paused);
    t.advance(2 * H);
    t.svc.sweep();
    t.svc.sweep();
    assert.equal(t.fired.length, 1);
  } finally { t.done(); }
});

test("a paused daily reminder changed to Once from Activity goes off exactly once, across restarts (review 1.19 #10)", () => {
  const dir = tempDir("jarvis-once-");
  const file = path.join(dir, "t.db");
  let now = new Date(2026, 10, 20, 9, 0).getTime();
  const fired: TimerRow[] = [];
  const open = () => {
    const db = new Db(file);
    const svc = new TimerService(db, createLogger("t"), (t) => fired.push(t), () => now);
    svc.start();
    return { db, svc, close: () => (svc.dispose(), db.close()) };
  };
  let a = open();
  const r = a.svc.create("reminder", "Water the plants", now + 23 * H, { repeat: DAILY_8 }); // tomorrow 08:00
  a.svc.update(r.id, { paused: true });
  // What TimerForm sends for "Once" at a new time: the time and repeat null (timers.update → updateTimer).
  const once = a.svc.update(r.id, { at: now + 2 * H, repeat: null });
  assert.equal(once.paused, undefined, "a one-off reminder has no Resume to press, so it isn't left paused");
  assert.equal(once.repeat, undefined);
  a.close();
  now += H;
  a = open(); // a restart before it's due
  assert.equal(fired.length, 0);
  now += H;
  a.svc.sweep();
  a.svc.sweep();
  assert.equal(fired.length, 1, "goes off once");
  assert.equal(fired[0]!.label, "Water the plants");
  a.close();
  now += H;
  a = open(); // and not again after another restart
  a.svc.sweep();
  assert.equal(fired.length, 1);
  assert.equal(a.svc.get(r.id), undefined);
  a.close();

  // "Once" left at the series' next run: TimerForm sends only `repeat: null` (the time didn't change).
  a = open();
  const s = a.svc.create("reminder", "Stretch", now + 5 * H, { repeat: DAILY_8 });
  a.svc.update(s.id, { paused: true });
  const kept = a.svc.update(s.id, { repeat: null });
  assert.ok(!kept.paused && kept.dueAt === s.dueAt);
  // Paused with its run gone by, then made a one-off with no new time: refused with what to do, still paused.
  const p = a.svc.create("reminder", "Bins", now + H, { repeat: DAILY_8 });
  a.svc.update(p.id, { paused: true });
  now += 2 * H;
  assert.throws(() => a.svc.update(p.id, { repeat: null }), /give it a new time/);
  assert.ok(a.svc.get(p.id)!.paused && a.svc.get(p.id)!.repeat, "nothing changed");
  assert.throws(() => a.svc.update(p.id, { at: now - H, repeat: null }), /in the past/);
  // A new repeat for a paused series keeps it paused (the user paused it), and so does a paused routine made a one-off
  // (routines keep their Pause / Resume).
  const q = a.svc.update(p.id, { repeat: { freq: "weekdays", time: "09:00" } });
  assert.ok(q.paused);
  const rt = a.svc.create("routine", "Brief", now + 3 * H, { repeat: DAILY_8, prompt: "Brief me" });
  a.svc.update(rt.id, { paused: true });
  assert.ok(a.svc.update(rt.id, { at: now + 4 * H, repeat: null }).paused);
  a.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a one-off reminder left paused by an older version: Resume works while its time is ahead, else asks for a new time", () => {
  const t = setup();
  try {
    const ahead = t.svc.create("reminder", "ahead", t.now() + 2 * H);
    const gone = t.svc.create("reminder", "gone", t.now() + H);
    t.db.run("UPDATE timers SET paused = 1 WHERE id IN (?, ?)", ahead.id, gone.id);
    t.svc.start(); // read back as paused, as after an update
    assert.ok(t.svc.get(ahead.id)!.paused && t.svc.get(gone.id)!.paused);
    assert.equal(t.svc.update(ahead.id, { paused: false }).paused, undefined);
    t.advance(1.5 * H);
    assert.throws(() => t.svc.update(gone.id, { paused: false }), /Its time has passed: give it a new time/);
    // Activity's Edit with a new time revives it.
    const fixed = t.svc.update(gone.id, { at: t.now() + H });
    assert.equal(fixed.paused, undefined);
    t.advance(H);
    t.svc.sweep();
    assert.deepEqual(t.fired.map((f) => f.t.label).sort(), ["ahead", "gone"]);
  } finally { t.done(); }
});

test("skip moves a repeating item to its next run and keeps the series; a one-off isn't skipped", () => {
  const t = setup();
  const r = t.svc.create("routine", "Briefing", t.now() + 23 * H, { repeat: DAILY_8, prompt: "Brief me" }); // tomorrow 08:00
  const s = t.svc.skip(r.id)!;
  assert.equal(s.dueAt, r.dueAt + 24 * H, "next day's run");
  assert.equal(t.svc.get(r.id)!.dueAt, s.dueAt);
  assert.deepEqual(t.svc.get(r.id)!.repeat, DAILY_8, "still repeating");
  const one = t.svc.create("reminder", "Call", t.now() + H);
  assert.equal(t.svc.skip(one.id), undefined, "the caller cancels a one-off");
  assert.throws(() => t.svc.skip("nope"), /no longer pending/);
  t.done();
});

test("a cancelled series comes back through Activity undo (tool and UI)", async () => {
  const t = setup();
  const log = new ActivityLog(t.db, "", createLogger("a"), { cancelTimer: (id) => t.svc.cancel(id), restoreTimer: (id) => void t.svc.restore(id), forgetMemory: () => true, restoreMemories: () => 0, setClipboard: async () => {} });
  const r = t.svc.create("reminder", "Meds", t.now() + H, { repeat: DAILY_8 });
  const cancel = timerTools(t.svc).find((x) => x.name === "cancel_timer")!;
  const res = (await cancel.run({ target: "meds" }, { conversationId: "c" } as never)) as unknown as { summary: string; undo: never };
  assert.equal(t.svc.pending().length, 0);
  const item = log.record({ tool: "cancel_timer", label: res.summary, risk: "safe", status: "done", undo: res.undo });
  assert.equal(item.undoable, true);
  // A day later: it picks up at its next run instead of firing the one that went by.
  t.advance(26 * H);
  await log.undo(item.id);
  const back = t.svc.get(r.id)!;
  assert.ok(back.dueAt > t.now() && back.dueAt - t.now() <= 24 * H, "next run, in the future");
  await assert.rejects(log.undo(item.id), /already undone/);

  const one = t.svc.create("reminder", "Bins", t.now() + 1000);
  t.svc.cancel(one.id);
  t.advance(5000);
  assert.throws(() => t.svc.restore(one.id), /already passed/, "a one-off whose time went by stays cancelled");
  t.done();
});

test("Snooze on a repeating reminder's notification makes a one-off copy and leaves the series alone", () => {
  const t = setup();
  const r = t.svc.create("reminder", "Stretch", t.now() + 1000, { repeat: DAILY_8 });
  t.advance(2000);
  t.svc.sweep(); // what the setTimeout would have done
  assert.equal(t.fired.length, 1);
  assert.equal(t.fired[0].info.late, false, "a sweep a moment after the due time isn't 'late'");
  const run = firedRunId(t.fired[0].t);
  assert.equal(run, `${r.id}~${r.dueAt}`);
  const seriesDue = t.svc.get(r.id)!.dueAt;
  assert.ok(seriesDue > t.now() + 20 * H, "the series moved to tomorrow when it fired");

  const copy = t.svc.snooze(run, 10);
  assert.notEqual(copy.id, r.id);
  assert.equal(copy.dueAt, t.now() + 10 * 60_000);
  assert.equal(copy.repeat, undefined, "the copy is a one-off");
  assert.equal(copy.label, "Stretch");
  assert.equal(t.svc.get(r.id)!.dueAt, seriesDue, "tomorrow's run didn't move");

  t.advance(13 * H);
  assert.throws(() => t.svc.snooze(run, 10), /no longer pending/, "only within 12 h of the run");
  // A one-off's notification still carries the plain id and is brought back.
  const one = t.svc.create("timer", "Tea", t.now() + 1000);
  t.advance(2000);
  t.svc.sweep();
  assert.equal(firedRunId(one), one.id);
  assert.equal(t.svc.snooze(one.id, 5).id, one.id);
  t.done();
});

test("startup: one-offs long missed are reported (and kept for the briefing), never dropped silently", () => {
  const t = setup();
  const now = t.now();
  const ins = (id: string, kind: string, due: number, repeat?: object) =>
    t.db.run("INSERT INTO timers(id, kind, label, due_at, created_at, repeat_json) VALUES(?, ?, ?, ?, ?, ?)", id, kind, id, due, now - 48 * H, repeat ? JSON.stringify(repeat) : null);
  ins("recent", "reminder", now - H);
  ins("old", "reminder", now - 8 * H);
  ins("oldRoutine", "routine", now - 30 * H);
  ins("oldDaily", "reminder", now - 3 * 24 * H, DAILY_8);
  t.svc.start();
  assert.deepEqual(t.fired.map((f) => [f.t.id, f.info.late, f.info.why]), [["recent", true, "off"]]);
  assert.equal(t.missed.length, 1);
  assert.equal(t.missed[0].why, "off");
  assert.deepEqual(t.missed[0].items.map((m) => m.id).sort(), ["old", "oldRoutine"]);
  assert.ok(t.svc.get("oldDaily")!.dueAt > now, "a long-missed repeating item waits for its next run");
  assert.deepEqual(t.svc.takeMissed().map((m) => m.id).sort(), ["old", "oldRoutine"]);
  assert.deepEqual(t.svc.takeMissed(), [], "mentioned once");
  // The missed notice's Snooze brings the one-off back.
  assert.equal(t.svc.snooze("old", 10).dueAt, now + 10 * 60_000);
  t.done();
});

test("wall-clock sweep: what the PC slept through fires late; long-missed is reported; the interval runs it", () => {
  const t = setup();
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    t.svc.start();
    const soon = t.svc.create("reminder", "Pick up", t.now() + H);
    const far = t.svc.create("reminder", "Pay rent", t.now() + 2 * H);
    t.advance(3 * H); // asleep: no setTimeout ran
    mock.timers.tick(60_000);
    assert.deepEqual(t.fired.map((f) => [f.t.id, f.info.late, f.info.why]), [
      [soon.id, true, "asleep"],
      [far.id, true, "asleep"],
    ]);
    const missedOne = t.svc.create("reminder", "Dentist", t.now() + H);
    t.advance(10 * H);
    t.svc.sweep();
    assert.deepEqual(t.missed.map((m) => [m.why, m.items[0].id]), [["asleep", missedOne.id]]);
    t.svc.sweep();
    assert.equal(t.missed.length, 1, "reported once");
  } finally {
    mock.timers.reset();
    t.done();
  }
});

test("setTimeout's 24.8-day cap: a reminder months away is armed in steps and doesn't fire early", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: new Date(2026, 10, 20, 9).getTime() });
  const db = new Db(":memory:");
  const fired: string[] = [];
  const svc = new TimerService(db, createLogger("t"), (x) => fired.push(x.id));
  try {
    const r = svc.create("reminder", "Renew", Date.now() + 60 * 24 * H);
    mock.timers.tick(2 ** 31 - 1);
    mock.timers.tick(2 ** 31 - 1);
    assert.deepEqual(fired, [], "not at 49.7 days");
    mock.timers.tick(11 * 24 * H);
    assert.deepEqual(fired, [r.id]);
  } finally {
    svc.dispose();
    db.close();
    mock.timers.reset();
  }
});

test("update changes time, text and repeat in place; pause and resume", () => {
  const t = setup();
  const r = t.svc.create("routine", "Briefing", t.now() + H, { repeat: DAILY_8, prompt: "Brief me" });
  const u = t.svc.update(r.id, { label: "Morning briefing", prompt: "Brief me and list deadlines" });
  assert.equal(u.label, "Morning briefing");
  assert.deepEqual(u.repeat, DAILY_8, "repeat kept");
  assert.equal(u.dueAt, r.dueAt);
  const w = t.svc.update(r.id, { repeat: { freq: "weekdays", time: "07:30" } });
  assert.equal(new Date(w.dueAt).getHours(), 7, "a new repeat starts at its next run");
  const p = t.svc.update(r.id, { paused: true });
  assert.equal(p.paused, true);
  assert.equal(t.svc.pending()[0].paused, true, "a paused item is still listed");
  t.advance(3 * 24 * H);
  t.svc.sweep();
  assert.equal(t.fired.length, 0, "paused items don't fire");
  const resumed = t.svc.update(r.id, { paused: false });
  assert.ok(resumed.dueAt > t.now(), "resuming after its run went by moves it to the next");
  const one = t.svc.update(r.id, { repeat: null, at: t.now() + 2 * H });
  assert.equal(one.repeat, undefined);
  assert.equal(one.dueAt, t.now() + 2 * H);
  assert.throws(() => t.svc.update(r.id, { at: t.now() - H }), /in the past/);
  const rem = t.svc.create("reminder", "Call", t.now() + H);
  assert.throws(() => t.svc.update(rem.id, { paused: true }), /Only timers, routines and repeating/);
  assert.throws(() => t.svc.update(rem.id, { prompt: "x" }), /Only routines/);
  t.done();
});

test("clock-only edits keep every-N dates, skips and the original phase after a missed time", (test) => {
  const t = setup(new Date(2026, 11, 16, 9).getTime());
  test.after(t.done);
  const repeat = { freq: "weekly" as const, days: [1], interval: 2, time: "08:00" };
  const bins = t.svc.create("reminder", "Bins", new Date(2026, 11, 28, 8).getTime(), { repeat });
  assert.equal(t.svc.update(bins.id, { repeat: { ...repeat, time: "09:00" } }).dueAt, new Date(2026, 11, 28, 9).getTime());
  const series = { freq: "daily" as const, interval: 3, time: "10:00" };
  const daily = t.svc.create("reminder", "Plants", t.now() + H, { repeat: series });
  assert.equal(t.svc.update(daily.id, { repeat: { ...series, time: "07:00" } }).dueAt, new Date(2026, 11, 19, 7).getTime());
  t.svc.skip(daily.id);
  assert.equal(t.svc.update(daily.id, { repeat: { ...series, time: "20:00" } }).dueAt, new Date(2026, 11, 22, 20).getTime());
  // A change of days, in contrast, starts the new schedule.
  assert.equal(t.svc.update(bins.id, { repeat: { ...repeat, days: [4] } }).dueAt, new Date(2026, 11, 17, 8).getTime());
});

test("a paused timer keeps an edited duration across restart and combined pause/resume edits", (test) => {
  const t = setup();
  test.after(t.done);
  const timer = t.svc.create("timer", "Tea", t.now() + 5 * 60_000);
  t.svc.update(timer.id, { paused: true });
  t.svc.update(timer.id, { at: t.now() + 20 * 60_000 });
  t.svc.dispose();
  t.advance(H);
  const svc = new TimerService(t.db, createLogger("t"), () => {}, t.now);
  test.after(() => svc.dispose());
  assert.equal(svc.update(timer.id, { paused: false }).dueAt, t.now() + 20 * 60_000);
  assert.equal(svc.update(timer.id, { paused: true, at: t.now() + 10 * 60_000 }).remainingMs, 10 * 60_000);
  assert.equal(svc.update(timer.id, { paused: false, at: t.now() + H }).dueAt, t.now() + H);
});

test("update_timer tool: a new time moves a daily repeat; ambiguous targets ask", async () => {
  const t = setup(Date.now());
  const tool = timerTools(t.svc).find((x) => x.name === "update_timer")!;
  // The local models' text: budget.ts strips the cloud-only call_after help.
  assert.ok(tool.description.replace(CALL_AFTER_UPDATE_HELP, "").length < 120, "short: the local model's prompt budget is tight");
  const ctx = { conversationId: "c" } as never;
  const r = t.svc.create("reminder", "Meds", t.now() + H, { repeat: DAILY_8 });
  const out = (await tool.run({ target: "meds", when: "9:15am" }, ctx)) as unknown as { text: string };
  assert.match(out.text, /Updated "Meds"/);
  assert.deepEqual(t.svc.get(r.id)!.repeat, { freq: "daily", time: "09:15" });
  assert.equal(new Date(t.svc.get(r.id)!.dueAt).getHours(), 9);
  await tool.run({ target: r.id, text: "Vitamins", repeat: "none" }, ctx);
  assert.equal(t.svc.get(r.id)!.label, "Vitamins");
  assert.equal(t.svc.get(r.id)!.repeat, undefined);
  t.svc.create("reminder", "Call Mum", t.now() + H);
  t.svc.create("reminder", "Call Dad", t.now() + H);
  assert.match(String(await tool.run({ target: "call", text: "x" }, ctx)), /Several match/);
  await assert.rejects(tool.run({ target: "nothing" }, ctx), /Nothing active/);
  await assert.rejects(tool.run({ target: "Vitamins" }, ctx), /Say what to change/);
  t.done();
});

function makeCore() {
  const dataDir = tempDir("jarvis-timers-");
  const core = new Core({ dataDir, log: createLogger("test"), dev: true, noVoice: true, noLlm: true });
  const events: { ev: string; data: any }[] = [];
  (core.hub as { emit: unknown }).emit = (ev: string, data: unknown) => events.push({ ev, data });
  (core.audio as { toast: unknown }).toast = () => {};
  (core.audio as { overlay: unknown }).overlay = () => {};
  return {
    core,
    notifies: () => events.filter((e) => e.ev === "notify").map((e) => e.data),
    done() {
      core.timers.dispose();
      core.db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

test("core: UI cancel is logged with undo; a repeating notification carries its run; missed notices reach late devices", async () => {
  const c = makeCore();
  const { core } = c;
  try {
    const r = core.timers.create("reminder", "Water plants", Date.now() + H, { repeat: DAILY_8 });
    const res = core.cancelTimer(r.id);
    assert.ok(res.activityId);
    const item = core.activity.get(res.activityId!)!;
    assert.equal(item.label, 'Stopped "Water plants"');
    assert.equal(item.undoable, true);
    await core.activity.undo(item.id);
    assert.ok(core.timers.get(r.id), "back after undo");

    (core as unknown as { onTimerFired(t: TimerRow, i: FireInfo): void }).onTimerFired(core.timers.get(r.id)!, { late: false });
    assert.equal(c.notifies().at(-1).timerId, `${r.id}~${core.timers.get(r.id)!.dueAt}`);

    const u = core.updateTimer({ id: r.id, label: "Water the plants", paused: true });
    assert.equal(u.paused, true);

    // Missed while off: one notice now, and again to a phone that connects afterwards (only once).
    (core.timers as { onMissed: (i: TimerRow[], w: "off" | "asleep") => void }).onMissed([{ id: "tm_x", kind: "reminder", label: "Call the bank", dueAt: Date.now() - 9 * H, createdAt: 0 }], "off");
    const n = c.notifies().at(-1);
    assert.equal(n.title, "Missed while Argus was off");
    assert.match(n.body, /^Call the bank \(/);
    assert.equal(n.timerId, "tm_x");
    const sent: unknown[] = [];
    (core.hub as { emitTo: unknown }).emitTo = (_c: unknown, ev: string, data: unknown) => sent.push([ev, data]);
    const phone = { device: { id: "p1" }, auth: "device" } as never;
    const send = (core as unknown as { sendHeldNotices(c: unknown): void }).sendHeldNotices.bind(core);
    send(phone);
    send(phone);
    assert.equal(sent.length, 2, "the reminder that fired and the missed notice, once each");
    assert.deepEqual(sent[1], ["notify", n]);
  } finally {
    c.done();
  }
});

test("runs a phone showed itself are used up without firing again; unknown or older runs are ignored", () => {
  const t = setup();
  const one = t.svc.create("reminder", "Bins", t.now() + H);
  const daily = t.svc.create("reminder", "Meds", t.now() + 23 * H, { repeat: DAILY_8 });
  const routine = t.svc.create("routine", "Brief", t.now() + 25 * H, { prompt: "Brief me" });
  assert.deepEqual(parseRunKey(runKey(one)), { id: one.id, dueAt: one.dueAt });
  assert.equal(parseRunKey("nope"), null);
  let changes = 0;
  t.svc.onChange = () => void changes++;
  // The PC slept through both: the phone's backup alarms showed them.
  t.advance(24 * H);
  const used = t.svc.delivered([runKey(one), runKey(daily), runKey(routine), `${one.id}~123`, "tm_gone~5", "junk"]);
  assert.deepEqual(used, [runKey(one), runKey(daily)], "a routine can't be shown by a phone");
  assert.equal(changes, 1, "one timers.updated");
  assert.equal(t.svc.get(one.id), undefined, "the one-off is done");
  assert.equal(t.svc.get(daily.id)!.dueAt, daily.dueAt + 24 * H, "the series moved to its next run");
  t.svc.sweep();
  assert.deepEqual(t.fired, [], "nothing the phone showed fires again");
  assert.ok(t.svc.get(routine.id), "the routine is untouched");
  assert.deepEqual(t.svc.delivered([runKey(one)]), [], "twice is harmless");
  // Snooze on the phone's notification still brings the one-off back.
  assert.equal(t.svc.snooze(one.id, 10).id, one.id);
  t.done();
});

test("a one-off reported missed isn't mentioned in the briefing once a phone says it showed it", () => {
  const t = setup();
  const now = t.now();
  t.db.run("INSERT INTO timers(id, kind, label, due_at, created_at) VALUES(?, ?, ?, ?, ?)", "old", "reminder", "Call", now - 8 * H, now - 9 * H);
  t.svc.start();
  assert.equal(t.missed.length, 1);
  assert.deepEqual(t.svc.delivered([`old~${now - 8 * H}`]), [], "already gone from the pending list");
  assert.deepEqual(t.svc.takeMissed(), []);
  t.done();
});

test("a lost snooze acknowledgement survives restart, including older phones retrying a run with a fresh key", (test) => {
  const t = setup();
  test.after(t.done);
  const run = firedRunId(t.svc.create("reminder", "Stretch", t.now() + 1000, { repeat: DAILY_8 }));
  const timer = t.svc.create("timer", "Tea", t.now() + 1000);
  t.advance(2000);
  t.svc.sweep();
  const copy = t.svc.snooze(run, 10);
  const opts = { key: "phone-request", at: t.now() + 5 * 60_000 };
  t.svc.snooze(timer.id, 5, opts);
  t.svc.dispose();
  t.advance(10_000);
  const svc = new TimerService(t.db, createLogger("t"), () => {}, t.now);
  test.after(() => svc.dispose());
  assert.equal(svc.snooze(run, 10, { key: "new-key", at: t.now() + 10 * 60_000 }).id, copy.id);
  assert.equal(svc.snooze(timer.id, 5, opts).dueAt, opts.at);
  assert.equal(svc.pending().length, 3);
  assert.equal(svc.snooze(copy.id, 5).dueAt, copy.dueAt + 5 * 60_000);
});

test("a phone's offline snooze syncs at its own time, once per key", () => {
  const t = setup();
  const one = t.svc.create("timer", "Tea", t.now() + 1000);
  t.advance(2000);
  t.svc.sweep();
  const at = t.now() + 7 * 60_000 + 30_000;
  const a = t.svc.snooze(one.id, 10, { at, key: "phone~abc" });
  assert.equal(a.dueAt, at, "at wins over minutes");
  const b = t.svc.snooze(one.id, 10, { at, key: "phone~abc" });
  assert.equal(b.id, a.id);
  assert.equal(t.svc.pending().length, 1, "a retried sync doesn't add a copy");
  const r = t.svc.create("reminder", "Stretch", t.now() + 1000, { repeat: DAILY_8 });
  t.advance(2000);
  t.svc.sweep();
  const run = firedRunId(t.fired.at(-1)!.t);
  const c1 = t.svc.snooze(run, 10, { at: t.now() + 5 * 60_000, key: "phone~def" });
  const c2 = t.svc.snooze(run, 10, { at: t.now() + 5 * 60_000, key: "phone~def" });
  assert.equal(c1.id, c2.id);
  assert.equal(t.svc.pending().filter((x) => x.label === "Stretch").length, 2, "the series and one copy");
  assert.throws(() => t.svc.snooze(run, 10, { at: t.now() - 60_000 }), /1 to 1440/, "a time that went by is refused");
  void r;
  t.done();
});

test("core: a fired reminder's notice names its run and is held for phones that reconnect; timers.delivered uses runs up", async () => {
  const c = makeCore();
  const { core } = c;
  try {
    const r = core.timers.create("reminder", "Call the vet", Date.now() + H);
    (core as unknown as { onTimerFired(t: TimerRow, i: FireInfo): void }).onTimerFired(r, { late: false });
    const n = c.notifies().at(-1);
    assert.deepEqual(n.runKeys, [runKey(r)]);
    assert.equal(n.timerId, r.id, "a one-off's Snooze id is unchanged");
    const sent: unknown[] = [];
    (core.hub as { emitTo: unknown }).emitTo = (_c: unknown, ev: string, data: unknown) => sent.push([ev, data]);
    (core as unknown as { sendHeldNotices(c: unknown): void }).sendHeldNotices({ device: { id: "p2" }, auth: "device" });
    assert.deepEqual(sent, [["notify", n]], "an on-time reminder reaches a phone that was briefly offline");

    const missed = { id: "tm_m", kind: "reminder" as const, label: "Pay rent", dueAt: Date.now() - 9 * H, createdAt: 0 };
    (core.timers as { onMissed: (i: TimerRow[], w: "off" | "asleep") => void }).onMissed([missed], "asleep");
    assert.deepEqual(c.notifies().at(-1).runKeys, [runKey(missed)]);

    const handler = (core.hub as unknown as { handlers: Map<string, (p: unknown, c: unknown) => unknown> }).handlers.get("timers.delivered")!;
    const before = c.notifies().length;
    const res = (await handler({ keys: [runKey(r), 5, null, "x~1"] }, {})) as { ok: boolean; used: string[] };
    assert.deepEqual(res, { ok: true, used: [runKey(r)] });
    assert.equal(core.timers.get(r.id), undefined);
    assert.equal(c.notifies().length, before, "no notice of its own");
    const snooze = (core.hub as unknown as { handlers: Map<string, (p: unknown, c: unknown) => unknown> }).handlers.get("timers.snooze")!;
    const at = Date.now() + 9 * 60_000;
    const s1 = (await snooze({ id: r.id, minutes: 10, at, key: "k1" }, {})) as TimerRow;
    const s2 = (await snooze({ id: r.id, minutes: 10, at, key: "k1" }, {})) as TimerRow;
    assert.equal(s1.dueAt, at);
    assert.equal(s2.id, s1.id);
  } finally {
    c.done();
  }
});

test("timers.create with a phone's key: a retry returns the first item, never a second one (survives a restart)", async () => {
  const dataDir = tempDir("jarvis-tkey-");
  try {
    const core = new Core({ dataDir, log: createLogger("test"), dev: true, noVoice: true, noLlm: true });
    const at = Date.now() + 2 * H;
    const a = core.createTimer({ kind: "reminder", label: "Call Sam", at, key: "phone-abc123" });
    const b = core.createTimer({ kind: "reminder", label: "Call Sam", at, key: "phone-abc123" });
    assert.equal(b.id, a.id);
    assert.equal(core.timers.pending().filter((t) => t.label === "Call Sam").length, 1);
    // Another key (or none) is another reminder.
    const c = core.createTimer({ kind: "reminder", label: "Call Sam", at, key: "phone-def456" });
    assert.notEqual(c.id, a.id);
    // Already fired or cancelled: the retry still returns it instead of making a fresh one.
    core.cancelTimer(a.id);
    assert.equal(core.createTimer({ kind: "reminder", label: "Call Sam", at, key: "phone-abc123" }).id, a.id);
    core.timers.dispose();
    core.db.close();
    const again = new Core({ dataDir, log: createLogger("test"), dev: true, noVoice: true, noLlm: true });
    // A retry arriving after core restarted, with the time now in the past: still de-duplicated, not refused.
    assert.equal(again.createTimer({ kind: "reminder", label: "Call Sam", at: Date.now() - H, key: "phone-def456" }).id, c.id);
    again.timers.dispose();
    again.db.close();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a countdown timer pauses and resumes with the time it had left, across a restart while paused", async () => {
  const dir = tempDir("jarvis-pause-");
  const file = path.join(dir, "t.db");
  let now = new Date(2026, 10, 20, 18, 0).getTime();
  const fired: TimerRow[] = [];
  const open = () => {
    const db = new Db(file);
    const svc = new TimerService(db, createLogger("t"), (t) => fired.push(t), () => now);
    return { db, svc };
  };
  let a = open();
  a.svc.start();
  const pasta = a.svc.create("timer", "pasta", now + 10 * 60_000);
  now += 4 * 60_000;
  const update = timerTools(a.svc).find((x) => x.name === "update_timer")!;
  const paused = (await update.run({ target: "pasta", paused: true }, { conversationId: "c" } as never)) as { text: string };
  assert.match(paused.text, /paused with 6 minutes left/);
  assert.equal(a.svc.get(pasta.id)!.remainingMs, 6 * 60_000);
  a.svc.dispose();
  a.db.close();
  // Core is off for an hour; the paused timer must not fire or be reported missed when it starts again.
  now += 60 * 60_000;
  a = open();
  const missed: TimerRow[] = [];
  a.svc.onMissed = (items) => missed.push(...items);
  a.svc.start();
  assert.equal(fired.length, 0);
  assert.equal(missed.length, 0);
  const p = a.svc.get(pasta.id)!;
  assert.ok(p.paused && p.remainingMs === 6 * 60_000);
  assert.match(String((await timerTools(a.svc).find((x) => x.name === "list_timers")!.run({}, {} as never))), /paused with 6 minutes left/);
  const resumed = a.svc.update(pasta.id, { paused: false });
  assert.equal(resumed.dueAt, now + 6 * 60_000);
  assert.equal(resumed.paused, undefined);
  assert.equal(resumed.remainingMs, undefined);
  a.svc.dispose();
  a.db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
