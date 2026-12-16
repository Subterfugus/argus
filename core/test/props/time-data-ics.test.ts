/**
 * Properties of RRULE expansion (calendar/ics.ts expandRrule) and Argus's own repeats (calendar/rules.ts).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import type { CalendarRepeat } from "@jarvis/protocol";
import { expandRrule, type IcsDate } from "../../src/calendar/ics.ts";
import { fromRrule, toRrule, validateCalRepeat } from "../../src/calendar/rules.ts";
import { daysInMonth, wallOf } from "../../src/calendar/zone.ts";

const ZONES = ["America/New_York", "Europe/London", "Australia/Lord_Howe", "Asia/Kolkata", "UTC", "America/Santiago"];
const WD = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const startArb = fc.record({
  y: fc.integer({ min: 2020, max: 2030 }),
  m: fc.integer({ min: 1, max: 12 }),
  d: fc.integer({ min: 1, max: 28 }),
  hh: fc.integer({ min: 0, max: 23 }),
  mm: fc.constantFrom(0, 15, 30, 45),
  zone: fc.constantFrom(...ZONES),
}).map((s): IcsDate => ({ ...s, ss: 0, allDay: false }));
const ruleArb = fc.oneof(
  fc.tuple(fc.integer({ min: 1, max: 3 })).map(([i]) => `FREQ=DAILY;INTERVAL=${i}`),
  fc.tuple(fc.integer({ min: 1, max: 3 }), fc.uniqueArray(fc.constantFrom(...WD), { minLength: 1, maxLength: 4 })).map(([i, d]) => `FREQ=WEEKLY;INTERVAL=${i};BYDAY=${d.join(",")}`),
  fc.tuple(fc.integer({ min: 1, max: 31 })).map(([d]) => `FREQ=MONTHLY;BYMONTHDAY=${d}`),
  fc.tuple(fc.constantFrom("1", "2", "-1"), fc.constantFrom(...WD)).map(([n, w]) => `FREQ=MONTHLY;BYDAY=${n}${w}`),
  fc.constant("FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1"),
  fc.constant("FREQ=YEARLY"),
  fc.tuple(fc.integer({ min: 1, max: 40 })).map(([c]) => `FREQ=WEEKLY;COUNT=${c}`),
);

test("expandRrule: ascending with no repeats, every instance at DTSTART's wall time (or just after a DST gap), and splitting the window changes nothing", () => {
  fc.assert(
    fc.property(startArb, ruleArb, fc.integer({ min: 1, max: 700 }), fc.integer({ min: 1, max: 699 }), (start, rule, days, cut) => {
      const from = Date.UTC(start.y, start.m - 1, start.d) - 86400_000;
      const to = from + days * 86400_000;
      const mid = from + Math.min(cut, days) * 86400_000;
      const all = expandRrule(start, rule, from, to);
      for (let i = 1; i < all.length; i++) assert.ok(all[i] > all[i - 1], `${rule} not ascending`);
      for (const t of all) {
        const w = wallOf(t, start.zone);
        const exact = w.hh === start.hh && w.mm === start.mm;
        // A wall time the clocks skip moves forward by the gap (at most an hour), on the same day.
        assert.ok(exact || (w.hh * 60 + w.mm > start.hh * 60 + start.mm && w.hh * 60 + w.mm - (start.hh * 60 + start.mm) <= 60), `${rule} ${start.zone} ${JSON.stringify(w)}`);
      }
      assert.deepEqual([...expandRrule(start, rule, from, mid), ...expandRrule(start, rule, mid, to)], all, `${rule} split at ${cut}`);
    }),
    { numRuns: 300 },
  );
});

test("BYSETPOS=-1 over weekdays is each month's last weekday (d6cfec5)", () => {
  fc.assert(
    fc.property(startArb, (start) => {
      const s = { ...start, d: 1 };
      const from = Date.UTC(s.y, s.m - 1, 1) - 86400_000;
      const got = expandRrule(s, "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1", from, from + 400 * 86400_000);
      assert.ok(got.length >= 12);
      for (const t of got) {
        const w = wallOf(t, s.zone);
        let d = daysInMonth(w.y, w.m);
        while ([0, 6].includes(new Date(Date.UTC(w.y, w.m - 1, d)).getUTCDay())) d--;
        assert.equal(w.d, d, `${w.y}-${w.m}`);
      }
    }),
    { numRuns: 60 },
  );
});

test("an UNTIL written without Z is read in the event's zone: the run at that wall time is the last one (d6cfec5)", () => {
  fc.assert(
    fc.property(startArb, fc.integer({ min: 1, max: 60 }), (start, n) => {
      const u = new Date(Date.UTC(start.y, start.m - 1, start.d + n));
      const p = (x: number) => String(x).padStart(2, "0");
      const until = `${u.getUTCFullYear()}${p(u.getUTCMonth() + 1)}${p(u.getUTCDate())}T${p(start.hh)}${p(start.mm)}00`;
      const got = expandRrule(start, `FREQ=DAILY;UNTIL=${until}`, Date.UTC(start.y, start.m - 1, start.d) - 2 * 86400_000, Date.UTC(start.y + 1, 0, 1) + 86400_000 * 400);
      assert.equal(got.length, n + 1, `${start.zone} until ${until}`);
      const w = wallOf(got[got.length - 1], start.zone);
      assert.deepEqual([w.y, w.m, w.d], [u.getUTCFullYear(), u.getUTCMonth() + 1, u.getUTCDate()]);
    }),
    { numRuns: 150 },
  );
});

const calRepeatArb = fc
  .record({
    freq: fc.constantFrom("daily", "weekly", "monthly", "yearly"),
    interval: fc.integer({ min: 1, max: 99 }),
    days: fc.uniqueArray(fc.integer({ min: 0, max: 6 }), { maxLength: 7 }),
    nth: fc.option(fc.constantFrom(1, 2, 3, 4, -1), { nil: undefined }),
    end: fc.oneof(fc.constant(undefined), fc.integer({ min: 1, max: 1000 }), fc.integer({ min: 0, max: 3000 }).map((k) => new Date(Date.UTC(2030, 0, 1 + k)).toISOString().slice(0, 10))),
  })
  .map(({ end, ...r }) => validateCalRepeat({ ...r, ...(typeof end === "number" ? { count: end } : typeof end === "string" ? { until: end } : {}) }));

test("Argus's repeats survive the trip to an RRULE and back (weekly with no days means the start's weekday)", () => {
  fc.assert(
    fc.property(calRepeatArb, startArb, (r, start) => {
      const rule = toRrule(r, start, start.zone);
      const back = fromRrule(rule, start.zone);
      const want: CalendarRepeat = { ...r };
      if (r.freq === "weekly" && !r.days?.length) want.days = [new Date(Date.UTC(start.y, start.m - 1, start.d)).getUTCDay()];
      assert.deepEqual(back, want, rule);
      assert.deepEqual(validateCalRepeat(back), back);
    }),
    { numRuns: 500 },
  );
});
