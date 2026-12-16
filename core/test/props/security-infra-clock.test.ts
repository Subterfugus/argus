import "../virtual-time.ts";
/**
 * The simulated clock itself (core/test/virtual-time.ts): timers fire in due order (ties in the order they were
 * made), each sees Date.now() equal to its due time, performance.now() moves with Date.now(), cleared timers never
 * fire, and intervals keep their period. Many test files' timing rules rest on this.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";

interface Plan {
  delay: number;
  /** A timer this one starts when it fires. */
  child?: number;
  /** A top-level timer (by index) this one clears when it fires. */
  clears?: number;
  /** Cleared before anything runs. */
  cancelled: boolean;
}
const plan = fc.record({ delay: fc.integer({ min: 0, max: 5000 }), child: fc.option(fc.integer({ min: 0, max: 3000 }), { nil: undefined }), clears: fc.option(fc.nat(9), { nil: undefined }), cancelled: fc.boolean() });

/** The reference: a plain event queue ordered by (due, creation order). */
function model(plans: Plan[]): string[] {
  type Ev = { due: number; seq: number; label: string; top?: number };
  let seq = 0;
  const q: Ev[] = [];
  const cleared = new Set<number>();
  plans.forEach((p, i) => q.push({ due: Math.max(1, p.delay), seq: seq++, label: `t${i}`, top: i }));
  plans.forEach((p, i) => p.cancelled && cleared.add(i));
  const out: string[] = [];
  while (q.length) {
    q.sort((a, b) => a.due - b.due || a.seq - b.seq);
    const e = q.shift()!;
    if (e.top !== undefined && cleared.has(e.top)) continue;
    out.push(`${e.label}@${e.due}`);
    if (e.top === undefined) continue;
    const p = plans[e.top]!;
    if (p.child !== undefined) q.push({ due: e.due + Math.max(1, p.child), seq: seq++, label: `c${e.top}` });
    if (p.clears !== undefined) cleared.add(p.clears);
  }
  return out;
}

test("property: timers fire in due order with ties in creation order; each sees its due time on Date.now and performance.now; cleared ones never fire", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(plan, { minLength: 1, maxLength: 10 }), async (plans) => {
      const start = Date.now();
      const p0 = performance.now();
      const out: string[] = [];
      let clockOk = true;
      const ids: ReturnType<typeof setTimeout>[] = [];
      await new Promise<void>((done) => {
        let pending = 0;
        const finish = () => --pending === 0 && done();
        const fire = (label: string, after?: () => void) => () => {
          const t = Date.now() - start;
          if (Math.abs(performance.now() - p0 - t) > 1e-6 || new Date().getTime() !== Date.now()) clockOk = false;
          out.push(`${label}@${t}`);
          after?.();
          finish();
        };
        plans.forEach((p, i) => {
          ids.push(
            setTimeout(
              fire(`t${i}`, () => {
                if (p.child !== undefined) setTimeout(fire(`c${i}`), p.child);
                if (p.clears !== undefined && ids[p.clears] !== undefined) {
                  clearTimeout(ids[p.clears]);
                }
              }),
              p.delay,
            ),
          );
        });
        // Wait for as many firings as the model expects (cleared timers never fire).
        plans.forEach((p, i) => p.cancelled && clearTimeout(ids[i]));
        const fires = model(plans).length;
        pending = fires;
        if (!fires) done();
      });
      // Anything firing beyond the model's count would land here, before the comparison (and not in the next run).
      await new Promise((r) => setTimeout(r, 20_000));
      return clockOk && out.join() === model(plans).join();
    }),
    { numRuns: 300 },
  );
});

test("property: an interval fires every period until cleared, and the clock never runs backwards", async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 1000 }), fc.integer({ min: 1, max: 8 }), async (period, times) => {
      const start = Date.now();
      const seen: number[] = [];
      await new Promise<void>((done) => {
        const h = setInterval(() => {
          seen.push(Date.now() - start);
          if (seen.length === times) {
            clearInterval(h);
            setTimeout(done, period * 3); // a cleared interval stays quiet
          }
        }, period);
      });
      return seen.length === times && seen.every((t, i) => t === period * (i + 1));
    }),
    { numRuns: 200 },
  );
});

test("Date() called as a function gives the simulated time as a string, as the real one does (bug: it threw under the class)", () => {
  const s = Date();
  assert.equal(typeof s, "string");
  assert.equal(new Date(s).getTime(), Math.floor(Date.now() / 1000) * 1000);
  assert.ok(new Date() instanceof Date);
});
