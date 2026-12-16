/**
 * Properties of spoken dates and times (calendar/when.ts) and the reminder parser built on it (timers.ts parseWhen).
 * See docs/invariants/time-data.md for the catalog these come from.
 */
process.env.TZ = "America/New_York";
import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { holidayDate, isUsPublicHoliday, normalizeTimeWords, parseWhen, unreadWhen } from "../../src/calendar/when.ts";
import { addDays, dayNumber, daysInMonth, toEpoch, weekdayOf, type Ymd } from "../../src/calendar/zone.ts";
import { parseWhen as reminderWhen } from "../../src/timers.ts";

const Z = "America/New_York";
const MON = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const WD = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const validYmd = (d: Ymd) => Number.isInteger(d.y) && d.m >= 1 && d.m <= 12 && d.d >= 1 && d.d <= daysInMonth(d.y, d.m);
const validHm = (t: { hh: number; mm: number }) => Number.isInteger(t.hh) && Number.isInteger(t.mm) && t.hh >= 0 && t.hh <= 23 && t.mm >= 0 && t.mm <= 59;
const fromDay = (n: number): Ymd => addDays({ y: 1970, m: 1, d: 1 }, n);

const WORDS = ["half", "past", "quarter", "to", "at", "around", "about", "seven", "six", "twelve", "ten", "five", "thirty", "o'clock", "tonight", "in", "the", "morning", "7", "12", "3", "6:30", "ish", "-ish", "from", "between", "and", "midnight", "noon", "minutes", "20", "a", "this", "evening", "fifteen", "twenty-five", "till", "after", "before", "people", "things", "friday", "next", "every", "other", "week", "until", "dec", "24", "2026-11-24", "for", "hours", "3pm", "tomorrow", "christmas", "end", "of", "month"];
const soup = fc.array(fc.constantFrom(...WORDS), { minLength: 1, maxLength: 8 }).map((a) => a.join(" "));
const anyText = fc.oneof(soup, fc.string({ maxLength: 40 }), fc.string({ unit: "grapheme", maxLength: 20 }));
const anyNow = fc.integer({ min: Date.UTC(2000, 0, 1), max: Date.UTC(2099, 11, 31) });

test("parseWhen is total: never throws, and every date and time it returns is a real one", () => {
  fc.assert(
    fc.property(anyText, anyNow, (text, now) => {
      const p = parseWhen(text, now, Z);
      for (const d of [p.date, p.endDate, p.range?.from]) if (d) assert.ok(validYmd(d), JSON.stringify(p));
      for (const t of [p.time, p.endTime]) if (t) assert.ok(validHm(t), JSON.stringify(p));
      if (p.durationMin !== undefined) assert.ok(p.durationMin > 0 && p.durationMin <= 14 * 1440);
      assert.equal(typeof p.rest, "string");
      unreadWhen(p.rest);
    }),
    { numRuns: 1500 },
  );
});

test("normalizeTimeWords is idempotent (its doc says so; '3 ish o'clock' once needed a second pass)", () => {
  fc.assert(
    fc.property(soup, (p) => {
      const a = normalizeTimeWords(p);
      assert.equal(normalizeTimeWords(a), a);
    }),
    { numRuns: 3000 },
  );
});

// c3c88cb: "call mom about 2 things at 5" was read as 14:00.
const NOUNS = ["things", "issues", "kids", "boxes", "problems", "emails", "ideas", "questions", "bills", "tickets", "cats", "options", "chairs", "pages", "photos", "invoices", "slides", "parcels", "chapters", "errands"];
test("a count after about/around is not a time: the time said later wins (c3c88cb)", () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 12 }), fc.constantFrom(...NOUNS), fc.integer({ min: 1, max: 12 }), fc.constantFrom("about", "around", "roughly"), anyNow, (n, noun, h, word, now) => {
      const p = parseWhen(`call mom ${word} ${n} ${noun} at ${h}`, now, Z);
      assert.deepEqual(p.time, { hh: h === 12 ? 12 : h <= 6 ? h + 12 : h, mm: 0 }, `${word} ${n} ${noun} at ${h}`);
    }),
    { numRuns: 400 },
  );
});

test("'tonight' with an hour from 5 to 12 or midnight is between 17:00 today and 05:00 tomorrow (12 tonight was noon)", () => {
  fc.assert(
    fc.property(anyNow, fc.constantFrom("5", "6", "7", "8", "9", "10", "11", "12", "12:30", "midnight", "11:45"), fc.constantFrom((x: string) => `${x} tonight`, (x: string) => `tonight at ${x}`, (x: string) => `at ${x} tonight`), (now, h, say) => {
      const p = parseWhen(say(h), now, Z);
      assert.ok(p.date && p.time, say(h));
      const at = toEpoch({ ...p.date, ...p.time }, Z);
      const today = parseWhen("today", now, Z).date!;
      assert.ok(at >= toEpoch({ ...today, hh: 17, mm: 0 }, Z) && at < toEpoch({ ...addDays(today, 1), hh: 5, mm: 0 }, Z), `${say(h)} → ${JSON.stringify(p)}`);
    }),
    { numRuns: 400 },
  );
});

// Phrases that name a day without a year: never a day already gone. Exhaustive over every day 2024–2031 (UTC noon).
const AHEAD = ["today", "tonight", "tomorrow", "the day after tomorrow", "monday", "this friday", "next tuesday", "sunday week", "friday fortnight", "a week from friday", "two weeks from next monday", "3 days from now", "a week tomorrow", "in 2 weeks", "in 10 days", "the end of the month", "the start of next month", "the middle of the month", "mid next month", "the end of the week", "the start of the week", "the middle of the week", "the end of next week", "the end of the year", "the middle of the year", "the start of the year", "christmas", "thanksgiving", "easter", "memorial day", "halloween", "new year's eve", "the 1st", "the 15th", "the 28th", "nov 24", "1 march", "12/25", "saturday, 3 december"];
test("day phrases are never in the past: every day 2024–2031 × 39 phrases (middle of the week was yesterday on a Thursday)", () => {
  const from = dayNumber({ y: 2024, m: 1, d: 1 });
  const to = dayNumber({ y: 2031, m: 12, d: 31 });
  for (let n = from; n <= to; n++) {
    const t = fromDay(n);
    const now = Date.UTC(t.y, t.m - 1, t.d, 12);
    for (const phrase of AHEAD) {
      const p = parseWhen(phrase, now, "UTC", { datesOnly: true });
      assert.ok(p.date, `${phrase} on ${t.y}-${t.m}-${t.d}`);
      assert.ok(dayNumber(p.date) >= n, `${phrase} on ${t.y}-${t.m}-${t.d} → ${JSON.stringify(p.date)}`);
      assert.ok(dayNumber(p.date) <= n + 400, `${phrase} far ahead`);
    }
  }
});

// 005b1b3: "Saturday, 3 December" is the 3rd even when the 3rd isn't a Saturday.
test("a written date beats a weekday name next to it (005b1b3)", () => {
  fc.assert(
    fc.property(fc.integer({ min: dayNumber({ y: 2025, m: 1, d: 1 }), max: dayNumber({ y: 2035, m: 1, d: 1 }) }), fc.integer({ min: 0, max: 360 }), fc.integer({ min: 0, max: 6 }), (n, ahead, wd) => {
      const t = fromDay(n);
      const d = fromDay(n + ahead);
      const p = parseWhen(`lunch ${WD[wd]}, ${d.d} ${MON[d.m - 1]}`, Date.UTC(t.y, t.m - 1, t.d, 12), "UTC");
      assert.deepEqual(p.date, d);
    }),
    { numRuns: 400 },
  );
});

/** Oudin's Easter (1940): a different formula from the anonymous Gregorian one in when.ts. */
function oudinEaster(y: number): Ymd {
  const q = Math.trunc;
  const c = q(y / 100);
  const n = y - 19 * q(y / 19);
  const k = q((c - 17) / 25);
  let i = c - q(c / 4) - q((c - k) / 3) + 19 * n + 15;
  i -= 30 * q(i / 30);
  i -= q(i / 28) * (1 - q(i / 28) * q(29 / (i + 1)) * q((21 - n) / 11));
  let j = y + q(y / 4) + i + 2 - c + q(c / 4);
  j -= 7 * q(j / 7);
  const l = i - j;
  const m = 3 + q((l + 40) / 44);
  return { y, m, d: l + 28 - 31 * q(m / 4) };
}

test("holidays: Easter agrees with a second algorithm for every year 1583–4099; every floating holiday on its rule's weekday and week, 1900–2200", () => {
  for (let y = 1583; y <= 4099; y++) {
    const e = holidayDate("easter", { y, m: 1, d: 1 }, y)!;
    assert.deepEqual(e, oudinEaster(y), `Easter ${y}`);
    assert.equal(weekdayOf(e), 0);
    assert.ok(e.m * 100 + e.d >= 322 && e.m * 100 + e.d <= 425);
  }
  // [name, month, weekday, first possible day, last possible day]
  const rules: [string, number, number, number, number][] = [
    ["thanksgiving", 11, 4, 22, 28],
    ["memorial day", 5, 1, 25, 31],
    ["labor day", 9, 1, 1, 7],
    ["mlk day", 1, 1, 15, 21],
    ["presidents day", 2, 1, 15, 21],
    ["mother's day", 5, 0, 8, 14],
    ["father's day", 6, 0, 15, 21],
    ["columbus day", 10, 1, 8, 14],
    ["election day", 11, 2, 2, 8],
  ];
  for (let y = 1900; y <= 2200; y++) {
    for (const [name, m, wd, lo, hi] of rules) {
      const d = holidayDate(name, { y, m: 1, d: 1 }, y)!;
      assert.ok(d.y === y && d.m === m && weekdayOf(d) === wd && d.d >= lo && d.d <= hi, `${name} ${y}`);
    }
    assert.deepEqual(holidayDate("black friday", { y, m: 1, d: 1 }, y), addDays(holidayDate("thanksgiving", { y, m: 1, d: 1 }, y)!, 1));
    assert.deepEqual(holidayDate("good friday", { y, m: 1, d: 1 }, y), addDays(holidayDate("easter", { y, m: 1, d: 1 }, y)!, -2));
  }
});

test("isUsPublicHoliday: exactly the 11 federal days, every year 2020–2060", () => {
  for (let y = 2020; y <= 2060; y++) {
    let n = 0;
    for (let d: Ymd = { y, m: 1, d: 1 }; d.y === y; d = addDays(d, 1)) if (isUsPublicHoliday(d)) n++;
    assert.equal(n, 11, String(y));
  }
});

test("holidayDate by name is never in the past and at most 400 days ahead (Easter moves)", () => {
  const names = ["christmas", "thanksgiving", "easter", "halloween", "juneteenth", "memorial day", "new year's day", "valentine's day", "labor day", "good friday", "election day"];
  fc.assert(
    fc.property(fc.integer({ min: dayNumber({ y: 2000, m: 1, d: 1 }), max: dayNumber({ y: 2099, m: 12, d: 1 }) }), fc.constantFrom(...names), (n, name) => {
      const d = holidayDate(name, fromDay(n))!;
      assert.ok(dayNumber(d) >= n && dayNumber(d) - n <= 400, `${name} from day ${n}`);
    }),
    { numRuns: 1000 },
  );
});

test("unreadWhen: a leftover with a digit is never treated as only words", () => {
  fc.assert(fc.property(fc.string(), fc.integer({ min: 0, max: 9 }), fc.string(), (a, d, b) => assert.notEqual(unreadWhen(`${a}${d}${b}`), null)));
});

// 0777f4c: a bare "3:45" said at 15:40 is in five minutes; a time is always its next occurrence.
const local = (y: number, m: number, d: number, h: number, mi: number) => new Date(y, m - 1, d, h, mi).getTime();
function nextAt(now: number, h: number, mi: number): number {
  const d = new Date(now);
  for (let i = 0; i < 3; i++) {
    const c = new Date(d.getFullYear(), d.getMonth(), d.getDate() + i, h, mi).getTime();
    if (c > now) return c;
  }
  throw new Error("none");
}
test("reminders: a bare time is the next one, am or pm, whichever comes first, within a day (0777f4c)", () => {
  fc.assert(
    fc.property(fc.integer({ min: local(2026, 1, 1, 0, 0), max: local(2030, 12, 31, 0, 0) }), fc.integer({ min: 1, max: 12 }), fc.integer({ min: 0, max: 59 }), fc.constantFrom("", "am", "pm", "at"), (now, h, mi, how) => {
      const mm = String(mi).padStart(2, "0");
      const text = how === "at" ? `at ${h}:${mm}` : how ? `${h}:${mm} ${how}` : `${h}:${mm}`;
      const got = reminderWhen(text, new Date(now));
      assert.ok(got !== null && got > now && got - now <= 25 * 3600_000, text);
      const am = h === 12 ? 0 : h;
      const pm = h === 12 ? 12 : h + 12;
      const want = how === "am" ? nextAt(now, am, mi) : how === "pm" ? nextAt(now, pm, mi) : Math.min(nextAt(now, h, mi), h < 12 ? nextAt(now, h + 12, mi) : Infinity);
      assert.equal(got, want, `${text} at ${new Date(now).toString()}`);
    }),
    { numRuns: 500 },
  );
});

test("reminders: an ISO date alone is that day at 09:00 local, not the evening before (0777f4c)", () => {
  fc.assert(
    fc.property(fc.integer({ min: dayNumber({ y: 2027, m: 1, d: 1 }), max: dayNumber({ y: 2030, m: 12, d: 31 }) }), (n) => {
      const d = fromDay(n);
      const iso = `${d.y}-${String(d.m).padStart(2, "0")}-${String(d.d).padStart(2, "0")}`;
      assert.equal(reminderWhen(iso, new Date(2026, 11, 2, 12)), local(d.y, d.m, d.d, 9, 0), iso);
    }),
    { numRuns: 300 },
  );
});

test("reminders: midnight and '12 tonight' are never this morning (they fired at once, as missed)", () => {
  fc.assert(
    fc.property(fc.integer({ min: local(2026, 1, 1, 5, 0), max: local(2030, 12, 31, 0, 0) }), fc.constantFrom("12 tonight", "midnight tonight", "tonight at midnight", "at midnight", "midnight"), (now, text) => {
      const h = new Date(now).getHours();
      if (h < 5) return; // after midnight "tonight" is the night already under way
      const got = reminderWhen(text, new Date(now))!;
      assert.ok(got > now && got - now <= 19 * 3600_000, `${text} at ${new Date(now).toString()} → ${new Date(got).toString()}`);
    }),
    { numRuns: 300 },
  );
});
