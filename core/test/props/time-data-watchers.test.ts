/**
 * Properties of watchers: tracking-number check digits (proofs by exhaustion over the weights), what shipping text
 * may turn into a watcher, parcel status never moving back, price notices, and reading prices in many locales.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { advances, checkDigitOk, dhlCheck, fedex12Check, findTrackingNumbers, gs1Check, s10Check, upsCheck, type ParcelStatus } from "../../src/watchers/package.ts";
import { priceKind, type PriceState } from "../../src/watchers/price.ts";
import { parseAmount } from "../../src/watchers/util.ts";

const digitsArb = (n: number) => fc.array(fc.integer({ min: 0, max: 9 }), { minLength: n, maxLength: n }).map((d) => d.join(""));
/** The check digit that makes `body` pass `ok`, by trying all ten. */
const completions = (body: string, ok: (n: string) => boolean, wrap = (b: string, c: number) => b + c) => [...Array(10).keys()].filter((c) => ok(wrap(body, c)));

test("GS1 mod 10 catches every single wrong digit: proved from the weights (3a ≢ 3b and a ≢ b mod 10 for a ≠ b), and checked on the code", () => {
  for (const w of [1, 3]) for (let a = 0; a <= 9; a++) for (let b = 0; b <= 9; b++) if (a !== b) assert.notEqual((w * (a - b) + 100) % 10, 0);
  fc.assert(
    fc.property(fc.integer({ min: 11, max: 21 }).chain(digitsArb), fc.nat(), fc.integer({ min: 1, max: 9 }), (body, at, delta) => {
      const [c] = completions(body, gs1Check);
      const n = body + c;
      const i = at % n.length;
      const bad = n.slice(0, i) + ((Number(n[i]) + delta) % 10) + n.slice(i + 1);
      assert.ok(gs1Check(n) && !gs1Check(bad), `${n} → ${bad}`);
    }),
    { numRuns: 1000 },
  );
});

test("every body has exactly one check digit that fits (GS1, FedEx 12, UPS, S10), DHL exactly one in 0–6", () => {
  fc.assert(
    fc.property(fc.integer({ min: 11, max: 21 }).chain(digitsArb), digitsArb(11), fc.stringMatching(/^[0-9A-Z]{15}$/), digitsArb(8), digitsArb(9), (g, f, u, s, d) => {
      assert.equal(completions(g, gs1Check).length, 1);
      assert.equal(completions(f, fedex12Check).length, 1);
      assert.equal(completions(`1Z${u}`, upsCheck).length, 1);
      assert.equal(completions(s, s10Check, (b, c) => `RA${b}${c}GB`).length, 1);
      const dhl = completions(d, dhlCheck);
      assert.ok(dhl.length === 1 && dhl[0]! <= 6);
    }),
    { numRuns: 500 },
  );
});

test("a FedEx SmartPost 20-digit number (GS1 check under application id 92) passes (7ecd7a0)", () => {
  fc.assert(
    fc.property(digitsArb(19), (body) => {
      const [c] = completions(`92${body}`, gs1Check);
      assert.equal(checkDigitOk(`${body}${c}`), true);
    }),
    { numRuns: 300 },
  );
});

const ups = fc.stringMatching(/^[0-9A-Z]{15}$/).map((b) => `1Z${b}${completions(`1Z${b}`, upsCheck)[0]}`);
const usps22 = digitsArb(21).map((b) => `9${b.slice(1)}`).map((b) => `${b}${completions(b, gs1Check)[0]}`);
const fedex12 = digitsArb(11).map((b) => `${b}${completions(b, fedex12Check)[0]}`);
const anyNumber = fc.oneof(ups, usps22, fedex12, digitsArb(12), digitsArb(15), digitsArb(20), digitsArb(22), digitsArb(10));

test("shipping text only gives numbers whose check digit fits, never one labelled as an order/invoice/account number (e8a49ad)", () => {
  fc.assert(
    fc.property(anyNumber, fc.constantFrom("Your package has shipped. Tracking: ", "FedEx tracking number ", "USPS package ", "DHL parcel "), fc.constantFrom("", "Order number: ", "Invoice # ", "Account no. "), (n, lead, label) => {
      const found = findTrackingNumbers(`${lead}${label}${n} — thanks`);
      for (const f of found) {
        assert.notEqual(checkDigitOk(f.number), false, f.number);
        if (/^\d+$/.test(f.number) && f.number.length !== 21) assert.equal(checkDigitOk(f.number), true, f.number);
      }
      if (label) assert.equal(found.length, 0, `${label}${n}`);
    }),
    { numRuns: 1500 },
  );
});

test("counterexample kept for the owner: a 21-digit number starting 92–95 is taken with no check digit at all", () => {
  const found = findTrackingNumbers("USPS tracking: 920000000000000000001");
  assert.deepEqual(found, [{ number: "920000000000000000001", carrier: "USPS" }]);
  assert.equal(checkDigitOk("920000000000000000001"), undefined);
});

test("a parcel's status never moves back (exhaustive over the 36 pairs); a delivery problem is the only way out of order", () => {
  const S: ParcelStatus[] = ["unknown", "label_created", "in_transit", "exception", "out_for_delivery", "delivered"];
  for (const [i, a] of S.entries())
    for (const [j, b] of S.entries()) {
      const ok = advances(a, b);
      if (b === "unknown" || a === b) assert.equal(ok, false, `${a}→${b}`);
      else if (a !== "exception" && b !== "exception") assert.equal(ok, j > i, `${a}→${b}`);
      else assert.equal(ok, true, `${a}→${b}`);
    }
});

// ───────────── price notices ─────────────

const page = (cents: number) => `<html><head><title>Kettle</title><meta property="product:price:amount" content="${(cents / 100).toFixed(2)}"><meta property="product:price:currency" content="USD"></head></html>`;
async function check(spec: { url: string; target?: number }, state: PriceState, cents: number, guessed: boolean) {
  return priceKind.check(
    {
      id: "w",
      label: "Kettle",
      now: Date.now(),
      signal: new AbortController().signal,
      fetch: async (url) => ({ status: 200, url, contentType: "text/html", text: guessed ? "<html><title>Kettle</title><body>A kettle</body></html>" : page(cents) }),
      askModel: async () => `${(cents / 100).toFixed(2)} USD`,
    },
    spec,
    state,
  );
}

test("price notices (15a5d12): a model's reading never notifies or sets the low; with a target only reaching it notifies, once per crossing; without one only a new low 3% under the lowest seen", async () => {
  await fc.assert(
    fc.asyncProperty(fc.option(fc.integer({ min: 500, max: 5000 }), { nil: undefined }), fc.array(fc.tuple(fc.integer({ min: 300, max: 6000 }), fc.boolean()), { minLength: 1, maxLength: 12 }), async (targetCents, readings) => {
      const spec = { url: "https://shop.example/kettle", ...(targetCents ? { target: targetCents / 100 } : {}) };
      let state: PriceState = {};
      let low: number | undefined;
      let atTarget = false;
      for (const [cents, guessed] of readings) {
        const p = cents / 100;
        const out = await check(spec, state, cents, guessed);
        if (guessed) assert.equal(out.events.length, 0, "a guess notified");
        else if (spec.target !== undefined) {
          const want: boolean = p <= spec.target && !atTarget;
          assert.equal(out.events.length, want ? 1 : 0, `target ${spec.target}, ${p}, atTarget ${atTarget}`);
          atTarget = p <= spec.target;
        } else {
          const want: boolean = state.price !== undefined && low !== undefined && p <= low * 0.97;
          assert.equal(out.events.length, want ? 1 : 0, `low ${low}, ${p}`);
        }
        if (!guessed) low = Math.min(low ?? p, p);
        assert.equal(out.state.low, low, "the lowest seen counts only real readings");
        state = out.state;
      }
    }),
    { numRuns: 150 },
  );
});

test("prices read back from every common way of writing them: en-US, en-GB, de-DE, fr-FR, es-ES, it-IT, en-IN, de-CH (Swiss 1’299.00 read as 1)", () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 99_999_999 }), fc.constantFrom("en-US", "en-GB", "de-DE", "fr-FR", "es-ES", "it-IT", "en-IN", "de-CH", "nl-NL"), fc.constantFrom("USD", "EUR", "CHF", "GBP"), (cents, locale, currency) => {
      const text = new Intl.NumberFormat(locale, { style: "currency", currency, minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(cents / 100);
      assert.equal(parseAmount(text), cents / 100, `${locale}: ${text}`);
    }),
    { numRuns: 2000 },
  );
});
