/**
 * Properties of when a notice interrupts: the fixed policy and the judged layer on top, checked exhaustively over
 * every combination of the facts they read (quiet, busy, at the PC, phone online / DND, voice), every score, focus,
 * and whether the hour's budget is left; the hourly budget over random timelines; the judge's score bounds.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { decide, DEDUPE_MS, newPolicyState, noteDelivered, RATE_MAX, RATE_WINDOW_MS, type Facts, type Notice } from "../../src/notices/policy.ts";
import { breaksThrough, budgetLeft, judgeDecide, type Budget } from "../../src/proactive/interrupt.ts";
import { mergeScore, rulesScore, type Score } from "../../src/proactive/judge.ts";
import { similarity } from "../../src/proactive/commitments.ts";

const NOW = 1_800_000_000_000;
const SOURCES = ["mail", "watcher", "digest", "delivery", "place", "leave"];
const FROM_PHONE = new Set(["digest", "delivery", "place"]);

function* allFacts(): Generator<Facts> {
  for (let m = 0; m < 128; m++) {
    const b = (i: number) => !!(m & (1 << i));
    yield { now: NOW, quiet: b(0), busy: b(1) ? "in a game" : null, atPc: b(2), atThisPc: b(3), phoneOnline: b(4), phoneDnd: b(5), canSpeak: b(6) };
  }
}
const notice = (source: string, urgent: boolean): Notice => ({ key: `k-${source}`, source, title: "t", body: "b", speech: "s", urgent, createdAt: NOW });

test("the policy and the judged layer, exhaustively (128 fact sets × urgent × 6 sources × 25 scores × focus × budget): quiet hours never speak, urgent is always given, phone items never go back to the phone, a held budget holds", () => {
  let cases = 0;
  for (const f of allFacts())
    for (const urgent of [false, true])
      for (const source of SOURCES) {
        const n = notice(source, urgent);
        const base = decide(n, f, newPolicyState());
        // The policy alone.
        if (base.act === "deliver") {
          if (f.quiet) assert.equal(base.speak, false, "spoke in quiet hours");
          if (base.speak) assert.ok(f.atThisPc && f.canSpeak && !f.busy, "spoke away from this PC / while busy / with the voice off");
        }
        if (urgent) assert.equal(base.act, "deliver", "an urgent notice was held");
        else if (base.act === "deliver") assert.equal(base.to, "pc", "a non-urgent notice left the PC");
        for (let imp = 1; imp <= 5; imp++)
          for (let urg = 1; urg <= 5; urg++)
            for (const focus of [null, "on a call"])
              for (const full of [false, true]) {
                cases++;
                const s: Score = { importance: imp, urgency: urg, why: "w", by: "rules" };
                const budget: Budget = { perHour: 4, given: full ? [NOW - 1, NOW - 2, NOW - 3, NOW - 4] : [] };
                const d = judgeDecide(n, s, f, focus, budget, base);
                const at = `${JSON.stringify(f)} urgent=${urgent} ${source} ${imp}/${urg} focus=${focus} full=${full}`;
                if (d.act === "deliver") {
                  if (f.quiet) assert.equal(d.speak, false, `quiet hours spoke: ${at}`);
                  if (focus) assert.equal(d.speak, false, `spoke while focused: ${at}`);
                  if (d.speak) assert.ok(base.act === "deliver" && base.speak, `spoke where the policy wouldn't: ${at}`);
                  if (!urgent && FROM_PHONE.has(source)) assert.notEqual(d.to, "phone", at), assert.notEqual(d.to, "both", at);
                  if (!urgent && !breaksThrough(s)) {
                    assert.ok(!full, `given with the hour's budget used up: ${at}`);
                    // To the PC only: away from the PC, a notice that matters still goes to the phone while
                    // focused (the counterexample test below).
                    if (d.to === "pc") assert.ok(!focus, `given while focused: ${at}`);
                    assert.ok(imp > 1, `importance 1 given: ${at}`);
                  }
                }
                // The policy is the floor: an urgent one it gives is still given; nothing it drops comes back.
                if (urgent) assert.equal(d.act, "deliver", at);
                if (base.act === "drop") assert.equal(d.act, "drop", at);
              }
      }
  assert.equal(cases, 128 * 2 * SOURCES.length * 25 * 2 * 2);
});

test("counterexample kept for the owner: away from the PC in a meeting (or while Argus is on a call for you), a non-urgent notice that matters still goes to the phone", () => {
  const f: Facts = { now: NOW, quiet: false, busy: null, atPc: false, atThisPc: false, phoneOnline: true, phoneDnd: false, canSpeak: false };
  const n = notice("mail", false);
  const base = decide(n, f, newPolicyState());
  assert.equal(base.act, "hold");
  const d = judgeDecide(n, { importance: 3, urgency: 1, why: "", by: "rules" }, f, "in a meeting (Standup)", { perHour: 4, given: [] }, base);
  // interrupt.ts says a focused user's non-urgent notices are held; the "away → phone" branch doesn't look at focus.
  assert.deepEqual([d.act, d.act === "deliver" && d.to], ["deliver", "phone"]);
});

test("dropped, whatever the facts: a notice past its expiry, or one given in the last 24 h", () => {
  for (const f of allFacts())
    for (const urgent of [false, true]) {
      assert.equal(decide({ ...notice("leave", urgent), expiresAt: NOW }, f, newPolicyState()).act, "drop");
      const st = newPolicyState();
      noteDelivered(notice("mail", urgent), NOW - DEDUPE_MS + 1, st);
      assert.equal(decide(notice("mail", urgent), f, st).act, "drop");
      const old = newPolicyState();
      old.sent.set("k-mail", NOW - DEDUPE_MS);
      assert.notEqual(decide(notice("mail", urgent), f, old).why, "already told you");
    }
});

/**
 * The hourly budget, as the engine keeps it (every non-urgent delivery goes into `given`, engine.ts): in any hour,
 * at most `perHour` non-urgent notices that didn't break through are given. Written proof: one given at time t needs
 * fewer than perHour entries in (t − 1 h, t]; the earlier ones of any hour-long window all lie there.
 * The policy's own rate limit (2 per 10 min) holds the same way. Checked on random timelines.
 */
test("the interruption budget: in any sliding hour at most perHour non-urgent, non-breakthrough notices; at most 2 per 10 minutes from the policy", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 0, max: 6 }),
      fc.array(fc.tuple(fc.integer({ min: 0, max: 15 * 60_000 }), fc.integer({ min: 1, max: 5 }), fc.integer({ min: 1, max: 5 }), fc.boolean()), { minLength: 1, maxLength: 60 }),
      (perHour, steps) => {
        const budget: Budget = { perHour, given: [] };
        const st = newPolicyState();
        const f: Facts = { now: NOW, quiet: false, busy: null, atPc: true, atThisPc: true, phoneOnline: true, phoneDnd: false, canSpeak: true };
        const weak: number[] = [];
        let now = NOW;
        steps.forEach(([gap, imp, urg, urgent], i) => {
          now += gap;
          const n = { ...notice("mail", urgent), key: `k${i}` };
          const s: Score = { importance: imp, urgency: urg, why: "", by: "rules" };
          const fx = { ...f, now };
          const base = decide(n, fx, st);
          const d = judgeDecide(n, s, fx, null, budget, base);
          if (d.act !== "deliver") return;
          noteDelivered(n, now, st);
          if (!urgent) {
            budget.given = [...budget.given.filter((t) => now - t < 3600_000), now];
            if (!breaksThrough(s)) weak.push(now);
          }
        });
        for (const t of weak) assert.ok(weak.filter((u) => u <= t && t - u < 3600_000).length <= perHour, `${perHour}/h broken at ${t}`);
        // A breakthrough (importance 5, urgency 4+) may go past the rate limit on purpose; the rest can't.
        for (const t of weak) assert.ok(weak.filter((u) => u <= t && t - u < RATE_WINDOW_MS).length <= RATE_MAX);
        assert.ok(budgetLeft(budget, now) >= 0 && budgetLeft(budget, now) <= perHour);
      },
    ),
    { numRuns: 400 },
  );
});

test("scores: the rules give 1–5 for any rating (NaN or ±Infinity made the score NaN), and the model only moves them by 2, inside 1–5 (exhaustive over integer scores)", () => {
  const weird = [NaN, Infinity, -Infinity, -7, 0, 0.4, 2.5, 99, undefined];
  for (const source of [...SOURCES, "habit", "nonsense"])
    for (const urgent of [false, true])
      for (const importance of weird)
        for (const urgency of weird) {
          const r = rulesScore({ source, urgent, importance, urgency });
          for (const v of [r.importance, r.urgency]) assert.ok(Number.isInteger(v) && v >= 1 && v <= 5, `${source} ${importance}/${urgency} → ${v}`);
        }
  for (let ri = 1; ri <= 5; ri++)
    for (let ru = 1; ru <= 5; ru++)
      for (const mi of [-3, 0, 1, 2, 3, 4, 5, 6, 9, 2.6, "4", null, "x", NaN])
        for (const mu of [-3, 1, 3, 5, 9, "2"]) {
          const rules: Score = { importance: ri, urgency: ru, why: "r", by: "rules" };
          const m = mergeScore(rules, { importance: mi, urgency: mu });
          if (!Number.isFinite(Number(mi)) || !Number.isFinite(Number(mu))) {
            assert.equal(m, null);
            continue;
          }
          assert.ok(m);
          assert.ok(m.importance >= 1 && m.importance <= 5 && Math.abs(m.importance - ri) <= 2, `${ri} + ${mi} → ${m.importance}`);
          assert.ok(m.urgency >= 1 && m.urgency <= 5 && Math.abs(m.urgency - ru) <= 2);
        }
});

test("commitment similarity is in [0, 1], symmetric, and 1 for the same words", () => {
  fc.assert(
    fc.property(fc.string({ maxLength: 40 }), fc.string({ maxLength: 40 }), (a, b) => {
      const s = similarity(a, b);
      assert.ok(s >= 0 && s <= 1);
      assert.equal(s, similarity(b, a));
      const self = similarity(a, a);
      assert.ok(self === 0 || self === 1);
    }),
    { numRuns: 1000 },
  );
  assert.equal(similarity("send Sam the invoice", "Send   sam the INVOICE"), 1);
});
