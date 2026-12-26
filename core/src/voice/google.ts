/**
 * The voice: Google Cloud Text-to-Speech, Chirp 3: HD voices (24 kHz mono). Nothing runs on this PC's
 * graphics card; each sentence is one request to texttospeech.googleapis.com.
 *
 * Auth is an API key restricted to the Text-to-Speech API, kept in <dataDir>/voice/google-tts.key. It
 * never leaves this PC except to Google (settings and status only carry its first and last characters).
 *
 * Google's free tier covers 1M Chirp 3: HD characters a month, and past it Google bills automatically.
 * So Argus counts every character it sends (<dataDir>/voice/google-usage.json, per calendar month in
 * Pacific time, as Google bills) and stops speaking at MONTHLY_CAP, below the free allowance. Previews
 * and repeated lines come from a small cache and cost nothing.
 *
 * Cloud TTS keeps no text or audio (Google: "stateless and resourceless"), and paid Cloud terms don't
 * allow training on customer data.
 */
import fs from "node:fs";
import path from "node:path";
import type { Logger } from "../util/log.ts";
import type { SpeechEngine, VoiceInfo } from "./types.ts";
import { StreamTrimmer, int16FromWav, int16ToFloat, resampleLinear } from "./audio.ts";
import { prepareChunk } from "./text.ts";
import { SentenceRequests } from "./requests.ts";

const ENDPOINT = "https://texttospeech.googleapis.com/v1";
const SAMPLE_RATE = 24000;
/** Free tier: 1,000,000 Chirp 3: HD characters a month. Stop short of it. */
export const FREE_CHARS = 1_000_000;
export const MONTHLY_CAP = 950_000;
/** A sentence's audio comes in well under a second; this long means the network has stalled. */
const REQUEST_TIMEOUT_MS = 8_000;
/** After a timeout, fail at once for this long rather than wait out the timeout on every sentence. */
const STALL_MS = 20_000;
/** After the network couldn't be reached twice in a row, a sentence coming up (a prefetch) doesn't try again for this long. */
const OFFLINE_MS = 5_000;
const CACHE_ENTRIES = 64;
const KEY_FILE = "google-tts.key";
const USAGE_FILE = "google-usage.json";
/** Shares of MONTHLY_CAP at which the user is told, once a month each. */
const WARN_AT = [80, 95];
/** While the usage file can't be read, look at it again this often. */
const USAGE_RETRY_MS = 60_000;

/** Why a sentence couldn't be spoken. */
export type GoogleFailure = "no-key" | "cap" | "refused" | "api-off" | "network" | "timeout" | "busy" | "bad-request" | "bad-audio";

export class GoogleVoiceError extends Error {
  constructor(
    message: string,
    readonly kind: GoogleFailure,
  ) {
    super(message);
    this.name = "GoogleVoiceError";
  }
}

/** The month's use passed a warning share (80 or 95 percent of MONTHLY_CAP). */
export interface AllowanceWarning {
  pct: number;
  chars: number;
  cap: number;
  /** When the free characters start again, e.g. "December 1". */
  resets: string;
}

// ───────────────────────────── voices ─────────────────────────────

export interface GoogleVoice {
  /** Argus's id, in the form voices have had since Kokoro: <b|a><m|f>_<name>, e.g. "bm_charon". */
  id: string;
  /** Google's name for it, e.g. "en-GB-Chirp3-HD-Charon". */
  google: string;
  name: string;
  accent: "gb" | "us";
  gender: "male" | "female";
  /** How Google describes it. */
  trait: string;
}

/** Chirp 3: HD voices (the same 30 in British and American English). */
const CHIRP: [string, "male" | "female", string][] = [
  ["Achernar", "female", "soft"],
  ["Achird", "male", "friendly"],
  ["Algenib", "male", "gravelly"],
  ["Algieba", "male", "smooth"],
  ["Alnilam", "male", "firm"],
  ["Aoede", "female", "breezy"],
  ["Autonoe", "female", "bright"],
  ["Callirrhoe", "female", "easy-going"],
  ["Charon", "male", "informative"],
  ["Despina", "female", "smooth"],
  ["Enceladus", "male", "breathy"],
  ["Erinome", "female", "clear"],
  ["Fenrir", "male", "excitable"],
  ["Gacrux", "female", "mature"],
  ["Iapetus", "male", "clear"],
  ["Kore", "female", "firm"],
  ["Laomedeia", "female", "upbeat"],
  ["Leda", "female", "youthful"],
  ["Orus", "male", "firm"],
  ["Puck", "male", "upbeat"],
  ["Pulcherrima", "female", "forward"],
  ["Rasalgethi", "male", "informative"],
  ["Sadachbia", "male", "lively"],
  ["Sadaltager", "male", "knowledgeable"],
  ["Schedar", "male", "even"],
  ["Sulafat", "female", "warm"],
  ["Umbriel", "male", "easy-going"],
  ["Vindemiatrix", "female", "gentle"],
  ["Zephyr", "female", "bright"],
  ["Zubenelgenubi", "male", "casual"],
];

const VOICES: GoogleVoice[] = (["gb", "us"] as const).flatMap((accent) =>
  CHIRP.map(([name, gender, trait]) => ({
    id: `${accent === "gb" ? "b" : "a"}${gender === "male" ? "m" : "f"}_${name.toLowerCase()}`,
    google: `${accent === "gb" ? "en-GB" : "en-US"}-Chirp3-HD-${name}`,
    name,
    accent,
    gender,
    trait,
  })),
);
const BY_ID = new Map(VOICES.map((v) => [v.id, v]));

/** Default for new installs. */
export const DEFAULT_VOICE = "am_charon";
export const ALL_VOICES: string[] = VOICES.map((v) => v.id);

/** Voices from before 1.8 (Kokoro and Breeze) that Chirp doesn't have, each to the closest Chirp voice. */
const LEGACY: Record<string, string> = {
  bm_george: "bm_charon",
  bm_fable: "bm_puck",
  bf_emma: "bf_erinome",
  bf_isabella: "bf_vindemiatrix",
  am_michael: "am_charon",
  af_heart: "af_sulafat",
  af_bella: "af_autonoe",
  af_nicole: "af_achernar",
  af_sarah: "af_callirrhoe",
};
/** Any other old voice: one of the same accent and gender. */
const BY_KIND: Record<string, string> = { bm: "bm_charon", bf: "bf_erinome", am: "am_charon", af: "af_sulafat" };

/** The voice for an id. An older voice id maps to its closest voice; anything else to the default. */
export function resolveVoice(id?: string): GoogleVoice {
  const key = id?.trim().toLowerCase() ?? "";
  return BY_ID.get(key) ?? BY_ID.get(LEGACY[key] ?? "") ?? BY_ID.get(BY_KIND[key.slice(0, 2)] ?? "") ?? BY_ID.get(DEFAULT_VOICE)!;
}

/** Voices offered in Settings: British first, men before women, by name. */
export function voiceRoster(): VoiceInfo[] {
  const order = (a: GoogleVoice, b: GoogleVoice) =>
    a.accent !== b.accent ? (a.accent === "gb" ? -1 : 1) : a.gender !== b.gender ? (a.gender === "male" ? -1 : 1) : a.name.localeCompare(b.name);
  return [...VOICES].sort(order).map((v) => ({
    id: v.id,
    label: `${v.name}, ${v.trait}`,
    accent: v.accent === "gb" ? "british" : "american",
    gender: v.gender,
  }));
}

// ───────────────────────────── key + usage ─────────────────────────────

/** "AIzaSyB…x7Qa" */
export function keyHint(key: string): string {
  return key.length > 12 ? `${key.slice(0, 7)}…${key.slice(-4)}` : "…";
}

/** The billing month Google counts the free tier in (Pacific time), e.g. "2026-11". */
export function billingMonth(now = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit" }).formatToParts(now);
  const y = parts.find((p) => p.type === "year")?.value;
  const m = parts.find((p) => p.type === "month")?.value;
  return `${y}-${m}`;
}

/** The day a billing month's free characters start again: "2026-11" → "December 1". */
export function resetDay(month: string): string {
  const [y, m] = month.split("-").map(Number);
  const next = new Date(Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, 1, 12));
  return `${next.toLocaleString("en-US", { month: "long", timeZone: "UTC" })} 1`;
}

export interface GoogleVoiceStatus {
  /** A key is saved on this PC. */
  configured: boolean;
  keyHint?: string;
  /** Characters sent this billing month, and where Argus stops. */
  month: string;
  chars: number;
  cap: number;
  /** Why it isn't speaking (bad key, API off, cap reached). */
  error?: string;
}

// ───────────────────────────── engine ─────────────────────────────

/** At most `max` entries, and (with `weigh`) at most `maxWeight` in all; the least recently used go first. */
export class Lru<V> {
  private readonly m = new Map<string, V>();
  private total = 0;
  constructor(
    private readonly max: number,
    private readonly weigh?: (v: V) => number,
    private readonly maxWeight = Infinity,
  ) {}
  /** The total weight held (0 without `weigh`). */
  weight(): number {
    return this.total;
  }
  get size(): number {
    return this.m.size;
  }
  get(k: string): V | undefined {
    const v = this.m.get(k);
    if (v !== undefined) {
      this.m.delete(k);
      this.m.set(k, v);
    }
    return v;
  }
  set(k: string, v: V): void {
    this.drop(k);
    this.m.set(k, v);
    this.total += this.weigh?.(v) ?? 0;
    // The newest entry stays, whatever it weighs.
    while (this.m.size > this.max || (this.total > this.maxWeight && this.m.size > 1)) this.drop(this.m.keys().next().value!);
  }
  private drop(k: string): void {
    const old = this.m.get(k);
    if (old === undefined) return;
    this.m.delete(k);
    this.total -= this.weigh?.(old) ?? 0;
  }
}

/**
 * Sentence audio kept, in bytes: ~170 s of 24 kHz speech. 64 typical sentences (2-3 s) fit as before; a run of long
 * ones (10 s is ~1 MB) no longer holds up to ~60 MB. Nothing is fetched again because of an eviction: only a sentence
 * said again later (a repeat, a preview pressed again) would be.
 */
export const CACHE_BYTES = 16 * 1024 * 1024;

interface Usage {
  month: string;
  chars: number;
  /** Warning shares already told this month. */
  warned: number[];
}

export interface SynthResult {
  samples: Float32Array;
  sampleRate: number;
  ms: number;
}

export class GoogleTts implements SpeechEngine {
  private readonly log: Logger;
  private readonly dir: string;
  private key: string | undefined;
  private usage: Usage;
  /** The usage file was there but couldn't be read: counted as used up until it can be (see readUsage). */
  private usageUnknown = false;
  private usageCheckedAt = 0;
  /** Requests fail at once until then (after a timeout). */
  private stalledUntil = 0;
  private stallErr: GoogleVoiceError | null = null;
  /** When the hold was set: an answer to a request sent before then doesn't lift it. */
  private stalledAt = 0;
  /** Told when the month's use passes 80% and 95% of the cap. */
  onAllowance: ((w: AllowanceWarning) => void) | null = null;
  private readonly cache = new Lru<Float32Array>(CACHE_ENTRIES, (s) => s.byteLength, CACHE_BYTES);
  /** Requests in flight by cache key, so a prefetch and the real request share one. */
  private readonly inflight = new SentenceRequests();
  /** The last refusal from Google (bad key, API disabled), cleared by a success or a new key. */
  private lastError: string | null = null;
  private speedOk = true;
  /** Replaced by tests. */
  fetchImpl: typeof fetch = (...a) => fetch(...a);

  constructor(log: Logger, dataDir: string) {
    this.log = log;
    this.dir = path.join(dataDir, "voice");
    this.key = this.readKey();
    this.usage = this.readUsage();
  }

  sampleRate(): number {
    return SAMPLE_RATE;
  }

  // ── key ──

  private readKey(): string | undefined {
    try {
      return fs.readFileSync(path.join(this.dir, KEY_FILE), "utf8").trim() || undefined;
    } catch {
      return undefined;
    }
  }

  configured(): boolean {
    return !!this.key;
  }

  /** Save (or with "" remove) the API key. */
  setKey(key: string): void {
    const k = key.trim();
    fs.mkdirSync(this.dir, { recursive: true });
    const file = path.join(this.dir, KEY_FILE);
    if (k) fs.writeFileSync(file, k, { encoding: "utf8", mode: 0o600 });
    else fs.rmSync(file, { force: true });
    this.key = k || undefined;
    this.lastError = null;
    this.stalledUntil = 0;
  }

  /** Ask Google whether a key works for Text-to-Speech (lists the Chirp voices). Throws with Google's reason. */
  async checkKey(key: string): Promise<number> {
    const res = await this.fetchImpl(`${ENDPOINT}/voices?languageCode=en-US`, { headers: { "X-Goog-Api-Key": key.trim() }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!res.ok) throw new Error(await googleError(res));
    const j = (await res.json()) as { voices?: { name: string }[] };
    return (j.voices ?? []).filter((v) => v.name.includes("Chirp3-HD")).length;
  }

  // ── usage ──

  /**
   * This month's count from google-usage.json, or from its backup (the count before the last save) when a
   * power cut tore the main file. No file at all is a fresh start. When there is a file but neither can be
   * read, the month counts as used up, so a lost count can never run up a bill: the Google voice stops
   * until the next billing month (or until the file can be read again), and status() says why.
   */
  private readUsage(): Usage {
    const month = billingMonth();
    const file = path.join(this.dir, USAGE_FILE);
    let seen = false;
    for (const f of [file, `${file}.bak`]) {
      let raw: string;
      try {
        raw = fs.readFileSync(f, "utf8");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") seen = true;
        continue;
      }
      seen = true;
      try {
        const u = JSON.parse(raw) as { month?: unknown; chars?: unknown; warned?: unknown };
        if (typeof u.month !== "string" || typeof u.chars !== "number" || !(u.chars >= 0)) continue;
        if (f !== file) this.log.warn("google voice: the usage file was damaged; using its backup", { chars: u.chars });
        this.usageUnknown = false;
        if (u.month !== month) return { month, chars: 0, warned: [] };
        const warned = Array.isArray(u.warned) ? u.warned.filter((x): x is number => typeof x === "number") : [];
        return { month, chars: u.chars, warned };
      } catch {}
    }
    this.usageUnknown = seen;
    this.usageCheckedAt = Date.now();
    if (seen) this.log.error("google voice: this month's character count couldn't be read; not using the Google voice to be safe", { file });
    return { month, chars: 0, warned: [] };
  }

  private rollMonth(): void {
    const month = billingMonth();
    if (this.usage.month !== month) {
      this.usage = { month, chars: 0, warned: [] };
      this.usageUnknown = false;
    }
    if (this.usageUnknown && Date.now() - this.usageCheckedAt > USAGE_RETRY_MS) this.usage = this.readUsage();
  }

  /** Written to a temp file and flushed to disk, the last count kept as .bak, then put in place. */
  private saveUsage(): void {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const file = path.join(this.dir, USAGE_FILE);
      const tmp = `${file}.tmp`;
      const fd = fs.openSync(tmp, "w");
      try {
        fs.writeSync(fd, JSON.stringify(this.usage));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      try {
        fs.renameSync(file, `${file}.bak`);
      } catch {}
      fs.renameSync(tmp, file);
    } catch (e) {
      this.log.warn("google voice: couldn't save usage", { err: e instanceof Error ? e.message : String(e) });
    }
  }

  private addUsage(chars: number): void {
    this.rollMonth();
    this.usage.chars += chars;
    const crossed = WARN_AT.filter((p) => this.usage.chars >= (MONTHLY_CAP * p) / 100 && !this.usage.warned.includes(p));
    // Only the highest share passed is told (a restart right at 96% says 95%, not both).
    if (crossed.length) this.usage.warned.push(...crossed);
    this.saveUsage();
    const pct = crossed.at(-1);
    if (pct !== undefined) {
      try {
        this.onAllowance?.({ pct, chars: this.usage.chars, cap: MONTHLY_CAP, resets: resetDay(this.usage.month) });
      } catch {}
    }
  }

  overCap(): boolean {
    this.rollMonth();
    return this.usageUnknown || this.usage.chars >= MONTHLY_CAP;
  }

  /** Requests fail at once for a short while after one timed out (or the network couldn't be reached). */
  held(): boolean {
    return Date.now() < this.stalledUntil;
  }

  /**
   * One more try for a phone call, which can't wait out the hold: the person on the line hears nothing meanwhile.
   * The next failure sets the hold again.
   */
  liftHold(): void {
    this.stalledUntil = 0;
  }

  /** Why it's held. */
  holdReason(): GoogleVoiceError | null {
    return this.held() ? this.stallErr : null;
  }

  status(): GoogleVoiceStatus {
    this.rollMonth();
    const error = !this.key ? undefined : this.overCap() ? this.capReason() : this.lastError ?? undefined;
    return { configured: !!this.key, ...(this.key ? { keyHint: keyHint(this.key) } : {}), month: this.usage.month, chars: this.usage.chars, cap: MONTHLY_CAP, ...(error ? { error } : {}) };
  }

  private capReason(): string {
    if (!this.usageUnknown) return capMessage();
    return `Argus couldn't read this month's Google voice character count (${path.join(this.dir, USAGE_FILE)}), so to be sure of never going past the free allowance it isn't using the Google voice until ${resetDay(this.usage.month)}. If you know the month's real count from the Google Cloud console, delete that file to start counting from zero.`;
  }

  /** It can speak: a key is saved and this month's characters are under the cap. */
  usable(): boolean {
    return !!this.key && !this.overCap();
  }

  // ── speech ──

  private cacheKey(text: string, v: GoogleVoice, speed: number): string {
    return `${v.id}|${speed.toFixed(2)}|${text}`;
  }

  /** Start fetching a sentence that is coming up, so it's ready when its turn comes. Never throws. */
  prefetch(text: string, voiceId: string, speed: number, signal?: AbortSignal): void {
    const v = resolveVoice(voiceId);
    const k = this.cacheKey(text, v, speed);
    if (!text.trim() || this.cache.get(k) || !this.usable() || this.held()) return;
    void this.fetchAudio(text, v, speed, k, signal).catch(() => {});
  }

  /** One sentence. onPiece receives the audio once it arrives; the result is the whole sentence. Null when cancelled. */
  async synth(text: string, voiceId: string, speed: number, isCancelled: () => boolean, onPiece?: (samples: Float32Array) => void, signal?: AbortSignal): Promise<SynthResult | null> {
    if (signal?.aborted || isCancelled()) return null;
    const v = resolveVoice(voiceId);
    const k = this.cacheKey(text, v, speed);
    const t0 = performance.now();
    const cached = this.cache.get(k);
    const samples = cached ?? await this.fetchAudio(text, v, speed, k, signal, isCancelled, onPiece);
    if (!samples || signal?.aborted || isCancelled()) return null;
    if (cached) onPiece?.(samples);
    return { samples, sampleRate: SAMPLE_RATE, ms: performance.now() - t0 };
  }

  private fetchAudio(text: string, v: GoogleVoice, speed: number, k: string, signal?: AbortSignal, isCancelled?: () => boolean, onPiece?: (samples: Float32Array) => void) {
    return this.inflight.run(k, async (shared, emit) => {
      const samples = await this.request(text, v, speed, shared, emit);
      shared.throwIfAborted();
      this.cache.set(k, samples);
      return samples;
    }, signal, isCancelled, onPiece);
  }

  private async request(text: string, v: GoogleVoice, speed: number, signal: AbortSignal, emit: (pcm: Float32Array) => void): Promise<Float32Array> {
    const key = this.key;
    if (!key) throw new GoogleVoiceError("No Google Text-to-Speech key is set (Settings → Voice).", "no-key");
    if (this.overCap()) throw new GoogleVoiceError(this.capReason(), "cap");
    if (this.held()) throw this.stallErr ?? new GoogleVoiceError("Google Text-to-Speech stopped answering a moment ago.", "timeout");
    const rate = Math.max(0.5, Math.min(2, speed));
    // Google bills a sentence it answered, also when the answer was lost on the way back. So a sentence is
    // counted once (not per retry), when an answer came or the request may have reached Google; an error
    // answer isn't billed, and a request that never got out (no network, DNS) isn't counted.
    const sentAt = Date.now();
    let counted = false;
    const count = () => {
      if (!counted) this.addUsage(text.length);
      counted = true;
    };
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const audioConfig: Record<string, unknown> = { audioEncoding: "LINEAR16", sampleRateHertz: SAMPLE_RATE };
      if (this.speedOk && Math.abs(rate - 1) > 0.01) audioConfig.speakingRate = rate;
      const body = { input: { text }, voice: { languageCode: v.google.slice(0, 5), name: v.google }, audioConfig };
      let res: Response;
      let wav: ReturnType<typeof int16FromWav> = null;
      try {
        res = await this.fetchImpl(`${ENDPOINT}/text:synthesize`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Goog-Api-Key": key },
          body: JSON.stringify(body),
          signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
        });
        if (res.ok) {
          count();
          wav = await readAudio(res, emit);
        }
      } catch (e) {
        // A deliberate stop may have reached Google. Count conservatively, but never put the
        // voice on a network hold, or issue a retry for a cancelled sentence.
        if (signal.aborted) {
          if (!connectFailed(e)) count();
          throw e;
        }
        if (!counted && connectFailed(e)) {
          // Nothing was sent: try once more straight away.
          if (attempt < 1) continue;
          this.stalledAt = Date.now();
          this.stalledUntil = this.stalledAt + OFFLINE_MS;
          throw (this.stallErr = new GoogleVoiceError(`Google Text-to-Speech couldn't be reached: ${netReason(e)}`, "network"));
        }
        count();
        if (timedOut(e)) {
          this.stalledAt = Date.now();
          this.stalledUntil = this.stalledAt + STALL_MS;
          throw (this.stallErr = new GoogleVoiceError(`Google Text-to-Speech didn't answer within ${REQUEST_TIMEOUT_MS / 1000} seconds.`, "timeout"));
        }
        throw new GoogleVoiceError(`The connection to Google Text-to-Speech dropped: ${netReason(e)}`, "network");
      }
      if (res.ok) {
        if (!wav) throw new GoogleVoiceError("Google Text-to-Speech sent audio Argus can't read.", "bad-audio");
        this.lastError = null;
        if (sentAt >= this.stalledAt) this.stalledUntil = 0;
        const f = int16ToFloat(wav.pcm);
        return wav.sampleRate === SAMPLE_RATE ? f : resampleLinear(f, wav.sampleRate, SAMPLE_RATE);
      }
      const why = await googleError(res);
      signal.throwIfAborted();
      // A voice that doesn't take a speaking rate: say it at its own pace from now on.
      if (res.status === 400 && audioConfig.speakingRate && /speaking.?rate|pace/i.test(why)) {
        this.log.warn("google voice: speaking rate not supported; using the voice's own pace", { why });
        this.speedOk = false;
        continue;
      }
      if ((res.status === 429 || res.status >= 500) && attempt < 2) {
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
        continue;
      }
      const kind = refusalKind(res.status, why);
      if (kind === "refused" || kind === "api-off") this.lastError = why;
      throw new GoogleVoiceError(why, kind);
    }
  }
}

/**
 * text:synthesize returns a single JSON object. For a standard 24 kHz WAV, release aligned PCM as
 * the base64 string arrives. A short reply, alternate JSON layout, resampling or extra WAV headers
 * take the whole-file path. Only a complete, parsed reply is eligible for the sentence cache.
 */
async function readAudio(res: Response, emit: (pcm: Float32Array) => void) {
  const reader = res.body?.getReader();
  if (!reader) return null;
  const parts: string[] = [];
  const decoder = new TextDecoder();
  let pending = "";
  let remaining: number | undefined;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    const part = decoder.decode(value, { stream: true });
    parts.push(part);
    if (remaining === 0) continue;
    pending += part;
    // Coalesce tiny packets. Eight base64 characters encode three complete PCM16 samples.
    if (pending.length < 2048) continue;
    if (remaining === undefined) {
      const prefix = /^\s*\{\s*"audioContent"\s*:\s*"/.exec(pending);
      if (!prefix) {
        remaining = 0;
        continue;
      }
      pending = pending.slice(prefix[0].length);
    }
    if (!/^[a-zA-Z0-9+/]+$/.test(pending)) {
      remaining = 0;
      continue;
    }
    const cut = pending.length - (pending.length % 8);
    let bytes = Buffer.from(pending.slice(0, cut), "base64");
    pending = pending.slice(cut);
    if (remaining === undefined) {
      if (!standardHeader(bytes) || int16FromWav(bytes.subarray(0, 44))?.sampleRate !== SAMPLE_RATE) {
        remaining = 0;
        continue;
      }
      remaining = Math.floor(bytes.readUInt32LE(40) / 2) * 2;
      bytes = bytes.subarray(44);
    }
    const n = Math.min(bytes.length, remaining);
    if (n <= 0) continue;
    emit(int16ToFloat(new Int16Array(bytes.buffer, bytes.byteOffset, n / 2)));
    remaining -= n;
  }
  const json = JSON.parse(parts.join("") + decoder.decode()) as { audioContent?: string };
  const wav = Buffer.from(json.audioContent ?? "", "base64");
  if (standardHeader(wav)) {
    const size = wav.readUInt32LE(40);
    // Some encoders use a sentinel length for a streamed WAV. A known length must be complete.
    if (size < 0x7fffffff && size > wav.length - 44) return null;
  }
  return int16FromWav(wav);
}

function standardHeader(b: Buffer): boolean {
  return b.length >= 44 && b.toString("ascii", 12, 16) === "fmt " && b.readUInt32LE(16) === 16 &&
    b.toString("ascii", 36, 40) === "data";
}

/** Errors (by code) that mean the request never left this PC. */
const CONNECT_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "ENETDOWN", "EHOSTDOWN", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_CONNECT", "EADDRNOTAVAIL"]);

function errCode(e: unknown): string {
  const c = (e as { cause?: { code?: unknown } })?.cause?.code ?? (e as { code?: unknown })?.code;
  return typeof c === "string" ? c : "";
}

function connectFailed(e: unknown): boolean {
  return CONNECT_CODES.has(errCode(e));
}

function timedOut(e: unknown): boolean {
  const name = (e as { name?: unknown })?.name;
  return name === "TimeoutError" || name === "AbortError" || errCode(e) === "UND_ERR_HEADERS_TIMEOUT" || errCode(e) === "UND_ERR_BODY_TIMEOUT";
}

function netReason(e: unknown): string {
  const cause = (e as { cause?: unknown })?.cause;
  const m = cause instanceof Error ? cause.message : e instanceof Error ? e.message : String(e);
  return m.slice(0, 200);
}

/** What an error answer says about the key: bad key or no permission, the API turned off, or just this sentence. */
function refusalKind(status: number, why: string): GoogleFailure {
  if (status === 429 || status >= 500) return "busy";
  if (/has not been used|is disabled|SERVICE_DISABLED|accessNotConfigured|API has not been enabled/i.test(why)) return "api-off";
  if (status === 401 || status === 403 || /api.?key|API_KEY|permission|unauthori[sz]ed|billing|forbidden|referer|blocked/i.test(why)) return "refused";
  return "bad-request";
}

function capMessage(): string {
  return `This month's free Google voice allowance is used up (Argus stops at ${MONTHLY_CAP.toLocaleString("en-US")} of ${FREE_CHARS.toLocaleString("en-US")} characters). It starts again on the 1st.`;
}

async function googleError(res: Response): Promise<string> {
  const t = await res.text().catch(() => "");
  let msg = t.slice(0, 300);
  try {
    msg = (JSON.parse(t) as { error?: { message?: string } }).error?.message ?? msg;
  } catch {}
  return `Google Text-to-Speech answered ${res.status}: ${msg}`;
}

/**
 * One sentence for a phone call (CallEngines.synth): normalized, trimmed of leading and trailing silence,
 * with a short breath after it like the desktop voice. With onPiece the audio goes there and the result's
 * samples are empty. Null when cancelled or silent.
 */
export async function callSentence(
  tts: SpeechEngine,
  raw: string,
  voiceId: string,
  speed: number,
  isCancelled: () => boolean,
  onPiece?: (samples: Float32Array, sampleRate: number) => void,
): Promise<{ samples: Float32Array; sampleRate: number } | null> {
  const v = resolveVoice(voiceId);
  const text = prepareChunk(raw, { british: v.accent === "gb", keepWords: true });
  if (!text) return null;
  const sr = tts.sampleRate();
  const trim = new StreamTrimmer(sr);
  const kept: Float32Array[] = [];
  const take = (x: Float32Array) => {
    if (!x.length) return;
    if (onPiece) onPiece(x, sr);
    else kept.push(x);
  };
  const r = await tts.synth(text, v.id, speed, isCancelled, (p) => take(trim.push(p)));
  if (!r || isCancelled() || !trim.voiced()) return null;
  take(trim.end());
  take(new Float32Array(Math.round(sr * 0.18)));
  const n = kept.reduce((s, x) => s + x.length, 0);
  const out = new Float32Array(onPiece ? 0 : n);
  if (!onPiece) {
    let o = 0;
    for (const x of kept) {
      out.set(x, o);
      o += x.length;
    }
  }
  return { samples: out, sampleRate: sr };
}
