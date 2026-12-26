/**
 * Text side of the voice pipeline (pure, no native deps):
 *  - SentenceChunker: turns streamed LLM deltas into speakable chunks (sentence / early clause),
 *    drops fenced code, never splits decimals ("3.5"), abbreviations ("Mr.", "e.g."), times ("10:30").
 *  - normalizeForSpeech: markdown-free text → words a voice reads reliably (numbers, dates, units, acronyms)
 *    (numbers, decimals, %, °C/°F, times, dates, currency, units, acronyms).
 *  - stripWakePhrase (re-exported from wake.ts): removes "hey <name>" from the start of a transcript.
 */
import { stripMarkdown } from "../util/misc.ts";

// ───────────────────────────── chunker ─────────────────────────────

const ABBREVIATIONS = new Set([
  "mr", "mrs", "ms", "dr", "prof", "sr", "jr", "st", "vs", "etc", "approx", "fig", "no", "vol", "dept", "est",
  "inc", "ltd", "co", "corp", "mt", "ft", "gen", "gov", "lt", "col", "capt", "sgt", "rev", "jan", "feb", "mar",
  "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec", "mon", "tue", "wed", "thu", "fri", "sat", "sun",
]);
/** "etc." and "Inc." usually end a sentence when followed by a capital; the rest almost never do. */
const ABBREV_CAN_END = new Set(["etc", "inc", "ltd", "co", "corp"]);

const CLOSERS = `"'”’)]}»`;

export interface ChunkerOptions {
  /** Conversational reply: release a substantial opening phrase as the next one forms. */
  conversational?: boolean;
  /** The first chunk is one sentence; it is cut at a clause only past this many characters (default 160). */
  firstLong?: number;
  /** Wait for this much text after an early clause, to avoid a separate request for a tiny suffix. */
  firstTail?: number;
  /** Later chunks group whole sentences up to this many characters (default 220). */
  groupMax?: number;
  /** Later chunks group at most this many sentences (default 2). */
  maxSentences?: number;
  /** Later chunks are cut at a clause only past this many characters without a sentence end (default 220). */
  laterLong?: number;
  /** Hard cap: split at the last space when no boundary appears (default 260). */
  maxLen?: number;
}

interface Boundary {
  /** Index just past the boundary. */
  end: number;
  /** A line break (list item, heading): never grouped with the next sentence. */
  hard: boolean;
}

/**
 * Speakable chunks for the voice. Each chunk is synthesized on its own, so the intonation of a
 * sentence only comes out right when the whole sentence is in one chunk:
 *  - the first chunk is a single sentence (fast first audio);
 *  - later chunks group up to two sentences / ~220 characters;
 *  - a sentence is only cut at a clause (comma, semicolon, dash) when it is very long.
 */
export class SentenceChunker {
  private raw = ""; // undecided raw input (may hold partial ``` fence)
  private text = ""; // fence-free text awaiting segmentation
  private inFence = false;
  private emitted = 0;
  private readonly conversational: boolean;
  private splitOpening = false;
  private joinedOpening = false;
  private readonly firstLong: number;
  private readonly firstTail: number;
  private readonly groupMax: number;
  private readonly maxSentences: number;
  private readonly laterLong: number;
  private readonly maxLen: number;

  constructor(opts: ChunkerOptions = {}) {
    this.conversational = opts.conversational === true;
    this.firstLong = opts.firstLong ?? 160;
    this.firstTail = opts.firstTail ?? 0;
    this.groupMax = opts.groupMax ?? 220;
    this.maxSentences = Math.max(1, opts.maxSentences ?? 2);
    this.laterLong = opts.laterLong ?? 220;
    this.maxLen = opts.maxLen ?? 260;
  }

  /** Feed a delta; returns zero or more complete chunks (raw text, not normalized). */
  push(delta: string): string[] {
    this.raw += delta;
    this.defence(false);
    return this.drain(false);
  }

  /** The undecided, fence-free tail. Reading it never forces another synthesis request. */
  pendingText(): string {
    return this.text;
  }

  /** A phrase split at a conjunction needs a clause pause, without adding punctuation to the voice's input. */
  get openingContinues(): boolean {
    return this.joinedOpening;
  }

  /**
   * The text so far is a point to speak up to (a tool is about to run): a sentence that ends the text
   * with . ! ? is let out now, without waiting for the next word or for a sentence to group it with.
   * An unfinished sentence stays.
   */
  commit(): string[] {
    this.defence(false);
    return this.drain(false, true);
  }

  /** End of input: returns the remaining chunks. */
  flush(): string[] {
    this.defence(true);
    const out = this.drain(true);
    this.text = "";
    return out;
  }

  /** Move raw → text, dropping fenced code blocks. */
  private defence(final: boolean): void {
    for (;;) {
      const idx = this.raw.indexOf("```");
      if (this.inFence) {
        if (idx < 0) {
          // Keep possible partial fence at the end.
          this.raw = final ? "" : this.raw.slice(-2).replace(/[^`]/g, "");
          return;
        }
        this.raw = this.raw.slice(idx + 3).replace(/^[^\n]*\n?/, (m) => (m.trim() ? m : "")); // rest of closing-fence line
        this.inFence = false;
        this.text += "\n";
      } else {
        if (idx < 0) {
          let keep = 0;
          if (!final) {
            const m = /`{1,2}$/.exec(this.raw);
            keep = m ? m[0].length : 0;
          }
          this.text += this.raw.slice(0, this.raw.length - keep);
          this.raw = this.raw.slice(this.raw.length - keep);
          return;
        }
        this.text += this.raw.slice(0, idx) + "\n";
        this.raw = this.raw.slice(idx + 3);
        this.inFence = true;
      }
    }
  }

  private drain(final: boolean, commit = false): string[] {
    const out: string[] = [];
    const emit = (cut: number) => {
      const chunk = this.text.slice(0, cut).trim();
      this.text = this.text.slice(cut);
      if (hasSpeakable(chunk)) {
        out.push(chunk);
        this.emitted++;
      }
    };
    for (;;) {
      const t = this.text;
      const first = this.scan(t, 0, final, commit);
      if (!first) {
        // A complete reply that arrived all at once needs no extra trip to the voice.
        const opening = this.conversational && this.emitted === 0;
        const c = opening ? this.openingCut(t) : this.longCut(t);
        if (c > 0) {
          if (opening) this.splitOpening = true;
          emit(c);
          continue;
        }
        break;
      }
      let cut = first.end;
      if (this.emitted > 0 && !first.hard && this.maxSentences > 1) {
        // Group following sentences while they fit.
        let n = 1;
        let waiting = false;
        while (n < this.maxSentences) {
          const next = this.scan(t, cut, final, commit);
          if (next) {
            if (next.hard || t.slice(0, next.end).trim().length > this.groupMax) break;
            cut = next.end;
            n++;
            continue;
          }
          const rest = t.slice(cut);
          if (final) {
            // Unterminated tail ("… and that's it"): keep it with this chunk when it fits.
            if (hasSpeakable(rest) && !rest.includes("\n") && t.trim().length <= this.groupMax) cut = t.length;
          } else if (!commit && t.trim().length <= this.groupMax && !(this.splitOpening && this.emitted === 1)) {
            // Do not leave a short opening waiting on a third phrase to finish before fetching its continuation.
            waiting = true;
          }
          break;
        }
        if (waiting) break;
      }
      emit(cut);
    }
    if (final) emit(this.text.length);
    return out;
  }

  /** One early break at a natural pause. Never cut a fixed number of words: a unit, a
   * negation or a name might be about to follow. Require a real continuation, too. */
  private openingCut(t: string): number {
    if (t.length >= this.maxLen) return this.longCut(t);
    if (t.length < 22 || /[.!?…]["'”’)}\]]*\s*$/.test(t)) return -1;
    // A comma, colon or dash needs a following space (prices, times, ranges). Without
    // punctuation only break before a new clause, not "bread and butter" or "one and a half".
    const pauses = /[,;:—–](?=\s)| (?=because |which (?:is|means|gives|lets|will) |(?:and|so) (?:you|it|there|we|they|i) )/gi;
    for (const match of t.matchAll(pauses)) {
      const joined = match[0] === " ";
      const end = match.index + (joined ? 0 : 1);
      const head = t.slice(0, end).trimStart();
      if (head.length < (joined ? 28 : 16) || head.split(/\s+/).length < (joined ? 6 : 4)) continue;
      // Avoid a cut inside markup, a link, quoted text or a parenthetical aside.
      if (/[`*_|<>()\[\]{}"“”]|:\/\//.test(head)) continue;
      const tail = t.slice(end).trimStart();
      const clearLink = !joined && /^(?:and|because|so|which|including|meaning|making|followed)\s+\p{L}{2}/iu.test(tail);
      if (!clearLink && !/^\p{L}\S*\s+\S+\s+\S/u.test(tail)) continue;
      // Keep a correction, qualification or exception attached to the claim it changes.
      if (/^(?:actually|although|but|except|however|if|instead|not|or|unless|until|yet)\b/i.test(tail)) continue;
      if (joined && (endsMidThought(head) || /\b(?:is|are|were|was|can|will|would|should|could|be|not)$/i.test(head))) continue;
      this.joinedOpening = joined;
      return end;
    }
    return -1;
  }

  /** Cut point for a very long sentence (clause boundary, else a space), or -1. */
  private longCut(t: string): number {
    const long = this.emitted === 0 ? this.firstLong : this.laterLong;
    if (t.trim().length < long) return -1;
    const lim = Math.min(t.length - (this.emitted === 0 ? this.firstTail : 0), this.maxLen);
    let clause = -1;
    for (let i = 0; i < lim; i++) {
      const c = t[i];
      if (c === "," || c === ";" || c === ":" || c === "—" || c === "–") {
        const next = t[i + 1];
        const spaced = next !== undefined && /\s/.test(next);
        const dash = c === "—" || (c === "–" && t[i - 1] === " ");
        if ((spaced || dash) && i + 1 >= 40) clause = i + 1;
      }
    }
    if (clause > 0) return clause;
    if (t.length >= this.maxLen) {
      const sp = t.lastIndexOf(" ", this.maxLen);
      if (sp > this.maxLen / 2) return sp + 1;
    }
    return -1;
  }

  /**
   * The next sentence boundary at or after `from`, or null when there is none yet (including when
   * the text so far ends in punctuation whose meaning depends on what comes next).
   */
  private scan(t: string, from: number, final: boolean, commit = false): Boundary | null {
    for (let i = from; i < t.length; i++) {
      const c = t[i];
      if (c === "\n") {
        if (t.slice(from, i).trim()) return { end: i + 1, hard: true };
        continue;
      }
      if (c === "." || c === "!" || c === "?" || c === "…") {
        // Extend over runs like "?!", "..." and closing quotes/brackets.
        let j = i + 1;
        while (j < t.length && ".!?…".includes(t[j])) j++;
        while (j < t.length && CLOSERS.includes(t[j])) j++;
        if (j >= t.length) {
          // Lookahead decides, unless the text is being committed: then only "Dr." and the like wait.
          if (final || (commit && (c !== "." || j > i + 1 || this.periodEndsSentence(t, i, j)))) return { end: j, hard: false };
          return null;
        }
        if (!/\s/.test(t[j])) {
          i = j - 1;
          continue; // "3.5", "node.js", "e.g" inner dots
        }
        // A period's meaning can depend on the next word ("J. R. R.", "etc. The"): wait for it.
        if (c === "." && !final && !/\S/.test(t.slice(j))) {
          // Once whitespace arrived, a decimal or hostname can no longer follow. An
          // initial still needs the next word, as do contextual abbreviations below.
          if (!this.conversational || this.emitted !== 0 || /\b[A-Z]$/.test(t.slice(0, i))) return null;
        }
        if (c === "." && j === i + 1 && !this.periodEndsSentence(t, i, j)) continue;
        return { end: j, hard: false };
      }
    }
    return null;
  }

  /** `t[i]` is "." followed by whitespace at `t[j]`. */
  private periodEndsSentence(t: string, i: number, j: number): boolean {
    let k = i - 1;
    while (k >= 0 && /[A-Za-z0-9.]/.test(t[k])) k--;
    const word = t.slice(k + 1, i);
    const after = t.slice(j).trimStart();
    const nextUpper = /^[A-Z"“(]/.test(after);
    if (!word) return true;
    // Numbered list marker at line start: "1. Item"
    if (/^\d+$/.test(word)) {
      const before = t.slice(0, k + 1);
      if (/(^|\n)[ \t]*$/.test(before)) return false;
      return true;
    }
    // Dotted abbreviations: e.g. i.e. a.m. U.S.
    if (/^(?:[A-Za-z]\.)+[A-Za-z]$/.test(word)) return word.length > 3 && nextUpper ? true : false;
    const lw = word.toLowerCase();
    if (ABBREVIATIONS.has(lw)) return ABBREV_CAN_END.has(lw) && nextUpper;
    // Single capital initial ("J. R. R. Tolkien")
    if (/^[A-Z]$/.test(word) && nextUpper) return false;
    return true;
  }
}

function hasSpeakable(s: string): boolean {
  return /[\p{L}\p{N}]/u.test(s);
}

/**
 * Pause (ms) to leave after a spoken chunk, by how it ends. Chunk audio is trimmed of its own
 * leading/trailing silence first, so these are the whole gap. A natural pause between two
 * sentences inside one chunk is ~110-190 ms; with the 20 ms lead / 40 ms tail margins kept by
 * trimSilence, a sentence gap totals ~200 ms, just above that:
 * steady, a little longer after a question, short after a clause cut.
 */
export function pauseAfter(chunk: string): number {
  const t = chunk.trim().replace(/["'”’)\]}»]+$/, "");
  if (/\?$/.test(t)) return 180;
  if (/[.!…]$/.test(t)) return 140;
  if (/[,;:—–-]$/.test(t)) return 70;
  return 160; // a line or list item without punctuation
}

// ───────────────────────────── numbers ─────────────────────────────

const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const SCALES = ["", "thousand", "million", "billion", "trillion", "quadrillion"];

function below1000(n: number, and: boolean): string {
  const h = Math.floor(n / 100);
  const r = n % 100;
  const parts: string[] = [];
  if (h) parts.push(`${ONES[h]} hundred`);
  if (r) {
    if (h && and) parts.push("and");
    if (r < 20) parts.push(ONES[r]);
    else parts.push(TENS[Math.floor(r / 10)] + (r % 10 ? `-${ONES[r % 10]}` : ""));
  }
  return parts.join(" ");
}

/** Integer → words. `and` adds British "and" ("one hundred and five"). */
export function numberToWords(n: number | bigint, and = true): string {
  let v = typeof n === "bigint" ? n : BigInt(Math.trunc(n));
  if (v === 0n) return "zero";
  const neg = v < 0n;
  if (neg) v = -v;
  const groups: number[] = [];
  while (v > 0n) {
    groups.push(Number(v % 1000n));
    v /= 1000n;
  }
  if (groups.length > SCALES.length) return (neg ? "minus " : "") + digitsToWords(String(typeof n === "bigint" ? (n < 0n ? -n : n) : Math.abs(n)));
  const parts: string[] = [];
  for (let g = groups.length - 1; g >= 0; g--) {
    const val = groups[g];
    if (!val) continue;
    // "one thousand and five"
    if (g === 0 && and && groups.length > 1 && val < 100) parts.push("and");
    parts.push(below1000(val, and) + (SCALES[g] ? ` ${SCALES[g]}` : ""));
  }
  return (neg ? "minus " : "") + parts.join(" ");
}

export function digitsToWords(d: string): string {
  return [...d].filter((c) => /\d/.test(c)).map((c) => ONES[Number(c)]).join(" ");
}

const ORDINAL_IRREGULAR: Record<string, string> = {
  one: "first", two: "second", three: "third", five: "fifth", eight: "eighth", nine: "ninth", twelve: "twelfth",
};

export function ordinalToWords(n: number, and = true): string {
  const w = numberToWords(n, and);
  return w.replace(/([a-z]+)$/, (last) => {
    if (ORDINAL_IRREGULAR[last]) return ORDINAL_IRREGULAR[last];
    if (last.endsWith("y")) return last.slice(0, -1) + "ieth";
    return last + "th";
  });
}

/** 1999 → "nineteen ninety-nine", 2005 → "two thousand five", 2024 → "twenty twenty-four". */
export function yearToWords(y: number): string {
  if (y >= 2000 && y < 2010) return numberToWords(y, false);
  if (y >= 1000 && y < 10000) {
    const hi = Math.floor(y / 100);
    const lo = y % 100;
    if (lo === 0) return `${numberToWords(hi, false)} hundred`;
    return `${numberToWords(hi, false)} ${lo < 10 ? `oh ${ONES[lo]}` : numberToWords(lo, false)}`;
  }
  return numberToWords(y, false);
}

/** "3.14" → "three point one four"; "1,234.5" → "one thousand two hundred and thirty-four point five". */
export function decimalToWords(s: string, and = true): string {
  let str = s.replace(/,/g, "");
  let neg = false;
  if (str.startsWith("-") || str.startsWith("−")) {
    neg = true;
    str = str.slice(1);
  }
  const [ip, fp] = str.split(".");
  let words: string;
  if (ip.length > 1 && ip.startsWith("0")) words = digitsToWords(ip);
  else if (ip.length > 15) words = digitsToWords(ip);
  else words = numberToWords(BigInt(ip || "0"), and);
  if (fp !== undefined && fp.length) words += ` point ${digitsToWords(fp)}`;
  return (neg ? "minus " : "") + words;
}

// ───────────────────────────── normalizer ─────────────────────────────

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const MONTH_RE = "(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)";
function monthName(m: string): string {
  const k = m.slice(0, 3).toLowerCase();
  return MONTHS.find((x) => x.slice(0, 3).toLowerCase() === k) ?? m;
}

/** Spell letters: single letters are read as their names ("b" → "bee"). */
export function spellLetters(s: string, british = true): string {
  return [...s.toLowerCase()]
    .filter((c) => /[a-z0-9]/.test(c))
    .map((c) => (/\d/.test(c) ? ONES[Number(c)] : c === "z" && british ? "zed" : c))
    .join(" ");
}

/** Acronyms that are always spelled (even if the lowercase form is a dictionary word, e.g. "US"). */
const SPELL_ALWAYS = new Set([
  "AI", "UK", "US", "USA", "EU", "UN", "TV", "PC", "CPU", "GPU", "API", "URL", "PDF", "ID", "BBC", "FAQ", "CEO", "CFO", "CTO",
  "ETA", "DIY", "VIP", "GPS", "SMS", "USB", "LED", "LCD", "HTML", "CSS", "JSON", "SQL", "HTTP", "HTTPS", "VPN", "IP", "DNS",
  "SSD", "HDD", "RGB", "HDMI", "AC", "DC", "BMW", "NHS", "FBI", "CIA", "MP", "PM", "AM", "IT", "HR", "PR", "QA", "UI", "UX",
  "LLM", "GPT", "SUV", "NFL", "NBA", "UFC", "ATM", "ASAP", "FYI", "WHO",
]);
/** Acronyms read as words. */
const ACRONYM_WORDS: Record<string, string> = {
  OK: "okay", PIN: "pin", NASA: "nasa", NATO: "nato", RAM: "ram", WiFi: "wifi", LOL: "lol", GIF: "gif", JPEG: "jay peg", PNG: "P N G",
  ASAP: "ay ess ay pee", SCUBA: "scuba", LASER: "laser", RADAR: "radar", UNESCO: "unesco", COVID: "covid", AIDS: "aids",
};

interface Unit {
  one: string;
  many: string;
}
const UNITS: Record<string, Unit> = {
  km: { one: "kilometre", many: "kilometres" },
  "km/h": { one: "kilometre per hour", many: "kilometres per hour" },
  kph: { one: "kilometre per hour", many: "kilometres per hour" },
  mph: { one: "mile per hour", many: "miles per hour" },
  "m/s": { one: "metre per second", many: "metres per second" },
  kg: { one: "kilogram", many: "kilograms" },
  g: { one: "gram", many: "grams" },
  mg: { one: "milligram", many: "milligrams" },
  lb: { one: "pound", many: "pounds" },
  lbs: { one: "pound", many: "pounds" },
  oz: { one: "ounce", many: "ounces" },
  cm: { one: "centimetre", many: "centimetres" },
  mm: { one: "millimetre", many: "millimetres" },
  m: { one: "metre", many: "metres" },
  mi: { one: "mile", many: "miles" },
  ft: { one: "foot", many: "feet" },
  ml: { one: "millilitre", many: "millilitres" },
  l: { one: "litre", many: "litres" },
  ms: { one: "millisecond", many: "milliseconds" },
  s: { one: "second", many: "seconds" },
  sec: { one: "second", many: "seconds" },
  secs: { one: "second", many: "seconds" },
  min: { one: "minute", many: "minutes" },
  mins: { one: "minute", many: "minutes" },
  h: { one: "hour", many: "hours" },
  hr: { one: "hour", many: "hours" },
  hrs: { one: "hour", many: "hours" },
  kb: { one: "kilobyte", many: "kilobytes" },
  mb: { one: "megabyte", many: "megabytes" },
  gb: { one: "gigabyte", many: "gigabytes" },
  tb: { one: "terabyte", many: "terabytes" },
  ghz: { one: "gigahertz", many: "gigahertz" },
  mhz: { one: "megahertz", many: "megahertz" },
  hz: { one: "hertz", many: "hertz" },
  kw: { one: "kilowatt", many: "kilowatts" },
  kwh: { one: "kilowatt hour", many: "kilowatt hours" },
  w: { one: "watt", many: "watts" },
  v: { one: "volt", many: "volts" },
  mah: { one: "milliamp hour", many: "milliamp hours" },
};

const CURRENCY: Record<string, { one: string; many: string; subOne: string; subMany: string }> = {
  $: { one: "dollar", many: "dollars", subOne: "cent", subMany: "cents" },
  "£": { one: "pound", many: "pounds", subOne: "penny", subMany: "pence" },
  "€": { one: "euro", many: "euros", subOne: "cent", subMany: "cents" },
  "¥": { one: "yen", many: "yen", subOne: "sen", subMany: "sen" },
  "₹": { one: "rupee", many: "rupees", subOne: "paisa", subMany: "paise" },
};
const SCALE_WORDS: Record<string, string> = { k: "thousand", m: "million", mn: "million", b: "billion", bn: "billion", t: "trillion", thousand: "thousand", million: "million", billion: "billion", trillion: "trillion" };

export interface NormalizeOptions {
  /** British style ("one hundred and five", "zed"). Default true. */
  british?: boolean;
  /** Lexicon lookup (lowercase word) to decide whether to spell unknown all-caps tokens / split compounds. */
  hasWord?: (w: string) => boolean;
  /**
   * The voice reads words itself: leave words alone, except acronyms that must be spelled
   * ("US", "GPU") or read as a word ("OK", "JPEG"). Numbers, dates and symbols are still written out.
   */
  keepWords?: boolean;
}

const NUM = String.raw`\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?`;

function num(s: string, and: boolean): string {
  return s.includes(".") || s.includes(",") ? decimalToWords(s, and) : /^0\d/.test(s) ? digitsToWords(s) : s.length > 15 ? digitsToWords(s) : numberToWords(BigInt(s), and);
}

function isOne(s: string): boolean {
  return Number(s.replace(/,/g, "")) === 1;
}

function hourWords(h: number): string {
  return numberToWords(h, false);
}

function timeToWords(h: number, m: number, mer: string | undefined): string {
  let out: string;
  const merWord = mer ? (mer.toLowerCase().startsWith("a") ? " a m" : " p m") : "";
  if (m === 0) {
    if (mer) out = `${hourWords(h)}${merWord}`;
    else if (h <= 12) out = `${hourWords(h)} o'clock`;
    else out = `${hourWords(h)} hundred`;
    return out + (mer ? "" : "");
  }
  const mw = m < 10 ? `oh ${ONES[m]}` : numberToWords(m, false);
  if (h === 0 && !mer) return `zero ${mw}`;
  return `${hourWords(h)} ${mw}${merWord}`;
}

const DAYS: Record<string, string> = { mon: "Monday", tue: "Tuesday", wed: "Wednesday", thu: "Thursday", fri: "Friday", sat: "Saturday", sun: "Sunday" };
const DAY_RE = "(Mon|Tues?|Wed|Thu(?:rs?)?|Fri|Sat|Sun)";
function dayName(d: string): string {
  return DAYS[d.slice(0, 3).toLowerCase()] ?? d;
}

/** "1990" → "nineteen nineties", "80" → "eighties", "2000" → "two thousands". */
function decadeWords(d: string): string {
  const w = d.length === 4 ? yearToWords(Number(d)) : numberToWords(Number(d), false);
  return w.replace(/([a-z]+)$/, (last) => (last.endsWith("y") ? `${last.slice(0, -1)}ies` : `${last}s`));
}

/** Screen shapes said "by"; any other a:b is "a to b". */
const ASPECTS = new Set(["16:9", "4:3", "21:9", "32:9", "3:2", "5:4"]);

/** A run of digits split the way people say them: "5551234567" → 555 123 4567, "07700900123" → 07700 900123. */
function digitGroups(d: string): string[] {
  const n = d.length;
  const cut = (...sizes: number[]) => {
    const out: string[] = [];
    let o = 0;
    for (const z of sizes) {
      out.push(d.slice(o, o + z));
      o += z;
    }
    if (o < n) out.push(d.slice(o));
    return out.filter(Boolean);
  };
  if (n <= 5) return [d];
  if (n === 6) return cut(3, 3);
  if (n === 7) return cut(3, 4);
  if (n === 8) return cut(4, 4);
  if (n === 10 && d[0] !== "0") return cut(3, 3, 4);
  if (n === 11 && d[0] === "1") return cut(1, 3, 3, 4);
  if (n === 11 && d.startsWith("02")) return cut(3, 4, 4);
  if (n === 11 && d[0] === "0") return cut(5, 6);
  if (n === 10) return cut(4, 3, 3);
  // Threes, ending on a four.
  const out: string[] = [];
  for (let i = 0; i < n; ) {
    const z = n - i === 4 ? 4 : 3;
    out.push(d.slice(i, i + z));
    i += z;
  }
  return out;
}

/** "+44 20 7946 0958" → "plus four four, two zero, seven nine four six, zero nine five eight". */
function phoneWords(raw: string): string {
  let groups: string[] = raw.match(/\d+/g) ?? [];
  if (groups.length === 1) groups = digitGroups(groups[0]);
  return (raw.trim().startsWith("+") ? "plus " : "") + groups.map(digitsToWords).join(", ");
}

const digitCount = (s: string) => s.replace(/\D/g, "").length;

/**
 * Numbers that are read digit by digit: phone numbers (after "call", "dial", "ring", "text", or by their
 * shape), codes and PINs, "#12345", and long runs of digits. Their words replace them, so later rules
 * leave them alone.
 */
function readDigitRuns(s: string): string {
  // After a word that says it's a number to call or a code.
  s = s.replace(
    /\b((?:call|dial|ring|phone|text|tel|telephone|mobile|cell|fax)\b(?:\s+(?:me|us|them|him|her|back|on|at|the|number|is|was))*:?\s+|number(?:\s+is|\s+was|'s|:)\s+)(\+?\(?\d[\d().\s-]*\d|\d+)/gi,
    (m, pre: string, run: string) => (digitCount(run) >= 3 ? pre + phoneWords(run) : m),
  );
  s = s.replace(/\b((?:pin|code|passcode|otp)(?:\s+(?:is|was|of))?:?\s+)(\d{3,10})\b(?![.,]\d)/gi, (_m, pre: string, d: string) => pre + digitGroups(d).map(digitsToWords).join(", "));
  s = s.replace(/#(\d{4,})\b/g, (_m, d: string) => `number ${digitsToWords(d)}`);
  // By shape: (555) 123-4567, 555-123-4567, 1-800-555-0199, +44 20 7946 0958, 020 7946 0958, 07700 900123.
  s = s.replace(/(?<![\w+.\/-])(?:\+?1[\s.-])?(?:\(\d{3}\)\s?|\d{3}[\s.-])\d{3}[\s.-]\d{4}(?![\w-]|\.\d)/g, (m) => phoneWords(m));
  s = s.replace(/(?<!\w)\+\d{1,3}(?:[\s.-]?\(?\d{1,5}\)?){1,6}(?![\w-]|\.\d)/g, (m) => (digitCount(m) >= 7 && digitCount(m) <= 15 ? phoneWords(m) : m));
  s = s.replace(/(?<![\w.,+\/-])0\d{2,4}(?:[\s-]\d{3,6}){1,2}(?![\w-]|[.,]\d)/g, (m) => (digitCount(m) >= 10 && digitCount(m) <= 11 ? phoneWords(m) : m));
  // A long plain run (an account, order or phone number) isn't a count; a round one like 10000000000 is.
  s = s.replace(/(?<![\w.,])\d{10,15}(?![\w]|[.,]\d)/g, (m) => (/^[1-9]0+$/.test(m) ? m : phoneWords(m)));
  return s;
}

/** "1.8.1" → "one point eight point one"; four parts up to 255 are an address: "one ninety-two dot one sixty-eight dot …". */
function dottedToWords(m: string): string {
  const parts = m.split(".");
  const isIp = parts.length === 4 && parts.every((p) => Number(p) <= 255 && !/^0\d/.test(p));
  if (isIp) return parts.map((p) => ipPart(Number(p))).join(" dot ");
  return parts.map((p) => (/^0\d/.test(p) ? digitsToWords(p) : numberToWords(Number(p), false))).join(" point ");
}

/** 192 → "one ninety-two", 205 → "two oh five", 100 → "one hundred", 10 → "ten". */
function ipPart(n: number): string {
  if (n < 100 || n % 100 === 0) return numberToWords(n, false);
  const r = n % 100;
  return `${ONES[Math.floor(n / 100)]} ${r < 10 ? `oh ${ONES[r]}` : numberToWords(r, false)}`;
}

function dateWords(day: number, month: number, year: string | undefined, british: boolean): string {
  const y = year === undefined ? "" : yearToWords(year.length === 2 ? (Number(year) < 50 ? 2000 : 1900) + Number(year) : Number(year));
  if (british) return `the ${ordinalToWords(day)} of ${MONTHS[month - 1]}${y ? ` ${y}` : ""}`;
  return `${MONTHS[month - 1]} ${ordinalToWords(day)}${y ? `, ${y}` : ""}`;
}

/** "12/25/1990" and "25/12/1990": the order follows the numbers when they tell, else the accent (British day first). */
function slashDate(a: number, b: number, year: string | undefined, british: boolean): string | null {
  let day: number;
  let month: number;
  if (a > 12 && b <= 12) [day, month] = [a, b];
  else if (b > 12 && a <= 12) [day, month] = [b, a];
  else if (a <= 12 && b <= 12) [day, month] = british ? [a, b] : [b, a];
  else return null;
  if (day < 1 || day > 31 || month < 1) return null;
  return dateWords(day, month, year, british);
}

const FRACTIONS: Record<string, string> = { "1/2": "one half", "1/3": "one third", "2/3": "two thirds", "1/4": "one quarter", "3/4": "three quarters" };
const DENOMINATORS: Record<number, [string, string]> = {
  3: ["third", "thirds"], 4: ["quarter", "quarters"], 5: ["fifth", "fifths"], 6: ["sixth", "sixths"], 7: ["seventh", "sevenths"],
  8: ["eighth", "eighths"], 9: ["ninth", "ninths"], 12: ["twelfth", "twelfths"], 16: ["sixteenth", "sixteenths"],
};

/** a/b without a year: a fraction, a score out of ten, a date when one side can only be a day, or "a over b". */
function slashPair(a: string, b: string, british: boolean, and: boolean): string {
  const key = `${a}/${b}`;
  if (key === "24/7") return "twenty-four seven";
  if (a === b && a === "50") return "fifty-fifty";
  if (FRACTIONS[key]) return FRACTIONS[key];
  const whole = !a.includes(".") && !b.includes(".");
  const an = Number(a);
  const bn = Number(b);
  if (["5", "10", "100"].includes(b) && an <= bn) return `${num(a, and)} out of ${num(b, and)}`;
  if (whole && an >= 1 && bn >= 1) {
    // One side over 12 (and a day at most): a date, read as the accent says it.
    if ((an > 12 && an <= 31 && bn <= 12) || (bn > 12 && bn <= 31 && an <= 12)) return slashDate(an, bn, undefined, british) ?? `${a} over ${b}`;
    const den = DENOMINATORS[bn];
    if (den && an < bn) return `${num(a, and)} ${an === 1 ? den[0] : den[1]}`;
  }
  return `${num(a, and)} over ${num(b, and)}`;
}

/** IATA codes common enough to read "XX 123" as a flight without the word "flight" (none that is also a common acronym). */
const AIRLINES = new Set([
  "AA", "UA", "DL", "WN", "AS", "NK", "HA", "SY", "BA", "VS", "LH", "AF", "KL", "IB", "EI", "FR", "LX", "SK", "AY", "DY",
  "TK", "EK", "QR", "EY", "SQ", "CX", "NH", "JL", "QF", "WS", "KE", "OZ",
]);

/** How flight numbers are said: 12 → "twelve", 205 → "two oh five", 1234 → "twelve thirty-four", 1200 → "twelve hundred". */
function flightNumberWords(d: string): string {
  const n = Number(d);
  if (/^0/.test(d) && d.length > 1) return digitsToWords(d);
  if (n < 100) return numberToWords(n, false);
  if (n < 1000) return ipPart(n);
  const hi = Math.floor(n / 100);
  const lo = n % 100;
  if (lo === 0) return hi % 10 === 0 ? numberToWords(n, false) : `${numberToWords(hi, false)} hundred`;
  return `${numberToWords(hi, false)} ${lo < 10 ? `oh ${ONES[lo]}` : numberToWords(lo, false)}`;
}

/** Normalize already markdown-free text for speech. */
export function normalizeForSpeech(input: string, opts: NormalizeOptions = {}): string {
  const british = opts.british ?? true;
  const and = british;
  let s = input;

  // Unicode cleanup.
  s = s
    .replace(/[‘’‛′]/g, "'")
    .replace(/[“”„″]/g, '"')
    .replace(/…/g, "...")
    .replace(/[   ]/g, " ")
    .replace(/−/g, "-")
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, "")
    .replace(/½/g, " and a half")
    .replace(/¼/g, " and a quarter")
    .replace(/¾/g, " and three quarters");

  // Symbols a voice reads oddly or not at all.
  s = s
    .replace(/±/g, " plus or minus ")
    .replace(/[→⟶]/g, " to ")
    .replace(/≈/g, " about ")
    .replace(/≥/g, " at least ")
    .replace(/≤/g, " at most ")
    .replace(/÷/g, " divided by ")
    .replace(/²/g, " squared")
    .replace(/³/g, " cubed");

  // Abbreviations said as words.
  s = s
    .replace(/\b([Ee])\.g\.(?!\w)/g, (_m, e: string) => `${e === "E" ? "For" : "for"} example`)
    .replace(/\b([Ii])\.e\.(?!\w)/g, (_m, i: string) => `${i === "I" ? "That" : "that"} is`)
    .replace(/\b([Ee])tc\.(\s+(?=[A-Z"“])|\s*$)?/g, (_m, e: string, end: string | undefined) => `${e}t cetera${end !== undefined ? `.${end}` : ""}`)
    .replace(/\bvs\.?(?=\s)/gi, "versus")
    .replace(/\bapprox\.(?=\s)/gi, "approximately");
  // Days: "Mon–Fri", "Tue, Nov 25".
  s = s.replace(new RegExp(String.raw`\b${DAY_RE}\s?[\u2013-]\s?${DAY_RE}\b`, "g"), (_m, a: string, b: string) => `${dayName(a)} to ${dayName(b)}`);
  s = s.replace(new RegExp(String.raw`\b${DAY_RE}(?=,)`, "g"), (m, d: string) => (d === "Sun" ? m : dayName(d)));
  s = s.replace(/([A-Za-z])–([A-Za-z])/g, "$1 to $2");

  // Emails, then leftover URLs/domains.
  s = s.replace(/\b([\w.+-]+)@([\w-]+(?:\.[\w-]+)+)\b/g, (_m, u: string, d: string) => `${u.replace(/[._]/g, " dot ")} at ${d.replace(/\./g, " dot ")}`);
  s = s.replace(/\bwww\.([\w-]+)\.(com|org|net|co\.uk|io|ai|dev)\b/gi, (_m, d: string, t: string) => `${d} dot ${t.replace(/\./g, " dot ")}`);

  // Phone numbers, codes and long reference numbers: digit by digit, with a pause between groups.
  s = readDigitRuns(s);
  // Flight numbers: "AA 1234" → "a a twelve thirty-four" (after "flight", or with a known airline code).
  s = s.replace(/\b([Ff]light\s+)?([A-Z]{2}|[A-Z]\d|\d[A-Z])\s?(\d{1,4})\b(?![.,:]\d|\s?%)/g, (m, fl: string | undefined, code: string, n: string) =>
    fl || AIRLINES.has(code) ? `${fl ?? ""}${spellLetters(code, british)} ${flightNumberWords(n)}` : m,
  );
  s = s.replace(/\b([Ff]light\s+(?:number\s+)?)(\d{3,4})\b(?![.,:]\d)/g, (_m, fl: string, n: string) => `${fl}${flightNumberWords(n)}`);
  // "USB-C", "Type-A": a word and a single letter.
  s = s.replace(/\b([A-Za-z]{2,})-([A-Z])\b(?!-)/g, "$1 $2");
  // "10k people", "1.5k": thousands. A capital K stays ("4K", "a 10K" race are said "K").
  s = s.replace(/(?<![\w.$£€¥₹])(\d+(?:\.\d+)?)k\b(?![\w/])/g, (_m, n: string) => `${num(n, and)} thousand`);

  // Versions and addresses: "1.8.1" → "one point eight point one", "192.168.1.10" → "one ninety-two dot …".
  s = s.replace(/(?<![A-Za-z\d])v(?=\d)/g, "version ");
  s = s.replace(/(?<![\w.])\d+(?:\.\d+){2,}(?!\w|\.\d)/g, dottedToWords);

  // ISO dates 2024-05-12.
  s = s.replace(/\b(\d{4})-(\d{2})-(\d{2})\b/g, (m, y: string, mo: string, d: string) => {
    const mi = Number(mo) - 1;
    if (mi < 0 || mi > 11 || Number(d) < 1 || Number(d) > 31) return m;
    return british ? `the ${ordinalToWords(Number(d))} of ${MONTHS[mi]} ${yearToWords(Number(y))}` : `${MONTHS[mi]} ${ordinalToWords(Number(d))}, ${yearToWords(Number(y))}`;
  });
  // "May 12[th][, 2024]"
  s = s.replace(new RegExp(String.raw`\b${MONTH_RE}\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b(?:,?\s+(\d{4})\b)?`, "g"), (m, mo: string, d: string, y?: string) => {
    const dn = Number(d);
    if (dn < 1 || dn > 31) return m;
    return `${monthName(mo)} ${ordinalToWords(dn)}${y ? `, ${yearToWords(Number(y))}` : ""}`;
  });
  // "12[th] [of] May[ 2024]"
  s = s.replace(new RegExp(String.raw`\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?${MONTH_RE}\b(?:,?\s+(\d{4})\b)?`, "g"), (m, d: string, mo: string, y?: string) => {
    const dn = Number(d);
    if (dn < 1 || dn > 31) return m;
    return `the ${ordinalToWords(dn)} of ${monthName(mo)}${y ? ` ${yearToWords(Number(y))}` : ""}`;
  });

  // Slashes: dates "12/25/1990", "11/22"; fractions "3/4", "3/8"; scores "9.5/10"; "24/7".
  s = s.replace(/(?<![\w./])(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})(?![\w/]|\.\d)/g, (m, a: string, b: string, y: string) => slashDate(Number(a), Number(b), y, british) ?? m);
  s = s.replace(/(?<![\w./])(\d{1,2})\/((?:19|20)\d\d)(?![\w/]|\.\d)/g, (m, mo: string, y: string) => (Number(mo) >= 1 && Number(mo) <= 12 ? `${MONTHS[Number(mo) - 1]} ${yearToWords(Number(y))}` : m));
  // Decades "the 1990s", "the '80s"; heights 5'11".
  s = s.replace(/(?<![\w.,])((?:1[1-9]|20)\d0)'?s\b/g, (_m, d: string) => decadeWords(d));
  // Two digits only when it's clearly a decade ("the 80s", "'90s"), not "30s" (seconds).
  s = s.replace(/(?<![\w.,])(?:'([1-9]0)'?s|(?<=\b(?:the|early|mid|late|mid-)\s?)([1-9]0)'?s)\b/gi, (_m, a?: string, b?: string) => decadeWords(a ?? b ?? ""));
  s = s.replace(/\b(\d)'\s?(\d{1,2})(?:"|'')/g, (_m, ft: string, inch: string) => `${ONES[Number(ft)]} foot ${numberToWords(Number(inch), false)}`);
  s = s.replace(/(?<![\w./])(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)(?![\w/]|\.\d)/g, (_m, a: string, b: string) => slashPair(a, b, british, and));

  // Numeric ranges "5-10", "2020–2024", "2-4pm", "10:30-11:30" (not "1-2-3").
  s = s.replace(/(?<![\d.\/-])(\d+(?:\.\d+)?)\s?[-–]\s?(\d+(?:\.\d+)?)(?=\s?[ap]\.?m\b|\b)(?![-–]\d|\.\d)/gi, (_m, a: string, b: string) => `${a} to ${b}`);

  // Times: 10:30, 9:05pm, 14:00, 10:30:15. "a.m." and "p.m." lose their dots; one that also ended the
  // sentence keeps a period, so the pause stays.
  const merEnd = (m: string, at: number, all: string) => (m.endsWith(".") && /^(?:\s+[A-Z"“]|\s*$)/.test(all.slice(at + m.length)) ? "." : "");
  s = s.replace(/\b(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s?([ap])(?:\.m\.|m\b))?/gi, (m, h: string, mi: string, sec: string | undefined, mer: string | undefined, at: number, all: string) => {
    const hn = Number(h);
    const mn = Number(mi);
    if (hn > 24 || mn > 59) return m;
    let out = timeToWords(hn, mn, mer);
    if (sec) out += ` and ${numberToWords(Number(sec), false)} seconds`;
    return out + merEnd(m, at, all);
  });
  // "10am", "7 p.m."
  s = s.replace(/\b(\d{1,2})\s?([ap])(?:\.m\.|m\b)/gi, (m, h: string, mer: string, at: number, all: string) =>
    Number(h) > 12 ? m : `${hourWords(Number(h))} ${mer.toLowerCase() === "a" ? "a m" : "p m"}${merEnd(m, at, all)}`,
  );
  // Ratios "16:9", "3:1".
  s = s.replace(/\b(\d{1,3}):(\d{1,3})\b/g, (_m, a: string, b: string) => `${a} ${ASPECTS.has(`${a}:${b}`) ? "by" : "to"} ${b}`);
  // "3x faster"
  s = s.replace(/\b(\d+(?:\.\d+)?)x\b/g, "$1 times");

  // Currency: $1.5 million, £20, $3.50, 5$ (rare)
  s = s.replace(new RegExp(String.raw`(-)?([$£\u20AC¥\u20B9])\s?(${NUM})(?:\s?(k|mn|m|bn|b|t|thousand|million|billion|trillion)\b)?`, "gi"), (_m, neg: string | undefined, sym: string, amount: string, scale: string | undefined) => {
    const cur = CURRENCY[sym];
    const pre = neg ? "minus " : "";
    if (scale) return `${pre}${num(amount, and)} ${SCALE_WORDS[scale.toLowerCase()]} ${cur.many}`;
    const [ip, fp] = amount.replace(/,/g, "").split(".");
    const iw = `${numberToWords(BigInt(ip), and)} ${BigInt(ip) === 1n ? cur.one : cur.many}`;
    if (fp === undefined || /^0+$/.test(fp)) return pre + iw;
    if (fp.length === 2) {
      const c = Number(fp);
      if (ip === "0") return `${pre}${numberToWords(c, and)} ${c === 1 ? cur.subOne : cur.subMany}`;
      return `${pre}${iw} and ${numberToWords(c, and)} ${c === 1 ? cur.subOne : cur.subMany}`;
    }
    return `${pre}${decimalToWords(amount, and)} ${cur.many}`;
  });

  // Temperatures: 21°C, -3.5 °F, 20° → degrees
  s = s.replace(new RegExp(String.raw`(-)?(${NUM})\s?°\s?([CF])\b`, "g"), (_m, neg: string | undefined, n: string, u: string) => `${neg ? "minus " : ""}${num(n, and)} degree${isOne(n) && !neg ? "" : "s"} ${u === "C" ? "Celsius" : "Fahrenheit"}`);
  s = s.replace(new RegExp(String.raw`(-)?(${NUM})\s?°`, "g"), (_m, neg: string | undefined, n: string) => `${neg ? "minus " : ""}${num(n, and)} degree${isOne(n) && !neg ? "" : "s"}`);

  // Percent.
  s = s.replace(new RegExp(String.raw`(-)?(${NUM})\s?%`, "g"), (_m, neg: string | undefined, n: string) => `${neg ? "minus " : ""}${num(n, and)} percent`);

  // Ordinals 1st 22nd.
  // (A huge one is read as its number: Number() would lose digits, or be Infinity and throw in BigInt.)
  s = s.replace(/\b(\d+)(st|nd|rd|th)\b/gi, (_m, n: string) => (n.length > 15 ? num(n, and) : ordinalToWords(Number(n), and)));

  // Number + unit: 5km, 60 km/h, 16GB
  s = s.replace(new RegExp(String.raw`(-)?\b(${NUM})\s?(km\/h|m\/s|[a-zA-Z]{1,4})\b(?![\w/])`, "g"), (m, neg: string | undefined, n: string, u: string) => {
    const unit = UNITS[u.toLowerCase()] ?? UNITS[u];
    if (!unit) return m;
    // Single-letter units only when lowercase (avoid "5 V" ambiguity is fine; "4 A" is not a unit here).
    if (u.length === 1 && !/^[a-z]$/.test(u) && u !== "V" && u !== "W") return m;
    return `${neg ? "minus " : ""}${num(n, and)} ${isOne(n) && !neg ? unit.one : unit.many}`;
  });

  // Years after prepositions / at clause ends: "in 2024", "since 1999."
  s = s.replace(/\b(in|since|by|from|of|year|until|till|before|after|circa|around|during|back to|to)\s+(1[1-9]\d\d|20\d\d)\b(?![,.]\d|\s*(?:%|percent|people|users|items|times|units|of\b))/gi, (_m, p: string, y: string) => `${p} ${yearToWords(Number(y))}`);
  s = s.replace(/\b(1[1-9]\d\d|20\d\d)(?=[.!?]?\s*$|[.!?,;]\s)/g, (_m, y: string) => yearToWords(Number(y)));

  // Symbols.
  s = s
    .replace(/\s&\s|&/g, " and ")
    .replace(/(\d)\s?[x×]\s?(\d)/g, "$1 by $2")
    .replace(/\s\+\s|(?<=\d)\+(?=\d)/g, " plus ")
    .replace(/(\d)\+(?!\d)/g, "$1 plus")
    .replace(/(?<=\w)\s+\*\s+(?=\w)|(?<=\d)\s?\*\s?(?=\d)/g, " times ")
    .replace(/(\d)\s?\^\s?(\d)/g, "$1 to the power of $2")
    .replace(/\s=\s|(?<=\w)=(?=\w)/g, " equals ")
    .replace(/(?<=\w)\s+>\s+(?=\w)/g, " greater than ")
    .replace(/(?<=\w)\s+<\s+(?=\w)/g, " less than ")
    .replace(/#(\d)/g, "number $1")
    .replace(/\s@\s/g, " at ")
    .replace(/([A-Za-z])\/([A-Za-z])/g, "$1 or $2")
    .replace(/~(\d)/g, "about $1")
    .replace(/(^|\s)-(\d)/g, "$1minus $2");

  // Remaining numbers (decimals, grouped, plain).
  s = s.replace(new RegExp(String.raw`\b(${NUM})\b`, "g"), (_m, n: string) => num(n, and));

  // Version-like tails "v2" "GPT-4" → letters + number already handled; split letter-digit glue: "GPT4" → "GPT 4".
  s = s.replace(/([A-Za-z])(\d)/g, "$1 $2").replace(/(\d)([A-Za-z])/g, "$1 $2");
  s = s.replace(/\b\d+\b/g, (n) => num(n, and));

  // Acronyms & unknown words.
  s = s.replace(/\b[A-Za-z][A-Za-z']*\b/g, (w) => fixWord(w, opts.hasWord, british, opts.keepWords));

  // Tidy: drop chars the lexicon frontend can't use, collapse whitespace.
  s = s
    .replace(/[*_`#|<>{}\[\]\\^~]/g, " ")
    .replace(/\s*-\s+|\s+-\s*/g, ", ")
    .replace(/\s*\.{3,}\s*/g, ", ")
    .replace(/\(\s*/g, ", ")
    .replace(/\s*\)/g, ",")
    .replace(/\s+([,.!?;:])/g, "$1")
    .replace(/,\s*([,.!?])/g, "$1")
    // "on the 21st of March" → "on the the twenty-first of March": the date words bring their own "the".
    .replace(/\b(the)\s+the\b/gi, "$1")
    .replace(/^[\s,]+/, "")
    .replace(/\s+/g, " ")
    .trim();
  return s;
}

function fixWord(w: string, hasWord: ((w: string) => boolean) | undefined, british: boolean, keepWords = false): string {
  if (ACRONYM_WORDS[w]) return ACRONYM_WORDS[w];
  const isCaps = /^[A-Z]{2,6}s?$/.test(w) && /[A-Z]{2}/.test(w);
  if (isCaps) {
    const core = w.endsWith("s") && !/S$/.test(w.slice(0, -1)) && w.length > 2 && /[a-z]$/.test(w) ? w.slice(0, -1) : w;
    const plural = core !== w;
    if (SPELL_ALWAYS.has(core)) return spellLetters(core, british) + (plural ? "s" : "");
    if (keepWords) return w;
    if (hasWord?.(core.toLowerCase()) && core.length >= 4) return w.toLowerCase();
    if (core.length <= 4 || !hasWord) return spellLetters(core, british) + (plural ? "s" : "");
    return w;
  }
  if (!hasWord || keepWords) return w;
  const lw = w.toLowerCase();
  if (hasWord(lw)) return w;
  // Possessive / contractions: the lexicon lacks most "X's" forms but has the homophone plural.
  const base = lw.replace(/'s$|s'$|'$/, "");
  if (base !== lw) {
    if (/'s$/.test(lw)) {
      if (hasWord(base + "s")) return base + "s";
      if (hasWord(base + "es")) return base + "es";
    }
    if (hasWord(base)) return base;
  }
  // camelCase → words
  if (/[a-z][A-Z]/.test(w)) {
    const parts = w.replace(/([a-z])([A-Z])/g, "$1 $2").split(" ");
    if (parts.every((p) => hasWord(p.toLowerCase()))) return parts.join(" ");
  }
  // Compound split: "smartwatch" → "smart watch"
  if (lw.length >= 6) {
    for (let i = 3; i <= lw.length - 3; i++) {
      const a = lw.slice(0, i);
      const b = lw.slice(i);
      if (hasWord(a) && hasWord(b)) return `${a} ${b}`;
    }
  }
  return w;
}

/** Markdown table rows → "cell, cell." (separator rows dropped), so a table reads as a list. */
function tablesToLines(s: string): string {
  if (!s.includes("|")) return s;
  return s
    .split("\n")
    .filter((l) => !/^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l))
    .map((l) => {
      if (!/^\s*\|.*\|\s*$/.test(l)) return l;
      const cells = l.trim().slice(1, -1).split("|").map((c) => c.trim()).filter(Boolean);
      return cells.length ? `${cells.join(", ")}.` : "";
    })
    .join("\n");
}

/** Full text→speech pipeline for one chunk: markdown strip + normalization. Lines (list items) are kept apart by a pause. */
export function prepareChunk(chunk: string, opts: NormalizeOptions = {}): string {
  const lines = stripMarkdown(tablesToLines(chunk))
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean);
  const joined = lines.map((l, i) => (i < lines.length - 1 && !/[.!?:;,]["'”’)]*$/.test(l) ? `${l},` : l)).join(" ");
  return normalizeForSpeech(joined, opts);
}

/**
 * The whole utterance asks to hear the last reply again ("say that again", "repeat that", "pardon?").
 * Anything more ("say that again in French") is a request for the model.
 */
export function isRepeatRequest(text: string, name = "Argus"): boolean {
  const nm = name.toLowerCase().replace(/[^\p{L}\p{N}' ]+/gu, " ").trim();
  let t = ` ${text.toLowerCase().replace(/[^\p{L}\p{N}' ]+/gu, " ").replace(/\s+/g, " ").trim()} `;
  const filler = ["hey", "ok", "okay", "oh", "um", "uh", "er", "erm", "so", "sorry", "please", "sir", "madam", "mate", "for me", "again please"];
  // The name, and the app's names old and new: "pardon, Jarvis" is still said out of habit after a rename.
  for (const n of [nm, "argus", "jarvis"]) if (n && !filler.includes(n)) filler.push(n);
  for (let changed = true; changed; ) {
    changed = false;
    for (const f of filler) {
      if (t.startsWith(` ${f} `) && t.trim() !== f && !(f === "please" || f === "again please")) {
        t = t.slice(f.length + 1);
        changed = true;
      }
      if (t.endsWith(` ${f} `) && t.trim() !== f && f !== "again please") {
        t = t.slice(0, -(f.length + 1));
        changed = true;
      }
    }
  }
  t = t.trim().replace(/^please /, "");
  return [
    /^(?:(?:can|could|would|will) you )?(?:please )?(?:say|repeat) (?:that|it|this|what you said)(?: again| once more| one more time)?$/,
    /^(?:please )?repeat(?: yourself| that| it)?(?: again)?$/,
    /^say (?:that |it )?again$/,
    /^come again$/,
    /^pardon(?: me)?$/,
    /^what (?:did|was it) you (?:just )?said?$/,
    /^what did you (?:just )?say$/,
    /^i (?:didn't|did not|couldn't|could not) (?:catch|hear) (?:that|it|you|what you said)$/,
    /^(?:didn't|did not) (?:catch|hear) (?:that|it|you)$/,
    /^one more time$/,
  ].some((re) => re.test(t));
}

// ───────────────────────────── wake phrase ─────────────────────────────

// Follows the assistant's name; see wake.ts.
export { stripWakePhrase } from "./wake.ts";

/** Words a spoken request doesn't end on: the speaker paused mid-thought ("turn on the… um… lamp"). */
const DANGLING_END = new Set([
  "and", "but", "or", "because", "cause", "to", "the", "a", "an", "of", "for", "with", "my", "your", "his", "her",
  "their", "our", "its", "if", "when", "about", "um", "uh", "er", "erm", "uhm", "hmm", "which", "from", "into", "at",
  "than", "that's", "what's", "where's", "plus",
]);

/**
 * The transcript stops where the speaker had more to say: a trailing "and", "the", "um", a comma or an ellipsis.
 * The voice then listens a little longer before taking the command. Words that also end requests ("I think so",
 * "turn it on", "okay then") aren't on the list: a wrong guess costs a second, a missed one cuts the request.
 */
export function endsMidThought(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (/(,|…|\.\.\.|\s-|—)$/.test(t)) return true;
  // A question or an exclamation is complete. A full stop isn't proof: the recogniser puts one wherever the audio
  // stopped ("Turn on the."), so the last word decides.
  if (/[!?]["'”’)]*$/.test(t)) return false;
  const words = t.toLowerCase().replace(/[^\p{L}\p{N}'\s]+/gu, " ").trim().split(/\s+/);
  const last = words.at(-1) ?? "";
  if (words.length < 2 && !/^(um|uh|er|erm|uhm|hmm)$/.test(last)) return false;
  return DANGLING_END.has(last);
}

/**
 * A reply in the open listening window after a spoken answer that only closes the exchange ("thanks", "okay great",
 * "that's all"): Argus stops listening without asking the model. Never used after a question, where "okay" is a yes.
 */
export function isClosingWord(text: string): boolean {
  const t = text.toLowerCase().replace(/[^\p{L}\p{N}'\s]+/gu, " ").replace(/\s+/g, " ").trim();
  if (!t || t.split(" ").length > 5) return false;
  return /^(?:(?:ok|okay|alright|all right|right|great|perfect|cool|nice|lovely|brilliant|awesome|good|sounds good|got it|cheers|ta)\s*)*(?:(?:thanks|thank you|thank you very much|thanks a lot|thanks so much|cheers)(?: (?:argus|jarvis|mate|sir|buddy))?)?(?: (?:that's all|that's it|that'll be all|nothing else|i'm good|i'm done|all good))?$/.test(t)
    || /^(?:no )?(?:that's all|that's it|that'll be all|nothing|nothing else|no thanks|no thank you|i'm good|i'm done|all good|never mind|nevermind)(?: thanks| thank you)?$/.test(t);
}
