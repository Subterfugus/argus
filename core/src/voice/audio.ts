/** Small PCM helpers (pure JS). */

export function floatToInt16(f: Float32Array, gain = 1): Int16Array {
  const out = new Int16Array(f.length);
  for (let i = 0; i < f.length; i++) {
    let v = f[i] * gain;
    if (v > 1) v = 1;
    else if (v < -1) v = -1;
    out[i] = v < 0 ? Math.round(v * 32768) : Math.round(v * 32767);
  }
  return out;
}

export function int16ToFloat(p: Int16Array): Float32Array {
  const out = new Float32Array(p.length);
  for (let i = 0; i < p.length; i++) out[i] = p[i] / 32768;
  return out;
}

export function int16ToBuffer(p: Int16Array): Buffer {
  return Buffer.from(p.buffer, p.byteOffset, p.byteLength);
}

/** RIFF/WAVE PCM16 mono. */
export function wavFromInt16(pcm: Int16Array, sampleRate: number): Buffer {
  const data = pcm.byteLength;
  const b = Buffer.alloc(44 + data);
  b.write("RIFF", 0, "ascii");
  b.writeUInt32LE(36 + data, 4);
  b.write("WAVE", 8, "ascii");
  b.write("fmt ", 12, "ascii");
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); // PCM
  b.writeUInt16LE(1, 22); // mono
  b.writeUInt32LE(sampleRate, 24);
  b.writeUInt32LE(sampleRate * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36, "ascii");
  b.writeUInt32LE(data, 40);
  Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).copy(b, 44);
  return b;
}

/** The samples of a RIFF/WAVE PCM16 mono file (what wavFromInt16 writes); null for anything else. */
export function int16FromWav(b: Buffer): { pcm: Int16Array; sampleRate: number } | null {
  if (b.length < 44 || b.toString("ascii", 0, 4) !== "RIFF" || b.toString("ascii", 8, 12) !== "WAVE") return null;
  let sampleRate = 0;
  for (let o = 12; o + 8 <= b.length; ) {
    const id = b.toString("ascii", o, o + 4);
    const size = b.readUInt32LE(o + 4);
    const at = o + 8;
    if (id === "fmt ") {
      if (size < 16 || at + 16 > b.length) return null;
      if (b.readUInt16LE(at) !== 1 || b.readUInt16LE(at + 2) !== 1 || b.readUInt16LE(at + 14) !== 16) return null;
      sampleRate = b.readUInt32LE(at + 4);
    } else if (id === "data") {
      if (sampleRate < 8000 || sampleRate > 96000) return null;
      const n = Math.min(size, b.length - at) & ~1;
      // Copied, so the Int16Array is aligned whatever the buffer's offset.
      return { pcm: new Int16Array(new Uint8Array(b.subarray(at, at + n)).buffer), sampleRate };
    }
    o = at + size + (size & 1);
  }
  return null;
}

export function rms(f: Float32Array | Int16Array, start = 0, end = f.length): number {
  const scale = f instanceof Int16Array ? 1 / 32768 : 1;
  let s = 0;
  const n = Math.max(1, end - start);
  for (let i = start; i < end; i++) {
    const v = f[i] * scale;
    s += v * v;
  }
  return Math.sqrt(s / n);
}

export interface TrimOptions {
  /** Silence kept before the first sound (ms, default 20). */
  leadMs?: number;
  /** Silence kept after the last sound (ms, default 40). */
  trailMs?: number;
  /** A 5 ms window louder than this RMS counts as sound (default −54 dBFS, below soft fricatives). */
  threshold?: number;
}

/**
 * Trim leading and trailing silence, keeping a short margin so soft onsets ("f", "s", "h") and
 * releases are never clipped. Returns a view (subarray) of the input; all-silent input → empty.
 */
export function trimSilence(x: Float32Array, sr: number, o: TrimOptions = {}): Float32Array {
  const win = Math.max(1, Math.round(sr / 200));
  const thr = o.threshold ?? 0.002;
  const loud = (i: number) => rms(x, i, Math.min(x.length, i + win)) > thr;
  let a = 0;
  while (a < x.length && !loud(a)) a += win;
  if (a >= x.length) return x.subarray(0, 0);
  let b = x.length;
  while (b > a && !loud(Math.max(0, b - win))) b -= win;
  const start = Math.max(0, a - Math.round(((o.leadMs ?? 20) * sr) / 1000));
  const end = Math.min(x.length, b + Math.round(((o.trailMs ?? 40) * sr) / 1000));
  return x.subarray(start, end);
}

export interface StreamTrimOptions extends TrimOptions {
  /** Audio held back while more may arrive, so the sentence's trailing silence can be cut (ms, default 400). */
  holdMs?: number;
  /** Deliver audible PCM immediately, holding only the undecided quiet tail. */
  streamVoiced?: boolean;
}

/**
 * trimSilence for audio that arrives in pieces: push() returns what is ready to play (leading silence
 * dropped), end() the rest with the trailing silence cut. Holds up to holdMs while waiting to see
 * whether silence between pieces is a pause or the end of the sentence.
 */
export class StreamTrimmer {
  private held = new Float32Array(0);
  private started = false;
  private readonly win: number;
  private readonly thr: number;
  private readonly lead: number;
  private readonly trail: number;
  private readonly hold: number;
  private readonly streamVoiced: boolean;
  constructor(sr: number, o: StreamTrimOptions = {}) {
    this.win = Math.max(1, Math.round(sr / 200));
    this.thr = o.threshold ?? 0.002;
    this.lead = Math.round(((o.leadMs ?? 20) * sr) / 1000);
    this.trail = Math.round(((o.trailMs ?? 40) * sr) / 1000);
    this.hold = Math.round(((o.holdMs ?? 400) * sr) / 1000);
    this.streamVoiced = o.streamVoiced ?? false;
  }

  /** True once any sound has arrived. */
  voiced(): boolean {
    return this.started;
  }

  push(x: Float32Array): Float32Array {
    if (!x.length) return x;
    const m = new Float32Array(this.held.length + x.length);
    m.set(this.held);
    m.set(x, this.held.length);
    this.held = m;
    if (!this.started) {
      let a = 0;
      while (a < m.length && rms(m, a, Math.min(m.length, a + this.win)) <= this.thr) a += this.win;
      if (a >= m.length) {
        // Silence so far: only the lead margin before the first sound is ever kept.
        this.held = m.slice(Math.max(0, m.length - this.lead - this.win));
        return new Float32Array(0);
      }
      this.held = m.slice(Math.max(0, a - this.lead));
      this.started = true;
    }
    const cut = Math.max(this.held.length - this.hold, this.streamVoiced ? this.lastSound(this.held) : 0);
    if (!cut) return new Float32Array(0);
    const out = this.held.subarray(0, cut);
    this.held = this.held.slice(cut);
    return out;
  }

  private lastSound(h: Float32Array): number {
    let b = h.length;
    while (b > 0 && rms(h, Math.max(0, b - this.win), b) <= this.thr) b = Math.max(0, b - this.win);
    return b;
  }

  end(): Float32Array {
    const h = this.held;
    this.held = new Float32Array(0);
    if (!this.started) return h.subarray(0, 0);
    return h.subarray(0, this.lastSound(h) + this.trail);
  }
}

/** RMS → 0..1 display level (−60 dBFS → 0, −12 dBFS → 1). */
export function levelFromRms(r: number): number {
  if (r <= 1e-6) return 0;
  const db = 20 * Math.log10(r);
  return Math.max(0, Math.min(1, (db + 60) / 48));
}

/** Linear-interpolation resampler (adequate for test fixtures / level math, not for playback). */
export function resampleLinear(x: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return x;
  const n = Math.floor((x.length * to) / from);
  const out = new Float32Array(n);
  const r = from / to;
  for (let i = 0; i < n; i++) {
    const p = i * r;
    const i0 = Math.floor(p);
    const i1 = Math.min(i0 + 1, x.length - 1);
    const t = p - i0;
    out[i] = x[i0] * (1 - t) + x[i1] * t;
  }
  return out;
}

/** Fixed-capacity float ring holding the most recent samples. */
export class FloatRing {
  private readonly buf: Float32Array;
  private pos = 0;
  private fill = 0;
  constructor(capacity: number) {
    this.buf = new Float32Array(capacity);
  }
  push(x: Float32Array): void {
    const cap = this.buf.length;
    if (x.length >= cap) {
      this.buf.set(x.subarray(x.length - cap));
      this.pos = 0;
      this.fill = cap;
      return;
    }
    const first = Math.min(x.length, cap - this.pos);
    this.buf.set(x.subarray(0, first), this.pos);
    if (first < x.length) this.buf.set(x.subarray(first), 0);
    this.pos = (this.pos + x.length) % cap;
    this.fill = Math.min(cap, this.fill + x.length);
  }
  /** Last n samples, oldest first. */
  last(n: number): Float32Array {
    const cap = this.buf.length;
    const k = Math.min(n, this.fill);
    const out = new Float32Array(k);
    const start = (this.pos - k + cap) % cap;
    const first = Math.min(k, cap - start);
    out.set(this.buf.subarray(start, start + first));
    if (first < k) out.set(this.buf.subarray(0, k - first), first);
    return out;
  }
  clear(): void {
    this.pos = 0;
    this.fill = 0;
  }
}

/** Growable float buffer. */
export class FloatBuffer {
  private buf: Float32Array;
  length = 0;
  constructor(initial = 16000 * 4) {
    this.buf = new Float32Array(initial);
  }
  push(x: Float32Array): void {
    if (this.length + x.length > this.buf.length) {
      const nb = new Float32Array(Math.max(this.buf.length * 2, this.length + x.length));
      nb.set(this.buf.subarray(0, this.length));
      this.buf = nb;
    }
    this.buf.set(x, this.length);
    this.length += x.length;
  }
  view(): Float32Array {
    return this.buf.subarray(0, this.length);
  }
  copy(): Float32Array {
    return this.buf.slice(0, this.length);
  }
}
