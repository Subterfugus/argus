/**
 * Turn-taking on this PC's speakers, with a stand-in recogniser and voice: the wake word (or push-to-talk) while
 * Argus is thinking doesn't stop the turn and its reply waits; a command that stops mid-thought gets a moment
 * longer; the open window after a reply; earcons.
 */
import "./virtual-time.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createVoiceService } from "../src/voice/index.ts";
import { SttEngine } from "../src/voice/engines.ts";
import { earcon, EARCON_RATE } from "../src/voice/earcons.ts";
import { endsMidThought, isClosingWord } from "../src/voice/text.ts";
import type { AudioOut, SpeechEngine } from "../src/voice/types.ts";
import type { FallbackVoice } from "../src/voice/windows.ts";
import { defaultSettings } from "../src/settings.ts";
import type { Settings } from "@jarvis/protocol";
import type { Logger } from "../src/util/log.ts";

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => quiet };
const SR = 24000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function fallbackVoice(): FallbackVoice {
  const e: SpeechEngine = {
    sampleRate: () => SR,
    synth: async (_t, _v, _s, isCancelled, onPiece) => {
      if (isCancelled()) return null;
      const x = new Float32Array(Math.round(0.2 * SR)).map((_, i) => 0.3 * Math.sin(i / 10));
      onPiece?.(x);
      return { samples: x, sampleRate: SR, ms: 0 };
    },
  };
  return { ...e, available: () => true, voiceName: () => "Zira", warm() {} };
}

function out(connected: boolean) {
  const begun: string[] = [];
  let samples = 0;
  const o: AudioOut = {
    connected: () => connected,
    begin: (id) => void begun.push(id),
    write: (_id, pcm) => void (samples += pcm.length / 2),
    end: () => {},
    stop: () => {},
    onPlayed: () => () => {},
  };
  return { o, begun, samples: () => samples };
}

interface Harness {
  utterances: { text: string; open?: boolean }[];
  bargeIns: number;
  heard: string;
}

function service(opts: { connected?: boolean; settings?: (s: Settings) => void } = {}) {
  const h: Harness = { utterances: [], bargeIns: 0, heard: "" };
  const a = out(opts.connected ?? false);
  const settings = defaultSettings();
  opts.settings?.(settings);
  const svc = createVoiceService({
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "jv-turns-")),
    log: quiet,
    settings: () => settings,
    audioOut: a.o,
    fallback: fallbackVoice(),
    onState: () => {},
    onTranscript: () => {},
    onActivate: () => {},
    onUtterance: (text, meta) => void h.utterances.push({ text, ...(meta.open ? { open: true } : {}) }),
    onBargeIn: () => void h.bargeIns++,
  });
  (svc as unknown as { stt: unknown }).stt = { ready: () => true, resident: () => true, prepare: async () => true, hold: () => () => {}, setDir() {}, transcribe: async () => ({ text: h.heard, ms: 1 }), unload() {} };
  const inner = svc as unknown as { onVad(s: boolean): void; vadSpeech: boolean; activate(r: "wake" | "ptt"): void };
  const say = async (text: string) => {
    h.heard = text;
    inner.vadSpeech = true;
    inner.onVad(true);
    await sleep(30);
    inner.vadSpeech = false;
    inner.onVad(false);
  };
  return { svc, h, a, say, settings, inner };
}

test("thinking: push-to-talk doesn't stop the turn; its reply waits until the new words are said, then plays", async () => {
  const { svc, h, a } = service();
  try {
    svc.setThinking();
    assert.equal(svc.state(), "thinking");
    svc.ptt(true);
    assert.equal(h.bargeIns, 0, "no barge-in while thinking");
    assert.equal(svc.state(), "listening");
    // The first reply arrives while the user is still talking: held.
    const reply = svc.createSpeech({ target: "desktop" });
    reply.push("Here is the weather.");
    const done = reply.end();
    await sleep(150);
    assert.equal(a.samples(), 0, "nothing plays over the user");
    assert.equal(svc.state(), "listening");
    h.heard = "and add milk to the list";
    await sleep(150);
    svc.ptt(false);
    await sleep(350);
    assert.deepEqual(h.utterances.map((u) => u.text.toLowerCase()), ["and add milk to the list"]);
    await done;
    assert.ok(a.samples() > 0, "the reply played once the user was done");
  } finally {
    await svc.dispose();
  }
});

test("speaking: the wake word still barges in", async () => {
  // Connected speakers: the stream lasts until its audio has played.
  const { svc, h, inner } = service({ connected: true });
  try {
    const reply = svc.createSpeech({ target: "desktop" });
    reply.push("A long answer that is being spoken right now.");
    void reply.end();
    await sleep(60);
    assert.equal(svc.state(), "speaking");
    inner.activate("wake");
    assert.equal(h.bargeIns, 1);
    assert.equal(svc.state(), "listening");
  } finally {
    await svc.dispose();
  }
});

test("a command that stops mid-thought gets a second longer; a complete one is taken at once", async () => {
  const { svc, h, say } = service();
  try {
    svc.endTurn({ followUp: true });
    await say("turn on the");
    await sleep(300);
    assert.equal(h.utterances.length, 0, "\"turn on the\" isn't taken yet");
    h.heard = "turn on the desk lamp";
    await sleep(1000);
    assert.deepEqual(h.utterances.map((u) => u.text.toLowerCase()), ["turn on the desk lamp"]);

    svc.endTurn({ followUp: true });
    await say("what's the time");
    await sleep(100);
    assert.equal(h.utterances.at(-1)?.text.toLowerCase(), "what's the time");
  } finally {
    await svc.dispose();
  }
});

test("open window: after a reply that wasn't a question the mic stays open, and what's heard is marked open", async () => {
  const { svc, h, say } = service();
  try {
    svc.endTurn({ open: true });
    assert.equal(svc.state(), "listening");
    await say("thanks");
    await sleep(100);
    assert.deepEqual(h.utterances.map((u) => ({ ...u, text: u.text.toLowerCase() })), [{ text: "thanks", open: true }]);
    // A question's window isn't "open": the answer goes to the model as it is.
    svc.endTurn({ followUp: true });
    await say("okay");
    await sleep(100);
    assert.equal(h.utterances.at(-1)?.text.toLowerCase(), "okay");
    assert.equal(h.utterances.at(-1)?.open, undefined);
  } finally {
    await svc.dispose();
  }
});

test("earcons: a tone on wake and at the end of listening, one 'on it' per thinking stint; none when turned off", async () => {
  const on = service({ connected: true });
  try {
    on.svc.ptt(true);
    assert.ok(on.a.begun.some((id) => id.startsWith("earcon_wake")));
    on.h.heard = "what's on today";
    await sleep(300);
    on.svc.ptt(false);
    await sleep(350);
    assert.ok(on.a.begun.some((id) => id.startsWith("earcon_done")));
    on.svc.setThinking();
    on.svc.workingCue?.();
    on.svc.workingCue?.();
    assert.equal(on.a.begun.filter((id) => id.startsWith("earcon_working")).length, 1);
  } finally {
    await on.svc.dispose();
  }
  const off = service({ connected: true, settings: (s) => (s.voice.earcons = false) });
  try {
    off.svc.ptt(true);
    off.svc.setThinking();
    off.svc.workingCue?.();
    assert.deepEqual(off.a.begun, []);
  } finally {
    await off.svc.dispose();
  }
  // Short and quiet.
  for (const k of ["wake", "done", "working"] as const) {
    const pcm = earcon(k);
    assert.ok(pcm.length / EARCON_RATE <= 0.31, `${k} is short`);
    const peak = pcm.reduce((m, x) => Math.max(m, Math.abs(x)), 0) / 32768;
    assert.ok(peak > 0.03 && peak < 0.2, `${k} peak ${peak}`);
  }
});

test("endsMidThought and isClosingWord", () => {
  for (const t of ["Turn on the", "Turn on the.", "remind me to", "add eggs and", "set a timer for", "what's the weather in London, um", "call my", "so I was thinking,", "play something by…", "um"])
    assert.equal(endsMidThought(t), true, t);
  for (const t of ["Turn on the lamp.", "Turn it on", "I think so", "What's the time?", "stop", "okay then", "", "the"])
    assert.equal(endsMidThought(t), false, t);
  for (const t of ["Thanks.", "thank you", "Okay, thanks!", "great thanks argus", "that's all", "no thanks", "Perfect.", "cheers", "okay", "nothing else"])
    assert.equal(isClosingWord(t), true, t);
  for (const t of ["thanks, and what about tomorrow", "okay, turn it off", "no, the other one", "what's the time", "great, now book it"])
    assert.equal(isClosingWord(t), false, t);
});

// ── The recogniser loaded on demand (SttEngine): the first request after it was dropped waits for it ──

function coldStt(h: Harness, loadMs: number) {
  const loads = { n: 0 };
  const stt = new SttEngine(quiet, {
    create: async () => {
      loads.n++;
      await sleep(loadMs);
      return { decode: async () => h.heard, close() {} };
    },
  });
  stt.setDir("models/stt");
  return { stt, loads };
}

test("cold recogniser: a wake word listens at once while it loads, is checked, and the words said meanwhile are kept", async () => {
  const { svc, h, inner } = service();
  const { stt, loads } = coldStt(h, 2500);
  const x = inner as unknown as { stt: unknown; onWake(k: string, strict: boolean): void; capture: { buf: { length: number } } | null };
  x.stt = stt;
  svc.applySettings();
  try {
    for (let i = 0; i < 300; i++) svc.pushAudio(new Int16Array(320).fill(1)); // 6 s of room
    assert.equal(svc.state(), "idle", "installed but not loaded is still idle, not off");
    assert.equal(stt.resident(), false);
    h.heard = "hey argus turn off the lights";
    inner.vadSpeech = true;
    x.onWake("hey argus", false);
    assert.equal(svc.state(), "listening", "the tone and listening come at once, as when it was loaded");
    for (let i = 0; i < 125; i++) svc.pushAudio(new Int16Array(320).fill(1)); // 2.5 s of the user talking
    await sleep(2600);
    assert.equal(loads.n, 1);
    assert.equal(svc.state(), "listening", "the name was heard: still listening");
    // 2 s before the wake word + what was said while it loaded.
    assert.ok(x.capture && x.capture.buf.length >= 4.4 * 16000, `pre-roll ${x.capture?.buf.length}`);
    inner.vadSpeech = false;
    inner.onVad(false);
    await sleep(100);
    assert.deepEqual(h.utterances.map((u) => u.text.toLowerCase()), ["turn off the lights"]);
  } finally {
    await svc.dispose();
  }
});

test("cold recogniser: a wake word without the name is still rejected after the load", async () => {
  const { svc, h, inner } = service();
  const { stt } = coldStt(h, 2000);
  const x = inner as unknown as { stt: unknown; onWake(k: string, strict: boolean): void };
  x.stt = stt;
  svc.applySettings();
  try {
    h.heard = "and the weather tonight";
    x.onWake("hey argus", false);
    assert.equal(svc.state(), "listening");
    await sleep(2200);
    assert.equal(svc.state(), "idle", "stopped listening once the check found no name");
    await sleep(8000);
    assert.equal(h.utterances.length, 0, "nothing it heard reached the chat");
  } finally {
    await svc.dispose();
  }
});

test("cold recogniser: push-to-talk listens at once and the load runs while the user speaks", async () => {
  const { svc, h, inner } = service();
  const { stt, loads } = coldStt(h, 1500);
  (inner as unknown as { stt: unknown }).stt = stt;
  try {
    svc.ptt(true);
    assert.equal(svc.state(), "listening");
    await sleep(10);
    assert.equal(loads.n, 1, "loading started on the key press");
    h.heard = "what's on my calendar";
    await sleep(1200);
    svc.ptt(false);
    await sleep(800);
    assert.deepEqual(h.utterances.map((u) => u.text.toLowerCase()), ["what's on my calendar"]);
    assert.equal(loads.n, 1);
  } finally {
    await svc.dispose();
  }
});

test("always-on keeps the recogniser loaded; switching it off lets it go after the idle time", async () => {
  const { svc, h, inner } = service();
  const { stt } = coldStt(h, 500);
  const x = inner as unknown as { stt: unknown; frontEnd: unknown };
  x.stt = stt;
  x.frontEnd = { vadReady: true, kwsReady: false, configure() {}, setKeywords() {}, push() {}, stop: async () => {} };
  try {
    assert.equal(svc.setAlwaysOn!(true).on, true);
    await sleep(600);
    assert.equal(stt.resident(), true, "loaded as soon as always-on is on");
    await sleep(30 * 60_000);
    assert.equal(stt.resident(), true, "kept while always-on is on");
    svc.setAlwaysOn!(false, { quiet: true });
    await sleep(11 * 60_000);
    assert.equal(stt.resident(), false, "dropped 10 minutes after");
  } finally {
    await svc.dispose();
  }
});
