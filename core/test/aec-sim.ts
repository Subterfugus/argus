/**
 * A simulated room for the echo canceller: what Argus plays (24 kHz) goes out through a speaker (output latency,
 * a little loudspeaker distortion), a room (an exponentially decaying impulse response) and into the mic (16 kHz)
 * with the user's own speech and some noise. Mic frames arrive with jitter, like the desktop app's WebSocket.
 * Used by test/aec.test.ts and scripts/aec-eval.ts.
 */
import { EchoCanceller, Fft, StreamResampler, type AecOptions } from "../src/voice/aec.ts";

export const SR = 16000;

/** Deterministic PRNG (mulberry32). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Room impulse response: direct path after `directMs`, then a diffuse tail decaying to −60 dB in rt60. */
export function roomImpulse(o: { directMs: number; rt60: number; gain: number; seed?: number; sr?: number }): Float32Array {
  const sr = o.sr ?? SR;
  const r = rng(o.seed ?? 7);
  const direct = Math.round((o.directMs / 1000) * sr);
  const len = direct + Math.round(o.rt60 * sr);
  const h = new Float32Array(len);
  h[direct] = 1;
  const k = Math.log(1000) / (o.rt60 * sr);
  for (let i = direct + Math.round(0.002 * sr); i < len; i++) h[i] = (r() * 2 - 1) * 0.35 * Math.exp(-k * (i - direct));
  let e = 0;
  for (const v of h) e += v * v;
  const g = o.gain / Math.sqrt(e);
  for (let i = 0; i < len; i++) h[i]! *= g;
  return h;
}

/** Linear convolution via FFT. */
export function convolve(x: Float32Array, h: Float32Array): Float32Array {
  let size = 1;
  while (size < x.length + h.length) size <<= 1;
  const f = new Fft(size);
  const ar = new Float64Array(size);
  const ai = new Float64Array(size);
  const br = new Float64Array(size);
  const bi = new Float64Array(size);
  ar.set(x);
  br.set(h);
  f.forward(ar, ai);
  f.forward(br, bi);
  for (let k = 0; k < size; k++) {
    const re = ar[k]! * br[k]! - ai[k]! * bi[k]!;
    const im = ar[k]! * bi[k]! + ai[k]! * br[k]!;
    ar[k] = re;
    ai[k] = im;
  }
  f.inverse(ar, ai);
  return Float32Array.from(ar.subarray(0, x.length + h.length - 1));
}

/** Speech-like test signal: noise shaped by a few moving formants, in syllables (~4 Hz) with pauses. */
export function speechLike(seconds: number, sr: number, seed: number, pitch = 120): Float32Array {
  const r = rng(seed);
  const n = Math.round(seconds * sr);
  const out = new Float32Array(n);
  let phase = 0;
  // Two resonators (formants) fed by a glottal pulse train + noise.
  let f1 = 500;
  let f2 = 1500;
  let y1a = 0, y1b = 0, y2a = 0, y2b = 0;
  let syl = 0;
  let sylLen = 0;
  let amp = 0;
  for (let i = 0; i < n; i++) {
    if (syl <= 0) {
      sylLen = Math.round((0.12 + r() * 0.22) * sr);
      syl = sylLen;
      const pause = r() < 0.15;
      amp = pause ? 0 : 0.5 + r() * 0.5;
      f1 = 300 + r() * 600;
      f2 = 900 + r() * 1800;
    }
    const env = amp * Math.sin((Math.PI * (sylLen - syl)) / sylLen) ** 2;
    syl--;
    const f0 = pitch * (1 + 0.1 * Math.sin((2 * Math.PI * i) / sr * 3));
    phase += f0 / sr;
    let src = 0;
    if (phase >= 1) {
      phase -= 1;
      src = 1;
    }
    src += (r() * 2 - 1) * 0.08;
    const res = (f: number, bw: number) => {
      const R = Math.exp((-Math.PI * bw) / sr);
      return { a1: 2 * R * Math.cos((2 * Math.PI * f) / sr), a2: -R * R };
    };
    const c1 = res(f1, 90);
    const c2 = res(f2, 120);
    const v1 = src + c1.a1 * y1a + c1.a2 * y1b;
    y1b = y1a;
    y1a = v1;
    const v2 = src + c2.a1 * y2a + c2.a2 * y2b;
    y2b = y2a;
    y2a = v2;
    out[i] = env * (v1 * 0.04 + v2 * 0.03);
  }
  // Normalise to −20 dBFS RMS.
  let e = 0;
  for (const v of out) e += v * v;
  const g = 0.1 / Math.sqrt(e / n + 1e-12);
  for (let i = 0; i < n; i++) out[i]! *= g;
  return out;
}

export interface SimOptions {
  /** What Argus plays, at farRate. */
  far: Float32Array;
  farRate: number;
  /** The user's speech at 16 kHz, and where it starts (s). */
  near?: Float32Array;
  nearAt?: number;
  /** When playback starts (s), and the output path's latency after the write (ms). */
  playAt?: number;
  outLatencyMs?: number;
  /** Speaker → mic. */
  rir?: Float32Array;
  /** Loudspeaker distortion (tanh drive; 0 = none). */
  drive?: number;
  noiseDb?: number;
  /** Mic frame size (samples) and arrival jitter (ms). */
  frame?: number;
  jitterMs?: number;
  seconds?: number;
  aec?: AecOptions | false;
  seed?: number;
}

export interface SimResult {
  /** What the mic picked up (echo + near + noise). */
  mic: Float32Array;
  /** The echo alone, and the near-end alone, as they reach the mic. */
  echo: Float32Array;
  near: Float32Array;
  /** The canceller's output, aligned with `mic` (its block delay removed). */
  out: Float32Array;
  /** Output delay of the canceller (samples). */
  latency: number;
  aec: EchoCanceller | null;
}

/** Run the room and the canceller. */
export function simulate(o: SimOptions): SimResult {
  const r = rng(o.seed ?? 3);
  const playAt = o.playAt ?? 0.5;
  const outLat = o.outLatencyMs ?? 40;
  const far16 = new StreamResampler(o.farRate, SR, 32).process(o.far);
  const seconds = o.seconds ?? playAt + far16.length / SR + 1.5;
  const n = Math.round(seconds * SR);
  const rir = o.rir ?? roomImpulse({ directMs: 3, rt60: 0.35, gain: 0.5 });
  // The speaker: distortion, then the room.
  const drive = o.drive ?? 0;
  const spk = drive > 0 ? far16.map((v) => Math.tanh(v * drive) / drive) : far16;
  const wet = convolve(spk, rir);
  const echo = new Float32Array(n);
  const start = Math.round((playAt + outLat / 1000) * SR);
  for (let i = 0; i < wet.length && start + i < n; i++) echo[start + i] = wet[i]!;
  const near = new Float32Array(n);
  if (o.near) {
    const at = Math.round((o.nearAt ?? 0) * SR);
    for (let i = 0; i < o.near.length && at + i < n; i++) near[at + i] = o.near[i]!;
  }
  const noise = 10 ** ((o.noiseDb ?? -60) / 20);
  const mic = new Float32Array(n);
  for (let i = 0; i < n; i++) mic[i] = echo[i]! + near[i]! + (r() * 2 - 1) * noise * 1.7;

  if (o.aec === false) return { mic, echo, near, out: mic.slice(), latency: 0, aec: null };
  const aec = new EchoCanceller(o.aec ?? {});
  const frame = o.frame ?? 320;
  const jitter = o.jitterMs ?? 15;
  // Playback: Argus writes the whole clip in ~100 ms pieces as it arrives (faster than real time).
  const farPcm = new Int16Array(o.far.length);
  for (let i = 0; i < o.far.length; i++) farPcm[i] = Math.max(-32768, Math.min(32767, Math.round(o.far[i]! * 32767)));
  const piece = Math.round(o.farRate / 10);
  const writes: { at: number; pcm: Int16Array }[] = [];
  for (let i = 0, k = 0; i < farPcm.length; i += piece, k++) writes.push({ at: playAt * 1000 + k * 30, pcm: farPcm.subarray(i, Math.min(farPcm.length, i + piece)) });
  const outParts: Float32Array[] = [];
  let w = 0;
  for (let f = 0; f * frame < n; f++) {
    const captured = ((f + 1) * frame * 1000) / SR;
    const arrives = captured + 8 + r() * jitter;
    while (w < writes.length && writes[w]!.at <= arrives) {
      aec.playWrite(writes[w]!.pcm, o.farRate, writes[w]!.at);
      w++;
    }
    outParts.push(aec.processFloat(mic.subarray(f * frame, Math.min(n, (f + 1) * frame)), arrives));
  }
  let total = 0;
  for (const p of outParts) total += p.length;
  const raw = new Float32Array(total);
  let off = 0;
  for (const p of outParts) {
    raw.set(p, off);
    off += p.length;
  }
  const latency = o.aec && o.aec.suppress === false ? 0 : 256;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = raw[i + latency] ?? 0;
  return { mic, echo, near, out, latency, aec };
}

/** Energy ratio in dB of a over b within [from, to) seconds. */
export function ratioDb(a: Float32Array, b: Float32Array, from: number, to: number): number {
  let ea = 0;
  let eb = 0;
  for (let i = Math.round(from * SR); i < Math.min(a.length, Math.round(to * SR)); i++) {
    ea += a[i]! * a[i]!;
    eb += b[i]! * b[i]!;
  }
  return 10 * Math.log10((ea + 1e-15) / (eb + 1e-15));
}
