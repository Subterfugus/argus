import "./virtual-time.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, FRAME_MS, SCENARIOS } from "../scripts/voice-fixtures.ts";
import { latencies, localCache, policies, replay, summarize, WarmVoice } from "../scripts/voice-replay.ts";

const simulated = { skip: !!process.env.JARVIS_REAL_TIME };

test("replay metrics: spoken progress and a recovery probe cannot stand in for an answer", () => {
  const f = fixture(42, SCENARIOS.indexOf("disconnect"));
  const ms = latencies([
    { name: "audible", source: "status", ms: f.end + 2000 },
    { name: "ack", source: "status", ms: f.end + 2600 },
    { name: "probe", ms: f.end + 31000 },
    { name: "audible", source: "probe", ms: f.end + 31100 },
    { name: "ack", source: "probe", ms: f.end + 31700 },
  ], f);
  assert.equal(ms.endToStatusAudio, 2000);
  assert.equal(ms.recoveredFirstAudio, 100);
  assert.equal(ms.endToAnswerAudio, undefined);
  assert.equal(ms.endToAudible, undefined);
  assert.equal(ms.playback, undefined);
});

test("replay metrics: a delayed answer supersedes or follows progress without changing answer latency", simulated, async () => {
  const f = fixture(42, SCENARIOS.indexOf("clean"));
  // Stress only these two copies. The standard replay corpus retains its original delays.
  for (const modelMs of [2250, 3500]) {
    const slow = { ...f, network: { ...f.network, modelMs } };
    const baseline = await replay(slow, policies.stable);
    const row = await replay(slow, policies.stable, false, { status: true });
    assert.deepEqual(row.errors, []);
    assert.equal(row.ms.endToStatusAudio, row.ms.endToFinal + 2000 + f.deviceMs);
    assert.equal(row.ms.endToAnswerAudio, baseline.ms.endToAudible);
    assert.ok(row.ms.endToAnswerAudio > row.ms.endToStatusAudio);
    assert.equal(row.ms.speechToFlush, undefined);
    assert.equal(row.ms.synthFirstPiece, f.network.synthMs);
    assert.ok(row.events.some(e => e.source === "status" && e.name === (modelMs === 2250 ? "flush" : "ack")));
    assert.deepEqual(row.modelCalls, baseline.modelCalls);
    assert.equal(summarize([row]).audibleStatuses, 1);
  }
});

test("replay metrics: separate simulated routes, count failures and check the model budget per case", simulated, async () => {
  const f = fixture(42, SCENARIOS.indexOf("hesitation"));
  const model = await replay(f, policies.live, true);
  const local = await replay(f, policies.live, true, { devices: true });
  const list = await replay(fixture(42, SCENARIOS.indexOf("disconnect")), policies.live, true, { lists: true });
  const s = summarize([model, local, list]);
  assert.equal(s.passed, 3);
  assert.equal(s.expectedReplies, 3);
  assert.equal(s.requests, 3);
  assert.equal(s.simulatedMs.endToAnswerAudio.n, 3);
  assert.equal(s.simulatedMs.endToLocalAudio.n, 2);
  assert.equal(s.simulatedMs.endToModelAudio.n, 1);
  assert.equal(s.byScenario.hesitation.localAnswers, 1);
  assert.equal(s.byScenario.disconnect.localAnswers, 1);
  assert.ok(list.ms.recoveredPlayback > 0);
  assert.equal(s.modelText.inputChars, f.expected.length);
  assert.equal(s.modelText.outputChars, "All done. You can ask me another question.".length);
  assert.equal(s.modelText.estimatedTokensPerRequest?.n, 1);
  assert.equal(s.modelText.extraEstimatedTokens, 0);
  const duplicate = { ...model, errors: ["excessCalls"], modelCalls: [...model.modelCalls, ...model.modelCalls] };
  const bad = summarize([local, duplicate]);
  assert.equal(bad.expectedReplies, 2);
  assert.equal(bad.simulatedMs.endToAnswerAudio.n, 1);
  assert.equal(bad.modelRequests, 2);
  assert.equal(bad.modelText.extraModelRequests, 1);
  assert.ok(bad.modelText.extraEstimatedTokens > 0);
});

test("replay metrics: a local cache hit or join pays every packet delay and waits for the action", simulated, async () => {
  const f = fixture(42, SCENARIOS.indexOf("noise"));
  const cold = await replay(f, policies.live, true);
  assert.equal(cold.ms.synthFirstPiece, f.network.synthMs);
  assert.equal(summarize([cold]).localPrefetch, 0);
  for (const synthMs of [f.network.synthMs, 475]) {
    const row = await replay({ ...f, network: { ...f.network, synthMs } }, policies.live, true, { prefetch: true });
    const summary = summarize([row]);
    const event = (name: string) => row.events.find(e => e.name === name)!.ms;
    assert.deepEqual(row.errors, []);
    assert.equal(summary.localPrefetch, 1);
    assert.equal(summary.localPrefetchHits, Number(synthMs === f.network.synthMs));
    assert.equal(summary.localPrefetchJoins, Number(synthMs === 475));
    // The 640 ms clip arrives in 7 pieces, with six inter-packet waits.
    const cost = synthMs + f.network.pieceMs.slice(1, 7).reduce((a, b) => a + b);
    assert.equal(row.ms.localRender, cost);
    assert.equal(event("localPrefetchReady"), event("localPrefetch") + cost);
    assert.equal(event("providerAudio"), Math.max(event("localPrefetchReady"), event("local") + 12));
    assert.equal(row.ms.endToAnswerAudio, event("providerAudio") + f.deviceMs - f.end);
    assert.equal(row.events.filter(e => e.name === "providerAudio").length, 1);
  }
});

test("replay cache: exact text, voice and speed only, no reuse after cancellation", async () => {
  const marks: string[] = [];
  const voice = localCache({
    available: () => true, sampleRate: () => 16000, voiceName: () => "mock", warm() {},
    async synth() {
      marks.push("render");
      return { samples: Float32Array.of(1), sampleRate: 16000, ms: 0 };
    },
  }, name => marks.push(name), () => true);
  const say = (text = "Lights on.", id = "one", speed = 1) => voice.synth(text, id, speed, () => false);
  voice.prefetch!("Lights on.", "one", 1);
  await say();
  await say();
  await say("Lights off.");
  await say("Lights on.", "two");
  await say("Lights on.", "one", 1.2);
  const controller = new AbortController();
  voice.prefetch!("Desk lamp on.", "one", 1, controller.signal);
  controller.abort();
  await say("Desk lamp on.");
  assert.equal(marks.filter(m => m === "render").length, 6);
  assert.equal(marks.filter(m => m === "localPrefetchHit").length, 1);
  assert.equal(marks.filter(m => m === "localPrefetchJoin").length, 1);
});

test("replay: a correction after up to 400 ms supersedes a prepared local light command", simulated, async () => {
  // Re-label the existing nine tone positions. The first five words alone form a valid light command.
  const expected = "turn on the kitchen light no make it off";
  const words = expected.split(" ");
  const cases: [index: number, pause: number, synthMs?: number][] = [
    [40, 340], [54, 360], [12, 380], [26, 400], [26, 400, 475],
  ];
  for (const [index, pause, slow] of cases) {
    const f = fixture(42, index);
    assert.equal(f.kind, "lateCorrection");
    assert.equal(f.words.length, words.length);
    const wordMs = (f.end - f.start - pause) / words.length;
    assert.equal(wordMs % FRAME_MS, 0);
    const correction = f.start + 5 * wordMs + pause;
    // Also try the longest pause with synthesis still running when speech resumes.
    const network = slow ? { ...f.network, synthMs: slow } : f.network;
    const row = await replay({ ...f, words, expected, network }, policies.live, true, { prefetch: true });
    assert.deepEqual(row.errors, [], `${pause} ms pause`);
    assert.deepEqual(row.finals, [expected]);
    assert.deepEqual(row.actions, [expected]);
    assert.deepEqual(row.modelCalls.map(call => call.input), [expected]);
    const prepared = row.events.filter(e => e.name === "localPrefetch");
    assert.equal(prepared.length, 1);
    assert.ok(prepared[0].ms < correction);
    assert.equal(row.events.some(e => e.name === "localPrefetchReady"), !slow);
    assert.ok(!row.events.some(e => ["local", "localPrefetchHit", "localPrefetchJoin"].includes(e.name)));
    assert.ok(!row.events.some(e => e.ms < f.end && ["final", "dispatch", "model", "output", "audible"].includes(e.name)));
  }
});

test("warm voice: reuse only completed openings of previous successful model replies", simulated, async () => {
  const f = fixture(42, SCENARIOS.indexOf("correction"));
  const slow = { ...f, network: { ...f.network, modelMs: 2250 } };
  const cold = { prefetch: true, status: true };
  const warm = { ...cold, warmVoice: new WarmVoice() };
  await assert.rejects(replay(f, policies.live, false, warm), /--local --prefetch/);
  await assert.rejects(replay(f, policies.live, true, { warmVoice: new WarmVoice() }), /--local --prefetch/);
  const baseline = await replay(slow, policies.live, true, cold);
  assert.equal("warmVoiceHits" in summarize([baseline]), false);
  // Even a complete render must be discarded if the case failed its transcript check.
  const failed = await replay({ ...slow, expected: "wrong transcript" }, policies.live, true, warm);
  assert.ok(failed.errors.includes("transcript"));
  assert.ok(failed.ms.playback > 0);
  const first = await replay(slow, policies.live, true, warm);
  const next = await replay(slow, policies.live, true, warm);
  const quick = await replay(fixture(42, SCENARIOS.indexOf("clean")), policies.live, true, warm);
  const s = summarize([first, next, quick]);
  assert.equal(s.passed, 3);
  assert.equal(s.modelRequests, 2);
  assert.equal(s.localAnswers, 1);
  assert.equal(s.warmVoiceMisses, 1);
  assert.equal(s.warmVoiceHits, 1);
  assert.deepEqual(first.ms, baseline.ms);
  assert.deepEqual(next.modelCalls, baseline.modelCalls);
  assert.equal(next.ms.endToStatusAudio, baseline.ms.endToStatusAudio);
  assert.equal(next.ms.synthFirstPiece, 0);
  assert.equal(next.ms.endToAnswerAudio, baseline.ms.endToAnswerAudio - f.network.synthMs);
  const pieces = next.events.filter(e => e.name === "providerAudio");
  assert.equal(pieces.length, 2);
  assert.ok(pieces[1].ms >= next.events.find(e => e.name === "modelDone")!.ms + f.network.synthMs);
  const independent = await replay(slow, policies.live, true, { ...cold, warmVoice: new WarmVoice() });
  assert.deepEqual(independent.ms, first.ms);
});

test("warm voice: changing text, voice or speed misses the local opening cache", async () => {
  const cache = new WarmVoice();
  let renders = 0;
  const say = async (text: string, voice: string, speed: number) => {
    const run = cache.forCase({
      available: () => true, sampleRate: () => 16000, voiceName: () => "mock", warm() {},
      async synth() { return { samples: Float32Array.of(++renders), sampleRate: 16000, ms: 0 }; },
    }, () => {});
    run.beginModelReply();
    const result = await run.voice.synth(text, voice, speed, () => false, () => {});
    run.commit();
    return result!.samples[0];
  };
  assert.equal(await say("All done.", "one", 1), 1);
  assert.equal(await say("All done!", "one", 1), 2);
  assert.equal(await say("All done.", "two", 1), 3);
  assert.equal(await say("All done.", "one", 1.1), 4);
  assert.equal(await say("All done.", "one", 1), 1);
});
