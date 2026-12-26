/** The speech recogniser is loaded on demand and dropped when idle (SttEngine). Fake sherpa, mocked clock. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { SttEngine } from "../src/voice/engines.ts";
import type { Recognizer } from "../src/voice/stt-child.ts";
import { createLogger } from "../src/util/log.ts";

const log = createLogger("stt-test");

function rig(opts: { idleMs?: number; keep?: () => boolean; fail?: number } = {}) {
  const h = { creates: 0, unloads: 0, decodes: 0, pending: [] as (() => void)[], fail: opts.fail ?? 0, manual: false };
  const rec = (): Recognizer => ({
    decode: async () => {
      h.decodes++;
      return "turn the lights off";
    },
    close: () => void h.unloads++,
  });
  const stt = new SttEngine(log, {
    idleMs: opts.idleMs ?? 60_000,
    keep: opts.keep,
    create: async () => {
      h.creates++;
      if (h.manual) await new Promise<void>((r) => h.pending.push(r));
      if (h.fail > 0) {
        h.fail--;
        throw new Error("bad model");
      }
      return rec();
    },
  });
  return { stt, h };
}

const tick = () => new Promise<void>((r) => setImmediate(r));

test("stt: not installed → not ready; installed → ready before anything is loaded", () => {
  const { stt, h } = rig();
  assert.equal(stt.ready(), false);
  stt.setDir("C:/models/stt");
  assert.equal(stt.ready(), true);
  assert.equal(stt.resident(), false);
  assert.equal(h.creates, 0);
});

test("stt: transcribe loads on demand and waits for it instead of failing", async () => {
  const { stt, h } = rig();
  stt.setDir("x");
  const r = await stt.transcribe(new Float32Array(1600));
  assert.equal(r.text, "turn the lights off");
  assert.equal(h.creates, 1);
  assert.equal(stt.resident(), true);
  stt.unload();
});

test("stt: one load for everyone who asks at once (prepare, transcribe, hold)", async () => {
  const { stt, h } = rig();
  stt.setDir("x");
  h.manual = true;
  const p1 = stt.prepare("wake");
  const t1 = stt.transcribe(new Float32Array(10));
  const t2 = stt.transcribe(new Float32Array(10));
  const release = stt.hold("always-on");
  await tick();
  assert.equal(h.creates, 1);
  h.pending.splice(0).forEach((r) => r());
  assert.equal(await p1, true);
  assert.equal((await t1).text, "turn the lights off");
  assert.equal((await t2).text, "turn the lights off");
  assert.equal(h.creates, 1);
  release();
  stt.unload();
});

test("stt: dropped after the idle time, and loaded again on the next use", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { stt, h } = rig({ idleMs: 10 * 60_000 });
  stt.setDir("x");
  await stt.transcribe(new Float32Array(10));
  t.mock.timers.tick(9 * 60_000);
  assert.equal(stt.resident(), true);
  // Used again: the clock starts over.
  await stt.transcribe(new Float32Array(10));
  t.mock.timers.tick(9 * 60_000);
  assert.equal(stt.resident(), true);
  t.mock.timers.tick(60_001);
  assert.equal(stt.resident(), false);
  assert.equal(h.unloads, 1);
  await stt.transcribe(new Float32Array(10));
  assert.equal(h.creates, 2);
  stt.unload();
});

test("stt: never dropped while held (always-on) or while `keep` says so (a call)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let call = true;
  const { stt } = rig({ idleMs: 60_000, keep: () => call });
  stt.setDir("x");
  await stt.transcribe(new Float32Array(10));
  // A two-hour call on hold: nothing transcribed for a long time.
  for (let i = 0; i < 120; i++) t.mock.timers.tick(60_000);
  assert.equal(stt.resident(), true);
  call = false;
  t.mock.timers.tick(60_001);
  assert.equal(stt.resident(), false);

  const release = stt.hold("always-on");
  await tick();
  await tick();
  assert.equal(stt.resident(), true);
  for (let i = 0; i < 60; i++) t.mock.timers.tick(60_000);
  assert.equal(stt.resident(), true);
  release();
  t.mock.timers.tick(59_000);
  assert.equal(stt.resident(), true, "the idle time counts from the release");
  t.mock.timers.tick(1_001);
  assert.equal(stt.resident(), false);
});

test("stt: never dropped in the middle of a transcription", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { stt, h } = rig({ idleMs: 60_000 });
  stt.setDir("x");
  await stt.prepare("test");
  let finish!: () => void;
  const slow = new Promise<void>((r) => (finish = r));
  // A decode that takes longer than the idle time (it can't, but the rule must hold).
  (stt as unknown as { rec: Recognizer }).rec = {
    decode: async () => {
      await slow;
      return "ok";
    },
    close: () => void h.unloads++,
  };
  const p = stt.transcribe(new Float32Array(10));
  t.mock.timers.tick(61_000);
  assert.equal(stt.resident(), true);
  finish();
  assert.equal((await p).text, "ok");
  assert.equal(h.unloads, 0);
  stt.unload();
});

test("stt: unloading while a load runs throws that load away", async () => {
  const { stt, h } = rig();
  stt.setDir("x");
  h.manual = true;
  const p = stt.prepare("presence");
  await tick();
  stt.unload("voice off");
  h.pending.splice(0).forEach((r) => r());
  assert.equal(await p, false);
  assert.equal(stt.resident(), false);
  assert.equal(h.unloads, 1, "the recogniser that arrived late was closed, not left running");
});

test("stt: a recogniser that dies mid-request is dropped, and the next request loads a new one", async () => {
  const { stt, h } = rig();
  stt.setDir("x");
  await stt.prepare("test");
  (stt as unknown as { rec: Recognizer }).rec = { decode: async () => Promise.reject(new Error("speech recognition stopped (exit 3)")), close: () => void h.unloads++ };
  await assert.rejects(stt.transcribe(new Float32Array(10)), /stopped/);
  assert.equal(stt.resident(), false);
  assert.equal(stt.ready(), true, "still installed: not reported as broken");
  assert.equal((await stt.transcribe(new Float32Array(10))).text, "turn the lights off");
  assert.equal(h.creates, 2);
  stt.unload();
});

test("stt: a failed load says so, isn't retried at once, and is tried again later", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { stt, h } = rig({ fail: 1 });
  stt.setDir("x");
  await assert.rejects(stt.transcribe(new Float32Array(10)), /bad model/);
  assert.equal(h.creates, 1, "one load for the queued and the early start");
  assert.equal(stt.ready(), false);
  t.mock.timers.tick(61_000);
  assert.equal(stt.ready(), true);
  assert.equal((await stt.transcribe(new Float32Array(10))).text, "turn the lights off");
  stt.unload();
});

test("stt: real engine without a model folder rejects with the install message", async () => {
  const stt = new SttEngine(log);
  assert.equal(stt.ready(), false);
  assert.equal(await stt.prepare("x"), false);
  await assert.rejects(stt.transcribe(new Float32Array(10)), /isn't installed/);
});



test("a cold load drops a superseded partial without delaying or dropping the final decode", async () => {
  const { stt, h } = rig();
  stt.setDir("x");
  h.manual = true;
  let stale = false;
  const partial = stt.transcribe(new Float32Array(4), () => stale);
  await tick();
  stale = true;
  const final = stt.transcribe(new Float32Array(16));
  h.pending.splice(0).forEach(release => release());
  assert.equal((await partial).text, "");
  assert.equal((await final).text, "turn the lights off");
  assert.equal(h.decodes, 1);
  stt.unload();
});

test("reusing recognition storage never carries a longer partial into a shorter final transcript", async () => {
  const batches: Float32Array[] = [];
  const stt = new SttEngine(log, {
    create: async () => ({
      decode: async samples => { batches.push(samples.slice()); return "ok"; },
      close: () => {},
    }),
  });
  stt.setDir("x");
  await Promise.all([stt.transcribe(new Float32Array(12000).fill(0.5)), stt.transcribe(new Float32Array([0.25, -0.25]))]);
  assert.equal(batches[0].length, 16800);
  assert.equal(batches[1].length, 4802);
  assert.deepEqual([...batches[1].slice(0, 2)], [0.25, -0.25]);
  assert.ok(batches[1].subarray(2).every(v => v === 0));
  stt.unload();
});
