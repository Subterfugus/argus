/**
 * Wake word helpers that follow the assistant's name (Settings.persona.name). Pure, no native deps.
 *
 *  - wakeKeywords: name → keyword-spotter token lines ("▁HE Y ▁NO V A"), via the kws model's
 *    sentencepiece model (spm.ts).
 *  - nameInTranscript: the second-stage check — does a Parakeet transcript contain the name?
 *  - stripWakePhrase: "Hey Nova, what time is it?" → "What time is it?".
 *
 * Name matching is fuzzy: words are compared on a rough phonetic key with a small edit-distance
 * budget that grows with the name's length, and split names ("jar vis") are rejoined. For Jarvis (the
 * default until 1.20), the list of mishearings collected from real use is accepted as well.
 */
import { wakeLatin } from "@jarvis/protocol";
import { SpmEncoder, keywordText, keywordTokens } from "./spm.ts";

export const DEFAULT_WAKE_NAME = "Argus";

/** Known Parakeet mishearings of "Jarvis" (only used when the name is Jarvis). */
export const JARVIS_MISHEARINGS = ["jarvis's", "jervis", "javis", "jarvas", "jarvus", "jarves", "travis", "harvis", "charvis", "garvis", "davis", "service", "java is"];

/** Everyday words one letter away from "Argus" that the edit distance would let through. */
const NOT_ARGUS = new Set(["argue", "argued", "arguing", "argument", "arguments"]);

/** Words people (or the recogniser) put before the name. */
const GREETINGS = new Set(["hey", "hi", "hello", "okay", "ok", "oi", "yo", "a", "hay", "eh", "hei"]);

// ───────────────────────────── keywords ─────────────────────────────

/** Fallback when the sentencepiece model is missing (verified against the gigaspeech bpe.model). */
const ARGUS_PHRASE = "▁HE Y ▁A R G US";
const ARGUS_BARE = "▁A R G US";

export interface WakeKeywords {
  /** Display form, e.g. "Hey Nova". */
  display: string;
  /** Tokens for "HEY <NAME>". */
  phrase: string;
  /** Tokens for "<NAME>" alone. */
  bare: string;
  /** False when the name could not be encoded and Argus was used instead. */
  ok: boolean;
}

/**
 * Build the keyword token strings for a name. Falls back to "Hey Argus" when the encoder is
 * missing or the name has no usable letters.
 */
export function wakeKeywords(enc: SpmEncoder | null, name: string): WakeKeywords {
  const text = keywordText(name || DEFAULT_WAKE_NAME);
  if (enc && text) {
    const phrase = keywordTokens(enc, `HEY ${text}`);
    const bare = keywordTokens(enc, text);
    if (phrase && bare) return { display: `Hey ${name.trim()}`, phrase, bare, ok: true };
  }
  const isDefault = text === "ARGUS";
  return { display: "Hey Argus", phrase: ARGUS_PHRASE, bare: ARGUS_BARE, ok: isDefault };
}

// ───────────────────────────── fuzzy name matching ─────────────────────────────

/** Lowercase English letters only (accents dropped, ß → ss, ø → o …). */
function letters(s: string): string {
  return wakeLatin(s).replace(/[^a-z]/g, "");
}

/** A rough sound-alike key: spelling variants that sound the same map to the same letters. */
export function phoneticKey(word: string): string {
  let w = letters(word);
  if (!w) return "";
  w = w
    .replace(/ph/g, "f")
    .replace(/gh/g, "g")
    .replace(/ck/g, "k")
    .replace(/qu/g, "kw")
    .replace(/x/g, "ks")
    .replace(/c(?=[eiy])/g, "s")
    .replace(/c/g, "k")
    .replace(/z/g, "s")
    .replace(/dg/g, "j")
    .replace(/(ee|ea|ie|ey)$/g, "i")
    .replace(/y$/g, "i")
    .replace(/([a-z])\1+/g, "$1");
  return w;
}

export function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

/** Allowed edits for a name key of this length: short names must match exactly. */
function tolerance(len: number): number {
  return len <= 3 ? 0 : len <= 6 ? 1 : 2;
}

export class NameMatcher {
  readonly name: string;
  /** Name words, lowercase letters. */
  private readonly words: string[];
  private readonly key: string;
  private readonly tol: number;
  private readonly extra: Set<string>;
  private readonly never: Set<string>;

  constructor(name: string) {
    this.name = name.trim() || DEFAULT_WAKE_NAME;
    this.words = this.name.split(/[\s\-_.]+/).map(letters).filter(Boolean);
    if (!this.words.length) this.words = [letters(DEFAULT_WAKE_NAME)];
    this.key = phoneticKey(this.words.join(""));
    // Budget from the spelled length: "Max" (key "maks") must still match exactly.
    this.tol = tolerance(Math.min(this.key.length, this.words.join("").length));
    this.extra = new Set(this.words.join("") === "jarvis" ? JARVIS_MISHEARINGS.map(letters) : []);
    this.never = this.words.join("") === "argus" ? NOT_ARGUS : new Set();
  }

  /** Does this (joined) word sound like the name? `loose` also accepts the known mishearings. */
  matchesWord(word: string, loose = true): boolean {
    const l = letters(word);
    if (!l) return false;
    if (this.matchesLetters(l, loose)) return true;
    // The recogniser sometimes fuses the greeting onto the name ("Hainova", "Heyatlas").
    if (loose) {
      const m = /^(hey|hay|hai|hei|he|hi|ay|a)(.{3,})$/.exec(l);
      if (m && this.matchesLetters(m[2], true)) return true;
    }
    return false;
  }

  private matchesLetters(l: string, loose: boolean): boolean {
    if (loose && this.extra.has(l)) return true;
    if (this.never.has(l)) return false;
    const k = phoneticKey(l);
    if (editDistance(k, this.key) <= this.tol) return true;
    // Possessive / plural ("Nova's", "Novas").
    return k.length > 1 && k.endsWith("s") && editDistance(k.slice(0, -1), this.key) <= this.tol;
  }

  /** Number of consecutive words starting at `i` that spell the name (0 = no match). */
  matchAt(words: string[], i: number, loose = true): number {
    const n = this.words.length;
    // Natural word count first, then split ("jar vis") or merged ("maryanne") forms.
    const order = [n, n + 1, n - 1, n + 2].filter((k, idx, a) => k >= 1 && a.indexOf(k) === idx);
    for (const k of order) {
      if (i + k > words.length) continue;
      const joined = words.slice(i, i + k).join("");
      if (this.matchesWord(joined, loose)) return k;
    }
    return 0;
  }
}

interface Word {
  w: string;
  start: number;
  end: number;
}

function tokenize(text: string): Word[] {
  const out: Word[] = [];
  for (const m of text.matchAll(/[\p{L}\p{N}'’]+/gu)) out.push({ w: m[0].toLowerCase().replace(/’/g, "'"), start: m.index!, end: m.index! + m[0].length });
  return out;
}

const matchers = new Map<string, NameMatcher>();
function matcherFor(name: string): NameMatcher {
  let m = matchers.get(name);
  if (!m) {
    if (matchers.size > 16) matchers.clear();
    m = new NameMatcher(name);
    matchers.set(name, m);
  }
  return m;
}

/** Second-stage wake check: does the transcript contain the name (or a known mishearing)? */
export function nameInTranscript(text: string, name: string = DEFAULT_WAKE_NAME): boolean {
  const m = matcherFor(name);
  const ws = tokenize(text).map((x) => x.w);
  for (let i = 0; i < ws.length; i++) if (m.matchAt(ws, i) > 0) return true;
  return false;
}

/**
 * Strip a leading wake phrase: "Hey Argus, what time is it?" → "What time is it?".
 * With `anywhereInFirst` > 0, also strips anything before the name within the first N words
 * (pre-roll can include a few words spoken before the wake phrase).
 */
export function stripWakePhrase(text: string, anywhereInFirst = 0, name: string = DEFAULT_WAKE_NAME): string {
  let t = text.trim();
  const m = matcherFor(name);
  const ws = tokenize(t);
  const plain = ws.map((x) => x.w);
  let cut = -1;
  // At the start: optional greeting, then the name (mishearings allowed).
  if (plain.length) {
    // Up to two greeting words first ("Okay hey Nova …").
    let g = 0;
    while (g < 2 && g < plain.length && GREETINGS.has(plain[g])) g++;
    for (let start = 0; start <= g && cut < 0; start++) {
      if (start > 0 && !GREETINGS.has(plain[start - 1])) break;
      const k = m.matchAt(plain, start);
      if (k) cut = ws[start + k - 1].end;
    }
  }
  if (cut < 0 && anywhereInFirst > 0) {
    for (let i = 1; i < Math.min(plain.length, anywhereInFirst); i++) {
      const k = m.matchAt(plain, i, false);
      if (k) {
        cut = ws[i + k - 1].end;
        break;
      }
    }
  }
  if (cut >= 0) t = t.slice(cut);
  t = t.replace(/^[\s,.!?:;'’-]+/, "");
  if (!/[\p{L}\p{N}]/u.test(t)) return "";
  return t.charAt(0).toUpperCase() + t.slice(1);
}
