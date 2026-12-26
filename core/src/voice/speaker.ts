/**
 * Local, opt-in similarity filter for hands-free speech. A mismatch can spare
 * the user a response to another voice in the room. It cannot authenticate a
 * person: relatives, recordings, mixed speech and a different microphone can
 * all fool it. No automatic enrollment or learning from untrusted room audio.
 */
import fs from "node:fs";
import path from "node:path";
import { Fft } from "./aec.ts";

export type SpeakerVerdict = "match" | "mismatch" | "unknown";

interface Profile {
  version: 1;
  pitch: number; // median fundamental in semitones above 1 Hz
  spread: number;
  shape: number[]; // mean and variation of the spectral envelope
  frames: number;
}

const SR = 16_000;
const N = 512;
const HOP = 320;
const BANDS = 20;
const FRAME_LIMIT = 96;
const fft = new Fft(N);
const hann = Float64Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1)));
// Triangles uniformly spaced on the mel scale. Stay in the band common
// to a typical Bluetooth headset and a desktop microphone.
const bins = Array.from({ length: BANDS + 2 }, (_, i) =>
  Math.round((850 * (4500 / 850) ** (i / (BANDS + 1)) - 700) * N / SR),
);

/** Normalized autocorrelation on a frame at half rate. Choose the first
 * strong peak to avoid mistaking multiples of the period for the pitch. */
function pitch(x: Float64Array, corr: Float64Array): number {
  let best = 0;
  for (let lag = 23; lag <= 116; lag++) {
    let xy = 0, energy = 0;
    for (let i = lag; i < x.length; i++) {
      const a = x[i], b = x[i - lag];
      xy += a * b;
      energy += a * a + b * b;
    }
    corr[lag] = 2 * xy / (energy + 1e-10);
    best = Math.max(best, corr[lag]);
  }
  for (let i = 24; i <= 115; i++) {
    if (corr[i] >= Math.max(0.55, best * 0.88) && corr[i] >= corr[i - 1] && corr[i] > corr[i + 1])
      return 12 * Math.log2(SR / (2 * i));
  }
  return 0;
}

/** Summarize voiced frames only. The saved representation has no ordered
 * frame features, microphone samples, transcription or phrase. */
export function speakerFeatures(audio: Float32Array): Profile | null {
  if (audio.length < 0.38 * SR) return null;
  // Bound work on a long capture. Include its most recent speech.
  const from = Math.max(0, audio.length - 6 * SR);
  const powers: number[] = [];
  let peak = 0;
  for (let i = from; i + N <= audio.length; i += HOP) {
    let power = 0;
    for (let j = 0; j < N; j++) power += audio[i + j] ** 2;
    peak = Math.max(peak, power / N);
    powers.push(power / N);
  }
  if (!Number.isFinite(peak) || peak < 1e-5) return null;
  const x = new Float64Array(N / 2), corr = new Float64Array(117);
  const re = new Float64Array(N), im = new Float64Array(N);
  const spectrum = new Float64Array(BANDS);
  const sum = new Float64Array(BANDS), square = new Float64Array(BANDS);
  const pitches: number[] = [];
  // Keep main-thread work bounded even at the end of a long utterance.
  // Sample across the full phrase so quiet gaps don't bias the estimate.
  const active: number[] = [];
  for (let i = 0; i < powers.length; i++) if (powers[i] >= Math.max(1e-5, peak * 0.01)) active.push(i);
  const count = Math.min(active.length, FRAME_LIMIT);
  for (let k = 0; k < count; k++) {
    const frame = active[Math.floor((k + 0.5) * active.length / count)];
    const power = powers[frame];
    const start = from + frame * HOP;
    for (let i = 0; i < x.length; i++) x[i] = (audio[start + 2 * i] + audio[start + 2 * i + 1]) / 2;
    const fundamental = pitch(x, corr);
    if (!fundamental) continue;
    pitches.push(fundamental);
    for (let i = 0; i < N; i++) re[i] = hann[i] * audio[start + i];
    im.fill(0);
    fft.forward(re, im);
    let mean = 0;
    for (let i = 0; i < BANDS; i++) {
      const l = bins[i], c = bins[i + 1], r = bins[i + 2];
      let e = 0;
      for (let j = l + 1; j < r; j++) {
        const w = j <= c ? (j - l) / (c - l) : (r - j) / (r - c);
        e += w * (re[j] ** 2 + im[j] ** 2);
      }
      spectrum[i] = 10 * Math.log10(e / (r - l) + power * 0.001);
      mean += spectrum[i] / BANDS;
    }
    for (let i = 0; i < BANDS; i++) {
      const db = spectrum[i] - mean;
      sum[i] += db;
      square[i] += db * db;
    }
  }
  const voiced = pitches.length;
  if (voiced < 9) return null;
  pitches.sort((a, b) => a - b);
  const frames = Math.round(voiced * active.length / count); // Estimated 20 ms voiced frames.
  const at = (q: number) => pitches[Math.floor(voiced * q)];
  const shape = Array.from(sum, (n) => n / voiced);
  const variation = Array.from(square, (n, i) => Math.sqrt(Math.max(0, n / voiced - shape[i] ** 2)));
  if (Math.max(...variation) < 1) return null; // A steady tone.
  return { version: 1, frames, pitch: at(0.5), spread: at(0.75) - at(0.25), shape: [...shape, ...variation] };
}

export function speakerDistance(owner: Profile, sample: Profile) {
  const pitch = Math.abs(owner.pitch - sample.pitch);
  let difference = 0;
  for (let i = 0; i < owner.shape.length; i++) difference += (owner.shape[i] - sample.shape[i]) ** 2;
  return { pitch, shape: Math.sqrt(difference / owner.shape.length) };
}

export function compareSpeakers(owner: Profile, sample: Profile | null): SpeakerVerdict {
  if (!sample || sample.spread > 7) return "unknown";
  const { pitch, shape } = speakerDistance(owner, sample);
  if (pitch < 3 && shape < 2.5) return "match";
  // Brief requests can easily span a large pitch range. With at least
  // 720 ms of voiced evidence, a smaller pitch gap is useful if the
  // spectrum also differs substantially. See scripts/voice-acoustic.ts.
  if (pitch > 6 && shape > 2) return "mismatch";
  if (sample.frames >= 36 && pitch > 4 && shape > 2.75) return "mismatch";
  return "unknown";
}

function valid(p: Profile): boolean {
  return p?.version === 1 && Number.isInteger(p.frames) && p.frames >= 50 && p.frames <= 300 &&
    Number.isFinite(p.pitch) && p.pitch >= 72 && p.pitch <= 102 &&
    Number.isFinite(p.spread) && p.spread >= 0 && p.spread <= 7 &&
    Array.isArray(p.shape) && p.shape.length === BANDS * 2 && p.shape.every((v) => Number.isFinite(v) && Math.abs(v) <= 60);
}

export class SpeakerProfile {
  private readonly file: string;
  private profile: Profile | null = null;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, "voice", "speaker.json");
    try {
      if (fs.statSync(this.file).size > 4096) return;
      const saved = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (valid(saved)) this.profile = saved;
    } catch {} // No usable profile: hands-free listening works as before.
  }

  status(): { enrolled: boolean } {
    return { enrolled: !!this.profile };
  }

  enroll(samples: Float32Array): void {
    const next = speakerFeatures(samples);
    if (!next || !valid(next))
      throw new Error("I couldn't hear enough clear speech. Try speaking normally for five seconds in a quiet room.");
    const tmp = this.file + ".part";
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      // A power cut may have left an unfinished enrollment. Never reuse its permissions.
      fs.rmSync(tmp, { force: true });
      fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600, flag: "wx" });
      fs.renameSync(tmp, this.file);
      this.profile = next;
    } finally {
      try { fs.rmSync(tmp, { force: true }); } catch {}
    }
  }

  classify(samples: Float32Array): SpeakerVerdict {
    if (!this.profile) return "unknown";
    return compareSpeakers(this.profile, speakerFeatures(samples));
  }

  forget(): void {
    fs.rmSync(this.file, { force: true });
    this.profile = null;
    fs.rmSync(this.file + ".part", { force: true });
  }
}
