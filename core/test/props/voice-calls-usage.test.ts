/**
 * The Google voice's monthly character count (voice/google.ts), as a state machine checked against a model: each
 * sentence is counted once, only when Google may have received it, nothing is sent at or past the cap, and the count
 * on disk is the count in memory. Google is a stand-in; the clock is simulated (429/500 back-offs wait on timers).
 * See docs/invariants/voice-calls.md.
 */
import "../virtual-time.ts";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import fc from "fast-check";
import { GoogleTts, MONTHLY_CAP, billingMonth, FREE_CHARS } from "../../src/voice/google.ts";
import { wavFromInt16 } from "../../src/voice/audio.ts";
import type { Logger } from "../../src/util/log.ts";
import { tempDir } from "../tmp-dirs.ts";

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => quiet };
const KEY = "AIzaSyTESTtestTESTtestTESTtest1234";
const WAV = wavFromInt16(new Int16Array(240), 24000).toString("base64");

type Outcome = "ok" | "bad-audio" | "400" | "429" | "500" | "connect" | "timeout" | "drop";
const connectError = () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("getaddrinfo ENOTFOUND x"), { code: "ENOTFOUND" }) });
const timeoutError = () => Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
const dropError = () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });

function answer(o: Outcome): Response {
  switch (o) {
    case "ok":
      return new Response(JSON.stringify({ audioContent: WAV }), { status: 200 });
    case "bad-audio":
      return new Response(JSON.stringify({ audioContent: "AAAA" }), { status: 200 });
    case "400":
      return new Response(JSON.stringify({ error: { message: "Invalid input" } }), { status: 400 });
    case "429":
      return new Response(JSON.stringify({ error: { message: "Quota exceeded" } }), { status: 429 });
    case "500":
      return new Response(JSON.stringify({ error: { message: "Internal" } }), { status: 500 });
    case "connect":
      throw connectError();
    case "timeout":
      throw timeoutError();
    case "drop":
      throw dropError();
  }
}

/** What Google is sent, and what the count must be, by the rules in google.ts request(). */
function model(start: number, sentences: { text: string; outcomes: Outcome[] }[]) {
  let chars = start;
  let held = false;
  let fetches = 0;
  const cached = new Set<string>();
  const results: boolean[] = [];
  for (const s of sentences) {
    if (cached.has(s.text)) {
      results.push(true);
      continue;
    }
    if (chars >= MONTHLY_CAP || held) {
      results.push(false);
      continue;
    }
    const q = [...s.outcomes];
    let counted = false;
    const count = () => {
      if (!counted) chars += s.text.length;
      counted = true;
    };
    let ok = false;
    for (let attempt = 0; ; attempt++) {
      const o = q.shift() ?? "ok";
      fetches++;
      if (o === "ok") {
        count();
        ok = true;
        cached.add(s.text);
        break;
      }
      if (o === "bad-audio" || o === "drop") {
        count();
        break;
      }
      if (o === "400") break;
      if (o === "429" || o === "500") {
        if (attempt < 2) continue;
        break;
      }
      if (o === "connect") {
        if (attempt < 1) continue;
        held = true;
        break;
      }
      if (o === "timeout") {
        count();
        held = true;
        break;
      }
    }
    results.push(ok);
  }
  return { chars, fetches, results };
}

const outcome = fc.constantFrom<Outcome>("ok", "ok", "ok", "bad-audio", "400", "429", "500", "connect", "timeout", "drop");
const sentence = fc.record({
  text: fc.oneof(fc.constantFrom("Hello.", "Good evening."), fc.string({ minLength: 1, maxLength: 300 }).filter((t) => !!t.trim())),
  outcomes: fc.array(outcome, { maxLength: 4 }),
});

test("google usage: each sentence counted once, only when Google may have it; nothing sent at the cap; disk = memory", async () => {
  await fc.assert(
    fc.asyncProperty(fc.oneof(fc.constant(0), fc.integer({ min: MONTHLY_CAP - 1500, max: MONTHLY_CAP + 10 })), fc.array(sentence, { minLength: 1, maxLength: 6 }), async (start, sentences) => {
      const dir = tempDir("jarvis-gusage-");
      fs.mkdirSync(path.join(dir, "voice"), { recursive: true });
      if (start) fs.writeFileSync(path.join(dir, "voice", "google-usage.json"), JSON.stringify({ month: billingMonth(), chars: start, warned: [80, 95] }));
      const tts = new GoogleTts(quiet, dir);
      tts.setKey(KEY);
      let fetches = 0;
      let current: Outcome[] = [];
      tts.fetchImpl = (async () => {
        fetches++;
        return answer(current.shift() ?? "ok");
      }) as typeof fetch;
      const got: boolean[] = [];
      for (const s of sentences) {
        current = [...s.outcomes];
        got.push(await tts.synth(s.text, "am_charon", 1, () => false).then(() => true, () => false));
      }
      const want = model(start, sentences);
      const onDisk = new GoogleTts(quiet, dir).status().chars;
      const maxLen = Math.max(...sentences.map((s) => s.text.length));
      return (
        tts.status().chars === want.chars &&
        fetches === want.fetches &&
        JSON.stringify(got) === JSON.stringify(want.results) &&
        (want.chars === start || onDisk === want.chars) &&
        // Serially, the count passes the cap by less than one sentence, far inside the free allowance.
        (start >= MONTHLY_CAP || want.chars < MONTHLY_CAP + maxLen) &&
        want.chars < FREE_CHARS
      );
    }),
    { numRuns: 120 },
  );
});

/** A usage file as a torn write, a power cut or an older Argus may leave it. */
const usageText = fc.oneof(
  fc.string({ maxLength: 80 }),
  fc
    .record({
      month: fc.oneof(fc.constant(billingMonth()), fc.constant("2001-01"), fc.nat()),
      chars: fc.oneof(fc.integer({ min: -5, max: MONTHLY_CAP + 5 }), fc.constant("12")),
      warned: fc.constant([]),
    })
    .map((u) => JSON.stringify(u)),
  fc.constant(`{"month":"${billingMonth()}","chars":12`),
);

test("google usage: a usage file that can't be read never lets a sentence out (the month counts as used up)", async () => {
  await fc.assert(
    fc.asyncProperty(usageText, fc.option(usageText, { nil: undefined }), async (main, bak) => {
      const dir = tempDir("jarvis-gusage-");
      const v = path.join(dir, "voice");
      fs.mkdirSync(v, { recursive: true });
      fs.writeFileSync(path.join(v, "google-usage.json"), main);
      if (bak !== undefined) fs.writeFileSync(path.join(v, "google-usage.json.bak"), bak);
      const tts = new GoogleTts(quiet, dir);
      tts.setKey(KEY);
      let fetches = 0;
      tts.fetchImpl = (async () => {
        fetches++;
        return answer("ok");
      }) as typeof fetch;
      const readable = [main, bak].some((t) => {
        try {
          const u = JSON.parse(t ?? "");
          return typeof u?.month === "string" && typeof u?.chars === "number" && u.chars >= 0;
        } catch {
          return false;
        }
      });
      const spoke = await tts.synth("Hello there.", "am_charon", 1, () => false).then(() => true, () => false);
      // Unreadable (both): nothing sent. Readable: sent unless that count is at the cap.
      return readable ? spoke === fetches > 0 : !spoke && fetches === 0;
    }),
    { numRuns: 150 },
  );
});
