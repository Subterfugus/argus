/**
 * Properties of repeating reminders and routines (recurrence.ts): the next run, chains of runs against a day-by-day
 * enumeration, month ends, DST, and the plain-English parser's closure under validation.
 */
process.env.TZ = "America/New_York";
import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import type { Repeat } from "@jarvis/protocol";
import { describeRepeat, nextOccurrence, occursOn, parseRepeat, validateRepeat } from "../../src/recurrence.ts";

const hhmm = fc.tuple(fc.integer({ min: 0, max: 23 }), fc.integer({ min: 0, max: 59 })).map(([h, m]) => `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`);
const every = fc.integer({ min: 1, max: 4 });
const repeatArb: fc.Arbitrary<Repeat> = fc.oneof(
  fc.record({ freq: fc.constant("daily" as const), time: hhmm, interval: every }),
  fc.record({ freq: fc.constant("weekdays" as const), time: hhmm }),
  fc.record({ freq: fc.constant("weekly" as const), time: hhmm, interval: every, days: fc.uniqueArray(fc.integer({ min: 0, max: 6 }), { minLength: 1, maxLength: 7 }) }),
  fc.record({ freq: fc.constant("monthly" as const), time: hhmm, interval: every, monthDay: fc.oneof(fc.integer({ min: 1, max: 31 }), fc.constant(-1)) }),
  fc.record({ freq: fc.constant("monthly" as const), time: hhmm, interval: every, nth: fc.constantFrom(1, 2, 3, 4, -1), days: fc.tuple(fc.integer({ min: 0, max: 6 })) }),
  fc.record({ freq: fc.constant("yearly" as const), time: hhmm, month: fc.integer({ min: 1, max: 12 }), monthDay: fc.oneof(fc.integer({ min: 1, max: 28 }), fc.constant(-1)) }),
).map((r) => validateRepeat(r));
const instant = fc.integer({ min: new Date(2024, 0, 1).getTime(), max: new Date(2032, 0, 1).getTime() });

const at = (y: number, m: number, d: number, time: string) => {
  const [h, mi] = time.split(":").map(Number);
  return new Date(y, m - 1, d, h, mi).getTime();
};
const ymd = (ms: number) => {
  const d = new Date(ms);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()] as const;
};
const dayNo = (y: number, m: number, d: number) => Math.round(Date.UTC(y, m - 1, d) / 86400_000);
const weekNo = (y: number, m: number, d: number) => Math.floor((dayNo(y, m, d) + 3) / 7);

test("nextOccurrence: strictly after, on one of the repeat's days, at its time, and nothing earlier qualifies", () => {
  fc.assert(
    fc.property(repeatArb, instant, (r0, after) => {
      const r = { ...r0, interval: undefined } as Repeat; // the plain series; intervals are checked below
      delete r.interval;
      const next = nextOccurrence(r, after);
      assert.ok(next > after);
      const [y, m, d] = ymd(next);
      assert.ok(occursOn(r, y, m, d), describeRepeat(r));
      assert.equal(next, at(y, m, d, r.time!), "at its wall time (or the first instant after a DST gap)");
      // Minimal: no day from `after`'s day to the result's has a run after `after`.
      const [ay, am, ad] = ymd(after);
      for (let k = 0; dayNo(ay, am, ad + k) < dayNo(y, m, d); k++) {
        const c = new Date(ay, am - 1, ad + k);
        if (occursOn(r, c.getFullYear(), c.getMonth() + 1, c.getDate())) assert.ok(at(c.getFullYear(), c.getMonth() + 1, c.getDate(), r.time!) <= after, `skipped ${c.toDateString()} for ${describeRepeat(r)}`);
      }
    }),
    { numRuns: 400 },
  );
});

test("a chain of runs (each counted from the last) equals the day-by-day list: no run doubled, none skipped, intervals kept", () => {
  fc.assert(
    fc.property(repeatArb, instant, (r, start) => {
      const end = start + 400 * 86400_000;
      const chain: number[] = [];
      for (let t = nextOccurrence(r, start); t <= end; t = nextOccurrence(r, t, t)) chain.push(t);
      if (!chain.length) return;
      const [fy, fm, fd] = ymd(chain[0]);
      const n = r.interval ?? 1;
      const want: number[] = [];
      const [sy, sm, sd] = ymd(chain[0]);
      for (let k = 0; ; k++) {
        const c = new Date(sy, sm - 1, sd + k);
        const [y, m, d] = [c.getFullYear(), c.getMonth() + 1, c.getDate()];
        const t = at(y, m, d, r.time!);
        if (t > end) break;
        if (!occursOn(r, y, m, d)) continue;
        if (n > 1 && r.freq === "daily" && (dayNo(y, m, d) - dayNo(fy, fm, fd)) % n) continue;
        if (n > 1 && r.freq === "weekly" && (weekNo(y, m, d) - weekNo(fy, fm, fd)) % n) continue;
        if (n > 1 && r.freq === "monthly" && (y * 12 + m - (fy * 12 + fm)) % n) continue;
        want.push(t);
      }
      assert.deepEqual(chain, want, describeRepeat(r));
    }),
    { numRuns: 150 },
  );
});

test("monthly on the 29th, 30th, 31st or last day: exactly one run a month, on that day or the month's last, every month 2000–2100", () => {
  for (const monthDay of [29, 30, 31, -1]) {
    const r = validateRepeat({ freq: "monthly", monthDay, time: "09:00" });
    let t = nextOccurrence(r, new Date(1999, 11, 31, 12).getTime());
    for (let y = 2000; y <= 2100; y++)
      for (let m = 1; m <= 12; m++) {
        const last = new Date(y, m, 0).getDate();
        assert.equal(t, at(y, m, monthDay === -1 ? last : Math.min(monthDay, last), "09:00"), `${monthDay} in ${y}-${m}`);
        t = nextOccurrence(r, t, t);
      }
  }
});

test("yearly on 29 February falls on the 28th in other years, 2000–2400", () => {
  const r = validateRepeat({ freq: "yearly", month: 2, monthDay: 29, time: "08:00" });
  let t = nextOccurrence(r, new Date(1999, 5, 1).getTime());
  for (let y = 2000; y <= 2400; y++) {
    const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
    assert.equal(t, at(y, 2, leap ? 29 : 28, "08:00"), String(y));
    t = nextOccurrence(r, t, t);
  }
});

test("DST: a daily run at a time the clocks skip or repeat still runs exactly once every day, 2020–2030, in three zones", () => {
  for (const zone of ["America/New_York", "Europe/London", "Australia/Lord_Howe"]) {
    process.env.TZ = zone;
    for (const time of ["00:30", "01:30", "02:00", "02:30", "03:00"]) {
      const r = validateRepeat({ freq: "daily", time });
      let t = nextOccurrence(r, new Date(2019, 11, 31, 12).getTime());
      for (let k = 0; ; k++) {
        const day = new Date(2020, 0, 1 + k);
        if (day.getFullYear() > 2030) break;
        const [y, m, d] = ymd(t);
        assert.deepEqual([y, m, d], [day.getFullYear(), day.getMonth() + 1, day.getDate()], `${zone} ${time} day ${k}`);
        assert.equal(t, at(y, m, d, time));
        const next = nextOccurrence(r, t, t);
        assert.ok(next > t);
        t = next;
      }
    }
  }
  process.env.TZ = "America/New_York";
});

test("interval repeats stay on their grid: anchor + k·step, the first one after `after`", () => {
  fc.assert(
    fc.property(fc.integer({ min: 15, max: 1440 }), instant, fc.integer({ min: 0, max: 10 * 86400_000 }), (mins, anchor, late) => {
      const r = validateRepeat({ freq: "interval", everyMinutes: mins });
      const step = mins * 60_000;
      const after = anchor + late;
      const next = nextOccurrence(r, after, anchor);
      assert.ok(next > after && next - after <= step && (next - anchor) % step === 0);
    }),
  );
});

test("parseRepeat's output is already valid (validateRepeat leaves it unchanged) and describeRepeat never throws", () => {
  const words = ["every", "other", "2", "3", "weeks", "days", "day", "month", "monthly", "on", "the", "1st", "31st", "last", "friday", "monday", "and", "thursday", "of", "at", "8", "7:30", "pm", "weekday", "weekends", "year", "14", "march", "hour", "30", "minutes", "evening", "fortnightly", "first", "tuesday", "annually", "daily", "end", "nightly", "{"];
  fc.assert(
    fc.property(fc.array(fc.constantFrom(...words), { minLength: 1, maxLength: 7 }), instant, (ws, def) => {
      const r = parseRepeat(ws.join(" "), undefined, def);
      if (!r) return;
      assert.deepEqual(validateRepeat(r), r, ws.join(" "));
      describeRepeat(r);
      nextOccurrence(r, def);
    }),
    { numRuns: 1500 },
  );
});
