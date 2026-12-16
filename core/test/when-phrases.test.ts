/**
 * Spoken dates and times, against a fake "now" (Tuesday 24 November 2026, 10:00 in New York): clock words ("half
 * past six", "quarter to nine", "7 tonight", "8 in the morning", "6:30ish"), "a week from Tuesday", US holidays
 * (fixed and floating), the ends of months and weeks, and the calendar refusing to book a `when` it only half read.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { calendarTool } from "../src/calendar/tool.ts";
import { CalendarService } from "../src/calendar/feeds.ts";
import { wallToEpoch } from "../src/calendar/ics.ts";
import { holidayDate, normalizeTimeWords, parseWhen, unreadWhen } from "../src/calendar/when.ts";
import { wallOf, systemZone } from "../src/calendar/zone.ts";
import { Db } from "../src/db.ts";
import { parseWhen as reminderWhen } from "../src/timers.ts";
import { ToolError, type ToolContext, type ToolResult } from "../src/tools/types.ts";
import { createLogger } from "../src/util/log.ts";

const Z = "America/New_York";
const NOW = wallToEpoch(2026, 11, 24, 10, 0, 0, Z); // Tuesday
const p = (s: string) => parseWhen(s, NOW, Z);
const ymd = (s: string) => {
  const d = p(s).date;
  return d ? `${d.y}-${String(d.m).padStart(2, "0")}-${String(d.d).padStart(2, "0")}` : undefined;
};
const hm = (s: string) => {
  const t = p(s).time;
  return t ? `${String(t.hh).padStart(2, "0")}:${String(t.mm).padStart(2, "0")}` : undefined;
};

test("clock words: half past, quarter to, ten past, seven thirty, o'clock, -ish, around, N tonight, N in the morning", () => {
  const table: [string, string | undefined, string | undefined][] = [
    // text, date, time
    ["7 tonight", "2026-11-24", "19:00"],
    ["dinner 7 tonight", "2026-11-24", "19:00"],
    ["8 in the morning", undefined, "08:00"],
    ["tomorrow 8 in the morning", "2026-11-25", "08:00"],
    ["6:30 this evening", undefined, "18:30"],
    ["10 at night", undefined, "22:00"],
    ["half past 6", undefined, "18:30"],
    ["half past six in the morning", undefined, "06:30"],
    ["at half six", undefined, "18:30"],
    ["quarter to 9", undefined, "08:45"],
    ["quarter to nine pm", undefined, "20:45"],
    ["a quarter past 3", undefined, "15:15"],
    ["quarter after 5", undefined, "17:15"],
    ["ten past 4", undefined, "16:10"],
    ["twenty to 8 tonight", "2026-11-24", "19:40"],
    ["20 minutes past 3", undefined, "15:20"],
    ["quarter to midnight", undefined, "23:45"],
    ["quarter past noon", undefined, "12:15"],
    ["seven thirty tonight", "2026-11-24", "19:30"],
    ["friday at seven pm", "2026-11-27", "19:00"],
    ["six o'clock", undefined, "18:00"],
    ["6:30ish", undefined, "18:30"],
    ["7-ish tomorrow evening", "2026-11-25", "19:00"],
    ["around 7 tonight", "2026-11-24", "19:00"],
    ["about 4:15", undefined, "16:15"],
    ["tomorrow at 9am", "2026-11-25", "09:00"],
  ];
  for (const [text, date, time] of table) {
    assert.equal(ymd(text), date, `${text}: date`);
    assert.equal(hm(text), time, `${text}: time`);
  }
  // Ranges stay ranges ("10 to 4" and "from ten to four" aren't 3:50).
  assert.deepEqual([p("10 to 4").time, p("10 to 4").endTime], [{ hh: 10, mm: 0 }, { hh: 16, mm: 0 }]);
  assert.deepEqual([p("from ten to four").time, p("from ten to four").endTime], [{ hh: 10, mm: 0 }, { hh: 16, mm: 0 }]);
  // Counts aren't times.
  assert.equal(normalizeTimeWords("about 5 people at 7"), "about 5 people at 7");
  // A count after "about" isn't a time, whatever the noun; the real time later in the sentence wins.
  assert.equal(hm("call mom about 2 things at 5"), "17:00");
  assert.equal(hm("dinner around 7 with Sam"), "07:00");
  assert.equal(hm("around 4, call mom"), "16:00");
  assert.equal(hm("about 3 on friday"), "15:00");
  assert.equal(p("for about 3 hours").durationMin, 180);
  // Idempotent.
  for (const s of ["half past 6", "7 tonight", "6:30ish", "quarter to nine"]) assert.equal(normalizeTimeWords(normalizeTimeWords(s)), normalizeTimeWords(s));
  // Titles keep their words (datesOnly).
  assert.equal(parseWhen("seven thirty club friday", NOW, Z, { datesOnly: true }).rest, "seven thirty club");
});

test("relative days: a week from Tuesday, two weeks from next Friday, 3 days from now, a week tomorrow, Friday fortnight", () => {
  const table: [string, string][] = [
    ["a week from friday", "2026-12-04"],
    ["a week from thursday at 3", "2026-12-03"],
    ["a week from today", "2026-12-01"],
    ["two weeks from next friday", "2026-12-18"],
    ["3 days from now", "2026-11-27"],
    ["a week tomorrow", "2026-12-02"],
    ["friday fortnight", "2026-12-11"],
    ["one week from wednesday", "2026-12-02"],
  ];
  for (const [text, date] of table) assert.equal(ymd(text), date, text);
  assert.equal(hm("a week from thursday at 3"), "15:00");
  assert.equal(p("a week from friday").rest, "");
});

test("holidays, fixed and floating, this year's or next year's", () => {
  const table: [string, string][] = [
    ["thanksgiving", "2026-11-26"],
    ["thanksgiving day at 2pm", "2026-11-26"],
    ["black friday", "2026-11-27"],
    ["christmas eve", "2026-12-24"],
    ["christmas", "2026-12-25"],
    ["christmas day", "2026-12-25"],
    ["xmas", "2026-12-25"],
    ["new year's eve", "2026-12-31"],
    ["new year’s day", "2027-01-01"],
    ["mlk day", "2027-01-18"],
    ["presidents day", "2027-02-15"],
    ["valentine's day", "2027-02-14"],
    ["st patrick's day", "2027-03-17"],
    ["good friday", "2027-03-26"],
    ["easter", "2027-03-28"],
    ["mother's day", "2027-05-09"],
    ["memorial day", "2027-05-31"],
    ["father's day", "2027-06-20"],
    ["juneteenth", "2027-06-19"],
    ["the fourth of july", "2027-07-04"],
    ["labor day", "2027-09-06"],
    ["columbus day", "2027-10-11"],
    ["halloween", "2027-10-31"],
    ["election day", "2027-11-02"],
    ["veterans day", "2027-11-11"],
    ["thanksgiving 2027", "2027-11-25"],
  ];
  for (const [text, date] of table) assert.equal(ymd(text), date, text);
  assert.equal(hm("thanksgiving day at 2pm"), "14:00");
  // A holiday's name in an event's name isn't its date.
  const party = parseWhen("christmas party friday", NOW, Z, { datesOnly: true });
  assert.deepEqual(party.date, { y: 2026, m: 11, d: 27 });
  assert.equal(party.rest, "christmas party");
  assert.equal(holidayDate("Easter", { y: 2026, m: 1, d: 1 })?.d, 5, "Easter 2026 is 5 April");
  assert.equal(holidayDate("nope", { y: 2026, m: 1, d: 1 }), null);
});

test("ends and starts of months, weeks and years", () => {
  const table: [string, string][] = [
    ["end of the month", "2026-11-30"],
    ["the end of this month", "2026-11-30"],
    ["by the end of the month", "2026-11-30"],
    ["end of next month", "2026-12-31"],
    ["start of next month", "2026-12-01"],
    ["beginning of the month", "2026-12-01"],
    ["middle of next month", "2026-12-15"],
    ["end of the week", "2026-11-27"],
    ["end of next week", "2026-12-04"],
    ["start of next week", "2026-11-30"],
    ["end of the year", "2026-12-31"],
  ];
  for (const [text, date] of table) assert.equal(ymd(text), date, text);
  assert.equal(p("end of next month").range, undefined, "a day, not the month as a span");
  // "next month" alone is still a span to look in.
  assert.deepEqual(p("next month").range, { from: { y: 2026, m: 12, d: 1 }, days: 31 });
  // "until the end of the month" ends a repeat there.
  assert.equal(p("every day at 7 until the end of the month").repeat?.until, "2026-11-30");
});

test("unread leftovers: a digit or a time word left over means part of `when` wasn't understood", () => {
  assert.equal(unreadWhen(p("friday at 7 and 9").rest), "and 9");
  assert.equal(unreadWhen(p("tomorrow at 3pm at the office").rest), null);
  assert.equal(unreadWhen(p("sometime early next tuesday").rest), "sometime early");
  assert.equal(unreadWhen(p("7 tonight").rest), null);
  assert.equal(unreadWhen(""), null);
});

test("reminders read the same words (next occurrence)", () => {
  const zone = systemZone();
  const now = new Date(wallToEpoch(2026, 11, 24, 10, 0, 0, zone));
  const w = (s: string) => {
    const ms = reminderWhen(s, now);
    if (ms === null) return null;
    const x = wallOf(ms, zone);
    return `${x.m}/${x.d} ${String(x.hh).padStart(2, "0")}:${String(x.mm).padStart(2, "0")}`;
  };
  assert.equal(w("half past 6"), "11/24 18:30");
  assert.equal(w("quarter to 9"), "11/24 20:45");
  assert.equal(w("7 tonight"), "11/24 19:00");
  assert.equal(w("8 in the morning"), "11/25 08:00");
  assert.equal(w("6:30ish"), "11/24 18:30");
  assert.equal(w("thanksgiving"), "11/26 09:00");
  assert.equal(w("christmas eve at 6pm"), "12/24 18:00");
  assert.equal(w("end of the month"), "11/30 09:00");
  assert.equal(w("a week from friday at 10"), "12/4 10:00");
});

test("calendar add: books what it read, asks about what it didn't, never books a span as today", async () => {
  const db = new Db(":memory:");
  const svc = new CalendarService(db, createLogger("t"), async () => ({ status: 404, text: "" }), { zone: () => Z, clock: () => NOW });
  const tool = calendarTool(svc);
  const ctx = { voice: false } as unknown as ToolContext;
  const run = async (args: Record<string, unknown>): Promise<string> => {
    const r = (await tool.run(args as never, ctx)) as ToolResult | string;
    return typeof r === "string" ? r : r.text;
  };
  const fails = async (args: Record<string, unknown>): Promise<string> => {
    try {
      await tool.run(args as never, ctx);
    } catch (e) {
      assert.ok(e instanceof ToolError, String(e));
      return e.message;
    }
    assert.fail("expected a ToolError");
  };
  try {
    assert.match(await run({ action: "add", title: "Dinner", when: "7 tonight" }), /19:00/);
    assert.match(await run({ action: "add", title: "Turkey", when: "thanksgiving at 2pm" }), /14:00/);
    assert.match(await fails({ action: "add", title: "Call", when: "friday at 7 and 9" }), /Couldn't read all of "friday at 7 and 9" \("and 9" was left over\)/);
    assert.match(await fails({ action: "add", title: "Trip", when: "next week at 3" }), /Which day\? That's a span of 7 days/);
    const ev = await svc.events(NOW, NOW + 3 * 86400_000);
    assert.deepEqual(ev.map((e) => e.title), ["Dinner", "Turkey"]);
  } finally {
    svc.dispose();
    db.close();
  }
});
