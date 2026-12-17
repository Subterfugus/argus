import { test } from "node:test";
import type { Repeat } from "@jarvis/protocol";
import assert from "node:assert/strict";
import { describeRepeat, nextOccurrence, parseRepeat, repeatTrouble, validateRepeat } from "../src/recurrence.ts";
import { Db } from "../src/db.ts";
import { TimerService, timerTools, describeTimers, parseRepeatArg } from "../src/timers.ts";
import { createLogger } from "../src/util/log.ts";

const local = (y: number, m: number, d: number, h = 0, mi = 0) => new Date(y, m - 1, d, h, mi).getTime();

test("validateRepeat normalizes and rejects bad input", () => {
  assert.deepEqual(validateRepeat({ freq: "daily", time: "8:05" }), { freq: "daily", time: "08:05" });
  assert.deepEqual(validateRepeat({ freq: "weekly", days: [5, 1, 1, 9], time: "18:00" }), { freq: "weekly", days: [1, 5], time: "18:00" });
  assert.deepEqual(validateRepeat({ freq: "interval", everyMinutes: 30 }), { freq: "interval", everyMinutes: 30 });
  assert.throws(() => validateRepeat({ freq: "interval", everyMinutes: 5 }), /between 15 and 1440/);
  assert.throws(() => validateRepeat({ freq: "weekly", days: [], time: "08:00" }), /needs days/);
  assert.throws(() => validateRepeat({ freq: "daily", time: "25:00" }), /needs a time/);
  assert.throws(() => validateRepeat({ freq: "fortnightly", time: "08:00" }), /freq/);
  assert.throws(() => validateRepeat({ freq: "monthly", time: "08:00" }), /monthDay/);
});

test("parseRepeat understands plain English", () => {
  assert.deepEqual(parseRepeat("every weekday at 8"), { freq: "weekdays", time: "08:00" });
  assert.deepEqual(parseRepeat("every weekday at 7:30"), { freq: "weekdays", time: "07:30" });
  assert.deepEqual(parseRepeat("every day at 9pm"), { freq: "daily", time: "21:00" });
  assert.deepEqual(parseRepeat("daily 06:45"), { freq: "daily", time: "06:45" });
  assert.deepEqual(parseRepeat("every Monday and Thursday at 6pm"), { freq: "weekly", days: [1, 4], time: "18:00" });
  assert.deepEqual(parseRepeat("every Sunday evening"), { freq: "weekly", days: [0], time: "18:00" });
  assert.deepEqual(parseRepeat("weekends at 10"), { freq: "weekly", days: [0, 6], time: "10:00" });
  assert.deepEqual(parseRepeat("every 2 hours"), { freq: "interval", everyMinutes: 120 });
  assert.deepEqual(parseRepeat("every 30 minutes"), { freq: "interval", everyMinutes: 30 });
  assert.deepEqual(parseRepeat("hourly"), { freq: "interval", everyMinutes: 60 });
  assert.deepEqual(parseRepeat("every weekday", "07:15"), { freq: "weekdays", time: "07:15" }, "time from `when`");
  assert.deepEqual(parseRepeat({ freq: "daily", time: "08:00" }), { freq: "daily", time: "08:00" });
  assert.equal(parseRepeat("every 5 minutes"), null, "below the 15 min floor");
  assert.equal(parseRepeat("now and then"), null);
  assert.equal(describeRepeat({ freq: "weekly", days: [1, 4], time: "18:00" }), "every Mon, Thu at 18:00");
});

test("intervals, day ranges and invalid clock times do not silently become different schedules", () => {
  assert.deepEqual(parseRepeat("every other hour"), parseRepeat("every 2 hours"));
  assert.deepEqual(parseRepeat("every two hours"), { freq: "interval", everyMinutes: 120 });
  for (const text of ["every other minute", "every other weekday", "every weekday at 25:30", "weekly at 7:67"]) assert.equal(parseRepeat(text), null, text);
  assert.deepEqual(parseRepeat("every Monday through Thursday at 9")?.days, [1, 2, 3, 4]);
  assert.deepEqual(parseRepeat("every Monday–Thursday at 9")?.days, [1, 2, 3, 4]);
  const r = parseRepeat("Friday to Monday at 8")!;
  assert.deepEqual(r.days, [0, 1, 5, 6]);
  let at = local(2026, 3, 6, 8);
  for (const day of [7, 8, 9, 13]) {
    at = nextOccurrence(r, at, at);
    assert.equal(at, local(2026, 3, day, 8));
  }
});

test("repeat phrases: the next three runs, across a clock change; what can't be read whole is refused (review 1.19 #9)", () => {
  // [phrase, from (local), the next three runs (local [y, m, d, h, min])]. Each run is counted from the one before
  // (as the timer service does), so "every 2 …" keeps its step. 8 March 2026 and 1 November 2026 are the US clock
  // changes: in America/New_York (the PC's zone) a run at 08:00 stays 08:00 across them.
  type Ymd = [number, number, number, number, number?];
  const rows: [string, Ymd, Ymd[]][] = [
    ["every other hour", [2026, 3, 8, 0, 30], [[2026, 3, 8, 3, 30], [2026, 3, 8, 5, 30], [2026, 3, 8, 7, 30]]], // 02:30 doesn't exist that day
    ["every 90 minutes", [2026, 11, 1, 0], [[2026, 11, 1, 1, 30], [2026, 11, 1, 2, 0], [2026, 11, 1, 3, 30]]], // 01:00–02:00 happens twice
    ["every other day", [2026, 3, 7, 10], [[2026, 3, 8, 9], [2026, 3, 10, 9], [2026, 3, 12, 9]]],
    ["every second day at 9", [2026, 3, 7, 10], [[2026, 3, 8, 9], [2026, 3, 10, 9], [2026, 3, 12, 9]]],
    ["every other week on Tuesday", [2026, 3, 1, 10], [[2026, 3, 3, 9], [2026, 3, 17, 9], [2026, 3, 31, 9]]],
    ["every other Tuesday at 8", [2026, 3, 1, 10], [[2026, 3, 3, 8], [2026, 3, 17, 8], [2026, 3, 31, 8]]],
    ["every Monday through Thursday at 9", [2026, 3, 5, 10], [[2026, 3, 9, 9], [2026, 3, 10, 9], [2026, 3, 11, 9]]],
    ["Mondays thru Thursdays at 9", [2026, 3, 5, 10], [[2026, 3, 9, 9], [2026, 3, 10, 9], [2026, 3, 11, 9]]],
    ["every Friday to Monday at 8", [2026, 3, 6, 9], [[2026, 3, 7, 8], [2026, 3, 8, 8], [2026, 3, 9, 8]]],
    ["weekdays at 7:30", [2026, 3, 6, 9], [[2026, 3, 9, 7, 30], [2026, 3, 10, 7, 30], [2026, 3, 11, 7, 30]]],
    ["weekends at 10", [2026, 3, 6, 9], [[2026, 3, 7, 10], [2026, 3, 8, 10], [2026, 3, 14, 10]]],
    ["weekdays and Saturday at 9", [2026, 3, 6, 10], [[2026, 3, 7, 9], [2026, 3, 9, 9], [2026, 3, 10, 9]]],
    ["every day at 9", [2026, 10, 31, 10], [[2026, 11, 1, 9], [2026, 11, 2, 9], [2026, 11, 3, 9]]],
    ["every day at 9.30", [2026, 10, 31, 10], [[2026, 11, 1, 9, 30], [2026, 11, 2, 9, 30], [2026, 11, 3, 9, 30]]],
    ["every evening at 7", [2026, 10, 31, 20], [[2026, 11, 1, 19], [2026, 11, 2, 19], [2026, 11, 3, 19]]],
    ["every month on the 31st", [2026, 1, 31, 10], [[2026, 2, 28, 9], [2026, 3, 31, 9], [2026, 4, 30, 9]]],
    ["every Tuesday until further notice", [2026, 3, 1, 10], [[2026, 3, 3, 9], [2026, 3, 10, 9], [2026, 3, 17, 9]]],
  ];
  const ms = ([y, m, d, h, mi = 0]: Ymd) => local(y, m, d, h, mi);
  for (const [phrase, from, want] of rows) {
    const r = parseRepeat(phrase, undefined, ms(from));
    assert.ok(r, phrase);
    const got: number[] = [];
    let after = ms(from);
    let anchor: number | undefined;
    for (let i = 0; i < 3; i++) {
      after = nextOccurrence(r, after, anchor);
      anchor = after;
      got.push(after);
    }
    if (r.freq === "interval") {
      // An interval keeps its step in real time, whatever the wall clock does.
      assert.deepEqual(got.map((x, i) => (i ? x - got[i - 1]! : 0)).slice(1), [r.everyMinutes! * 60_000, r.everyMinutes! * 60_000], phrase);
      assert.equal(got[0]! - ms(from), r.everyMinutes! * 60_000, phrase);
      // On the PC's own zone the wall clock jumps with the change, as listed.
      if (Intl.DateTimeFormat().resolvedOptions().timeZone === "America/New_York") assert.deepEqual(got.map((x) => new Date(x).toString()), want.map((w) => new Date(ms(w)).toString()), phrase);
    } else assert.deepEqual(got.map((x) => new Date(x).toString()), want.map((w) => new Date(ms(w)).toString()), phrase);
  }
  assert.deepEqual(parseRepeat("every other hour"), parseRepeat("every 2 hours"));
  assert.deepEqual(parseRepeat("every second hour"), parseRepeat("every 2 hours"));
  assert.deepEqual(parseRepeat("every 1.5 hours"), parseRepeat("every 90 minutes"));
  assert.deepEqual(parseRepeat("Mon-Fri at 7"), { freq: "weekdays", time: "07:00" });
  assert.deepEqual(parseRepeat("weekdays and weekends at 9"), { freq: "daily", time: "09:00" });
  assert.deepEqual(parseRepeat("every day at 9.30pm"), { freq: "daily", time: "21:30" });
  assert.deepEqual(parseRepeat("every night at 11"), { freq: "daily", time: "23:00" });
  assert.deepEqual(parseRepeat("every night at 1"), { freq: "daily", time: "01:00" });
  assert.deepEqual(parseRepeat("every afternoon at 3"), { freq: "daily", time: "15:00" });
  assert.deepEqual(parseRepeat("every second Tuesday of the month"), { freq: "monthly", nth: 2, days: [2], time: "09:00" });
  assert.deepEqual(parseRepeat("every 2nd month on the 15th"), { freq: "monthly", monthDay: 15, time: "09:00", interval: 2 });
  // No month named: "first" and "last" can only be of the month (both were every Monday / Friday).
  assert.deepEqual(parseRepeat("every first Monday at 9"), { freq: "monthly", nth: 1, days: [1], time: "09:00" });
  assert.deepEqual(parseRepeat("every last Friday at 5pm"), { freq: "monthly", nth: -1, days: [5], time: "17:00" });
  assert.deepEqual(parseRepeat("every half hour"), { freq: "interval", everyMinutes: 30 });
  // How long it lasts can't be kept either: these ran every day for good.
  for (const p of ["every day for a week", "every day at 8 for 2 weeks", "every Monday for the next month"]) {
    assert.equal(parseRepeat(p), null, p);
    assert.match(repeatTrouble(p) ?? "", /an end date/, p);
  }
  // Refused, each with a reason the model can pass on or act on.
  const refused: [string, RegExp][] = [
    ["every weekday at 25:30", /"25:30" isn't a time of day/],
    ["weekly at 7:67", /"7:67" isn't a time of day/],
    ["every day at 13pm", /isn't a time of day/],
    ["every day at 9am and 5pm", /2 times \(09:00, 17:00\)/],
    ["every Monday at 9 and Thursday at 6", /2 times/],
    ["every hour on weekdays", /runs all day, every day/],
    ["hourly on weekdays", /runs all day, every day/],
    ["every 2 hours between 9 and 5", /runs all day, every day/],
    ["every 2 hours from 9 to 5", /runs all day, every day/],
    ["every 5 minutes", /every 15 minutes at the most/],
    ["every 30 hours", /every 24 hours at the least/],
    ["every other minute", /every 15 minutes at the most/],
    ["every day except weekends", /can't have exceptions/],
    ["every weekday except Friday", /can't have exceptions/],
    ["every day until Friday", /can't have exceptions/],
    ["every Friday through December", /can't have exceptions/],
    ["on the 1st and 15th of every month", /one day of the month/],
    ["every second Tuesday", /every other Tuesday" or "the second Tuesday of every month/],
    ["every other weekday", /"Every other" works with/],
    ["every 0 days", /1 to 99/],
    ["every 150 weeks", /1 to 99/],
    ["every year on 31 February", /Feb has no day 31/],
  ];
  for (const [phrase, why] of refused) {
    assert.equal(parseRepeat(phrase), null, phrase);
    assert.match(repeatTrouble(phrase) ?? "", why, phrase);
  }
  assert.equal(repeatTrouble("every day at 9"), null);
  assert.equal(repeatTrouble("now and then"), null, "nothing more to say than the examples");
});

test("clock times the old parser defaulted to 09:00 are read (second review of #9)", () => {
  // Spoken and 24-hour forms: each was 09:00 before and after the first fix, whatever was said.
  const rows: [string, Repeat][] = [
    ["every day at half past 8", { freq: "daily", time: "08:30" }],
    ["every weekday at quarter to 7", { freq: "weekdays", time: "06:45" }],
    ["every day at seven thirty", { freq: "daily", time: "07:30" }],
    ["every Monday at ten past 4", { freq: "weekly", days: [1], time: "04:10" }],
    ["every day around 7", { freq: "daily", time: "07:00" }],
    ["every weekday at 0930", { freq: "weekdays", time: "09:30" }],
    ["every day at 1730", { freq: "daily", time: "17:30" }],
    ["every Sunday evening at half past 8", { freq: "weekly", days: [0], time: "20:30" }],
    // A date's day isn't a time: "March 3 in the morning" is 08:00 on 3 March, not 03:00.
    ["yearly on March 3 in the morning", { freq: "yearly", month: 3, monthDay: 3, time: "08:00" }],
    ["every year on Dec 25 in the morning", { freq: "yearly", month: 12, monthDay: 25, time: "08:00" }],
  ];
  for (const [phrase, want] of rows) assert.deepEqual(parseRepeat(phrase), want, phrase);
  // An iCalendar rule was "weekly" on the default day (BYDAY ignored): refused, with what to send instead.
  assert.equal(parseRepeat("FREQ=WEEKLY;BYDAY=MO"), null);
  assert.match(repeatTrouble("FREQ=WEEKLY;BYDAY=MO") ?? "", /plain English/);
});

test("a repeat the tools can't read says why", () => {
  assert.throws(() => parseRepeatArg("every weekday at 25:30", undefined), /Couldn't understand the repeat "every weekday at 25:30"\. "25:30" isn't a time of day.*Plain English/);
  assert.throws(() => parseRepeatArg("now and then", undefined), /^ToolError: Couldn't understand the repeat "now and then"\. Plain English/);
});

test("nextOccurrence: daily, weekdays, weekly, interval", () => {
  // Wed 18 Nov 2026
  const wed10 = local(2026, 11, 18, 10, 0);
  assert.equal(nextOccurrence({ freq: "daily", time: "08:00" }, wed10), local(2026, 11, 19, 8, 0));
  assert.equal(nextOccurrence({ freq: "daily", time: "12:00" }, wed10), local(2026, 11, 18, 12, 0));
  const fri10 = local(2026, 11, 20, 10, 0);
  assert.equal(nextOccurrence({ freq: "weekdays", time: "08:00" }, fri10), local(2026, 11, 23, 8, 0), "Friday → Monday");
  assert.equal(nextOccurrence({ freq: "weekly", days: [0], time: "18:00" }, wed10), local(2026, 11, 22, 18, 0));
  assert.equal(nextOccurrence({ freq: "weekly", days: [3], time: "10:00" }, wed10), local(2026, 11, 25, 10, 0), "same time today → next week");
  // Interval stays on its grid.
  const anchor = local(2026, 11, 18, 9, 0);
  assert.equal(nextOccurrence({ freq: "interval", everyMinutes: 60 }, local(2026, 11, 18, 11, 30), anchor), local(2026, 11, 18, 12, 0));
  assert.equal(nextOccurrence({ freq: "interval", everyMinutes: 60 }, wed10), wed10 + 3600_000);
});

test("nextOccurrence keeps the wall-clock time across DST changes", () => {
  // Whatever this machine's zone is, every result must be 08:00 local on consecutive days.
  let t = local(2026, 3, 1, 9, 0);
  for (let i = 0; i < 400; i++) {
    const n = nextOccurrence({ freq: "daily", time: "08:00" }, t);
    const d = new Date(n);
    assert.equal(d.getHours(), 8);
    assert.equal(d.getMinutes(), 0);
    const prev = new Date(t);
    const gapDays = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - new Date(prev.getFullYear(), prev.getMonth(), prev.getDate()).getTime()) / 86400_000);
    assert.equal(gapDays, 1);
    t = n;
  }
});

function service() {
  const db = new Db(":memory:");
  const fired: string[] = [];
  const svc = new TimerService(db, createLogger("t"), (t) => fired.push(t.id));
  const changes: number[] = [];
  svc.onChange = (p) => changes.push(p.length);
  return { db, svc, fired, changes };
}

test("timers: create, list soonest first, snooze, cancel, change events", () => {
  const { db, svc, changes } = service();
  const now = Date.now();
  const a = svc.create("reminder", "later", now + 3 * 3600_000);
  const b = svc.create("routine", "Morning briefing", now + 3600_000, { repeat: { freq: "weekdays", time: "07:30" }, prompt: "Give me my briefing" });
  assert.deepEqual(svc.pending().map((t) => t.id), [b.id, a.id]);
  assert.equal(svc.get(b.id)!.prompt, "Give me my briefing");
  assert.deepEqual(svc.get(b.id)!.repeat, { freq: "weekdays", time: "07:30" });
  const s = svc.snooze(a.id, 10);
  assert.equal(s.dueAt, a.dueAt + 600_000, "snoozing something still pending pushes it later, never sooner");
  assert.deepEqual(svc.pending().map((t) => t.id), [b.id, a.id]);
  assert.throws(() => svc.snooze(a.id, 0), /1 to 1440/);
  assert.ok(svc.cancel(a.id));
  assert.equal(svc.cancel(a.id), false);
  assert.throws(() => svc.snooze(a.id, 5), /no longer pending/);
  assert.throws(() => svc.create("routine", "x", now + 1000), /needs a prompt/);
  assert.throws(() => svc.create("timer", "x", now + 1000, { repeat: { freq: "daily", time: "08:00" } }), /don't repeat/);
  assert.throws(() => svc.create("reminder", "x", 8.64e15 + 1), /too far ahead/);
  assert.throws(() => svc.create("reminder", "x", NaN), /too far ahead/);
  assert.equal(svc.pending().length, 1, "nothing stored for a bad time");
  assert.deepEqual(changes, [1, 2, 2, 1]);
  svc.dispose();
  db.close();
});

test("a repeating item re-arms after it fires; a one-off is done", async () => {
  const { db, svc, fired } = service();
  const one = svc.create("reminder", "once", Date.now() + 20);
  const rep = svc.create("reminder", "every 15", Date.now() + 30, { repeat: { freq: "interval", everyMinutes: 15 } });
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(fired.sort(), [one.id, rep.id].sort());
  const left = svc.pending();
  assert.deepEqual(left.map((t) => t.id), [rep.id]);
  assert.ok(left[0].dueAt > Date.now() + 14 * 60_000, "next run 15 minutes later");
  svc.dispose();
  db.close();
});

test("Snooze on a one-off that just went off brings it back; routines and old ones can't", async () => {
  const { db, svc, fired } = service();
  const one = svc.create("timer", "pasta", Date.now() + 10);
  const rt = svc.create("routine", "Plan", Date.now() + 10, { prompt: "Plan my day" });
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(fired.sort(), [one.id, rt.id].sort());
  assert.equal(svc.pending().length, 0);
  const s = svc.snooze(one.id, 10);
  assert.ok(Math.abs(s.dueAt - (Date.now() + 600_000)) < 2000);
  assert.deepEqual(svc.pending().map((t) => t.id), [one.id]);
  assert.throws(() => svc.snooze(rt.id, 10), /no longer pending/);
  db.run("UPDATE timers SET fired_at = ? WHERE id = ?", Date.now() - 13 * 3600_000, one.id);
  assert.throws(() => svc.snooze(one.id, 10), /no longer pending/);
  svc.dispose();
  db.close();
});

test("missed repeating items fire once on startup and roll forward", () => {
  const db = new Db(":memory:");
  const now = Date.now();
  db.run("INSERT INTO timers(id, kind, label, due_at, created_at, repeat_json) VALUES('r1', 'reminder', 'meds', ?, ?, ?)", now - 3600_000, now - 86400_000, JSON.stringify({ freq: "daily", time: "08:00" }));
  db.run("INSERT INTO timers(id, kind, label, due_at, created_at, repeat_json) VALUES('r2', 'reminder', 'old', ?, ?, ?)", now - 3 * 86400_000, now - 9 * 86400_000, JSON.stringify({ freq: "daily", time: "08:00" }));
  const late: string[] = [];
  const svc = new TimerService(db, createLogger("t"), (t, o) => o.late && late.push(t.id));
  svc.start();
  assert.deepEqual(late, ["r1"], "only the recently missed one is announced");
  for (const t of svc.pending()) assert.ok(t.dueAt > now, `${t.id} rolled forward`);
  svc.dispose();
  db.close();
});

test("set_reminder / set_routine tools validate repeat and return undo data", async () => {
  const { db, svc } = service();
  const tools = Object.fromEntries(timerTools(svc).map((t) => [t.name, t]));
  const ctx = { conversationId: "cv_1" } as never;
  const r = (await tools.set_reminder.run({ text: "stand up", repeat: "every weekday at 8" }, ctx)) as { text: string; undo: { kind: string; id: string } };
  assert.match(r.text, /repeats every weekday at 08:00/);
  assert.equal(r.undo.kind, "timer");
  await assert.rejects(tools.set_reminder.run({ text: "x", repeat: "sometimes" }, ctx), /Couldn't understand the repeat/);
  await assert.rejects(tools.set_reminder.run({ text: "x" }, ctx), /Say when/);
  const rt = (await tools.set_routine.run({ label: "Week plan", prompt: "Plan my week", repeat: "every Sunday evening" }, ctx)) as { text: string };
  assert.match(rt.text, /Routine "Week plan" scheduled/);
  const list = await tools.list_timers.run({}, ctx);
  assert.match(String(list), /Routine "Week plan"/);
  assert.match(describeTimers(svc.pending()), /runs "Plan my week"/);
  assert.doesNotMatch(tools.set_reminder.description + tools.set_timer.description, /aloud/);
  svc.dispose();
  db.close();
});

test("monthly, yearly and every-N repeats: parsing, the month-end rule, and their next runs", () => {
  const nov20 = local(2026, 11, 20, 10, 0); // Friday 20 Nov
  // "Pay rent on the 1st", "last Friday of the month", "every 2 weeks", "every year on 14 March".
  assert.deepEqual(parseRepeat("on the 1st of every month", undefined, nov20), { freq: "monthly", monthDay: 1, time: "09:00" });
  assert.deepEqual(parseRepeat("monthly on the 31st at 8am"), { freq: "monthly", monthDay: 31, time: "08:00" });
  assert.deepEqual(parseRepeat("the last day of the month"), { freq: "monthly", monthDay: -1, time: "09:00" });
  assert.deepEqual(parseRepeat("last Friday of the month at 5pm"), { freq: "monthly", nth: -1, days: [5], time: "17:00" });
  assert.deepEqual(parseRepeat("first monday of every month"), { freq: "monthly", nth: 1, days: [1], time: "09:00" });
  assert.deepEqual(parseRepeat("every month", "07:00", nov20), { freq: "monthly", monthDay: 20, time: "07:00" }, "the day from `when`");
  assert.deepEqual(parseRepeat("every 3 months on the 15th"), { freq: "monthly", monthDay: 15, time: "09:00", interval: 3 });
  assert.deepEqual(parseRepeat("every 2 weeks", "08:00", nov20), { freq: "weekly", days: [5], time: "08:00", interval: 2 }, "the weekday from `when`");
  assert.deepEqual(parseRepeat("every other Tuesday at 6pm"), { freq: "weekly", days: [2], time: "18:00", interval: 2 });
  assert.deepEqual(parseRepeat("fortnightly on monday"), { freq: "weekly", days: [1], time: "09:00", interval: 2 });
  assert.deepEqual(parseRepeat("every 3 days at 7"), { freq: "daily", time: "07:00", interval: 3 });
  assert.deepEqual(parseRepeat("every year on 14 March"), { freq: "yearly", month: 3, monthDay: 14, time: "09:00" });
  assert.deepEqual(parseRepeat("every March 14th at 8am"), { freq: "yearly", month: 3, monthDay: 14, time: "08:00" });
  assert.deepEqual(parseRepeat("annually", undefined, nov20), { freq: "yearly", month: 11, monthDay: 20, time: "09:00" });
  // The old ones are unchanged.
  // "Every 2nd Tuesday" was every Tuesday: every other one or the month's 2nd? Asked now (review 1.19 #9).
  assert.equal(parseRepeat("every 2nd tuesday"), null);
  assert.match(repeatTrouble("every 2nd tuesday") ?? "", /every other Tuesday" or "the 2nd Tuesday of every month/);
  assert.deepEqual(parseRepeat("every Monday and Thursday at 6pm"), { freq: "weekly", days: [1, 4], time: "18:00" });

  // The 31st in a short month falls on its last day; 29 Feb on the 28th.
  const m31 = { freq: "monthly", monthDay: 31, time: "09:00" } as const;
  let t = local(2027, 1, 31, 10, 0);
  const runs: string[] = [];
  for (let i = 0; i < 4; i++) {
    t = nextOccurrence(m31, t, t);
    runs.push(new Date(t).toDateString());
  }
  assert.deepEqual(runs, ["Sun Feb 28 2027", "Wed Mar 31 2027", "Fri Apr 30 2027", "Mon May 31 2027"]);
  assert.equal(nextOccurrence({ freq: "yearly", month: 2, monthDay: 29, time: "09:00" }, local(2027, 1, 1)), local(2027, 2, 28, 9, 0));
  assert.equal(nextOccurrence({ freq: "monthly", nth: -1, days: [5], time: "17:00" }, nov20), local(2026, 11, 27, 17, 0));
  assert.equal(nextOccurrence({ freq: "monthly", nth: 2, days: [2], time: "09:00" }, nov20), local(2026, 12, 8, 9, 0));
  assert.equal(nextOccurrence({ freq: "monthly", monthDay: -1, time: "09:00" }, nov20), local(2026, 11, 30, 9, 0));
  assert.equal(nextOccurrence({ freq: "yearly", month: 3, monthDay: 14, time: "09:00" }, nov20), local(2027, 3, 14, 9, 0));
  // Every 2 weeks counts from the run that went by; every 3 months too.
  const biweekly: Repeat = { freq: "weekly", days: [5], time: "08:00", interval: 2 };
  const first = nextOccurrence(biweekly, nov20);
  assert.equal(first, local(2026, 11, 27, 8, 0), "a new series starts on the next Friday");
  assert.equal(nextOccurrence(biweekly, first, first), local(2026, 12, 11, 8, 0));
  const q = { freq: "monthly", monthDay: 15, time: "09:00", interval: 3 } as const;
  assert.equal(nextOccurrence(q, local(2026, 11, 15, 9, 0), local(2026, 11, 15, 9, 0)), local(2027, 2, 15, 9, 0));
  assert.equal(nextOccurrence({ freq: "daily", time: "07:00", interval: 3 }, local(2026, 11, 20, 7, 0), local(2026, 11, 20, 7, 0)), local(2026, 11, 23, 7, 0));

  // Validation keeps only what each kind uses, and repeats stored before 1.9 still read the same.
  assert.deepEqual(validateRepeat({ freq: "monthly", monthDay: 31, time: "8:00", days: [1] }), { freq: "monthly", monthDay: 31, time: "08:00" });
  assert.deepEqual(validateRepeat({ freq: "weekly", days: [5], time: "08:00", interval: 1 }), { freq: "weekly", days: [5], time: "08:00" });
  assert.throws(() => validateRepeat({ freq: "yearly", month: 2, monthDay: 30, time: "08:00" }), /monthDay/);
  assert.throws(() => validateRepeat({ freq: "monthly", nth: 5, days: [1], time: "08:00" }), /nth/);
  assert.deepEqual(validateRepeat({ freq: "weekdays", time: "07:30" }), { freq: "weekdays", time: "07:30" });

  assert.equal(describeRepeat({ freq: "monthly", monthDay: 1, time: "09:00" }), "on the 1st of every month at 09:00");
  assert.equal(describeRepeat({ freq: "monthly", nth: -1, days: [5], time: "17:00" }), "on the last Fri of every month at 17:00");
  assert.equal(describeRepeat({ freq: "monthly", monthDay: -1, time: "09:00", interval: 3 }), "on the last day of every 3 months at 09:00");
  assert.equal(describeRepeat({ freq: "weekly", days: [5], time: "08:00", interval: 2 }), "every 2 weeks on Fri at 08:00");
  assert.equal(describeRepeat({ freq: "yearly", month: 3, monthDay: 14, time: "09:00" }), "every year on 14 Mar at 09:00");
});
