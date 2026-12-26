/**
 * Always-on listening (1.14), with a stand-in recogniser, VAD and speakers (the real mic is never opened): the
 * mode commands, the "is this for Argus?" check, the loudness check, and the voice service taking utterances
 * without the wake word, dropping the room's, not hearing itself, and switching itself off.
 */
import "./virtual-time.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createVoiceService } from "../src/voice/index.ts";
import { alwaysOnCommand, alwaysOnVerdict, speechLevelDb, tooQuiet, type AlwaysOnContext } from "../src/voice/alwayson.ts";
import type { AudioOut, SpeechEngine } from "../src/voice/types.ts";
import type { FallbackVoice } from "../src/voice/windows.ts";
import { defaultSettings } from "../src/settings.ts";
import type { Settings } from "@jarvis/protocol";
import type { Logger } from "../src/util/log.ts";
import { tempDir } from "./tmp-dirs.ts";

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => quiet };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ───────────────────────────── the pure parts ─────────────────────────────

test("alwaysOnCommand: the whole utterance switches the mode; longer requests go to the model", () => {
  for (const t of ["Keep listening.", "keep listening please", "Argus, stay on", "okay Argus keep listening", "Stay awake.", "Always-on mode.", "turn on always on listening", "listen all the time", "start listening"])
    assert.equal(alwaysOnCommand(t), "on", t);
  for (const t of ["Stop listening.", "stop listening now", "Go to sleep.", "Argus, go to sleep", "you can stop listening", "turn off always-on", "switch off always on mode", "that's enough listening", "sleep"])
    assert.equal(alwaysOnCommand(t), "off", t);
  for (const t of ["stop listening to music", "keep listening for the doorbell", "go to sleep mode on my PC", "put the PC to sleep", "what's always on", "listen to this", "stop", ""])
    assert.equal(alwaysOnCommand(t), null, t);
  // The persona's name is dropped like Argus's.
  assert.equal(alwaysOnCommand("Friday, keep listening", "Friday"), "on");
});

const ctx = (over: Partial<AlwaysOnContext> = {}): AlwaysOnContext => ({ named: false, allowLone: false, recent: false, topic: [], ...over });

test("alwaysOnVerdict: requests and questions are taken", () => {
  for (const t of [
    "What's the weather tomorrow?",
    "what time is it",
    "Can you add milk to the shopping list",
    "Turn off the PC in an hour.",
    "Remind me to call mum at six.",
    "Set a timer for ten minutes.",
    "I need a reminder for the dentist",
    "I'd like to know the score",
    "how about Friday instead",
    "okay so play some music",
    "Timer for five minutes.",
    "Is it going to rain?",
    "and also check my email",
    "Let's plan the week.",
  ])
    assert.equal(alwaysOnVerdict(t, ctx()).take, true, t);
});

test("alwaysOnVerdict: the room, noise and closing words are dropped", () => {
  for (const t of [
    "",
    "Um.",
    "Mm-hmm.",
    "yeah yeah",
    "the the the the the",
    "Thanks.",
    "Okay great.",
    "Hello.",
    "And that was the last time I saw him.",
    "He said he'd be home by nine.",
    "The defence has been poor all season.",
    "Stop.",
    "Next.",
  ])
    assert.equal(alwaysOnVerdict(t, ctx()).take, false, t);
});

test("alwaysOnVerdict: context lets more through", () => {
  // The name.
  assert.equal(alwaysOnVerdict("Argus, that was the last time I saw him", ctx({ named: true })).take, true);
  // A conversation going on: a statement answering Argus.
  assert.equal(alwaysOnVerdict("The blue one, the bigger one", ctx({ recent: true })).take, true);
  // Something to control: lone control words and short answers.
  for (const t of ["Stop.", "next", "Yes.", "no thanks"]) assert.equal(alwaysOnVerdict(t, ctx({ allowLone: true })).take, true, t);
  // A reply under way: "stop" and "never mind" end it, but a lone "yeah" from the room isn't queued behind it.
  for (const t of ["Stop.", "Never mind.", "cancel"]) assert.equal(alwaysOnVerdict(t, ctx({ replying: true })).take, true, t);
  for (const t of ["Yeah.", "Next.", "okay"]) assert.equal(alwaysOnVerdict(t, ctx({ replying: true })).take, false, t);
  // Still not a lone filler, or the closing words, with nothing waiting on them.
  assert.equal(alwaysOnVerdict("thanks", ctx({ recent: true })).take, false);
  // Continuing the topic: a word shared with what Argus just said.
  assert.equal(alwaysOnVerdict("The Lisbon flight was cheaper last year.", ctx({ topic: ["Flights to Lisbon start at 89 pounds on Tuesday."] })).take, true);
  assert.equal(alwaysOnVerdict("The Lisbon flight was cheaper last year.", ctx({ topic: ["Your next meeting is at three."] })).take, false);
});

test("loudness: the floor, and far under the user's usual level", () => {
  const tone = (amp: number, s = 0.5) => new Float32Array(Math.round(16000 * s)).map((_, i) => amp * Math.sin(i / 5));
  const loud = speechLevelDb(tone(0.3));
  assert.ok(loud > -15 && loud < -8, `loud ${loud}`);
  assert.ok(speechLevelDb(tone(0.0003)) < -70);
  assert.equal(speechLevelDb(new Float32Array(0)), -120);
  // Below the floor: always too quiet. Above it, with too few of the user's levels known: never.
  assert.equal(tooQuiet(-70, []), true);
  assert.equal(tooQuiet(-50, []), false);
  const usual = [-24, -22, -25, -23, -26, -21];
  assert.equal(tooQuiet(-30, usual), false);
  assert.equal(tooQuiet(-42, usual), false, "the user a few metres away");
  assert.equal(tooQuiet(-50, usual), true, "a TV in the next room");
});

// ───────────────────────────── the voice service ─────────────────────────────

function fallbackVoice(): FallbackVoice {
  const e: SpeechEngine = {
    sampleRate: () => 24000,
    synth: async (_t, _v, _s, isCancelled, onPiece) => {
      if (isCancelled()) return null;
      const x = new Float32Array(Math.round(0.2 * 24000)).map((_, i) => 0.3 * Math.sin(i / 10));
      onPiece?.(x);
      return { samples: x, sampleRate: 24000, ms: 0 };
    },
  };
  return { ...e, available: () => true, voiceName: () => "Zira", warm() {} };
}

interface Seen {
  utterances: { text: string; reason: string }[];
  activations: number;
  alwaysOn: { on: boolean; why: string }[];
  transcribed: number;
  heard: string;
  short: boolean;
  states: string[];
}

function service(opts: { connected?: boolean; settings?: (s: Settings) => void } = {}) {
  const seen: Seen = { utterances: [], activations: 0, alwaysOn: [], transcribed: 0, heard: "", short: false, states: [] };
  const begun: string[] = [];
  const out: AudioOut = {
    connected: () => opts.connected ?? false,
    begin: (id) => void begun.push(id),
    write: () => {},
    end: () => {},
    stop: () => {},
    onPlayed: () => () => {},
  };
  const settings = defaultSettings();
  opts.settings?.(settings);
  const svc = createVoiceService({
    dataDir: tempDir("jv-always-"),
    log: quiet,
    settings: () => settings,
    audioOut: out,
    fallback: fallbackVoice(),
    onState: (s) => void seen.states.push(s),
    onTranscript: () => {},
    onActivate: () => void seen.activations++,
    onUtterance: (text, meta) => void seen.utterances.push({ text, reason: meta.reason }),
    onBargeIn: () => {},
    onAlwaysOn: (on, why) => void seen.alwaysOn.push({ on, why }),
    expectsShortReply: () => seen.short,
  });
  const inner = svc as unknown as {
    stt: unknown;
    frontEnd: unknown;
    vadSpeech: boolean;
    onVad(s: boolean): void;
    checkAlwaysOn(): void;
    checkQuietHours(): void;
    always: { since: number; lastHeard: number } | null;
  };
  inner.stt = {
    ready: () => true, resident: () => true, prepare: async () => true, hold: () => () => {}, setDir() {},
    transcribe: async () => {
      seen.transcribed++;
      return { text: seen.heard, ms: 1 };
    },
    unload() {},
  };
  inner.frontEnd = { vadReady: true, kwsReady: false, configure() {}, setKeywords() {}, push() {}, stop: async () => {} };
  /** Someone says `text` for `ms`, at `amp` (0..1) on the mic: audio frames while the VAD says speech. */
  const say = async (text: string, ms = 700, amp = 0.2) => {
    seen.heard = text;
    // A moment of a quiet room first, so the pre-roll isn't the last speaker's words.
    for (let i = 0; i < 40; i++) svc.pushAudio(new Int16Array(320).fill(1));
    inner.vadSpeech = true;
    inner.onVad(true);
    const frame = new Int16Array(320).map((_, i) => Math.round(amp * 32767 * Math.sin(i / 4)));
    for (let t = 0; t < ms; t += 20) {
      svc.pushAudio(frame);
      await sleep(20);
    }
    inner.vadSpeech = false;
    inner.onVad(false);
    await sleep(60);
  };
  return { svc, seen, say, inner, begun, settings };
}

test("always-on: utterances are taken without the wake word; the room's are dropped", async () => {
  const { svc, seen, say } = service();
  try {
    assert.equal(svc.setAlwaysOn!(true).on, true);
    assert.equal(svc.alwaysOn!(), true);
    assert.deepEqual(seen.alwaysOn, [{ on: true, why: "asked" }]);
    // Nothing is heard until someone speaks.
    assert.equal(svc.state(), "idle");

    await say("What's on my calendar tomorrow?");
    assert.deepEqual(seen.utterances, [{ text: "What's on my calendar tomorrow?", reason: "always" }]);
    assert.equal(seen.activations, 1, "the overlay is shown for a taken utterance, as for the wake word");
    svc.endTurn();

    // The TV: a statement, more than ten seconds after the last exchange.
    const lastTaken = (svc as unknown as { lastTakenAt: number }).lastTakenAt;
    (svc as unknown as { lastTakenAt: number }).lastTakenAt = lastTaken - 60_000;
    await say("And that was the last time anyone saw the money.");
    assert.equal(seen.utterances.length, 1, "a statement from the room isn't taken");
    assert.equal(svc.state(), "idle", "back to listening for the next one");

    // A cough: too short for the recogniser to be asked at all.
    const before = seen.transcribed;
    await say("hm", 40);
    assert.equal(seen.transcribed, before, "no speech recognition for a blip");

    // A closing word.
    await say("Thanks.");
    assert.equal(seen.utterances.length, 1);
  } finally {
    await svc.dispose();
  }
});

test("always-on: a conversation carries statements, but a mistaken take can't keep itself going", async () => {
  const { svc, seen, say } = service();
  const t = svc as unknown as { lastStrongAt: number; lastTakenAt: number; lastSpokeAt: number };
  try {
    svc.setAlwaysOn!(true);
    await say("Which of my two flights is cheaper?");
    svc.endTurn();
    await say("The one on Tuesday, I think.");
    assert.deepEqual(seen.utterances.map((u) => u.text), ["Which of my two flights is cheaper?", "The one on Tuesday, I think."]);
    svc.endTurn();
    // A minute on, with only "conversation" takes since: Argus just spoke, but a statement isn't taken any more.
    t.lastStrongAt -= 61_000;
    t.lastSpokeAt = Date.now() - 2000;
    await say("He never came back after that night.");
    assert.equal(seen.utterances.length, 2);
  } finally {
    await svc.dispose();
  }
});

test("always-on: speech far quieter than the user's is not even transcribed", async () => {
  const { svc, seen, say } = service();
  try {
    svc.setAlwaysOn!(true);
    for (let i = 0; i < 5; i++) {
      await say(`What's the time in city number ${i}?`, 700, 0.2);
      svc.endTurn();
    }
    assert.equal(seen.utterances.length, 5);
    const before = seen.transcribed;
    await say("What's the weather in Leeds?", 700, 0.005);
    assert.equal(seen.transcribed, before, "dropped on loudness, before the recogniser");
    assert.equal(seen.utterances.length, 5);
  } finally {
    await svc.dispose();
  }
});

test("always-on: while Argus speaks it doesn't hear itself; a lone word is taken when something waits on it", async () => {
  const { svc, seen, say } = service({ connected: true });
  try {
    svc.setAlwaysOn!(true);
    await sleep(650); // past the switch-on tone's echo
    const reply = svc.createSpeech({ target: "desktop" });
    reply.push("Here is a long answer that is being spoken right now, sentence after sentence.");
    void reply.end();
    await sleep(80);
    assert.equal(svc.state(), "speaking");
    await say("What's the weather tomorrow?");
    assert.equal(svc.state(), "speaking", "mic speech while Argus talks isn't taken (echo cancellation is off)");
    assert.equal(seen.utterances.length, 0);
    svc.cancel();
    await sleep(700);

    // "Next" alone: dropped, unless a reading (or a yes/no) is waiting on it.
    await say("Next.");
    assert.equal(seen.utterances.length, 0);
    seen.short = true;
    await sleep(650);
    await say("Next.");
    assert.deepEqual(seen.utterances.map((u) => u.text), ["Next."]);
  } finally {
    await svc.dispose();
  }
});

test("always-on: no rising tone per utterance, only the soft 'taken' note", async () => {
  const { svc, begun, say } = service({ connected: true });
  try {
    svc.setAlwaysOn!(true);
    assert.ok(begun.some((id) => id.startsWith("earcon_alwaysOn")), "a tone when switched on from the screen");
    await sleep(650);
    await say("Set a timer for ten minutes.");
    assert.ok(!begun.some((id) => id.startsWith("earcon_wake")), "no wake tone");
    assert.ok(begun.some((id) => id.startsWith("earcon_taken")));
    assert.ok(!begun.some((id) => id.startsWith("earcon_done")));
    svc.endTurn();
    svc.setAlwaysOn!(false);
    assert.ok(begun.some((id) => id.startsWith("earcon_alwaysOff")));
    const n = begun.length;
    svc.setAlwaysOn!(true, { quiet: true });
    assert.equal(begun.length, n, "quiet: switched by voice, a spoken line follows instead");
  } finally {
    await svc.dispose();
  }
});

test("always-on: a reply held for a TV talking on waits at most a few seconds", async () => {
  const { svc, seen, inner } = service();
  try {
    svc.setAlwaysOn!(true);
    svc.setThinking();
    seen.heard = "and in other news the market fell again today after a long week of";
    inner.vadSpeech = true;
    inner.onVad(true);
    const frame = new Int16Array(320).map((_, i) => Math.round(0.2 * 32767 * Math.sin(i / 4)));
    const feed = setInterval(() => svc.pushAudio(frame), 20);
    try {
      assert.equal(svc.state(), "listening");
      const reply = svc.createSpeech({ target: "desktop" });
      reply.push("Done.");
      const t0 = Date.now();
      await reply.end();
      const waited = Date.now() - t0;
      assert.ok(waited >= 3500 && waited < 6000, `the reply waited ${waited} ms`);
      assert.equal(seen.utterances.length, 0, "the TV's words weren't taken");
    } finally {
      clearInterval(feed);
    }
  } finally {
    await svc.dispose();
  }
});

test("always-on: switches off with voice, after the chosen silence, and isn't kept by the room", async () => {
  const a = service({ settings: (s) => (s.voice.alwaysOnOffMinutes = 1) });
  try {
    a.svc.setAlwaysOn!(true);
    a.inner.checkAlwaysOn();
    assert.equal(a.svc.alwaysOn!(), true);
    a.inner.always!.lastHeard -= 61_000;
    a.inner.checkAlwaysOn();
    assert.equal(a.svc.alwaysOn!(), false);
    assert.deepEqual(a.seen.alwaysOn.at(-1), { on: false, why: "silence" });
  } finally {
    await a.svc.dispose();
  }
  const b = service();
  try {
    b.svc.setAlwaysOn!(true);
    b.inner.always!.lastHeard -= 10 * 60 * 60_000;
    b.inner.checkAlwaysOn();
    assert.equal(b.svc.alwaysOn!(), true, "default: never switches itself off");
    b.settings.voice.enabled = false;
    b.svc.applySettings();
    assert.equal(b.svc.alwaysOn!(), false);
    assert.deepEqual(b.seen.alwaysOn.at(-1), { on: false, why: "voice off" });
    assert.match(b.svc.setAlwaysOn!(true).error ?? "", /turned off/);
  } finally {
    await b.svc.dispose();
  }
});

test("always-on stops on quiet entry from the clock, schedule edit or Quiet for an hour", async () => {
  // Review 1.19 #1: applySettings wrote the quiet state itself, so the clock's check never saw quiet hours start and
  // "Quiet for an hour" (a settings patch: announce.quietHours.until) left always-on listening on all night.
  for (const mode of ["clock", "schedule", "temporary"]) {
    const { settings, svc, inner, seen, say, begun } = service({ connected: true });
    const kws: boolean[] = [];
    inner.frontEnd = { vadReady: true, kwsReady: true, configure: (on: boolean) => void kws.push(on), setKeywords() {}, push() {}, stop: async () => {} };
    try {
      svc.setAlwaysOn!(true);
      await sleep(650); // past the switch-on tone
      const tones = begun.length;
      const q = settings.announce!.quietHours;
      if (mode === "temporary") q.until = Date.now() + 3600_000;
      else {
        const hh = new Date().getHours();
        const hour = (n: number) => String(n % 24).padStart(2, "0") + ":00";
        Object.assign(q, { enabled: true, start: hour(hh), end: hour(hh + 2) });
      }
      // A settings change reaches the service through applySettings (core's onSettingsChanged); the clock through its check.
      if (mode === "clock") inner.checkQuietHours();
      else svc.applySettings();
      assert.equal(svc.alwaysOn!(), false, mode);
      assert.deepEqual(seen.alwaysOn.at(-1), { on: false, why: "quiet hours" }, "core hears of it (voice.state is sent again)");
      assert.equal(begun.length, tones, "no switch-off tone when quiet hours start");
      assert.equal(kws.at(-1), false, "the wake word is paused in quiet hours");
      // The clock's next look and any other settings change don't switch anything again.
      const n = seen.alwaysOn.length;
      inner.checkQuietHours();
      svc.applySettings();
      assert.equal(seen.alwaysOn.length, n);
      await say("What's on my calendar tomorrow?");
      assert.equal(seen.utterances.length, 0, "nothing taken without the wake word");
      // Push-to-talk still works in quiet hours.
      svc.ptt(true);
      await say("What's on my calendar tomorrow?");
      svc.ptt(false);
      await sleep(600);
      assert.deepEqual(seen.utterances.map((u) => u.reason), ["ptt"], mode);
      svc.endTurn();
      q.enabled = false;
      delete q.until;
      svc.applySettings();
      inner.checkQuietHours();
      assert.equal(svc.alwaysOn!(), false, "stays off after quiet hours end");
      assert.equal(kws.at(-1), true, "the wake word is back");
    } finally { await svc.dispose(); }
  }
});

test("always-on switched on by hand inside quiet hours isn't switched off by an unrelated settings change", async () => {
  const { settings, svc, inner, seen, say } = service();
  const cfg: string[] = [];
  inner.frontEnd = { vadReady: true, kwsReady: true, configure: (on: boolean, strict: boolean) => void cfg.push(`${on}|${strict}`), setKeywords() {}, push() {}, stop: async () => {} };
  try {
    settings.announce!.quietHours.until = Date.now() + 3600_000;
    svc.applySettings();
    assert.equal(svc.setAlwaysOn!(true).on, true, "an explicit ask is honoured");
    const emitted = { alwaysOn: seen.alwaysOn.length, states: seen.states.length };
    // Second review: every voice-settings change runs applySettings, and the clock's check keeps running.
    for (let i = 0; i < 3; i++) {
      settings.voice.earcons = i % 2 === 0;
      svc.applySettings();
      inner.checkQuietHours();
    }
    assert.equal(svc.alwaysOn!(), true, "only quiet hours *starting* switch it off");
    assert.equal(seen.alwaysOn.length, emitted.alwaysOn, "no always-on change is announced");
    assert.equal(seen.states.length, emitted.states, "voice.state isn't sent again");
    assert.ok(cfg.every((c) => c === "false|false"), "the wake word stays paused (the front end dedups repeats)");
    await say("What's on my calendar tomorrow?");
    assert.deepEqual(seen.utterances.map((u) => u.reason), ["always"], "it still listens");
  } finally { await svc.dispose(); }
});

test("always-on: can't start without speech recognition", async () => {
  const { svc, inner } = service();
  try {
    inner.stt = { ready: () => false, resident: () => false, prepare: async () => false, hold: () => () => {}, setDir() {}, transcribe: async () => ({ text: "", ms: 0 }), unload() {} };
    const r = svc.setAlwaysOn!(true);
    assert.equal(r.on, false);
    assert.match(r.error ?? "", /isn't installed/);
  } finally {
    await svc.dispose();
  }
});

test("a resumable reply admits only matching controls after the conversation window closes", () => {
  for (const words of ["continue", "resume", "Carry on."]) {
    assert.equal(alwaysOnVerdict(words, ctx({ resumable: true })).why, "resume");
  }
  assert.ok(!alwaysOnVerdict("continue", ctx()).take);
  for (const words of ["yes", "next", "cancel"]) assert.ok(!alwaysOnVerdict(words, ctx({ resumable: true })).take);
});
