import type { Logger } from "../util/log.ts";
import { PsWorker } from "../util/psworker.ts";
import { isEchoOf } from "./aec.ts";
import { floatToInt16, int16ToBuffer } from "./audio.ts";
import type { AudioOut } from "./types.ts";
import { WindowsTts, type FallbackVoice } from "./windows.ts";

export const THINKING_LINE = "I’m thinking about this one for a moment.";
const DELAY_MS = 2000;
const words = (s: string) => s.toLowerCase().replace(/[’']/g, "").replace(/[^a-z0-9]+/g, " ").trim();
const phrase = ` ${words(THINKING_LINE)} `;

/** A one-shot local progress cue, independent of the reply's speech queue and latency clock.
 * The actual answer always takes the speakers immediately, even halfway through the cue. */
export class ThinkingStatus {
  private readonly voice: FallbackVoice | null;
  private readonly ownsVoice: boolean;
  private readonly seen = new WeakSet<AbortSignal>();
  private cached?: { voiceId: string; speed: number; pcm: Buffer; rate: number };
  private cancel?: () => void;
  private playingId?: string;
  private sequence = 0;
  private spoken = false;
  private echoUntil = -Infinity;

  constructor(private readonly out: AudioOut, private readonly log: Logger, fallback?: FallbackVoice | null) {
    // Use a separate, idle-expiring PowerShell worker. A cold start for this line must never
    // queue real synthesis behind it. Injected offline engines (including null) stay in-process.
    this.ownsVoice = fallback === undefined;
    this.voice = fallback === undefined ? new WindowsTts(log, { ps: new PsWorker({ idleMs: 2000, log }) }) : fallback;
  }

  get playing(): boolean { return !!this.playingId; }
  get replacesTone(): boolean { return !!this.cancel || this.spoken; }

  /** Ignore short prefixes too: a verification decode can hear only "I'm thinking". */
  echo(text: string, since: number): boolean {
    if (since > this.echoUntil) return false;
    const fragment = words(text);
    // A one-word answer ("one") or explicit "stop thinking about this" still belongs to the user.
    if (!fragment.includes(" ") || /^(?:stop|cancel|pause|wait|no|actually)\b/.test(fragment)) return false;
    return phrase.includes(` ${fragment} `) || isEchoOf(text, [THINKING_LINE]);
  }

  beforeBegin(id: string): void {
    if (this.playingId !== id) this.stop();
  }

  stop(): void {
    this.cancel?.();
  }

  dispose(): void {
    this.stop();
    if (this.ownsVoice) this.voice?.dispose?.();
  }

  arm(turn: AbortSignal | undefined, voiceId: string, speed: number, allowed: () => boolean): void {
    if (turn && this.seen.has(turn)) return;
    this.stop();
    this.spoken = false;
    if (!turn || turn.aborted || !this.voice?.available() || this.voice.remote || !allowed()) return;
    this.seen.add(turn);
    const id = `thinking_${++this.sequence}`;
    const controller = new AbortController();
    const { signal } = controller;
    let off: (() => void) | undefined;
    let timer: NodeJS.Timeout;
    const cancel = () => {
      if (signal.aborted) return;
      this.cancel = undefined;
      clearTimeout(timer);
      turn.removeEventListener("abort", cancel);
      controller.abort();
      try { off?.(); } catch {}
      if (this.playingId === id) {
        this.playingId = undefined;
        this.echoUntil = Date.now() + 1000;
        try { this.out.stop(); } catch {}
      }
    };
    this.cancel = cancel;
    turn.addEventListener("abort", cancel, { once: true });
    // Render while waiting. Only this fixed sentence goes to the local engine.
    const clip = this.render(this.voice, voiceId, speed, signal).catch(e => {
      if (!signal.aborted) this.log.debug("voice: local thinking cue unavailable", { err: e });
      return null;
    });
    timer = setTimeout(async () => {
      const audio = await clip;
      if (signal.aborted) return;
      try {
        if (!audio || !allowed()) return cancel();
        const { pcm, rate } = audio;
        off = this.out.onPlayed(played => {
          if (played !== id || this.playingId !== id) return;
          this.playingId = undefined;
          this.echoUntil = Date.now() + 1000;
          cancel();
        });
        this.spoken = true;
        this.playingId = id;
        const duration = pcm.length * 500 / rate;
        this.echoUntil = Date.now() + duration + 1000;
        timer = setTimeout(cancel, duration + 2000);
        timer.unref?.();
        this.out.begin(id, rate);
        const size = Math.max(1, Math.floor(rate / 10)) * 2;
        for (let i = 0; !signal.aborted && i < pcm.length; i += size) this.out.write(id, pcm.subarray(i, i + size));
        if (!signal.aborted) this.out.end(id);
      } catch (e) {
        cancel();
        this.log.debug("voice: local thinking cue failed", { err: e });
      }
    }, DELAY_MS);
    timer.unref?.();
  }

  private async render(tts: FallbackVoice, voiceId: string, speed: number, signal: AbortSignal) {
    if (this.cached?.voiceId === voiceId && this.cached.speed === speed) return this.cached;
    const result = await tts.synth(THINKING_LINE, voiceId, speed, () => signal.aborted, undefined, signal);
    if (signal.aborted || !result?.samples.length || !(result.sampleRate > 0)) return null;
    this.cached = { voiceId, speed, pcm: int16ToBuffer(floatToInt16(result.samples)), rate: result.sampleRate };
    return this.cached;
  }
}
