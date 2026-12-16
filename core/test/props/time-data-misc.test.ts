/**
 * Properties of the smaller time and data pieces: opening hours (open/closed and "closes in N" agree with each other
 * minute by minute), news ranking (the per-topic cap, merging stories), SM-2 study intervals, and phone alarms' rings.
 */
process.env.TZ = "America/New_York";
import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { addDays, type Ymd } from "../../src/calendar/zone.ts";
import { openStatus } from "../../src/tools/data/hours.ts";
import { clusterStories, rankStories, sameStory, titleTokens, type RawItem } from "../../src/briefing/news.ts";
import { emptyFeedback, type Interest } from "../../src/briefing/interests.ts";
import { MAX_INTERVAL_DAYS, sm2, type Sm2State } from "../../src/learning/decks.ts";
import { nextClock, occurrencesOf, type PhoneAlarm } from "../../src/alarms/phone.ts";

// ───────────── opening hours ─────────────

const hhmm = fc.integer({ min: 0, max: 47 }).map((h) => `${String(Math.floor(h / 2)).padStart(2, "0")}:${h % 2 ? "30" : "00"}`);
const span = fc.tuple(hhmm, hhmm).filter(([a, b]) => a !== b).map(([a, b]) => `${a}-${b}`);
const days = fc.constantFrom("Mo-Fr", "Sa", "Su", "Sa,Su", "Mo,We,Fr", "Fr-Mo", "Mo-Su", "Tu-Th", "PH");
const rule = fc.oneof({ weight: 4, arbitrary: fc.tuple(days, fc.array(span, { minLength: 1, maxLength: 2 })).map(([d, s]) => `${d} ${s.join(",")}`) }, { weight: 1, arbitrary: days.map((d) => `${d} off`) });
const hoursValue = fc.oneof(fc.array(rule, { minLength: 1, maxLength: 3 }).map((r) => r.join("; ")), fc.constant("24/7"));
const dayArb = fc.integer({ min: 0, max: 800 }).map((k) => addDays({ y: 2025, m: 1, d: 1 }, k));

/** Status at a minute counted from `day`'s midnight (may run into later days). */
const statusAt = (v: string, day: Ymd, min: number) => openStatus(v, addDays(day, Math.floor(min / 1440)), ((min % 1440) + 1440) % 1440)!;

test("opening hours: 'closes in N' means open until then and closed at it; 'opens in N' means closed until then and open at it", () => {
  fc.assert(
    fc.property(hoursValue, dayArb, fc.integer({ min: 0, max: 1439 }), fc.nat(), (v, day, minute, probe) => {
      const s = openStatus(v, day, minute);
      assert.ok(s, v);
      if (s.inMin === undefined) return;
      assert.ok(s.inMin > 0);
      const flip = statusAt(v, day, minute + s.inMin);
      assert.equal(flip.open, !s.open, `${v} @${minute} ${s.text}: at +${s.inMin} still ${flip.text}`);
      const mid = minute + (probe % s.inMin);
      assert.equal(statusAt(v, day, mid).open, s.open, `${v} @${minute} ${s.text}: changed at +${probe % s.inMin}`);
      assert.equal(s.closesSoon, s.open && s.inMin <= 60);
    }),
    { numRuns: 600 },
  );
});

// ───────────── news ─────────────

const WORDS = "election senate storm hurricane football league transfer apple chip nvidia model robot vaccine trial court verdict mars rocket launch bank rates inflation".split(" ");
const NOW = Date.UTC(2026, 10, 30, 12);
const item = fc.record({
  words: fc.uniqueArray(fc.constantFrom(...WORDS), { minLength: 2, maxLength: 6 }),
  source: fc.constantFrom("BBC", "Guardian", "NPR", "DW", "Al Jazeera"),
  topic: fc.constantFrom("top", "world", "tech", "search", "local") as fc.Arbitrary<RawItem["topic"]>,
  ageH: fc.option(fc.integer({ min: 0, max: 40 }), { nil: undefined }),
});
const INTERESTS: Interest[] = [
  { label: "AI", terms: ["model", "nvidia", "chip", "robot"], weight: 3, why: "followed" as Interest["why"] },
  { label: "Sport", terms: ["football", "league", "transfer"], weight: 2, why: "followed" as Interest["why"] },
  { label: "Space", terms: ["mars", "rocket"], weight: 1, why: "followed" as Interest["why"] },
];
const items = fc.array(item, { maxLength: 40 }).map((xs) =>
  xs.map((x, i): RawItem => ({ title: x.words.join(" "), url: `https://news.example/${i}`, source: x.source, topic: x.topic, ...(x.ageH !== undefined ? { published: NOW - x.ageH * 3600_000 } : {}) })),
);

test("news: at most n stories, best first, none twice, and one topic over a third (min 2) only when everything left out was over its own topic's cap", () => {
  fc.assert(
    fc.property(items, fc.integer({ min: 1, max: 12 }), fc.subarray(INTERESTS), (raw, n, interests) => {
      const o = { interests, feedback: emptyFeedback(), now: NOW };
      const all = rankStories(raw, { ...o, n: 1000 });
      const out = rankStories(raw, { ...o, n });
      const key = (s: { url: string }) => s.url;
      assert.ok(out.length <= n);
      assert.equal(new Set(out.map(key)).size, out.length);
      for (let i = 1; i < out.length; i++) assert.ok(out[i - 1]!.score >= out[i]!.score);
      assert.equal(out.length, Math.min(n, all.length));
      const cap = Math.max(2, Math.ceil(n / 3));
      const per = new Map<string, number>();
      for (const s of out) if (s.interest) per.set(s.interest, (per.get(s.interest) ?? 0) + 1);
      const over = new Set([...per].filter(([, c]) => c > cap).map(([l]) => l));
      if (over.size) {
        const chosen = new Set(out.map(key));
        // Every story left out would itself have gone over its topic's cap (the fill-up takes the best of those).
        for (const s of all) if (!chosen.has(key(s))) assert.ok(s.interest && (per.get(s.interest) ?? 0) >= cap, `${s.title} left out while ${[...over]} went over ${cap}`);
      }
    }),
    { numRuns: 400 },
  );
});

test("stories: 'same story' is symmetric, every headline lands in exactly one story, and a story never merges with nothing in common", () => {
  fc.assert(
    fc.property(items, (raw) => {
      const toks = raw.map((r) => titleTokens(r.title));
      for (const a of toks) for (const b of toks) assert.equal(sameStory(a, b), sameStory(b, a));
      const clusters = clusterStories(raw);
      assert.equal(clusters.reduce((n, c) => n + c.items.length, 0), raw.length);
      assert.equal(new Set(clusters.flatMap((c) => c.items)).size, raw.length);
      for (const c of clusters) for (const it of c.items) assert.ok([...titleTokens(it.title)].every((w) => c.tokens.has(w)));
    }),
    { numRuns: 300 },
  );
});

// ───────────── SM-2 ─────────────

test("SM-2: EF never under 1.3, a wrong answer starts the card again, right answers never shorten the interval, and it stops at 100 years (16 right answers put it 184 million days out)", () => {
  fc.assert(
    fc.property(fc.array(fc.integer({ min: 0, max: 5 }), { minLength: 1, maxLength: 60 }), (grades) => {
      let s: Sm2State = { ef: 2.5, intervalDays: 0, reps: 0, lapses: 0 };
      for (const g of grades) {
        const n = sm2(s, g);
        assert.ok(n.ef >= 1.3 && Number.isFinite(n.ef));
        if (g < 3) assert.deepEqual([n.reps, n.intervalDays, n.lapses], [0, 0, s.lapses + 1]);
        else {
          assert.equal(n.reps, s.reps + 1);
          if (s.reps >= 1) assert.ok(n.intervalDays >= s.intervalDays, `${s.intervalDays} → ${n.intervalDays}`);
          assert.ok(n.intervalDays >= 1 && n.intervalDays <= MAX_INTERVAL_DAYS);
          assert.equal(n.dueInMs, n.intervalDays * 86_400_000);
        }
        // Higher grade, same card: never sooner.
        if (g >= 3 && g < 5) assert.ok(sm2(s, g + 1).intervalDays >= n.intervalDays);
        s = n;
      }
    }),
    { numRuns: 800 },
  );
  let s: Sm2State = { ef: 2.5, intervalDays: 0, reps: 0, lapses: 0 };
  for (let i = 0; i < 40; i++) s = sm2(s, 5);
  assert.equal(s.intervalDays, MAX_INTERVAL_DAYS);
  assert.ok(!Number.isNaN(new Date(Date.now() + s.intervalDays * 86_400_000).getTime()));
});

// ───────────── phone alarms ─────────────

const daysArb = fc.option(fc.uniqueArray(fc.integer({ min: 0, max: 6 }), { minLength: 1, maxLength: 7 }).map((d) => d.sort()), { nil: undefined });
const afterArb = fc.integer({ min: Date.UTC(2025, 0, 1), max: Date.UTC(2031, 0, 1) });

test("phone alarms: the next ring is after the moment asked, on one of its days, at its time (an hour on in a DST gap), and the first such", () => {
  fc.assert(
    fc.property(fc.integer({ min: 0, max: 23 }), fc.constantFrom(0, 15, 30, 45), afterArb, daysArb, (h, m, after, days) => {
      const t = nextClock(h, m, after, days);
      const d = new Date(t);
      assert.ok(t > after);
      if (days) assert.ok(days.includes(d.getDay()));
      const wall = d.getHours() * 60 + d.getMinutes();
      assert.ok(wall === h * 60 + m || wall === h * 60 + m + 60, `${h}:${m} rang at ${d.toString()}`);
      // Nothing earlier: no ring of it between `after` and t (checked a quarter-hour at a time).
      const Q = 15 * 60_000;
      for (let x = (Math.floor(after / Q) + 1) * Q; x < t; x += Q) {
        const c = new Date(x);
        // The hour a clock goes back repeats: an alarm rings once that day, at the first of the two.
        const again = new Date(x - 3600_000);
        if (again.getHours() === h && again.getMinutes() === m && again.getDate() === c.getDate()) continue;
        if (c.getHours() === h && c.getMinutes() === m && (!days || days.includes(c.getDay()))) assert.fail(`missed ${c.toString()}`);
      }
    }),
    { numRuns: 400 },
  );
  // Around the clock going back (1 Nov 2026, New York): 1:30 rings once that night, then the next night.
  const first = new Date(2026, 10, 1, 1, 30).getTime();
  assert.equal(nextClock(1, 30, first - 1), first);
  assert.equal(nextClock(1, 30, first), new Date(2026, 10, 2, 1, 30).getTime());
  // Going forward (8 Mar 2026): 2:30 doesn't exist; it rings at 3:30, once.
  const gap = nextClock(2, 30, new Date(2026, 2, 8, 0, 0).getTime());
  assert.equal(new Date(gap).getHours(), 3);
  assert.equal(nextClock(2, 30, gap), new Date(2026, 2, 9, 2, 30).getTime());
});

test("phone alarms on the calendar: rings ascending, none twice, all in the range, and a cancelled one rings nothing after it was cancelled", () => {
  fc.assert(
    fc.property(fc.integer({ min: 0, max: 23 }), fc.integer({ min: 0, max: 59 }), afterArb, fc.integer({ min: 1, max: 60 }), daysArb, fc.option(fc.integer({ min: 0, max: 40 }), { nil: undefined }), (h, m, created, spanDays, days, cancelAfter) => {
      const dueAt = nextClock(h, m, created, days);
      const a: PhoneAlarm = { id: "a", deviceId: "p", deviceName: "Phone", kind: "alarm", label: "", hour: h, minute: m, ...(days ? { days } : {}), dueAt, createdAt: created, origin: "pc", ...(cancelAfter !== undefined ? { cancelledAt: created + cancelAfter * 86_400_000 } : {}) };
      const from = created - 86_400_000;
      const to = from + spanDays * 86_400_000;
      const rings = occurrencesOf(a, from, to, created + 20 * 86_400_000);
      for (const [i, r] of rings.entries()) {
        assert.ok(r.at >= from && r.at < to);
        if (i) assert.ok(r.at > rings[i - 1]!.at);
        if (days && a.cancelledAt !== undefined) assert.ok(r.at <= a.cancelledAt);
      }
      if (days && a.cancelledAt === undefined) for (const r of rings) assert.equal(nextClock(h, m, r.at - 1, days), r.at);
    }),
    { numRuns: 400 },
  );
});
