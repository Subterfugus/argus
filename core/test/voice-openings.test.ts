/** Stream recorded-style text deltas into real segmentation, normalization, playout and cancellation.
 * All clocks, voices and speakers are in-process. */
import "./virtual-time.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Logger } from "../src/util/log.ts";
import { SpeechImpl, type SpeechHost } from "../src/voice/speech.ts";
import { SentenceChunker, prepareChunk } from "../src/voice/text.ts";
import type { SpeechEngine } from "../src/voice/types.ts";

const open = () => new SentenceChunker({ conversational: true });
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const sr = 16000;
const log: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => log };

test("a space proves a plain sentence end even if the next word stalls", () => {
  const c = open();
  assert.deepEqual(c.push("It is 3."), []);
  assert.deepEqual(c.push("5 degrees."), []);
  assert.deepEqual(c.push(" "), ["It is 3.5 degrees."]);
  assert.deepEqual(c.flush(), []);
  for (const [head, rest] of [
    ["Please ask Dr. ", "Wood."],
    ["The author was J. ", "R. R. Tolkien."],
    ["It opens at 9 a.m. ", "tomorrow."],
    ["Visit example.", "com now."],
    ["The software runs on node.", "js."],
    ["1. ", "A numbered step."],
    ["Please send it to help@example.", "com."],
    ["It costs $4,", "500.25."],
  ]) {
    const segment = open();
    assert.deepEqual(segment.push(head), [], head);
    assert.deepEqual([...segment.push(rest), ...segment.flush()], [head + rest]);
  }
});

test("speak a substantial opening and do not wait for a third phrase to finish", () => {
  const c = open();
  assert.deepEqual(c.push("Sure, "), []);
  assert.deepEqual(c.push("your first meeting starts at nine,"), []);
  assert.deepEqual(c.push(" and "), []);
  assert.deepEqual(c.push("you have"), ["Sure, your first meeting starts at nine,"]);
  assert.deepEqual(c.push(" the afternoon free. Your"), ["and you have the afternoon free."]);
  assert.deepEqual(c.push(" last appointment was moved."), []);
  assert.deepEqual(c.flush(), ["Your last appointment was moved."]);
  const whole = open();
  assert.deepEqual(whole.push("Your first meeting starts at nine, and you have the afternoon free."), []);
  assert.deepEqual(whole.commit(), ["Your first meeting starts at nine, and you have the afternoon free."]);
  assert.deepEqual(whole.flush(), []);
});

const guarded = [
  "Your total is $1,500.35 before tax.",
  "That is one and a half litres of water.",
  "The flight arrives at 10:30 on July 3, 2026 and departs on July 5.",
  "The train leaves this evening, unless it gets cancelled.",
  "The first train is direct, but only on Fridays.",
  "It takes about an hour, not just a few minutes.",
  "The reason the planet looks bright is because it reflects sunlight.",
  "There is a direct train to Cambridge and Norwich today.",
  "Here is the [route to work, including two detours](https://example.com/path).",
  "The words were “in the morning, and then tomorrow” in the note.",
  "The plane lands at eight in the morning, local time.",
  "Your total comes to two hundred and fifty pounds.",
];

test("guarded phrases, links, dates, amounts and tiny suffixes survive character-level streaming", () => {
  for (const text of guarded) {
    const c = open();
    for (const letter of text) assert.deepEqual(c.push(letter), [], text);
    assert.deepEqual(c.flush(), [text]);
  }
  const c = open();
  const code = "Read this example:\n```ts\nconst text = 'secret, and now a second clause';\n```\nThen continue.";
  assert.deepEqual([...[...code].flatMap(ch => c.push(ch)), ...c.flush()], ["Read this example:", "Then continue."]);
});

function stream(engine: SpeechEngine, live: boolean) {
  const timing: Record<string, number> = {};
  const start = performance.now();
  const host: SpeechHost = {
    log, pickTts: () => engine, synthOk() {}, synthFailed: () => null,
    defaultVoice: () => "am_charon", defaultSpeed: () => 1,
    audioOut: {
      connected: () => true, begin() {}, end() {}, stop() {}, onPlayed: () => () => {},
      write() { timing.speaker ??= performance.now() - start; },
    },
    onSpeechStage: (_s, stage) => { timing[stage] = performance.now() - start; },
    async acquirePlayback() {}, async waitPlayed() {}, onSpeakingStart() {}, onSpeakingEnd() {},
  };
  return { speech: new SpeechImpl(host, { target: "desktop", resumable: live }), timing };
}

test("an early synthesis can be stopped without losing the forming phrase or playing late PCM", async () => {
  const text = "We have a clear view of the river because the morning fog is lifting";
  let deliver!: (pcm: Float32Array) => void;
  let aborted = false;
  const { speech, timing } = stream({
    sampleRate: () => sr,
    async synth(words, _v, _speed, _cancel, emit, signal) {
      assert.equal(words, "We have a clear view of the river");
      deliver = emit!;
      signal?.addEventListener("abort", () => aborted = true);
      return new Promise(() => {});
    },
  }, true);
  speech.push(text);
  assert.ok(deliver);
  speech.cancel();
  deliver(new Float32Array(1024).fill(0.2));
  await speech.end();
  assert.ok(aborted);
  assert.equal(timing.speaker, undefined);
  assert.equal(speech.resumeText()?.replace(/\s+/g, " "), text);
});

test("the opening reuses the same cache key when the following phrase changes", async () => {
  const misses = new Set<string>();
  const keys: string[] = [];
  const engine: SpeechEngine = {
    sampleRate: () => sr,
    async synth(text, voice, speed, _cancel, emit) {
      const key = JSON.stringify([text, voice, speed]);
      keys.push(key);
      misses.add(key);
      const samples = new Float32Array(sr / 4).fill(0.15);
      emit?.(samples);
      return { samples, sampleRate: sr, ms: 0 };
    },
  };
  for (const rest of ["free this afternoon.", "expected at lunch."]) {
    const { speech } = stream(engine, true);
    speech.push("Your meeting starts at nine,");
    speech.push(" and you are ");
    assert.equal(keys.length % 2, 1, "synthesis starts while the continuation is still forming");
    speech.push(rest);
    await speech.end();
    assert.deepEqual(speech.spoken, ["Your meeting starts at nine,", "and you are " + rest]);
  }
  assert.equal(keys.length, 4);
  assert.equal(keys[0], keys[2]);
  assert.equal(misses.size, 3);
});

// Include openings without an early boundary and answers delivered in one piece.
const replies = [
  "Your first meeting is at nine, and you have the rest of the afternoon free.",
  "Your next train leaves at eight from platform fourteen, and there is a change at Lancaster before you head to the coast.",
  "Your dentist appointment is on Wednesday at ten, so leave a little time for the walk.",
  "After a heavy shower, rain is likely to keep falling for most of the evening.",
  "Here are the directions: take the next left just after the school.",
  "The kitchen is already warm; a few minutes should be plenty.",
  "There are three things left on your list for tomorrow, including checking on the dog and planning your Friday meeting.",
  "The day starts with a light breeze and it will feel much cooler by the evening.",
  "You can expect sunshine in Cambridge because the cloud cover is thinning this afternoon.",
  "The south entrance closes at midnight which means you will need to use the other gate.",
  "You have enough time to walk to the station so you can skip the taxi this time.",
  "I can help with that. What time works for you?",
  "The address is 10 High Street.",
  "The total is $24.50.",
  "Your next appointment starts at eight tomorrow morning.",
  "Of course.",
  ...guarded,
];

async function replay(reply: string, width: number, delay: number, live: boolean) {
  const spoken: string[] = [];
  const { speech, timing } = stream({
    sampleRate: () => sr,
    async synth(text, _v, _speed, _cancel, emit) {
      spoken.push(text);
      await sleep(delay);
      const samples = new Float32Array(sr / 10).fill(0.15);
      emit?.(samples);
      return { samples, sampleRate: sr, ms: delay };
    },
  }, live);
  for (let i = 0; i < reply.length; i += width) {
    if (i) await sleep(6 * width);
    speech.push(reply.slice(i, i + width));
  }
  await speech.end();
  assert.equal(speech.spoken.join(" "), reply);
  assert.equal(spoken.join(" "), prepareChunk(reply, { british: false, keepWords: true }));
  assert.equal(Math.round(timing.speaker - timing.chunk), delay);
  return { chunk: timing.chunk, speaker: timing.speaker, calls: spoken.length, chars: spoken.join("").length };
}

test("compare first speech with the previous 72/24-character rule across pacing and network conditions", { skip: !!process.env.JARVIS_REAL_TIME }, async t => {
  const base = { chunk: 0, speaker: 0, calls: 0, chars: 0 }, live = { ...base };
  const metrics = ["chunk", "speaker", "calls", "chars"] as const;
  let n = 0;
  for (const reply of replies) for (const width of [1, 4, 9, 256]) for (const delay of [35, 180]) {
    for (const stats of [base, live]) {
      const result = await replay(reply, width, delay, stats === live);
      for (const key of metrics) stats[key] += result[key];
    }
    n++;
  }
  for (const key of metrics)
    t.diagnostic(`${key} over ${n} simulated replies: ${(base[key] / n).toFixed(2)} → ${(live[key] / n).toFixed(2)} per reply`);
  assert.ok(live.chunk < base.chunk * 0.9);
  assert.ok(live.speaker < base.speaker);
  assert.ok(live.calls <= base.calls + n / 3);
  assert.ok(live.chars <= base.chars);
});
