/**
 * Properties of the money ledger: categories the questions can find, "My details" refusing card and bank numbers in
 * any common shape, and budget notices once per threshold per month.
 */
process.env.TZ = "America/New_York";
import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { Db } from "../../src/db.ts";
import { budgetScope } from "../../src/money/budgets.ts";
import { canonicalCategory, categoriesFor, CATEGORIES } from "../../src/money/categories.ts";
import { refusedValue } from "../../src/money/profile.ts";
import { MoneyService } from "../../src/money/service.ts";
import { createLogger } from "../../src/util/log.ts";
import { tempDir } from "../tmp-dirs.ts";

const WORDS = ["food", "eating out", "restaurants", "coffee", "car", "gas", "bills", "rent", "home", "subs", "streaming", "groceries", "dining", "travel", "pets", "kids stuff", "Gifts & donations", "health", "t", "fee", "other", "Rent & housing", "takeaway", "meals"];
const spaced = fc.tuple(fc.constantFrom(...WORDS), fc.constantFrom(" ", "  ", "\t", " \n "), fc.boolean()).map(([w, sp, up]) => {
  const s = w.replace(/ /g, sp);
  return up ? s.toUpperCase() : s;
});
const wordArb = fc.oneof(spaced, fc.string({ minLength: 1, maxLength: 50 }).filter((s) => s.trim().length > 0));

test("a category given in chat is stored under a name the spending question for the same word counts (b9d45c2)", () => {
  fc.assert(
    fc.property(wordArb, fc.constantFrom("lunch at a bistro", "milk and eggs", "uber ride", "", "netflix"), (word, hint) => {
      const stored = canonicalCategory(word, hint, "purchase");
      assert.ok(categoriesFor(word).includes(stored), `"${word}" stored as ${stored}, asked as ${JSON.stringify(categoriesFor(word))}`);
      // Stable: storing what was stored changes nothing.
      assert.equal(canonicalCategory(stored, hint, "purchase"), stored);
    }),
    { numRuns: 1500 },
  );
});

test("a budget covers what the spending question covers, never income or transfers, and its key is its name", () => {
  fc.assert(
    fc.property(wordArb, (word) => {
      let s;
      try {
        s = budgetScope(word);
      } catch {
        return;
      }
      assert.ok(!s.categories.includes("Income") && !s.categories.includes("Transfers"));
      assert.equal(s.key, s.name.toLowerCase());
      for (const c of s.categories) assert.ok(categoriesFor(word).includes(c));
      if (s.categories.every((c) => (CATEGORIES as readonly string[]).includes(c)) && s.categories.length === 1) assert.equal(s.name, s.categories[0]);
    }),
    { numRuns: 800 },
  );
});

// ───────────── "My details" refusals ─────────────

const luhnCheck = (body: string) => {
  let sum = 0;
  for (let i = 0; i < body.length; i++) {
    let n = Number(body[body.length - 1 - i]);
    if (i % 2 === 0) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
  }
  return String((10 - (sum % 10)) % 10);
};
const card = fc.integer({ min: 13, max: 19 }).chain((len) => fc.array(fc.integer({ min: 0, max: 9 }), { minLength: len - 1, maxLength: len - 1 }).map((d) => d.join("") + luhnCheck(d.join(""))));
const grouped = (n: string, sep: string) => n.match(/.{1,4}/g)!.join(sep);

test("any card number (13–19 digits, Luhn) is refused: plain, grouped by spaces or dashes, with a CVV or expiry after it", () => {
  fc.assert(
    fc.property(card, fc.constantFrom("", " ", "-"), fc.constantFrom("", "Card: ", "my visa is "), fc.constantFrom("", " 123", " 12/27", " exp 1227", " 0427", ", thanks"), (n, sep, before, after) => {
      const v = `${before}${sep ? grouped(n, sep) : n}${after}`;
      assert.ok(refusedValue(v), v);
    }),
    { numRuns: 2000 },
  );
});

const IBAN_LENGTH: Record<string, number> = { NO: 15, BE: 16, DK: 18, NL: 18, MK: 19, AT: 20, CH: 21, DE: 22, GB: 22, IE: 22, ES: 24, PT: 25, IS: 26, FR: 27, IT: 27, PL: 28, BR: 29, MU: 30, MT: 31, LC: 32 };
const mod97 = (s: string) => [...s].reduce((r, c) => {
  const v = /\d/.test(c) ? c : String(c.charCodeAt(0) - 55);
  for (const x of v) r = (r * 10 + Number(x)) % 97;
  return r;
}, 0);
const iban = fc.constantFrom(...Object.keys(IBAN_LENGTH)).chain((cc) =>
  fc.array(fc.constantFrom(..."0123456789012345678901234567890123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"), { minLength: IBAN_LENGTH[cc]! - 4, maxLength: IBAN_LENGTH[cc]! - 4 }).map((b) => {
    const bban = b.join("");
    const check = String(98 - mod97(`${bban}${cc}00`)).padStart(2, "0");
    return `${cc}${check}${bban}`;
  }),
);

test("any valid IBAN is refused, compact or in groups of four, in any case, with text around it (compact ones and Norway's 15 slipped through)", () => {
  fc.assert(
    fc.property(iban, fc.boolean(), fc.boolean(), fc.constantFrom("", "IBAN: ", "pay into "), fc.constantFrom("", " please", ".", " (savings)"), (n, groupedForm, lower, before, after) => {
      const body = groupedForm ? grouped(n, " ") : n;
      const v = `${before}${lower ? body.toLowerCase() : body}${after}`;
      assert.ok(refusedValue(v), v);
    }),
    { numRuns: 2000 },
  );
});

test("a dashed SSN is refused anywhere in the text", () => {
  fc.assert(fc.property(fc.integer({ min: 0, max: 999 }), fc.integer({ min: 0, max: 99 }), fc.integer({ min: 0, max: 9999 }), fc.string({ maxLength: 10 }), (a, b, c, pre) => {
    const v = `${pre} ${String(a).padStart(3, "0")}-${String(b).padStart(2, "0")}-${String(c).padStart(4, "0")} `;
    assert.ok(refusedValue(v), v);
  }));
});

// ───────────── budget notices ─────────────

test("budget notices: at most one per threshold per budget per month, only when the threshold is reached, and no 80% after the 100% one", () => {
  const L = (d: number, h: number) => new Date(2026, 10, d, h).getTime();
  fc.assert(
    fc.property(fc.array(fc.tuple(fc.oneof(fc.integer({ min: -150, max: 250 }), fc.constantFrom(-60, 320)), fc.integer({ min: 1, max: 29 })), { minLength: 1, maxLength: 20 }), (moves) => {
      let now = L(1, 10);
      const svc = new MoneyService({ db: new Db(":memory:"), log: createLogger("t"), now: () => now, documentsDir: tempDir("jarvis-props-money-") });
      svc.setBudget("dining", 300);
      const given: string[] = [];
      let day = 1;
      let i = 0;
      for (const [amount, d] of moves) {
        if (amount === 0) continue;
        day = Math.max(day, d);
        now = L(day, 10);
        svc.addManual({ amount, merchant: `Example Bistro ${i++}`, category: "Dining", at: now });
        const spent = svc.budgets().find((b) => b.name === "Dining")!.spent;
        for (const n of svc.due(now).filter((x) => x.key.startsWith("money:budget:"))) {
          const level = Number(n.key.split(":").pop());
          assert.ok(spent >= (level === 100 ? 300 : 240), `${n.key} at ${spent}`);
          assert.ok(!given.includes(n.key), `${n.key} twice`);
          if (level === 80) assert.ok(!given.some((k) => k.endsWith(":100")), "80% after 100%");
          given.push(n.key);
          svc.markTold(n.key, now);
        }
      }
    }),
    { numRuns: 60 },
  );
});
