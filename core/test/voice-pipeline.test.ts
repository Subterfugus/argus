/**
 * The speech pipeline and the voice service with stand-in voices: the sentence before a tool, the
 * playback clock across gaps, the Windows fallback (no key, a failing Google voice, a lost main PC),
 * notices, "say that again", and the wake word worker coming back after a crash.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { SpeechImpl, type SpeechHost } from "../src/voice/speech.ts";
import { createVoiceService } from "../src/voice/index.ts";
import { frontEndRestartDelay } from "../src/voice/service.ts";
import { FrontEnd, type FrontEndWorker } from "../src/voice/frontend.ts";
import type { AudioOut, BorrowedVoice, SpeechEngine, VoiceNotice, WavChunk } from "../src/voice/types.ts";
import type { FallbackVoice } from "../src/voice/windows.ts";
import { floatToInt16, wavFromInt16 } from "../src/voice/audio.ts";
import { defaultSettings } from "../src/settings.ts";
import type { Logger } from "../src/util/log.ts";
import { tempDir } from "./tmp-dirs.ts";

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => quiet };
const SR = 24000;
const KEY = "AIzaSyTESTtestTESTtestTESTtest1234";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function tone(seconds: number): Float32Array {
  const x = new Float32Array(Math.round(seconds * SR));
  for (let i = 0; i < x.length; i++) x[i] = 0.3 * Math.sin((2 * Math.PI * 220 * i) / SR);
  return x;
}

/** A voice that says each sentence as `seconds` of tone, after `delay(text)` ms, or fails with `fail(text)`. */
function fakeVoice(opts: { seconds?: number; delay?: (t: string) => number; fail?: (t: string) => Error | null; remote?: boolean } = {}) {
  const said: string[] = [];
  const e: SpeechEngine = {
    remote: opts.remote,
    sampleRate: () => SR,
    synth: async (text, _v, _s, isCancelled, onPiece) => {
      said.push(text);
      const d = opts.delay?.(text) ?? 0;
      if (d) await sleep(d);
      const err = opts.fail?.(text);
      if (err) throw err;
      if (isCancelled()) return null;
      const x = tone(opts.seconds ?? 0.2);
      onPiece?.(x);
      return { samples: x, sampleRate: SR, ms: d };
    },
  };
  return { e, said };
}

function fakeFallback(seconds = 0.2) {
  const v = fakeVoice({ seconds });
  const fb: FallbackVoice = { ...v.e, available: () => true, voiceName: () => "Zira", warm() {} };
  return { fb, said: v.said };
}

function audioOut(connected = false) {
  const played = { begun: 0, samples: 0, ended: 0, writes: [] as number[] };
  const out: AudioOut = {
    connected: () => connected,
    begin: () => void played.begun++,
    write: (_id, pcm) => {
      played.samples += pcm.length / 2;
      played.writes.push(performance.now());
    },
    end: () => void played.ended++,
    stop: () => {},
    onPlayed: () => () => {},
  };
  return { out, played };
}

function host(tts: SpeechEngine, over: Partial<SpeechHost> = {}): SpeechHost {
  return {
    log: quiet,
    audioOut: audioOut().out,
    pickTts: () => tts,
    synthFailed: () => null,
    synthOk() {},
    defaultVoice: () => "bm_charon",
    defaultSpeed: () => 1,
    acquirePlayback: async () => {},
    onSpeakingStart() {},
    onSpeakingEnd() {},
    waitPlayed: async () => {},
    ...over,
  };
}

test("speech: commit() speaks the sentence before a tool at once, not after the tool", async () => {
  const v = fakeVoice();
  const s = new SpeechImpl(host(v.e), { target: "desktop" });
  s.push("Sure, let me check the fan.");
  await sleep(20);
  assert.deepEqual(v.said, [], "without a commit the last period waits for more text");
  s.commit();
  await sleep(20);
  assert.deepEqual(v.said, ["Sure, let me check the fan."]);
  s.push(" It's on.");
  await s.end();
  assert.deepEqual(v.said, ["Sure, let me check the fan.", "It's on."]);
  assert.deepEqual(s.spoken, ["Sure, let me check the fan.", "It's on."]);
});

test("speech: only the next two sentences are fetched ahead, so a cut-short reply hasn't fetched the rest", async () => {
  const v = fakeVoice({ delay: (t) => (t.startsWith("One") ? 150 : 0) });
  const ahead: string[] = [];
  v.e.prefetch = (text) => void ahead.push(text);
  const s = new SpeechImpl(host(v.e), { target: "desktop" });
  const lines = ["One is the first sentence of this reply.", "Two is the sentence that comes next.", "Three is the sentence after that one.", "Four is a sentence that comes later.", "Five is the very last sentence here."];
  s.push(lines.join(" ") + " ");
  s.commit();
  await sleep(50);
  assert.deepEqual(v.said, [lines[0]]);
  // (Later sentences are grouped into longer chunks; what counts is how many chunks wait fetched.)
  assert.equal(ahead.length, 2, "two chunks ahead while the first is being said");
  const before = [...ahead];
  s.cancel();
  await sleep(200);
  assert.deepEqual(ahead, before, "a stop leaves the rest unfetched");
  assert.ok(!ahead.some((t) => t.includes("Five")), "the last sentence was never fetched");
});

test("speech: the playback clock skips time when nothing was playing", async () => {
  // Sentence one is 0.2 s; sentence two takes 600 ms to arrive (a slow voice, or a tool in between).
  const v = fakeVoice({ seconds: 0.2, delay: (t) => (t.startsWith("Second") ? 600 : 0) });
  let positionAtSecond = -1;
  let remaining = -1;
  const a = audioOut();
  let s!: SpeechImpl;
  const write = a.out.write;
  a.out.write = (id, pcm) => {
    if (positionAtSecond < 0 && s.timeline.length === 2) positionAtSecond = s.positionMs();
    write(id, pcm);
  };
  s = new SpeechImpl(
    host(v.e, {
      audioOut: a.out,
      waitPlayed: async (_id, rem) => {
        remaining = rem();
      },
    }),
    { target: "desktop" },
  );
  s.push("First sentence here. Second sentence here.");
  await s.end();
  // When the second sentence starts, the speakers have played the first one (0.2 s) and waited; the
  // position is the audio played, not the 0.6 s of wall time.
  assert.ok(positionAtSecond >= 150 && positionAtSecond <= 260, `position ${positionAtSecond}`);
  const [one, two] = s.timeline;
  assert.ok(one.endMs <= two.startMs, "the second sentence starts after the first ends");
  assert.ok(two.startMs - one.endMs >= 100, "the pause between them is before the second sentence, not part of it");
  // What's left to wait for at the end is the second sentence (≈0.2 s), plus the grace for the played report.
  assert.ok(remaining >= 2000 && remaining <= 2000 + 500, `remaining ${remaining}`);
});

test("waitPlayed waits for audio that started late, and ends on the played report", async () => {
  const listeners: ((id: string) => void)[] = [];
  const out: AudioOut = { ...audioOut(true).out, onPlayed: (cb) => (listeners.push(cb), () => {}) };
  const svc = createVoiceService({ ...deps(), audioOut: out, fallback: null });
  await svc.init();
  const impl = svc as unknown as { waitPlayed(id: string, rem: () => number, c: () => boolean): Promise<void> };
  // The first estimate says 100 ms; by then the audio turned out to start late and 300 ms more are owed.
  const t0 = performance.now();
  let endAt = t0 + 100;
  setTimeout(() => (endAt = t0 + 300), 80);
  await impl.waitPlayed("a", () => endAt - performance.now(), () => false);
  assert.ok(performance.now() - t0 >= 280, "it waited for the late audio");
  const t1 = performance.now();
  const w = impl.waitPlayed("b", () => 5000, () => false);
  setTimeout(() => listeners.forEach((l) => l("b")), 30);
  await w;
  assert.ok(performance.now() - t1 < 500);
  await svc.dispose();
});

test("a lost played report doesn't leave Argus speaking: the wait ends by itself, however late its ticks come", async () => {
  const svc = createVoiceService({ ...deps(), audioOut: audioOut(true).out, fallback: null });
  await svc.init();
  const impl = svc as unknown as { waitPlayed(id: string, rem: () => number, c: () => boolean): Promise<void> };
  const within = (p: Promise<unknown>, ms: number) => Promise.race([p.then(() => "ended"), sleep(ms).then(() => "still waiting")]);
  // Ticks more than 50 ms apart (a busy PC): each one used to put the deadline off again, for ever.
  const busy = setInterval(() => {
    for (const t = performance.now(); performance.now() - t < 70; );
  }, 1);
  const endAt = performance.now() + 100;
  const late = await within(impl.waitPlayed("late", () => endAt - performance.now(), () => false), 1500);
  clearInterval(busy);
  // A real stream of 0.2 s: its own "time left" has to run out too (it used to stay at the 2 s grace).
  const t0 = performance.now();
  const v = fakeVoice({ seconds: 0.2 });
  const s = new SpeechImpl(host(v.e, { audioOut: audioOut(true).out, waitPlayed: (id, rem, c) => impl.waitPlayed(id, rem, c) }), { target: "desktop" });
  s.push("Only sentence here.");
  const real = await within(s.end(), 4000);
  const took = performance.now() - t0;
  await svc.dispose();
  assert.equal(late, "ended");
  assert.equal(real, "ended");
  assert.ok(took >= 2000, `the report still gets its 2 s of grace (${took})`);
});

function deps(over: Record<string, unknown> = {}) {
  const dataDir = tempDir("jv-pipe-");
  const notices: VoiceNotice[] = [];
  return {
    dataDir,
    log: quiet,
    settings: () => defaultSettings(),
    audioOut: audioOut().out,
    notify: (n: VoiceNotice) => notices.push(n),
    notices,
    onState: () => {},
    onTranscript: () => {},
    onActivate: () => {},
    onUtterance: () => {},
    onBargeIn: () => {},
    ...over,
  };
}

type Google = { fetchImpl: typeof fetch; setKey(k: string): void; status(): { chars: number } };
function googleOf(svc: unknown): Google {
  return (svc as { google: Google }).google;
}
function stubGoogle(svc: unknown, answer: (text: string) => Response | Error) {
  const sent: string[] = [];
  const g = googleOf(svc);
  g.fetchImpl = (async (url: string, init?: RequestInit) => {
    if (String(url).includes("/voices")) return new Response(JSON.stringify({ voices: [{ name: "en-GB-Chirp3-HD-Charon" }] }), { status: 200 });
    const text = JSON.parse(String(init?.body)).input.text as string;
    sent.push(text);
    const r = answer(text);
    if (r instanceof Error) throw r;
    return r;
  }) as typeof fetch;
  return sent;
}
const googleAudio = () => new Response(JSON.stringify({ audioContent: wavFromInt16(floatToInt16(tone(0.2)), SR).toString("base64") }), { status: 200 });
const offline = () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }) });

test("fallback: with no Google key and no main PC, this PC's speakers use the Windows voice (a phone doesn't)", async () => {
  const { fb, said } = fakeFallback();
  const a = audioOut();
  const d = deps({ fallback: fb, audioOut: a.out });
  const svc = createVoiceService(d);
  try {
    assert.equal(svc.canSpeak(), false);
    assert.equal(svc.canSpeakHere(), true);
    await svc.speak("Good evening. The fan is on.", { target: "desktop" });
    assert.deepEqual(said, ["Good evening.", "The fan is on."]);
    assert.ok(a.played.samples > 0.35 * SR);
    assert.equal(d.notices.length, 1);
    assert.equal(d.notices[0].title, "Speaking with the Windows voice");
    assert.match(d.notices[0].body, /No Google voice key/);
    assert.equal(d.notices[0].to, "pc");
    const st = svc.googleStatus();
    assert.equal(st.speaking, "windows");
    assert.equal(st.windowsVoice, "Zira");
    assert.match(st.fallbackReason ?? "", /No Google voice key/);
    // Again: no second notice.
    await svc.speak("Still here.", { target: "desktop" });
    assert.equal(d.notices.length, 1);
    // A phone's audio isn't made with the Windows voice (the phone has its own).
    const chunks: WavChunk[] = [];
    const before = said.length;
    await svc.speak("For the phone.", { target: (c) => chunks.push(c) });
    assert.equal(said.length, before);
  } finally {
    await svc.dispose();
  }
});

test("fallback: a Google sentence that fails mid-reply is said with the Windows voice, which keeps going for a while", async () => {
  const { fb, said } = fakeFallback();
  const d = deps({ fallback: fb });
  const svc = createVoiceService(d);
  try {
    // The network goes down as the second sentence is asked for.
    let down = false;
    const sent = stubGoogle(svc, (t) => ((down ||= t.startsWith("Two")) ? offline() : googleAudio()));
    await svc.setGoogleKey(KEY);
    assert.equal(svc.googleStatus().speaking, "google");
    await svc.speak("One is here. Two is here. Three is here. Four is here.", { target: "desktop" });
    // "One" by Google; "Two" fails (tried twice: nothing left the PC) and is said by Windows; the rest stay on
    // Windows while Google is held, without waiting on it again. (Four may have been fetched ahead once.)
    assert.equal(sent[0], "One is here.");
    assert.equal(sent.filter((t) => t.startsWith("Two")).length, 2);
    assert.ok(sent.filter((t) => t.startsWith("Four")).length <= 2);
    assert.deepEqual(said, ["Two is here. Three is here.", "Four is here."]);
    assert.equal(googleOf(svc).status().chars, "One is here.".length, "the failed sentence wasn't counted");
    assert.equal(d.notices.length, 1);
    assert.match(d.notices[0].body, /can't be reached/);
    assert.match(d.notices[0].body, /goes back to the Google voice by itself/);
    const st = svc.googleStatus();
    assert.equal(st.speaking, "windows");
    assert.match(st.fallbackReason ?? "", /can't be reached/);
  } finally {
    await svc.dispose();
  }
});

test("fallback: without it (a phone's audio), a failure is told once and the sentence skipped", async () => {
  const d = deps({ fallback: null });
  const svc = createVoiceService(d);
  try {
    stubGoogle(svc, () => new Response(JSON.stringify({ error: { message: "Cloud Text-to-Speech API has not been used in project 1 before or it is disabled." } }), { status: 403 }));
    await svc.setGoogleKey(KEY).catch(() => {});
    googleOf(svc).setKey(KEY);
    const chunks: WavChunk[] = [];
    await svc.speak("Hello there. And again.", { target: (c) => chunks.push(c) });
    await svc.speak("Once more.", { target: (c) => chunks.push(c) });
    assert.equal(d.notices.length, 1, "once per cause");
    assert.equal(d.notices[0].title, "Argus couldn't speak");
    assert.match(d.notices[0].body, /turned off/);
    assert.ok(chunks.every((c) => c.final), "only end markers, no audio");
  } finally {
    await svc.dispose();
  }
});

test("fallback: a paired PC that can't reach the main PC's voice speaks with its own", async () => {
  const { fb, said } = fakeFallback();
  let up = false;
  const main = fakeVoice({ remote: true, fail: () => (up ? null : new Error("Can't reach Home-PC right now.")) });
  const borrowed: BorrowedVoice = { ...main.e, remote: true, available: () => true };
  const d = deps({ fallback: fb, borrowed });
  const svc = createVoiceService(d);
  try {
    assert.equal(svc.borrowing(), true);
    await svc.speak("Hello. It's me.", { target: "desktop" });
    assert.deepEqual(main.said, ["Hello."], "the main PC is asked once, then left alone for a while");
    assert.deepEqual(said, ["Hello.", "It's me."]);
    assert.match(d.notices[0].body, /Can't reach Home-PC/);
    assert.match(d.notices[0].body, /main PC's voice/);
    // A main PC that answers with no audio at all also counts as a failure.
    const empty: BorrowedVoice = { remote: true, available: () => true, sampleRate: () => SR, synth: async () => ({ samples: new Float32Array(0), sampleRate: SR, ms: 1 }) };
    const { fb: fb2, said: said2 } = fakeFallback();
    const svc2 = createVoiceService(deps({ fallback: fb2, borrowed: empty }));
    await svc2.speak("Anyone there?", { target: "desktop" });
    assert.deepEqual(said2, ["Anyone there?"]);
    await svc2.dispose();
  } finally {
    await svc.dispose();
  }
});

test("allowance: a notice at 80% (not spoken), with the reset day", async () => {
  const d = deps({ fallback: null });
  fs.mkdirSync(path.join(d.dataDir, "voice"), { recursive: true });
  const { billingMonth, MONTHLY_CAP } = await import("../src/voice/google.ts");
  fs.writeFileSync(path.join(d.dataDir, "voice", "google-usage.json"), JSON.stringify({ month: billingMonth(), chars: Math.floor(MONTHLY_CAP * 0.8) - 3 }));
  const svc = createVoiceService(d);
  try {
    stubGoogle(svc, () => googleAudio());
    await svc.setGoogleKey(KEY);
    await svc.speak("Hello there.", { target: "desktop" });
    assert.equal(d.notices.length, 1);
    assert.match(d.notices[0].title, /80% of this month's characters/);
    assert.match(d.notices[0].body, /resets on [A-Z][a-z]+ 1\./);
  } finally {
    await svc.dispose();
  }
});

test("say that again: the last reply is replayed from the cache, without the model or new characters", async () => {
  const utterances: string[] = [];
  const a = audioOut();
  const d = deps({ fallback: null, audioOut: a.out, onUtterance: (t: string) => utterances.push(t) });
  const svc = createVoiceService(d);
  try {
    const sent = stubGoogle(svc, () => googleAudio());
    await svc.setGoogleKey(KEY);
    const reply = svc.createSpeech({ target: "desktop" });
    // Streamed in pieces, so the chunks are cut differently than the whole text would be.
    for (const piece of ["It's 21 degrees", " and sunny. Wind is light. ", "Rain later, around 6pm."]) reply.push(piece);
    await reply.end();
    const charsBefore = googleOf(svc).status().chars;
    const sentBefore = sent.length;
    const writesBefore = a.played.samples;
    // A push-to-talk "say that again".
    let heard = "say that again";
    (svc as unknown as { stt: unknown }).stt = { ready: () => true, resident: () => true, prepare: async () => true, hold: () => () => {}, setDir() {}, transcribe: async () => ({ text: heard, ms: 1 }), unload() {} };
    svc.ptt(true);
    await sleep(300);
    svc.ptt(false);
    await sleep(500);
    assert.deepEqual(utterances, [], "the model wasn't asked");
    assert.equal(sent.length, sentBefore, "nothing new was sent to Google");
    assert.equal(googleOf(svc).status().chars, charsBefore);
    assert.ok(a.played.samples - writesBefore >= 0.5 * SR, "the reply was played again");
    // Anything more goes to the model.
    heard = "say that again in French";
    svc.ptt(true);
    await sleep(300);
    svc.ptt(false);
    await sleep(400);
    assert.deepEqual(utterances.map((u: string) => u.toLowerCase()), ["say that again in french"]);
  } finally {
    await svc.dispose();
  }
});

test("wake word worker: a crash clears ready and is reported; a stop isn't", async () => {
  const workers: (EventEmitter & FrontEndWorker)[] = [];
  const spawn = () => {
    const w = Object.assign(new EventEmitter(), {
      postMessage(m: { t?: string }) {
        if (m?.t === "init") setImmediate(() => w.emit("message", { t: "ready", vad: true, kws: true }));
      },
      terminate: async () => (setImmediate(() => w.emit("exit", 1)), 1),
      unref() {},
    }) as EventEmitter & FrontEndWorker;
    workers.push(w);
    return w;
  };
  const exits: string[] = [];
  const events: string[] = [];
  const fe = new FrontEnd({ log: quiet, cacheDir: tempDir("jv-fe-"), models: { vad: "vad.onnx", kws: null }, keywords: { sensitivity: 0.5, bareName: false }, onEvent: e => events.push(e.t), onExit: (w) => exits.push(w), spawn });
  assert.deepEqual(await fe.start(), { vad: true, kws: true });
  assert.equal(fe.vadReady, true);
  // A reset can overtake events posted by the old microphone.
  fe.reset();
  workers[0].emit("message", { t: "wake", epoch: 0 });
  workers[0].emit("message", { t: "vad", epoch: 0 });
  workers[0].emit("message", { t: "vad", epoch: 1 });
  assert.deepEqual(events, ["ready", "vad"]);
  workers[0].emit("exit", 134);
  assert.equal(fe.vadReady, false);
  assert.equal(fe.kwsReady, false);
  assert.equal(fe.running(), false);
  assert.deepEqual(exits, ["exited (code 134)"]);
  // Stopped on purpose: not a crash.
  const fe2 = new FrontEnd({ log: quiet, cacheDir: tempDir("jv-fe-"), models: { vad: "vad.onnx", kws: null }, keywords: { sensitivity: 0.5, bareName: false }, onEvent: () => {}, onExit: (w) => exits.push(w), spawn });
  await fe2.start();
  await fe2.stop();
  await sleep(10);
  assert.deepEqual(exits, ["exited (code 134)"]);
  // Restarts wait longer after each crash in a row.
  assert.deepEqual([1, 2, 3, 6, 7, 8, 20].map(frontEndRestartDelay), [1000, 2000, 4000, 32000, 60000, 300000, 300000]);
});
