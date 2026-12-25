/**
 * Properties of the reminder store (timers.ts TimerService) under random sequences of the things that happen to it:
 * setting, the clock moving (and the PC sleeping), snoozing, skipping, cancelling and undoing.
 */
process.env.TZ = "America/New_York";
import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { Db } from "../../src/db.ts";
import { firedRunId, parseDuration, TimerService, type TimerRow } from "../../src/timers.ts";
import { createLogger } from "../../src/util/log.ts";

const log = createLogger("props");
const MIN = 60_000;
const H = 60 * MIN;

function harness() {
  let now = Date.now();
  const fired: { id: string; dueAt: number; repeat: boolean }[] = [];
  const missed: string[] = [];
  const svc = new TimerService(new Db(":memory:"), log, (t) => fired.push({ id: t.id, dueAt: t.dueAt, repeat: !!t.repeat }), () => now);
  svc.onMissed = (items) => missed.push(...items.map((t) => `${t.id}~${t.dueAt}`));
  return { svc, fired, missed, clock: () => now, tick: (ms: number) => (now += ms) };
}

type Op =
  | { k: "create"; inMin: number; daily: boolean }
  | { k: "sleep"; ms: number }
  | { k: "snooze"; pick: number; min: number; run: boolean }
  | { k: "skip"; pick: number }
  | { k: "cancel"; pick: number }
  | { k: "restore"; pick: number };
const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ k: fc.constant("create" as const), inMin: fc.integer({ min: 1, max: 3 * 1440 }), daily: fc.boolean() }) },
  { weight: 4, arbitrary: fc.record({ k: fc.constant("sleep" as const), ms: fc.oneof(fc.integer({ min: 0, max: 2 * H }), fc.integer({ min: 2 * H, max: 30 * H })) }) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant("snooze" as const), pick: fc.nat(), min: fc.integer({ min: 1, max: 1440 }), run: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("skip" as const), pick: fc.nat() }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("cancel" as const), pick: fc.nat() }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("restore" as const), pick: fc.nat() }) },
);

test("reminders under random use: nothing overdue stays pending after the sweep, no run fires twice, every one-off ends exactly one way, snooze never pulls a reminder earlier", () => {
  fc.assert(
    fc.property(fc.array(opArb, { minLength: 1, maxLength: 40 }), (ops) => {
      const { svc, fired, missed, clock, tick } = harness();
      const ids: string[] = [];
      const oneOffs = new Set<string>();
      const lastFired = new Map<string, TimerRow>();
      const copies = new Map<string, string>();
      try {
        for (const op of ops) {
          const pick = (n: number) => ids[n % Math.max(1, ids.length)];
          try {
            if (op.k === "create") {
              const t = svc.create("reminder", "r", clock() + op.inMin * MIN, op.daily ? { repeat: { freq: "daily", time: "08:00" } } : {});
              ids.push(t.id);
              if (!op.daily) oneOffs.add(t.id);
            } else if (op.k === "sleep") {
              tick(op.ms);
              const before = fired.length;
              svc.sweep();
              for (const f of fired.slice(before)) lastFired.set(f.id, { id: f.id, dueAt: f.dueAt } as TimerRow);
              for (const t of svc.pending()) if (!t.paused) assert.ok(t.dueAt > clock(), `overdue left pending: ${t.id}`);
            } else if (op.k === "snooze") {
              const id = pick(op.pick);
              if (!id) continue;
              const before = svc.get(id);
              const lf = lastFired.get(id);
              const target = op.run && lf ? firedRunId({ id, dueAt: lf.dueAt, repeat: { freq: "daily", time: "08:00" } } as TimerRow) : id;
              const t = svc.snooze(target, op.min);
              if (before && target === id) assert.equal(t.dueAt, Math.max(before.dueAt, clock()) + op.min * MIN, "3119a5c: pushed back from when it's due, never pulled earlier");
              else if (target !== id && copies.has(target)) assert.equal(t.id, copies.get(target), "one notice, sent again by a phone, is one snooze");
              else assert.equal(t.dueAt, clock() + op.min * MIN);
              if (target !== id) copies.set(target, t.id);
              if (t.id !== id) {
                ids.push(t.id);
                oneOffs.add(t.id);
              }
            } else if (op.k === "skip") {
              const id = pick(op.pick);
              const before = id && svc.get(id);
              if (!before) continue;
              const t = svc.skip(id);
              if (t) assert.ok(t.dueAt > before.dueAt && t.dueAt > clock());
            } else if (op.k === "cancel") {
              const id = pick(op.pick);
              if (id) svc.cancel(id);
            } else {
              const id = pick(op.pick);
              if (!id) continue;
              const t = svc.restore(id);
              assert.ok(t.dueAt >= clock() || t.paused);
            }
          } catch (e) {
            if (!(e instanceof Error) || !/no longer|passed|cancelled|pending|Snooze/.test(e.message)) throw e;
          }
        }
        // A run fires once.
        const runs = fired.map((f) => `${f.id}~${f.dueAt}`);
        assert.equal(new Set(runs).size, runs.length, "a run fired twice");
        // A run that went by is either fired or reported missed, once, never both.
        assert.equal(new Set(missed).size, missed.length, "a missed run reported twice");
        for (const m of missed) assert.ok(!runs.includes(m), `${m} both fired and missed`);
        for (const m of missed) assert.ok(oneOffs.has(m.split("~")[0]!), "only one-offs are reported missed");
      } finally {
        svc.dispose();
      }
    }),
    { numRuns: 150 },
  );
});

test("a time that isn't finite or is over 5 years ahead is refused before anything is stored (a55be30)", () => {
  fc.assert(
    fc.property(fc.oneof(fc.constant(NaN), fc.constant(Infinity), fc.constant(-Infinity), fc.double({ min: 5 * 366 * 86400_000 + 1, max: 1e300, noNaN: true })), (off) => {
      const { svc, clock } = harness();
      try {
        const at = Number.isFinite(off) ? clock() + off : off;
        assert.throws(() => svc.create("reminder", "x", at), /too far ahead/);
        assert.throws(() => svc.create("timer", "x", at));
        assert.equal(svc.pending().length, 0);
      } finally {
        svc.dispose();
      }
    }),
    { numRuns: 60 },
  );
});

test("Snooze on a one-off that went off: back within 12 hours, refused after (1c51cb1)", () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 600 }), fc.integer({ min: 0, max: 24 * 60 }), fc.integer({ min: 1, max: 1440 }), fc.constantFrom("timer", "reminder") as fc.Arbitrary<"timer" | "reminder">, (inMin, afterMin, snooze, kind) => {
      const { svc, tick, clock } = harness();
      try {
        const t = svc.create(kind, "x", clock() + inMin * MIN);
        tick(inMin * MIN);
        svc.sweep();
        assert.equal(svc.get(t.id), undefined, "went off");
        tick(afterMin * MIN);
        if (afterMin * MIN <= 12 * H) {
          const back = svc.snooze(t.id, snooze);
          assert.equal(back.id, t.id);
          assert.equal(svc.get(t.id)?.dueAt, clock() + snooze * MIN);
        } else assert.throws(() => svc.snooze(t.id, snooze), /no longer pending/);
      } finally {
        svc.dispose();
      }
    }),
    { numRuns: 120 },
  );
});

test("a duration built from parts parses to their sum; with a word it can't read anywhere, to null, never a partial sum (review 1.19 #2)", () => {
  const units: [string[], number][] = [[["d", " day", " days"], 86400], [["h", " hour", " hours", " hr", " hrs"], 3600], [["m", " minute", " minutes", " min", " mins"], 60], [["s", " second", " seconds", " sec", " secs"], 1]];
  const words: Record<number, string> = { 1: "one", 2: "two", 5: "five", 12: "twelve", 20: "twenty", 25: "twenty five", 45: "forty five", 90: "ninety" };
  const partArb = fc.record({ u: fc.integer({ min: 0, max: 3 }), n: fc.integer({ min: 1, max: 99 }), form: fc.nat(), word: fc.boolean(), tenths: fc.integer({ min: 0, max: 9 }) });
  const sepArb = fc.constantFrom(" ", " and ", ", ", ", and ", "");
  fc.assert(
    fc.property(fc.array(fc.tuple(partArb, sepArb), { minLength: 1, maxLength: 4 }), fc.constantFrom("please", "about", "3", "soon", "and", "weeks", "x"), fc.nat(), (parts, junk, where) => {
      let text = "";
      let sum = 0;
      parts.forEach(([p, sep], i) => {
        const [names, secs] = units[p.u]!;
        const unit = names[p.form % names.length]!;
        const n = p.word && words[p.n] && unit.startsWith(" ") ? words[p.n]! : p.tenths && unit.startsWith(" ") ? `${p.n}.${p.tenths}` : String(p.n);
        const value = n.includes(".") ? Number(n) : p.n;
        // A compact part ("5m") right after a digit would read as one number ("1 5m"), so it gets a space.
        const s = i === 0 ? "" : sep === "" && /\d$/.test(text) && /^\d/.test(n) && unit.startsWith(" ") ? " " : sep === "" && !/^\d/.test(n) ? " " : sep;
        text += s + n + unit;
        sum += value * secs;
      });
      assert.equal(parseDuration(text), Math.round(sum), text);
      // The same with an unread word before, between or after: null (or, when the word lands where it still reads as
      // a whole, the whole sum), never something else.
      const tokens = text.split(" ");
      const at = where % (tokens.length + 1);
      const spoiled = [...tokens.slice(0, at), junk, ...tokens.slice(at)].join(" ");
      const got = parseDuration(spoiled);
      assert.ok(got === null || got === Math.round(sum), `${spoiled} → ${got}`);
    }),
    { numRuns: 400 },
  );
});
