/**
 * The offline voice: Windows's own speech synthesizer (System.Speech, part of .NET Framework in Windows
 * PowerShell 5.1), used when the Google voice can't speak (no key, the month's characters used, no
 * network) so the desktop is never mute. No download, no graphics card.
 *
 * Each sentence is rendered into a memory stream as 24 kHz 16-bit mono PCM and handed to the speech
 * pipeline like the Google voice's audio. The synthesizer is never pointed at a sound device: its output
 * goes to null as soon as it's made, to the stream only while a sentence is rendered, and back to null.
 *
 * It runs in its own PowerShell worker, so a sentence never waits behind a tool's script in the shared
 * one. The text goes into the script as base64 data, never as script.
 */
import type { Logger } from "../util/log.ts";
import { PsWorker, type PsCallOptions } from "../util/psworker.ts";
import type { SpeechEngine } from "./types.ts";
import { int16ToFloat } from "./audio.ts";
import { CACHE_BYTES, Lru, resolveVoice } from "./google.ts";

const SAMPLE_RATE = 24000;
const CACHE_ENTRIES = 64;
/** The first sentence starts PowerShell and loads System.Speech. */
const FIRST_TIMEOUT_MS = 30_000;
const TIMEOUT_MS = 15_000;

export interface PsRunner {
  run(script: string, opts?: PsCallOptions): Promise<string>;
  dispose?(): void;
}

export interface WindowsVoiceInfo {
  name: string;
  gender: "male" | "female" | "other";
  /** e.g. "en-GB" */
  culture: string;
}

/** The voice Windows speaks a sentence in, and why. */
export interface FallbackVoice extends SpeechEngine {
  /** It can be used on this PC (Windows, and its voices load). */
  available(): boolean;
  /** The installed voice it would use for an Argus voice id ("Hazel"), once the voices are known. */
  voiceName(voiceId: string): string | undefined;
  /** Load the list of installed voices ahead of time. Never throws. */
  warm(): void;
  /** Stop its PowerShell. */
  dispose?(): void;
}

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

/** Argus's speech rate (0.5–2, 1 = normal) as System.Speech's Rate (−10…10, each step about 3^(1/10)). */
export function sapiRate(speed: number): number {
  const s = Math.max(0.5, Math.min(2, Number.isFinite(speed) ? speed : 1));
  return Math.max(-10, Math.min(10, Math.round((10 * Math.log(s)) / Math.log(3))));
}

/** Names Windows gives its voices, by accent and gender, best first. */
const PREFERRED: Record<string, string[]> = {
  "gb-male": ["George"],
  "gb-female": ["Hazel", "Susan", "Libby"],
  "us-male": ["David", "Mark", "Guy"],
  "us-female": ["Zira", "Aria", "Jenny"],
};

/**
 * The installed voice closest to an Argus voice: same gender first, then the same accent, then any English
 * voice, then whatever there is.
 */
export function pickWindowsVoice(voices: WindowsVoiceInfo[], voiceId: string): WindowsVoiceInfo | undefined {
  if (!voices.length) return undefined;
  const v = resolveVoice(voiceId);
  const accent = v.accent === "gb" ? "en-GB" : "en-US";
  const preferred = PREFERRED[`${v.accent}-${v.gender}`] ?? [];
  const score = (w: WindowsVoiceInfo) =>
    (w.gender === v.gender ? 8 : 0) + (w.culture.toLowerCase() === accent.toLowerCase() ? 4 : 0) + (/^en/i.test(w.culture) ? 2 : 0) + (preferred.some((p) => w.name.includes(p)) ? 1 : 0);
  return [...voices].sort((a, b) => score(b) - score(a))[0];
}

/** "Microsoft Hazel Desktop" → "Hazel". */
export function shortVoiceName(name: string): string {
  return name.replace(/^Microsoft\s+/i, "").replace(/\s+(Desktop|Online.*|\(Natural\).*)$/i, "").trim() || name;
}

const LIST_SCRIPT = `Add-Type -AssemblyName System.Speech
$__s = New-Object System.Speech.Synthesis.SpeechSynthesizer
try {
  $__s.SetOutputToNull()
  $__v = @($__s.GetInstalledVoices() | Where-Object { $_.Enabled } | ForEach-Object { [pscustomobject]@{ name = $_.VoiceInfo.Name; gender = [string]$_.VoiceInfo.Gender; culture = $_.VoiceInfo.Culture.Name } })
  ConvertTo-Json -Compress -InputObject $__v
} finally { $__s.Dispose() }`;

/** One sentence → base64 of raw 24 kHz 16-bit mono PCM. Text and voice name arrive as base64 data. */
export function synthScript(text: string, voiceName: string, rate: number): string {
  const r = Math.max(-10, Math.min(10, Math.round(rate)));
  return `if (-not $global:__jvSynth) {
  Add-Type -AssemblyName System.Speech
  $global:__jvSynth = New-Object System.Speech.Synthesis.SpeechSynthesizer
  $global:__jvSynth.SetOutputToNull()
}
$__s = $global:__jvSynth
$__t = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(text)}'))
$__n = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(voiceName)}'))
if ($__s.Voice.Name -ne $__n) { $__s.SelectVoice($__n) }
$__s.Rate = ${r}
$__m = New-Object System.IO.MemoryStream
$__f = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(${SAMPLE_RATE}, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
try {
  $__s.SetOutputToAudioStream($__m, $__f)
  $__s.Speak($__t)
} finally {
  $__s.SetOutputToNull()
}
[Convert]::ToBase64String($__m.ToArray())`;
}

export class WindowsTts implements FallbackVoice {
  private readonly log: Logger;
  private readonly ps: PsRunner;
  private readonly platformOk: boolean;
  private voices: WindowsVoiceInfo[] | null = null;
  private loading: Promise<WindowsVoiceInfo[]> | null = null;
  private listFailures = 0;
  private broken: string | null = null;
  private warmed = false;
  /** A sentence has been rendered (PowerShell and System.Speech are loaded). */
  private ran = false;
  private readonly cache = new Lru<Float32Array>(CACHE_ENTRIES, (s) => s.byteLength, CACHE_BYTES);
  private readonly inflight = new Map<string, Promise<Float32Array>>();

  constructor(log: Logger, opts: { ps?: PsRunner; platform?: NodeJS.Platform } = {}) {
    this.log = log;
    this.platformOk = (opts.platform ?? process.platform) === "win32";
    this.ps = opts.ps ?? new PsWorker({ idleMs: 3 * 60_000, log });
  }

  sampleRate(): number {
    return SAMPLE_RATE;
  }

  available(): boolean {
    return this.platformOk && !this.broken;
  }

  voiceName(voiceId: string): string | undefined {
    const w = this.voices ? pickWindowsVoice(this.voices, voiceId) : undefined;
    return w ? shortVoiceName(w.name) : undefined;
  }

  warm(): void {
    if (this.warmed || !this.available()) return;
    this.warmed = true;
    void this.loadVoices().catch(() => {});
  }

  private loadVoices(): Promise<WindowsVoiceInfo[]> {
    if (this.voices) return Promise.resolve(this.voices);
    if (!this.available()) return Promise.reject(new Error(this.broken ?? "The Windows voice is only on Windows."));
    this.loading ??= (async () => {
      try {
        const out = (await this.ps.run(LIST_SCRIPT, { timeoutMs: FIRST_TIMEOUT_MS })).trim();
        const list = (JSON.parse(out || "[]") as { name?: unknown; gender?: unknown; culture?: unknown }[])
          .filter((v) => typeof v?.name === "string" && v.name)
          .map((v) => ({
            name: String(v.name),
            gender: /^female$/i.test(String(v.gender)) ? ("female" as const) : /^male$/i.test(String(v.gender)) ? ("male" as const) : ("other" as const),
            culture: typeof v.culture === "string" ? v.culture : "",
          }));
        if (!list.length) throw new Error("Windows has no speech voices installed.");
        this.voices = list;
        this.log.info("windows voice: voices", { voices: list.map((v) => `${v.name} (${v.culture}, ${v.gender})`) });
        return list;
      } catch (e) {
        // Twice in a row (PowerShell or System.Speech missing, no voices): give up on it for this run.
        if (++this.listFailures >= 2) {
          this.broken = `The Windows voice isn't working: ${e instanceof Error ? e.message : String(e)}`;
          this.log.warn("windows voice: unavailable", { err: this.broken });
        }
        throw e;
      } finally {
        this.loading = null;
      }
    })();
    return this.loading;
  }

  dispose(): void {
    this.ps.dispose?.();
  }

  prefetch(text: string, voiceId: string, speed: number): void {
    if (!text.trim() || !this.available()) return;
    void this.render(text, voiceId, speed).catch(() => {});
  }

  async synth(text: string, voiceId: string, speed: number, isCancelled: () => boolean, onPiece?: (samples: Float32Array) => void) {
    if (isCancelled()) return null;
    const t0 = performance.now();
    const p = this.render(text, voiceId, speed);
    // A cancel doesn't wait for Windows; the audio still lands in the cache.
    const samples = await new Promise<Float32Array | undefined>((resolve, reject) => {
      const poll = setInterval(() => isCancelled() && (clearInterval(poll), resolve(undefined)), 25);
      p.then(
        (x) => (clearInterval(poll), resolve(x)),
        (e) => (clearInterval(poll), reject(e)),
      );
    });
    if (!samples || isCancelled()) return null;
    onPiece?.(samples);
    return { samples, sampleRate: SAMPLE_RATE, ms: performance.now() - t0 };
  }

  private async render(text: string, voiceId: string, speed: number): Promise<Float32Array> {
    const voices = await this.loadVoices();
    const w = pickWindowsVoice(voices, voiceId);
    if (!w) throw new Error("Windows has no speech voices installed.");
    const rate = sapiRate(speed);
    const k = `${w.name}|${rate}|${text}`;
    const hit = this.cache.get(k);
    if (hit) return hit;
    const running = this.inflight.get(k);
    if (running) return running;
    const first = !this.ran;
    const p = this.ps
      .run(synthScript(text, w.name, rate), { timeoutMs: first ? FIRST_TIMEOUT_MS : TIMEOUT_MS })
      .then((out) => {
        const pcm = pcmFromBase64(out.trim());
        if (!pcm.length) throw new Error("The Windows voice gave no audio.");
        const f = int16ToFloat(pcm);
        this.cache.set(k, f);
        this.ran = true;
        return f;
      })
      .finally(() => this.inflight.delete(k));
    this.inflight.set(k, p);
    return p;
  }
}

/** Raw little-endian 16-bit PCM in base64 → samples (an odd trailing byte is dropped). */
export function pcmFromBase64(s: string): Int16Array {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s)) throw new Error("The Windows voice sent something that isn't audio.");
  const buf = Buffer.from(s, "base64");
  const n = buf.length >> 1;
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) out[i] = buf.readInt16LE(i * 2);
  return out;
}
