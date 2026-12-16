/**
 * Reminder and routine times as people say them: bare times later today, ISO dates, the calendar's phrases
 * ("monday 9am", "tonight at 8"), "tomorrow" said after midnight, a repeat's first run on its own days, and the
 * confirmation that always names the weekday. All in this PC's zone (local Date), like the reminders themselves.
 */
import { test } from "node:test";
import type { Repeat } from "@jarvis/protocol";
import assert from "node:assert/strict";
import { parseWhen as calWhen } from "../src/calendar/when.ts";
import { systemZone } from "../src/calendar/zone.ts";
import { Db } from "../src/db.ts";
import { firstDue, fmtWhen, parseWhen, TimerService, timerTools } from "../src/timers.ts";
import { createLogger } from "../src/util/log.ts";

const L = (y: number, m: number, d: number, h = 0, mi = 0) => new Date(y, m - 1, d, h, mi).getTime();
const at = (ms: number) => new Date(ms);
// 2026-11-20 is a Friday, 11-23 a Monday.
const FRI_1540 = L(2026, 11, 20, 15, 40);

test("a bare '3:45' said at 15:40 is in five minutes, not 3:45 tomorrow morning", () => {
  assert.equal(parseWhen("3:45", at(FRI_1540)), L(2026, 11, 20, 15, 45));
  assert.equal(parseWhen("at 3:45", at(FRI_1540)), L(2026, 11, 20, 15, 45));
  // Earlier ones still work: am when it's still ahead, pm when that's next, else tomorrow.
  assert.equal(parseWhen("9:30", at(L(2026, 11, 20, 8, 0))), L(2026, 11, 20, 9, 30));
  assert.equal(parseWhen("3:30", at(L(2026, 11, 20, 23, 0))), L(2026, 11, 21, 3, 30));
  assert.equal(parseWhen("15:30", at(FRI_1540)), L(2026, 11, 21, 15, 30));
  assert.equal(parseWhen("3pm", at(FRI_1540)), L(2026, 11, 21, 15, 0));
  assert.equal(parseWhen("noon", at(FRI_1540)), L(2026, 11, 21, 12, 0));
  assert.equal(parseWhen("in 20 minutes", at(FRI_1540)), FRI_1540 + 20 * 60_000);
});

test("an ISO date with no time is that day in local time (09:00), and a time after it is accepted", () => {
  const now = at(L(2026, 11, 20, 10, 0));
  assert.equal(parseWhen("2026-11-25", now), L(2026, 11, 25, 9, 0));
  assert.equal(parseWhen("2026-11-25 9am", now), L(2026, 11, 25, 9, 0));
  assert.equal(parseWhen("2026-11-25 18:30", now), L(2026, 11, 25, 18, 30));
  assert.equal(parseWhen("2026-11-25T15:30", now), L(2026, 11, 25, 15, 30));
  assert.equal(parseWhen("2026-11-25T15:30:00Z", now), Date.parse("2026-11-25T15:30:00Z"));
});

test("reminder times the calendar understands: 'monday 9am', 'tonight at 8', '9:30pm tomorrow', 'in 2 days'", () => {
  const now = at(L(2026, 11, 20, 10, 0)); // Friday
  assert.equal(parseWhen("monday 9am", now), L(2026, 11, 23, 9, 0));
  assert.equal(parseWhen("tonight at 8", now), L(2026, 11, 20, 20, 0));
  assert.equal(parseWhen("9:30pm tomorrow", now), L(2026, 11, 21, 21, 30));
  assert.equal(parseWhen("tomorrow at 3", now), L(2026, 11, 21, 15, 0), "calendar habit: 3 is the afternoon");
  assert.equal(parseWhen("tomorrow", now), L(2026, 11, 21, 9, 0));
  assert.equal(parseWhen("tomorrow morning", now), L(2026, 11, 21, 9, 0));
  assert.equal(parseWhen("next tuesday at 10:15", now), L(2026, 11, 24, 10, 15));
  assert.equal(parseWhen("in 2 days at 5pm", now), L(2026, 11, 22, 17, 0));
  assert.equal(parseWhen("nov 30 at 7:45am", now), L(2026, 11, 30, 7, 45));
  // Friday 09:00 has gone by: the Friday after.
  assert.equal(parseWhen("friday 9am", now), L(2026, 11, 27, 9, 0));
  // Not a time (a place said as the time, or nonsense): null, so set_reminder can treat it as a place.
  assert.equal(parseWhen("when I get home", now), null);
  assert.equal(parseWhen("whenever", now), null);
});

test("'tomorrow' said between midnight and 04:00 is the day that's starting, while the time is still ahead", () => {
  const late = at(L(2026, 11, 23, 0, 30)); // Monday 00:30, still Sunday night for the user
  assert.equal(parseWhen("tomorrow at 9", late), L(2026, 11, 23, 9, 0));
  assert.equal(parseWhen("tomorrow", late), L(2026, 11, 23, 9, 0));
  assert.equal(parseWhen("tomorrow at 00:15", late), L(2026, 11, 24, 0, 15), "already gone today: the real tomorrow");
  assert.equal(parseWhen("tomorrow at 9", at(L(2026, 11, 23, 5, 0))), L(2026, 11, 24, 9, 0), "after 4 it's the next day");
  // The calendar reads it the same way.
  const zone = systemZone();
  assert.deepEqual(calWhen("tomorrow at 9", L(2026, 11, 23, 0, 30), zone).date, { y: 2026, m: 11, d: 23 });
  assert.deepEqual(calWhen("tomorrow at 9", L(2026, 11, 23, 12, 0), zone).date, { y: 2026, m: 11, d: 24 });
  // The confirmation always names the weekday, so a wrong guess shows.
  assert.match(fmtWhen(L(2026, 11, 23, 9, 0), L(2026, 11, 23, 0, 30)), /^Monday at 09:00 \(today\)$/);
  assert.match(fmtWhen(L(2026, 11, 24, 9, 0), L(2026, 11, 23, 12, 0)), /^Tuesday at 09:00 \(tomorrow\)$/);
  assert.match(fmtWhen(L(2026, 11, 26, 9, 0), L(2026, 11, 23, 12, 0)), /^Thursday 26 November at 09:00$/);
});

test("a repeat's first run is on its own days ('every weekday' set on Friday evening, 'every Monday' on a Tuesday)", () => {
  const wk = { freq: "weekdays", time: "08:00" } as const;
  assert.equal(firstDue("8am", wk, L(2026, 11, 20, 20, 0)), L(2026, 11, 23, 8, 0), "Monday, not Saturday");
  const mon: Repeat = { freq: "weekly", days: [1], time: "08:00" };
  assert.equal(firstDue("8am", mon, L(2026, 11, 24, 10, 0)), L(2026, 11, 30, 8, 0), "next Monday, not Wednesday");
  // A when on one of its days is kept, even at another time.
  assert.equal(firstDue("tomorrow 9am", { freq: "daily", time: "08:00" }, L(2026, 11, 20, 10, 0)), L(2026, 11, 21, 9, 0));
  // A start date that isn't one of its days: the first of them on or after it.
  assert.equal(firstDue("2026-12-01", mon, L(2026, 11, 20, 10, 0)), L(2026, 12, 7, 8, 0));
});

test("the calendar: 'lunch at 12:30' is 12:30 (lunch is only a fallback), and 'lunch' stays in the name", () => {
  const zone = systemZone();
  const now = L(2026, 11, 20, 10, 0);
  assert.deepEqual(calWhen("lunch at 12:30", now, zone).time, { hh: 12, mm: 30 });
  const p = calWhen("lunch with Ana friday at 1:15", now, zone);
  assert.deepEqual(p.time, { hh: 13, mm: 15 });
  assert.match(p.rest, /lunch with ana/);
  assert.deepEqual(calWhen("lunch tomorrow", now, zone).time, { hh: 12, mm: 0 });
});

test("cancel_timer: 'cancel the timer' with two unnamed timers asks which, with the time left on each", async () => {
  const db = new Db(":memory:");
  const svc = new TimerService(db, createLogger("t"), () => {});
  svc.create("timer", "Timer", Date.now() + 5 * 60_000);
  svc.create("timer", "Timer", Date.now() + 20 * 60_000);
  const cancel = timerTools(svc).find((t) => t.name === "cancel_timer")!;
  const r = await cancel.run({ target: "timer" }, { conversationId: "c" } as never);
  assert.equal(typeof r, "string");
  assert.match(String(r), /Which one/);
  assert.match(String(r), /5 min/);
  assert.match(String(r), /20 min/);
  assert.equal(svc.pending().length, 2, "nothing cancelled");
  // Two copies of the same named reminder (made twice) still go together.
  svc.create("reminder", "Call Mum", Date.now() + 60 * 60_000);
  svc.create("reminder", "Call Mum", Date.now() + 60 * 60_000);
  const both = (await cancel.run({ target: "call mum" }, { conversationId: "c" } as never)) as { text: string };
  assert.match(both.text, /Cancelled 2 items/);
  svc.dispose();
  db.close();
});

test("set_reminder: 'pay rent on the 1st', 'last Friday of the month', 'every 2 weeks' and 'every year on 14 March'", async () => {
  const db = new Db(":memory:");
  const svc = new TimerService(db, createLogger("t"), () => {});
  const set = timerTools(svc).find((t) => t.name === "set_reminder")!;
  const run = async (a: Record<string, string>) => (await set.run({ text: "x", ...a }, { conversationId: "c" } as never)) as { text: string };
  const rent = await run({ text: "pay rent", repeat: "on the 1st of every month", when: "9am" });
  assert.match(rent.text, /It repeats on the 1st of every month at 09:00/);
  const r = svc.pending().find((t) => t.label === "pay rent")!;
  assert.equal(new Date(r.dueAt).getDate(), 1, "first run on the 1st, not tomorrow");
  assert.equal(new Date(r.dueAt).getHours(), 9);
  const fri = await run({ text: "timesheet", repeat: "last Friday of the month at 4pm" });
  assert.match(fri.text, /last Fri of every month at 16:00/);
  const fd = new Date(svc.pending().find((t) => t.label === "timesheet")!.dueAt);
  assert.equal(fd.getDay(), 5);
  assert.ok(fd.getDate() + 7 > new Date(fd.getFullYear(), fd.getMonth() + 1, 0).getDate(), "the last one");
  assert.match((await run({ text: "bins", repeat: "every 2 weeks", when: "friday 7am" })).text, /every 2 weeks on Fri at 07:00/);
  assert.match((await run({ text: "anniversary", repeat: "every year on 14 March" })).text, /every year on 14 Mar at 09:00/);
  assert.equal(new Date(svc.pending().find((t) => t.label === "anniversary")!.dueAt).getMonth(), 2);
  svc.dispose();
  db.close();
});
