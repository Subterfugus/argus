/** The Google voice engine with a stand-in for Google: requests, the monthly cap, the cache, prefetch. */
import "./virtual-time.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { GoogleTts, MONTHLY_CAP, billingMonth, keyHint } from "../src/voice/google.ts";
import { wavFromInt16 } from "../src/voice/audio.ts";
import type { Logger } from "../src/util/log.ts";
import { tempDir } from "./tmp-dirs.ts";

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => quiet };
const KEY = "AIzaSyTESTtestTESTtestTESTtest1234";

function setup() {
  const dir = tempDir("jarvis-gtts-");
  const tts = new GoogleTts(quiet, dir);
  const calls: { url: string; body?: any; key?: string }[] = [];
  let answer: (body: any) => Response = () => {
    const wav = wavFromInt16(new Int16Array(24000).fill(1000), 24000);
    return new Response(JSON.stringify({ audioContent: wav.toString("base64") }), { status: 200 });
  };
  tts.fetchImpl = (async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: String(url), body, key: (init?.headers as Record<string, string>)?.["X-Goog-Api-Key"] });
    if (String(url).includes("/voices")) return new Response(JSON.stringify({ voices: [{ name: "en-US-Chirp3-HD-Charon" }, { name: "en-US-Standard-A" }] }), { status: 200 });
    return answer(body);
  }) as typeof fetch;
  return { dir, tts, calls, setAnswer: (f: typeof answer) => (answer = f) };
}

test("google voice: a sentence is one request with the right voice, rate and key, counted against the month", async () => {
  const { dir, tts, calls } = setup();
  assert.equal(tts.usable(), false);
  await assert.rejects(tts.synth("Hello.", "bm_charon", 1, () => false), /No Google Text-to-Speech key/);
  tts.setKey(KEY);
  assert.equal(tts.usable(), true);
  const pieces: number[] = [];
  const r = await tts.synth("Good evening.", "bm_george", 1.2, () => false, (p) => pieces.push(p.length));
  assert.ok(r);
  assert.equal(r.sampleRate, 24000);
  assert.equal(r.samples.length, 24000);
  assert.deepEqual(pieces, [24000]);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /text:synthesize$/);
  assert.equal(calls[0].key, KEY);
  assert.deepEqual(calls[0].body.voice, { languageCode: "en-GB", name: "en-GB-Chirp3-HD-Charon" });
  assert.equal(calls[0].body.audioConfig.audioEncoding, "LINEAR16");
  assert.equal(calls[0].body.audioConfig.speakingRate, 1.2);
  assert.equal(tts.status().chars, "Good evening.".length);
  // The same line again (a preview pressed twice) comes from the cache and costs nothing.
  await tts.synth("Good evening.", "bm_george", 1.2, () => false);
  assert.equal(calls.length, 1);
  assert.equal(tts.status().chars, 13);
  // Usage and key survive a restart.
  const again = new GoogleTts(quiet, dir);
  assert.equal(again.status().chars, 13);
  assert.equal(again.status().keyHint, keyHint(KEY));
  assert.equal(again.status().month, billingMonth());
});

test("google voice: it stops at the monthly cap, and a new month starts from zero", async () => {
  const { dir, tts, calls } = setup();
  tts.setKey(KEY);
  fs.writeFileSync(path.join(dir, "voice", "google-usage.json"), JSON.stringify({ month: billingMonth(), chars: MONTHLY_CAP }));
  const capped = new GoogleTts(quiet, dir);
  capped.fetchImpl = tts.fetchImpl;
  assert.equal(capped.usable(), false);
  assert.match(capped.status().error ?? "", /allowance is used up/);
  await assert.rejects(capped.synth("Hello.", "am_charon", 1, () => false), /allowance is used up/);
  assert.equal(calls.length, 0, "nothing is sent past the cap");
  fs.writeFileSync(path.join(dir, "voice", "google-usage.json"), JSON.stringify({ month: "2001-01", chars: MONTHLY_CAP }));
  const fresh = new GoogleTts(quiet, dir);
  assert.equal(fresh.usable(), true);
  assert.equal(fresh.status().chars, 0);
});

test("google voice: a prefetched sentence is fetched once; a refused key is reported", async () => {
  const { tts, calls, setAnswer } = setup();
  tts.setKey(KEY);
  tts.prefetch("Next sentence.", "af_kore", 1);
  const r = await tts.synth("Next sentence.", "af_kore", 1, () => false);
  assert.ok(r);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.audioConfig.speakingRate, undefined, "rate 1 is left to the voice");
  // Cancelled while waiting: null at once.
  setAnswer(() => new Response(JSON.stringify({ error: { message: "API key not valid." } }), { status: 400 }));
  await assert.rejects(tts.synth("Another.", "af_kore", 1, () => false), /API key not valid/);
  assert.match(tts.status().error ?? "", /API key not valid/);
  assert.equal(await tts.synth("Cancelled.", "af_kore", 1, () => true), null);
});

test("google voice: checkKey counts the Chirp 3: HD voices a key can use", async () => {
  const { tts, calls } = setup();
  assert.equal(await tts.checkKey(KEY), 1);
  assert.match(calls[0].url, /voices\?languageCode=en-US$/);
});

// ── failures, counting, the usage file ──

const connectError = () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("getaddrinfo ENOTFOUND texttospeech.googleapis.com"), { code: "ENOTFOUND" }) });
const timeoutError = () => Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });

test("google voice: a sentence counts once, and only when Google may have received it", async () => {
  const { tts, setAnswer } = setup();
  tts.setKey(KEY);
  // Rate-limited twice, then answered: three requests, one sentence counted once.
  let n = 0;
  setAnswer(() => (++n < 3 ? new Response(JSON.stringify({ error: { message: "Quota exceeded" } }), { status: 429 }) : new Response(JSON.stringify({ audioContent: wavFromInt16(new Int16Array(240), 24000).toString("base64") }), { status: 200 })));
  await tts.synth("Twelve chars", "am_charon", 1, () => false);
  assert.equal(n, 3);
  assert.equal(tts.status().chars, 12);
  // A refused request is not billed, so it isn't counted.
  setAnswer(() => new Response(JSON.stringify({ error: { message: "Quota exceeded" } }), { status: 429 }));
  await assert.rejects(tts.synth("Not counted.", "am_charon", 1, () => false), (e: any) => e.kind === "busy");
  assert.equal(tts.status().chars, 12);
  // DNS failure: nothing left the PC. Retried once at once, never counted.
  let tries = 0;
  setAnswer(() => {
    tries++;
    throw connectError();
  });
  await assert.rejects(tts.synth("No network.", "am_charon", 1, () => false), (e: any) => e.kind === "network" && /couldn't be reached/.test(e.message));
  assert.equal(tries, 2);
  assert.equal(tts.status().chars, 12);
});

test("google voice: after a timeout it fails fast for a while instead of waiting again", async () => {
  const { tts, setAnswer } = setup();
  tts.setKey(KEY);
  let tries = 0;
  setAnswer(() => {
    tries++;
    throw timeoutError();
  });
  await assert.rejects(tts.synth("Stalled one.", "am_charon", 1, () => false), (e: any) => e.kind === "timeout");
  assert.equal(tries, 1, "a timeout is not retried");
  assert.equal(tts.status().chars, "Stalled one.".length, "it may have reached Google, so it counts");
  assert.equal(tts.held(), true);
  const t0 = performance.now();
  await assert.rejects(tts.synth("Next one.", "am_charon", 1, () => false), (e: any) => e.kind === "timeout");
  assert.ok(performance.now() - t0 < 50);
  assert.equal(tries, 1, "nothing is sent while held");
  tts.prefetch("Prefetched.", "am_charon", 1);
  assert.equal(tries, 1);
});

test("google voice: refusals are told apart (bad key, API off, a bad sentence)", async () => {
  const { tts, setAnswer } = setup();
  tts.setKey(KEY);
  setAnswer(() => new Response(JSON.stringify({ error: { message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT" } }), { status: 400 }));
  await assert.rejects(tts.synth("A.", "am_charon", 1, () => false), (e: any) => e.kind === "refused");
  setAnswer(() => new Response(JSON.stringify({ error: { message: "Cloud Text-to-Speech API has not been used in project 1 before or it is disabled.", status: "PERMISSION_DENIED" } }), { status: 403 }));
  await assert.rejects(tts.synth("B.", "am_charon", 1, () => false), (e: any) => e.kind === "api-off");
  tts.setKey(KEY);
  setAnswer(() => new Response(JSON.stringify({ error: { message: "Sentence too long.", status: "INVALID_ARGUMENT" } }), { status: 400 }));
  await assert.rejects(tts.synth("C.", "am_charon", 1, () => false), (e: any) => e.kind === "bad-request");
  assert.equal(tts.status().error, undefined, "one bad sentence isn't a problem with the key");
  await assert.rejects(new GoogleTts(quiet, tempDir("jarvis-gtts-")).synth("D.", "am_charon", 1, () => false), (e: any) => e.kind === "no-key");
});

test("google voice: the usage file survives a torn write, and an unreadable one stops Google to be safe", () => {
  const { dir, tts } = setup();
  const file = path.join(dir, "voice", "google-usage.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // A power cut mid-write left the main file torn; the backup has the count before the last sentence.
  fs.writeFileSync(`${file}.bak`, JSON.stringify({ month: billingMonth(), chars: 400_000 }));
  fs.writeFileSync(file, '{"month":"20');
  assert.equal(new GoogleTts(quiet, dir).status().chars, 400_000);
  // Cut between the two renames: only the backup is there.
  fs.rmSync(file);
  assert.equal(new GoogleTts(quiet, dir).status().chars, 400_000);
  // Neither can be read: count as if the month's allowance were used, and say why.
  fs.writeFileSync(file, "garbage");
  fs.writeFileSync(`${file}.bak`, "garbage");
  const unsure = new GoogleTts(quiet, dir);
  unsure.setKey(KEY);
  assert.equal(unsure.usable(), false);
  assert.match(unsure.status().error ?? "", /couldn't read/i);
  // Nothing there at all is a fresh start.
  fs.rmSync(file);
  fs.rmSync(`${file}.bak`);
  assert.equal(new GoogleTts(quiet, dir).status().chars, 0);
  void tts;
});

test("google voice: saving keeps the previous count as the backup", async () => {
  const { dir, tts } = setup();
  tts.setKey(KEY);
  await tts.synth("One sentence.", "am_charon", 1, () => false);
  await tts.synth("Two sentence.", "am_charon", 1, () => false);
  const file = path.join(dir, "voice", "google-usage.json");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).chars, 26);
  assert.equal(JSON.parse(fs.readFileSync(`${file}.bak`, "utf8")).chars, 13);
  assert.equal(fs.existsSync(`${file}.tmp`), false);
});

test("google voice: warns once at 80% and once at 95% of the month, with the reset date", async () => {
  const { dir, tts } = setup();
  tts.setKey(KEY);
  fs.writeFileSync(path.join(dir, "voice", "google-usage.json"), JSON.stringify({ month: billingMonth(), chars: Math.floor(MONTHLY_CAP * 0.8) - 5 }));
  const t = new GoogleTts(quiet, dir);
  t.fetchImpl = tts.fetchImpl;
  const warned: { pct: number; resets: string }[] = [];
  t.onAllowance = (w) => warned.push({ pct: w.pct, resets: w.resets });
  await t.synth("Ten chars.", "am_charon", 1, () => false);
  await t.synth("Other ten.", "am_charon", 1, () => false);
  assert.deepEqual(warned.map((w) => w.pct), [80]);
  assert.match(warned[0].resets, /^[A-Z][a-z]+ 1$/);
  // A restart doesn't warn again.
  const again = new GoogleTts(quiet, dir);
  again.fetchImpl = tts.fetchImpl;
  again.onAllowance = (w) => warned.push({ pct: w.pct, resets: w.resets });
  fs.writeFileSync(path.join(dir, "voice", "google-usage.json"), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(dir, "voice", "google-usage.json"), "utf8")), chars: Math.floor(MONTHLY_CAP * 0.95) - 2 }));
  const later = new GoogleTts(quiet, dir);
  later.fetchImpl = tts.fetchImpl;
  later.onAllowance = (w) => warned.push({ pct: w.pct, resets: w.resets });
  await later.synth("Third one.", "am_charon", 1, () => false);
  await later.synth("Fourth on.", "am_charon", 1, () => false);
  assert.deepEqual(warned.map((w) => w.pct), [80, 95]);
  void again;
});

test("sentence cache: bounded by bytes as well as entries; the newest always stays", async () => {
  const { Lru } = await import("../src/voice/google.ts");
  const c = new Lru<Float32Array>(64, (s) => s.byteLength, 1000);
  c.set("a", new Float32Array(100)); // 400 bytes
  c.set("b", new Float32Array(100));
  c.get("a"); // used: b is now the oldest
  c.set("c", new Float32Array(100));
  assert.deepEqual([c.get("a") && "a", c.get("b") && "b", c.get("c") && "c"], ["a", undefined, "c"]);
  assert.equal(c.weight(), 800);
  c.set("huge", new Float32Array(1000));
  assert.equal(c.size, 1, "a lone entry over the budget is still kept");
  assert.equal(c.weight(), 4000);
  c.set("huge", new Float32Array(10));
  assert.equal(c.weight(), 40, "replacing an entry replaces its weight");
  const plain = new Lru<number>(2);
  plain.set("x", 1);
  plain.set("y", 2);
  plain.set("z", 3);
  assert.equal(plain.get("x"), undefined);
  assert.equal(plain.size, 2);
});
