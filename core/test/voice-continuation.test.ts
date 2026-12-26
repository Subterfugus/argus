/** Local voice, a simulated speaker clock and no model. */
import "./virtual-time.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultSettings } from "../src/settings.ts";
import type { Logger } from "../src/util/log.ts";
import { createVoiceService } from "../src/voice/index.ts";
import { RESUME_CHARS, resumeRemainder } from "../src/voice/continuation.ts";
import { openingStress, phrasePause } from "../src/voice/prosody.ts";
import { SpeechImpl, type SpeechHost } from "../src/voice/speech.ts";
import type { SpeechEngine, SpeechOptions } from "../src/voice/types.ts";
import { tempDir } from "./tmp-dirs.ts";

const log: Logger = { child: () => log, debug() {}, info() {}, warn() {}, error() {} };
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const settle = () => new Promise<void>((r) => setImmediate(r));
const sr = 24000;
const audio = (ms: number) => new Float32Array(ms * 24).fill(0.25);

function stream(engine: SpeechEngine, opts: SpeechOptions = { target: "desktop", resumable: true }) {
  const writes: number[] = [];
  const host: SpeechHost = {
    log, pickTts: () => engine, synthFailed: () => null, synthOk() {},
    defaultVoice: () => "am_charon", defaultSpeed: () => 1,
    audioOut: {
      connected: () => true, begin() {}, end() {}, stop() {}, onPlayed: () => () => {},
      write() { writes.push(performance.now()); },
    },
    async acquirePlayback() {}, async waitPlayed() {}, onSpeakingStart() {}, onSpeakingEnd() {},
  };
  return { speech: new SpeechImpl(host, opts), writes };
}

function voice(intervals: number[] = [], ms = 1000): SpeechEngine {
  return {
    sampleRate: () => sr,
    async synth(_text, _voice, _speed, cancelled, piece) {
      const samples = audio(ms);
      piece?.(samples);
      for (const interval of intervals) {
        await sleep(interval);
        if (cancelled()) return null;
        piece?.(samples);
      }
      return { samples, sampleRate: sr, ms: 0 };
    },
  };
}

function service() {
  const settings = defaultSettings();
  settings.voice.followUp = false;
  const out = { connected: true, fail: false, stopped: 0, heard: [] as string[] };
  const local = voice();
  const svc = createVoiceService({
    dataDir: tempDir("argus-continuation-"), log, settings: () => settings,
    onState() {}, onActivate() {}, onBargeIn() {}, onUtterance() {}, onTranscript() {},
    audioOut: {
      connected: () => out.connected, begin() {}, end() {}, stop() { out.stopped++; },
      onPlayed: () => () => {}, write() {},
    },
    fallback: {
      ...local, available: () => true, voiceName: () => "Fake", warm() {},
      async synth(text, ...args) {
        if (out.fail) throw new Error("Failed synthesis");
        out.heard.push(text);
        return local.synth(text, ...args);
      },
    },
  });
  async function interrupt() {
    const speech = svc.createSpeech({ target: "desktop", resumable: true });
    speech.push("This part is done. The next train is faster.");
    const done = speech.end();
    await sleep(1050); // first sentence ended; second is still in the speaker queue
    (svc as unknown as { interruptReply(): void }).interruptReply();
    await done;
    out.heard = [];
  }
  return { svc, out, interrupt, settings };
}

test("service resumes just the queued part once, even after a failed start", async (t) => {
  const { svc, out, interrupt } = service();
  t.after(() => svc.dispose());
  await interrupt();
  assert.equal(out.stopped, 1);
  out.connected = false;
  assert.equal(svc.resumeReply?.(), false);
  out.connected = true;
  out.fail = true;
  assert.equal(svc.resumeReply?.(), true);
  await settle();
  assert.deepEqual(out.heard, []);
  out.fail = false;
  assert.equal(svc.resumeReply?.(), true);
  assert.equal(svc.resumeReply?.(), false, "no duplicate while acquiring playback");
  await settle();
  assert.deepEqual(out.heard, ["The next train is faster."]);
  assert.equal(svc.resumeReply?.(), false);
});

test("a disconnected output or explicit stop forgets the interrupted reply", async (t) => {
  const { svc, interrupt } = service();
  t.after(() => svc.dispose());
  await interrupt();
  svc.audioDisconnected?.("out");
  assert.equal(svc.resumeReply?.(), false);
  await interrupt();
  svc.cancel();
  assert.equal(svc.resumeReply?.(), false);
});

test("a failed start does not extend the two-minute continuation window", { skip: !!process.env.JARVIS_REAL_TIME }, async (t) => {
  const { svc, out, interrupt } = service();
  t.after(() => svc.dispose());
  await interrupt();
  await sleep(119000);
  out.fail = true;
  assert.equal(svc.resumeReply?.(), true);
  await sleep(1001);
  out.fail = false;
  assert.equal(svc.resumeReply?.(), false);
});

test("resume uses the interrupted playhead, not the last sentence fetched or the elapsed time since stopping", async () => {
  const { speech } = stream(voice());
  speech.pushChunks(["This part is done.", "We can get there, and have lunch at noon.", "The next train is faster."]);
  speech.push("The platform is seven");
  await settle();
  assert.equal(speech.timeline.length, 3);
  assert.equal(speech.resumeText(), null);
  await sleep(1770);
  speech.cancel();
  const at = speech.positionMs();
  await sleep(5000);
  assert.equal(speech.positionMs(), at);
  assert.equal(speech.resumeText(), "and have lunch at noon.\nThe next train is faster.\nThe platform is seven");
});

test("a pending decode, queued sentence and undecided text are retained once, with code fences removed", async () => {
  const { speech } = stream({ sampleRate: () => sr, synth: () => new Promise(() => {}) });
  speech.pushChunks(["In progress.", "Queued."]);
  speech.push("Still arriving\n```ts\nnever read this");
  speech.cancel();
  await speech.end();
  assert.equal(speech.resumeText(), "In progress.\nQueued.\nStill arriving");
});

test("an unfinished sentence still has words left when playback catches up to its first packet", async () => {
  const { speech } = stream({
    sampleRate: () => sr,
    async synth(_, _v, _s, _c, piece) {
      piece?.(audio(80));
      return new Promise(() => {});
    },
  });
  speech.pushChunks(["Here are the next steps for your trip."]);
  await sleep(500);
  speech.cancel();
  assert.equal(speech.resumeText(), "Here are the next steps for your trip.");
});

test("a completed reply, preview or remote stream has no continuation", async () => {
  for (const options of [{ target: "desktop" as const }, { target: () => {}, resumable: true }]) {
    const { speech } = stream(voice(), options);
    speech.push("This is private.");
    speech.cancel();
    assert.equal(speech.resumeText(), null);
  }
  const { speech } = stream(voice());
  speech.push("All done.");
  await speech.end();
  speech.cancel();
  assert.equal(speech.resumeText(), null);
});

test("a continuation is a bounded prefix ending on a whole word", () => {
  const result = resumeRemainder(0, 1, [], null, "A short sentence.", ["words ".repeat(5000)], "Afterwards.")!;
  assert.ok(result.length <= RESUME_CHARS && result.length >= RESUME_CHARS - 10);
  assert.match(result, /words$/);
});

test("pacing leaves room for detail, brief acknowledgments run on quickly, and cue stress leaves cached PCM untouched", () => {
  assert.ok(phrasePause("Sure.", 1) < phrasePause("The weather is clear.", 1));
  assert.ok(phrasePause("At 3:30.", 1) > phrasePause("This afternoon.", 1));
  assert.ok(phrasePause("One moment…", 1) > phrasePause("One moment.", 1));
  const samples = audio(1000);
  const emphasized = openingStress("Important: take the second train.", sr, 1)(samples);
  assert.ok(emphasized[300] > samples[300] && emphasized[300] <= 0.28);
  assert.equal(emphasized.at(-1), samples.at(-1));
  assert.equal(samples[300], 0.25);
  assert.equal(openingStress("The weather is clear.", sr, 1)(samples), samples);
});

test("a slow tool already supplied the breath between phrases", async () => {
  const { speech } = stream(voice([], 100));
  speech.pushChunks(["Sure."]);
  await sleep(700);
  speech.pushChunks(["It is sunny."]);
  await speech.end();
  assert.equal(speech.timeline[1].startMs, speech.timeline[0].endMs);
});

test("packet timing trains a bounded startup reserve and releases it after recovery", async (t) => {
  const intervals = [105];
  const engine = voice(intervals, 40);
  const measure = async () => {
    const { speech, writes } = stream(engine);
    const start = performance.now();
    speech.push("Test sentence.");
    await speech.end();
    return { delay: writes[0] - start, underrun: Math.max(0, writes[1] - writes[0] - 40) };
  };
  const cold = await measure();
  const warm = await measure();
  assert.deepEqual(cold, { delay: 0, underrun: 65 });
  assert.ok(warm.delay <= 90 && warm.underrun === 0);
  intervals.splice(0, 1, ...Array(20).fill(20));
  await measure();
  assert.equal((await measure()).delay, 0);
  t.diagnostic(`Two 40 ms packets 105 ms apart, underrun ${cold.underrun} → ${warm.underrun} ms, startup ${cold.delay} → ${warm.delay} ms`);
});

test("a stop during adaptive prebuffer sends no stale samples", async () => {
  const engine = voice([160], 40);
  const first = stream(engine);
  first.speech.pushChunks(["Train the reserve."]);
  await first.speech.end();
  const { speech, writes } = stream(engine);
  speech.pushChunks(["Stop during initial buffering."]);
  await sleep(10);
  speech.cancel();
  await speech.end();
  await sleep(300);
  assert.deepEqual(writes, []);
});

test("only conversation WAVs adapt, with a 160 ms first chunk and explicit requests left alone", async () => {
  const engine = voice(Array(7).fill(40), 100);
  async function send(conversational: boolean, chunkMs?: number, use = engine) {
    const start = performance.now();
    const sent: number[] = [];
    const durations: number[] = [];
    const finals: boolean[] = [];
    const { speech } = stream(use, {
      conversational, chunkMs, target: (chunk) => {
        sent.push(performance.now() - start);
        durations.push((chunk.wav.length - 44) * 500 / sr);
        finals.push(chunk.final);
      },
    });
    speech.push("Test sentence.");
    await speech.end();
    assert.equal(finals.filter(Boolean).length, 1);
    assert.equal(finals.at(-1), true);
    assert.equal(durations.reduce((a, b) => a + b, 0), 800);
    return { first: sent[0], durations, maxGap: Math.max(...sent.slice(1).map((at, i) => at - sent[i])) };
  }
  assert.equal((await send(false)).first, 200);
  assert.equal((await send(true, 600)).first, 200);
  const fast = await send(true);
  assert.equal(fast.first, 40);
  assert.deepEqual(fast.durations.slice(0, 2), [160, 160]);
  const fixed = await send(false, 160, voice(Array(7).fill(220), 100));
  const jitter = await send(true, undefined, voice(Array(7).fill(220), 100));
  assert.deepEqual(jitter.durations.slice(0, 2), [100, 100]);
  assert.equal(fixed.maxGap, 440);
  assert.equal(jitter.maxGap, 220);
  assert.equal((await send(true, undefined, voice([], 800))).durations[0], 160);
});

test("disabling Voice stops an ongoing continuation", async t => {
  const { svc, settings, out, interrupt } = service();
  t.after(() => svc.dispose());
  await interrupt();
  assert.equal(svc.resumeReply?.(), true);
  await settle();
  assert.equal(out.stopped, 1);
  settings.voice.enabled = false;
  svc.applySettings();
  await settle();
  assert.equal(out.stopped, 2);
  assert.equal(svc.state(), "off");
});

test("failed continuation does not leave an open microphone window", async t => {
  const { svc, settings, out, interrupt } = service();
  t.after(() => svc.dispose());
  await interrupt();
  settings.voice.followUp = true;
  out.fail = true;
  assert.equal(svc.resumeReply?.(), true);
  await settle();
  assert.equal(svc.state(), "idle");
});
