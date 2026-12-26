/**
 * Offline acoustic stress test. Requires an ffmpeg build with the flite filter.
 * Every utterance is synthesized locally from the fixed text below. No sound
 * device, voice account, model download or customer recording is involved.
 *
 * The four voices are different speakers. The kal and kal16 synthesizers
 * represent the same speaker, so a change of sample rate is a genuine trial.
 */
import { execFileSync } from "node:child_process";
import { EchoCanceller } from "../src/voice/aec.ts";
import { floatToInt16, int16ToFloat, resampleLinear, rms } from "../src/voice/audio.ts";
import { compareSpeakers, speakerDistance, speakerFeatures } from "../src/voice/speaker.ts";

const SR = 16_000;
const voices = ["awb", "kal16", "rms", "slt"];
const enrollment = "As I talk today listen to my voice and remember it for the next time we meet.";
const calibration = [
  "Hey Argus please tell me what time the sun will set this evening.",
  "Wait a second. I was going to ask for the weather next Thursday.",
  "Actually please change the alarm to seven in the morning.",
  "Would you mind reading that last sentence back to me again.",
  "No turn off the lamp on the other side of the room.",
];
// Different words for evaluation, spoken by the same synthetic speakers.
const prompts = [
  ...calibration,
  "Hold on. What was the total for yesterday and today together.",
  "Could you look at my calendar for the first week of September.",
  "The evening news is next after a short break for local traffic.",
];

function say(voice: string, text: string) {
  const raw = execFileSync("ffmpeg", [
    "-nostdin", "-v", "error", "-f", "lavfi", "-i", "flite=text='" + text + "':voice=" + voice,
    "-ac", "1", "-ar", String(SR), "-f", "s16le", "pipe:1",
  ], { timeout: 15_000 });
  const samples = int16ToFloat(new Int16Array(raw.buffer, raw.byteOffset, raw.byteLength / 2));
  const gain = 0.055 / rms(samples);
  return samples.map((s) => Math.max(-0.9, Math.min(0.9, s * gain)));
}

function noise(seed: number) {
  let state = seed >>> 0;
  return () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 31) - 1;
}

/** Direct path, three early reflections, then a diffuse decaying tail. */
function room(x: Float32Array, delayMs: number, seed: number) {
  const rand = noise(seed);
  const out = new Float32Array(x.length);
  function tap(ms: number, gain: number) {
    const d = Math.round((delayMs + ms) * SR / 1000);
    for (let i = d; i < out.length; i++) out[i] += gain * x[i - d];
  }
  tap(0, 1);
  tap(7 + rand(), 0.39);
  tap(13 + rand(), -0.27);
  tap(28 + rand(), 0.21);
  for (let ms = 32; ms < 290; ms += 4) tap(ms + rand(), 0.15 * Math.exp(-ms / 95) * rand());
  return out;
}

/** A narrow, overloaded mic with quantization, plus seeded background noise. */
function distorted(x: Float32Array, seed: number) {
  const rand = noise(seed);
  let previous = 0;
  return x.map((v) => {
    previous += (v - previous) * 0.55;
    return Math.round(127 * Math.tanh(previous * 12)) / 508 + 0.007 * rand();
  });
}

/** Small television speaker and a second trip through the room. */
function television(x: Float32Array, seed: number) {
  let low = 0, band = 0;
  return room(x.map((s) => {
    low += (s - low) * 0.13;
    band += (s - low - band) * 0.69;
    return Math.tanh(13 * band) * 0.06;
  }), 40, seed);
}

const db = (ratio: number) => Math.round(100 * Math.log10(Math.max(1e-10, ratio))) / 10;

/** Measure suppression on echo alone, then errors against the known
 * near-end waveform during double talk. Match the suppressor's 16 ms delay. */
function echoTrial(near: Float32Array, far: Float32Array, seed: number, delayMs: number, nonlinear: boolean) {
  const start = 3 * SR;
  const n = Math.ceil((start + near.length) / 320) * 320;
  const ref = Float32Array.from({ length: n }, (_, i) => far[i % far.length]);
  const echo = room(ref, delayMs, seed);
  const mic = echo.map((v, i) => (nonlinear ? 0.12 * Math.tanh(6 * v) : 0.65 * v) + (near[i - start] ?? 0));
  const aec = new EchoCanceller();
  const output = new Float32Array(n + 640);
  let off = 0;
  aec.playBegin(SR);
  for (let i = 0; i < n + 640; i += 320) {
    const t = i / 16;
    if (i < n) aec.playWrite(floatToInt16(ref.subarray(i, i + 320)), SR, t);
    const x = i < n ? mic.subarray(i, i + 320) : new Float32Array(320);
    const samples = aec.processFloat(x, t + 20);
    output.set(samples, off);
    off += samples.length;
  }
  const clean = output.subarray(256);
  const energy = (x: Float32Array) => rms(x) ** 2;
  const error = (x: Float32Array) => energy(near.map((v, i) => v - x[i + start]));
  return {
    delayMs, nonlinear,
    echoReductionDb: db(energy(mic.subarray(2 * SR, start)) / energy(clean.subarray(2 * SR, start))),
    nearSnrBeforeDb: db(energy(near) / error(mic)),
    nearSnrAfterDb: db(energy(near) / error(clean)),
    restored: clean.slice(start, start + near.length),
  };
}

function run() {
  const profiles = voices.map((voice) => {
    const p = speakerFeatures(say(voice, enrollment));
    if (!p || p.frames < 50 || p.spread > 7) throw new Error("Poor enrollment quality for " + voice);
    return p;
  });
  const clips = prompts.map((prompt, i) => voices.map((voice) => say(voice === "kal16" && i % 2 ? "kal" : voice, prompt)));
  const trials = [];
  const echoes = [];
  for (const [p, recordings] of clips.entries()) {
    for (const [i, dry] of recordings.entries()) {
      const seed = (p + 1) * 137 + i;
      const competitor = (i + 1) % voices.length;
      const far = clips[(p + 2) % calibration.length][competitor];
      const rand = noise(seed);
      const wet = room(dry, 0, seed);
      const conditions: Record<string, Float32Array> = {
        clean: dry,
        short: dry.subarray(0, 0.65 * SR),
        room: wet,
        noisy: wet.map((v) => v + 0.018 * rand()),
        distorted: distorted(wet, seed),
        competing: wet.map((v, j) => v + 0.55 * far[j % far.length]),
        television: television(dry, seed),
        // Vary speaking speed and pitch together, up to about 2.3 semitones.
        shifted: resampleLinear(dry, SR, (p + i) % 2 ? 18_000 : 14_000),
      };
      const { restored, ...metrics } = echoTrial(dry, far, seed, [32, 105, 320, 68][(p + i) % 4], (p + i) % 4 === 3);
      echoes.push(metrics);
      conditions.doubleTalk = restored;
      for (const [condition, audio] of Object.entries(conditions)) {
        const probe = speakerFeatures(audio);
        for (const [owner, profile] of profiles.entries()) {
          // Another participant really is present in these mixes.
          if (owner === competitor && (condition === "competing" || condition === "doubleTalk")) continue;
          const verdict = compareSpeakers(profile, probe);
          trials.push({
            prompt: p, condition, target: voices[owner], speaker: voices[i], same: i === owner, verdict,
            ...(probe && { ...speakerDistance(profile, probe), spread: probe.spread, frames: probe.frames }),
          });
        }
      }
    }
  }
  return { trials, echoes };
}

type Trial = ReturnType<typeof run>["trials"][number];
function results(rows: Trial[]) {
  const count = (same: boolean) => {
    const selected = rows.filter((r) => r.same === same);
    return {
      n: selected.length,
      match: selected.filter((r) => r.verdict === "match").length,
      unknown: selected.filter((r) => r.verdict === "unknown").length,
      rejected: selected.filter((r) => r.verdict === "mismatch").length,
    };
  };
  return { enrolledSpeaker: count(true), otherSpeaker: count(false) };
}

if (import.meta.main) {
  const { trials, echoes } = run();
  const conditions = [...new Set(trials.map((t) => t.condition))];
  // Reproduce the conservative baseline using the same acoustic features.
  // It uses one threshold for all durations instead of utilizing additional
  // voiced evidence on longer utterances.
  const fixed = trials.map((row): Trial => {
    if (row.verdict !== "mismatch" || (row.pitch! > 6 && row.shape! > 2)) return row;
    return { ...row, verdict: "unknown" };
  });
  function summary(values: number[]) {
    values.sort((a, b) => a - b);
    const m = Math.floor(values.length / 2);
    const median = Math.round(50 * (values[m] + values[values.length - 1 - m])) / 100;
    return { min: values[0], median, max: values.at(-1) };
  }
  const report = {
    voices, seedFormula: "(prompt + 1) * 137 + voice",
    byCondition: Object.fromEntries(conditions.map((c) => [c, results(trials.filter((t) => t.condition === c))])),
    fixedThreshold: results(fixed),
    overall: results(trials),
    heldOutFixedThreshold: results(fixed.filter((t) => t.prompt >= calibration.length)),
    heldOutPrompts: results(trials.filter((t) => t.prompt >= calibration.length)),
    echo: {
      n: echoes.length,
      reductionDb: summary(echoes.map((r) => r.echoReductionDb)),
      nearSnrBeforeDb: summary(echoes.map((r) => r.nearSnrBeforeDb)),
      nearSnrAfterDb: summary(echoes.map((r) => r.nearSnrAfterDb)),
    },
    ...(process.argv.includes("--details") && { trials, echoes }),
  };
  console.log(JSON.stringify(report, null, 2));
}
