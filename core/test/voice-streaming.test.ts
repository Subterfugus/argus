/** The actual text-to-PCM path with an in-memory HTTP response, speakers and Windows worker. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { MainVoice } from "../src/satellite/voice.ts";
import type { Logger } from "../src/util/log.ts";
import { int16ToFloat, wavFromInt16, StreamTrimmer } from "../src/voice/audio.ts";
import { GoogleTts } from "../src/voice/google.ts";
import { SpeechImpl, type SpeechHost } from "../src/voice/speech.ts";
import { SentenceChunker } from "../src/voice/text.ts";
import type { SpeechEngine } from "../src/voice/types.ts";
import { WindowsTts } from "../src/voice/windows.ts";
import { tempDir } from "./tmp-dirs.ts";

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => quiet };
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
const sr = 24000;
const pcm = Int16Array.from({ length: sr }, (_, i) => 1000 + (i % 5000));
const json = JSON.stringify({ audioContent: wavFromInt16(pcm, sr).toString("base64") });

function google(fetchImpl: typeof fetch) {
  const engine = new GoogleTts(quiet, tempDir("argus-tts-"));
  engine.fetchImpl = fetchImpl;
  engine.setKey("offline mock");
  return engine;
}

function pipe() {
  let push!: (s: string) => void;
  let close!: () => void;
  let drop!: () => void;
  const response = new Response(new ReadableStream({
    start(c) {
      push = (s) => c.enqueue(Buffer.from(s));
      close = () => c.close();
      drop = () => c.error(Object.assign(new Error("socket closed"), { code: "ENETUNREACH" }));
    },
  }));
  return { response, push, close, drop };
}

function desktop(engine: SpeechEngine) {
  const events: string[] = [];
  const output: Buffer[] = [];
  const host: SpeechHost = {
    log: quiet,
    audioOut: {
      connected: () => true, begin: () => {}, write: (_id, b) => output.push(b), end: () => {},
      stop: () => events.push("stop"), onPlayed: () => () => {},
    },
    defaultVoice: () => "am_charon", defaultSpeed: () => 1,
    pickTts: () => engine, synthOk() {}, synthFailed() { events.push("fallback"); return null; },
    onSpeakingStart() {}, onSpeakingEnd: () => events.push("finished"),
    acquirePlayback: async () => {}, waitPlayed: async () => {},
    onSpeechStage: (_, stage) => events.push(stage),
  };
  const speech = new SpeechImpl(host, { target: "desktop" });
  return { speech, output, events };
}

test("streamed REST audio plays before the last packet, including split JSON, base64 and sample boundaries", async () => {
  const wire = pipe();
  let calls = 0;
  const engine = google(async () => { calls++; return wire.response; });
  const { speech, output, events } = desktop(engine);
  speech.push("Heading home.");
  const end = speech.end();
  wire.push(json.slice(0, 7));
  wire.push(json.slice(7, 53));
  wire.push(json.slice(53, 4013)); // about 60 ms of sound
  await settle();
  assert.deepEqual(events, ["chunk", "synth", "pcm", "trimmed", "output"]);
  assert.ok(output.length && Buffer.concat(output).length < sr / 5);
  const late: Float32Array[] = [];
  const joined = engine.synth("Heading home.", "am_charon", 1, () => false, (x) => late.push(x));
  assert.equal(late.length, 1);
  for (let i = 4013; i < json.length; i += 2225) wire.push(json.slice(i, i + 2225));
  wire.close();
  await end;
  const full = await joined;
  assert.deepEqual(full?.samples, int16ToFloat(pcm));
  assert.deepEqual(late.flatMap((x) => [...x]), [...int16ToFloat(pcm)]);
  assert.equal(Buffer.concat(output).length, pcm.byteLength);
  assert.equal(calls, 1);
  assert.equal(engine.status().chars, "Heading home.".length);
  assert.deepEqual(events, ["chunk", "synth", "pcm", "trimmed", "output", "finished"]);
});

test("a dropped stream after first audio can't replay the prefix or cache the incomplete sentence", async () => {
  const wire = pipe();
  let calls = 0;
  const engine = google(async () => ++calls === 1 ? wire.response : new Response(json));
  const { speech, output, events } = desktop(engine);
  speech.push("Partway.");
  const end = speech.end();
  wire.push(json.slice(0, 8007));
  await settle();
  const before = Buffer.concat(output).length;
  assert.ok(before > 0);
  wire.drop();
  await end;
  assert.equal(Buffer.concat(output).length, before);
  assert.ok(!events.includes("fallback"));
  const retry = await engine.synth("Partway.", "am_charon", 1, () => false);
  assert.equal(retry?.samples.length, sr);
  assert.equal(calls, 2);
});

test("truncated WAVs are rejected, while a nonstandard sample rate still uses whole-file resampling", async () => {
  const wav = wavFromInt16(pcm, 16000);
  const response = (body: Buffer) => new Response(JSON.stringify({ audioContent: body.toString("base64") }));
  let calls = 0;
  const engine = google(async () => response(++calls === 1 ? wav.subarray(0, 3000) : wav));
  await assert.rejects(engine.synth("Again.", "am_charon", 1, () => false), /audio Argus can't read/);
  const result = await engine.synth("Again.", "am_charon", 1, () => false);
  assert.equal(result?.samples.length, pcm.length * sr / 16000);
  assert.equal(calls, 2);
});

test("cancelling a stream aborts the HTTP request and prefetch synchronously, except a shared reader", async () => {
  const signals: AbortSignal[] = [];
  const engine = google(async (_, init) => {
    const signal = init!.signal!;
    signals.push(signal);
    return new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  });
  const { speech, events } = desktop(engine);
  speech.pushChunks(["First.", "Second.", "Third.", "Fourth."]);
  const another = new AbortController();
  const shared = engine.synth("Second.", "am_charon", 1, () => false, undefined, another.signal);
  const done = speech.end();
  speech.cancel();
  assert.deepEqual(signals.map((s) => s.aborted), [true, false, true]);
  assert.deepEqual(events, ["chunk", "synth", "cancel", "finished"]);
  another.abort();
  assert.ok(signals[1].aborted);
  await done;
  assert.equal(await shared, null);
  await settle();
  assert.equal(engine.held(), false);
  assert.equal(engine.status().chars, "First.Second.Third.".length);
  assert.equal(signals.length, 3);
});

test("barge-in releases playback despite stuck synthesis, rejects late PCM and doesn't repeat end callbacks", async () => {
  let push!: (x: Float32Array) => void;
  let fail!: () => void;
  const { speech, output, events } = desktop({
    sampleRate: () => sr,
    synth: async (_, _v, _s, _c, emit) => {
      push = emit!;
      return new Promise((_, reject) => { fail = () => reject(new Error("late error")); });
    },
  });
  speech.push("Your next train leaves at eight from platform fourteen, and there is a change at Lancaster");
  assert.deepEqual(events, ["chunk", "synth"], "a natural clause is ready before the model finishes");
  const end = speech.end();
  push(new Float32Array(480).fill(0.5));
  await settle();
  assert.equal(output.length, 1);
  speech.cancel();
  assert.equal(speech.isActive(), false);
  await end;
  push(new Float32Array(480).fill(0.5));
  fail();
  await settle();
  assert.equal(output.length, 1);
  assert.deepEqual(events, ["chunk", "synth", "pcm", "trimmed", "output", "stop", "cancel", "finished"]);
});

test("a Windows render receives the stream abort even when the worker is waiting", async () => {
  let signal: AbortSignal | undefined;
  const engine = new WindowsTts(quiet, { platform: "win32", ps: {
    run: async (script, opts) => {
      if (script.includes("GetInstalledVoices")) return JSON.stringify([{ name: "Voice", gender: "male", culture: "en-US" }]);
      signal = opts?.signal;
      return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("stopped"))));
    },
  } });
  const { speech } = desktop(engine);
  speech.push("Hello there.");
  const end = speech.end();
  await settle();
  speech.cancel();
  assert.ok(signal?.aborted);
  await end;
});

test("a paired PC ignores a disconnected session's RPC answer and duplicate audio, and sends cancel without polling", async () => {
  const calls: string[] = [];
  const main = new MainVoice({
    paired: () => true, mainName: () => "Main",
    call: async (method) => {
      calls.push(method);
      return { streamId: "x" } as never;
    },
  });
  const first = main.synth("Old.", "am_charon", 1, () => false);
  main.linkDown("disconnected");
  await assert.rejects(first, /disconnected/);
  const ctrl = new AbortController();
  const heard: number[] = [];
  const next = main.synth("New.", "am_charon", 1, () => false, (x) => heard.push(x.length), ctrl.signal);
  await settle();
  const chunk = { streamId: "x", seq: 0, wavBase64: JSON.parse(json).audioContent };
  main.onChunk(chunk);
  main.onChunk(chunk);
  ctrl.abort();
  assert.deepEqual(calls, ["voice.speak", "voice.speak", "voice.cancel"]);
  main.onChunk({ ...chunk, seq: 1 });
  assert.equal(await next, null);
  assert.deepEqual(heard, [sr]);
});

test("the trimmer passes voiced packets at once but keeps the quiet tail for the release", () => {
  const start = (streamVoiced: boolean) => {
    const trim = new StreamTrimmer(sr, { streamVoiced });
    const packet = new Float32Array(sr / 50).fill(0.5);
    for (let i = 1; i <= 25; i++) {
      const delivered = trim.push(packet).length;
      if (delivered) {
        const rest = trim.push(new Float32Array(sr / 4)).length + trim.end().length;
        assert.equal(delivered + rest, i * packet.length + sr * 0.04);
        return i * 20;
      }
    }
  };
  assert.equal(start(true), 20);
  assert.equal(start(false), 420);
});

test("long openings reach synthesis earlier without duplicating words or splitting short endings", async (t) => {
  const openings = [
    "Your next train leaves at eight from platform fourteen, and there is a change at Lancaster before you head to the coast.",
    "The cafe around the corner closes in half an hour, so if you leave ten minutes before your train is due you should still have time to pick up coffee.",
    "There are three things left on your list for tomorrow, including checking on the dog, stopping at the local shop, and planning your Friday meeting.",
    "The appointment with your dentist is Wednesday at ten, and I'll give you a reminder about it when it's time to leave home.",
    "It's a little over the monthly plan you set up, but you can probably bring it under budget next week by cutting the takeaway orders down.",
  ];
  let fixed = 0, live = 0;
  const tiny = "The flight from Manchester to Lisbon leaves at 7:15 in the morning and lands just after 10, local time.";
  for (const text of [...openings, tiny]) {
    const old = new SentenceChunker();
    let ms = 0, first: number | undefined, baseline: number | undefined;
    const { speech } = desktop({
      sampleRate: () => sr,
      synth: async () => {
        first ??= ms;
        return { samples: new Float32Array(0), sampleRate: sr, ms: 0 };
      },
    });
    for (let i = 0; i < text.length; i += 4, ms += 24) {
      const delta = text.slice(i, i + 4);
      if (old.push(delta).length) baseline ??= ms;
      speech.push(delta);
    }
    await speech.end();
    assert.equal(speech.spoken.join(" "), text);
    if (text === tiny) assert.equal(speech.spoken.length, 1);
    else {
      assert.equal(speech.spoken.length, 2);
      fixed += baseline ?? ms;
      live += first!;
    }
  }
  t.diagnostic(`Mean time to first chunk at 4 chars / 24 ms, fixed ${Math.round(fixed / openings.length)} ms, live ${Math.round(live / openings.length)} ms`);
  assert.ok(live < fixed * 0.7);
});
