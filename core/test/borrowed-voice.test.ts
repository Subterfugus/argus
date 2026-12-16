import { test } from "node:test";
import assert from "node:assert/strict";
import { MainVoice } from "../src/satellite/voice.ts";
import { floatToInt16, int16FromWav, wavFromInt16 } from "../src/voice/audio.ts";
import { createVoiceService } from "../src/voice/index.ts";
import type { AudioOut, BorrowedVoice, WavChunk } from "../src/voice/types.ts";
import { defaultSettings } from "../src/settings.ts";
import { createLogger } from "../src/util/log.ts";
import { tempDir } from "./tmp-dirs.ts";

const log = createLogger("test");
const SR = 24000;

function tone(seconds: number, sr = SR): Float32Array {
  const x = new Float32Array(Math.round(seconds * sr));
  for (let i = 0; i < x.length; i++) x[i] = 0.3 * Math.sin((2 * Math.PI * 220 * i) / sr);
  return x;
}
const wav64 = (x: Float32Array, sr = SR) => wavFromInt16(floatToInt16(x), sr).toString("base64");
const tick = () => new Promise((r) => setTimeout(r, 0));

test("int16FromWav reads what wavFromInt16 writes, and nothing else", () => {
  const pcm = floatToInt16(tone(0.1));
  const back = int16FromWav(wavFromInt16(pcm, SR))!;
  assert.equal(back.sampleRate, SR);
  assert.deepEqual([...back.pcm.subarray(0, 50)], [...pcm.subarray(0, 50)]);
  assert.equal(back.pcm.length, pcm.length);
  assert.equal(int16FromWav(wavFromInt16(new Int16Array(0), SR))!.pcm.length, 0);
  assert.equal(int16FromWav(Buffer.from("not a wav file at all, just some text that is long enough")), null);
  const stereo = wavFromInt16(pcm, SR);
  stereo.writeUInt16LE(2, 22);
  assert.equal(int16FromWav(stereo), null);
});

test("main PC voice: a sentence is asked for with voice.speak and its chunks come back as audio", async () => {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  let answer: (v: { streamId: string }) => void = () => {};
  const mv = new MainVoice({
    paired: () => true,
    mainName: () => "Home-PC",
    call: (method, params) => {
      calls.push({ method, params: params as Record<string, unknown> });
      return new Promise((r) => (answer = r as typeof answer));
    },
  });
  assert.equal(mv.remote, true);
  assert.equal(mv.sampleRate(), SR);

  const pieces: number[] = [];
  const done = mv.synth("It's 5 o'clock.", "bm_george", 1.2, () => false, (p) => pieces.push(p.length));
  assert.deepEqual(calls, [{ method: "voice.speak", params: { text: "It's 5 o'clock.", voice: "bm_george", speed: 1.2, chunkMs: 150 } }]);
  // The first chunk can be read off the socket before the call's answer is handled.
  mv.onChunk({ streamId: "tts_1", seq: 0, final: false, sampleRate: SR, wavBase64: wav64(tone(0.5)) });
  mv.onChunk({ streamId: "tts_other", seq: 0, final: false, sampleRate: SR, wavBase64: wav64(tone(0.5)) });
  answer({ streamId: "tts_1" });
  await tick();
  assert.deepEqual(pieces, [SR / 2]);
  // 16 kHz audio is brought to 24 kHz; junk is ignored.
  mv.onChunk({ streamId: "tts_1", seq: 1, final: false, sampleRate: 16000, wavBase64: wav64(tone(0.5, 16000), 16000) });
  mv.onChunk({ streamId: "tts_1", seq: 2, final: false, sampleRate: SR, wavBase64: "AAAA" });
  mv.onChunk({ streamId: "tts_1" });
  mv.onChunk(null);
  mv.onChunk({ streamId: "tts_1", seq: 3, final: true, sampleRate: SR, wavBase64: wav64(new Float32Array(0)) });
  const r = (await done)!;
  assert.deepEqual(pieces, [SR / 2, SR / 2]);
  assert.equal(r.samples.length, SR);
  assert.equal(r.sampleRate, SR);
  // Nothing is kept for a stream that has ended.
  mv.onChunk({ streamId: "tts_1", seq: 4, final: true, sampleRate: SR, wavBase64: wav64(tone(0.1)) });
});

test("main PC voice: a cancelled sentence ends at once, and a dropped link fails the ones in flight", async () => {
  let n = 0;
  const cancels: unknown[] = [];
  const mv = new MainVoice({
    paired: () => true,
    mainName: () => "Home-PC",
    call: async (method, params) => {
      if (method === "voice.cancel") {
        cancels.push(params);
        throw new Error("Unknown method: voice.cancel"); // an older main PC; it must not matter
      }
      return { streamId: `tts_${++n}` } as never;
    },
  });
  let cancelled = false;
  const a = mv.synth("One.", "am_michael", 1, () => cancelled);
  await tick();
  cancelled = true;
  assert.equal(await a, null);
  assert.deepEqual(cancels, [{ streamId: "tts_1" }], "the main PC is told to stop, so its voice is free for the next sentence");

  const b = mv.synth("Two.", "am_michael", 1, () => false);
  await tick();
  mv.linkDown("Can't reach Home-PC right now.");
  await assert.rejects(b, /Can't reach Home-PC/);

  const unreachable = new MainVoice({ paired: () => true, mainName: () => "Home-PC", call: async () => Promise.reject(new Error("Can't reach Home-PC right now.")) });
  await assert.rejects(unreachable.synth("Three.", "am_michael", 1, () => false), /Can't reach Home-PC/);
  const silent = new MainVoice({ paired: () => true, mainName: () => "Home-PC", call: async () => ({}) as never });
  await assert.rejects(silent.synth("Four.", "am_michael", 1, () => false), /didn't start speaking/);
});

function service(borrowed: BorrowedVoice | undefined) {
  const dataDir = tempDir("jv-voice-");
  const played: { begun: number; samples: number; ended: number } = { begun: 0, samples: 0, ended: 0 };
  const audioOut: AudioOut = {
    connected: () => false,
    begin: () => void played.begun++,
    write: (_id, pcm) => void (played.samples += pcm.length / 2),
    end: () => void played.ended++,
    stop: () => {},
    onPlayed: () => () => {},
  };
  const svc = createVoiceService({
    dataDir,
    log,
    settings: () => defaultSettings(),
    audioOut,
    borrowed,
    fallback: null,
    onState: () => {},
    onTranscript: () => {},
    onActivate: () => {},
    onUtterance: () => {},
    onBargeIn: () => {},
  });
  return { svc, played };
}

test("voice service: with no Google key here, a paired PC speaks with the main PC's voice", async () => {
  let paired = true;
  const said: { text: string; voice: string; speed: number }[] = [];
  const borrowed: BorrowedVoice = {
    remote: true,
    available: () => paired,
    sampleRate: () => SR,
    synth: async (text, voice, speed, _c, onPiece) => {
      said.push({ text, voice, speed });
      for (let i = 0; i < 8; i++) onPiece?.(tone(0.1));
      return { samples: tone(0.8), sampleRate: SR, ms: 5 };
    },
  };
  const { svc, played } = service(borrowed);
  try {
    assert.equal(svc.borrowing(), true);
    assert.equal(svc.canSpeak(), true);
    assert.equal(svc.ready(), false, "listening still needs this PC's own wake word and speech recognition");
    const tts = svc.modelsStatus().find((m) => m.id === "tts")!;
    assert.equal(tts.state, "missing");
    assert.equal(tts.borrowed, true);
    assert.ok(svc.modelsStatus().filter((m) => m.id !== "tts").every((m) => !m.borrowed));
    assert.equal(svc.voices().length, 60);

    // A preview: played on this PC's speakers, in the voice and at the rate that were asked for.
    await svc.speak("Good evening. It's 5 o'clock.", { target: "desktop", voice: "bf_erinome", speed: 1.25 });
    assert.deepEqual(said, [
      { text: "Good evening.", voice: "bf_erinome", speed: 1.25 },
      { text: "It's 5 o'clock.", voice: "bf_erinome", speed: 1.25 },
    ]);
    assert.equal(played.begun, 1);
    assert.equal(played.ended, 1);
    // The main PC's audio arrives trimmed and is played as it is: all 1.6 s, plus the pause between sentences.
    assert.ok(played.samples >= 1.6 * SR && played.samples < 2.2 * SR, `about 1.6 s of audio, got ${played.samples} samples`);

    // The same engine feeds a client that asked for WAV chunks: about 0.6 s each, or as small as it asks.
    const chunks: WavChunk[] = [];
    await svc.speak("Hello.", { target: (c) => chunks.push(c) });
    assert.equal(chunks.length, 2);
    assert.equal(chunks.at(-1)!.final, true);
    assert.equal(int16FromWav(chunks[0].wav)!.sampleRate, SR);
    const small: WavChunk[] = [];
    await svc.speak("Hello.", { chunkMs: 150, target: (c) => small.push(c) });
    // Four chunks of 0.2 s as the audio arrives, then the end marker.
    assert.deepEqual(small.map((c) => int16FromWav(c.wav)!.pcm.length / SR), [0.2, 0.2, 0.2, 0.2, 0]);
    assert.deepEqual(small.map((c) => c.final), [false, false, false, false, true]);

    // Stopped midway (another voice's play button): what was queued is dropped.
    const stream = svc.createSpeech({ target: "desktop" });
    stream.push("One. Two. Three. Four. Five.");
    stream.cancel();
    await stream.end();

    // Unpaired again: nothing to speak with until a Google key is saved here.
    paired = false;
    assert.equal(svc.borrowing(), false);
    assert.equal(svc.canSpeak(), false);
    assert.equal(svc.modelsStatus().find((m) => m.id === "tts"), undefined);
    const before = said.length;
    await svc.speak("Hello.", { target: "desktop" });
    assert.equal(said.length, before);
  } finally {
    await svc.dispose();
  }
});

test("voice service: a main PC has no one to borrow from", async () => {
  const { svc } = service(undefined);
  try {
    assert.equal(svc.borrowing(), false);
    assert.equal(svc.canSpeak(), false);
  } finally {
    await svc.dispose();
  }
});
