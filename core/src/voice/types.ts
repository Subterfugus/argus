/**
 * Contract between the core orchestrator and the voice pipeline (src/voice/*).
 *
 * Flow: Tauri mic → /audio/in (PCM s16le 16 kHz mono) → VoiceService.pushAudio
 *   idle: wake word spotting (gated by VAD so silence costs ~nothing)
 *   wake/ptt → "listening" (VAD endpointing) → "transcribing" (STT) → deps.onUtterance(text)
 *   core then calls voice.setThinking(); the reply is spoken via createSpeech(...) → "speaking"
 *   when speech playback finishes (Tauri sends {"t":"played"}) → back to "idle".
 * Barge-in: verified talk-over while thinking/speaking, or wake word/PTT during playback,
 *   flushes speakers and calls deps.onBargeIn(). Explicit activation while thinking queues a turn.
 */
import type { GoogleVoiceStatus, Settings, VoiceDiagnostics, VoiceState } from "@jarvis/protocol";
import type { Logger } from "../util/log.ts";
import type { LatencyEvent, TranscriptPlan, VoiceLatency, VoiceTuning } from "./realtime.ts";
import type { FallbackVoice } from "./windows.ts";

/** Implemented by the server: the /audio/out socket(s) to Tauri. All methods are no-ops if not connected. */
export interface AudioOut {
  connected(): boolean;
  /** Start a playback stream. */
  begin(id: string, sampleRate: number): void;
  /** PCM s16le mono frames. Send in ≤ ~100 ms pieces; Tauri plays gaplessly. */
  write(id: string, pcm: Buffer): void;
  end(id: string): void;
  /** Flush & stop playback immediately (barge-in). */
  stop(): void;
  /** Temporary gain change on the desktop playback queue, including PCM already sent. */
  duck?(id: string, on: boolean): void;
  /** Called when Tauri reports {"t":"played","id"}. Returns an unsubscribe fn. */
  onPlayed(cb: (id: string) => void): () => void;
}

/** What speaks a sentence: the Google voice on this PC, or another PC's voice. */
export interface SpeechEngine {
  sampleRate(): number;
  /**
   * One sentence in a voice. onPiece receives the audio as it arrives (float, at sampleRate());
   * the result is the whole sentence. Null when cancelled.
   */
  synth(text: string, voiceId: string, speed: number, isCancelled: () => boolean, onPiece?: (samples: Float32Array) => void, signal?: AbortSignal): Promise<{ samples: Float32Array; sampleRate: number; ms: number } | null>;
  /** Start on a sentence that is coming up (text already prepared), so synth() finds it ready. */
  prefetch?(text: string, voiceId: string, speed: number, signal?: AbortSignal): void;
  /**
   * Another PC speaks the sentence. It prepares the text and trims the silence around the audio itself,
   * so it is given each sentence as written and what comes back is played as it is.
   */
  readonly remote?: boolean;
}

/** The voice of the main PC this PC is paired to, used while this PC has no Google key. */
export interface BorrowedVoice extends SpeechEngine {
  /** This PC is paired to a main PC (reachable right now or not). */
  available(): boolean;
}

export interface UtteranceMeta {
  reason: "wake" | "ptt" | "followup" | "always";
  sttMs: number;
  audioMs: number;
  open?: boolean;
  latency?: VoiceLatency;
  plan?: TranscriptPlan;
  interrupted?: boolean;
}

export interface VoiceDeps {
  /** In-process replay and timing hooks. Neither the audio nor transcripts are part of timing reports. */
  tuning?: VoiceTuning;
  onLatency?(event: LatencyEvent): void;
  /** Pure planning only, e.g. an exact light name. The result can warm a local cache, never start an action. */
  onPrepareReply?(text: string): string | undefined | Promise<string | undefined>;
  /** Warm an existing connection or local resource. Never send words or start a model turn. */
  onPredict?(task: TranscriptPlan["task"]["kind"]): void;
  /** Models live in <dataDir>/models. */
  dataDir: string;
  log: Logger;
  settings(): Settings;
  audioOut: AudioOut;
  borrowed?: BorrowedVoice;
  /**
   * The offline voice for this PC's speakers when the Google voice (or the main PC's) can't speak. Default:
   * the Windows voice. null: none (tests).
   */
  fallback?: FallbackVoice | null;
  /** Tell the user something about the voice (core's notify: a toast here and a notify event). */
  notify?(n: VoiceNotice): void;
  /** Voice state changes + level (0..1). Implementations throttle level updates to ~15 Hz. */
  onState(state: VoiceState, level?: number): void;
  /** Partial/final transcripts for live display. */
  onTranscript(text: string, final: boolean): void;
  /** Wake word fired or PTT pressed (core shows the overlay). */
  onActivate(reason: "wake" | "ptt"): void;
  /** A complete user utterance. Core routes it to chat or to a pending spoken confirmation. */
  /** `open`: heard in the listening window after a reply that wasn't a question (a closing "thanks" may end it). */
  /** `reason` "always": heard in always-on listening, without the wake word, and judged to be meant for Argus. */
  onUtterance(text: string, meta: UtteranceMeta): void;
  /** User interrupted (barge-in) while Argus was thinking/speaking. */
  onBargeIn(): void;
  /** ADDITIVE (1.14): always-on listening was switched on or off (by the user, auto-off, or voice being turned off). */
  onAlwaysOn?(on: boolean, why: string): void;
  /**
   * ADDITIVE (1.14): something is waiting on a short answer or a control word ("yes", "next", "stop"): a spoken
   * confirmation, a reading. Always-on listening then takes lone words it would otherwise drop.
   */
  expectsShortReply?(): boolean;
  /**
   * ADDITIVE: keep the speech recogniser in memory while this is true (a phone call in progress), however long since
   * it was last used. Otherwise it is dropped after 10 minutes unused and loaded again when needed.
   */
  keepStt?(): boolean;
}

/** A notice about the voice: why it can't speak, which voice is speaking, the month's Google characters. */
export interface VoiceNotice {
  title: string;
  body: string;
  level: "info" | "warning" | "error";
  /** Don't make a sound with it (quiet hours). */
  quiet: boolean;
  /** "pc": this PC (and paired PCs) only; it's about this PC's speakers. Default everywhere. */
  to?: "pc";
}

export interface VoiceModelStatus {
  id: string;
  label: string;
  state: "missing" | "downloading" | "ready";
  progress?: number; // 0..1
  /** Not installed here, and not needed: the main PC's is used. */
  borrowed?: boolean;
}

export interface VoiceInfo {
  id: string;
  label: string;
  accent: "british" | "american" | "other";
  gender: "male" | "female";
}

/** A wav chunk for a remote client (tts.chunk event): up to about 0.6 s of audio, ending at most at a sentence end. */
export interface WavChunk {
  seq: number;
  final: boolean;
  sampleRate: number;
  wav: Buffer; // complete RIFF/WAV PCM16 mono
}

export interface SpeechOptions {
  latency?: VoiceLatency;
  resumable?: boolean;
  conversational?: boolean;
  voice?: string; // default settings.persona.voice
  speed?: number; // default settings.persona.speechRate
  /** "desktop" → /audio/out to Tauri (drives voice state "speaking");
   *  a function → WAV chunks for a remote client (phone / wantAudio). */
  target: "desktop" | ((chunk: WavChunk) => void);
  /** For a function target: about how much audio goes in each chunk (ms, default 600). */
  chunkMs?: number;
}

export interface SpeechStream {
  id: string;
  isCancelled?(): boolean;
  /** Append streamed reply text; it is sentence-chunked, markdown-stripped and synthesized in order. */
  push(textDelta: string): void;
  /** Speak up to here now (a tool is about to run): a sentence that ends the text so far isn't held back. */
  commit(): void;
  /** No more text. Resolves when all audio has been synthesized and sent (and, for desktop, played or stopped). */
  end(): Promise<void>;
  /** Stop immediately (drops queued audio; for desktop also sends {"t":"stop"}). */
  cancel(): void;
}

export interface VoiceService {
  /** Load whatever models are present. Never throws for missing models; status reports them. */
  init(): Promise<void>;
  /** True when wake/VAD/STT models are loaded and this PC's speakers can speak (canSpeakHere). */
  ready(): boolean;
  /** There is a voice to speak with: a Google key here (under this month's cap), or the main PC's. */
  canSpeak(): boolean;
  /** This PC's speakers can speak a reply: canSpeak(), or the Windows voice in its place. */
  canSpeakHere(): boolean;
  /** Speech comes from the main PC (no Google key here). */
  borrowing(): boolean;
  /** The Google voice's key and this month's usage. */
  googleStatus(): GoogleVoiceStatus;
  /** Save (checked with Google first) or remove ("") the Google API key. */
  setGoogleKey(key: string): Promise<GoogleVoiceStatus>;
  state(): VoiceState;
  modelsStatus(): VoiceModelStatus[];
  /** Download missing models into <dataDir>/models with progress callbacks, then (re)load them. */
  installModels(onProgress: (s: VoiceModelStatus[]) => void): Promise<void>;
  /** Mic PCM frames from /audio/in. */
  pushAudio(pcm: Int16Array): void;
  audioDisconnected?(direction: "in" | "out"): void;
  diagnostics?(reset?: boolean): VoiceDiagnostics;
  speaker?(action: "enroll" | "forget" | "cancel"): Promise<{ enrolled: boolean }>;
  resumeReply?(): boolean;
  micInfo(device: string): void;
  ptt(down: boolean): void;
  /** Esc in overlay / voice.stop: stop speaking and cancel any capture. */
  cancel(): void;
  /** Core is working on the reply (state → thinking). */
  setThinking(statusSignal?: AbortSignal): void;
  /** Core finished the turn without (more) speech; return to idle (or follow-up listening if requested). */
  /**
   * `followUp`: the reply asked something, listen for the answer. `open`: the reply didn't, but keep the mic open a
   * few seconds anyway (Settings.voice.followUp) for "and tomorrow?" without the wake word.
   */
  endTurn(opts?: { followUp?: boolean; open?: boolean }): void;
  /** A tool on a voice turn is taking a while: a soft "on it" sound, if nothing is playing (Settings.voice.earcons). */
  workingCue?(): void;
  /** Open the mic for a reply without a wake word (e.g. spoken yes/no confirmation), timeout default 6 s. */
  listenForReply(timeoutMs?: number): void;
  createSpeech(opts: SpeechOptions): SpeechStream;
  /** One-shot synthesis (preview, announcements). */
  speak(text: string, opts: SpeechOptions): Promise<void>;
  voices(): VoiceInfo[];
  /** Re-read settings (wake word on/off, sensitivity, voice). */
  applySettings(): void;
  /**
   * ADDITIVE (fact-check): hear room speech without the wake word, as transcribed segments, until the returned
   * function is called. Returns why it can't instead (no speech recognition, voice off). Argus's own speech and
   * commands to Argus aren't passed on.
   */
  listenAmbient?(onHeard: (text: string, seconds: number) => void): (() => void) | string;
  /**
   * ADDITIVE (1.14): always-on listening. Every utterance the VAD hears is transcribed and, when it looks meant for
   * Argus, handled as if the wake word had been said. A runtime state, off after a restart.
   */
  alwaysOn?(): boolean;
  /** Switch always-on listening. `quiet`: no tone (it was switched by voice and a spoken line follows). */
  setAlwaysOn?(on: boolean, opts?: { quiet?: boolean; why?: string }): { on: boolean; error?: string };
  /** ADDITIVE (1.14): why the mic is open right now, or null. */
  captureReason?(): "wake" | "ptt" | "followup" | "always" | null;
  /** Engines for a phone call, or null while speech recognition / the voice / the VAD aren't installed. */
  callEngines(): CallEngines | null;
  /** The user may speak soon (back at the PC): load the speech recogniser ahead. Optional for stand-ins. */
  warmListening?(why: string): void;
  dispose(): Promise<void>;
}

/** The speech engines a phone call Argus holds itself uses (see src/calls). */
export interface CallEngines {
  /** Silero VAD model file, for the call's own VAD worker. */
  vadModel: string;
  /** 16 kHz mono float samples → text. */
  transcribe(samples: Float32Array): Promise<string>;
  /**
   * One sentence in the persona's voice, trimmed of silence, with a short breath after it. Null when
   * cancelled or unavailable. With onPiece the audio goes there as it streams, and the result's samples are empty.
   */
  synth(
    text: string,
    isCancelled: () => boolean,
    onPiece?: (samples: Float32Array, sampleRate: number) => void,
  ): Promise<{ samples: Float32Array; sampleRate: number } | null>;
}

export type CreateVoiceService = (deps: VoiceDeps) => VoiceService;
