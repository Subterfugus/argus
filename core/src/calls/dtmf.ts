/**
 * Phone keypad tones (DTMF) for phone menus: generating them in-band (played into the call like Argus's voice;
 * works on any route), and a Goertzel detector (tests, and to check what went out).
 *
 * Google Voice on the web also gets them out of band (RFC 4733, RTCDTMFSender) when its WebRTC call offers it
 * (gvweb/inpage.ts); the in-band tones are the fallback and the only way on the phone + Phone Link route.
 */

const ROWS = [697, 770, 852, 941];
const COLS = [1209, 1336, 1477, 1633];
const KEYPAD = ["123A", "456B", "789C", "*0#D"];

/** Keys a phone menu accepts. */
export const KEY_RE = /^[0-9*#]+$/;

function freqs(key: string): [number, number] | null {
  for (let r = 0; r < 4; r++) {
    const c = KEYPAD[r]!.indexOf(key.toUpperCase());
    if (c >= 0) return [ROWS[r]!, COLS[c]!];
  }
  return null;
}

/**
 * The tones for `keys` (0-9 * #), PCM s16 at `sampleRate`: each key `toneMs` long (default 120; menus need ≥ 40),
 * then `gapMs` of silence. Level about −10 dBFS per tone, with 5 ms ramps (no clicks).
 */
export function dtmfTones(keys: string, sampleRate = 24000, toneMs = 120, gapMs = 100): Int16Array {
  const tone = Math.round((toneMs / 1000) * sampleRate);
  const gap = Math.round((gapMs / 1000) * sampleRate);
  const ramp = Math.round(0.005 * sampleRate);
  const valid = [...keys].filter((k) => freqs(k));
  const out = new Int16Array(valid.length * (tone + gap) + gap);
  let o = gap;
  for (const k of valid) {
    const [lo, hi] = freqs(k)!;
    for (let i = 0; i < tone; i++) {
      const env = Math.min(1, i / ramp, (tone - 1 - i) / ramp);
      const t = i / sampleRate;
      const v = 0.22 * (Math.sin(2 * Math.PI * lo * t) + Math.sin(2 * Math.PI * hi * t)) * env;
      out[o + i] = Math.round(v * 32767);
    }
    o += tone + gap;
  }
  return out;
}

function goertzel(x: Float32Array, start: number, n: number, f: number, sr: number): number {
  const k = (2 * Math.cos((2 * Math.PI * f) / sr));
  let s1 = 0;
  let s2 = 0;
  for (let i = 0; i < n; i++) {
    const s = x[start + i]! + k * s1 - s2;
    s2 = s1;
    s1 = s;
  }
  return s1 * s1 + s2 * s2 - k * s1 * s2;
}

/** The keys in a recording (any rate; 16 kHz call audio). A key counts once per press (≥ 40 ms, then a gap). */
export function detectDtmf(x: Float32Array, sampleRate = 16000): string {
  const n = Math.round(0.02 * sampleRate); // 20 ms blocks
  let out = "";
  let last = "";
  let run = 0;
  for (let b = 0; b + n <= x.length; b += n) {
    let e = 0;
    for (let i = 0; i < n; i++) e += x[b + i]! * x[b + i]!;
    let key = "";
    if (e / n > 1e-5) {
      const pr = ROWS.map((f) => goertzel(x, b, n, f, sampleRate));
      const pc = COLS.map((f) => goertzel(x, b, n, f, sampleRate));
      const r = pr.indexOf(Math.max(...pr));
      const c = pc.indexOf(Math.max(...pc));
      const total = (e * n) / 2;
      // Both tones present and most of the block's energy in them.
      const share = (pr[r]! + pc[c]!) / (total + 1e-12);
      const otherR = Math.max(...pr.filter((_, i) => i !== r));
      const otherC = Math.max(...pc.filter((_, i) => i !== c));
      if (share > 0.5 && pr[r]! > 8 * otherR && pc[c]! > 8 * otherC && pr[r]! < 8 * pc[c]! && pc[c]! < 8 * pr[r]!) key = KEYPAD[r]![c]!;
    }
    if (key && key === last) {
      run++;
      if (run === 2) out += key; // 40 ms of the same key
    } else run = key ? 1 : 0;
    last = key;
  }
  return out;
}

/**
 * May Argus press these keys on this call? Menu choices (one or two keys) always; a longer number (an account
 * or reference number) only when exactly those digits are in the goal the user approved on the call's card.
 * Argus never makes up or enters anything else (PINs, card numbers).
 */
export function keysAllowed(keys: string, goal: string): { ok: true } | { ok: false; why: string } {
  if (!keys || !KEY_RE.test(keys)) return { ok: false, why: "Only the keys 0-9, * and # can be pressed." };
  if (keys.length <= 2) return { ok: true };
  if (keys.length > 24) return { ok: false, why: "That's too many keys at once." };
  const digits = keys.replace(/[*#]/g, "");
  const goalGroups = goal.match(/[0-9][0-9 -]*[0-9]|[0-9]/g)?.map((g) => g.replace(/\D/g, "")) ?? [];
  if (digits && goalGroups.includes(digits)) return { ok: true };
  return { ok: false, why: "Long key sequences (account numbers, PINs) are only entered when the user put that number in the call's goal." };
}
