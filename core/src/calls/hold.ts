/**
 * Phone menus and hold queues, for calls Argus places (session.ts):
 *
 *  • what was heard is a phone menu ("For billing, press 2") → its options, so the brain can pick a key;
 *  • it's a hold queue ("Your call is important to us…") → Argus waits without model turns;
 *  • while waiting: hold music, silence or recorded announcements, versus a live person picking up
 *    ("Hi, this is Sam, how can I help?").
 *
 * The audio side (HoldAudio) labels each second of far-end audio as silence, music or speech from its spectrum
 * and loudness rhythm, without any model: music is tonal and steady, speech comes in syllables (3–8 Hz).
 */
import { Fft } from "../voice/aec.ts";

const HOLD_RE =
  /\b(please (continue to |stay on the line and )?hold|(please )?(stay|remain) on the line|your call is (very )?important|all (of )?our (agents|representatives|associates|team members|specialists|staff)( are)?|(agents|representatives) are (currently )?(busy|assisting|helping|with other)|next available (agent|representative|associate|person)|estimated (wait|hold) time|you are (number|caller (number )?)?\s*\w+ in (the )?(queue|line)|in the order (it was|they were) received|thank you for (holding|waiting|your patience)|we('| a)re experiencing (higher|high|a high|heavy|unusually)|we will be with you (shortly|soon)|someone will be with you|wait time is (approximately|about|currently)|placed in (a |the )?queue|is on hold|hold for the next)\b/i;
const MENU_RE =
  /\b(press(ing)? (\d|one|two|three|four|five|six|seven|eight|nine|zero|star|pound|hash)\b|(dial|enter) (\d|one|two)\b|say or press|you can say|para español|for english|main menu|to repeat (these|this|the) (options|menu)|enter your (account|phone|member|zip|policy|card)|followed by the (pound|hash))/i;
const RECORDED_RE =
  /\b(your call (may|will) be (recorded|monitored)|for quality (and|or) training|visit (us )?(at|our website|online)|did you know|you can also (visit|go|use|manage)|thank you for calling|our (office )?hours are|we('| a)re (open|closed)|please (have|listen)|options have (recently )?changed|to hear these options again)\b/i;
const HUMAN_RE =
  /\b(how (can|may) i (help|assist)( you)?|what can i (do|help you with)|my name is [a-z]+|you('| a)re speaking (to|with)|this is [a-z]+( speaking| here| from| with| at| in)|who (am i|do i have the pleasure)|can i (get|have) your (name|account|phone|number|date)|thanks? (you )?for (holding|waiting|your patience)[,.!]? (this is|my name|how)|are you (still )?there\??|hello\?|anyone there\??|is (anybody|anyone|somebody) there)\b/i;

/** Things only a live person says: their own name, or checking the line. */
const LIVE_RE =
  /\b(my name is (?!(?:a|an|the)\b)[a-z]+|you('| a)re speaking (to|with)|this is (?!(?:a|an|the|your)\b)[a-z]+(,? how| speaking| here| with)|are you (still )?there|hello\?|anyone there|is (anybody|anyone|somebody) there)/i;

export type MenuOption = { key: string; label: string };

const WORD_DIGIT: Record<string, string> = { zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", star: "*", pound: "#", hash: "#" };

export function looksLikeMenu(text: string): boolean {
  return MENU_RE.test(text);
}

export function looksLikeHold(text: string): boolean {
  return HOLD_RE.test(text);
}

/**
 * The options a menu prompt lists: "For billing, press 2. To speak to an agent, press 0." →
 * [{key:"2", label:"billing"}, {key:"0", label:"to speak to an agent"}]. Also "Press 1 for sales".
 */
export function parseMenu(text: string): MenuOption[] {
  const out: MenuOption[] = [];
  const seen = new Set<string>();
  const key = (k: string) => WORD_DIGIT[k.toLowerCase()] ?? k;
  const add = (k: string, label: string) => {
    const kk = key(k);
    const l = label.replace(/^(for|to|if you('d| would) like to|if you want to|if you are|if you're)\s+/i, (m) => (/^to\b/i.test(m) ? m : "")).replace(/[\s,;:.]+$/, "").trim();
    if (!l || seen.has(kk)) return;
    seen.add(kk);
    out.push({ key: kk, label: l.slice(0, 80) });
  };
  const K = "(\\d|zero|one|two|three|four|five|six|seven|eight|nine|star|pound|hash)";
  // "For billing, press 2" / "To pay a bill, press 3" / "If you're a new customer, press 1"
  for (const m of text.matchAll(new RegExp(`((?:for|to|if)\\s[^.,;?!]{2,70}?)[,\\s]+(?:please\\s+)?(?:press|dial|enter)\\s+${K}\\b`, "gi"))) add(m[2]!, m[1]!);
  // "Press 1 for sales" / "press 2 to hear your balance"
  for (const m of text.matchAll(new RegExp(`(?:press|dial)\\s+${K}\\s+((?:for|to)\\s[^.,;?!]{2,70})`, "gi"))) add(m[1]!, m[2]!);
  return out;
}

const norm = (t: string) =>
  t
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** Two transcripts of the same recording (announcements loop while on hold). */
export function sameRecording(a: string, b: string): boolean {
  const x = norm(a).split(" ");
  const y = new Set(norm(b).split(" "));
  if (x.length < 3) return false;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / x.length >= 0.7;
}

export type HoldHeard = "human" | "recording" | "unclear";

/**
 * While on hold, what was just heard: a live person, a recording (hold announcements, menus, anything heard
 * before), or unclear (song lyrics, a fragment).
 */
export function classifyOnHold(text: string, heardBefore: string[]): HoldHeard {
  const t = text.trim();
  if (!t) return "unclear";
  if (heardBefore.some((h) => sameRecording(t, h))) return "recording";
  const recorded = HOLD_RE.test(t) || MENU_RE.test(t) || RECORDED_RE.test(t);
  if (HUMAN_RE.test(t)) {
    // "Thank you for calling Example Bank, how may I help you?" is as often the queue's own greeting as a person:
    // with recording words in it, only a sign of a live person (a name, "hello?") counts, else wait for the next line.
    if (!recorded || LIVE_RE.test(t)) return "human";
    return "unclear";
  }
  if (recorded) return "recording";
  // A short greeting on its own ("Hi there.", "Hello, Example Bank.") after a stretch of hold.
  const w = norm(t).split(" ").filter(Boolean);
  if (w.length <= 8 && /^(hi|hello|hey|good (morning|afternoon|evening)|yes hello|yeah hi)\b/.test(norm(t))) return "human";
  return "unclear";
}

// ───────────────────────────── audio ─────────────────────────────

export type HoldSound = "silence" | "music" | "speech";

/**
 * One window (about 2 s at 16 kHz) of far-end audio: silence, music or speech. Music: a peaky (tonal) spectrum
 * that stays put from frame to frame and loudness without a syllable rhythm. Speech: loudness that rises and
 * falls 3–8 times a second.
 */
export function classifyWindow(x: Float32Array, sr = 16000): { sound: HoldSound; db: number; tonal: number; syllabic: number } {
  let e = 0;
  for (let i = 0; i < x.length; i++) e += x[i]! * x[i]!;
  const db = 10 * Math.log10(e / Math.max(1, x.length) + 1e-12);
  if (db < -50) return { sound: "silence", db, tonal: 0, syllabic: 0 };
  const N = 512;
  const hop = Math.round(sr / 100); // 10 ms frames for the loudness rhythm
  const fft = new Fft(N);
  const env: number[] = [];
  for (let i = 0; i + hop <= x.length; i += hop) {
    let s = 0;
    for (let j = 0; j < hop; j++) s += x[i + j]! * x[i + j]!;
    env.push(Math.sqrt(s / hop));
  }
  // Syllable rhythm: share of the loudness envelope's variation at 3–8 Hz.
  const m = env.reduce((a, b) => a + b, 0) / Math.max(1, env.length);
  const ev = env.map((v) => v - m);
  let total = 0;
  let band = 0;
  const L = ev.length;
  for (let k = 1; k < L / 2; k++) {
    const f = (k * 100) / L;
    let re = 0;
    let im = 0;
    for (let n = 0; n < L; n++) {
      re += ev[n]! * Math.cos((2 * Math.PI * k * n) / L);
      im -= ev[n]! * Math.sin((2 * Math.PI * k * n) / L);
    }
    const p = re * re + im * im;
    total += p;
    if (f >= 3 && f <= 8) band += p;
  }
  const varRatio = Math.sqrt(ev.reduce((a, b) => a + b * b, 0) / Math.max(1, L)) / (m + 1e-9);
  const syllabic = total > 0 ? (band / total) * Math.min(1, varRatio) : 0;
  // Tonality: spectral flatness (low = tonal) averaged over frames, and how steady the spectrum stays.
  let flat = 0;
  let frames = 0;
  let prev: Float64Array | null = null;
  let flux = 0;
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  for (let i = 0; i + N <= x.length; i += N) {
    for (let j = 0; j < N; j++) {
      re[j] = x[i + j]! * (0.5 - 0.5 * Math.cos((2 * Math.PI * j) / N));
      im[j] = 0;
    }
    fft.forward(re, im);
    const mag = new Float64Array(N / 2);
    let lg = 0;
    let ar = 0;
    for (let k = 2; k < N / 2; k++) {
      const p = re[k]! * re[k]! + im[k]! * im[k]! + 1e-12;
      mag[k] = Math.sqrt(p);
      lg += Math.log(p);
      ar += p;
    }
    const nb = N / 2 - 2;
    flat += Math.exp(lg / nb) / (ar / nb);
    if (prev) {
      let d = 0;
      let s = 0;
      for (let k = 2; k < N / 2; k++) {
        d += Math.abs(mag[k]! - prev[k]!);
        s += mag[k]! + prev[k]!;
      }
      flux += d / (s + 1e-12);
    }
    prev = mag;
    frames++;
  }
  const flatness = flat / Math.max(1, frames);
  const steadiness = 1 - flux / Math.max(1, frames - 1);
  const tonal = (1 - Math.min(1, flatness * 4)) * steadiness;
  // Music: tonal and steady, no syllable rhythm. Anything else that is loud enough is taken as speech (or noise).
  const sound: HoldSound = tonal > 0.5 && syllabic < 0.3 ? "music" : syllabic >= 0.15 || db > -40 ? "speech" : "silence";
  return { sound, db, tonal, syllabic };
}

/** Rolling labels over the far-end audio while on hold: what the line has mostly sounded like lately. */
export class HoldAudio {
  private buf: Float32Array;
  private len = 0;
  private readonly win: number;
  readonly recent: HoldSound[] = [];
  constructor(private readonly sr = 16000, seconds = 2) {
    this.win = Math.round(sr * seconds);
    this.buf = new Float32Array(this.win);
  }
  push(pcm: Int16Array): void {
    for (let i = 0; i < pcm.length; i++) {
      this.buf[this.len++] = pcm[i]! / 32768;
      if (this.len === this.win) {
        this.recent.push(classifyWindow(this.buf, this.sr).sound);
        if (this.recent.length > 15) this.recent.shift();
        this.len = 0;
      }
    }
  }
  /** The most common label over the last ~30 s (null before there's any). */
  mostly(): HoldSound | null {
    if (!this.recent.length) return null;
    const c: Record<HoldSound, number> = { silence: 0, music: 0, speech: 0 };
    for (const s of this.recent) c[s]++;
    return (Object.keys(c) as HoldSound[]).sort((a, b) => c[b] - c[a])[0]!;
  }
}
