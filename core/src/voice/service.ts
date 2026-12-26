/**
 * VoiceService: wake word / PTT → listening (VAD endpointing) → STT → onUtterance, plus TTS output.
 * See types.ts for the contract. All model work is either in the front-end worker (VAD/KWS) or on
 * the libuv threadpool (STT decodeAsync); the voice is a web request (google.ts). Nothing here blocks the event loop.
 */
import fs from "node:fs";
import path from "node:path";
import { wakeWordName, type VoiceState } from "@jarvis/protocol";
import type { CallEngines, CreateVoiceService, SpeechEngine, SpeechOptions, SpeechStream, VoiceDeps, VoiceInfo, VoiceModelStatus, VoiceNotice, VoiceService } from "./types.ts";
import { ModelManager, MODEL_SPECS, findModelFile, modelDir, modelsRoot } from "./models.ts";
import { FrontEnd, type FrontEndEvent, type KeywordParams } from "./frontend.ts";
import { SttEngine } from "./engines.ts";
import type { GoogleVoiceStatus } from "@jarvis/protocol";
import { DEFAULT_VOICE, resolveVoice, GoogleTts, GoogleVoiceError, callSentence, voiceRoster, type AllowanceWarning } from "./google.ts";
import { WindowsTts, type FallbackVoice } from "./windows.ts";
import { ThinkingStatus } from "./thinking.ts";
import { SpeechImpl, type SpeechHost, type SpeechStage } from "./speech.ts";
import { FloatBuffer, FloatRing, int16ToBuffer, int16ToFloat, levelFromRms, rms } from "./audio.ts";
import { rmrf } from "./download.ts";
import { isRepeatRequest, prepareChunk, stripWakePhrase } from "./text.ts";
import { EARCON_RATE, earcon, type EarconKind } from "./earcons.ts";
import { loadSherpa } from "./sherpa.ts";
import { SpmEncoder } from "./spm.ts";
import { DEFAULT_WAKE_NAME, nameInTranscript, wakeKeywords } from "./wake.ts";
import { LEVEL_HISTORY, alwaysOnVerdict, speechLevelDb, tooQuiet } from "./alwayson.ts";
import { inQuietHours } from "../settings.ts";
import { AdaptiveActivity, interrupts, LIVE_TUNING, LiveTranscript, planTranscript, VoiceLatency, type VoiceTuning } from "./realtime.ts";
import { EchoCanceller, isEchoOf } from "./aec.ts";
import { SpeakerProfile } from "./speaker.ts";
import { ConversationRhythm, PlaybackDucker, VoiceStats } from "./conversation.ts";
import type { AudioOut } from "./types.ts";

/** Google failures a phone call retries once (the rest, like a refused key, won't get better in a second). */
const RETRY_ON_CALL = new Set(["timeout", "network", "busy"]);
const SR = 16000;
const LEVEL_INTERVAL_MS = 66; // ~15 Hz
const WAKE_PREROLL_S = 2.0; // audio before the wake event kept for STT (wake phrase is stripped)
const PTT_PREROLL_S = 0.3;
const FOLLOWUP_PREROLL_S = 0.3;
const NO_SPEECH_TIMEOUT_MS = 6000;
/** The open listening window after a reply that didn't ask anything (Settings.voice.followUp). */
const OPEN_WINDOW_MS = 5000;
/** A command whose transcript stops mid-thought ("turn on the…") is given this much longer before it's taken. */
const MID_THOUGHT_GRACE_MS = 1000;
const MAX_UTTERANCE_MS = 20000;
const MAX_PTT_MS = 45000;
const PTT_TAIL_MS = 200;
const SPEAKING_WAKE_GRACE_MS = 300;
const THINKING_WATCHDOG_MS = 180000;
/** What Argus said in the last this-many ms counts when checking a transcript for its own voice. */
const ECHO_WINDOW_MS = 10_000;
/** Second-stage wake check: audio (ending at the wake event) given to the recogniser. */
const WAKE_VERIFY_S = 2.0;
/** Time spent checking the wake word kept as pre-roll, at most (with the 2 s wake pre-roll this must fit in `ring`). */
const MAX_EXTRA_PREROLL_S = 3.5;
/** How long a voice that just failed is passed over for the fallback, by why it failed. */
const HOLD_MS: Partial<Record<FailCause, number>> = { network: 30_000, timeout: 30_000, busy: 30_000, "main-pc": 30_000, refused: 300_000, "api-off": 300_000 };
/** The same notice about the voice is given at most this often. */
const NOTICE_EVERY_MS = 30 * 60_000;
/** The wake word worker counts as having run well (its restart backoff starts over) after this long. */
const FRONTEND_STABLE_MS = 120_000;

/** Why a sentence couldn't be spoken with the Google voice or the main PC's. */
type FailCause = "no-key" | "cap" | "refused" | "api-off" | "network" | "timeout" | "busy" | "bad-request" | "bad-audio" | "main-pc" | "other";

/** Wait before starting the wake word worker again after its n-th crash in a row: 1 s, 2 s, 4 s … 1 min, then 5 min. */
export function frontEndRestartDelay(n: number): number {
  return n > 7 ? 300_000 : Math.min(60_000, 1000 * 2 ** Math.max(0, n - 1));
}

/** Re-check quiet hours this often (also on every settings change). */
const QUIET_CHECK_MS = 30_000;

// Always-on listening (1.14, alwayson.ts).
/** Audio before the VAD said "speech" kept for STT (it needs about 0.25 s of speech to say so). */
const ALWAYS_PREROLL_S = 0.6;
/** Shorter than this from the VAD's start to its end (its 0.4 s hangover included) is a cough or a bump, not words. */
const ALWAYS_MIN_SPAN_MS = 550;
/** Speech this soon after Argus stopped speaking, or after a tone, is the room's echo of it: ignored. */
const ALWAYS_ECHO_TAIL_MS = 600;
/** A reply held for an always-on capture waits at most this long; then what's been heard so far is judged. */
const ALWAYS_HOLD_MS = 4000;
/** Within this long of Argus speaking or being spoken to, a conversation is going on (more is taken). */
const ALWAYS_RECENT_MS = 10_000;
/** …and only within this long of the last utterance clearly meant for Argus (not one taken as "the conversation"). */
const ALWAYS_CHAIN_MS = 60_000;
/** What was said to and by Argus this recently is the topic an utterance may continue. */
const ALWAYS_TOPIC_MS = 3 * 60_000;
/** The auto-off check (Settings.voice.alwaysOnOffMinutes). */
const ALWAYS_CHECK_MS = 15_000;

type Reason = "wake" | "ptt" | "followup" | "always";

/** Near-end speech being checked while a reply is generated or playing. */
interface Overlap {
  latency: VoiceLatency;
  since: number;
  next: number;
  busy: boolean;
  ended: boolean;
  voiced: boolean;
  tries: number;
  stream: SpeechImpl | null;
}

interface Capture {
  reason: Reason;
  buf: FloatBuffer;
  startedAt: number; // wall ms
  lastSpeechAt: number; // wall ms of last VAD speech activity (0 = none yet)
  speechNow: boolean;
  speechSeen: boolean; // speech that counts toward the command
  pttHeld: boolean;
  noSpeechDeadline: number; // wall ms
  maxDeadline: number;
  finalizing: boolean;
  /** Times the endpoint was put off because the words so far stopped mid-thought. */
  graced: number;
  /** The open window after a reply that wasn't a question. */
  open: boolean;
  wakeOnlyChecks: number;
  lastPartialAt: number;
  partialBusy: boolean;
  preparing?: AbortController;
  transcript: LiveTranscript;
  latency: VoiceLatency;
  /** True only during an automatic endpoint. Manual release and the hard limit are irrevocable. */
  tentative: boolean;
  revision: number;
  speechStart: number;
  voicedMs: number;
  longestPause: number;
  predicted: boolean;
  pttPress: number;
  interrupted: boolean;
}

export const createVoiceService: CreateVoiceService = (deps: VoiceDeps): VoiceService => new VoiceServiceImpl(deps);

class VoiceServiceImpl implements VoiceService, SpeechHost {
  readonly log;
  readonly audioOut;
  /** The Google voice on this PC. Speech goes through `tts`, which is this or the main PC's voice. */
  private readonly google: GoogleTts;
  private readonly deps: VoiceDeps;
  private readonly tuning: VoiceTuning;
  private nextCapture = 0;
  private stats = new VoiceStats();
  private rhythm = new ConversationRhythm();
  private ducker = new PlaybackDucker();
  private attenuated: SpeechImpl | null = null;
  private restoreGain?: NodeJS.Timeout;
  private readonly profile: SpeakerProfile;
  private enrollment: { audio: FloatBuffer; finish: (error?: string) => void } | null = null;
  private tail: { text: string; voice: string; speed: number } | null = null;
  private forgetTail?: NodeJS.Timeout;
  private pendingResume: SpeechStream | null = null;
  private readonly clocks = new WeakMap<SpeechImpl, VoiceLatency>();
  private activity = new AdaptiveActivity();
  private echoEnabled = false;
  private ambientEnd?: NodeJS.Timeout;
  private readonly stt: SttEngine;
  private readonly models: ModelManager;
  private frontEnd: FrontEnd | null = null;
  // Holds the wake pre-roll plus the time spent verifying the wake word.
  // 6 s: a wake word heard while the recogniser was still loading (up to ~2.5 s) keeps the words said meanwhile.
  private readonly ring = new FloatRing(SR * 6);
  private cur: VoiceState = "off";
  private capture: Capture | null = null;
  private sttGen = 0;
  private thinking = false;
  private readonly status: ThinkingStatus;
  private thinkingSince = 0;
  private afterSpeech: { timeoutMs: number; open?: boolean } | null = null;
  /** Replies waiting to play until the user has finished saying something new (the wake word while thinking). */
  private heldForCapture: (() => void)[] = [];
  private earconNo = 0;
  private workingCued = 0;
  private readonly streams = new Set<SpeechImpl>();
  private playing: SpeechImpl | null = null;
  private playQueue: { s: SpeechImpl; go: () => void }[] = [];
  private speakingSince = 0;
  private lastLevelAt = 0;
  private ticker: NodeJS.Timeout | null = null;
  private unsubPlayed: (() => void) | null = null;
  private readonly playedWaiters = new Map<string, () => void>();
  private disposed = false;
  private loadingPromise: Promise<void> | null = null;
  private vadSpeech = false;
  private micDevice = "";
  private quietTimer: NodeJS.Timeout | null = null;
  private quietNow = false;
  private verifying: object | null = null;
  private spm: { dir: string; enc: SpmEncoder | null } | null = null;
  /** The offline voice for this PC's speakers (the Windows voice), or null. */
  private readonly fallback: FallbackVoice | null;
  /** A voice that failed is passed over until then (on this PC's speakers the fallback speaks instead). */
  private readonly holds = new Map<SpeechEngine, { until: number; cause: FailCause; why: string }>();
  /** Why the fallback is speaking, while it is (cleared when the real voice speaks again). */
  private fallbackWhy: string | null = null;
  private readonly noticedAt = new Map<string, number>();
  /** What was last spoken on this PC's speakers, for "say that again". */
  private lastSpoken: { chunks: string[]; voice: string; speed: number } | null = null;
  private feFailures = 0;
  private feStartedAt = 0;
  private feTimer: NodeJS.Timeout | null = null;
  /** Removes Argus's own voice from the mic (voice.echoCancel). */
  aec = new EchoCanceller();
  /** Sentences Argus finished saying on this PC's speakers, for the transcript echo check. */
  private recentSaid: { text: string; at: number }[] = [];
  private overlap: Overlap | null = null;
  /** Room speech being collected for a listener (fact-check), while one is set. */
  private ambient: { onHeard: (text: string, seconds: number) => void; buf: FloatBuffer | null } | null = null;
  /** Always-on listening, while it's on: since when, and when the user last said something Argus took. */
  private always: { since: number; lastHeard: number } | null = null;
  private alwaysTimer: NodeJS.Timeout | null = null;
  /** Keep the recogniser loaded while always-on listening / room listening is on. */
  private alwaysHold: (() => void) | null = null;
  private ambientHold: (() => void) | null = null;
  /** How loud the user's own utterances are (dBFS), for telling them from a TV across the room. */
  private readonly userLevels: number[] = [];
  /** Wall ms Argus last finished speaking on these speakers, last played a tone, last took an utterance. */
  private lastSpokeAt = 0;
  private lastEarconAt = 0;
  private lastTakenAt = 0;
  /** Wall ms of the last utterance clearly meant for Argus (the wake word, push-to-talk, a question, the name…). */
  private lastStrongAt = 0;
  /** What was said to and by Argus lately (always-on: "continuing the topic"). */
  private topic: { text: string; at: number }[] = [];

  constructor(deps: VoiceDeps) {
    this.deps = deps;
    this.profile = new SpeakerProfile(deps.dataDir);
    this.tuning = deps.tuning ?? LIVE_TUNING;
    this.echoEnabled = this.echoCancelOn();
    this.log = deps.log.child ? deps.log.child("voice") : deps.log;
    this.audioOut = this.tapAudioOut(deps.audioOut);
    this.status = new ThinkingStatus(this.audioOut, this.log, deps.fallback);
    this.models = new ModelManager({ dataDir: deps.dataDir, log: this.log });
    this.stt = new SttEngine(this.log, {
      keep: () => {
        try {
          return !!deps.keepStt?.();
        } catch {
          return false;
        }
      },
    });
    this.google = new GoogleTts(this.log, deps.dataDir);
    this.google.onAllowance = (w) => this.allowanceNotice(w);
    this.fallback = deps.fallback === undefined ? new WindowsTts(this.log.child ? this.log.child("windows-voice") : this.log) : deps.fallback;
  }

  /** Everything played on this PC's speakers also goes to the echo canceller as its reference. */
  private tapAudioOut(raw: AudioOut): AudioOut {
    let rate = 24000;
    return {
      connected: () => raw.connected(),
      duck: raw.duck ? (id, on) => {
        raw.duck!(id, on);
        this.aec.ref.duck(on, performance.now());
      } : undefined,
      begin: (id, sampleRate) => {
        this.status.beforeBegin(id);
        rate = sampleRate;
        this.aec.playBegin(sampleRate);
        raw.begin(id, sampleRate);
      },
      write: (id, pcm) => {
        if (this.echoCancelOn()) {
          try {
            const n = pcm.byteLength >> 1;
            const s16 = pcm.byteOffset % 2 === 0 ? new Int16Array(pcm.buffer, pcm.byteOffset, n) : new Int16Array(new Uint8Array(pcm.subarray(0, n * 2)).buffer);
            this.aec.playWrite(s16, rate, performance.now());
          } catch (e) {
            this.log.debug("voice: echo reference write failed", { err: e });
          }
        }
        raw.write(id, pcm);
      },
      end: (id) => raw.end(id),
      stop: () => {
        this.aec.playStop(performance.now());
        raw.stop();
      },
      onPlayed: (cb) => raw.onPlayed(cb),
    };
  }

  private echoCancelOn(): boolean {
    try {
      return this.settings().voice?.echoCancel === true;
    } catch {
      return false;
    }
  }

  private talkOverOn(): boolean {
    try {
      return this.settings().voice?.talkOver === true && this.echoCancelOn();
    } catch {
      return false;
    }
  }

  /** What Argus said on these speakers from a little before `since` (wall ms), and what it is saying now. */
  private saidSince(since: number): string[] {
    const from = Math.min(since, Date.now()) - ECHO_WINDOW_MS;
    this.recentSaid = this.recentSaid.filter((x) => x.at >= Date.now() - 60_000);
    const out = this.recentSaid.filter((x) => x.at >= from).map((x) => x.text);
    const p = this.playing;
    if (p) {
      const pos = p.positionMs();
      for (const t of p.timeline) if (t.startMs <= pos + 200) out.push(t.text);
    }
    return out;
  }

  /** The transcript is Argus's own voice coming back through the mic (what the canceller left). */
  private ownEcho(text: string, since: number): boolean {
    if (this.status.echo(text, since)) return true;
    const said = this.saidSince(since);
    return said.length > 0 && isEchoOf(text, said);
  }

  private cacheDir(): string {
    return path.join(this.deps.dataDir, "voice", "cache");
  }

  private settings() {
    return this.deps.settings();
  }

  private enabled(): boolean {
    try {
      return this.settings().voice?.enabled !== false;
    } catch {
      return true;
    }
  }

  // ───────────────────────────── lifecycle ─────────────────────────────

  async init(): Promise<void> {
    if (this.disposed) return;
    try {
      this.unsubPlayed = this.audioOut.onPlayed((id) => {
        const w = this.playedWaiters.get(id);
        if (w) {
          if (this.playing?.id === id) this.clocks.get(this.playing)?.mark("played");
          this.playedWaiters.delete(id);
          w();
        }
      });
    } catch (e) {
      this.log.error("voice: audioOut.onPlayed failed", { err: e });
    }
    await this.loadModels();
    void this.removeOldVoice();
    this.quietNow = this.quietHours();
    this.quietTimer = setInterval(() => this.checkQuietHours(), QUIET_CHECK_MS);
    this.quietTimer.unref?.();
    this.updateState();
  }

  /** Load every installed-but-not-loaded model. Never throws. */
  private loadModels(): Promise<void> {
    if (this.loadingPromise) return this.loadingPromise;
    this.loadingPromise = (async () => {
      this.models.refresh();
      try {
        loadSherpa();
      } catch (e) {
        this.log.error("voice: sherpa-onnx-node failed to load; voice disabled", { err: e });
        return;
      }
      const dd = this.deps.dataDir;
      const jobs: Promise<unknown>[] = [];
      // Front-end (VAD + KWS) worker.
      const vadOk = this.models.isReady("vad");
      const kwsOk = this.models.isReady("kws");
      const needFe = (vadOk && !this.frontEnd?.vadReady) || (kwsOk && !this.frontEnd?.kwsReady);
      if (needFe && (vadOk || kwsOk)) {
        jobs.push(this.startFrontEnd(vadOk, kwsOk));
      }
      // The recogniser itself is loaded when it is first needed (SttEngine), not here: ~700 MB otherwise idle all day.
      this.stt.setDir(this.models.isReady("stt") ? modelDir(dd, "stt") : null);
      await Promise.all(jobs);
    })().finally(() => {
      this.loadingPromise = null;
      this.updateState();
    });
    return this.loadingPromise;
  }

  private async startFrontEnd(vadOk: boolean, kwsOk: boolean): Promise<void> {
    const dd = this.deps.dataDir;
    if (this.frontEnd) await this.frontEnd.stop();
    let kws = null;
    if (kwsOk) {
      const re = (p: string) => new RegExp(`^${p}-.*\\.int8\\.onnx$`);
      const prefer = /chunk-16-left-64/;
      const encoder = findModelFile(dd, "kws", re("encoder"), prefer);
      const decoder = findModelFile(dd, "kws", re("decoder"), prefer);
      const joiner = findModelFile(dd, "kws", re("joiner"), prefer);
      const tokens = findModelFile(dd, "kws", /^tokens\.txt$/);
      if (encoder && decoder && joiner && tokens) kws = { encoder, decoder, joiner, tokens };
    }
    const vad = vadOk ? findModelFile(dd, "vad", /^silero_vad\.onnx$/) : null;
    const fe = new FrontEnd({
      log: this.log,
      cacheDir: this.cacheDir(),
      models: { vad, kws },
      keywords: this.keywordParams(),
      onEvent: (e) => this.onFrontEnd(e),
      onExit: (why) => this.frontEndLost(fe, why),
      minSilence: this.tuning.minSilenceMs / 1000,
      minSpeech: this.tuning.minSpeechMs / 1000,
      vadThreshold: 0.5,
    });
    this.frontEnd = fe;
    this.feStartedAt = Date.now();
    try {
      const r = await fe.start();
      if (r.vad || r.kws) this.log.info("voice front-end ready", r);
    } catch (e) {
      this.log.error("voice front-end failed to start", { err: e });
    }
    this.configureFrontEnd();
  }

  /**
   * The wake word / VAD worker stopped on its own. Nothing hears the wake word until a new one runs, so
   * start one again, waiting longer after each crash in a row.
   */
  private frontEndLost(fe: FrontEnd, why: string): void {
    if (this.disposed || this.frontEnd !== fe) return;
    this.feFailures = Date.now() - this.feStartedAt > FRONTEND_STABLE_MS ? 1 : this.feFailures + 1;
    const delayMs = frontEndRestartDelay(this.feFailures);
    this.log.error("voice: the wake word worker stopped; starting it again", { why, attempt: this.feFailures, delayMs });
    this.vadSpeech = false;
    if (this.capture) this.capture.speechNow = false;
    this.updateState();
    if (this.feTimer) return;
    this.feTimer = setTimeout(() => {
      this.feTimer = null;
      if (!this.disposed && this.frontEnd === fe) void this.loadModels();
    }, delayMs);
    this.feTimer.unref?.();
  }

  /** The user may speak soon (back at the PC): load the recogniser ahead, so the first request isn't kept waiting. */
  warmListening(why: string): void {
    if (this.disposed || !this.enabled() || !this.stt.ready()) return;
    void this.stt.prepare(why);
  }

  /** The recogniser is in memory right now (tests, diagnostics). */
  sttResident(): boolean {
    return this.stt.resident();
  }

  ready(): boolean {
    return !!(this.frontEnd?.vadReady && this.frontEnd?.kwsReady && this.stt.ready() && this.canSpeakHere());
  }

  /** No Google key here, and this PC is paired to a main PC that speaks for it. */
  borrowing(): boolean {
    return !this.google.configured() && !!this.deps.borrowed?.available();
  }

  canSpeak(): boolean {
    return this.borrowing() || this.google.usable();
  }

  canSpeakHere(): boolean {
    return this.canSpeak() || !!this.fallback?.available();
  }

  /** The voice a reply would use if it could: the main PC's, the Google voice when it's usable, or none. */
  private primaryTts(): SpeechEngine | null {
    if (this.borrowing()) return this.deps.borrowed!;
    return this.google.usable() ? this.google : null;
  }

  private held(engine: SpeechEngine): boolean {
    return !!this.holdOf(engine);
  }

  /** Why a voice is passed over right now, or null. */
  private holdOf(engine: SpeechEngine): { cause: FailCause; why: string } | null {
    const h = this.holds.get(engine);
    if (h && Date.now() < h.until) return h;
    const g = engine === this.google ? this.google.holdReason() : null;
    if (g) return { cause: g.kind, why: this.causeText(g.kind, g) };
    return engine === this.google && this.google.held() ? { cause: "timeout", why: this.causeText("timeout", null) } : null;
  }

  /** The fallback for a stream, when it plays on this PC's speakers (never for a phone, another PC or a call). */
  private fallbackFor(s: SpeechImpl): FallbackVoice | null {
    return s.desktop && this.fallback?.available() ? this.fallback : null;
  }

  pickTts(s: SpeechImpl): SpeechEngine | null {
    if (this.disposed) return null;
    const primary = this.primaryTts();
    if (primary && !this.held(primary)) return primary;
    const fb = this.fallbackFor(s);
    if (fb) {
      if (!primary) {
        const cause: FailCause = this.google.configured() ? "cap" : "no-key";
        this.usingFallback(cause, cause === "cap" ? (this.google.status().error ?? "This month's Google voice allowance is used up.") : "No Google voice key is set.");
      } else {
        const h = this.holdOf(primary);
        if (h) this.usingFallback(h.cause, h.why);
      }
      return fb;
    }
    // Held, and nothing to stand in: try it anyway (it fails at once while it's held).
    return primary;
  }

  synthFailed(s: SpeechImpl, engine: SpeechEngine, err: unknown): SpeechEngine | null {
    if (engine === this.fallback) {
      this.notice("windows-failed", { title: "Argus couldn't speak", body: "The Windows voice didn't work either, so this reply is text only.", level: "error", quiet: false, to: "pc" });
      return null;
    }
    const cause = this.causeOf(engine, err);
    const hold = HOLD_MS[cause];
    const why = this.causeText(cause, err);
    if (hold) this.holds.set(engine, { until: Date.now() + hold, cause, why });
    const fb = this.fallbackFor(s);
    if (fb) this.usingFallback(cause, why);
    else if (cause !== "bad-request" && cause !== "bad-audio") this.notice(`fail:${cause}`, { title: "Argus couldn't speak", body: why, level: "warning", quiet: false, to: "pc" });
    return fb;
  }

  synthOk(_s: SpeechImpl, engine: SpeechEngine): void {
    if (engine === this.fallback) return;
    this.holds.delete(engine);
    if (this.fallbackWhy) this.log.info("voice: the real voice is speaking again");
    this.fallbackWhy = null;
  }

  private causeOf(engine: SpeechEngine, err: unknown): FailCause {
    if (engine !== this.google) return "main-pc";
    return err instanceof GoogleVoiceError ? err.kind : "other";
  }

  private causeText(cause: FailCause, err: unknown): string {
    switch (cause) {
      case "no-key":
        return "No Google voice key is set.";
      case "refused":
        // Google's own words are in core.log ("tts synth failed").
        return "Google refused the voice key. Check it in Settings → Voice.";
      case "api-off":
        return "The Text-to-Speech API is turned off in the key's Google Cloud project.";
      case "network":
        return "Google's voice can't be reached. Check this PC's internet connection.";
      case "timeout":
        return "Google's voice stopped answering.";
      case "busy":
        return "Google's voice is busy right now.";
      case "main-pc":
        // The paired-PC link's own words ("Can't reach <PC> right now."), written for the user.
        return err instanceof Error ? err.message : String(err);
      default:
        return "Google's voice had a problem with that sentence.";
    }
  }

  /** The Windows voice speaks in place of the real one: say so, once, and show it in Settings. */
  private usingFallback(cause: FailCause, why: string): void {
    if (!this.fallbackWhy) this.log.warn("voice: speaking with the Windows voice", { cause, why });
    this.fallbackWhy = why;
    if (cause === "bad-request" || cause === "bad-audio") return;
    const back =
      cause === "no-key"
        ? "Add a Google key in Settings → Voice for Argus's own voice."
        : cause === "cap"
          ? "The Google voice is back when the month's free characters start again."
          : cause === "main-pc"
            ? "Argus goes back to the main PC's voice by itself."
            : "Argus goes back to the Google voice by itself.";
    this.notice(`fallback:${cause}`, { title: "Speaking with the Windows voice", body: `${why} ${back}`, level: "warning", quiet: false, to: "pc" });
  }

  private notice(key: string, n: VoiceNotice): void {
    const now = Date.now();
    const at = this.noticedAt.get(key);
    if (at !== undefined && now - at < NOTICE_EVERY_MS) return;
    this.noticedAt.set(key, now);
    try {
      this.deps.notify?.(n);
    } catch (e) {
      this.log.error("voice: notify failed", { err: e });
    }
  }

  private allowanceNotice(w: AllowanceWarning): void {
    const fmt = (n: number) => n.toLocaleString("en-US");
    this.notice(`allowance:${w.pct}`, {
      title: `Google voice: ${w.pct}% of this month's characters used`,
      body: `${fmt(w.chars)} of ${fmt(w.cap)} characters. At ${fmt(w.cap)} Argus stops using the Google voice${this.fallback?.available() ? " and speaks with the Windows voice" : ""}, so you're never charged. It resets on ${w.resets}.`,
      level: w.pct >= 95 ? "warning" : "info",
      quiet: this.quietHours(),
    });
  }

  googleStatus(): GoogleVoiceStatus {
    const st: GoogleVoiceStatus = this.google.status();
    const primary = this.primaryTts();
    const name = (e: SpeechEngine) => (e === this.google ? ("google" as const) : ("main-pc" as const));
    if (primary && !this.held(primary) && !this.fallbackWhy) return { ...st, speaking: name(primary) };
    if (this.fallback?.available()) {
      this.fallback.warm();
      const voice = this.fallback.voiceName(this.defaultVoice());
      const why = this.fallbackWhy ?? (primary ? "The voice just failed." : this.google.configured() ? (st.error ?? "This month's Google voice allowance is used up.") : "No Google voice key is set.");
      return { ...st, speaking: "windows", ...(voice ? { windowsVoice: voice } : {}), fallbackReason: why };
    }
    return { ...st, speaking: primary ? name(primary) : "none" };
  }

  async setGoogleKey(key: string): Promise<GoogleVoiceStatus> {
    const k = key.trim();
    if (k) {
      const n = await this.google.checkKey(k);
      if (!n) throw new Error("That key works, but Google lists no Chirp 3: HD voices for it.");
    }
    this.google.setKey(k);
    this.holds.delete(this.google);
    this.fallbackWhy = null;
    this.log.info(k ? "voice: Google key saved" : "voice: Google key removed");
    this.updateState();
    return this.google.status();
  }

  /**
   * Breeze (1.7) and Kokoro (before it) were downloaded into models/tts, with reference clips in
   * voice/breeze: up to 15 GB that nothing uses any more. Never throws.
   */
  private async removeOldVoice(): Promise<void> {
    const root = modelsRoot(this.deps.dataDir);
    for (const d of [path.join(root, "tts"), path.join(root, "tts.old"), path.join(this.deps.dataDir, "voice", "breeze")]) {
      if (!fs.existsSync(d)) continue;
      try {
        await rmrf(d);
        this.log.info("voice: removed the old local voice", { dir: d });
      } catch (e) {
        this.log.warn("voice: couldn't remove the old local voice", { dir: d, err: e instanceof Error ? e.message : String(e) });
      }
    }
  }

  state(): VoiceState {
    return this.cur;
  }

  modelsStatus(): VoiceModelStatus[] {
    const list = this.models.status();
    // The voice isn't a download: it shows as ready once there's a Google key (or as the main PC's).
    if (this.borrowing()) list.push({ id: "tts", label: "Voice", state: "missing", borrowed: true });
    else if (this.google.configured()) list.push({ id: "tts", label: "Google voice (Chirp 3: HD)", state: "ready" });
    return list;
  }

  async installModels(onProgress: (s: VoiceModelStatus[]) => void): Promise<void> {
    let err: unknown = null;
    try {
      await this.models.installMissing((s) => onProgress([...s, ...this.modelsStatus().filter((m) => m.id === "tts")]));
    } catch (e) {
      err = e;
    }
    if (!this.disposed) await this.loadModels();
    if (err) throw err;
  }

  diagnostics(reset = false) {
    if (reset) this.stats.reset();
    return this.stats.report(this.profile.status().enrolled, this.rhythm.partialMs(this.tuning), this.rhythm.pauseMs());
  }

  async speaker(action: "enroll" | "forget" | "cancel"): Promise<{ enrolled: boolean }> {
    if (action === "cancel" || action === "forget") {
      this.enrollment?.finish("Voice setup cancelled.");
      if (action === "forget") {
        this.profile.forget();
        this.rhythm = new ConversationRhythm();
      }
      return this.profile.status();
    }
    if (action !== "enroll" || this.disposed || !this.enabled() || this.cur !== "idle" || this.enrollment || this.ambient || this.verifying || this.pendingDesktop())
      throw new Error("Turn on Voice and wait for Argus to be idle before learning your voice.");
    // Divert only the next six seconds. No pre-roll, transcript, wake activation or disk audio.
    this.frontEnd?.reset?.();
    this.vadSpeech = false;
    this.ring.clear();
    const audio = new FloatBuffer(SR * 6);
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: string) => {
        clearTimeout(timer);
        this.enrollment = null;
        this.frontEnd?.reset?.();
        this.aec = new EchoCanceller();
        try {
          if (error) throw new Error(error);
          this.profile.enroll(audio.view());
          this.rhythm = new ConversationRhythm();
          resolve();
        } catch (e) { reject(e); }
        finally { audio.view().fill(0); }
      };
      const timer = setTimeout(() => finish("No microphone signal. Check the selected microphone and try again."), 8500);
      this.enrollment = { audio, finish };
    });
    return this.profile.status();
  }

  private setDucked(stream: SpeechImpl | null): void {
    if (stream === this.attenuated || !this.audioOut.duck) return;
    const old = this.attenuated;
    clearTimeout(this.restoreGain);
    this.attenuated = stream;
    if (old) {
      this.audioOut.duck(old.id, false);
      this.clocks.get(old)?.mark("restored");
    }
    if (stream) {
      this.stats.totals.ducks++;
      this.audioOut.duck(stream.id, true);
      this.clocks.get(stream)?.mark("duck");
      // Mic packets can stall without the socket closing. Restore the AEC reference too.
      this.restoreGain = setTimeout(() => {
        if (this.attenuated === stream) this.setDucked(null);
      }, 650);
      this.restoreGain.unref?.();
    }
  }

  private clearTail(): void {
    clearTimeout(this.forgetTail);
    this.tail = null;
  }

  resumeReply(): boolean {
    if (!this.tail || this.pendingResume || this.disposed || !this.enabled() || !this.canSpeakHere() || !this.audioOut.connected()) return false;
    const { text, speed, voice } = this.tail;
    this.thinking = false;
    const stream = this.createSpeech({ target: "desktop", voice, speed, resumable: true });
    this.pendingResume = stream;
    stream.push(text);
    void stream.end().finally(() => {
      if (this.pendingResume === stream) this.pendingResume = null;
      if (!this.capture && !this.thinking && !this.pendingDesktop()) this.endTurn({ open: stream.hasBegun() && !stream.isCancelled() && this.settings().voice.followUp !== false });
    });
    return true;
  }

  audioDisconnected(direction: "in" | "out"): void {
    if (this.disposed) return;
    this.status.stop();
    this.capture?.preparing?.abort();
    this.stats.totals.disconnected++;
    this.verifying = null;
    this.clearTail();
    this.enrollment?.finish("Microphone or speakers disconnected.");
    this.setDucked(null);
    this.ducker = new PlaybackDucker();
    this.overlap = null;
    this.aec = new EchoCanceller();
    if (direction === "out") {
      // The new socket must not receive a tail of the old stream, even if synthesis is still running.
      this.afterSpeech = null;
      this.cancelAllSpeech();
      return;
    }
    // Joining a fragment to the next microphone's audio could change a command.
    this.sttGen++;
    this.vadSpeech = false;
    this.ring.clear();
    this.activity = new AdaptiveActivity();
    this.frontEnd?.reset?.();
    if (this.ambient) this.ambient.buf = null;
    this.endCapture("microphone disconnected");
  }

  micInfo(device: string): void {
    if (device !== this.micDevice) {
      this.enrollment?.finish("The microphone changed. Start setup again.");
      this.micDevice = device;
      this.log.info("voice: mic", { device });
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.clearTail();
    this.setDucked(null);
    this.enrollment?.finish("Voice service closed.");
    this.overlap = null;
    this.afterSpeech = null;
    clearTimeout(this.ambientEnd);
    if (this.feTimer) clearTimeout(this.feTimer);
    this.feTimer = null;
    this.cancelAllSpeech();
    this.capture?.preparing?.abort();
    this.capture = null;
    this.ambient = null;
    this.always = null;
    if (this.alwaysTimer) clearInterval(this.alwaysTimer);
    this.alwaysTimer = null;
    this.stopTicker();
    if (this.quietTimer) clearInterval(this.quietTimer);
    this.quietTimer = null;
    try {
      this.unsubPlayed?.();
    } catch {}
    for (const w of this.playedWaiters.values()) w();
    this.playedWaiters.clear();
    await this.frontEnd?.stop();
    this.frontEnd = null;
    this.alwaysHold?.();
    this.alwaysHold = null;
    this.ambientHold?.();
    this.ambientHold = null;
    this.stt.unload("voice stopped");
    this.status.dispose();
    try {
      this.fallback?.dispose?.();
    } catch {}
    this.cur = "off";
  }

  // ───────────────────────────── settings ─────────────────────────────

  /** The assistant's name: the wake word follows it (Argus when the name has no English letters). */
  wakeName(): string {
    try {
      return wakeWordName(this.settings().persona?.name ?? "") || DEFAULT_WAKE_NAME;
    } catch {
      return DEFAULT_WAKE_NAME;
    }
  }

  /** The kws model's sentencepiece model (bpe.model), loaded once per model folder. */
  private encoder(): SpmEncoder | null {
    const dir = modelDir(this.deps.dataDir, "kws");
    if (this.spm?.dir === dir) return this.spm.enc;
    let enc: SpmEncoder | null = null;
    const file = findModelFile(this.deps.dataDir, "kws", /^bpe\.model$/);
    if (file) {
      try {
        enc = SpmEncoder.fromFile(file);
      } catch (e) {
        this.log.warn("voice: cannot read the wake word model's bpe.model; using Hey Argus", { err: e });
      }
    }
    // Only a loaded encoder is cached: before the wake model is installed, look again next time.
    this.spm = enc ? { dir, enc } : null;
    return enc;
  }

  private verifyOn(): boolean {
    try {
      return this.settings().voice?.wakeVerify !== false;
    } catch {
      return true;
    }
  }

  private keywordParams(): KeywordParams {
    let s = 0.5;
    try {
      const v = this.settings().voice?.wakeSensitivity;
      if (typeof v === "number" && Number.isFinite(v)) s = v;
    } catch {}
    const name = this.wakeName();
    const kw = wakeKeywords(this.encoder(), name);
    if (!kw.ok) this.log.warn("voice: wake word could not be built from the name; listening for Hey Argus", { name });
    return { sensitivity: s, bareName: false, phrase: kw.phrase, bare: kw.bare, verify: this.verifyOn() && this.models.isReady("stt") };
  }

  private quietHours(): boolean {
    try {
      return inQuietHours(this.settings());
    } catch {
      return false;
    }
  }

  /** Wake word on/off follows quiet hours; push-to-talk is unaffected. */
  private checkQuietHours(): void {
    if (this.disposed) return;
    const q = this.quietHours();
    if (q !== this.quietNow) {
      this.quietNow = q;
      this.log.info(q ? "voice: quiet hours started; wake word paused" : "voice: quiet hours ended; wake word back on");
      // Left on at bedtime, always-on listening would hear the whole night: quiet hours switch it off, without the
      // switch-off tone (they may start at 22:00 with nobody at the PC). Every way in comes here: the clock, a
      // schedule edited to cover now, "Quiet for an hour" (applySettings), a paired PC's mirrored settings.
      if (q) {
        this.status.stop();
        this.setDucked(null);
        this.clearTail();
        this.overlap = null;
        if (this.always) this.setAlwaysOn(false, { why: "quiet hours", quiet: true });
      }
    }
    this.configureFrontEnd();
  }

  private wakeEnabled(): boolean {
    try {
      const v = this.settings().voice;
      return v?.enabled !== false && v?.wakeWord !== false && !this.quietNow;
    } catch {
      return true;
    }
  }

  applySettings(): void {
    if (this.disposed) return;
    // Through the transition, not `quietNow = …`: set here first, the clock's check would never see quiet hours start.
    this.checkQuietHours();
    this.frontEnd?.setKeywords(this.keywordParams());
    if (this.echoEnabled !== this.echoCancelOn()) {
      this.echoEnabled = !this.echoEnabled;
      this.aec = new EchoCanceller();
      this.activity = new AdaptiveActivity();
    }
    if (!this.enabled() || !this.talkOverOn()) {
      this.setDucked(null);
      this.ducker = new PlaybackDucker();
      this.overlap = null;
    }
    if (!this.enabled()) {
      this.clearTail();
      this.pendingResume?.cancel();
      this.capture?.preparing?.abort();
      this.enrollment?.finish("Voice turned off.");
      this.capture = null;
      this.sttGen++;
      this.thinking = false;
      this.afterSpeech = null;
      if (this.always) this.setAlwaysOn(false, { why: "voice off", quiet: true });
      this.stt.unload("voice off");
    }
    this.updateState();
  }

  defaultVoice(): string {
    try {
      return this.settings().persona?.voice || DEFAULT_VOICE;
    } catch {
      return DEFAULT_VOICE;
    }
  }

  defaultSpeed(): number {
    try {
      const r = this.settings().persona?.speechRate;
      return typeof r === "number" && Number.isFinite(r) ? Math.max(0.5, Math.min(2, r)) : 1;
    } catch {
      return 1;
    }
  }

  voices(): VoiceInfo[] {
    return voiceRoster();
  }

  // ───────────────────────────── state ─────────────────────────────

  private speechActive(): boolean {
    for (const s of this.streams) if (s.desktop && s.hasBegun() && s.isActive()) return true;
    return false;
  }

  private derive(): VoiceState {
    if (this.disposed || !this.enabled()) return "off";
    if (!this.stt.ready() && !this.canSpeakHere()) return "off";
    if (this.capture) return this.capture.finalizing ? "transcribing" : "listening";
    if (this.speechActive()) return "speaking";
    if (this.thinking) return "thinking";
    return "idle";
  }

  private updateState(): void {
    if (!this.capture && this.heldForCapture.length) for (const go of this.heldForCapture.splice(0)) go();
    const next = this.derive();
    if (next !== "thinking" || !this.statusAllowed()) this.status.stop();
    if (next !== "thinking" && next !== "speaking") this.overlap = null;
    if (next !== this.cur) {
      const prev = this.cur;
      this.cur = next;
      if (next === "speaking") this.speakingSince = performance.now();
      if (next === "thinking" && prev !== "thinking") this.thinkingSince = Date.now();
      this.emitState(next, next === "listening" || next === "speaking" ? 0 : undefined);
    }
    this.configureFrontEnd();
    const needTicker = next === "listening" || next === "speaking" || next === "thinking" || next === "transcribing";
    if (needTicker) this.startTicker();
    else this.stopTicker();
  }

  private emitState(s: VoiceState, level?: number): void {
    try {
      this.deps.onState(s, level);
    } catch (e) {
      this.log.error("voice: onState handler threw", { err: e });
    }
  }

  private configureFrontEnd(): void {
    const fe = this.frontEnd;
    if (!fe) return;
    const st = this.cur;
    const kwsOn = this.wakeEnabled() && fe.kwsReady && (st === "idle" || st === "thinking" || st === "speaking");
    fe.configure(kwsOn, st === "speaking");
  }

  private startTicker(): void {
    if (this.ticker) return;
    this.ticker = setInterval(() => this.tick(), LEVEL_INTERVAL_MS);
    this.ticker.unref?.();
  }

  private stopTicker(): void {
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
  }

  /** ~15 Hz while active: speaking level meter, capture deadlines, watchdogs. */
  private tick(): void {
    const now = Date.now();
    if (this.cur === "speaking" && this.playing) {
      this.emitState("speaking", this.playing.levelNow());
    }
    if (this.cur === "thinking" && now - this.thinkingSince > THINKING_WATCHDOG_MS) {
      this.log.warn("voice: thinking watchdog → idle");
      this.thinking = false;
      this.updateState();
    }
    if (this.overlap && now >= this.overlap.next) void this.checkTalkOver(this.overlap);
    const c = this.capture;
    if (c && !c.finalizing) {
      if (now > c.maxDeadline) {
        this.log.info("voice: max utterance length reached");
        this.finalize("max");
      } else if (!c.pttHeld && !c.speechSeen && !c.speechNow && now > c.noSpeechDeadline) {
        // Nothing (more) said.
        if (c.buf.length > 0 && c.reason === "wake" && c.wakeOnlyChecks === 0) this.finalize("timeout");
        else this.endCapture("no speech");
      } else if (c.speechNow || c.pttHeld) {
        this.maybePartial(c);
      }
    }
  }

  // ───────────────────────────── audio in ─────────────────────────────

  pushAudio(pcm: Int16Array): void {
    if (this.disposed || !pcm || pcm.length === 0) return;
    if (this.cur === "off") return;
    if (this.enrollment) {
      const e = this.enrollment;
      e.audio.push(int16ToFloat(pcm.subarray(0, SR * 6 - e.audio.length)));
      if (e.audio.length >= SR * 6) e.finish();
      return;
    }
    if (this.echoCancelOn()) {
      pcm = this.aec.process(pcm, performance.now());
      if (!pcm.length) return;
    }
    const f = int16ToFloat(pcm);
    this.activity.push(f, this.vadSpeech, performance.now());
    this.ring.push(f);
    if (this.playing && this.cur === "speaking" && this.tuning.adaptive && this.audioOut.duck && this.canInterrupt()) {
      const now = performance.now();
      const lower = this.ducker.frame(rms(f), f.length / 16, now - this.speakingSince, now);
      if (!lower) this.setDucked(null);
      else if (!this.attenuated && this.activity.recent(now, 40) && !this.aec.playbackDominates()) {
        this.setDucked(this.playing);
        if (this.overlap) this.overlap.next = 0;
      }
    }
    const amb = this.ambient?.buf;
    if (amb) {
      // Not while Argus speaks or takes a command; long speech goes in pieces of about 15 s.
      if (this.cur === "speaking" || this.capture) this.ambient!.buf = null;
      else {
        amb.push(f);
        if (amb.length >= SR * 15) this.flushAmbient();
      }
    }
    const c = this.capture;
    if (c) {
      // Keep buffering while transcribing: if the user resumes speaking we continue the same utterance.
      c.buf.push(f);
      const now = performance.now();
      if (!c.finalizing && now - this.lastLevelAt >= LEVEL_INTERVAL_MS) {
        this.lastLevelAt = now;
        this.emitState("listening", levelFromRms(rms(f)));
      }
    }
    this.frontEnd?.push(pcm);
  }

  private onFrontEnd(e: FrontEndEvent): void {
    if (this.disposed || this.enrollment) return;
    if (e.t === "vad") {
      this.vadSpeech = e.speech;
      this.onVad(e.speech, this.tuning.minSilenceMs);
    } else if (e.t === "wake") {
      this.onWake(e.keyword, e.strict);
    }
  }

  /** An already settled VAD edge needs no additional pause. The worker reports much earlier. */
  private onVad(speech: boolean, silenceMs = 400): void {
    clearTimeout(this.ambientEnd);
    if (this.ambient && !speech && silenceMs < 400) {
      // Fact-check still wants room speech grouped into phrases, not every small pause.
      this.ambientEnd = setTimeout(() => this.ambientVad(false), 400 - silenceMs);
      this.ambientEnd.unref?.();
    } else this.ambientVad(speech);
    const c = this.capture;
    if (!c) {
      if (speech && this.always) this.maybeListenAlways();
      if (speech && !this.capture && this.canInterrupt()) {
        const since = Date.now();
        const latency = this.startClock();
        latency.mark("vad");
        this.overlap = { latency, since, next: since + this.tuning.talkOverMs, busy: false, ended: false, voiced: false, tries: 0, stream: this.playing };
        void this.stt.prepare("talk over");
        if (this.attenuated) void this.checkTalkOver(this.overlap);
      } else if (!speech && this.overlap) {
        // A short "stop" may already be over by the time recognition returns.
        this.overlap.ended = true;
        void this.checkTalkOver(this.overlap);
      }
      return;
    }
    const at = Date.now();
    if (speech) {
      if (c.speechSeen && !c.speechNow && c.lastSpeechAt) {
        const pause = at - c.lastSpeechAt + this.tuning.minSilenceMs - this.tuning.minSpeechMs;
        c.longestPause = Math.max(c.longestPause, pause);
      }
      c.speechStart = at;
    } else if (c.speechNow) c.voicedMs += Math.max(0, at - c.speechStart + this.tuning.minSpeechMs - silenceMs);
    c.speechNow = speech;
    c.lastSpeechAt = at;
    if (speech) {
      c.latency.mark("vad");
      c.revision++;
      c.speechSeen = true;
      if (c.tentative) {
        c.preparing?.abort();
        c.preparing = undefined;
        // Invalidate the *snapshot*, even when another complete phrase fits inside a slow decode.
        this.sttGen++;
        c.latency.resume();
        c.tentative = c.finalizing = false;
        this.updateState();
      }
      return;
    }
    if (c.pttPress || c.finalizing) return;
    // Keep the conservative always-on admission rules. A short VAD release would otherwise split
    // TV speech, and the duration filter includes Silero's old 400 ms hangover.
    if (c.reason === "always" && silenceMs < 400) {
      const rev = c.revision;
      setTimeout(() => {
        if (this.capture !== c || c.revision !== rev || c.speechNow || c.pttHeld) return;
        c.lastSpeechAt = Date.now();
        this.finalize("endpoint");
      }, 400 - silenceMs).unref?.();
      return;
    }
    this.finalize("endpoint", silenceMs < 400 ? this.tuning.settleMs : 0);
  }

  private onWake(keyword: string, strict: boolean): void {
    if (!this.wakeEnabled()) return;
    const st = this.cur;
    if (st === "listening" || st === "transcribing" || st === "off") return;
    if (this.profile.status().enrolled && this.profile.classify(this.ring.last(SR * WAKE_VERIFY_S)) === "mismatch") {
      this.stats.totals.filtered++;
      return;
    }
    const name = this.wakeName();
    if (st === "speaking") {
      const sinceStart = performance.now() - this.speakingSince;
      if (sinceStart < SPEAKING_WAKE_GRACE_MS) return;
      // Echo guard: the assistant saying its own name.
      if (this.playing && this.recentlySaid(this.playing, (t) => nameInTranscript(t, name), 2500)) {
        this.log.info("voice: wake ignored (own speech contains wake word)");
        return;
      }
    }
    if (this.verifyOn() && this.stt.ready()) {
      // The recogniser was dropped after an idle spell (~2 s to load): answer at once and check the name while the
      // user talks, so the tone comes as quickly as when it was loaded. While Argus speaks, wait for the check as
      // before: a false wake must not cut a reply short.
      if (!this.stt.resident() && st !== "speaking" && !this.speechActive()) {
        void this.wakeThenCheck(keyword, strict, name);
        return;
      }
      void this.verifyWake(keyword, strict, name);
      return;
    }
    this.log.info("voice: wake", { keyword, state: st, strict });
    this.activate("wake");
  }

  /**
   * Second stage: transcribe the last ~2 s and accept only if the name is in it. A rejected wake
   * goes back to idle without a sound. The audio spoken while verifying is added to the pre-roll,
   * so "hey argus what's the weather" in one breath still reaches the command intact.
   */
  private async verifyWake(keyword: string, strict: boolean, name: string): Promise<void> {
    if (this.verifying) return;
    const check = {};
    this.verifying = check;
    const origin = this.playing;
    const gen = this.sttGen;
    const t0 = performance.now();
    const audio = this.ring.last(Math.round(WAKE_VERIFY_S * SR));
    let accept = true;
    let text = "";
    let sttMs = 0;
    try {
      const r = await this.stt.transcribe(audio);
      text = r.text;
      sttMs = r.ms;
      accept = nameInTranscript(text, name);
    } catch (e) {
      // Fail open: a broken recogniser should not make the wake word deaf.
      this.log.warn("voice: wake check failed; accepting the wake word", { err: e });
    } finally {
      if (this.verifying === check) this.verifying = null;
      else accept = false;
    }
    if (gen !== this.sttGen || (origin && this.playing && this.playing !== origin)) return;
    const waitMs = Math.round(performance.now() - t0);
    if (!accept) {
      // What was heard stays out of the log file at the usual level: it is whatever was said in the room.
      this.log.info("voice: wake rejected (name not heard)", { keyword, heardChars: text.length, sttMs, waitMs });
      this.log.debug("voice: wake rejected, heard", { heard: text });
      return;
    }
    const st = this.cur;
    if (this.disposed || !this.wakeEnabled() || st === "listening" || st === "transcribing" || st === "off") return;
    this.log.info("voice: wake", { keyword, state: st, strict, verified: true, heardChars: text.length, sttMs, waitMs });
    this.log.debug("voice: wake, heard", { heard: text });
    this.activate("wake", waitMs / 1000);
  }

  /**
   * A wake word heard while the recogniser isn't loaded: listen at once (tone, pre-roll, the load starts), and check
   * the same ~2 s of audio verifyWake would. That check is queued before anything of the capture is transcribed, so
   * a wake without the name ends the capture quietly before its words could reach the chat.
   */
  private async wakeThenCheck(keyword: string, strict: boolean, name: string): Promise<void> {
    const audio = this.ring.last(Math.round(WAKE_VERIFY_S * SR));
    this.log.info("voice: wake", { keyword, state: this.cur, strict, verified: "while listening" });
    this.activate("wake");
    const c = this.capture;
    if (!c || c.reason !== "wake") return;
    const t0 = performance.now();
    let text = "";
    let accept = true;
    try {
      const r = await this.stt.transcribe(audio);
      text = r.text;
      accept = nameInTranscript(text, name);
    } catch (e) {
      // Fail open, as verifyWake does.
      this.log.warn("voice: wake check failed; keeping the wake word", { err: e });
    }
    if (accept) return;
    this.log.info("voice: wake rejected (name not heard), stopped listening", { keyword, heardChars: text.length, waitMs: Math.round(performance.now() - t0) });
    this.log.debug("voice: wake rejected, heard", { heard: text });
    if (this.capture === c) this.endCapture("wake not verified");
  }

  private recentlySaid(s: SpeechImpl, test: (text: string) => boolean, windowMs: number): boolean {
    const pos = s.positionMs();
    return s.timeline.some((t) => t.startMs <= pos + 200 && t.endMs >= pos - windowMs && test(t.text));
  }

  private canInterrupt(): boolean {
    return this.talkOverOn() && this.stt.ready() && !this.disposed && !this.capture && !this.quietNow &&
      (this.cur === "speaking" || this.cur === "thinking");
  }

  private async checkTalkOver(o: Overlap): Promise<void> {
    if (!this.canInterrupt() || this.overlap !== o) return;
    o.voiced ||= this.activity.recent(performance.now(), this.tuning.minSilenceMs + 160);
    if (o.busy) return;
    if (o.stream && this.playing !== o.stream) { this.overlap = null; return; }
    if (!o.voiced) {
      if (o.ended) {
        o.latency.mark("dropped");
        this.overlap = null;
      }
      return;
    }
    if (this.tuning.adaptive && this.playing && !this.attenuated && this.aec.playbackDominates()) {
      // A few frames of residual echo can decode to a plausible short control. Require
      // near-end evidence before interrupting. Keep watching in case the user joins in.
      if (o.ended) {
        o.latency.mark("dropped");
        this.overlap = null;
      } else o.next = Date.now() + 95;
      return;
    }
    o.busy = true;
    o.tries++;
    const ended = o.ended;
    try {
      const seconds = Math.min(4, (Date.now() - o.since) / 1000 + 0.35);
      o.latency.mark("verify");
      const audio = this.ring.last(Math.round(seconds * SR));
      const r = await this.stt.transcribe(audio, () => this.overlap !== o);
      if (this.overlap !== o || !this.canInterrupt() || (o.stream && this.playing !== o.stream)) return;
      const text = r.text.trim();
      // Do not treat a fragment of the current sentence as a short command ("stop", "turn on").
      const words = text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];
      const fragment = words.length <= 2 && this.playing && this.recentlySaid(this.playing, (line) =>
        (" " + (line.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? []).join(" ") + " ").includes(" " + words.join(" ") + " "), 1500);
      // Explicit wake while thinking is still a queued follow-up. Leave it to the keyword spotter.
      if ((this.cur === "thinking" && nameInTranscript(text, this.wakeName())) ||
          !interrupts(text) || fragment || this.ownEcho(text, o.since)) {
        // A prefix can be one word or a backchannel. Recheck as it grows and at release.
        if (ended) {
          o.latency.mark("dropped");
          this.overlap = null;
        }
        return;
      }
      if (this.profile.classify(audio) === "mismatch") {
        o.latency.mark("filtered");
        this.ducker.reject();
        this.setDucked(null);
        this.overlap = null;
        return;
      }
      this.log.info("voice: talked over; listening", { ms: Date.now() - o.since });
      o.latency.mark("verified");
      this.overlap = null;
      const latency = this.playing && this.clocks.get(this.playing);
      latency?.mark("barge");
      this.interruptReply();
      o.latency.mark("flushed");
      try { this.deps.onActivate("wake"); } catch {}
      this.startCapture("followup", NO_SPEECH_TIMEOUT_MS, (Date.now() - o.since) / 1000 + 0.05, false, o.latency);
      const c = this.capture;
      if (!c) return;
      c.speechSeen = true;
      c.interrupted = true;
      if (!c.speechNow) this.finalize("endpoint", this.tuning.settleMs);
    } catch (e) {
      this.log.debug("voice: talk-over check failed", { err: e });
      if (ended && this.overlap === o) this.overlap = null;
    } finally {
      o.busy = false;
      const retry = this.attenuated ? (o.tries >= 3 ? 118 : 55) : (o.tries >= 3 ? 430 : 160);
      o.next = o.ended ? 0 : Date.now() + retry;
    }
  }

  private interruptReply(): void {
    this.overlap = null;
    this.afterSpeech = null;
    this.thinking = false;
    const speech = this.playing;
    this.cancelAllSpeech();
    const tail = speech?.resumeText();
    if (speech) this.clearTail();
    if (tail && speech) {
      this.tail = { text: tail, speed: speech.speed, voice: speech.voice };
      this.forgetTail = setTimeout(() => this.clearTail(), 120_000);
      this.forgetTail.unref?.();
    }
    try {
      this.deps.onBargeIn();
    } catch (e) {
      this.log.error("voice: onBargeIn threw", { err: e });
    }
  }

  listenAmbient(onHeard: (text: string, seconds: number) => void): (() => void) | string {
    if (this.disposed || !this.enabled()) return "Voice is turned off in Settings → Voice.";
    if (!this.stt.ready() || !this.frontEnd?.vadReady) return "Speech recognition isn't installed yet (Settings → Voice).";
    const me = { onHeard, buf: null as FloatBuffer | null };
    this.ambient = me;
    this.ambientHold?.();
    this.ambientHold = this.stt.hold("room listening");
    this.log.info("voice: room listening on");
    return () => {
      if (this.ambient === me) {
        this.ambient = null;
        this.ambientHold?.();
        this.ambientHold = null;
        this.log.info("voice: room listening off");
      }
    };
  }

  /** Room speech for the ambient listener: speech while Argus isn't listening to a command or speaking. */
  private ambientVad(speech: boolean): void {
    const a = this.ambient;
    if (!a) return;
    if (speech) {
      if (!a.buf && this.cur !== "speaking" && !this.capture) {
        a.buf = new FloatBuffer(SR * 16);
        a.buf.push(this.ring.last(Math.round(0.4 * SR)));
      }
      return;
    }
    this.flushAmbient();
  }

  private flushAmbient(): void {
    const a = this.ambient;
    const buf = a?.buf;
    if (!a || !buf) return;
    a.buf = null;
    if (buf.length < SR * 0.6) return;
    const audio = buf.copy();
    const seconds = audio.length / SR;
    this.stt
      .transcribe(audio)
      .then((r) => {
        if (this.ambient === a && r.text.trim()) a.onHeard(r.text.trim(), seconds);
      })
      .catch((e) => this.log.debug("voice: room speech not transcribed", { err: e }));
  }

  // ───────────────────────────── activation / capture ─────────────────────────────

  /** `extraPrerollS`: time spent verifying the wake word, added to the wake pre-roll. */
  private activate(reason: "wake" | "ptt", extraPrerollS = 0): void {
    const st = this.cur;
    const interrupted = st === "speaking" || this.speechActive();
    // Barge-in only while Argus speaks. While it's still thinking the turn goes on: what's said now is a follow-up
    // (core queues it behind the reply, which waits until it's been said); "stop" or "cancel" ends the turn (core).
    if (interrupted) this.interruptReply();
    if (!this.stt.ready()) {
      this.log.warn("voice: speech recognition model not loaded; cannot listen");
      this.updateState();
      return;
    }
    // Loads while the user speaks (~1.5-2 s when it was dropped after being idle); the capture keeps every word.
    void this.stt.prepare(reason);
    try {
      this.deps.onActivate(reason);
    } catch (e) {
      this.log.error("voice: onActivate threw", { err: e });
    }
    this.playEarcon("wake");
    this.startCapture(reason, NO_SPEECH_TIMEOUT_MS, extraPrerollS);
    if (this.capture) this.capture.interrupted = interrupted;
  }

  /** A short tone on this PC's speakers (Settings.voice.earcons), never over speech. */
  private playEarcon(kind: EarconKind): void {
    try {
      if (this.disposed || this.settings().voice?.earcons === false || !this.audioOut.connected()) return;
    } catch {
      return;
    }
    if ((this.playing && this.playing.isActive()) || this.speechActive()) return;
    const id = `earcon_${kind}_${++this.earconNo}`;
    this.lastEarconAt = Date.now();
    try {
      this.audioOut.begin(id, EARCON_RATE);
      this.audioOut.write(id, int16ToBuffer(earcon(kind)));
      this.audioOut.end(id);
    } catch (e) {
      this.log.debug("voice: earcon failed", { err: e });
    }
  }

  workingCue(): void {
    // Once per thinking stint: a turn with several slow tools gets one cue, not one per tool.
    if (this.cur !== "thinking" || this.capture || this.workingCued === this.thinkingSince || this.status.replacesTone) return;
    this.workingCued = this.thinkingSince;
    this.playEarcon("working");
  }

  private startClock(): VoiceLatency {
    return new VoiceLatency(++this.nextCapture, (event) => {
      this.stats.note(event);
      this.log.debug("voice: latency", { ...event });
      this.deps.onLatency?.(event);
    });
  }

  private startCapture(reason: Reason, timeoutMs = NO_SPEECH_TIMEOUT_MS, extraPrerollS = 0, open = false, overlapClock?: VoiceLatency): void {
    if (!this.stt.ready()) {
      this.log.warn("voice: speech recognition model not loaded; cannot listen");
      this.updateState();
      return;
    }
    this.capture?.preparing?.abort();
    this.sttGen++;
    this.overlap = null;
    this.enrollment?.finish("Voice setup interrupted.");
    if (reason === "followup") void this.stt.prepare("followup");
    if (reason !== "always" && !this.primaryTts() && this.fallback?.available()) this.fallback.warm();
    const latency = overlapClock ?? this.startClock();
    const now = Date.now();
    const buf = new FloatBuffer(SR * 8);
    const pre = (reason === "wake" ? WAKE_PREROLL_S : reason === "ptt" ? PTT_PREROLL_S : reason === "always" ? ALWAYS_PREROLL_S : FOLLOWUP_PREROLL_S) + Math.min(MAX_EXTRA_PREROLL_S, Math.max(0, extraPrerollS));
    buf.push(this.ring.last(Math.round(pre * SR)));
    // For wake, the VAD segment in progress is the wake phrase itself: it does not count as the command.
    const speechNow = this.vadSpeech;
    if (speechNow) latency.mark("vad");
    this.capture = {
      latency,
      transcript: new LiveTranscript(),
      revision: 0,
      predicted: false,
      longestPause: 0,
      voicedMs: 0,
      speechStart: now,
      pttPress: reason === "ptt" ? 1 : 0,
      interrupted: false,
      tentative: false,
      reason,
      buf,
      startedAt: now,
      lastSpeechAt: speechNow ? now : 0,
      speechNow,
      speechSeen: reason === "wake" ? false : speechNow,
      pttHeld: reason === "ptt",
      noSpeechDeadline: now + timeoutMs,
      maxDeadline: now + (reason === "ptt" ? MAX_PTT_MS : MAX_UTTERANCE_MS),
      finalizing: false,
      graced: 0,
      open,
      wakeOnlyChecks: 0,
      lastPartialAt: now,
      partialBusy: false,
    };
    this.lastLevelAt = 0;
    this.updateState();
    // Wake fired after the speech segment already ended ("Hey Argus, stop."): the pre-roll may
    // already hold the whole command, so transcribe it right away (empty → keep listening).
    if (reason === "wake" && !speechNow) {
      const c = this.capture;
      setImmediate(() => {
        if (this.capture === c && !c.finalizing && !c.pttPress && !c.speechNow) this.finalize("endpoint");
      });
    }
  }

  private endCapture(why: string): void {
    if (!this.capture) return;
    this.log.debug("voice: capture ended", { why });
    this.capture.preparing?.abort();
    this.capture.latency.mark("dropped");
    this.capture = null;
    this.sttGen++;
    this.updateState();
  }

  private maybePartial(c: Capture): void {
    const now = Date.now();
    // Always-on: the recogniser runs once per utterance, not every second of a TV programme.
    if (c.reason === "always") return;
    if (c.partialBusy || now - c.lastPartialAt < this.rhythm.partialMs(this.tuning) || c.buf.length < 0.32 * SR) return;
    // Skip silence, the release hangover and low-value partials queued behind a cold model load.
    if (!this.stt.resident() || !this.activity.recent(performance.now(), 80)) return;
    // A late partial can queue the final decode behind work we can no longer use.
    if (this.tuning.earlyDecode && !this.activity.rising(performance.now())) return;
    c.partialBusy = true;
    c.lastPartialAt = now;
    const gen = this.sttGen;
    const { samples, offset } = c.transcript.window(c.buf.view());
    c.latency.mark("partialStart");
    this.stt
      .transcribe(samples, () => gen !== this.sttGen || this.capture !== c || c.finalizing)
      .then((r) => {
        if (gen !== this.sttGen || this.capture !== c || c.finalizing) return;
        const t = offset ? r.text.trim() : stripWakePhrase(r.text, c.reason === "wake" ? 6 : 0, this.wakeName());
        this.rhythm.decoded(r.ms);
        const next = c.transcript.accept(t, offset);
        if (next) {
          c.latency.mark("partial");
          // A single distinctive word ("inbox") can already warm the right
          // connection. Don't spend the sole hint on a generic "please".
          const task = c.transcript.plan?.task.kind;
          if (!c.predicted && this.deps.onPredict && task && (task !== "other" || next.split(/\s+/).length >= 3)) {
            c.predicted = true;
            this.deps.onPredict(task);
            c.latency.mark("prewarm");
          }
          if (!this.profile.status().enrolled || c.pttPress) this.safeTranscript(next, false);
        }
      })
      .catch(() => {})
      .finally(() => {
        c.partialBusy = false;
      });
  }

  private safeTranscript(text: string, final: boolean): void {
    try {
      this.deps.onTranscript(text, final);
    } catch (e) {
      this.log.error("voice: onTranscript threw", { err: e });
    }
  }

  /** Cache a possible local readback while listening for a correction. Only the
   * normal, authorized tool result can choose what is actually spoken. A changed
   * target, partial failure or changed voice is an ordinary cache miss. */
  private async prepareLocal(c: Capture, text: string, obsolete: () => boolean): Promise<boolean> {
    const local = this.fallback;
    if (!this.deps.onPrepareReply || !this.tuning.earlyDecode || c.reason === "always" ||
        this.quietNow || this.expectsShortReply() || !this.settings().voice.speakReplies ||
        !local?.prefetch || local.remote || !this.audioOut.connected() ||
        !/^(?:turn|switch)\b.*\b(?:light|lights|lamp)\b/i.test(text) ||
        !/\b(?:on|off)\b/i.test(text) || (!c.pttPress && this.profile.status().enrolled)) return false;
    try {
      if (this.primaryTts() || !local.available()) return false;
      const controller = c.preparing = new AbortController();
      const reply = await this.deps.onPrepareReply(text);
      if (obsolete() || !reply || controller.signal.aborted || !c.tentative || this.quietNow) return false;
      const v = resolveVoice(this.defaultVoice());
      const line = prepareChunk(reply, { british: v.accent === "gb", keepWords: true });
      if (!line) return false;
      local.prefetch(line, v.id, this.defaultSpeed(), controller.signal);
      c.latency.mark("localPrepare");
      return true;
    } catch {
      return false; // Optional hint only. The final turn still plans and runs normally.
    }
  }

  private finalize(why: "endpoint" | "ptt" | "max" | "timeout", settleMs = 0): void {
    const c = this.capture;
    if (!c || c.finalizing) return;
    // Wake mode: an endpoint right after the wake phrase is usually just "Hey Argus" + pause.
    // Transcribe anyway; if nothing remains after stripping the wake phrase, keep listening.
    if (why === "endpoint" && !c.speechSeen && c.reason !== "wake") return;
    const audio = c.buf.copy();
    const audioMs = Math.round((audio.length / SR) * 1000);
    let levelDb: number | null = null;
    if (c.reason === "always") {
      // Before the recogniser runs at all: a blip (a cough, a door) or speech far quieter than the user's own.
      if (why === "endpoint" && c.lastSpeechAt - c.startedAt < ALWAYS_MIN_SPAN_MS) {
        this.endCapture("always-on: too short");
        return;
      }
      levelDb = speechLevelDb(audio);
      if (tooQuiet(levelDb, this.userLevels)) {
        this.log.debug("voice: always-on: too quiet to be for Argus", { levelDb: Math.round(levelDb) });
        this.endCapture("always-on: too quiet");
        return;
      }
    }
    c.finalizing = true;
    c.tentative = why === "endpoint";
    c.latency.mark("endpoint");
    this.updateState();
    const gen = ++this.sttGen;
    const obsolete = () => gen !== this.sttGen || this.capture !== c;
    const started = performance.now();
    // Overlap the final decode with the silence guard. A resumed voice invalidates this snapshot
    // synchronously in onVad. The energy detector covers the gap before Silero confirms the onset.
    const margin = this.activity.marginMs();
    this.stt
      .transcribe(audio, obsolete, () => c.latency.mark("decodeStart"))
      .then(async (r) => {
        if (obsolete()) return;
        c.latency.mark("decoded");
        const text = stripWakePhrase(r.text, c.reason === "wake" ? 6 : 0, this.wakeName());
        const plan = c.transcript.plan?.text === text ? c.transcript.plan : planTranscript(text);
        if (settleMs) {
          // Planning has no place on the critical path. Even a stuck device
          // snapshot can only miss the cache, never postpone a final transcript.
          const guard = (light: boolean) => started + this.rhythm.guard(this.tuning, plan, margin, light, c.interrupted);
          let prepared = false;
          if (plan.correctionMs && !plan.unfinished)
            void this.prepareLocal(c, text, obsolete).then(ok => { prepared = ok; });
          const deadline = guard(false);
          const early = c.preparing ? Math.min(deadline, guard(true)) : deadline;
          const left = early - performance.now();
          if (left > 0) await new Promise<void>((resolve) => setTimeout(resolve, left));
          if (obsolete()) return;
          const remaining = deadline - performance.now();
          if (remaining > 0 && (!prepared || c.preparing?.signal.aborted))
            await new Promise<void>((resolve) => setTimeout(resolve, remaining));
          if (obsolete()) return;
          if (this.activity.rising(performance.now()) || this.activity.recent(performance.now(), 80)) {
            await new Promise<void>((resolve) => setTimeout(resolve, this.tuning.minSpeechMs + 32));
            if (obsolete()) return;
          }
        }
        c.tentative = false;
        this.log.info("voice: transcript", { reason: c.reason, why, sttMs: r.ms, audioMs, chars: text.length });
        if (!this.profile.status().enrolled || c.pttPress) this.log.debug("voice: transcript text", { raw: r.text, text });
        if (!text) {
          if (c.reason === "wake" && why === "endpoint" && c.wakeOnlyChecks < 2 && Date.now() < c.maxDeadline) {
            // Only the wake phrase so far: keep listening for the command.
            c.finalizing = false;
            c.latency.resume();
            c.wakeOnlyChecks++;
            c.speechSeen = c.speechNow;
            c.noSpeechDeadline = Date.now() + NO_SPEECH_TIMEOUT_MS;
            this.updateState();
            return;
          }
          c.latency.mark("empty");
          this.endCapture("empty transcript");
          return;
        }
        // Argus's own voice that the canceller didn't fully remove (speakers, a loud room): not the user.
        if (c.reason !== "ptt" && this.ownEcho(text, c.startedAt)) {
          this.log.info("voice: heard Argus's own voice; ignored", { reason: c.reason, chars: text.length });
          if (Date.now() < c.maxDeadline && c.reason !== "always") {
            c.finalizing = false;
            c.latency.resume();
            c.transcript = new LiveTranscript();
            c.buf = new FloatBuffer(SR * 8);
            c.speechSeen = c.speechNow;
            c.noSpeechDeadline = Date.now() + NO_SPEECH_TIMEOUT_MS;
            this.updateState();
          } else this.endCapture("own voice");
          return;
        }
        if (why === "endpoint" && c.speechNow && c.reason !== "ptt") {
          // User resumed speaking while we transcribed: keep capturing.
          c.finalizing = false;
          this.updateState();
          return;
        }
        if (why === "endpoint" && c.reason !== "ptt" && c.graced < 2 && plan.unfinished && Date.now() + MID_THOUGHT_GRACE_MS < c.maxDeadline) {
          // "Turn on the…": a pause to think, not the end. Listen a moment longer; new speech carries on as usual.
          c.graced++;
          c.latency.resume();
          const rev = c.revision;
          c.finalizing = false;
          this.log.debug("voice: transcript stops mid-thought; waiting a moment");
          setTimeout(() => {
            if (this.capture === c && c.revision === rev && !c.finalizing && !c.speechNow && !c.pttHeld && !this.disposed) this.finalize("endpoint");
          }, MID_THOUGHT_GRACE_MS).unref?.();
          this.updateState();
          return;
        }
        if (!c.pttPress && this.profile.classify(audio) === "mismatch") {
          c.latency.mark("filtered");
          this.endCapture("different speaker");
          return;
        }
        let strong = true;
        if (c.reason === "always") {
          const now = Date.now();
          const v = alwaysOnVerdict(text, {
            // "Jarvis" too: the app's name before 1.20, still said out of habit (the word itself, no lookalikes).
            named: nameInTranscript(r.text, this.wakeName()) || /\bjarvis\b/i.test(r.text),
            allowLone: this.expectsShortReply(),
            resumable: !!this.tail,
            replying: this.thinking || this.speechActive(),
            // A conversation is going on, and was started by something clearly meant for Argus not long ago (so a
            // TV line taken by mistake can't keep itself going with Argus answering it).
            recent: now - Math.max(this.lastSpokeAt, this.lastTakenAt) < ALWAYS_RECENT_MS && now - this.lastStrongAt < ALWAYS_CHAIN_MS,
            topic: now - this.lastStrongAt < ALWAYS_TOPIC_MS ? this.topicNow() : [],
          });
          strong = v.why !== "conversation" && v.why !== "same topic";
          if (!v.take) {
            // What was heard stays out of the log file at the usual level: it is whatever was said in the room.
            this.log.debug("voice: always-on: not for Argus", { why: v.why, chars: text.length, text });
            this.endCapture(`always-on: ${v.why}`);
            return;
          }
          this.log.info("voice: always-on: taken", { why: v.why, chars: text.length });
          try {
            this.deps.onActivate("wake");
          } catch (e) {
            this.log.error("voice: onActivate threw", { err: e });
          }
        }
        if (strong && c.reason !== "always") this.rhythm.observe(text.split(/\s+/).length, c.voicedMs, c.longestPause);
        this.rhythm.decoded(r.ms);
        this.heardUser(text, levelDb ?? speechLevelDb(audio), strong);
        this.capture = null;
        c.latency.mark("final");
        this.safeTranscript(text, true);
        // "Say that again": the last reply, from the voice's cache, without asking the model.
        if (this.lastSpoken && isRepeatRequest(text, this.wakeName()) && this.canSpeakHere()) {
          this.log.info("voice: saying the last reply again", { chunks: this.lastSpoken.chunks.length });
          this.repeatLast(c.reason);
          return;
        }
        this.thinking = true; // core will call setThinking(); avoid an idle flash in between
        this.thinkingSince = Date.now();
        this.updateState();
        // Always-on: a softer note, since it may come after every sentence (push-to-talk keeps its own).
        this.playEarcon(this.always && c.reason !== "ptt" ? "taken" : "done");
        try {
          this.deps.onUtterance(text, { latency: c.latency, plan, interrupted: c.interrupted, reason: c.reason, sttMs: r.ms, audioMs, ...(c.open ? { open: true } : {}) });
        } catch (e) {
          this.log.error("voice: onUtterance threw", { err: e });
        }
      })
      .catch((e) => {
        this.log.error("voice: transcription failed", { err: e });
        if (gen === this.sttGen && this.capture === c) {
          c.latency.mark("error");
          this.endCapture("stt error");
        }
      });
  }

  ptt(down: boolean): void {
    if (this.disposed || !this.enabled()) return;
    if (down) {
      const c = this.capture;
      if (c && !c.finalizing) {
        c.revision++;
        c.pttPress++;
        c.pttHeld = true;
        c.reason = c.reason === "followup" ? "followup" : "ptt";
        c.maxDeadline = Date.now() + MAX_PTT_MS;
        return;
      }
      this.activate("ptt");
      return;
    }
    const c = this.capture;
    if (!c || !c.pttHeld || c.finalizing) return;
    c.pttHeld = false;
    const press = c.pttPress;
    // Keep a short tail so the last syllable isn't clipped, then endpoint.
    setTimeout(() => {
      if (this.capture !== c || c.finalizing || c.pttHeld || press !== c.pttPress) return;
      const vadOk = this.frontEnd?.vadReady;
      const dur = Date.now() - c.startedAt;
      if (vadOk && !c.speechSeen && !c.speechNow) {
        this.endCapture("ptt released without speech");
        return;
      }
      if (dur < 250) {
        this.endCapture("ptt too short");
        return;
      }
      this.finalize("ptt");
    }, PTT_TAIL_MS);
  }

  cancel(): void {
    if (this.disposed) return;
    this.enrollment?.finish("Voice setup cancelled.");
    this.clearTail();
    this.overlap = null;
    this.capture?.preparing?.abort();
    this.capture?.latency.mark("cancel");
    this.afterSpeech = null;
    this.thinking = false;
    this.cancelAllSpeech();
    this.capture = null;
    this.sttGen++;
    this.updateState();
  }

  private statusAllowed(): boolean {
    const v = this.settings().voice;
    return !this.disposed && this.thinking && !this.playing && !this.capture && !this.enrollment && !this.ambient &&
      !this.quietNow && v.enabled !== false && v.speakReplies !== false && v.earcons !== false &&
      !this.expectsShortReply() && this.audioOut.connected();
  }

  setThinking(statusSignal?: AbortSignal): void {
    if (this.disposed) return;
    this.thinking = true;
    this.thinkingSince = Date.now();
    this.updateState();
    this.status.arm(statusSignal, this.defaultVoice(), this.defaultSpeed(), () => this.cur === "thinking" && !this.overlap && this.statusAllowed());
  }

  endTurn(opts?: { followUp?: boolean; open?: boolean }): void {
    if (this.disposed) return;
    this.thinking = false;
    if (!this.overlap?.stream) this.overlap = null;
    const after = opts?.followUp ? { timeoutMs: NO_SPEECH_TIMEOUT_MS } : opts?.open ? { timeoutMs: OPEN_WINDOW_MS, open: true } : null;
    // The user is already saying something (the wake word while this turn was thinking): leave that capture be.
    if (this.capture) {
      this.afterSpeech = null;
      this.updateState();
      return;
    }
    if (this.speechActive() || this.pendingDesktop()) {
      this.afterSpeech = after;
      this.updateState();
      return;
    }
    if (after && this.enabled()) this.startCapture("followup", after.timeoutMs, 0, after.open === true);
    else this.updateState();
  }

  listenForReply(timeoutMs = NO_SPEECH_TIMEOUT_MS): void {
    if (this.disposed || !this.enabled() || this.capture) return;
    this.thinking = false;
    if (this.speechActive() || this.pendingDesktop()) {
      this.afterSpeech = { timeoutMs };
      this.updateState();
      return;
    }
    this.startCapture("followup", timeoutMs);
  }

  /** Speak the last reply again, sentence for sentence as it was, so every sentence comes from the cache. */
  private repeatLast(reason: Reason): void {
    const last = this.lastSpoken!;
    this.thinking = false;
    // Asked while a reply was awaited (a yes/no question): listen for it again afterwards.
    this.afterSpeech = reason === "followup" ? { timeoutMs: NO_SPEECH_TIMEOUT_MS } : null;
    const s = this.createSpeech({ target: "desktop", voice: last.voice, speed: last.speed }) as SpeechImpl;
    s.pushChunks(last.chunks);
    void s.end().catch(() => {});
    this.updateState();
  }

  private pendingDesktop(): boolean {
    for (const s of this.streams) if (s.desktop && s.isActive()) return true;
    return false;
  }

  // ───────────────────────────── always-on listening ─────────────────────────────

  alwaysOn(): boolean {
    return !!this.always;
  }

  captureReason(): Reason | null {
    return this.capture?.reason ?? null;
  }

  setAlwaysOn(on: boolean, opts: { quiet?: boolean; why?: string } = {}): { on: boolean; error?: string } {
    if (this.disposed) return { on: false, error: "Voice isn't running." };
    const why = opts.why ?? "asked";
    if (on) {
      if (this.always) return { on: true };
      if (!this.enabled()) return { on: false, error: "Voice is turned off in Settings → Voice." };
      if (!this.stt.ready() || !this.frontEnd?.vadReady) return { on: false, error: "Speech recognition isn't installed yet (Settings → Voice)." };
      const now = Date.now();
      this.always = { since: now, lastHeard: now };
      this.alwaysHold?.();
      this.alwaysHold = this.stt.hold("always-on");
      this.alwaysTimer = setInterval(() => this.checkAlwaysOn(), ALWAYS_CHECK_MS);
      this.alwaysTimer.unref?.();
      this.log.info("voice: always-on listening on", { why });
      if (!opts.quiet) this.playEarcon("alwaysOn");
    } else {
      if (!this.always) return { on: false };
      const minutes = Math.round((Date.now() - this.always.since) / 60_000);
      this.always = null;
      if (this.alwaysTimer) clearInterval(this.alwaysTimer);
      this.alwaysTimer = null;
      this.alwaysHold?.();
      this.alwaysHold = null;
      if (this.capture?.reason === "always") this.endCapture("always-on off");
      this.log.info("voice: always-on listening off", { why, minutes });
      if (!opts.quiet) this.playEarcon("alwaysOff");
    }
    try {
      this.deps.onAlwaysOn?.(on, why);
    } catch (e) {
      this.log.error("voice: onAlwaysOn threw", { err: e });
    }
    this.updateState();
    return { on: !!this.always };
  }

  /** Settings.voice.alwaysOnOffMinutes: switch off after this long without the user saying anything to Argus. */
  private checkAlwaysOn(): void {
    const a = this.always;
    if (!a || this.disposed) return;
    let minutes = 0;
    try {
      minutes = this.settings().voice?.alwaysOnOffMinutes ?? 0;
    } catch {}
    if (minutes > 0 && this.cur === "idle" && Date.now() - a.lastHeard > minutes * 60_000) this.setAlwaysOn(false, { why: "silence" });
  }

  /** Speech started with no capture open: listen to it, unless Argus is talking (or just was) and would hear itself. */
  private maybeListenAlways(): void {
    if (this.status.playing) return;
    const st = this.cur;
    if (st !== "idle" && st !== "thinking") return;
    if (this.speechActive() || this.verifying || !this.stt.ready()) return;
    const now = Date.now();
    if (now - this.lastSpokeAt < ALWAYS_ECHO_TAIL_MS || now - this.lastEarconAt < ALWAYS_ECHO_TAIL_MS) return;
    this.startCapture("always");
  }

  private expectsShortReply(): boolean {
    try {
      return !!this.deps.expectsShortReply?.();
    } catch {
      return false;
    }
  }

  /** The user said something Argus took: how loud it was, when, and what about. */
  private heardUser(text: string, levelDb: number, strong: boolean): void {
    const now = Date.now();
    this.lastTakenAt = now;
    if (strong) this.lastStrongAt = now;
    if (this.always) this.always.lastHeard = now;
    if (Number.isFinite(levelDb) && levelDb > -100) {
      this.userLevels.push(levelDb);
      if (this.userLevels.length > LEVEL_HISTORY) this.userLevels.splice(0, this.userLevels.length - LEVEL_HISTORY);
    }
    this.noteTopic(text);
  }

  private noteTopic(text: string): void {
    const now = Date.now();
    this.topic = [...this.topic.filter((t) => now - t.at < ALWAYS_TOPIC_MS).slice(-5), { text: text.slice(0, 600), at: now }];
  }

  private topicNow(): string[] {
    const now = Date.now();
    return this.topic.filter((t) => now - t.at < ALWAYS_TOPIC_MS).map((t) => t.text);
  }

  // ───────────────────────────── speech out ─────────────────────────────

  callEngines(): CallEngines | null {
    const vadModel = this.models.isReady("vad") ? findModelFile(this.deps.dataDir, "vad", /^silero_vad\.onnx$/) : null;
    if (!vadModel || !this.stt.ready() || !this.google.usable()) return null;
    // A call is being set up: load the recogniser now (core keeps it loaded while the call lasts: VoiceDeps.keepStt).
    void this.stt.prepare("call");
    return {
      vadModel,
      transcribe: async (samples) => (await this.stt.transcribe(samples)).text,
      // Always the Google voice: a robotic fallback voice on a call to someone else is worse than none.
      synth: async (raw, isCancelled, onPiece) => {
        if (this.disposed || !this.google.usable()) return null;
        let heard = false;
        const piece = onPiece && ((samples: Float32Array, rate: number) => {
          if (samples.length) heard = true;
          onPiece(samples, rate);
        });
        try {
          return await callSentence(this.google, raw, this.defaultVoice(), this.defaultSpeed(), isCancelled, piece);
        } catch (e) {
          // One slow or dropped request shouldn't hang up on someone: try the sentence once more, past the hold.
          if (heard || !(e instanceof GoogleVoiceError) || !RETRY_ON_CALL.has(e.kind) || isCancelled() || this.disposed) throw e;
          this.deps.log.warn("call voice: retrying a sentence", { kind: e.kind });
          this.google.liftHold();
          return callSentence(this.google, raw, this.defaultVoice(), this.defaultSpeed(), isCancelled, onPiece);
        }
      },
    };
  }

  createSpeech(opts: SpeechOptions): SpeechImpl {
    const s = new SpeechImpl(this, opts);
    if (opts.latency) this.clocks.set(s, opts.latency);
    if (s.desktop) this.streams.add(s);
    return s;
  }

  async speak(text: string, opts: SpeechOptions): Promise<void> {
    const s = this.createSpeech(opts);
    s.push(text);
    await s.end();
  }

  onSpeechStage(s: SpeechImpl, stage: SpeechStage): void {
    this.clocks.get(s)?.mark(stage);
  }

  acquirePlayback(s: SpeechImpl): Promise<void> {
    if (s.isCancelled()) return Promise.resolve();
    // Someone is speaking to Argus (the wake word while it was thinking): the reply waits until they're done.
    if (this.capture) {
      const c = this.capture;
      // Always-on: a TV talking on mustn't hold the reply for long. What's been heard so far is judged now.
      if (c.reason === "always")
        setTimeout(() => {
          if (this.capture === c && !c.finalizing && !this.disposed) {
            this.log.debug("voice: always-on: a reply is waiting; taking what's been said so far");
            this.finalize("max");
          }
        }, ALWAYS_HOLD_MS).unref?.();
      return new Promise((go) => this.heldForCapture.push(() => void this.acquirePlayback(s).then(go)));
    }
    if (!this.playing || !this.playing.isActive()) {
      this.playing = s;
      return Promise.resolve();
    }
    return new Promise((go) => this.playQueue.push({ s, go: () => go() }));
  }

  onSpeakingStart(s: SpeechImpl): void {
    if (this.pendingResume === s) this.clearTail();
    this.enrollment?.finish("Voice setup interrupted by playback.");
    this.ducker = new PlaybackDucker();
    this.playing = s;
    if (this.overlap && !this.overlap.stream) this.overlap.stream = s;
    // A reply is being spoken: the "thinking" phase is over.
    this.thinking = false;
    this.updateState();
  }

  onSpeakingEnd(s: SpeechImpl): void {
    if (this.attenuated === s) this.setDucked(null);
    this.streams.delete(s);
    if (this.overlap?.stream === s) this.overlap = null;
    if (s.isCancelled()) this.playedWaiters.get(s.id)?.();
    if (s.spoken.length) this.lastSpoken = { chunks: [...s.spoken], voice: s.voice, speed: s.speed };
    if (s.hasBegun()) {
      const now = Date.now();
      this.lastSpokeAt = now;
      const heard = s.isCancelled() ? s.timeline.filter(t => t.startMs <= s.positionMs()) : s.timeline;
      if (heard.length) this.noteTopic(heard.map((t) => t.text).join(" "));
      for (const t of heard) this.recentSaid.push({ text: t.text, at: now });
      if (this.recentSaid.length > 80) this.recentSaid.splice(0, this.recentSaid.length - 80);
      const st = this.aec.stats();
      if (this.echoCancelOn()) this.log.debug("voice: echo canceller", { erleDb: Math.round(st.erleDb * 10) / 10, delayMs: st.delayMs });
    }
    if (this.playing === s) this.playing = null;
    // Hand playback to the next queued stream.
    while (!this.playing && this.playQueue.length) {
      const n = this.playQueue.shift()!;
      if (!n.s.isActive()) { n.go(); continue; }
      this.playing = n.s;
      n.go();
      break;
    }
    if (!this.pendingDesktop() && this.afterSpeech && !this.capture && this.enabled()) {
      const { timeoutMs, open } = this.afterSpeech;
      this.afterSpeech = null;
      this.startCapture("followup", timeoutMs, 0, open === true);
      return;
    }
    this.updateState();
  }

  /**
   * Until Tauri says the stream has played, or the audio still to come out (remainingMs, re-read as it runs
   * out, so audio that started late is waited for in full) has passed. Ends at once on cancel or disconnect.
   * `remainingMs` must run below zero in the end: that is what ends the wait when the report is lost.
   */
  waitPlayed(id: string, remainingMs: () => number, cancelled: () => boolean): Promise<void> {
    if (!this.audioOut.connected()) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearInterval(poll);
        if (this.playedWaiters.get(id) === finish) this.playedWaiters.delete(id);
        resolve();
      };
      const poll = setInterval(() => {
        if (cancelled() || this.disposed || !this.audioOut.connected()) return finish();
        if (remainingMs() > 0) return;
        if (this.playing?.id === id) this.clocks.get(this.playing)?.mark("timeout");
        this.log.info("voice: no played report from the desktop; going on", { id });
        finish();
      }, 50);
      this.playedWaiters.set(id, finish);
    });
  }

  private cancelAllSpeech(): void {
    this.status.stop();
    for (const s of [...this.streams]) s.cancel();
  }
}

// Re-exported for diagnostics / harness.
export { MODEL_SPECS };
