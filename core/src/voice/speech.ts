/**
 * Streaming speech: text deltas → sentence chunks → a voice → desktop (/audio/out) or WAV chunks.
 * Each sentence's audio is passed on as it arrives, and sentence N+1 is fetched while
 * sentence N plays (Tauri buffers; we write as soon as audio exists).
 *
 * The host picks the voice for each sentence (the Google voice, the main PC's, or on this PC's speakers the
 * Windows voice when neither can speak), and when a sentence fails with one, may hand it another to say the
 * same sentence with, so a reply keeps talking.
 */
import type { Logger } from "../util/log.ts";
import { shortId } from "../util/misc.ts";
import type { AudioOut, SpeechEngine, SpeechOptions, SpeechStream, WavChunk } from "./types.ts";
import { SentenceChunker, pauseAfter, prepareChunk } from "./text.ts";
import { StreamTrimmer, floatToInt16, int16ToBuffer, levelFromRms, rms, wavFromInt16 } from "./audio.ts";
import { resolveVoice } from "./google.ts";
import { resumeRemainder, type SpokenSpan } from "./continuation.ts";
import { openingStress, phrasePause } from "./prosody.ts";
import { Playout } from "./playout.ts";

/** Level envelope resolution (~15 Hz). */
export const ENVELOPE_MS = 66;
/** Sentences fetched ahead of the one playing. */
export const PREFETCH_AHEAD = 2;
/** Remote clients get WAV chunks of about this much audio (and one at each sentence end). */
const SINK_CHUNK_MS = 600;
/** Waiting for Tauri's "played" past the audio's own end, before giving up on it. */
const PLAYED_GRACE_MS = 2000;

export type SpeechStage = "chunk" | "synth" | "pcm" | "trimmed" | "output" | "cancel";

export interface SpeechHost {
  log: Logger;
  audioOut: AudioOut;
  /** First ready text, synthesis request, incoming PCM, audible PCM, delivered audio and interruption. */
  onSpeechStage?(s: SpeechImpl, stage: SpeechStage): void;
  /** The voice for this stream's next sentence, or null when there is nothing to speak with. */
  pickTts(s: SpeechImpl): SpeechEngine | null;
  /**
   * A sentence failed with `engine` before any of it was heard. Returns the voice to say the same sentence
   * with instead, or null to skip it. Tells the user why, once.
   */
  synthFailed(s: SpeechImpl, engine: SpeechEngine, err: unknown): SpeechEngine | null;
  /** A sentence was spoken with `engine`. */
  synthOk(s: SpeechImpl, engine: SpeechEngine): void;
  defaultVoice(): string;
  defaultSpeed(): number;
  /** Desktop streams play one at a time: resolves when this stream may begin(). */
  acquirePlayback(s: SpeechImpl): Promise<void>;
  /** Called on first audio (desktop) → state speaking. */
  onSpeakingStart(s: SpeechImpl): void;
  /** Called exactly once when a desktop stream is finished (played, cancelled or failed). */
  onSpeakingEnd(s: SpeechImpl): void;
  /** Resolves when Tauri reports played(id), or when remainingMs() (re-read as it runs out) has passed. */
  waitPlayed(id: string, remainingMs: () => number, cancelled: () => boolean): Promise<void>;
}

export interface SpeechMetrics {
  firstAudioMs?: number;
  synthMs: number;
  audioMs: number;
  chunks: number;
}

type Attempt = { ok: true; ms: number } | { ok: false; err: unknown; heard: boolean } | { ok: "cancelled" };

export class SpeechImpl implements SpeechStream {
  readonly id = shortId("tts_");
  readonly desktop: boolean;
  private readonly sink: ((c: WavChunk) => void) | null;
  private readonly chunker: SentenceChunker;
  private readonly queue: string[] = [];
  private ended = false;
  private cancelled = false;
  private readonly controller = new AbortController();
  private readonly seen = new Set<SpeechStage>();
  private finished = false;
  private wake: (() => void) | null = null;
  private loop: Promise<void> | null = null;
  private readonly donePromise: Promise<void>;
  private resolveDone!: () => void;
  private readonly host: SpeechHost;
  private readonly resumable: boolean;
  private readonly conversational: boolean;
  private remaining: string | null = null;
  private synthesizing = "";
  private stoppedAt?: number;
  readonly voice: string;
  readonly speed: number;
  private readonly sinkChunkMs?: number;
  private readonly t0 = performance.now();
  // desktop playback bookkeeping
  private began = false;
  /**
   * performance.now() at which the audio written so far would have started, had it played without a gap.
   * When writing resumes after the speakers ran dry (a tool call, a slow sentence), it moves forward by the
   * gap, so positionMs() follows the audio actually played, not wall time.
   */
  private playStart = 0;
  private playedSamples = 0;
  private sampleRate = 24000;
  /** RMS level per ENVELOPE_MS of audio, for the speaking level meter. */
  readonly envelope: number[] = [];
  private envCarry: Float32Array | null = null;
  /** Spoken text timeline (ms of audio from the start) for echo suppression: one entry per sentence. */
  readonly timeline: SpokenSpan[] = [];
  /** The timeline entry of the sentence being written, until its end. */
  private openEntry: SpokenSpan | null = null;
  /** Silence (samples) at the front of the next piece: the pause before a sentence, not the sentence. */
  private leadSamples = 0;
  /** The chunks (as given) that were spoken, in order: what "say that again" replays. */
  readonly spoken: string[] = [];
  private seq = 0;
  private lastSentFinal = false;
  /** Audio not yet sent to the sink. */
  private sinkBuf: Float32Array[] = [];
  private sinkLen = 0;
  /** Pause owed before the next chunk (ms), set from how the previous chunk ended. */
  private pendingPauseMs = 0;
  readonly metrics: SpeechMetrics = { synthMs: 0, audioMs: 0, chunks: 0 };

  constructor(host: SpeechHost, opts: SpeechOptions) {
    this.host = host;
    this.desktop = opts.target === "desktop";
    this.resumable = this.desktop && opts.resumable === true;
    this.conversational = this.resumable || opts.conversational === true;
    this.chunker = new SentenceChunker({ conversational: this.conversational, firstLong: 72, firstTail: 24 });
    this.sink = typeof opts.target === "function" ? opts.target : null;
    this.voice = opts.voice || host.defaultVoice();
    const sp = opts.speed ?? host.defaultSpeed();
    this.speed = Math.max(0.5, Math.min(2, Number.isFinite(sp) ? sp : 1));
    if (opts.chunkMs !== undefined && Number.isFinite(opts.chunkMs)) this.sinkChunkMs = Math.max(100, Math.min(1000, opts.chunkMs));
    this.donePromise = new Promise((r) => (this.resolveDone = r));
  }

  push(textDelta: string): void {
    if (this.ended || this.cancelled || !textDelta) return;
    for (const c of this.chunker.push(textDelta)) this.enqueue(c);
  }

  /** Speak what's finished now (a tool is about to run): a sentence ending the text so far goes out. */
  commit(): void {
    if (this.ended || this.cancelled) return;
    for (const c of this.chunker.commit()) this.enqueue(c);
  }

  /** Chunks already cut (a replay of `spoken`), spoken as they are. */
  pushChunks(chunks: string[]): void {
    if (this.ended || this.cancelled) return;
    for (const c of chunks) if (c.trim()) this.enqueue(c);
  }

  end(): Promise<void> {
    if (!this.ended && !this.cancelled) {
      this.ended = true;
      for (const c of this.chunker.flush()) this.enqueue(c);
      this.kick();
    }
    return this.donePromise;
  }

  cancel(): void {
    if (this.cancelled || this.finished) return;
    this.stoppedAt = this.positionMs();
    this.cancelled = true;
    this.ended = true;
    this.sinkBuf = [];
    this.sinkLen = 0;
    if (this.desktop && this.began) {
      try {
        this.host.audioOut.stop();
      } catch {}
    }
    this.stage("cancel");
    this.controller.abort();
    this.wake?.();
    if (this.resumable) {
      this.remaining = resumeRemainder(this.stoppedAt, this.speed, this.timeline, this.openEntry, this.synthesizing, this.queue, this.chunker.pendingText());
    }
    this.queue.length = 0;
    // A stuck engine or playback acknowledgement must never pin the host's playback slot.
    this.finish();
  }

  /** Only ordinary desktop chat can offer its interrupted words for a local "carry on". */
  resumeText(): string | null {
    return this.remaining;
  }

  private stage(name: SpeechStage): void {
    if (this.seen.has(name)) return;
    this.seen.add(name);
    try {
      this.host.onSpeechStage?.(this, name);
    } catch {} // Instrumentation must not delay a stop.
  }

  isCancelled = (): boolean => this.cancelled;
  isActive(): boolean {
    return !this.finished;
  }
  hasBegun(): boolean {
    return this.began;
  }

  /** Audio written so far (ms). */
  writtenMs(): number {
    return (this.playedSamples / this.sampleRate) * 1000;
  }

  /**
   * Playback position in ms of audio (desktop), assuming Tauri plays what it's given at once and without a
   * break. Never past what was written: while the speakers wait for the next sentence, it stays at the end.
   */
  positionMs(): number {
    if (this.stoppedAt !== undefined) return this.stoppedAt;
    return this.began ? Math.max(0, Math.min(performance.now() - this.playStart, this.writtenMs())) : 0;
  }
  /** Speaking level 0..1 at the current playback position. */
  levelNow(): number {
    if (!this.began) return 0;
    const idx = Math.floor(this.positionMs() / ENVELOPE_MS);
    return this.envelope[idx] ?? 0;
  }

  private enqueue(chunk: string): void {
    this.stage("chunk");
    this.queue.push(chunk);
    // Have the voice start on a sentence that is waiting its turn, so it is ready when the one before ends: only the
    // next PREFETCH_AHEAD, so a reply cut short (a barge-in, "stop") hasn't fetched (and been billed for) the rest.
    const ahead = this.loop ? this.queue.length : this.queue.length - 1;
    if (ahead >= 1 && ahead <= PREFETCH_AHEAD) this.prefetch(chunk);
    this.kick();
  }

  private prefetch(raw: string): void {
    if (this.cancelled) return;
    const tts = this.host.pickTts(this);
    if (!tts?.prefetch || tts.remote) return;
    try {
      const v = resolveVoice(this.voice);
      const text = prepareChunk(raw, { british: v.accent === "gb", keepWords: true });
      if (text) tts.prefetch(text, v.id, this.speed, this.controller.signal);
    } catch {}
  }

  private kick(): void {
    if (this.wake) {
      const w = this.wake;
      this.wake = null;
      w();
    }
    if (!this.loop && (this.queue.length || this.ended)) {
      this.loop = this.run().catch((e) => {
        this.host.log.error("tts stream failed", { err: e });
      }).finally(() => this.finish());
    }
  }

  private async run(): Promise<void> {
    const v = resolveVoice(this.voice);
    for (;;) {
      if (this.cancelled) return;
      const raw = this.queue.shift();
      this.synthesizing = raw ?? "";
      // The sentence that just moved into the window is fetched while this one plays.
      const entering = this.queue[PREFETCH_AHEAD - 1];
      if (raw !== undefined && entering !== undefined) this.prefetch(entering);
      if (raw === undefined) {
        if (this.ended) break;
        await new Promise<void>((r) => (this.wake = r));
        continue;
      }
      let tts = this.host.pickTts(this);
      if (!tts) {
        this.host.log.warn("tts: no voice to speak with, dropping speech");
        this.cancel();
        return;
      }
      let text: string;
      try {
        text = prepareChunk(raw, { british: v.accent === "gb", keepWords: true });
      } catch (e) {
        // One odd sentence must not silence the rest of the reply.
        this.host.log.warn("tts: couldn't prepare a chunk; skipping it", { err: e, chars: raw.length });
        continue;
      }
      if (!text) continue;
      const tried = new Set<SpeechEngine>();
      for (;;) {
        tried.add(tts);
        const r = await this.say(tts, raw, text, v.id);
        if (r.ok === "cancelled" || this.cancelled) return;
        if (r.ok) {
          this.spoken.push(raw);
          this.metrics.synthMs += r.ms;
          this.metrics.chunks++;
          this.host.synthOk(this, tts);
          break;
        }
        this.host.log.error("tts synth failed", { err: r.err, text: text.slice(0, 80) });
        // Part of it was heard: saying it again in another voice would repeat it.
        if (r.heard || this.cancelled) break;
        const next = this.host.synthFailed(this, tts, r.err);
        if (!next || tried.has(next)) break;
        tts = next;
      }
    }
    if (this.cancelled) return;
    if (this.sink && !this.lastSentFinal) {
      // Final marker (empty WAV) when the last chunk went out before we knew it was last.
      this.sendWav(new Int16Array(0), this.sampleRate, true);
    }
    if (this.desktop && this.began) {
      this.host.audioOut.end(this.id);
      // Not from positionMs(), which stops at the end of the audio: this has to run out when the report never comes.
      const left = () => this.playStart + this.writtenMs() + PLAYED_GRACE_MS - performance.now();
      await this.host.waitPlayed(this.id, left, this.isCancelled);
    }
  }

  /** One sentence with one voice, passed on as its audio arrives. */
  private async say(tts: SpeechEngine, raw: string, text: string, voiceId: string): Promise<Attempt> {
    const sr = tts.sampleRate();
    this.sampleRate = sr;
    // Each sentence starts and ends with its own (varying) silence: trim it as the audio
    // streams in, and put a steady pause between sentences instead, chosen by how the previous one ended.
    // Another PC's voice arrives trimmed: trimming it again would only hold the audio back.
    const trim = tts.remote ? { push: (x: Float32Array) => x, end: () => new Float32Array(0) } : new StreamTrimmer(sr, { streamVoiced: true });
    const stress = this.conversational ? openingStress(raw, sr, this.speed) : null;
    const playout = new Playout(tts, this.controller.signal, this.conversational && this.desktop && (!this.began || this.positionMs() >= this.writtenMs()));
    const connected = !this.spoken.length && this.chunker.openingContinues;
    const pause = this.conversational ? phrasePause(connected ? "," : raw, this.speed) : pauseAfter(raw);
    let voiced = false;
    let out = Promise.resolve();
    const play = (x: Float32Array, end: boolean) => {
      if (!x.length && !end) return;
      if (stress) x = stress(x);
      if (x.length && !voiced) {
        this.stage("trimmed");
        voiced = true;
        x = this.withPause(x, sr);
      }
      const last = end && this.ended && this.queue.length === 0;
      const hold = playout.beforeOutput(x.length * 1000 / sr, end);
      if (hold) out = out.then(() => hold);
      const chunkMs = this.sinkChunkMs ?? (this.conversational ? playout.sinkMs() : SINK_CHUNK_MS);
      // A provider may keep streaming long after a sink has gone away.
      out = out.then(() => this.output(x, sr, text, end, last, chunkMs)).catch((err) => {
        if (this.cancelled) return;
        this.host.log.warn("tts output failed", { err });
        this.cancel();
      });
    };
    let res;
    try {
      this.stage("synth");
      res = await tts.synth(tts.remote ? raw : text, voiceId, this.speed, this.isCancelled, (piece) => {
        if (this.cancelled || !piece.length) return;
        this.stage("pcm");
        playout.packet(piece.length * 1000 / sr, performance.now());
        play(trim.push(piece), false);
      }, this.controller.signal);
      // Another PC that answers with no audio at all couldn't speak it.
      if (res && !this.cancelled && tts.remote && !res.samples.length) throw new Error("The other PC sent no audio for that sentence.");
    } catch (e) {
      if (this.cancelled) return { ok: "cancelled" };
      if (voiced) {
        play(trim.end(), true);
        await out;
        this.pendingPauseMs = pause;
      }
      return { ok: false, err: e, heard: voiced };
    }
    if (!res || this.cancelled) {
      await out;
      return { ok: "cancelled" };
    }
    play(trim.end(), true);
    await out;
    if (voiced) this.pendingPauseMs = pause;
    return { ok: true, ms: res.ms };
  }

  /** The owed pause in front of a sentence's first audio. */
  private withPause(x: Float32Array, sr: number): Float32Array {
    // A slow sentence or a tool may already have supplied the whole pause.
    const gap = this.conversational && this.began ? Math.max(0, performance.now() - this.playStart - this.writtenMs()) : 0;
    const pad = Math.round(((this.pendingPauseMs - gap) * sr) / 1000);
    this.leadSamples = Math.max(0, pad);
    if (pad <= 0) return x;
    const m = new Float32Array(pad + x.length);
    m.set(x, pad);
    return m;
  }

  private sendWav(pcm: Int16Array, sr: number, final: boolean): void {
    if (pcm.length) this.stage("output");
    this.lastSentFinal = final;
    try {
      this.sink!({ seq: this.seq++, final, sampleRate: sr, wav: wavFromInt16(pcm, sr) });
    } catch (e) {
      this.host.log.error("tts chunk sink failed", { err: e });
    }
  }

  /** Keep the first conversational WAV short even when synthesis returns the whole line at once.
   * Respect explicitly requested batching and the old defaults for previews and other callers. */
  private writeWav(samples: Float32Array, sr: number, end: boolean, last: boolean, chunkMs: number): void {
    const adaptive = this.conversational && this.sinkChunkMs === undefined;
    let offset = 0;
    do {
      const limit = Math.max(1, Math.round(sr * chunkMs / 1000));
      const take = adaptive ? Math.min(samples.length - offset, Math.max(0, limit - this.sinkLen)) : samples.length;
      if (take) {
        this.sinkBuf.push(samples.subarray(offset, offset + take));
        this.sinkLen += take;
        offset += take;
      }
      if (!this.sinkLen || (!end && this.sinkLen < limit)) return;
      const all = new Float32Array(this.sinkLen);
      let at = 0;
      for (const b of this.sinkBuf) {
        all.set(b, at);
        at += b.length;
      }
      this.sinkBuf = [];
      this.sinkLen = 0;
      this.sendWav(floatToInt16(all), sr, last && offset === samples.length);
    } while (offset < samples.length && !this.cancelled);
  }

  /** Pass on a piece of a sentence; endOfSentence with the last piece (possibly empty). */
  private async output(samples: Float32Array, sr: number, text: string, endOfSentence: boolean, isLast: boolean, chunkMs: number): Promise<void> {
    if (this.cancelled) return;
    if (samples.length) {
      if (this.metrics.firstAudioMs === undefined) this.metrics.firstAudioMs = performance.now() - this.t0;
      this.metrics.audioMs += (samples.length / sr) * 1000;
    }
    if (this.sink) return this.writeWav(samples, sr, endOfSentence, isLast, chunkMs);
    if (!this.desktop) return;
    if (samples.length) {
      if (!this.began) {
        await this.host.acquirePlayback(this);
        if (this.cancelled) return;
        this.began = true;
        this.host.audioOut.begin(this.id, sr);
        this.playStart = performance.now();
        this.host.onSpeakingStart(this);
      } else {
        // The speakers ran dry before this piece (waiting on a tool, or on a slow sentence): it starts
        // playing now, so the clock skips the gap.
        const gap = performance.now() - (this.playStart + this.writtenMs());
        if (gap > 0) this.playStart += gap;
      }
      // Timeline + level envelope.
      const lead = Math.min(this.leadSamples, samples.length);
      this.leadSamples = 0;
      const startMs = ((this.playedSamples + lead) / sr) * 1000;
      const endMs = ((this.playedSamples + samples.length) / sr) * 1000;
      if (this.openEntry) this.openEntry.endMs = endMs;
      else {
        this.synthesizing = "";
        this.openEntry = { startMs, endMs, text };
        this.timeline.push(this.openEntry);
      }
      this.appendEnvelope(samples, sr);
      // ≤100 ms pieces.
      const pcm = floatToInt16(samples);
      const piece = Math.floor(sr / 10);
      for (let i = 0; i < pcm.length; i += piece) {
        if (this.cancelled) return;
        if (i === 0) this.stage("output");
        this.host.audioOut.write(this.id, int16ToBuffer(pcm.subarray(i, Math.min(pcm.length, i + piece))));
      }
      this.playedSamples += pcm.length;
    }
    if (endOfSentence) this.openEntry = null;
  }

  private appendEnvelope(samples: Float32Array, sr: number): void {
    const win = Math.round((sr * ENVELOPE_MS) / 1000);
    let x = samples;
    if (this.envCarry && this.envCarry.length) {
      const m = new Float32Array(this.envCarry.length + samples.length);
      m.set(this.envCarry);
      m.set(samples, this.envCarry.length);
      x = m;
    }
    let i = 0;
    for (; i + win <= x.length; i += win) this.envelope.push(levelFromRms(rms(x, i, i + win)));
    this.envCarry = x.slice(i);
  }

  private finish(): void {
    if (this.finished) return;
    this.finished = true;
    if (this.desktop) {
      try {
        this.host.onSpeakingEnd(this);
      } catch (e) {
        this.host.log.error("tts end handler failed", { err: e });
      }
    }
    this.resolveDone();
  }
}
