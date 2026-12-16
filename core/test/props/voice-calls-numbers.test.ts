/**
 * Properties of how a ringing call's caller is matched to Your number (calls/gvweb/page.ts), and of the texting
 * conversation check that uses the same parser. See docs/invariants/voice-calls.md.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { labelMatchesNumber, numbersIn, plainNumber, ringIsFrom, ringNames, shapeOf } from "../../src/calls/gvweb/page.ts";

const digit = fc.integer({ min: 0, max: 9 }).map(String);
/** A North American number as 10 digits (area code and exchange start 2-9). */
const nanp = fc
  .tuple(fc.integer({ min: 2, max: 9 }), digit, digit, fc.integer({ min: 2, max: 9 }), digit, digit, digit, digit, digit, digit)
  .map((a) => a.join(""));

/** Direction marks Google Voice wraps a number in (LRE, PDF, LRM, LRI, PDI, RLM) and none. */
const MARKS = ["", "‪", "‬", "‎", "⁦", "⁩", "‏"];

/** Every way a page (or a person typing Your number into Settings) writes the same North American number. */
function forms(n: string): string[] {
  const a = n.slice(0, 3), e = n.slice(3, 6), l = n.slice(6);
  const spaced = [...n].join(" ");
  return [
    `(${a}) ${e}-${l}`, `${a}-${e}-${l}`, `+1 ${a}-${e}-${l}`, `+1 (${a}) ${e}-${l}`, `${a}.${e}.${l}`, `${a} ${e} ${l}`,
    `+1${n}`, `1${n}`, n, spaced, `1 ${spaced}`, `+1 ${spaced}`, `+ 1 ${spaced}`, `1 (${a}) ${e}-${l}`, `+1 ${a} ${e} ${l}`, `1-${a}-${e}-${l}`,
  ];
}
const FORMS = forms("2002000000").length;

/** Panel words without digits, as the ringing panel shows them around the number. */
const words = fc
  .array(fc.constantFrom("Incoming call", "Answer", "Decline", "from", "Mobile", "Casey", "Calls: unread", "Voice", "Call", "Mute", "Keypad", "·", ".", ":", "(mobile)"), { maxLength: 6 })
  .map((a) => a.join(" "));
const mark = fc.constantFrom(...MARKS);
const sep = fc.constantFrom("\n", " \n", "  \n ", "\n\n");

test("caller matching: Your number is recognised however the panel and Settings write it (each piece on its own line)", () => {
  // Counterexample found here (fixed in page.ts): "+1 200 200 0000" with "(200) 200-0000" on the next line read as a
  // second number "12002000000200" (the + shape ran across the line break), so the owner's own call wasn't picked up.
  fc.assert(
    fc.property(nanp, fc.nat(FORMS - 1), fc.nat(FORMS - 1), fc.nat(FORMS - 1), mark, mark, words, words, sep, fc.boolean(), (n, k1, k2, k3, m1, m2, pre, post, s, label) => {
      const f = forms(n);
      const text = `${pre} ${m1}${f[k1]}${m2} ${post}${s}${m1}${f[k2]}${m2}${label ? `${s}Missed call from ${[...n].join(" ")}.` : ""}`;
      return ringIsFrom(text, f[k3]!) && ringNames(text, f[k3]!) && numbersIn(text).length === 1;
    }),
    { numRuns: 4000 },
  );
});

test("caller matching: any other number, two numbers, or none is never Your number", () => {
  fc.assert(
    fc.property(nanp, nanp, fc.nat(FORMS - 1), fc.nat(FORMS - 1), mark, words, words, (mine, other, k1, k2, m, pre, post) => {
      fc.pre(mine !== other);
      const fo = forms(other)[k1]!;
      const fm = forms(mine)[k2]!;
      return (
        !ringIsFrom(`${pre} ${m}${fo} ${post}`, fm) && // someone else
        !ringIsFrom(`${pre} ${fm}\n${fo} ${post}`, fm) && // two numbers on the panel
        !ringIsFrom(`${pre} ${post}`, fm) && // withheld, or a contact shown by name only
        ringNames(`${pre} ${fm}\n${fo} ${post}`, fm) // …though it is among the numbers named (the busy-ring check)
      );
    }),
    { numRuns: 3000 },
  );
});

test("caller matching: a number that differs from Your number in one digit is refused in every format", () => {
  fc.assert(
    fc.property(nanp, fc.nat(9), fc.integer({ min: 1, max: 9 }), fc.nat(FORMS - 1), fc.nat(FORMS - 1), (mine, at, bump, k1, k2) => {
      const d = [...mine];
      d[at] = String((Number(d[at]) + bump) % 10);
      const other = d.join("");
      fc.pre(/^[2-9]\d\d[2-9]/.test(other));
      return !ringIsFrom(`Incoming call\n${forms(other)[k1]}`, forms(mine)[k2]!);
    }),
    { numRuns: 3000 },
  );
});

test("caller matching: a short or empty Your number never matches anything", () => {
  fc.assert(
    fc.property(fc.string({ maxLength: 60 }), fc.stringMatching(/^[\d \-+()]{0,12}$/), (text, n) => {
      fc.pre(n.replace(/\D/g, "").length < 10);
      return !ringIsFrom(text, n) && !ringNames(text, n);
    }),
    { numRuns: 2000 },
  );
});

test("plainNumber is idempotent and only ever drops a leading 1 from 11 digits; numbersIn gives 10-15 digit strings", () => {
  fc.assert(
    fc.property(fc.string({ maxLength: 40 }), fc.stringMatching(/^[\d \-+().]{0,30}$/), (a, b) => {
      for (const s of [a, b]) {
        const p = plainNumber(s);
        const d = s.replace(/\D/g, "");
        if (plainNumber(p) !== p) return false;
        if (!(p === d || (d.length === 11 && d[0] === "1" && p === d.slice(1)))) return false;
        for (const x of numbersIn(s)) if (!/^\d{10,15}$/.test(x)) return false;
      }
      return true;
    }),
    { numRuns: 3000 },
  );
});

test("shapeOf never lets a digit into the log, and keeps at most 240 characters", () => {
  fc.assert(
    fc.property(fc.string({ maxLength: 400, unit: fc.constantFrom(..."0123456789 abc()+-\n‪٣") }), (t) => {
      const s = shapeOf(t);
      return !/[0-9]/.test(s) && s.length <= 240;
    }),
    { numRuns: 2000 },
  );
});

test("labelMatchesNumber: a Call button naming exactly the number (with or without the leading 1), nothing else", () => {
  fc.assert(
    fc.property(nanp, nanp, fc.nat(FORMS - 1), (n, other, k) => {
      const plus = `+1${n}`;
      const ok = labelMatchesNumber(`Call ${forms(n)[k]}`, plus);
      const wrong = n !== other && labelMatchesNumber(`Call ${forms(other)[k]}`, plus);
      return ok && !wrong;
    }),
    { numRuns: 2000 },
  );
});

test("caller matching, left for the owner: extra digits on the same line as a number change the verdict", () => {
  // Counterexamples kept as documentation (docs/invariants/voice-calls.md), not fixed: tightening either one could
  // make Argus refuse the owner's own ring if Google Voice ever writes a time beside the number.
  // 1. A trailing "-0" after Your number is ignored (the match stops at the 10th digit): accepted.
  assert.equal(ringIsFrom("(415) 555-2100-0", "+14155552100"), true);
  // 2. A 16-digit +number (not a real E.164 number) holding Your number at its end: the long run is dropped and the
  //    10 digits inside it are read as Your number.
  assert.equal(ringIsFrom("Incoming call +44 1234 415 555 2100", "+14155552100"), true);
  // 3. A +number followed on its line by other digits (a timer) is read as one longer number: refused.
  assert.equal(ringIsFrom("+1 415-555-2100 0:05", "+14155552100"), false);
});
