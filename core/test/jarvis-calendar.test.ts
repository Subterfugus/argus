/**
 * Argus's own calendar: natural times, recurrence (DST, exceptions, scopes), time zones, conflicts, free time,
 * the `calendar` tool, undo, alerts, phone sync and .ics export.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { CalendarAlert } from "@jarvis/protocol";
import { CalendarService, type Fetcher } from "../src/calendar/feeds.ts";
import { CalendarAlerts } from "../src/calendar/alerts.ts";
import { exportIcs } from "../src/calendar/export.ts";
import { occurrences, parseIcs, wallToEpoch } from "../src/calendar/ics.ts";
import { freeSlots } from "../src/calendar/plan.ts";
import { describeCalRepeat, fromRrule, toRrule } from "../src/calendar/rules.ts";
import { defFromInput, type EventDef, ScopeNeeded } from "../src/calendar/store.ts";
import { calendarTool } from "../src/calendar/tool.ts";
import { calendarRpc } from "../src/calendar/rpc.ts";
import type { ActivityLog } from "../src/activity.ts";
import type { Hub } from "../src/server.ts";
import { calendarAdapter } from "../src/notices/calendar.ts";
import { parseWhen } from "../src/calendar/when.ts";
import { wallOf } from "../src/calendar/zone.ts";
import { claimedAction } from "../src/providers/claim-guard.ts";
import { Db } from "../src/db.ts";
import { ToolError, type ToolContext, type ToolResult, type UndoSpec } from "../src/tools/types.ts";
import { createLogger } from "../src/util/log.ts";

const Z = "America/New_York";
/** Sat 21 Nov 2026, 10:00 in New York. */
const NOW = wallToEpoch(2026, 11, 21, 10, 0, 0, Z);
const ny = (y: number, m: number, d: number, hh = 0, mm = 0) => wallToEpoch(y, m, d, hh, mm, 0, Z);
const hhmm = (ms: number, z = Z) => {
  const w = wallOf(ms, z);
  return `${String(w.hh).padStart(2, "0")}:${String(w.mm).padStart(2, "0")}`;
};
const day = (ms: number, z = Z) => {
  const w = wallOf(ms, z);
  return `${w.m}/${w.d}`;
};

const FEED = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "BEGIN:VEVENT",
  "UID:dentist-1",
  "SUMMARY:Dentist",
  "DTSTART;TZID=America/New_York:20261124T150000",
  "DTEND;TZID=America/New_York:20261124T160000",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

function setup(opts: { feed?: boolean } = {}) {
  const clock = { now: NOW };
  const db = new Db(":memory:");
  const fetcher: Fetcher = async () => ({ status: 200, text: FEED });
  const svc = new CalendarService(db, createLogger("test"), fetcher, { zone: () => Z, clock: () => clock.now });
  const tool = calendarTool(svc);
  const ctx = { voice: false } as unknown as ToolContext;
  const run = async (args: Record<string, unknown>): Promise<ToolResult> => {
    const r = await tool.run(args, ctx);
    return typeof r === "string" ? { text: r } : r;
  };
  const fails = async (args: Record<string, unknown>): Promise<string> => {
    try {
      await tool.run(args, ctx);
    } catch (e) {
      assert.ok(e instanceof ToolError, String(e));
      return e.message;
    }
    assert.fail(`expected a ToolError for ${JSON.stringify(args)}`);
  };
  const ready = opts.feed ? svc.addFeed("https://calendar.proton.me/api/calendar/v1/url/abc/calendar.ics", "Proton") : Promise.resolve();
  return { db, svc, clock, run, fails, ready };
}

const def = (title: string, start: [number, number, number, number, number], mins: number, extra: Partial<EventDef> = {}): EventDef => {
  const s = { y: start[0], m: start[1], d: start[2], hh: start[3], mm: start[4] };
  const e = wallOf(ny(s.y, s.m, s.d, s.hh, s.mm) + mins * 60_000, Z);
  return { title, start: s, end: e, tz: Z, allDay: false, alerts: [], ...extra };
};

// ───────────────────────────── natural times ─────────────────────────────

test("parseWhen: dates, times, ranges, parts of day and repeats, resolved in code", () => {
  const p = (s: string) => parseWhen(s, NOW, Z);
  assert.deepEqual([p("next Tuesday at 3").date, p("next Tuesday at 3").time], [{ y: 2026, m: 11, d: 24 }, { hh: 15, mm: 0 }]);
  const r = p("tomorrow 3-4pm");
  assert.deepEqual([r.date, r.time, r.endTime], [{ y: 2026, m: 11, d: 22 }, { hh: 15, mm: 0 }, { hh: 16, mm: 0 }]);
  assert.deepEqual([p("11-1pm").time, p("11-1pm").endTime], [{ hh: 11, mm: 0 }, { hh: 13, mm: 0 }]);
  assert.deepEqual(p("Nov 24 at 15:30").time, { hh: 15, mm: 30 });
  assert.deepEqual(p("12/25").date, { y: 2026, m: 12, d: 25 });
  assert.deepEqual(p("the 3rd").date, { y: 2026, m: 12, d: 3 }, "a day already past this month is next month's");
  assert.deepEqual(p("Friday morning").time, { hh: 9, mm: 0 });
  assert.equal(p("all day Saturday").allDay, true);
  assert.deepEqual(p("every other Friday").repeat, { freq: "weekly", interval: 2, days: [5] });
  assert.deepEqual(p("every other Friday").date, { y: 2026, m: 11, d: 27 }, "starts on the next Friday");
  assert.deepEqual(p("first Monday of the month at 7pm").repeat, { freq: "monthly", nth: 1 });
  assert.deepEqual(p("weekdays at 9 until Dec 20").repeat, { freq: "weekly", days: [1, 2, 3, 4, 5], until: "2026-12-20" });
  assert.deepEqual(p("every Monday and Wednesday at 6pm for 10 weeks").repeat?.until, "2027-01-31");
  assert.equal(p("every day at 7am 10 times").repeat?.count, 10);
  assert.deepEqual(p("next week").range, { from: { y: 2026, m: 11, d: 23 }, days: 7 });
  assert.equal(p("standup on Friday").rest, "standup");
  assert.equal(p("Thursday at 4 for 90 minutes").durationMin, 90);
  // Bare hours follow calendar habits: 1–6 pm, 7–11 am.
  assert.deepEqual(p("at 8").time, { hh: 8, mm: 0 });
  assert.deepEqual(p("at 5").time, { hh: 17, mm: 0 });
  // "next Tuesday" said on Monday is the Tuesday of next week.
  const monday = ny(2026, 11, 23, 10);
  assert.deepEqual(parseWhen("next Tuesday", monday, Z).date, { y: 2026, m: 12, d: 1 });
  assert.deepEqual(parseWhen("Tuesday", monday, Z).date, { y: 2026, m: 11, d: 24 });
});

test("repeats: RRULE round trip and plain descriptions", () => {
  const start = { y: 2026, m: 11, d: 27 };
  const rr = toRrule({ freq: "weekly", interval: 2, days: [5], until: "2026-12-31" }, start, Z);
  assert.match(rr, /^FREQ=WEEKLY;INTERVAL=2;BYDAY=FR;UNTIL=20270101T045959Z/);
  assert.deepEqual(fromRrule(rr, Z), { freq: "weekly", interval: 2, days: [5], until: "2026-12-31" });
  assert.equal(describeCalRepeat({ freq: "weekly", interval: 2, days: [5] }, start), "every other Friday");
  assert.equal(describeCalRepeat({ freq: "weekly", days: [1, 2, 3, 4, 5] }, start), "every weekday");
  assert.equal(describeCalRepeat({ freq: "monthly", nth: -1 }, start), "monthly on the last Friday");
});

// ───────────────────────────── store: recurrence, DST, scopes, undo ─────────────────────────────

test("a weekly 09:00 stays 09:00 across the DST change (and the gap is 7 days + 1 hour)", () => {
  const { svc } = setup();
  svc.jarvis.create(def("Standup", [2026, 10, 26, 9, 0], 15, { repeat: { freq: "weekly" } }));
  const ev = svc.jarvis.events(ny(2026, 10, 25), ny(2026, 11, 17));
  assert.deepEqual(ev.map((e) => day(e.start)), ["10/26", "11/2", "11/9", "11/16"]);
  assert.ok(ev.every((e) => hhmm(e.start) === "09:00" && hhmm(e.end!) === "09:15"));
  assert.equal(ev[1].start - ev[0].start, 7 * 86400_000 + 3600_000);
});

test("time zones: an event keeps its own zone's wall clock; all-day events span whole days", () => {
  const { svc } = setup();
  const london = svc.jarvis.create(defFromInput({ title: "Call London", start: Date.UTC(2026, 10, 24, 15, 0), end: Date.UTC(2026, 10, 24, 16, 0), tz: "Europe/London" }, Z));
  const e = svc.jarvis.events(ny(2026, 11, 24), ny(2026, 11, 25)).find((x) => x.eventId === london.instance.eventId)!;
  assert.equal(e.start, Date.UTC(2026, 10, 24, 15, 0));
  assert.equal(e.tz, "Europe/London");
  assert.equal(hhmm(e.start), "10:00", "10:00 in New York");
  const trip = svc.jarvis.create({ title: "Trip", start: { y: 2026, m: 12, d: 5, hh: 0, mm: 0 }, end: { y: 2026, m: 12, d: 8, hh: 0, mm: 0 }, tz: Z, allDay: true, alerts: [] });
  const t = svc.jarvis.events(ny(2026, 12, 6), ny(2026, 12, 7))[0];
  assert.equal(t.eventId, trip.instance.eventId);
  assert.equal(t.allDay, true);
  assert.equal(t.start, ny(2026, 12, 5));
  assert.equal(t.end, ny(2026, 12, 8));
});

test("repeating events: change one, this-and-following, all (exceptions move along); undo each", () => {
  const { svc } = setup();
  const gym = svc.jarvis.create(def("Gym", [2026, 11, 25, 18, 0], 60, { repeat: { freq: "weekly" } })).instance.eventId;
  const list = () => svc.jarvis.events(ny(2026, 11, 24), ny(2026, 12, 24)).map((e) => `${day(e.start)} ${hhmm(e.start)}`);
  assert.deepEqual(list(), ["11/25 18:00", "12/2 18:00", "12/9 18:00", "12/16 18:00", "12/23 18:00"]);
  assert.throws(() => svc.jarvis.update(gym, ny(2026, 12, 2, 18), undefined, { title: "x" }), ScopeNeeded);

  // One: Dec 2 at 19:00; it keeps its original occurrence id.
  const one = svc.jarvis.update(gym, ny(2026, 12, 2, 18), "one", { start: { y: 2026, m: 12, d: 2, hh: 19, mm: 0 } });
  assert.deepEqual(list(), ["11/25 18:00", "12/2 19:00", "12/9 18:00", "12/16 18:00", "12/23 18:00"]);
  const moved = svc.jarvis.events(ny(2026, 12, 2), ny(2026, 12, 3))[0];
  assert.equal(moved.occurrence, ny(2026, 12, 2, 18));
  assert.equal(hhmm(moved.end!), "20:00", "keeps its hour");
  assert.equal(svc.jarvis.restore(one.undo as Extract<UndoSpec, { kind: "calendar_restore" }>) > 0, true);
  assert.deepEqual(list(), ["11/25 18:00", "12/2 18:00", "12/9 18:00", "12/16 18:00", "12/23 18:00"]);

  // This and following: from Dec 9, at 07:00.
  const fol = svc.jarvis.update(gym, ny(2026, 12, 9, 18), "following", { start: { y: 2026, m: 12, d: 9, hh: 7, mm: 0 } });
  assert.deepEqual(list(), ["11/25 18:00", "12/2 18:00", "12/9 07:00", "12/16 07:00", "12/23 07:00"]);
  assert.notEqual(fol.instance!.eventId, gym, "a new series");
  svc.jarvis.restore(fol.undo as Extract<UndoSpec, { kind: "calendar_restore" }>);
  assert.deepEqual(list(), ["11/25 18:00", "12/2 18:00", "12/9 18:00", "12/16 18:00", "12/23 18:00"]);

  // Delete Dec 2 only, then move all of them to Thursdays: the deleted one stays deleted.
  const del = svc.jarvis.remove(gym, ny(2026, 12, 2, 18), "one");
  assert.deepEqual(list(), ["11/25 18:00", "12/9 18:00", "12/16 18:00", "12/23 18:00"]);
  const all = svc.jarvis.update(gym, ny(2026, 12, 9, 18), "all", { start: { y: 2026, m: 12, d: 10, hh: 18, mm: 30 } });
  assert.deepEqual(list(), ["11/26 18:30", "12/10 18:30", "12/17 18:30"]);
  assert.deepEqual(all.instance!.def.repeat, { freq: "weekly", days: [4] }, "every Thursday now");
  svc.jarvis.restore(all.undo as Extract<UndoSpec, { kind: "calendar_restore" }>);
  svc.jarvis.restore(del.undo as Extract<UndoSpec, { kind: "calendar_restore" }>);
  assert.deepEqual(list(), ["11/25 18:00", "12/2 18:00", "12/9 18:00", "12/16 18:00", "12/23 18:00"]);

  // Delete this and following, then all; undo brings them back.
  svc.jarvis.remove(gym, ny(2026, 12, 16, 18), "following");
  assert.deepEqual(list(), ["11/25 18:00", "12/2 18:00", "12/9 18:00"]);
  const gone = svc.jarvis.remove(gym, undefined, "all");
  assert.deepEqual(list(), []);
  svc.jarvis.restore(gone.undo as Extract<UndoSpec, { kind: "calendar_restore" }>);
  assert.deepEqual(list(), ["11/25 18:00", "12/2 18:00", "12/9 18:00"]);
});

test("monthly on the first Monday starts on the first real one; COUNT and UNTIL end a series", () => {
  const { svc } = setup();
  const p = parseWhen("first Monday of the month at 7pm", NOW, Z);
  svc.jarvis.create({ title: "Book club", start: { ...p.date!, ...p.time! }, end: { ...p.date!, hh: 20, mm: 0 }, tz: Z, allDay: false, alerts: [], repeat: p.repeat });
  assert.deepEqual(svc.jarvis.events(NOW, ny(2027, 3, 1)).map((e) => day(e.start)), ["12/7", "1/4", "2/1"]);
  svc.jarvis.create(def("Physio", [2026, 11, 23, 8, 0], 30, { repeat: { freq: "daily", count: 3 } }));
  assert.deepEqual(svc.jarvis.events(NOW, ny(2026, 12, 1)).filter((e) => e.title === "Physio").map((e) => day(e.start)), ["11/23", "11/24", "11/25"]);
});

// ───────────────────────────── conflicts and free time ─────────────────────────────

test("conflicts with a linked calendar's event; free time skips busy stretches", async () => {
  const { svc, ready } = setup({ feed: true });
  await ready;
  const call = svc.jarvis.create(def("Call with Sam", [2026, 11, 24, 15, 30], 60)).instance.eventId;
  const c = await svc.conflictsFor(call);
  assert.deepEqual(c.map((e) => [e.title, e.source]), [["Dentist", "feed"]]);
  svc.jarvis.create(def("Brunch", [2026, 11, 22, 11, 0], 90));
  const ev = await svc.events(ny(2026, 11, 22), ny(2026, 11, 23));
  const slots = freeSlots(ev, ny(2026, 11, 22), ny(2026, 11, 23), Z, { minutes: 60 });
  assert.deepEqual(slots.map((s) => `${hhmm(s.start)}-${hhmm(s.end)}`), ["09:00-11:00", "12:30-18:00"]);
});

// ───────────────────────────── the tool ─────────────────────────────

test("calendar tool: add resolves the words in code, says the date, warns of overlaps, and is undoable", async () => {
  const { svc, run, ready } = setup({ feed: true });
  await ready;
  const r = await run({ action: "add", title: "Call with Sam", when: "next Tuesday at 3:30" });
  assert.match(r.text, /Added "Call with Sam" to Argus's calendar: Tue 24 Nov 15:30–16:30; alert 15 min before\. It overlaps Dentist \(Tue 24 Nov 15:00–16:00\)/);
  assert.equal(r.undo?.kind, "calendar_restore");
  const rep = await run({ action: "add", title: "Gym", when: "every other Friday at 6pm", duration: "90 min" });
  assert.match(rep.text, /Fri 27 Nov 18:00–19:30.*repeating every other Friday/);
  const allDay = await run({ action: "add", title: "Trip", when: "Dec 5 until Dec 7" });
  assert.match(allDay.text, /Sat 5 Dec – Mon 7 Dec \(all day\); no alert/);
  svc.jarvis.restore(r.undo as Extract<UndoSpec, { kind: "calendar_restore" }>);
  assert.equal((await svc.events(ny(2026, 11, 24), ny(2026, 11, 25))).filter((e) => e.source === "jarvis").length, 0);
});

test("calendar tool: asks for a missing time, and for the scope of a repeating event", async () => {
  const { run, fails } = setup();
  assert.match(await fails({ action: "add", title: "Dentist", when: "Tuesday" }), /What time on Tue 24 Nov\?/);
  await run({ action: "add", title: "Standup", when: "weekdays at 9:30", duration: "15m" });
  assert.match(await fails({ action: "update", query: "standup", when: "10:00" }), /repeats \(every weekday\).*just the one on Mon 23 Nov/);
  // A day in the query means that one.
  const one = await run({ action: "update", query: "standup on Wednesday", when: "10:00" });
  assert.match(one.text, /Moved "Standup" to Wed 25 Nov 10:00–10:15 \(just this one\)/);
  const all = await run({ action: "update", query: "standup", when: "9:45", scope: "all" });
  assert.match(all.text, /\(all of them\)/);
  const found = await run({ action: "find", when: "next week" });
  assert.match(found.text, /Mon 23 Nov 09:45–10:00 — Standup \(every weekday\) \[Argus\]/);
  assert.match(found.text, /Wed 25 Nov 10:00–10:15 — Standup/, "the moved one keeps its own time");
  assert.equal(found.noActivity, true);
  assert.equal(found.visual?.kind, "timeline");
});

test("calendar tool: linked calendars are read-only, said plainly with the offer of an Argus copy", async () => {
  const { fails, ready } = setup({ feed: true });
  await ready;
  const m = await fails({ action: "update", query: "dentist", when: "Thursday at 4" });
  assert.match(m, /"Dentist" \(Tue 24 Nov 15:00–16:00\) is on Proton, which Argus can only read/);
  assert.match(m, /Offer to add an Argus copy/);
  assert.match(await fails({ action: "delete", query: "dentist" }), /can't be deleted here/);
});

test("calendar tool: move keeps the length, delete one occurrence, free time", async () => {
  const { run, fails } = setup();
  await run({ action: "add", title: "Lunch with Ana", when: "Monday 12:30-13:45", location: "Café Luz" });
  const mv = await run({ action: "update", query: "lunch ana", when: "Wednesday" });
  assert.match(mv.text, /Moved "Lunch with Ana" to Wed 25 Nov 12:30–13:45 at Café Luz/);
  const mv2 = await run({ action: "update", query: "lunch", when: "at 1" });
  assert.match(mv2.text, /Wed 25 Nov 13:00–14:15/);
  await run({ action: "add", title: "Yoga", when: "every Tuesday at 7am" });
  const d = await run({ action: "delete", query: "yoga on Dec 1" });
  assert.match(d.text, /Deleted Yoga \(just the one on Tue 1 Dec\)/);
  const f = await run({ action: "find", query: "yoga" });
  assert.doesNotMatch(f.text, /Tue 1 Dec/);
  assert.match(f.text, /Tue 24 Nov 07:00/);
  assert.match(await fails({ action: "delete", query: "piano" }), /Nothing on Argus's calendar matches "piano"/);
  const free = await run({ action: "free", when: "Wednesday afternoon", duration: "1h" });
  assert.match(free.text, /Wed 25 Nov: 12:00–13:00, 14:15–17:00/);
  // find with only time words in the query: they're the window, and one day also says when it's free.
  const wed = await run({ action: "find", query: "Wednesday afternoon" });
  assert.match(wed.text, /Lunch with Ana/);
  assert.match(wed.text, /Free \(12:00–\d\d:00\): .*14:15/);
  await run({ action: "add", title: "Brunch", when: "Sunday 11am" });
  await run({ action: "add", title: "Weekend away", when: "Dec 5 all day" });
  for (const query of ["weekend", "anything this weekend", "the weekend"]) {
    const w = await run({ action: "find", query });
    assert.match(w.text, /Brunch/, query);
    assert.doesNotMatch(w.text, /matching/, query);
  }
  assert.match((await run({ action: "find", query: "weekend away" })).text, /Sat 5 Dec/);
  assert.match((await run({ action: "find", when: "weekend" })).text, /Brunch/);
  // free reads the day from query too.
  assert.match((await run({ action: "free", query: "Wednesday afternoon", duration: "1h" })).text, /Wed 25 Nov: 12:00–13:00/);
  // A written date beats a (wrong) weekday next to it.
  const lunch = await run({ action: "add", title: "Lunch with Sam", when: "Saturday, 3 December 2026, 12:30" });
  assert.match(lunch.text, /Thu 3 Dec 12:30/);
  assert.match((await run({ action: "add", title: "Call", when: "on Fri 4 Dec at 9" })).text, /Fri 4 Dec 09:00/);
});

// ───────────────────────────── alerts ─────────────────────────────

test("alerts: fire once at the time, phones' deliveries use them up, missed ones for started events are dropped", () => {
  const { db, svc, clock } = setup();
  const alerts = new CalendarAlerts(db, svc.jarvis, createLogger("test"), () => clock.now);
  const fired: [CalendarAlert, boolean][] = [];
  alerts.onFire = (a, late) => fired.push([a, late]);
  try {
    svc.jarvis.create(def("Haircut", [2026, 11, 21, 11, 0], 30, { alerts: [15], location: "Main St" }));
    svc.jarvis.create(def("Pickup", [2026, 11, 21, 12, 0], 15, { alerts: [10] }));
    svc.jarvis.create({ title: "Mum's birthday", start: { y: 2026, m: 11, d: 22, hh: 0, mm: 0 }, end: { y: 2026, m: 11, d: 23, hh: 0, mm: 0 }, tz: Z, allDay: true, alerts: [0] });
    const p = alerts.pending();
    assert.deepEqual(p.map((a) => [a.title, hhmm(a.dueAt)]), [["Haircut", "10:45"], ["Pickup", "11:50"], ["Mum's birthday", "09:00"]]);
    assert.equal(p[0].body, "In 15 min · 11:00–11:30 · Main St");
    assert.match(p[0].key, /^cal:ev_[^~]+~\d+$/);
    clock.now = ny(2026, 11, 21, 10, 45);
    alerts.check();
    alerts.check();
    assert.deepEqual(fired.map(([a, late]) => [a.title, late]), [["Haircut", false]]);
    // The phone showed Pickup's alert while the PC slept.
    assert.deepEqual(alerts.delivered([p[1].key, "timer_x~1"]), [p[1].key]);
    clock.now = ny(2026, 11, 21, 13, 0);
    alerts.check();
    assert.equal(fired.length, 1, "Pickup was used up by the phone");
    assert.deepEqual(alerts.pending().map((a) => a.title), ["Mum's birthday"]);
  } finally {
    alerts.dispose();
  }
});

// ───────────────────────────── phone sync ─────────────────────────────

test("offline series edits compare the time of the edit, including create and partial delete", () => {
  const { svc } = setup();
  const at = NOW - 3600_000;
  const { eventId: id } = svc.jarvis.create(def("Meet", [2026, 11, 23, 8, 0], 30, { repeat: { freq: "daily" } }), { at }).instance;
  const day = (d: number) => ny(2026, 11, d, 8);
  svc.jarvis.update(id, day(23), "one", { title: "First" }, at + 1);
  svc.jarvis.update(id, day(24), "one", { title: "Second" }, at + 2);
  assert.equal(svc.jarvis.instance(id, day(23))?.def.title, "First");
  assert.equal(svc.jarvis.instance(id, day(24))?.def.title, "Second");
  assert.ok(!svc.jarvis.remove(id, day(25), "one", at + 3).kept);
  assert.ok(!svc.jarvis.remove(id, day(26), "one", at + 4).kept);
  svc.jarvis.update(id, day(27), "one", { title: "PC" });
  assert.equal(svc.jarvis.remove(id, day(27), "one", at + 5).kept, true);
});

// The phone's offline queue replayed through the real calendar.* handlers (1.19 review, finding 3). Mirrors
// CalendarSyncTest "an offline session on a repeating event…" on the phone's side. Modes as in lists.test.ts: new =
// a 1.19.1 phone, old = 1.19.0 (no `at` on a create, no `sentAt`), fast / slow = its clock an hour off, twice = every
// request sent again (an answer lost on the way back).
const CAL_MODES = ["new", "old", "fast", "slow", "twice"];
function phoneReplay(mode: string) {
  const s = setup();
  const handlers = new Map<string, (p: unknown, c: unknown) => unknown>();
  const hub = { rpc: (m: string, h: (p: unknown, c: unknown) => unknown) => handlers.set(m, h) } as unknown as Hub;
  calendarRpc(hub, s.svc, { pending: () => [] } as unknown as CalendarAlerts, { record: () => ({ id: "act" }) } as unknown as ActivityLog);
  const device = { auth: "device", device: { id: "phone-1" } };
  const base = NOW - 3 * 3600_000;
  const shift = mode === "fast" ? 3600_000 : mode === "slow" ? -3600_000 : 0;
  const call = async (m: string, p: Record<string, unknown>, client: unknown = device) => {
    try {
      return (await handlers.get(m)!(p, client)) as Record<string, any>;
    } catch (e) {
      return { error: String(e) };
    }
  };
  /** The phone sends a change it made at step k. */
  const phone = async (m: string, p: Record<string, unknown>, k: number) => {
    const params = { ...p, ...(mode === "old" && m === "calendar.create" ? {} : { at: base + k * 60_000 + shift }), ...(mode === "old" ? {} : { sentAt: Date.now() + shift }) };
    const r = await call(m, params);
    // The answer to the first was lost: the phone sends it again (what the PC does with it is what's checked).
    if (mode === "twice") await call(m, params);
    return r;
  };
  /** Something done on the PC at step k (before the phone reconnected). */
  const pc = <T>(k: number, f: () => T): T => {
    s.clock.now = base + k * 60_000;
    try {
      return f();
    } finally {
      s.clock.now = NOW;
    }
  };
  const list = (from = ny(2026, 11, 23), to = ny(2026, 11, 30)) => s.svc.jarvis.events(from, to).map((e) => `${day(e.start)} ${hhmm(e.start)} ${e.title}`);
  const meet = () => pc(0, () => s.svc.jarvis.create(def("Meet", [2026, 11, 23, 8, 0], 30, { repeat: { freq: "daily" } })).instance.eventId);
  return { ...s, phone, pc, list, meet, call };
}
const at8 = (d: number) => ny(2026, 11, d, 8);

for (const mode of CAL_MODES) {
  test(`phone replay (${mode}): two occurrences renamed, then a PC change between and after the phone's`, async () => {
    const r = phoneReplay(mode);
    const id = r.meet();
    assert.ok(!(await r.phone("calendar.update", { eventId: id, occurrence: at8(24), scope: "one", changes: { title: "First" } }, 1)).kept);
    assert.ok(!(await r.phone("calendar.update", { eventId: id, occurrence: at8(25), scope: "one", changes: { title: "Second" } }, 2)).kept);
    assert.deepEqual(r.list().slice(0, 3), ["11/23 08:00 Meet", "11/24 08:00 First", "11/25 08:00 Second"]);

    const q = phoneReplay(mode);
    const id2 = q.meet();
    q.pc(1.5, () => q.svc.jarvis.update(id2, at8(26), "one", { title: "PC" }));
    assert.equal((await q.phone("calendar.update", { eventId: id2, occurrence: at8(24), scope: "one", changes: { title: "First" } }, 1)).kept, true, "made before the PC's change: kept");
    assert.ok(!(await q.phone("calendar.update", { eventId: id2, occurrence: at8(25), scope: "one", changes: { title: "Second" } }, 2)).kept, "made after it: applied");
    assert.deepEqual(q.list().slice(0, 4), ["11/23 08:00 Meet", "11/24 08:00 Meet", "11/25 08:00 Second", "11/26 08:00 PC"]);

    const z = phoneReplay(mode);
    const id3 = z.meet();
    z.pc(3, () => z.svc.jarvis.update(id3, at8(26), "one", { title: "PC" }));
    assert.equal((await z.phone("calendar.update", { eventId: id3, occurrence: at8(24), scope: "one", changes: { title: "First" } }, 1)).kept, true);
    assert.equal((await z.phone("calendar.delete", { eventId: id3, occurrence: at8(25), scope: "one" }, 2)).kept, true);
    assert.deepEqual(z.list().slice(0, 4), ["11/23 08:00 Meet", "11/24 08:00 Meet", "11/25 08:00 Meet", "11/26 08:00 PC"]);
  });

  test(`phone replay (${mode}): "this and following" moved, then one of those renamed and one deleted by their old ids`, async () => {
    const r = phoneReplay(mode);
    const id = r.meet();
    const fol = await r.phone("calendar.update", { eventId: id, occurrence: at8(25), scope: "following", changes: { title: "Late meet", start: ny(2026, 11, 25, 9), end: ny(2026, 11, 25, 9, 30) } }, 1);
    assert.ok(!fol.error && !fol.kept, String(fol.error));
    assert.ok(!(await r.phone("calendar.update", { eventId: id, occurrence: at8(27), scope: "one", changes: { title: "Special" } }, 2)).error);
    assert.ok(!(await r.phone("calendar.delete", { eventId: id, occurrence: at8(28), scope: "one" }, 3)).error);
    assert.deepEqual(r.list(), ["11/23 08:00 Meet", "11/24 08:00 Meet", "11/25 09:00 Late meet", "11/26 09:00 Late meet", "11/27 09:00 Special", "11/29 09:00 Late meet"]);
  });

  test(`phone replay (${mode}): the whole series moved, then an occurrence deleted by its old id`, async () => {
    const r = phoneReplay(mode);
    const id = r.meet();
    assert.ok(!(await r.phone("calendar.update", { eventId: id, occurrence: at8(24), scope: "all", changes: { start: ny(2026, 11, 24, 9), end: ny(2026, 11, 24, 9, 30) } }, 1)).error);
    assert.ok(!(await r.phone("calendar.delete", { eventId: id, occurrence: at8(26), scope: "one" }, 2)).error);
    assert.deepEqual(r.list(), ["11/23 09:00 Meet", "11/24 09:00 Meet", "11/25 09:00 Meet", "11/27 09:00 Meet", "11/28 09:00 Meet", "11/29 09:00 Meet"]);
  });

  // Second review (2026-12-15): a move whose old occurrences are still dates of the series (a daily one moved a day,
  // Mon/Wed moved two days to Wed/Fri, any weekly one moved a week) sent the phone's next edit to the wrong one, and
  // the move itself sent again moved the series a second time.
  test(`phone replay (${mode}): a daily series moved a day, then one renamed by its old id`, async () => {
    const r = phoneReplay(mode);
    const id = r.meet();
    assert.ok(!(await r.phone("calendar.update", { eventId: id, occurrence: at8(24), scope: "all", changes: { start: at8(25), end: ny(2026, 11, 25, 8, 30) } }, 1)).error);
    assert.ok(!(await r.phone("calendar.update", { eventId: id, occurrence: at8(26), scope: "one", changes: { title: "Special" } }, 2)).error);
    assert.deepEqual(r.list(), ["11/24 08:00 Meet", "11/25 08:00 Meet", "11/26 08:00 Meet", "11/27 08:00 Special", "11/28 08:00 Meet", "11/29 08:00 Meet"]);
  });

  test(`phone replay (${mode}): Mon/Wed moved to Wed/Fri, then one deleted by its old id`, async () => {
    const r = phoneReplay(mode);
    const id = r.pc(0, () => r.svc.jarvis.create(def("Class", [2026, 11, 23, 8, 0], 60, { repeat: { freq: "weekly", days: [1, 3] } })).instance.eventId);
    assert.ok(!(await r.phone("calendar.update", { eventId: id, occurrence: at8(25), scope: "all", changes: { start: at8(27), end: ny(2026, 11, 27, 9) } }, 1)).error);
    assert.ok(!(await r.phone("calendar.delete", { eventId: id, occurrence: at8(25), scope: "one" }, 2)).error);
    assert.deepEqual(r.list(ny(2026, 11, 23), ny(2026, 12, 5)), ["11/25 08:00 Class", "12/2 08:00 Class", "12/4 08:00 Class"]);
  });

  test(`phone replay (${mode}): a weekly series moved a week, twice, then one renamed by its first id`, async () => {
    const r = phoneReplay(mode);
    const id = r.pc(0, () => r.svc.jarvis.create(def("Club", [2026, 11, 23, 8, 0], 60, { repeat: { freq: "weekly" } })).instance.eventId);
    // Dragged from 30 Nov to 7 Dec, then (the screen showing it there, under its first id) on to 14 Dec.
    assert.ok(!(await r.phone("calendar.update", { eventId: id, occurrence: at8(30), scope: "all", changes: { start: ny(2026, 12, 7, 8), end: ny(2026, 12, 7, 9) } }, 1)).error);
    assert.ok(!(await r.phone("calendar.update", { eventId: id, occurrence: at8(30), scope: "all", changes: { start: ny(2026, 12, 14, 8), end: ny(2026, 12, 14, 9) } }, 2)).error);
    assert.ok(!(await r.phone("calendar.update", { eventId: id, occurrence: at8(30), scope: "one", changes: { title: "Club night" } }, 3)).error);
    assert.deepEqual(r.list(ny(2026, 11, 23), ny(2026, 12, 22)), ["12/7 08:00 Club", "12/14 08:00 Club night", "12/21 08:00 Club"]);
  });

  test(`phone replay (${mode}): one occurrence moved, then the series renamed`, async () => {
    const r = phoneReplay(mode);
    const id = r.meet();
    assert.ok(!(await r.phone("calendar.update", { eventId: id, occurrence: at8(24), scope: "one", changes: { start: ny(2026, 11, 24, 10), end: ny(2026, 11, 24, 10, 30) } }, 1)).error);
    assert.ok(!(await r.phone("calendar.update", { eventId: id, occurrence: at8(26), scope: "all", changes: { title: "Standup" } }, 2)).kept);
    assert.deepEqual(r.list().slice(0, 3), ["11/23 08:00 Standup", "11/24 10:00 Standup", "11/25 08:00 Standup"]);
  });

  test(`phone replay (${mode}): made offline, changed, deleted; the whole queue sent again makes nothing`, async () => {
    const r = phoneReplay(mode);
    const send = async () => {
      const c = await r.phone("calendar.create", { event: { title: "Vet", start: ny(2026, 11, 27, 16), end: ny(2026, 11, 27, 16, 30) }, key: "local-vet" }, 1);
      const id = c.event?.eventId ?? "gone";
      await r.phone("calendar.update", { eventId: id, changes: { title: "Vet (Rex)" } }, 2);
      return { id, del: await r.phone("calendar.delete", { eventId: id }, 3) };
    };
    const first = await send();
    assert.ok(!first.del.kept && !first.del.error, "the phone's own create doesn't make its later delete stale");
    assert.equal(r.svc.jarvis.count(), 0);
    await send();
    assert.equal(r.svc.jarvis.count(), 0, "a replayed create of a deleted event stays deleted");
  });
}

test("one occurrence renamed or given alerts keeps its own day, times and length: all-day, several days, past midnight, after DST, an override", async () => {
  const r = phoneReplay("new");
  const show = (id: string, from: number, to: number) =>
    r.svc.jarvis.events(from, to).filter((e) => e.eventId === id).map((e) => `${day(e.start)} ${hhmm(e.start)}-${day(e.end!)} ${hhmm(e.end!)}${e.allDay ? " all-day" : ""} ${e.title}${e.alerts?.length ? ` [${e.alerts.join(",")}]` : ""}`);
  const mk = (d: EventDef) => r.pc(0, () => r.svc.jarvis.create(d).instance.eventId);
  const one = async (id: string, occ: number, changes: Record<string, unknown>, k = 1) => {
    const x = await r.phone("calendar.update", { eventId: id, occurrence: occ, scope: "one", changes }, k);
    assert.ok(!x.error && !x.kept, String(x.error));
  };
  // All day, one day, weekly from Tue 24 Nov.
  const a = mk({ ...def("Bins", [2026, 11, 24, 0, 0], 0), start: { y: 2026, m: 11, d: 24, hh: 0, mm: 0 }, end: { y: 2026, m: 11, d: 25, hh: 0, mm: 0 }, allDay: true, repeat: { freq: "weekly" } });
  await one(a, ny(2026, 12, 1), { title: "Bins (recycling)" });
  assert.deepEqual(show(a, ny(2026, 11, 23), ny(2026, 12, 9)), ["11/24 00:00-11/25 00:00 all-day Bins", "12/1 00:00-12/2 00:00 all-day Bins (recycling)", "12/8 00:00-12/9 00:00 all-day Bins"]);
  // All day over a weekend (Fri to Sun).
  const w = mk({ ...def("Away", [2026, 11, 27, 0, 0], 0), start: { y: 2026, m: 11, d: 27, hh: 0, mm: 0 }, end: { y: 2026, m: 11, d: 30, hh: 0, mm: 0 }, allDay: true, repeat: { freq: "weekly" } });
  await one(w, ny(2026, 12, 4), { title: "Away (cabin)" }, 2);
  assert.deepEqual(show(w, ny(2026, 12, 3), ny(2026, 12, 8)), ["12/4 00:00-12/7 00:00 all-day Away (cabin)"]);
  // Past midnight.
  const n = mk(def("Night shift", [2026, 11, 23, 23, 0], 120, { repeat: { freq: "weekly" } }));
  await one(n, ny(2026, 11, 30, 23), { title: "Night shift (cover)", alerts: [30] }, 3);
  assert.deepEqual(show(n, ny(2026, 11, 30), ny(2026, 12, 1)), ["11/30 23:00-12/1 01:00 Night shift (cover) [30]"]);
  // Made before DST ended (1 Nov), the occurrence after it keeps 09:00.
  const d = mk(def("Gym", [2026, 10, 26, 9, 0], 60, { repeat: { freq: "weekly" } }));
  await one(d, ny(2026, 11, 9, 9), { title: "Gym (legs)" }, 4);
  assert.deepEqual(show(d, ny(2026, 11, 9), ny(2026, 11, 10)), ["11/9 09:00-11/9 10:00 Gym (legs)"]);
  // An occurrence already moved to 10:00 keeps that when renamed again.
  await one(d, ny(2026, 11, 16, 9), { start: ny(2026, 11, 16, 10), end: ny(2026, 11, 16, 11) }, 5);
  await one(d, ny(2026, 11, 16, 9), { title: "Gym (late)" }, 6);
  assert.deepEqual(show(d, ny(2026, 11, 16), ny(2026, 11, 24)), ["11/16 10:00-11/16 11:00 Gym (late)", "11/23 09:00-11/23 10:00 Gym"]);
});

test("a series with an end moved to other days keeps its occurrences: the end moves with it", () => {
  const { svc } = setup();
  const days = (id: string) => svc.jarvis.events(ny(2026, 11, 15), ny(2027, 1, 10)).filter((e) => e.eventId === id).map((e) => day(e.start));
  const course = svc.jarvis.create(def("Course", [2026, 11, 23, 8, 0], 60, { repeat: { freq: "weekly", until: "2026-12-14" } })).instance.eventId;
  svc.jarvis.update(course, at8(23), "all", { start: { y: 2026, m: 11, d: 24, hh: 8, mm: 0 } });
  assert.deepEqual(days(course), ["11/24", "12/1", "12/8", "12/15"], "the last one too (it was 14 Dec)");
  // The first part of a split ends the day before it; moved a day earlier it got an extra one where the rest begin.
  const meet = svc.jarvis.create(def("Meet", [2026, 11, 23, 8, 0], 30, { repeat: { freq: "daily" } })).instance.eventId;
  svc.jarvis.update(meet, at8(26), "following", { title: "Late" });
  svc.jarvis.update(meet, at8(23), "all", { start: { y: 2026, m: 11, d: 22, hh: 8, mm: 0 } });
  assert.deepEqual(days(meet), ["11/22", "11/23", "11/24"]);
});

test("an occurrence changed on its own moves with its series (all, and this and following), as the phone shows it", () => {
  const { svc } = setup();
  const id = svc.jarvis.create(def("Gym", [2026, 11, 23, 8, 0], 60, { repeat: { freq: "daily" } })).instance.eventId;
  svc.jarvis.update(id, at8(25), "one", { title: "Legs" });
  svc.jarvis.update(id, at8(27), "one", { start: { y: 2026, m: 11, d: 27, hh: 12, mm: 0 } }); // its own time: 12:00-13:00
  const list = () => svc.jarvis.events(ny(2026, 11, 22), ny(2026, 12, 1)).map((e) => `${day(e.start)} ${hhmm(e.start)}-${hhmm(e.end!)} ${e.title}`);
  // All of them at 10:00: the renamed one too; the one at a time of its own keeps it (as the tool's test wants).
  svc.jarvis.update(id, at8(24), "all", { start: { y: 2026, m: 11, d: 24, hh: 10, mm: 0 } });
  assert.deepEqual(list().slice(0, 6), ["11/23 10:00-11:00 Gym", "11/24 10:00-11:00 Gym", "11/25 10:00-11:00 Legs", "11/26 10:00-11:00 Gym", "11/27 12:00-13:00 Gym", "11/28 10:00-11:00 Gym"]);
  // All of them a day later: both go with the rest (before, 25 Nov had two and 26 Nov none).
  svc.jarvis.update(id, ny(2026, 11, 24, 10), "all", { start: { y: 2026, m: 11, d: 25, hh: 10, mm: 0 } });
  assert.deepEqual(list().slice(0, 5), ["11/24 10:00-11:00 Gym", "11/25 10:00-11:00 Gym", "11/26 10:00-11:00 Legs", "11/27 10:00-11:00 Gym", "11/28 12:00-13:00 Gym"]);
  // From the renamed one on, at 07:00, and called Gym (am).
  svc.jarvis.update(id, ny(2026, 11, 26, 10), "following", { start: { y: 2026, m: 11, d: 26, hh: 7, mm: 0 }, title: "Gym (am)" });
  assert.deepEqual(list().slice(0, 5), ["11/24 10:00-11:00 Gym", "11/25 10:00-11:00 Gym", "11/26 07:00-08:00 Gym (am)", "11/27 07:00-08:00 Gym (am)", "11/28 12:00-13:00 Gym (am)"]);
});

test("one occurrence moved to another day on purpose stays there when its series moves; a renamed one and a cancelled one follow", () => {
  const { svc } = setup();
  const list = () => svc.jarvis.events(ny(2026, 11, 22), ny(2026, 12, 20)).map((e) => `${day(e.start)} ${hhmm(e.start)} ${e.title}`);
  // Every Tuesday at 10. This week's (1 Dec) moved to Thursday; 8 Dec renamed; 15 Dec cancelled.
  const id = svc.jarvis.create(def("Team", [2026, 11, 24, 10, 0], 60, { repeat: { freq: "weekly" } })).instance.eventId;
  svc.jarvis.update(id, ny(2026, 12, 1, 10), "one", { start: { y: 2026, m: 12, d: 3, hh: 10, mm: 0 } });
  svc.jarvis.update(id, ny(2026, 12, 8, 10), "one", { title: "Planning" });
  svc.jarvis.remove(id, ny(2026, 12, 15, 10), "one");
  // The series moves to Wednesdays.
  svc.jarvis.update(id, ny(2026, 11, 24, 10), "all", { start: { y: 2026, m: 11, d: 25, hh: 10, mm: 0 } });
  assert.deepEqual(list(), ["11/25 10:00 Team", "12/3 10:00 Team", "12/9 10:00 Planning"], "Thursday's stays on Thursday (not Friday); that week has no Wednesday one");
  // And from 9 Dec on to Mondays: the same for "this and following".
  const id2 = svc.jarvis.create(def("Sync", [2026, 11, 25, 15, 0], 30, { repeat: { freq: "weekly" } })).instance.eventId;
  svc.jarvis.update(id2, ny(2026, 12, 9, 15), "one", { start: { y: 2026, m: 12, d: 11, hh: 15, mm: 0 } });
  svc.jarvis.update(id2, ny(2026, 12, 2, 15), "following", { start: { y: 2026, m: 11, d: 30, hh: 15, mm: 0 } });
  assert.deepEqual(svc.jarvis.events(ny(2026, 11, 22), ny(2026, 12, 20)).filter((e) => e.title === "Sync").map((e) => day(e.start)), ["11/25", "11/30", "12/11", "12/14"]);
});

test("phone replay: a PC move the phone hasn't fetched yet is followed; after it fetched, its ids are the new ones", async () => {
  const r = phoneReplay("new");
  const id = r.meet();
  const read = () => r.svc.events(ny(2026, 11, 1), ny(2027, 1, 1), { seenBy: "phone-1" }); // calendar.events from the phone
  await read();
  r.pc(2, () => r.svc.jarvis.update(id, at8(23), "all", { start: { y: 2026, m: 11, d: 24, hh: 8, mm: 0 } })); // a day later
  // Made after the PC's move (offline, so unseen): it names the one it saw on 25 Nov, now on 26 Nov.
  assert.ok(!(await r.phone("calendar.update", { eventId: id, occurrence: at8(25), scope: "one", changes: { title: "Seen 25th" } }, 3)).error);
  await read();
  assert.ok(!(await r.phone("calendar.update", { eventId: id, occurrence: at8(27), scope: "one", changes: { title: "27th" } }, 4)).error);
  assert.deepEqual(r.list(), ["11/24 08:00 Meet", "11/25 08:00 Meet", "11/26 08:00 Seen 25th", "11/27 08:00 27th", "11/28 08:00 Meet", "11/29 08:00 Meet"]);
  // A client that never read the calendar here (the desktop's own, or one from before a restart) names what's there.
  r.pc(5, () => r.svc.jarvis.update(id, at8(24), "all", { start: { y: 2026, m: 11, d: 25, hh: 8, mm: 0 } }));
  assert.ok(!(await r.call("calendar.update", { eventId: id, occurrence: at8(28), scope: "one", changes: { title: "Desk" } }, { auth: "local" })).error);
  assert.equal(r.svc.jarvis.instance(id, at8(28))?.def.title, "Desk");
});

test("resolve: an occurrence deleted after a move isn't sent on to the next one; an undone move isn't followed", () => {
  const { svc, clock } = setup();
  const id = svc.jarvis.create(def("Meet", [2026, 11, 23, 8, 0], 30, { repeat: { freq: "daily" } })).instance.eventId;
  svc.jarvis.update(id, at8(23), "all", { start: { y: 2026, m: 11, d: 24, hh: 8, mm: 0 } }); // a day later, at NOW
  clock.now = NOW + 60_000;
  svc.jarvis.remove(id, at8(26), "one");
  // Made after both (the phone had fetched the calendar), from a screen that still showed 26 Nov: it's gone.
  assert.deepEqual(svc.jarvis.resolve(id, at8(26), NOW + 120_000), { eventId: id, occurrence: at8(26) });
  assert.deepEqual(svc.jarvis.resolve(id, at8(26), undefined), { eventId: id, occurrence: at8(26) });
  // Made before the move: followed, even though 26 Nov is gone now.
  assert.deepEqual(svc.jarvis.resolve(id, at8(25), NOW - 60_000), { eventId: id, occurrence: at8(26) });

  const t = setup();
  const id2 = t.svc.jarvis.create(def("Meet", [2026, 11, 23, 8, 0], 30, { repeat: { freq: "daily" } })).instance.eventId;
  const mv = t.svc.jarvis.update(id2, at8(23), "all", { start: { y: 2026, m: 11, d: 24, hh: 8, mm: 0 } });
  t.clock.now = NOW + 60_000;
  t.svc.jarvis.restore(mv.undo as Extract<UndoSpec, { kind: "calendar_restore" }>);
  assert.deepEqual(t.svc.jarvis.resolve(id2, at8(25), NOW - 60_000), { eventId: id2, occurrence: at8(25) }, "the undo put 25 Nov back where it was");
});

test("phone replay: without its own earlier write, an old phone's change still loses to the PC's; edits by an unknown client aren't its own", async () => {
  const r = phoneReplay("old");
  const c = await r.phone("calendar.create", { event: { title: "Vet", start: ny(2026, 11, 27, 16), end: ny(2026, 11, 27, 16, 30) }, key: "k1" }, 1);
  const id = c.event.eventId as string;
  // Another client (the desktop) renames it; the phone's change made before that is kept out.
  await r.call("calendar.update", { eventId: id, changes: { title: "Vet (desktop)" } }, { auth: "local", device: { id: "desktop" } });
  assert.equal((await r.phone("calendar.update", { eventId: id, changes: { title: "Vet (phone)" } }, 2)).kept, true);
  assert.equal(r.svc.jarvis.instance(id)!.def.title, "Vet (desktop)");
  // Another phone's stale change on the first phone's new event: kept.
  const d = await r.phone("calendar.create", { event: { title: "Gym", start: ny(2026, 11, 28, 16) }, key: "k2" }, 3);
  const other = await r.call("calendar.update", { eventId: d.event.eventId, changes: { title: "Gym!" }, at: NOW - 3 * 3600_000 }, { auth: "device", device: { id: "phone-2" } });
  assert.equal(other.kept, true);
});

test("sync: a retried create with the same key makes one event; an offline edit older than the PC's loses", () => {
  const { svc, clock } = setup();
  const a = svc.jarvis.create(def("Vet", [2026, 11, 27, 16, 0], 30), { key: "phone-1" });
  const b = svc.jarvis.create(def("Vet", [2026, 11, 27, 16, 0], 30), { key: "phone-1" });
  assert.equal(b.instance.eventId, a.instance.eventId);
  assert.equal(b.existing, true);
  assert.equal(svc.jarvis.count(), 1);
  clock.now += 60_000;
  svc.jarvis.update(a.instance.eventId, undefined, undefined, { title: "Vet (Rex)" });
  const stale = svc.jarvis.update(a.instance.eventId, undefined, undefined, { title: "Vet!" }, NOW + 1000);
  assert.equal(stale.kept, true);
  assert.equal(svc.jarvis.instance(a.instance.eventId)!.def.title, "Vet (Rex)");
  assert.equal(svc.jarvis.remove(a.instance.eventId, undefined, undefined, NOW + 1000).kept, true);
});

// ───────────────────────────── export ─────────────────────────────

test("export: a valid .ics with the zone's DST rules that reads back to the same occurrences", () => {
  const { svc } = setup();
  const gym = svc.jarvis.create(def("Gym, weights; legs", [2026, 11, 25, 18, 0], 60, { repeat: { freq: "weekly" }, alerts: [30], notes: "Bring\nshoes" })).instance.eventId;
  svc.jarvis.update(gym, ny(2026, 12, 2, 18), "one", { start: { y: 2026, m: 12, d: 2, hh: 19, mm: 0 } });
  svc.jarvis.remove(gym, ny(2026, 12, 9, 18), "one");
  svc.jarvis.create({ title: "Trip", start: { y: 2026, m: 12, d: 5, hh: 0, mm: 0 }, end: { y: 2026, m: 12, d: 8, hh: 0, mm: 0 }, tz: Z, allDay: true, alerts: [] });
  const ics = exportIcs(svc.jarvis.allRows(), NOW);
  assert.match(ics, /^BEGIN:VCALENDAR\r\n/);
  assert.match(ics, /BEGIN:VTIMEZONE\r\nTZID:America\/New_York/);
  assert.match(ics, /RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU/);
  assert.match(ics, /RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU/);
  assert.match(ics, /SUMMARY:Gym\\, weights\\; legs/);
  assert.match(ics, /DESCRIPTION:Bring\\nshoes/);
  assert.match(ics, /TRIGGER:-PT30M/);
  assert.match(ics, /RECURRENCE-ID;TZID=America\/New_York:20261202T180000/);
  assert.match(ics, /EXDATE;TZID=America\/New_York:20261209T180000/);
  assert.match(ics, /DTSTART;VALUE=DATE:20261205/);
  assert.ok(ics.split("\r\n").every((l) => Buffer.byteLength(l) <= 75), "folded");
  const back = occurrences(parseIcs(ics), ny(2026, 11, 20), ny(2027, 1, 1)).map((o) => `${o.title}@${o.start}`);
  const mine = svc.jarvis.events(ny(2026, 11, 20), ny(2027, 1, 1)).map((e) => `${e.title}@${e.start}`);
  assert.deepEqual(back.sort(), mine.sort());
});

// ───────────────────────────── claim guard ─────────────────────────────

test("claim guard: calendar claims without a call are caught; answers and offers aren't", () => {
  const tools = ["set_reminder", "list", "calendar", "weather"];
  for (const [reply, req] of [
    ["I've added the dentist to your calendar for Tuesday at 3.", "add the dentist on tuesday at 3"],
    ["Dentist added to your calendar for Tuesday at 3pm.", "put dentist on my calendar tuesday 3pm"],
    ["Moved your dentist appointment to Thursday at 4.", "move my dentist appointment to thursday at 4"],
    ["Your meeting has been rescheduled to 10.", "push the meeting to 10"],
    ["It's now on your calendar.", "add lunch with Sam friday"],
    ["I've deleted the standup on Friday.", "delete friday's standup meeting"],
  ])
    assert.ok(claimedAction(reply, req, tools), reply);
  for (const [reply, req] of [
    ["Would you like me to add it to your calendar?", "I have a dentist appointment tuesday"],
    ["You have nothing on your calendar tomorrow.", "what's on tomorrow"],
    ["I can't change that one: it's on your Proton calendar, which I can only read.", "move the dentist"],
  ])
    assert.equal(claimedAction(reply, req, tools), null, reply);
});

test("proactive notices read the merged calendar: Argus's own events included", async () => {
  const { svc } = setup();
  const read = calendarAdapter(svc);
  assert.deepEqual(await read(NOW, NOW + 7 * 86400_000), []);
  svc.jarvis.create(def("Dentist", [2026, 11, 24, 15, 0], 60, { location: "12 Main St" }));
  const ev = await read(NOW, NOW + 7 * 86400_000);
  assert.deepEqual(ev.map((e) => [e.title, e.source, e.location]), [["Dentist", "jarvis", "12 Main St"]]);
});
