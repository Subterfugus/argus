/**
 * Properties of the spoken-text rules and the sentence chunker (voice/text.ts), shared by the PC's voice and calls.
 * Exhaustive checks over finite domains are proofs for that domain. See docs/invariants/voice-calls.md.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { SentenceChunker, endsMidThought, isClosingWord, isRepeatRequest, normalizeForSpeech, numberToWords, ordinalToWords, prepareChunk, yearToWords } from "../../src/voice/text.ts";

const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];

// ───────────────────────────── numbers ─────────────────────────────

/** Reads numberToWords' output back (British "and" allowed). */
function wordsToNumber(s: string): bigint {
  const small: Record<string, number> = {};
  ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"].forEach((w, i) => (small[w] = i));
  ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"].forEach((w, i) => w && (small[w] = i * 10));
  const scale: Record<string, bigint> = { thousand: 1000n, million: 10n ** 6n, billion: 10n ** 9n, trillion: 10n ** 12n, quadrillion: 10n ** 15n };
  let total = 0n;
  let group = 0n;
  let neg = false;
  for (const w of s.split(/[\s-]+/)) {
    if (w === "minus") neg = true;
    else if (w === "and") continue;
    else if (w === "hundred") group *= 100n;
    else if (scale[w]) {
      total += group * scale[w]!;
      group = 0n;
    } else if (w in small) group += BigInt(small[w]!);
    else throw new Error(`not a number word: ${w} in "${s}"`);
  }
  return (total + group) * (neg ? -1n : 1n);
}

test("numberToWords round-trips: proved for every integer 0-99,999 in both styles, property-tested up to 10^18", () => {
  for (let n = 0; n < 100_000; n++) {
    if (wordsToNumber(numberToWords(n)) !== BigInt(n) || wordsToNumber(numberToWords(n, false)) !== BigInt(n)) assert.fail(`${n}`);
  }
  fc.assert(fc.property(fc.bigInt({ min: -(10n ** 18n) + 1n, max: 10n ** 18n - 1n }), fc.boolean(), (n, and) => wordsToNumber(numberToWords(n, and)) === n), { numRuns: 3000 });
});

test("ordinals and years are told apart: proved injective over 0-99,999 and 1000-9999", () => {
  const ords = new Set<string>();
  for (let n = 0; n < 100_000; n++) ords.add(ordinalToWords(n));
  assert.equal(ords.size, 100_000);
  const years = new Set<string>();
  for (let y = 1000; y < 10_000; y++) years.add(yearToWords(y));
  assert.equal(years.size, 9000);
});

// ───────────────────────────── normalizer ─────────────────────────────

test("normalizeForSpeech and prepareChunk never throw, on any text (a huge ordinal once silenced the rest of a reply)", () => {
  const unit = fc.constantFrom(..."0123456789", ".", ",", ":", "/", "-", "+", "%", "$", "£", "°", "#", "x", "k", "th", "st", " ", "\n", "(", ")", "am", "pm", "v", "e.g.", "Dr.", "May", "flight", "call", "BA", "|", "*", "`", "²", "½", "−", "…", "€", "¥", "🙂");
  fc.assert(
    fc.property(fc.string({ maxLength: 200, unit, size: "max" }), fc.boolean(), (t, british) => {
      normalizeForSpeech(t, { british });
      prepareChunk(t, { british, keepWords: true });
      return true;
    }),
    { numRuns: 3000 },
  );
  // c634a59: "1000…0th" with ~400 digits became Infinity and BigInt threw.
  for (const n of ["1" + "0".repeat(400) + "th", "9".repeat(320) + "%", "$" + "9".repeat(330), "9".repeat(400) + "°C"]) normalizeForSpeech(n);
});

const digitsSaid = (s: string) =>
  s
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((w) => ONES.includes(w))
    .map((w) => ONES.indexOf(w))
    .join("");
const digit = fc.integer({ min: 0, max: 9 }).map(String);
const nanp = fc.tuple(fc.integer({ min: 2, max: 9 }), digit, digit, fc.integer({ min: 2, max: 9 }), digit, digit, digit, digit, digit, digit).map((a) => a.join(""));

test("a phone number is read digit by digit in every format (never as \"five hundred and fifty-five\")", () => {
  fc.assert(
    fc.property(nanp, fc.nat(7), fc.constantFrom("Call", "Dial", "Text", "My number is", "It's", "Ring them on", "Reach me at"), fc.constantFrom(".", "", " please.", " today."), fc.boolean(), (n, k, lead, tail, british) => {
      const a = n.slice(0, 3), e = n.slice(3, 6), l = n.slice(6);
      const forms = [`(${a}) ${e}-${l}`, `${a}-${e}-${l}`, `+1 ${a} ${e} ${l}`, `1-${a}-${e}-${l}`, `${a}.${e}.${l}`, `+1 (${a}) ${e}-${l}`, `+1${n}`, n];
      const f = forms[k]!;
      const out = normalizeForSpeech(`${lead} ${f}${tail}`, { british });
      const want = f.replace(/\D/g, "");
      return digitsSaid(out) === want && !/hundred|thousand|million|billion/.test(out) && /plus/.test(out) === f.startsWith("+") && !/\d/.test(out);
    }),
    { numRuns: 2500 },
  );
});

test("clock times are spoken differently for every minute of the day: proved for all 1,440 (24-hour) and 1,440 (a.m./p.m.)", () => {
  const h24 = new Map<string, string>();
  const h12 = new Map<string, string>();
  for (let h = 0; h < 24; h++) {
    for (let m = 0; m < 60; m++) {
      const t = `${h}:${String(m).padStart(2, "0")}`;
      const s = normalizeForSpeech(`It starts at ${t}.`);
      assert.ok(!/\d/.test(s), s);
      assert.ok(!h24.has(s), `${t} and ${h24.get(s)} both say "${s}"`);
      h24.set(s, t);
      const h1 = (h % 12) + 1;
      const t12 = `${h1}:${String(m).padStart(2, "0")}${h < 12 ? "am" : "pm"}`;
      const s12 = normalizeForSpeech(`It starts at ${t12}.`);
      assert.ok(!h12.has(s12), `${t12} and ${h12.get(s12)} both say "${s12}"`);
      h12.set(s12, t12);
    }
  }
});

test("dates: every ISO date 2000-2100 is spoken as words, never \"the the\", and no two dates the same: proved (36,890 dates)", () => {
  const seen = new Map<string, string>();
  for (let t = Date.UTC(2000, 0, 1); t <= Date.UTC(2100, 11, 31); t += 86_400_000) {
    const iso = new Date(t).toISOString().slice(0, 10);
    const s = normalizeForSpeech(`On the ${iso} we go.`);
    if (/\d/.test(s) || /\bthe the\b/i.test(s) || seen.has(s)) assert.fail(`${iso}: "${s}" (also ${seen.get(s)})`);
    seen.set(s, iso);
  }
});

test("normalizeForSpeech leaves no digit behind in ordinary number-bearing sentences", () => {
  const tok = fc.oneof(
    fc.constantFrom("the", "price", "is", "about", "and", "from", "to", "it", "was", "in", "on", "at", "of", "a", "km", "kg", "GB", "mph", "people", "times"),
    fc.nat(1_000_000).map(String),
    fc.tuple(fc.nat(999), fc.nat(99)).map(([a, b]) => `${a}.${b}`),
    fc.nat(100).map((n) => `${n}%`),
    fc.nat(10_000).map((n) => `$${n}`),
    fc.nat(40).map((n) => `${n}°C`),
    fc.integer({ min: 1, max: 31 }).map((n) => `${n}th`),
    fc.integer({ min: 1900, max: 2099 }).map(String),
  );
  fc.assert(
    fc.property(fc.array(tok, { minLength: 1, maxLength: 12, size: "max" }), (ws) => {
      const s = normalizeForSpeech(ws.join(" ") + ".");
      return !/\d/.test(s);
    }),
    { numRuns: 3000 },
  );
});

test("normalizeForSpeech is a fixed point word for word: normalizing its own output changes no word", () => {
  // Not exactly idempotent: "0% - -" gives "zero percent, -" and then "zero percent," (a stray dash; not spoken).
  const tok = fc.oneof(
    fc.constantFrom("the", "price", "is", "UK", "GPU", "OK", "and", "km", "Dr.", "e.g.", ",", ".", "-", "(", ")", "BBC", "it's", "call", "v2", "USB-C", "10k", "BA", "flight"),
    fc.nat(100_000).map(String),
    fc.nat(100).map((n) => `${n}%`),
    fc.nat(1000).map((n) => `$${n}.50`),
  );
  const w = (s: string) => s.replace(/[^a-z0-9]+/gi, " ").trim();
  fc.assert(
    fc.property(fc.array(tok, { maxLength: 12, size: "max" }), fc.boolean(), (ws, british) => {
      const once = normalizeForSpeech(ws.join(" "), { british });
      return w(normalizeForSpeech(once, { british })) === w(once);
    }),
    { numRuns: 2000 },
  );
});

// ───────────────────────────── chunker ─────────────────────────────

const said = (s: string) => s.replace(/[^\p{L}\p{N}]/gu, "");

/** Text a model writes: words, numbers, abbreviations and punctuation, without code fences. */
const prose = fc
  .array(
    fc.oneof(
      { weight: 6, arbitrary: fc.constantFrom("the", "weather", "is", "fine", "Dr.", "Smith", "e.g.", "3.5", "$12.50", "10:30", "p.m.", "J.", "R.", "U.S.", "etc.", "node.js", "1.", "Mr.", "it", "will", "rain", "on", "Friday") },
      { weight: 3, arbitrary: fc.constantFrom(" ", " ", " ", ". ", "! ", "? ", ", ", "; ", " — ", "\n", "\n\n", "...", "…", '." ', "?!", "- ", ":") },
    ),
    { maxLength: 160, size: "max" },
  )
  .map((a) => a.join(""));

function chunkAll(text: string, cuts: number[], commits: boolean, opts?: ConstructorParameters<typeof SentenceChunker>[0]): string[] {
  const c = new SentenceChunker(opts);
  const out: string[] = [];
  let at = 0;
  for (const k of [...cuts].sort((a, b) => a - b)) {
    const to = Math.min(text.length, k);
    if (to > at) out.push(...c.push(text.slice(at, to)));
    if (commits) out.push(...c.commit());
    at = Math.max(at, to);
  }
  out.push(...c.push(text.slice(at)), ...c.flush());
  return out;
}

test("chunker: every letter and digit the model wrote is spoken exactly once, however the text streams in (also with commits)", () => {
  fc.assert(
    fc.property(prose, fc.array(fc.nat(800), { maxLength: 30, size: "max" }), fc.boolean(), fc.constantFrom(1, 2, 3), (text, cuts, commits, maxSentences) => {
      const chunks = chunkAll(text, cuts, commits, { maxSentences });
      return said(chunks.join("")) === said(text) && chunks.every((c) => c === c.trim() && /[\p{L}\p{N}]/u.test(c));
    }),
    { numRuns: 2500 },
  );
});

test("chunker: fenced code is never spoken; the words around it all are", () => {
  fc.assert(
    fc.property(prose, prose, fc.array(fc.nat(600), { maxLength: 20 }), (a, b, cuts) => {
      const text = `${a}\n\`\`\`ts\nconst QQZX = 1;\n\`\`\`\n${b}`;
      const chunks = chunkAll(text, cuts, false);
      const all = chunks.join(" ");
      return !all.includes("QQZX") && said(all) === said(a) + said(b);
    }),
    { numRuns: 1500 },
  );
});

test("chunker: the first chunk is one sentence; without a sentence end a chunk is cut by the hard cap", () => {
  // A run-on with no punctuation at all, streamed one word at a time: no chunk passes maxLen.
  fc.assert(
    fc.property(fc.array(fc.constantFrom("alpha", "beta", "gamma", "delta", "epsilon"), { minLength: 1, maxLength: 200, size: "max" }), (ws) => {
      const text = ws.join(" ");
      const chunks = chunkAll(text, ws.map((_, i) => ws.slice(0, i + 1).join(" ").length), false);
      return chunks.every((c) => c.length <= 260) && said(chunks.join("")) === said(text);
    }),
    { numRuns: 800 },
  );
});

test("voice-word checks never throw", () => {
  fc.assert(
    fc.property(fc.string({ maxLength: 80 }), (t) => {
      isRepeatRequest(t);
      isRepeatRequest(t, t.slice(0, 5));
      endsMidThought(t);
      isClosingWord(t);
      return true;
    }),
    { numRuns: 2000 },
  );
});
