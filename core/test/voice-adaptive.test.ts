import { test } from "node:test";
import assert from "node:assert/strict";
import { EchoReference } from "../src/voice/aec.ts";
import { ConversationRhythm, PlaybackDucker, VoiceStats } from "../src/voice/conversation.ts";
import { correctionBase, reviseQuestion, wantsResume } from "../src/voice/corrections.ts";
import { LIVE_TUNING as live, planTranscript } from "../src/voice/realtime.ts";

test("learned timing responds to pauses and CPU load while protecting corrections", () => {
  const fast = new ConversationRhythm(), slow = new ConversationRhythm();
  const question = planTranscript("What is the weather?");
  for (let i = 0; i < 30; i++) {
    fast.observe(8, 1300, 50);
    slow.observe(4, 1950, 560);
  }
  assert.ok(fast.guard(live, question, 0) < slow.guard(live, question, 0));
  assert.ok(fast.partialMs(live) < slow.partialMs(live));
  assert.ok(fast.guard(live, planTranscript("set a timer for six"), 0) + live.minSilenceMs >= 465);
  for (let i = 0; i < 20; i++) fast.decoded(1500);
  assert.equal(fast.partialMs(live), 1450);
  assert.equal(fast.partialMs({ ...live, adaptive: false }), live.partialMs);
  for (let i = 0; i < 20; i++) fast.decoded(30);
  assert.ok(fast.partialMs(live) <= live.partialMs);
});

test("a verified date change can end early while actions and unfinished phrases stay protected", () => {
  const rhythm = new ConversationRhythm();
  const guard = (text: string, light = false, interrupted = true) =>
    live.minSilenceMs + rhythm.guard(live, planTranscript(text), 0, light, interrupted);
  for (const correction of ["Actually, show me the weekend instead", "Wait please switch to tomorrow", "How about Monday?"]) {
    assert.ok(guard(correction) < guard(correction, false, false));
  }
  for (const action of ["Switch the lamp on", "Will you delete that?", "How about Monday and send the report", "Actually, show me the weekend and book it"])
    assert.ok(guard(action) >= 465, action);
  assert.ok(guard("turn on the kitchen light", true) >= 432);
  assert.ok(guard("turn on the kitchen light") >= 465);
  assert.ok(guard("what is the") >= 256);
});

test("rejected speaker cannot cause repeated gain dips until the room has gone quiet", () => {
  const d = new PlaybackDucker();
  let time = 500;
  const frame = (rms: number) => d.frame(rms, 20, time, time += 20);
  assert.equal(frame(0.09), false);
  assert.equal(frame(0.09), true);
  d.reject();
  for (let i = 0; i < 100; i++) assert.equal(frame(0.09), false);
  for (let i = 0; i < 7; i++) frame(0);
  frame(0.09);
  assert.equal(frame(0.09), true);
  for (let i = 0; i < 7; i++) frame(0);
  assert.equal(d.on, false);
});

test("queued echo reference follows both gain ramps without changing older audio", () => {
  const ref = new EchoReference();
  ref.onMic(320, 20);
  ref.write(new Int16Array(16000).fill(16384), 20, 16000);
  ref.duck(true, 100);
  ref.duck(false, 200);
  const sample = (ms: number) => ref.read(16 * ms, 1)[0];
  assert.equal(sample(90), 0.5);
  assert.ok(sample(105) < 0.5 && sample(105) > 0.08);
  assert.ok(Math.abs(sample(150) - 0.08) < 1e-6);
  assert.ok(sample(220) > 0.08 && sample(220) < 0.5);
  assert.equal(sample(270), 0.5);
});

test("short date changes only expand an unambiguous read-only question", () => {
  assert.equal(reviseQuestion("What's the weather like today?", "Actually, make that tomorrow."), "What's the weather like tomorrow?");
  assert.equal(reviseQuestion("Show me my calendar for this week.", "Next week"), "Show me my calendar for Next week.");
  assert.equal(reviseQuestion("Will it rain on Monday?", "I mean Tuesday"), "Will it rain on Tuesday?");
  for (const prior of ["Set an alarm for today", "Show me my calendar today and send it", "What's the weather today and tomorrow?", "What's on my calendar today? Delete it"]) {
    assert.equal(correctionBase(prior), undefined);
    assert.equal(reviseQuestion(prior, "tomorrow"), "tomorrow");
  }
  assert.equal(reviseQuestion("What’s the weather like on Friday?", "No, Monday instead."), "What’s the weather like on Monday?");
  assert.ok(wantsResume("Carry on, please."));
  assert.ok(!wantsResume("continue deleting the files"));
});

test("diagnostics bound recent durations while keeping session counts", () => {
  const s = new VoiceStats();
  for (let id = 1; id <= 200; id++) {
    for (const [stage, atMs] of [["capture", 0], ["decodeStart", 5], ["decoded", id + 5], ["final", id + 6]] as const)
      s.note({ id, stage, atMs, elapsedMs: atMs });
  }
  const d = s.report(false, 400, 0);
  assert.equal(d.turns, 200);
  assert.deepEqual(d.intervals.find(i => i.label === "Final decode"), { label: "Final decode", n: 100, median: 150, p95: 195 });
});
