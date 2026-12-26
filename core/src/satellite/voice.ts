/**
 * The main PC's voice, for a paired PC with no Google key of its own.
 *
 * Each sentence goes to the main PC as "voice.speak", the call a phone uses, and comes back as
 * tts.chunk WAV pieces. The local voice pipeline plays them as it plays its own voice, so the
 * overlay, the level meter, barge-in and Esc all work the same. When a sentence fails here (the main PC
 * can't be reached, or sends no audio), the pipeline says it with this PC's Windows voice instead.
 */
import type { BorrowedVoice } from "../voice/types.ts";
import { int16FromWav, int16ToFloat, resampleLinear } from "../voice/audio.ts";

/** The voice's rate (24 kHz). Audio at another rate is resampled to it. */
const SAMPLE_RATE = 24000;
/**
 * The main PC's voice is a web request (well under a second); its own Google wait is 8 s at most. Past
 * this, the sentence has failed, and this PC says it with its own Windows voice instead of sitting silent.
 */
const FIRST_AUDIO_MS = 20_000;
const NEXT_AUDIO_MS = 15_000;
/** Small chunks, so a sentence starts playing as soon as the main PC has its first sounds. */
const CHUNK_MS = 150;
/** A chunk is well under a second of audio; anything near this size isn't one. */
const MAX_WAV_BASE64 = 8 * 1024 * 1024;

interface Chunk {
  streamId: string;
  seq?: number;
  final: boolean;
  wavBase64: string;
}

export interface MainVoiceDeps {
  /** This PC is paired to a main PC. */
  paired(): boolean;
  mainName(): string;
  /** An RPC on the main PC; rejects when it can't be reached. */
  call<T>(method: string, params: unknown, timeoutMs?: number): Promise<T>;
}

export class MainVoice implements BorrowedVoice {
  /** The main PC prepares the text and trims the audio, as it does for a phone. */
  readonly remote = true;
  private readonly streams = new Map<string, { take(c: Chunk): void; fail(why: string): void }>();
  /** voice.speak calls whose stream id hasn't come back yet. */
  private asking = 0;
  private generation = 0;
  /** Chunks that arrived ahead of their call's answer (both can sit in one network read). */
  private readonly early = new Map<string, Chunk[]>();

  constructor(private d: MainVoiceDeps) {}

  available(): boolean {
    return this.d.paired();
  }

  sampleRate(): number {
    return SAMPLE_RATE;
  }

  /** A tts.chunk event from the main PC. */
  onChunk(data: unknown): void {
    const c = data as Partial<Chunk> | null;
    if (!c || typeof c.streamId !== "string" || !c.streamId || c.streamId.length > 100) return;
    if (typeof c.wavBase64 !== "string" || c.wavBase64.length > MAX_WAV_BASE64) return;
    const chunk: Chunk = { streamId: c.streamId, seq: c.seq, final: c.final === true, wavBase64: c.wavBase64 };
    const s = this.streams.get(chunk.streamId);
    if (s) return s.take(chunk);
    if (!this.asking) return; // a stream that was cancelled here
    const held = this.early.get(chunk.streamId);
    if (held) {
      if (held.length < 64) held.push(chunk);
    } else if (this.early.size < 8) this.early.set(chunk.streamId, [chunk]);
  }

  /** The link dropped: sentences in flight end now instead of waiting out their timeout. */
  linkDown(why: string): void {
    this.generation++;
    for (const s of [...this.streams.values()]) s.fail(why);
    this.early.clear();
  }

  async synth(text: string, voiceId: string, speed: number, isCancelled: () => boolean, onPiece?: (samples: Float32Array) => void, signal?: AbortSignal) {
    if (signal?.aborted || isCancelled()) return null;
    const t0 = performance.now();
    const generation = this.generation;
    let streamId: unknown;
    let early: Chunk[] = [];
    this.asking++;
    try {
      streamId = (await this.d.call<{ streamId?: unknown }>("voice.speak", { text, voice: voiceId, speed, chunkMs: CHUNK_MS }))?.streamId;
      // Disconnection between the RPC answer and this continuation bypasses the streams map.
      if (generation !== this.generation) throw new Error(`${this.d.mainName()} disconnected while starting the voice.`);
      if (typeof streamId === "string") early = this.early.get(streamId) ?? [];
    } finally {
      if (--this.asking === 0) this.early.clear();
      else if (typeof streamId === "string") this.early.delete(streamId);
    }
    if (typeof streamId !== "string" || !streamId) throw new Error(`${this.d.mainName()} didn't start speaking.`);
    const id = streamId;
    return new Promise<{ samples: Float32Array; sampleRate: number; ms: number } | null>((resolve, reject) => {
      const parts: Float32Array[] = [];
      let next = 0;
      let timer: NodeJS.Timeout | undefined;
      let over = false;
      const finish = (end: () => void) => {
        if (over) return;
        over = true;
        clearTimeout(timer);
        clearInterval(poll);
        signal?.removeEventListener("abort", cancel);
        this.streams.delete(id);
        end();
      };
      const wait = (ms: number) => {
        clearTimeout(timer);
        timer = setTimeout(() => finish(() => reject(new Error(`${this.d.mainName()} stopped sending the voice.`))), ms);
        timer.unref?.();
      };
      // Cancelled here (another preview, Esc, a new question): the main PC is told to stop the sentence too,
      // so its voice is free for the next one. An older main PC doesn't know the call and just finishes it.
      const cancel = () =>
        finish(() => {
          void this.d.call("voice.cancel", { streamId: id }).catch(() => {});
          resolve(null);
        });
      const poll = signal ? undefined : setInterval(() => {
        if (isCancelled()) cancel();
      }, 25);
      poll?.unref?.();
      if (signal?.aborted || isCancelled()) return cancel();
      signal?.addEventListener("abort", cancel, { once: true });
      const take = (c: Chunk) => {
        if (over) return;
        if (isCancelled()) return cancel();
        if (c.seq !== undefined) {
          if (c.seq < next) return;
          if (c.seq !== next) return finish(() => reject(new Error(`${this.d.mainName()} skipped part of the voice.`)));
          next++;
        }
        const wav = int16FromWav(Buffer.from(c.wavBase64, "base64"));
        if (wav?.pcm.length) {
          const f = resampleLinear(int16ToFloat(wav.pcm), wav.sampleRate, SAMPLE_RATE);
          parts.push(f);
          onPiece?.(f);
        }
        if (over) return;
        if (!c.final) return wait(NEXT_AUDIO_MS);
        finish(() => {
          const samples = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
          let o = 0;
          for (const p of parts) {
            samples.set(p, o);
            o += p.length;
          }
          resolve({ samples, sampleRate: SAMPLE_RATE, ms: performance.now() - t0 });
        });
      };
      this.streams.set(id, { take, fail: (why) => finish(() => reject(new Error(why))) });
      wait(FIRST_AUDIO_MS);
      for (const c of early) take(c);
    });
  }
}
