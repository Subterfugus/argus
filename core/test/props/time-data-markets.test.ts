/**
 * Properties of the stock analysis's arithmetic: minor-unit currencies, big-money labels, the reverse DCF and its
 * inverse, closes by time, drawdown, median and CAGR.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { bigMoney, cagr, closeAt, dcfValue, impliedGrowth, maxDrawdown, median } from "../../src/markets/analysis.ts";
import { majorCurrency } from "../../src/markets/yahoo.ts";

test("minor-unit quotes (f7e51e9): GBp/GBX, ZAc, ILA are divided by 100 into an upper-case main currency, and the result is a fixed point", () => {
  const minor: Record<string, string> = { GBp: "GBP", GBX: "GBP", gbx: "GBP", ZAc: "ZAR", ZAC: "ZAR", ILA: "ILS", ILs: "ILS" };
  for (const [raw, cur] of Object.entries(minor)) assert.deepEqual(majorCurrency(raw), { currency: cur, divisor: 100 }, raw);
  fc.assert(
    fc.property(fc.oneof(fc.constantFrom(...Object.keys(minor), "USD", "GBP", "gbp", "eur", "JPY", "", "  ", undefined), fc.stringMatching(/^[A-Za-z]{3}$/)), (raw) => {
      const m = majorCurrency(raw as string | undefined);
      assert.ok(m.divisor === 1 || m.divisor === 100);
      assert.equal(m.currency, m.currency.toUpperCase());
      // Already the main currency: nothing more to divide (pounds are never read as pence).
      assert.deepEqual(majorCurrency(m.currency), { currency: m.currency, divisor: 1 }, `${raw} → ${m.currency}`);
    }),
    { numRuns: 1000 },
  );
});

const UNIT: Record<string, number> = { "": 1, K: 1e3, M: 1e6, B: 1e9, T: 1e12 };

test("bigMoney: the figure before the unit is under 1000 (999.7B read \"$1000B\"), and within half a printed digit of the value", () => {
  for (const [n, s] of [[999.7e9, "$1T"], [999_600, "$1M"], [1.2e12, "$1.2T"], [61e9, "$61B"], [-850e6, "−$850M"], [999.4e9, "$999B"]] as const) assert.equal(bigMoney(n), s);
  fc.assert(
    fc.property(fc.double({ min: 1, max: 9e15, noNaN: true }), fc.boolean(), (a, neg) => {
      const s = bigMoney(neg ? -a : a);
      const m = /^(−?)\$(\d+(?:\.\d+)?)([KMBT]?)$/.exec(s);
      assert.ok(m, s);
      assert.equal(m[1] === "−", neg);
      const v = Number(m[2]);
      if (m[3] !== "T") assert.ok(v < 1000, `${a} → ${s}`);
      const decimals = m[2]!.split(".")[1]?.length ?? 0;
      const unit = UNIT[m[3]!]!;
      // Printed with 0–2 decimals by size; trailing zeros dropped, so the step is at most the size's own.
      const step = (v >= 100 ? 1 : v >= 10 ? 0.1 : 0.01) * unit;
      assert.ok(decimals <= 2);
      assert.ok(Math.abs(v * unit - a) <= step / 2 + a * 1e-12, `${a} → ${s}`);
    }),
    { numRuns: 3000 },
  );
});

test("the reverse DCF: value grows with growth, and impliedGrowth finds the growth that gives back the value", () => {
  fc.assert(
    fc.property(fc.double({ min: 1e6, max: 1e11, noNaN: true }), fc.double({ min: -0.45, max: 1.4, noNaN: true }), fc.double({ min: 0.001, max: 0.3, noNaN: true }), (fcf, g, dg) => {
      assert.ok(dcfValue(fcf, g + dg) > dcfValue(fcf, g));
      const ev = dcfValue(fcf, g);
      const back = impliedGrowth(fcf, ev)!;
      assert.ok(Math.abs(back / 100 - g) < 1e-9, `g ${g} → ${back}%`);
    }),
    { numRuns: 1000 },
  );
  assert.equal(impliedGrowth(1e9, dcfValue(1e9, 2)), undefined, "beyond 150% a year isn't an answer");
  assert.equal(impliedGrowth(1e9, dcfValue(1e9, -0.6)), -50);
  assert.equal(impliedGrowth(-1, 1e9), undefined);
});

const bars = fc.uniqueArray(fc.integer({ min: 0, max: 10_000 }), { minLength: 0, maxLength: 40 }).chain((ts) => {
  const t = [...ts].sort((a, b) => a - b);
  return fc.array(fc.double({ min: 0.01, max: 1000, noNaN: true }), { minLength: t.length, maxLength: t.length }).map((c) => ({ t, c }));
});

test("closeAt is the last close at or before the time, as a scan from the start would find it", () => {
  fc.assert(
    fc.property(bars, fc.integer({ min: -10, max: 10_010 }), (b, at) => {
      let want: number | undefined;
      for (let i = 0; i < b.t.length; i++) if (b.t[i]! <= at) want = b.c[i];
      assert.equal(closeAt(b, at), want);
    }),
    { numRuns: 1500 },
  );
});

test("maxDrawdown is in [−100, 0], 0 for a series that never falls, and the worst fall from any earlier high", () => {
  fc.assert(
    fc.property(fc.array(fc.double({ min: 0.01, max: 1000, noNaN: true }), { minLength: 2, maxLength: 60 }), (c) => {
      const d = maxDrawdown(c)!;
      assert.ok(d <= 0 && d >= -100);
      let worst = 0;
      for (let i = 0; i < c.length; i++) for (let j = i; j < c.length; j++) worst = Math.min(worst, c[j]! / c[i]! - 1);
      assert.ok(Math.abs(d - worst * 100) < 1e-9);
      assert.equal(maxDrawdown([...c].sort((a, b) => a - b)), 0);
    }),
    { numRuns: 800 },
  );
});

test("median: order doesn't matter, it splits the finite values in half, and non-finite values are ignored", () => {
  fc.assert(
    fc.property(fc.array(fc.double({ min: -1e9, max: 1e9, noNaN: true }), { maxLength: 30 }), fc.array(fc.constantFrom(NaN, Infinity, -Infinity), { maxLength: 3 }), (xs, junk) => {
      const m = median([...xs, ...junk]);
      if (!xs.length) return assert.equal(m, undefined);
      assert.ok(m === median([...xs].reverse())); // 0 and −0 are the same median
      assert.ok(xs.filter((x) => x <= m!).length >= xs.length / 2 && xs.filter((x) => x >= m!).length >= xs.length / 2);
    }),
    { numRuns: 800 },
  );
});

test("cagr: compounding the rate for the years gets back to the end value; undefined unless both values and the span are positive", () => {
  fc.assert(
    fc.property(fc.double({ min: 0.01, max: 1e12, noNaN: true }), fc.double({ min: 0.01, max: 1e12, noNaN: true }), fc.double({ min: 0.25, max: 30, noNaN: true }), (a, b, y) => {
      const r = cagr(a, b, y)!;
      // A fall of more than 99.9% a year leaves too few digits in 1 + r to compound back exactly.
      if ((b / a) ** (1 / y) > 1e-3) assert.ok(Math.abs((a * (1 + r / 100) ** y) / b - 1) < 1e-9, `${a} → ${b} over ${y}: ${r}`);
      assert.ok(r >= -100);
      assert.equal(cagr(-a, b, y), undefined);
      assert.equal(cagr(a, 0, y), undefined);
      assert.equal(cagr(a, b, 0), undefined);
    }),
    { numRuns: 800 },
  );
});
