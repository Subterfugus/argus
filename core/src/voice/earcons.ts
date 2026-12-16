/**
 * Earcons: short, quiet tones made in code (no audio files) for the wake word, the end of listening, and a task that
 * takes a while on a voice turn. 24 kHz like the voices, so the speakers' stream never changes rate for them.
 */
export const EARCON_RATE = 24_000;
/**
 * `taken`: always-on listening took an utterance (no tone when it starts, so the room doesn't chime at every word).
 * `alwaysOn` / `alwaysOff`: always-on listening switched on or off from the screen.
 */
export type EarconKind = "wake" | "done" | "working" | "taken" | "alwaysOn" | "alwaysOff";

/** One soft bell-like note: a sine and a quiet octave, 4 ms attack, exponential decay. */
function note(out: Float32Array, startS: number, freq: number, durS: number, peak: number): void {
  const sr = EARCON_RATE;
  const s0 = Math.round(startS * sr);
  const n = Math.round(durS * sr);
  const attack = Math.round(0.004 * sr);
  for (let i = 0; i < n && s0 + i < out.length; i++) {
    const t = i / sr;
    const env = (i < attack ? i / attack : 1) * Math.exp(-t / (durS / 4)) * (i > n - 48 ? (n - i) / 48 : 1);
    out[s0 + i]! += peak * env * (Math.sin(2 * Math.PI * freq * t) + 0.25 * Math.sin(4 * Math.PI * freq * t));
  }
}

const cache = new Map<EarconKind, Int16Array>();

/** The tone as 16-bit PCM at EARCON_RATE (kept after the first call). Peaks stay below -14 dBFS. */
export function earcon(kind: EarconKind): Int16Array {
  const hit = cache.get(kind);
  if (hit) return hit;
  const len = kind === "wake" ? 0.26 : kind === "done" || kind === "taken" ? 0.16 : 0.3;
  const f = new Float32Array(Math.round(len * EARCON_RATE));
  if (kind === "taken") {
    // The "got it" note, lower and softer: heard many times in a row in always-on listening.
    note(f, 0, 523.25, 0.15, 0.05);
  } else if (kind === "alwaysOn") {
    // Two slow, low notes going up: "I'll stay with you".
    note(f, 0, 392, 0.18, 0.07);
    note(f, 0.12, 587.33, 0.18, 0.06);
  } else if (kind === "alwaysOff") {
    // The same notes going down: "back to waiting for my name".
    note(f, 0, 587.33, 0.18, 0.06);
    note(f, 0.12, 392, 0.18, 0.07);
  } else if (kind === "wake") {
    // Rising: "I'm listening".
    note(f, 0, 659.25, 0.16, 0.11);
    note(f, 0.08, 987.77, 0.18, 0.09);
  } else if (kind === "done") {
    // One lower note: "got it".
    note(f, 0, 587.33, 0.16, 0.09);
  } else {
    // Two soft low notes: "on it" while a tool runs.
    note(f, 0, 440, 0.14, 0.07);
    note(f, 0.13, 523.25, 0.17, 0.07);
  }
  const pcm = new Int16Array(f.length);
  for (let i = 0; i < f.length; i++) pcm[i] = Math.max(-32768, Math.min(32767, Math.round(f[i]! * 32767)));
  cache.set(kind, pcm);
  return pcm;
}
