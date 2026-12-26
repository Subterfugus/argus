import { test } from "node:test";
import assert from "node:assert/strict";
import { EchoCanceller, EchoReference, Fft, StreamResampler, isEchoOf } from "../src/voice/aec.ts";
import { SR, ratioDb, simulate, speechLike } from "./aec-sim.ts";

test("aec: FFT forward + inverse gives the signal back", () => {
  const f = new Fft(64);
  const re = Float64Array.from({ length: 64 }, (_, i) => Math.sin(i) + (i % 5));
  const im = new Float64Array(64);
  const orig = re.slice();
  f.forward(re, im);
  f.inverse(re, im);
  for (let i = 0; i < 64; i++) assert.ok(Math.abs(re[i]! - orig[i]!) < 1e-9);
});

test("aec: the resampler keeps a 1 kHz tone and drops one above 8 kHz", () => {
  const tone = (hz: number) => Float32Array.from({ length: 24000 }, (_, i) => 0.5 * Math.sin((2 * Math.PI * hz * i) / 24000));
  const rmsOf = (x: Float32Array) => Math.sqrt(x.slice(2000, -2000).reduce((s, v) => s + v * v, 0) / (x.length - 4000));
  const low = new StreamResampler(24000, 16000).process(tone(1000));
  assert.ok(Math.abs(low.length - 16000) <= 20, `length ${low.length}`);
  assert.ok(Math.abs(rmsOf(low) - 0.5 / Math.SQRT2) < 0.02);
  const high = new StreamResampler(24000, 16000).process(tone(10000));
  assert.ok(rmsOf(high) < 0.02, `alias ${rmsOf(high)}`);
  // In pieces, the same as in one go.
  const r = new StreamResampler(24000, 16000);
  const t = tone(700);
  const parts = [r.process(t.subarray(0, 5000)), r.process(t.subarray(5000, 5001)), r.process(t.subarray(5001))];
  const joined = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) (joined.set(p, o), (o += p.length));
  const whole = new StreamResampler(24000, 16000).process(t);
  assert.equal(joined.length, whole.length);
  for (let i = 0; i < whole.length; i++) assert.ok(Math.abs(joined[i]! - whole[i]!) < 1e-6);
});

test("aec: playback lands on the mic clock, back to back, and a stop cuts what's queued", () => {
  const ref = new EchoReference();
  for (let t = 20; t <= 1000; t += 20) ref.onMic(320, t + (t % 60 === 0 ? 12 : 0)); // jittered arrivals
  ref.write(new Int16Array(2400).fill(8000), 1000, 24000); // 100 ms at 24 kHz
  const first = ref.writeEnd;
  ref.write(new Int16Array(2400).fill(8000), 1005, 24000);
  assert.ok(Math.abs(ref.writeEnd - first - 1600) <= 2, "the second piece follows the first");
  assert.ok(Math.abs(ref.runStart - 16000) < 40, `starts at the mic's "now" (${ref.runStart})`);
  ref.stop(1010);
  assert.ok(ref.writeEnd <= ref.micAt(1010) + 1300);
});

test("aec: realigns after a suspended mic and a long idle period", () => {
  const ref = new EchoReference();
  const tone = new Int16Array(1600).fill(8192);
  ref.onMic(320, 20);
  ref.write(tone, 20, SR);
  ref.onMic(320, 60_040);
  assert.equal(ref.micAt(60_040), 640);
  assert.ok(ref.read(320, 320).every((v) => v === 0));
  ref.write(tone, 60_040, SR);
  assert.equal(ref.read(640, 1)[0], 0.25);
  ref.onMic(SR * 3600, 3_660_040);
  ref.write(tone, 3_660_040, SR);
  assert.equal(ref.runStart, ref.micTotalSamples());
  assert.deepEqual([...ref.read(ref.runStart - 1, 2)], [0, 0.25]);
});

test("aec: nothing playing → the mic passes through unchanged (one block late)", () => {
  const aec = new EchoCanceller();
  const x = Int16Array.from({ length: 3200 }, (_, i) => Math.round(3000 * Math.sin(i / 7)));
  const out: number[] = [];
  for (let i = 0; i < x.length; i += 320) out.push(...aec.process(x.subarray(i, i + 320), i / 16));
  assert.equal(out.length, 3200 - (3200 % 256));
  for (let i = 256; i < out.length; i++) assert.equal(out[i], x[i - 256]);
  assert.equal(aec.stats().active, false);
});

const far = speechLike(8, 24000, 1, 110);
const near = speechLike(2.5, SR, 2, 210);

test("aec: removes Argus's voice from a simulated room (ERLE > 20 dB once converged)", () => {
  const r = simulate({ far, farRate: 24000, outLatencyMs: 40, drive: 1.5 });
  const erle = ratioDb(r.mic, r.out, 3, 8);
  assert.ok(erle > 20, `ERLE ${erle.toFixed(1)} dB`);
  const off = simulate({ far, farRate: 24000, outLatencyMs: 40, drive: 1.5, aec: false });
  assert.ok(Math.abs(ratioDb(off.mic, off.out, 3, 8)) < 0.01);
});

test("aec: talking over Argus — the user's voice survives (double talk)", () => {
  const r = simulate({ far, farRate: 24000, near, nearAt: 6, outLatencyMs: 40, drive: 1.5 });
  const resid = r.out.map((v, i) => v - r.near[i]!);
  const before = ratioDb(r.near, r.echo, 6, 8.5);
  const after = ratioDb(r.near, resid, 6, 8.5);
  assert.ok(after > before + 10, `near-end SNR ${before.toFixed(1)} → ${after.toFixed(1)} dB`);
});

test("aec: a long output path (250 ms, Bluetooth-like) is found and cancelled", () => {
  const r = simulate({ far, farRate: 24000, outLatencyMs: 250 });
  const d = r.aec!.stats().delayMs;
  assert.ok(d >= 240 && d <= 262, `delay ${d} ms`);
  const erle = ratioDb(r.mic, r.out, 4, 8);
  assert.ok(erle > 15, `ERLE ${erle.toFixed(1)} dB`);
});

test("aec: isEchoOf spots Argus's own words, not the user's", () => {
  const said = ["The weather in Austin is sunny and 24 degrees.", "Anything else I can help with?"];
  assert.equal(isEchoOf("anything else i can help with", said), true);
  assert.equal(isEchoOf("in Austin is sunny and twenty", said), true);
  assert.equal(isEchoOf("what about tomorrow in Dallas", said), false);
  assert.equal(isEchoOf("yes", said), false);
  assert.equal(isEchoOf("help with", said), true); // the very end of what was said
  assert.equal(isEchoOf("set a timer", said), false);
  assert.equal(isEchoOf("anything else", []), false);
});
