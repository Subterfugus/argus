import "./virtual-time.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { tempDir } from "./tmp-dirs.ts";
import { defaultSettings } from "../src/settings.ts";
import { createVoiceService } from "../src/voice/service.ts";
import { AdaptiveActivity, LiveTranscript, interrupts, planTranscript, type LatencyEvent } from "../src/voice/realtime.ts";
import type { UtteranceMeta, VoiceDeps } from "../src/voice/types.ts";
import type { Logger } from "../src/util/log.ts";

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => quiet };
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function rig(onPredict?: VoiceDeps["onPredict"], onPrepareReply?: VoiceDeps["onPrepareReply"]) {
  const settings = defaultSettings();
  settings.voice.earcons = false;
  const heard = { text: "", ms: 5, resets: 0, interruptions: 0, stops: 0 };
  const events: LatencyEvent[] = [];
  const renders: { line: string; signal?: AbortSignal }[] = [];
  const partials: string[] = [];
  const finals: { text: string; meta: UtteranceMeta }[] = [];
  const svc = createVoiceService({
    dataDir: tempDir("jv-live-"), log: quiet, settings: () => settings,
    onPredict, onPrepareReply,
    onLatency: e => events.push(e),
    onTranscript: (t, final) => { if (!final) partials.push(t); },
    onUtterance: (text, meta) => finals.push({ text, meta }),
    onBargeIn: () => heard.interruptions++,
    onActivate() {}, onState() {},
    audioOut: {
      connected: () => true, onPlayed: () => () => {}, begin() {}, write() {}, end() {},
      stop: () => heard.stops++,
    },
    fallback: {
      sampleRate: () => 24000, available: () => true, warm() {}, voiceName: () => "Mock",
      prefetch(line, _id, _speed, signal) { renders.push({ line, signal }); },
      async synth(_text, _voice, _rate, _cancel, piece) {
        const samples = new Float32Array(24000).fill(0.1);
        piece?.(samples);
        return { samples, sampleRate: 24000, ms: 0 };
      },
    },
  });
  const inner = svc as unknown as {
    stt: unknown; frontEnd: unknown;
    verifyWake(keyword: string, strict: boolean, name: string): Promise<void>;
    onFrontEnd(e: { t: "vad"; speech: boolean; at: number }): void;
  };
  inner.stt = {
    ready: () => true, resident: () => true, hold: () => () => {}, prepare: async () => true, unload() {},
    transcribe: async (_: unknown, _obsolete: unknown, start?: () => void) => {
      const { text, ms } = heard;
      start?.();
      await sleep(ms);
      return { text, ms };
    },
  };
  inner.frontEnd = {
    vadReady: true, kwsReady: false, push() {}, configure() {}, setKeywords() {},
    reset: () => heard.resets++, stop: async () => {},
  };
  svc.applySettings();
  const edge = (speech: boolean) => inner.onFrontEnd({ t: "vad", speech, at: 0 });
  async function frames(ms: number, level = 4000) {
    const pcm = Int16Array.from({ length: 320 }, (_, i) => Math.round(level * Math.sin(i / 6)));
    for (let j = 0; j < ms; j += 20) {
      svc.pushAudio(pcm);
      await sleep(20);
    }
  }
  return { settings, svc, heard, edge, frames, events, partials, finals, inner, renders };
}

test("a stuck, failed or late local prediction cannot hold up or follow a final", async t => {
  for (const delay of [0, 1000]) {
    const { svc, heard, edge, renders, finals } = rig(undefined, async () => {
      if (!delay) throw new Error("local device unavailable");
      await sleep(delay);
      return "Office lights off.";
    });
    t.after(() => svc.dispose());
    heard.text = "turn off the office lights";
    svc.listenForReply();
    edge(true);
    edge(false);
    await sleep(500);
    assert.deepEqual(finals.map(f => f.text.toLowerCase()), [heard.text]);
    await sleep(600);
    assert.deepEqual(renders, []);
  }
});

test("a prepared readback is local only and cancelled on new speech, output loss or stop", async t => {
  for (const reason of ["resume", "output", "cancel"]) {
    const { svc, heard, edge, renders, finals } = rig(undefined, () => "Office lights off.");
    t.after(() => svc.dispose());
    heard.text = "turn off the office lights";
    svc.listenForReply();
    edge(true);
    edge(false);
    await sleep(100);
    assert.equal(renders.length, 1);
    assert.equal(renders[0].signal?.aborted, false);
    if (reason === "resume") edge(true);
    else if (reason === "output") svc.audioDisconnected!("out");
    else svc.cancel();
    assert.equal(renders[0].signal?.aborted, true);
    assert.deepEqual(finals, []);
  }
});

test("activity: variable noise floor, clicks, hysteresis and arbitrary input packet boundaries", () => {
  const a = new AdaptiveActivity();
  const b = new AdaptiveActivity();
  const noise = new Float32Array(32000).fill(0.017);
  a.push(noise, false, 0);
  for (let i = 0; i < noise.length; i += 127) b.push(noise.subarray(i, i + 127), false, 0);
  assert.equal(a.marginMs(), b.marginMs());
  assert.ok(a.marginMs() > 40);
  a.push(new Float32Array(160).fill(0.7), false, 200);
  a.push(noise.subarray(0, 1600), false, 300);
  assert.equal(a.recent(300, 80), false);
  a.push(new Float32Array(480).fill(0.1), true, 330);
  assert.ok(a.recent(330, 0));
  assert.equal(a.recent(430, 80), false);
});

test("partials use bounded overlapping PCM, stitch words, suppress repeats and replace a revised task", () => {
  const t = new LiveTranscript();
  assert.equal(t.accept("could you read my email", 0), "could you read my email");
  assert.equal(t.plan?.task.kind, "mail");
  assert.equal(t.accept("could you read my email", 0), null);
  assert.equal(t.accept("could you read my assignment", 0), "could you read my assignment");
  assert.equal(t.plan?.task.kind, "school");
  const x = new Float32Array(45 * 16000);
  for (let i = 0; i < x.length; i += 7777) assert.ok(t.window(x.subarray(0, i)).samples.length <= 80_000);
  const { offset } = t.window(x.subarray(0, 81_000));
  assert.equal(t.accept("read my assignment again", offset), "could you read my assignment again");
  assert.ok(planTranscript("move it to Wednesday, actually").unfinished);
  assert.equal(interrupts("uh huh"), false);
  assert.equal(interrupts("Stop!"), true);
});

test("a correction replaces both a visible hypothesis and a pending final, without dispatching either", async t => {
  const { svc, heard, frames, edge, partials, events, finals } = rig();
  t.after(() => svc.dispose());
  svc.listenForReply();
  edge(true);
  heard.text = "read my email";
  await frames(620);
  assert.deepEqual(partials, ["Read my email"]);
  heard.ms = 800;
  edge(false);
  await sleep(180);
  edge(true);
  await frames(240);
  heard.text = "read my assignment";
  edge(false);
  await sleep(400);
  assert.equal(finals.length, 0);
  await sleep(500);
  assert.deepEqual(finals.map(x => x.text.toLowerCase()), ["read my assignment"]);
  assert.equal(finals[0].meta.plan?.task.kind, "school");
  assert.deepEqual(events.map(e => e.stage), ["capture", "vad", "partialStart", "partial", "endpoint", "decodeStart", "endpoint", "decodeStart", "decoded", "final"]);
  assert.ok(events.every((e, i) => e.id === 1 && (!i || e.elapsedMs >= events[i - 1].elapsedMs)));
  assert.doesNotMatch(JSON.stringify(events), /email|assignment/);
});

test("a disconnected mic invalidates late partials, final decodes and held PTT before accepting a new turn", async t => {
  const { svc, heard, frames, edge, partials, finals } = rig();
  t.after(() => svc.dispose());
  heard.ms = 500;
  heard.text = "send this";
  svc.ptt(true);
  edge(true);
  await frames(520);
  svc.audioDisconnected!("in");
  svc.ptt(false);
  svc.listenForReply();
  edge(true);
  edge(false);
  await sleep(100);
  svc.audioDisconnected!("in");
  await sleep(700);
  assert.equal(heard.resets, 2);
  assert.deepEqual(partials, []);
  assert.equal(finals.length, 0);
  heard.text = "what time is it";
  svc.listenForReply();
  edge(true);
  edge(false);
  await sleep(600);
  assert.deepEqual(finals.map(x => x.text.toLowerCase()), ["what time is it"]);
});

test("the PTT release owns its tail even when an early automatic endpoint races it", async t => {
  const { svc, heard, edge, finals } = rig();
  t.after(() => svc.dispose());
  heard.text = "released phrase";
  heard.ms = 300;
  svc.ptt(true);
  edge(true);
  await sleep(500);
  svc.ptt(false);
  await sleep(160);
  edge(false);
  await sleep(120);
  heard.text = "background after release";
  edge(true);
  await sleep(400);
  edge(false);
  await sleep(600);
  assert.deepEqual(finals.map(x => x.text.toLowerCase()), ["released phrase"]);
});

test("turning off always-on during decoding invalidates the snapshot and any continuation", async t => {
  const { svc, heard, edge, frames, finals } = rig();
  t.after(() => svc.dispose());
  svc.setAlwaysOn!(true, { quiet: true });
  heard.text = "what time is it";
  heard.ms = 400;
  edge(true);
  await frames(680);
  edge(false);
  await sleep(300);
  svc.setAlwaysOn!(false, { quiet: true });
  edge(true);
  await frames(360);
  edge(false);
  await sleep(900);
  assert.equal(finals.length, 0);
  assert.equal(svc.state(), "idle");
});

test("a late interruption check cannot cancel another stream after a disconnect", async t => {
  const { svc, settings, heard, frames, edge, finals } = rig();
  t.after(() => svc.dispose());
  settings.voice.echoCancel = settings.voice.talkOver = true;
  svc.applySettings();
  const first = svc.speak("What about tomorrow?", { target: "desktop" });
  await sleep(50);
  heard.text = "wait a second";
  heard.ms = 500;
  edge(true);
  await frames(260);
  svc.audioDisconnected!("out");
  await first;
  assert.equal(heard.stops, 1);
  const second = svc.speak("This is another reply.", { target: "desktop" });
  edge(false);
  await sleep(800);
  assert.equal(svc.state(), "speaking");
  assert.equal(heard.interruptions, 0);
  assert.equal(finals.length, 0);
  svc.cancel();
  await second;
});

test("a request while thinking cancels once and carries the verification clock through dispatch", async t => {
  const { svc, settings, heard, frames, edge, events, finals } = rig();
  t.after(() => svc.dispose());
  settings.voice.echoCancel = settings.voice.talkOver = true;
  svc.applySettings();
  svc.setThinking();
  heard.text = "actually show tomorrow";
  edge(true);
  await frames(420);
  assert.equal(heard.interruptions, 1);
  assert.equal(svc.state(), "listening");
  edge(false);
  await sleep(500);
  assert.deepEqual(finals.map(f => f.text.toLowerCase()), ["actually show tomorrow"]);
  assert.equal(finals[0].meta.interrupted, true);
  assert.ok(events.every(e => e.id === finals[0].meta.latency?.id));
  assert.deepEqual(events.slice(0, 5).map(e => e.stage), ["capture", "vad", "verify", "verified", "flushed"]);
  assert.equal(events[3].elapsedMs, events[4].elapsedMs);
});

test("talk-over rejects short echo fragments and preserves an explicit wake during thinking", async t => {
  const { svc, settings, heard, frames, edge } = rig();
  t.after(() => svc.dispose());
  settings.voice.echoCancel = settings.voice.talkOver = true;
  svc.applySettings();
  svc.setThinking();
  heard.text = "Hey Argus";
  edge(true);
  await frames(320);
  edge(false);
  await sleep(150);
  assert.equal(heard.interruptions, 0);
  const playing = svc.speak("You can stop here for a rest.", { target: "desktop" });
  await sleep(100);
  heard.text = "stop";
  edge(true);
  await frames(400);
  edge(false);
  await sleep(200);
  assert.equal(heard.interruptions, 0);
  assert.equal(svc.state(), "speaking");
  svc.cancel();
  await playing;
});

test("the first distinctive word can warm a route, but only the final wording decides the task", async t => {
  const hints: string[] = [];
  const { svc, heard, frames, edge, finals } = rig(task => hints.push(task));
  t.after(() => svc.dispose());
  svc.listenForReply();
  edge(true);
  heard.text = "please";
  await frames(600);
  assert.deepEqual(hints, []);
  heard.text = "inbox";
  await frames(600);
  assert.deepEqual(hints, ["mail"]);
  assert.equal(finals.length, 0);
  heard.text = "explain this assignment";
  await frames(600);
  edge(false);
  await sleep(600);
  assert.deepEqual(hints, ["mail"]);
  assert.deepEqual(finals.map(f => f.meta.plan?.task.kind), ["school"]);
});

test("one routing hint can prewarm a partial without sending an extra turn or leaking words into diagnostics", async t => {
  const predictions: string[] = [];
  const { svc, heard, frames, edge, events, finals } = rig(task => predictions.push(task));
  t.after(() => svc.dispose());
  svc.listenForReply();
  edge(true);
  heard.text = "read my assignment";
  await frames(650);
  assert.deepEqual(predictions, ["school"]);
  assert.equal(finals.length, 0);
  heard.text = "read my assignment for tomorrow";
  await frames(600);
  edge(false);
  await sleep(600);
  assert.deepEqual(predictions, ["school"]);
  assert.equal(events.filter(e => e.stage === "prewarm").length, 1);
  assert.equal(finals.length, 1);
  const d = svc.diagnostics!();
  assert.equal(d.turns, 1);
  assert.equal(d.intervals.find(i => i.label === "Final decode")?.p95, 5);
  assert.doesNotMatch(JSON.stringify(d), /assignment|tomorrow|school/i);
  assert.deepEqual(svc.diagnostics!(true).intervals, []);
  assert.equal(svc.diagnostics!().turns, 0);
});

test("a wake check from a disconnected output cannot interrupt replacement playback", async t => {
  const { svc, heard, inner } = rig();
  t.after(() => svc.dispose());
  heard.text = "hey argus";
  heard.ms = 500;
  const first = svc.speak("Here is one reply.", { target: "desktop" });
  await sleep(70);
  const wake = inner.verifyWake("argus", true, "Argus");
  svc.audioDisconnected!("out");
  await first;
  const next = svc.speak("A new reply.", { target: "desktop" });
  await wake;
  assert.equal(svc.state(), "speaking");
  assert.equal(heard.interruptions, 0);
  svc.cancel();
  await next;
});
