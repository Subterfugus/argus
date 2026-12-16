/**
 * Properties of always-on listening's filter (voice/alwayson.ts) and its port on the phone
 * (android/.../assistant/AlwaysOn.kt). See docs/invariants/voice-calls.md.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { init } from "z3-solver";
import { alwaysOnCommand, alwaysOnVerdict, plainWords, QUIET_FLOOR_DB, QUIET_MARGIN_DB, speechLevelDb, tooQuiet, type AlwaysOnContext } from "../../src/voice/alwayson.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const TABLE = path.join(here, "../../../android/app/src/test/resources/alwayson-agreement.tsv");

test("the phone's agreement table still holds the desktop's verdicts (the Kotlin side checks the same table)", () => {
  const rows = fs.readFileSync(TABLE, "utf8").split("\n").filter((l) => l && !l.startsWith("#")).map((l) => l.split("\t"));
  let n = 0;
  for (const r of rows) {
    if (r[0] === "V") {
      const f = r[3]!;
      const v = alwaysOnVerdict(r[5]!, { named: f[0] === "1", allowLone: f[1] === "1", replying: f[2] === "1", recent: f[3] === "1", topic: r[4] ? r[4].split(" | ") : [] });
      assert.equal(`${v.take ? 1 : 0}/${v.why}`, `${r[1]}/${r[2]}`, `"${r[5]}" ${f} (if the desktop's rules changed on purpose, change AlwaysOn.kt the same way and regenerate the table)`);
    } else assert.equal(alwaysOnCommand(r[3]!, r[2]) ?? "-", r[1], `"${r[3]}" (${r[2]})`);
    n++;
  }
  assert.ok(n > 2000, `${n} rows`);
});

const WORD = fc.constantFrom(
  "what's", "turn", "off", "the", "lights", "remind", "me", "timer", "weather", "and", "that", "was", "him", "thanks", "okay", "stop", "never", "mind",
  "next", "yes", "um", "yeah", "keep", "listening", "go", "to", "sleep", "say", "again", "jarvis", "please", "so", "need", "dentist", "invoice", "music",
);
const utterance = fc.array(WORD, { minLength: 0, maxLength: 8 }).chain((ws) => fc.constantFrom("", ".", "?", "!").map((p) => ws.join(" ") + p));
const ctx: fc.Arbitrary<AlwaysOnContext> = fc.record({
  named: fc.boolean(),
  allowLone: fc.boolean(),
  replying: fc.boolean(),
  recent: fc.boolean(),
  topic: fc.array(fc.constantFrom("the dentist on friday", "music in the kitchen", "the invoice for Sam"), { maxLength: 2 }),
});

test("always-on: more context never drops what less context took (monotone in every flag and the topic)", () => {
  fc.assert(
    fc.property(utterance, ctx, ctx, (t, a, b) => {
      const more: AlwaysOnContext = { named: a.named || b.named, allowLone: a.allowLone || b.allowLone, replying: a.replying || b.replying, recent: a.recent || b.recent, topic: [...a.topic, ...b.topic] };
      return !alwaysOnVerdict(t, a).take || alwaysOnVerdict(t, more).take;
    }),
    { numRuns: 4000 },
  );
});

test("always-on: noise, fillers and a lone word are never taken without the name or something waiting on them", () => {
  fc.assert(
    fc.property(fc.array(fc.constantFrom("um", "uh", "er", "hmm", "mm", "yeah", "the", "a", "oh", "ok", "so"), { minLength: 1, maxLength: 6 }), fc.constantFrom("", ".", "!"), (ws, p) => {
      const t = ws.join(" ") + p;
      return !alwaysOnVerdict(t, { named: false, allowLone: false, replying: false, recent: true, topic: [] }).take;
    }),
    { numRuns: 1000 },
  );
});

const ON = ["keep listening", "stay on", "stay awake", "always on mode", "listen all the time", "start listening", "don't stop listening", "turn on always on listening"];
const OFF = ["stop listening", "go to sleep", "you can stop listening", "turn off always on", "that's enough listening", "sleep"];
const FILLER = fc.constantFrom("hey", "okay", "please", "now", "just", "jarvis", "Argus,", "thanks", "so", "alright");

test("always-on: a mode command is the whole utterance, give or take fillers and the name; one more real word makes it a request", () => {
  fc.assert(
    fc.property(fc.constantFrom(...ON.map((p) => [p, "on"] as const), ...OFF.map((p) => [p, "off"] as const)), fc.array(FILLER, { maxLength: 3 }), fc.array(FILLER, { maxLength: 3 }), fc.constantFrom("", ".", "!", "?"), fc.constantFrom("doorbell", "music", "kitchen", "radio", "baby"), ([cmd, want], pre, post, p, noun) => {
      const t = `${pre.join(" ")} ${cmd} ${post.join(" ")}${p}`.trim();
      return alwaysOnCommand(t) === want && alwaysOnCommand(`${t} for the ${noun}`) === null && alwaysOnCommand(`${cmd} to the ${noun}`) === null;
    }),
    { numRuns: 1500 },
  );
});

test("always-on: plainWords keeps every letter-bearing word, by code point (the phone missed letters outside the BMP)", () => {
  fc.assert(
    fc.property(fc.array(fc.constantFrom("abc", "𝒜", "é", "İ", "42", "x1", "'", "’", "-", " ", " ", "?"), { maxLength: 12 }), (parts) => {
      const t = parts.join("");
      const ws = plainWords(t);
      return ws.every((w) => /\p{L}/u.test(w) && !/\s/.test(w) && w === w.toLowerCase());
    }),
    { numRuns: 1500 },
  );
});

// ───────────────────────────── loudness ─────────────────────────────

/** tooQuiet's condition, as written in alwayson.ts; the property below ties this transcription to the code. */
const quietRule = (l: number, median: number, n: number) => l < QUIET_FLOOR_DB || (n >= 5 && l < median - QUIET_MARGIN_DB);
const median = (u: number[]) => [...u].sort((a, b) => a - b)[Math.floor(u.length / 2)]!;

test("loudness: tooQuiet is the floor-or-margin rule, and louder never makes speech too quiet (proved with z3)", async () => {
  fc.assert(
    fc.property(fc.double({ min: -130, max: 10, noNaN: true }), fc.array(fc.double({ min: -90, max: 0, noNaN: true }), { maxLength: 25 }), (l, u) => tooQuiet(l, u) === quietRule(l, u.length ? median(u) : 0, u.length)),
    { numRuns: 3000 },
  );
  const { Context, em } = await init();
  try {
    const Z3 = Context("main");
    const [l1, l2, m] = [Z3.Real.const("l1"), Z3.Real.const("l2"), Z3.Real.const("m")];
    const n = Z3.Int.const("n");
    const quiet = (l: typeof l1) => Z3.Or(l.lt(QUIET_FLOOR_DB), Z3.And(n.ge(5), l.lt(m.sub(QUIET_MARGIN_DB))));
    const s = new Z3.Solver();
    // A counterexample would be a quieter level that passes and a louder one (same history) that doesn't.
    s.add(l1.le(l2), Z3.Not(quiet(l1)), quiet(l2));
    assert.equal(await s.check(), "unsat");
  } finally {
    em.PThread.terminateAllThreads();
  }
});

test("loudness: speechLevelDb is at most 0 dBFS for samples in [-1, 1], at least -120, and scaling by k adds 20·log10 k", () => {
  fc.assert(
    fc.property(fc.array(fc.float({ min: -1, max: 1, noNaN: true }), { minLength: 0, maxLength: 4000 }), fc.double({ min: 0.05, max: 1, noNaN: true }), (xs, k) => {
      const a = Float32Array.from(xs);
      const db = speechLevelDb(a);
      if (!(db <= 1e-6 && db >= -120.0001)) return false;
      if (db < -100) return true; // near silence, the 1e-12 floor dominates
      const scaled = speechLevelDb(a.map((x) => x * k));
      return Math.abs(scaled - (db + 20 * Math.log10(k))) < 0.01;
    }),
    { numRuns: 400 },
  );
});
