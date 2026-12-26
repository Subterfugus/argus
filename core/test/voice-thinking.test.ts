/** Simulated desktop speakers, local status voice, and a distinct mock answer synthesizer. */
import "./virtual-time.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultSettings } from "../src/settings.ts";
import type { Logger } from "../src/util/log.ts";
import { createVoiceService } from "../src/voice/service.ts";
import { THINKING_LINE } from "../src/voice/thinking.ts";
import { VoiceLatency } from "../src/voice/realtime.ts";
import { tempDir } from "./tmp-dirs.ts";

const log: Logger = { child: () => log, debug() {}, info() {}, warn() {}, error() {} };
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

function rig() {
  const settings = defaultSettings();
  const listeners = new Set<(id: string) => void>();
  const events: string[] = [];
  const local: string[] = [], answers: string[] = [], frames: number[] = [];
  const state = { connected: true, shortReply: false, slow: 0, delayAnswer: 0, fail: false, installed: true, interrupted: 0, transcript: "" };
  const svc = createVoiceService({
    dataDir: tempDir("voice-thinking-"), settings: () => settings, log,
    onState() {}, onActivate() {}, onBargeIn() { state.interrupted++; }, onUtterance() {}, onTranscript() {},
    expectsShortReply: () => state.shortReply,
    audioOut: {
      connected: () => state.connected,
      onPlayed(cb) { listeners.add(cb); return () => listeners.delete(cb); },
      begin: id => events.push(id), stop: () => events.push("stop"),
      write: (_id, pcm) => frames.push(pcm.length), end: () => events.push("end"),
    },
    borrowed: {
      available: () => true, remote: true, sampleRate: () => 24000,
      async synth(text, _voice, _speed, cancelled, piece) {
        answers.push(text);
        if (state.delayAnswer) await sleep(state.delayAnswer);
        if (cancelled()) return null;
        const samples = new Float32Array(24000).fill(0.1);
        piece?.(samples);
        return { samples, sampleRate: 24000, ms: 0 };
      },
    },
    fallback: {
      available: () => state.installed, sampleRate: () => 24000, voiceName: () => "mock", warm() {},
      async synth(text) {
        local.push(text);
        if (state.fail) throw new Error("no local voice");
        if (state.slow) await sleep(state.slow); // Deliberately ignores abort.
        return { samples: new Float32Array(48000).fill(0.2), sampleRate: 24000, ms: 0 };
      },
    },
  });
  const inner = svc as unknown as {
    stt: unknown;
    ownEcho(text: string, since: number): boolean;
    onFrontEnd(e: { t: "vad"; speech: boolean; at: number }): void;
    interruptReply(): void;
    lastSpoken: unknown;
  };
  inner.stt = { ready: () => true, prepare: async () => true, resident: () => true, unload() {},
    transcribe: async () => ({ text: state.transcript, ms: 1 }) };
  svc.applySettings();
  function start() {
    const c = new AbortController();
    svc.setThinking(c.signal);
    return c;
  }
  return { svc, inner, start, state, settings, local, answers, events, frames, listeners };
}

test("the fixed line starts once at two seconds and stays out of reply, repeat and follow-up state", async t => {
  const { svc, inner, start, local, answers, events, frames, listeners } = rig();
  t.after(() => svc.dispose());
  const turn = start();
  await sleep(1999);
  assert.deepEqual(events, []);
  await sleep(1);
  assert.deepEqual(events, ["thinking_1", "end"]);
  assert.deepEqual(local, ["I’m thinking about this one for a moment."]);
  assert.deepEqual(answers, []);
  assert.equal(frames.length, 20);
  assert.ok(frames.every(n => n === 4800));
  assert.equal(svc.state(), "thinking");
  assert.equal(inner.lastSpoken, null);
  assert.ok(inner.ownEcho("I'm thinking", Date.now()));
  assert.ok(inner.ownEcho(THINKING_LINE, Date.now()));
  assert.ok(!inner.ownEcho("stop", Date.now()));
  assert.ok(!inner.ownEcho("one", Date.now()));
  assert.ok(!inner.ownEcho("stop thinking about this one", Date.now()));
  for (const cb of listeners) cb("thinking_1");
  assert.equal(listeners.size, 0);
  svc.workingCue?.();
  svc.setThinking(turn.signal);
  await sleep(4500);
  assert.deepEqual(events, ["thinking_1", "end"]);
  assert.equal(svc.state(), "thinking");
  svc.endTurn();
  assert.equal(svc.state(), "idle");
  assert.equal(svc.resumeReply?.(), false);
  start();
  await sleep(2010);
  assert.deepEqual(events.slice(-2), ["thinking_2", "end"]);
  assert.equal(local.length, 1, "second turn reuses the local PCM");
});

test("a pending answer can be slow to synthesize, then own the speakers immediately", async t => {
  const { svc, state, start, answers, events } = rig();
  t.after(() => svc.dispose());
  const turn = start();
  const stages: string[] = [];
  state.delayAnswer = 2300;
  const stream = svc.createSpeech({ target: "desktop", resumable: true, latency: new VoiceLatency(1, e => stages.push(e.stage)) });
  stream.push("The real answer.");
  const done = stream.end();
  await sleep(2100);
  assert.deepEqual(events, ["thinking_1", "end"]);
  assert.ok(!stages.includes("output"));
  await sleep(220);
  assert.deepEqual(answers, ["The real answer."]);
  assert.deepEqual(events.slice(0, 3), ["thinking_1", "end", "stop"]);
  assert.ok(stages.includes("output"));
  assert.equal(svc.state(), "speaking");
  turn.abort();
  assert.equal(events.filter(x => x === "stop").length, 1);
  svc.cancel();
  await done;
});

test("the cue’s transcript cannot interrupt the answer, but the user can", async t => {
  const { svc, state, inner, start, settings, events } = rig();
  t.after(() => svc.dispose());
  settings.voice.echoCancel = settings.voice.talkOver = true;
  svc.applySettings();
  start();
  await sleep(2100);
  async function say(text: string) {
    state.transcript = text;
    inner.onFrontEnd({ t: "vad", speech: true, at: 0 });
    for (let i = 0; i < 14; i++) {
      svc.pushAudio(Int16Array.from({ length: 320 }, (_, j) => 5000 * Math.sin(j / 6)));
      await sleep(20);
    }
    inner.onFrontEnd({ t: "vad", speech: false, at: 0 });
    await sleep(100);
  }
  await say(THINKING_LINE);
  assert.equal(state.interrupted, 0);
  assert.equal(svc.state(), "thinking");
  await say("stop now");
  assert.equal(state.interrupted, 1);
  assert.equal(events.filter(x => x === "stop").length, 1);
});

test("fast answers, cancellation and disconnect invalidate a late local render", async t => {
  const { svc, state, start, events } = rig();
  t.after(() => svc.dispose());
  state.slow = 3000;
  for (const stop of [() => svc.endTurn(), () => svc.cancel(), () => svc.audioDisconnected?.("in"), () => svc.audioDisconnected?.("out")]) {
    start();
    await sleep(2100);
    stop();
    await sleep(1000);
    assert.equal(events.length, 0);
  }
  const aborted = start();
  await sleep(500);
  aborted.abort();
  await sleep(3000);
  assert.equal(events.length, 0);
  start();
  await svc.speak("A quick answer.", { target: "desktop" });
  await sleep(3000);
  assert.equal(events.length, 2);
  assert.ok(!events.some(x => x.startsWith("thinking_")));
});

test("barge-in, push-to-talk, abort, disconnect and mute each flush the cue exactly once", async t => {
  const { svc, state, inner, start, events, listeners, settings } = rig();
  t.after(() => svc.dispose());
  for (const action of ["barge", "ptt", "abort", "disconnect", "mute"]) {
    const turn = start();
    await sleep(2100);
    assert.equal(listeners.size, 1, action);
    if (action === "barge") inner.interruptReply();
    if (action === "ptt") svc.ptt(true);
    if (action === "abort") turn.abort();
    if (action === "disconnect") svc.audioDisconnected?.("in");
    if (action === "mute") {
      settings.voice.speakReplies = false;
      svc.applySettings();
    }
    assert.equal(listeners.size, 0, action);
    assert.equal(events.filter(x => x === "stop").length, 1, action);
    assert.equal(svc.resumeReply?.(), false);
    svc.cancel();
    events.length = 0;
  }
  assert.equal(state.interrupted, 1);
});

test("ordinary thinking, quiet hours, confirmations, disabled cues and missing local voices never use the answer engine", async t => {
  const { svc, state, settings, start, local, answers, events } = rig();
  t.after(() => svc.dispose());
  svc.setThinking();
  await sleep(2200);
  for (const key of ["enabled", "speakReplies", "earcons"] as const) {
    settings.voice[key] = false;
    svc.applySettings();
    start();
    await sleep(2100);
    settings.voice[key] = true;
    svc.applySettings();
  }
  state.shortReply = true;
  start();
  await sleep(2100);
  state.shortReply = false;
  state.connected = false;
  start();
  state.connected = true;
  await sleep(2100);
  state.installed = false;
  start();
  await sleep(2100);
  state.installed = true;
  settings.announce!.quietHours.until = Date.now() + 30_000;
  svc.applySettings();
  start();
  await sleep(2100);
  assert.deepEqual(local, []);
  settings.announce!.quietHours.until = 0;
  svc.applySettings();
  state.fail = true;
  start();
  await sleep(2100);
  assert.deepEqual(local, [THINKING_LINE]);
  assert.deepEqual(events, []);
  assert.deepEqual(answers, []);
});
