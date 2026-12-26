/**
 * Acoustic echo cancellation for the desktop mic (what the speakers play comes back into the mic).
 *
 * Argus knows exactly what it plays: every piece written to /audio/out is copied into an EchoReference,
 * resampled to 16 kHz and placed on the mic's own sample clock (where it would be heard if it played at once).
 * The EchoCanceller then removes it from the mic:
 *
 *   • a bulk-delay estimate (GCC-PHAT over ~1 s windows, while Argus speaks) for long output paths
 *     (Bluetooth speakers); the adaptive filter itself covers 0–256 ms after that delay;
 *   • a partitioned-block frequency-domain adaptive filter (MDF, the same family as Speex's canceller):
 *     256-sample blocks, 16 partitions, with a foreground/background pair so talking over Argus
 *     (double talk) doesn't wreck the filter;
 *   • a residual echo suppressor (per-bin Wiener gain from the echo estimate and its leakage, with a decaying
 *     tail for the room's reverb beyond the filter).
 *
 * Pure TypeScript: nothing native to bundle. About 1–2% of one core while Argus speaks; while nothing has
 * played for a moment it is a plain copy (no FFTs).
 */

const SR = 16000;

// ───────────────────────────── FFT ─────────────────────────────

/** In-place iterative radix-2 complex FFT of a fixed size. */
export class Fft {
  readonly n: number;
  private readonly cos: Float64Array;
  private readonly sin: Float64Array;
  private readonly rev: Uint32Array;

  constructor(n: number) {
    if (n < 2 || (n & (n - 1)) !== 0) throw new Error("FFT size must be a power of two");
    this.n = n;
    this.cos = new Float64Array(n / 2);
    this.sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) {
      this.cos[i] = Math.cos((2 * Math.PI * i) / n);
      this.sin[i] = Math.sin((2 * Math.PI * i) / n);
    }
    this.rev = new Uint32Array(n);
    const bits = Math.log2(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r = (r << 1) | ((i >> b) & 1);
      this.rev[i] = r;
    }
  }

  /** Forward transform (e^-i). */
  forward(re: Float64Array, im: Float64Array): void {
    this.run(re, im, false);
  }

  /** Inverse transform, scaled by 1/n. */
  inverse(re: Float64Array, im: Float64Array): void {
    this.run(re, im, true);
    const s = 1 / this.n;
    for (let i = 0; i < this.n; i++) {
      re[i]! *= s;
      im[i]! *= s;
    }
  }

  private run(re: Float64Array, im: Float64Array, inv: boolean): void {
    const n = this.n;
    const rev = this.rev;
    for (let i = 0; i < n; i++) {
      const j = rev[i]!;
      if (j > i) {
        let t = re[i]!;
        re[i] = re[j]!;
        re[j] = t;
        t = im[i]!;
        im[i] = im[j]!;
        im[j] = t;
      }
    }
    const sgn = inv ? 1 : -1;
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1;
      const step = n / size;
      for (let start = 0; start < n; start += size) {
        for (let k = 0; k < half; k++) {
          const wr = this.cos[k * step]!;
          const wi = sgn * this.sin[k * step]!;
          const a = start + k;
          const b = a + half;
          const xr = re[b]! * wr - im[b]! * wi;
          const xi = re[b]! * wi + im[b]! * wr;
          re[b] = re[a]! - xr;
          im[b] = im[a]! - xi;
          re[a]! += xr;
          im[a]! += xi;
        }
      }
    }
  }
}

// ───────────────────────────── resampling ─────────────────────────────

/**
 * Streaming band-limited resampler (windowed sinc, any ratio). Used for the far-end reference (24 kHz voice →
 * 16 kHz mic rate): its low-pass matches what the desktop app's own resampler leaves in the mic signal.
 */
export class StreamResampler {
  readonly from: number;
  readonly to: number;
  private readonly half: number;
  private readonly step: number;
  private readonly fc: number;
  private buf: Float64Array = new Float64Array(0);
  /** Position of the next output sample, in input samples from buf[0]. */
  private t: number;

  constructor(from: number, to: number, halfTaps = 16) {
    this.from = from;
    this.to = to;
    this.half = halfTaps;
    this.step = from / to;
    this.fc = Math.min(1, to / from) * 0.92;
    // Start with `half` samples of history (zeros), so the first output sample is the first input sample.
    this.buf = new Float64Array(halfTaps);
    this.t = halfTaps;
  }

  process(x: Float32Array | Int16Array, scale = 1): Float32Array {
    if (this.from === this.to) {
      const o = new Float32Array(x.length);
      for (let i = 0; i < x.length; i++) o[i] = x[i]! * scale;
      return o;
    }
    const nb = new Float64Array(this.buf.length + x.length);
    nb.set(this.buf);
    for (let i = 0; i < x.length; i++) nb[this.buf.length + i] = x[i]! * scale;
    this.buf = nb;
    const out: number[] = [];
    const h = this.half;
    const fc = this.fc;
    while (Math.floor(this.t) + h < nb.length) {
      const c = Math.floor(this.t);
      const frac = this.t - c;
      let s = 0;
      for (let k = -h + 1; k <= h; k++) {
        const d = k - frac; // distance from the output instant
        const arg = Math.PI * fc * d;
        const sinc = Math.abs(d) < 1e-9 ? 1 : Math.sin(arg) / arg;
        const w = 0.5 + 0.5 * Math.cos((Math.PI * d) / h); // Hann over ±h
        s += nb[c + k]! * fc * sinc * w;
      }
      out.push(s);
      this.t += this.step;
    }
    // Drop what is no longer needed (keep `h` samples of history before the next position).
    const keepFrom = Math.max(0, Math.floor(this.t) - h);
    this.buf = nb.slice(keepFrom);
    this.t -= keepFrom;
    return Float32Array.from(out);
  }
}

// ───────────────────────────── far-end reference ─────────────────────────────

const REF_CAPACITY = SR * 60;

/**
 * What the speakers are playing, on the mic's sample clock. Each written piece is placed right after the
 * previous one (the desktop app plays them back to back), or at "now" when the speakers had run dry. "Now" is
 * the mic sample index that matches the wall clock, from the mic frames' arrival times (the earliest-arriving
 * frames win, so network and scheduling jitter don't move the reference).
 */
export class EchoReference {
  private readonly ring = new Float32Array(REF_CAPACITY);
  /** Absolute mic sample index where the next far-end sample goes. */
  writeEnd = 0;
  /** Absolute index of the first sample of the current stretch of playback. */
  runStart = 0;
  private micTotal = 0;
  private offset = -Infinity;
  private lastMicAt = 0;
  private gains: { at: number; from: number; target: number; length: number }[] = [];
  private rs: StreamResampler | null = null;

  /** A mic frame of `n` samples arrived at `nowMs` (performance.now() / Date.now() — one clock). */
  onMic(n: number, nowMs: number): void {
    this.micTotal += n;
    const o = this.micTotal - (nowMs * SR) / 1000;
    // After a suspended mic (e.g. a call), wall time has advanced without samples.
    // Slow drift correction alone would misalign playback for minutes or hours.
    if (nowMs - this.lastMicAt > 500 && this.offset - o > SR / 2) {
      this.offset = o;
      this.gains = [];
      this.runStart = this.writeEnd = this.micTotal - n;
      this.ring.fill(0);
      if (this.rs) this.rs = new StreamResampler(this.rs.from, SR);
    }
    // Earliest arrival = least latency. Let it sink slowly (≈1.5 ms/s) to follow clock drift.
    const decayed = this.offset - (nowMs - this.lastMicAt > 0 ? ((nowMs - this.lastMicAt) * SR) / 1000 / 600 : 0);
    this.offset = Number.isFinite(this.offset) ? Math.max(o, decayed) : o;
    this.lastMicAt = nowMs;
  }

  micTotalSamples(): number {
    return this.micTotal;
  }

  /** The native device changes the gain of samples already queued. Keep the unscaled PCM so
   * delayed filters and delay estimation can still read the exact pre-duck history. */
  duck(on: boolean, nowMs: number): void {
    const at = this.micAt(nowMs);
    this.gains.push({ at, from: this.gainAt(at), target: on ? 0.16 : 1, length: SR * (on ? 0.012 : 0.065) });
    if (this.gains.length > 128) this.gains.shift();
  }

  private gainAt(index: number): number {
    for (let i = this.gains.length - 1; i >= 0; i--) {
      const g = this.gains[i];
      if (index >= g.at) return g.from + (g.target - g.from) * Math.min(1, (index - g.at) / g.length);
    }
    return 1;
  }

  /** The mic sample index being captured at `nowMs` (by the smoothed clock). */
  micAt(nowMs: number): number {
    if (!Number.isFinite(this.offset)) return this.micTotal;
    return Math.round((nowMs * SR) / 1000 + this.offset);
  }

  /** A playback stream starts at `sampleRate`. */
  begin(sampleRate: number): void {
    if (!this.rs || this.rs.from !== sampleRate) this.rs = new StreamResampler(sampleRate, SR);
  }

  /** PCM s16 mono at the stream's rate, as it is sent to the speakers. */
  write(pcm: Int16Array, nowMs: number, sampleRate?: number): void {
    if (sampleRate) this.begin(sampleRate);
    if (!this.rs) this.begin(24000);
    const f = this.rs!.process(pcm, 1 / 32768);
    if (!f.length) return;
    const now = this.micAt(nowMs);
    let start = this.writeEnd;
    if (now > start) {
      // The speakers ran dry (or this is the first piece): this piece starts playing now.
      if (now - this.writeEnd > 2400) this.runStart = now; // a real break, not a few ms of slack
      start = now;
    }
    // Never schedule further ahead than the ring can hold.
    if (start + f.length - this.micTotal > REF_CAPACITY - SR) return;
    // Bound the work on the first syllable after a long idle period.
    if (start - this.writeEnd >= REF_CAPACITY) this.ring.fill(0);
    else for (let i = this.writeEnd; i < start; i++) this.ring[i % REF_CAPACITY] = 0;
    for (let i = 0; i < f.length; i++) this.ring[(start + i) % REF_CAPACITY] = f[i]!;
    this.writeEnd = start + f.length;
  }

  /** Playback was flushed (barge-in, stop): what was queued won't play. A little is still in the device's buffer. */
  stop(nowMs: number): void {
    const cut = this.micAt(nowMs) + Math.round(0.08 * SR);
    if (cut < this.writeEnd) {
      for (let i = Math.max(cut, this.writeEnd - REF_CAPACITY); i < this.writeEnd; i++) this.ring[i % REF_CAPACITY] = 0;
      this.writeEnd = Math.max(cut, 0);
    }
  }

  /** The reference from absolute index `from`, `n` samples (zeros where nothing played). */
  read(from: number, n: number, out: Float64Array = new Float64Array(n)): Float64Array {
    const last = this.gains.at(-1);
    const scaled = last && (last.target !== 1 || from < last.at + last.length);
    for (let i = 0; i < n; i++) {
      const idx = from + i;
      out[i] = idx < 0 || idx >= this.writeEnd || idx < this.writeEnd - REF_CAPACITY + SR ? 0 : this.ring[idx % REF_CAPACITY]!;
      if (scaled) out[i] *= this.gainAt(idx);
    }
    return out;
  }

  /** Something plays (or played) within [from, to). */
  activeIn(from: number, to: number): boolean {
    return this.writeEnd > from && this.runStart < to && this.writeEnd > this.runStart;
  }
}

// ───────────────────────────── delay estimation ─────────────────────────────

/**
 * GCC-PHAT between the mic and the reference: the lag (samples, ≥ 0) at which the reference shows up in the mic,
 * or null when there's no clear peak.
 */
export function estimateDelay(mic: Float64Array, ref: Float64Array, maxLag: number, fft?: Fft): { lag: number; strength: number } | null {
  const n = mic.length;
  let size = 1;
  while (size < n + maxLag) size <<= 1;
  const f = fft && fft.n === size ? fft : new Fft(size);
  const ar = new Float64Array(size);
  const ai = new Float64Array(size);
  const br = new Float64Array(size);
  const bi = new Float64Array(size);
  ar.set(mic.subarray(0, Math.min(n, size)));
  br.set(ref.subarray(0, Math.min(ref.length, size)));
  f.forward(ar, ai);
  f.forward(br, bi);
  // Cross-spectrum mic · conj(ref), whitened (PHAT).
  for (let k = 0; k < size; k++) {
    const re = ar[k]! * br[k]! + ai[k]! * bi[k]!;
    const im = ai[k]! * br[k]! - ar[k]! * bi[k]!;
    const mag = Math.hypot(re, im) + 1e-12;
    ar[k] = re / mag;
    ai[k] = im / mag;
  }
  f.inverse(ar, ai);
  // ar[l] = Σ mic[n+l]·ref[n]: the reference `l` samples later in the mic.
  let best = -1;
  let bestV = -Infinity;
  let sum = 0;
  for (let l = 0; l <= maxLag; l++) {
    const v = ar[l]!;
    sum += Math.abs(v);
    if (v > bestV) {
      bestV = v;
      best = l;
    }
  }
  const mean = sum / (maxLag + 1);
  const strength = bestV / (mean + 1e-12);
  return strength > 8 ? { lag: best, strength } : null;
}

// ───────────────────────────── the canceller ─────────────────────────────

export interface AecOptions {
  /** Block size (samples at 16 kHz). Default 256 (16 ms). */
  block?: number;
  /** Filter partitions: tail = block × partitions. Default 16 (256 ms). */
  partitions?: number;
  /** Longest output delay looked for (ms). Default 600. */
  maxDelayMs?: number;
  /** Residual echo suppression after the filter. Default true. */
  suppress?: boolean;
  /** Fixed bulk delay (samples), no estimation (tests). */
  fixedDelay?: number;
}

export interface AecStats {
  /** Argus was audible in the last block. */
  active: boolean;
  /** Bulk delay in use (ms). */
  delayMs: number;
  /** Echo return loss enhancement over the last active second (dB): how much quieter the echo got. */
  erleDb: number;
  blocks: number;
}

/** Complex vector of length m. */
type Cv = { re: Float64Array; im: Float64Array };
const cv = (m: number): Cv => ({ re: new Float64Array(m), im: new Float64Array(m) });

export class EchoCanceller {
  readonly ref = new EchoReference();
  private readonly N: number;
  private readonly M: number;
  private readonly K: number;
  private readonly fft: Fft;
  private readonly suppress: boolean;
  private readonly maxLag: number;
  private readonly fixedDelay: number | null;
  // input/output staging
  private inBuf: Float64Array;
  private inLen = 0;
  /** Absolute mic index of inBuf[0]. */
  private inIdx = 0;
  private outQ: Float32Array[] = [];
  // far-end history
  private readonly xPrev: Float64Array;
  private readonly X: Cv[];
  private xHead = 0;
  private readonly Wf: Cv[];
  private readonly Wb: Cv[];
  private readonly P: Float64Array;
  private Sf = 0;
  private Sb = 0;
  /** Residual-to-echo-estimate energy ratio while only Argus talks (how well the filter does). */
  private rho = 1;
  /** Blocks of double talk left (hangover). */
  private dtHang = 0;
  /** Echo-only gate gain (1 = open). */
  private gate = 1;
  private constrainAt = 0;
  // suppressor (STFT over e and y)
  private readonly win: Float64Array;
  private readonly ePrev: Float64Array;
  private readonly yPrev: Float64Array;
  private readonly ola: Float64Array;
  private readonly R: Float64Array;
  private readonly Gprev: Float64Array;
  private readonly Se: Float64Array;
  private readonly Sy: Float64Array;
  private leak = 0.1;
  private Pey = 0;
  private Pyy = 0;
  private wasActive = false;
  // delay estimation
  private delay = 0;
  private readonly micHist: Float64Array;
  private micHistLen = 0;
  private sinceEstimate = 0;
  private lastEst: number | null = null;
  private estFft: Fft | null = null;
  // stats
  private dE = 0;
  private eE = 0;
  private blocks = 0;
  private active = false;
  // scratch
  private readonly tr: Float64Array;
  private readonly ti: Float64Array;
  private readonly refBlock: Float64Array;

  constructor(o: AecOptions = {}) {
    this.N = o.block ?? 256;
    this.M = this.N * 2;
    this.K = o.partitions ?? 16;
    this.fft = new Fft(this.M);
    this.suppress = o.suppress !== false;
    this.maxLag = Math.round(((o.maxDelayMs ?? 600) / 1000) * SR);
    this.fixedDelay = o.fixedDelay ?? null;
    if (this.fixedDelay !== null) this.delay = this.fixedDelay;
    this.inBuf = new Float64Array(this.N * 8);
    this.xPrev = new Float64Array(this.N);
    this.X = Array.from({ length: this.K }, () => cv(this.M));
    this.Wf = Array.from({ length: this.K }, () => cv(this.M));
    this.Wb = Array.from({ length: this.K }, () => cv(this.M));
    this.P = new Float64Array(this.M).fill(1e-6);
    this.win = new Float64Array(this.M);
    for (let i = 0; i < this.M; i++) this.win[i] = Math.sqrt(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / this.M)); // sqrt-Hann (periodic): perfect reconstruction at 50%
    this.ePrev = new Float64Array(this.N);
    this.yPrev = new Float64Array(this.N);
    this.ola = new Float64Array(this.N);
    this.R = new Float64Array(this.M / 2 + 1);
    this.Gprev = new Float64Array(this.M / 2 + 1).fill(1);
    this.Se = new Float64Array(this.M / 2 + 1);
    this.Sy = new Float64Array(this.M / 2 + 1);
    this.micHist = new Float64Array(SR * 2 + this.maxLag);
    this.tr = new Float64Array(this.M);
    this.ti = new Float64Array(this.M);
    this.refBlock = new Float64Array(this.N);
  }

  stats(): AecStats {
    return { active: this.active, delayMs: Math.round((this.delay / SR) * 1000), erleDb: this.erle(), blocks: this.blocks };
  }

  private erle(): number {
    return this.eE > 0 && this.dE > 0 ? 10 * Math.log10(this.dE / this.eE) : 0;
  }

  /** The playback side: call with what goes to the speakers. */
  playBegin(sampleRate: number): void {
    this.ref.begin(sampleRate);
  }
  playWrite(pcm: Int16Array, sampleRate: number, nowMs = performance.now()): void {
    this.ref.write(pcm, nowMs, sampleRate);
  }
  playStop(nowMs = performance.now()): void {
    this.ref.stop(nowMs);
  }

  /**
   * One mic frame (16 kHz s16) in, echo-cancelled audio out. The output runs one or two blocks (16–32 ms)
   * behind the input; over time it has exactly as many samples.
   */
  process(pcm: Int16Array, nowMs = performance.now()): Int16Array {
    this.ref.onMic(pcm.length, nowMs);
    if (this.inLen + pcm.length > this.inBuf.length) {
      const nb = new Float64Array(Math.max(this.inBuf.length * 2, this.inLen + pcm.length));
      nb.set(this.inBuf.subarray(0, this.inLen));
      this.inBuf = nb;
    }
    for (let i = 0; i < pcm.length; i++) this.inBuf[this.inLen + i] = pcm[i]! / 32768;
    this.inLen += pcm.length;
    const N = this.N;
    let off = 0;
    while (this.inLen - off >= N) {
      const d = this.inBuf.subarray(off, off + N);
      this.outQ.push(this.block(d, this.inIdx + off));
      off += N;
    }
    if (off) {
      this.inBuf.copyWithin(0, off, this.inLen);
      this.inLen -= off;
      this.inIdx += off;
    }
    let total = 0;
    for (const b of this.outQ) total += b.length;
    const out = new Int16Array(total);
    let o = 0;
    for (const b of this.outQ) {
      for (let i = 0; i < b.length; i++) {
        const v = Math.max(-1, Math.min(1, b[i]!));
        out[o++] = v < 0 ? Math.round(v * 32768) : Math.round(v * 32767);
      }
    }
    this.outQ = [];
    return out;
  }

  /** Float in/out variant (tests, the measurement script). */
  processFloat(x: Float32Array, nowMs = performance.now()): Float32Array {
    const pcm = new Int16Array(x.length);
    for (let i = 0; i < x.length; i++) {
      const v = Math.max(-1, Math.min(1, x[i]!));
      pcm[i] = v < 0 ? Math.round(v * 32768) : Math.round(v * 32767);
    }
    const out = this.process(pcm, nowMs);
    const f = new Float32Array(out.length);
    for (let i = 0; i < out.length; i++) f[i] = out[i]! / 32768;
    return f;
  }

  /** Only at an attempted gain change. Test 40 ms of the raw mic against plausible playback
   * delays. A loud, highly correlated onset is still the speakers while MDF converges. */
  playbackDominates(): boolean {
    const offset = this.suppress ? this.N : 0;
    const n = 640, end = this.inIdx - offset;
    if (this.micHistLen < n + offset || !this.active) return false;
    const mic = this.micHist.subarray(this.micHistLen - offset - n, this.micHistLen - offset);
    const ref = this.ref.read(end - n - this.maxLag, n + this.maxLag);
    let power = 0;
    for (let i = 0; i < n; i += 5) power += mic[i] ** 2;
    // Silence on the physical mic while the residual spikes is a filter artefact.
    if (power < 0.008) return true;
    for (let j = this.maxLag; j >= 0; j -= 2) {
      let dot = 0, refPower = 0;
      for (let i = 0; i < n; i += 5) {
        const v = ref[i + j];
        dot += mic[i] * v;
        refPower += v * v;
      }
      if (refPower > 0.001 && dot * dot > 0.63 * power * refPower) return true;
    }
    return false;
  }

  private pushMicHist(d: Float64Array): void {
    const cap = this.micHist.length;
    if (this.micHistLen + d.length > cap) {
      const drop = this.micHistLen + d.length - cap;
      this.micHist.copyWithin(0, drop, this.micHistLen);
      this.micHistLen -= drop;
    }
    this.micHist.set(d, this.micHistLen);
    this.micHistLen += d.length;
  }

  /** Every ~0.5 s of playback: look for the bulk delay, and move the filter's window when it's outside it. */
  private maybeEstimateDelay(blockIdx: number): void {
    if (this.fixedDelay !== null) return;
    this.sinceEstimate += this.N;
    if (this.sinceEstimate < SR / 2) return;
    const W = SR; // 1 s of mic
    if (this.micHistLen < W) return;
    this.sinceEstimate = 0;
    const end = blockIdx + this.N; // mic index after this block
    const mic = this.micHist.subarray(this.micHistLen - W, this.micHistLen);
    // Reference from end-W-maxLag … end, zero-padded in front so lag l lines up.
    const ref = this.ref.read(end - W - this.maxLag, W + this.maxLag);
    let e = 0;
    for (let i = 0; i < ref.length; i++) e += ref[i]! * ref[i]!;
    if (e / ref.length < 1e-6) return; // too little playback to tell
    // Correlate mic[n] with ref[n - l]: shift so ref index maxLag lines up with mic index 0.
    const micPad = new Float64Array(W + this.maxLag);
    micPad.set(mic, this.maxLag);
    let size = 1;
    while (size < W + 2 * this.maxLag) size <<= 1;
    if (!this.estFft || this.estFft.n !== size) this.estFft = new Fft(size);
    const r = estimateDelay(micPad, ref, this.maxLag, this.estFft);
    if (!r) {
      this.lastEst = null;
      return;
    }
    const prev = this.lastEst;
    this.lastEst = r.lag;
    if (prev === null || Math.abs(prev - r.lag) > 48) return; // needs two that agree
    const tail = this.N * this.K;
    // Inside the window with room on both sides: leave the filter alone.
    if (r.lag >= this.delay + 16 && r.lag <= this.delay + tail / 2) return;
    const next = Math.max(0, r.lag - 64);
    if (next === this.delay) return;
    this.delay = next;
    this.resetFilter();
  }

  private resetFilter(): void {
    for (const w of [...this.Wf, ...this.Wb]) {
      w.re.fill(0);
      w.im.fill(0);
    }
    for (const x of this.X) {
      x.re.fill(0);
      x.im.fill(0);
    }
    this.xPrev.fill(0);
    this.Sf = this.Sb = 0;
    this.rho = 1;
    this.dtHang = 0;
  }

  /** One block: adaptive filter, then the suppressor. */
  private block(d: Float64Array, idx: number): Float32Array {
    const N = this.N;
    const M = this.M;
    const K = this.K;
    this.pushMicHist(d);
    const refIdx = idx - this.delay;
    const span = (K + 2) * N + Math.round(0.3 * SR);
    const active = this.ref.activeIn(refIdx - span, refIdx + N);
    this.active = active;
    this.blocks++;
    if (!active) {
      this.wasActive = false;
      // Plain copy, delayed by the suppressor's one block so the output stays continuous.
      const out = new Float32Array(N);
      if (this.suppress) {
        for (let i = 0; i < N; i++) out[i] = this.ePrev[i]!;
        this.ePrev.set(d);
        this.yPrev.fill(0);
        this.ola.fill(0);
      } else for (let i = 0; i < N; i++) out[i] = d[i]!;
      return out;
    }
    this.maybeEstimateDelay(idx);
    const refIdx2 = idx - this.delay;
    const x = this.ref.read(refIdx2, N, this.refBlock);

    // Far-end spectrum of [previous block, this block]; shift the partition history.
    const tr = this.tr;
    const ti = this.ti;
    tr.set(this.xPrev, 0);
    tr.set(x, N);
    ti.fill(0);
    this.fft.forward(tr, ti);
    this.xHead = (this.xHead + K - 1) % K;
    const X0 = this.X[this.xHead]!;
    X0.re.set(tr);
    X0.im.set(ti);
    this.xPrev.set(x);

    // Per-bin far-end power across all partitions (smoothed).
    const H = M / 2;
    for (let f = 0; f <= H; f++) {
      let p = 0;
      for (let k = 0; k < K; k++) {
        const Xk = this.X[(this.xHead + k) % K]!;
        p += Xk.re[f]! * Xk.re[f]! + Xk.im[f]! * Xk.im[f]!;
      }
      this.P[f] = 0.7 * this.P[f]! + 0.3 * p;
    }

    const yf = this.filter(this.Wf);
    const yb = this.filter(this.Wb);
    const ef = new Float64Array(N);
    const eb = new Float64Array(N);
    let sd = 0;
    let sf = 0;
    let sb = 0;
    let sx = 0;
    let sy = 0;
    for (let i = 0; i < N; i++) {
      sy += yf[i]! * yf[i]!;
      ef[i] = d[i]! - yf[i]!;
      eb[i] = d[i]! - yb[i]!;
      sd += d[i]! * d[i]!;
      sf += ef[i]! * ef[i]!;
      sb += eb[i]! * eb[i]!;
      sx += x[i]! * x[i]!;
    }

    // Double talk: the error is far bigger than the filter's usual residual for this much echo, so someone is
    // talking over Argus. Then adapt slowly and keep the foreground as it is.
    const floorE = 2e-6 * N;
    const dtNow = sx > 1e-7 * N && sf > 4 * this.rho * sy + floorE && this.rho < 0.5;
    if (dtNow) this.dtHang = 15;
    else if (this.dtHang > 0) this.dtHang--;
    const dt = this.dtHang > 0;
    if (!dt && sx > 1e-6 * N && sy > floorE) this.rho = Math.max(0.002, Math.min(1, 0.97 * this.rho + 0.03 * (sf / sy)));

    // Adapt the background filter (NLMS in the frequency domain) on its own error.
    tr.fill(0, 0, N);
    tr.set(eb, N);
    ti.fill(0);
    this.fft.forward(tr, ti);
    const mu = dt ? 0.08 : 0.8;
    const reg = 1e-4 * N; // keeps quiet bins from blowing up
    for (let k = 0; k < K; k++) {
      const Xk = this.X[(this.xHead + k) % K]!;
      const Wk = this.Wb[k]!;
      // Real signals: work on bins 0…M/2 and mirror (conjugate) the rest.
      for (let f = 0; f <= H; f++) {
        const g = mu / (this.P[f]! + reg);
        // W += g · conj(X) · E
        const xr = Xk.re[f]!;
        const xi = Xk.im[f]!;
        Wk.re[f]! += g * (xr * tr[f]! + xi * ti[f]!);
        Wk.im[f]! += g * (xr * ti[f]! - xi * tr[f]!);
        if (f > 0 && f < H) {
          Wk.re[M - f] = Wk.re[f]!;
          Wk.im[M - f] = -Wk.im[f]!;
        }
      }
    }
    // Gradient constraint, one partition per block (round robin): keep each partition's filter causal and N long.
    this.constrain(this.Wb[this.constrainAt]!);
    this.constrainAt = (this.constrainAt + 1) % K;

    // Foreground/background: copy whichever is clearly better. Double talk makes the background worse (its
    // update follows the near-end speech), so the foreground keeps what was learned.
    this.Sf = 0.85 * this.Sf + 0.15 * sf;
    this.Sb = 0.85 * this.Sb + 0.15 * sb;
    if (sx > 1e-7 * N) {
      if (!dt && this.Sb < 0.9 * this.Sf) {
        for (let k = 0; k < K; k++) {
          this.Wf[k]!.re.set(this.Wb[k]!.re);
          this.Wf[k]!.im.set(this.Wb[k]!.im);
        }
        this.Sf = this.Sb;
        for (let i = 0; i < N; i++) ef[i] = eb[i]!;
        for (let i = 0; i < N; i++) yf[i] = yb[i]!;
        sf = sb;
      } else if (!dt && this.Sb > 8 * this.Sf + 1e-9) {
        for (let k = 0; k < K; k++) {
          this.Wb[k]!.re.set(this.Wf[k]!.re);
          this.Wb[k]!.im.set(this.Wf[k]!.im);
        }
        this.Sb = this.Sf;
      }
    }

    const out = this.suppress ? this.suppressBlock(ef, yf, !this.wasActive) : Float32Array.from(ef);
    // Echo-only gate: while only Argus talks and the filter has converged, what's left is its own voice, mangled
    // (a recogniser still makes words of it). Duck it a further 20 dB; open at once when someone talks over it.
    if (this.suppress) {
      const target = dt || this.rho > 0.25 || sy < floorE ? 1 : 0.1;
      this.gate = target > this.gate ? target : 0.6 * this.gate + 0.4 * target;
      if (this.gate < 0.999) for (let i = 0; i < N; i++) out[i]! *= this.gate;
    }
    this.wasActive = true;
    // ERLE bookkeeping, far-end blocks only.
    if (sx > 1e-6 * N) {
      let so = 0;
      for (let i = 0; i < N; i++) so += out[i]! * out[i]!;
      this.dE = 0.98 * this.dE + 0.02 * sd;
      this.eE = 0.98 * this.eE + 0.02 * so;
    }
    return out;
  }

  /** Echo estimate (time domain, N samples) of one filter. */
  private filter(W: Cv[]): Float64Array {
    const M = this.M;
    const K = this.K;
    const tr = new Float64Array(M);
    const ti = new Float64Array(M);
    const H = M / 2;
    for (let k = 0; k < K; k++) {
      const Xk = this.X[(this.xHead + k) % K]!;
      const Wk = W[k]!;
      for (let f = 0; f <= H; f++) {
        const xr = Xk.re[f]!;
        const xi = Xk.im[f]!;
        const wr = Wk.re[f]!;
        const wi = Wk.im[f]!;
        tr[f]! += xr * wr - xi * wi;
        ti[f]! += xr * wi + xi * wr;
      }
    }
    for (let f = 1; f < H; f++) {
      tr[M - f] = tr[f]!;
      ti[M - f] = -ti[f]!;
    }
    this.fft.inverse(tr, ti);
    return tr.slice(this.N, M);
  }

  private constrain(W: Cv): void {
    const { re, im } = W;
    this.fft.inverse(re, im);
    re.fill(0, this.N);
    im.fill(0);
    this.fft.forward(re, im);
  }

  /** Residual echo suppression on one block (sqrt-Hann STFT, 50% overlap). Output runs one block behind. */
  private suppressBlock(e: Float64Array, y: Float64Array, fresh: boolean): Float32Array {
    const N = this.N;
    const M = this.M;
    const H = M / 2;
    const er = new Float64Array(M);
    const ei = new Float64Array(M);
    const yr = new Float64Array(M);
    const yi = new Float64Array(M);
    if (fresh) {
      // Coming out of the plain-copy path: the overlap-add buffer must hold the previous frame's second half.
      for (let i = 0; i < N; i++) this.ola[i] = this.ePrev[i]! * this.win[N + i]! * this.win[N + i]!;
      this.R.fill(0);
      this.Gprev.fill(1);
    }
    for (let i = 0; i < N; i++) {
      er[i] = this.ePrev[i]! * this.win[i]!;
      er[N + i] = e[i]! * this.win[N + i]!;
      yr[i] = this.yPrev[i]! * this.win[i]!;
      yr[N + i] = y[i]! * this.win[N + i]!;
    }
    this.ePrev.set(e);
    this.yPrev.set(y);
    this.fft.forward(er, ei);
    this.fft.forward(yr, yi);
    // Leakage: how much of the echo estimate's energy is still in the output (regression of |E|² on |Y|²).
    let sumEY = 0;
    let sumYY = 0;
    for (let f = 0; f <= H; f++) {
      const pe = er[f]! * er[f]! + ei[f]! * ei[f]!;
      const py = yr[f]! * yr[f]! + yi[f]! * yi[f]!;
      const de = pe - this.Se[f]!;
      const dy = py - this.Sy[f]!;
      this.Se[f] = 0.65 * this.Se[f]! + 0.35 * pe;
      this.Sy[f] = 0.65 * this.Sy[f]! + 0.35 * py;
      sumEY += de * dy;
      sumYY += dy * dy;
    }
    this.Pey = 0.95 * this.Pey + 0.05 * sumEY;
    this.Pyy = 0.95 * this.Pyy + 0.05 * sumYY;
    if (this.Pyy > 1e-12) this.leak = Math.max(0.02, Math.min(0.6, this.Pey / this.Pyy));
    const decay = 0.8; // reverb beyond the filter: about 70 ms per e-fold at 16 ms hops
    const floor = 0.05; // −26 dB at most
    for (let f = 0; f <= H; f++) {
      const pe = er[f]! * er[f]! + ei[f]! * ei[f]! + 1e-12;
      const py = yr[f]! * yr[f]! + yi[f]! * yi[f]!;
      const r = Math.max(2 * this.leak * py, decay * this.R[f]!);
      this.R[f] = r;
      let g = 1 - r / pe;
      g = Math.max(floor, Math.min(1, g));
      // Release slowly, attack fast: no echo flutter between words.
      g = Math.min(g, 0.5 * this.Gprev[f]! + 0.5);
      this.Gprev[f] = g;
      er[f]! *= g;
      ei[f]! *= g;
      if (f > 0 && f < H) {
        er[M - f]! *= g;
        ei[M - f]! *= g;
      }
    }
    this.fft.inverse(er, ei);
    const out = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      out[i] = this.ola[i]! + er[i]! * this.win[i]!;
      this.ola[i] = er[N + i]! * this.win[N + i]!;
    }
    return out;
  }
}

// ───────────────────────────── echo in transcripts ─────────────────────────────

const norm = (t: string) =>
  t
    .toLowerCase()
    .replace(/[’']/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);

/**
 * The fallback when the canceller can't take it all out: does what the mic heard look like Argus's own words?
 * True when most of the heard words appear, in order, in what Argus said in the last few seconds.
 * One- and two-word replies ("yes", "stop it") only count as echo when they match the very end of what was said.
 */
export function isEchoOf(heard: string, said: string[]): boolean {
  const h = norm(heard);
  if (!h.length) return false;
  const s = norm(said.join(" "));
  if (!s.length) return false;
  if (h.length <= 2) {
    const tail = s.slice(-h.length).join(" ");
    return tail === h.join(" ") && h.join("").length >= 4;
  }
  // Longest common subsequence of words (heard is short; said is at most a few sentences).
  const n = h.length;
  const m = Math.min(s.length, 200);
  const ss = s.slice(-m);
  let prev = new Uint16Array(m + 1);
  let cur = new Uint16Array(m + 1);
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) cur[j] = h[i - 1] === ss[j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, cur[j - 1]!);
    [prev, cur] = [cur, prev];
    cur.fill(0);
  }
  return prev[m]! / n >= 0.7;
}
