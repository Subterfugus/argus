import "./virtual-time.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { int16ToFloat } from "../src/voice/audio.ts";
import { decode, fixture, SCENARIOS } from "../scripts/voice-fixtures.ts";
import { latencies, replay, policies, summarize } from "../scripts/voice-replay.ts";

test("replay: identical PCM per seed and case, recognition reads the actual snapshot", () => {
  const index = SCENARIOS.indexOf("correction");
  const f = fixture(70, index);
  assert.deepEqual(f, fixture(70, index));
  assert.notDeepEqual(f.user, fixture(71, index).user);
  const samples = int16ToFloat(f.user);
  assert.equal(decode(samples, f.words), f.expected);
  assert.equal(decode(samples.subarray(0, f.start * 16), f.words), "");
  assert.equal(decode(samples.subarray(0, (f.end - 260) * 16), f.words).includes("seven"), false);
});

test("replay: reply echo cannot supply a missing VAD edge or overwrite the final decode time", () => {
  const f = fixture(42, SCENARIOS.indexOf("overlap"));
  const ms = latencies([
    { name: "onset", ms: f.start - 100 },
    { name: "decodeStart", ms: f.end + 200 },
    { name: "decoded", ms: f.end + 300 },
    { name: "utterance", ms: f.end + 350 },
    { name: "onset", ms: f.end + 800 },
    { name: "recognizer", ms: f.end + 1100 },
    { name: "silence", ms: f.end + 1200 },
  ], f);
  assert.equal(ms.vadStart, undefined);
  assert.equal(ms.vadEnd, undefined);
  assert.equal(ms.finalDecode, 100);
});

test("replay: reproducible timing through the service, including mixed speaker echo and cancellation", { skip: !!process.env.JARVIS_REAL_TIME }, async () => {
  const f = fixture(42, SCENARIOS.indexOf("overlap"));
  const one = await replay(f, policies.live);
  assert.deepEqual(one, await replay(f, policies.live));
  assert.deepEqual(one.errors, []);
  assert.deepEqual(one.actions, [f.expected]);
  assert.ok(one.ms.speechToFlush > 0 && one.ms.speechToFlush < 700);
  assert.equal(one.ms.flushToCancel, 0);
  assert.equal(one.ms.flushToStreamEnd, 0);
});

test("replay: a short stop with a brief dip after echo cancellation still interrupts", { skip: !!process.env.JARVIS_REAL_TIME }, async () => {
  // Case 34 contains two 112 ms runs above the detector threshold, separated by a 48 ms dip.
  const row = await replay(fixture(42, 34), policies.live);
  assert.deepEqual(row.errors, []);
  assert.deepEqual(row.finals, ["stop"]);
  assert.deepEqual(row.actions, []);
  assert.equal(row.ms.flushToStreamEnd, 0);
});

test("replay: one final action per request, no noise actions, and faster end-to-audio than fixed timings", { skip: !!process.env.JARVIS_REAL_TIME }, async () => {
  const run = async (policy: keyof typeof policies) => {
    const rows = [];
    for (let i = 0; i < SCENARIOS.length; i++) rows.push(await replay(fixture(42, i), policies[policy]));
    return summarize(rows);
  };
  const fixed = await run("fixed");
  const live = await run("live");
  assert.deepEqual(live.errors, {}, JSON.stringify(live));
  assert.equal(live.requestedChars, live.expectedChars);
  assert.equal(live.requests, SCENARIOS.filter((_, i) => {
    const f = fixture(42, i);
    return !!f.expected && f.kind !== "stop";
  }).length);
  assert.ok(live.partials > 0);
  for (const stage of ["vadStart", "vadEnd", "firstPartial", "finalDecode", "endpointHold", "modelFirstDelta", "chunk", "synthFirstPiece", "device", "dropToFallback", "recoveredFirstAudio"])
    assert.ok(live.simulatedMs[stage]?.n, stage);
  assert.ok(live.simulatedMs.endToAudible.p50 < fixed.simulatedMs.endToAudible.p50);
});

test("replay: residual echo before an interruption does not preempt the user", { skip: !!process.env.JARVIS_REAL_TIME }, async () => {
  const f = fixture(42, 89);
  const row = await replay(f, policies.live);
  assert.deepEqual(row.errors, []);
  assert.deepEqual(row.actions, [f.expected]);
  assert.ok(row.ms.speechToDuck < row.ms.speechToFlush);
  assert.ok(!row.events.some(e => e.name === "attenuate" && e.ms < f.start));
});

test("replay: local time skips inference while the same mock device still speaks", { skip: !!process.env.JARVIS_REAL_TIME }, async () => {
  const f = fixture(42, SCENARIOS.indexOf("clean"));
  const model = await replay(f, policies.live);
  const local = await replay(f, policies.live, true);
  assert.deepEqual(local.errors, []);
  assert.deepEqual(local.actions, model.actions);
  assert.equal(summarize([local]).modelRequests, 0);
  assert.equal(summarize([local]).localAnswers, 1);
  assert.ok(local.ms.endToLocalAudio < model.ms.endToAudible);
});
