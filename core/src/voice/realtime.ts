/** Desktop turn timing. The replay runner varies these without changing the user's settings. */
import { matchTask, type TaskMatch } from "@jarvis/protocol";
import type { SpeechStage } from "./speech.ts";
import { endsMidThought } from "./text.ts";

export interface VoiceTuning {
  minSpeechMs: number;
  minSilenceMs: number;
  talkOverMs: number;
  settleMs: number;
  partialMs: number;
  adaptive?: boolean;
  /** Begin the full local pass at a shorter VAD release. Dispatch still waits for a separate guard. */
  earlyDecode?: boolean;
  lightGuardMs?: number;
}
export const LIVE_TUNING: Readonly<VoiceTuning> = {
  minSpeechMs: 96, minSilenceMs: 32, talkOverMs: 34, settleMs: 128, partialMs: 396, adaptive: true,
  earlyDecode: true, lightGuardMs: 432,
};

export type VoiceStage =
  | "capture" | "vad" | "partialStart" | "partial" | "endpoint" | "decodeStart" | "decoded" | "final"
  | "dispatch" | "recall" | "recalled" | "model" | "delta" | "modelDone"
  | SpeechStage | "played" | "verify" | "verified" | "flushed" | "barge" | "dropped" | "timeout"
  | "duck" | "restored" | "empty" | "error" | "filtered" | "prewarm" | "localPrepare";

export interface LatencyEvent {
  id: number;
  stage: VoiceStage;
  atMs: number;
  elapsedMs: number;
}

/** In-memory only. A capture can be queued behind another turn, so pass its clock with the turn. */
export class VoiceLatency {
  private readonly start = performance.now();
  private readonly marks = new Map<VoiceStage, number>();

  constructor(readonly id: number, private readonly report: (event: LatencyEvent) => void) {
    this.mark("capture");
  }

  mark(stage: VoiceStage): void {
    if (this.marks.has(stage)) return;
    const atMs = performance.now();
    this.marks.set(stage, atMs);
    try {
      this.report({ id: this.id, stage, atMs, elapsedMs: Math.round(atMs - this.start) });
    } catch {} // A broken diagnostics sink must never lose a turn.
  }

  /** A pause followed by more speech invalidates this endpoint, including its decoder timings. */
  resume(): void {
    for (const key of ["endpoint", "decodeStart", "decoded", "localPrepare"] as const) this.marks.delete(key);
  }
}

/**
 * Near-end energy after acoustic cancellation. Learn the background only outside neural speech.
 * Fast fall, slow rise, a bounded floor and separate start/release thresholds keep an isolated click
 * from raising the threshold over a quiet speaker. Energy alone can delay an endpoint, never start a turn.
 */
export class AdaptiveActivity {
  private floor = -64;
  private frames = 0;
  private above = 0;
  private below = 0;
  private power = 0;
  private n = 0;
  private active = false;
  private lastActive = -Infinity;
  private lastRise = -Infinity;

  push(samples: Float32Array, neuralSpeech: boolean, now: number): void {
    // Fixed 10 ms windows independent of socket framing, including the 256-sample AEC blocks.
    for (const sample of samples) {
      this.power += sample * sample;
      if (++this.n < 160) continue;
      const db = 10 * Math.log10(Math.max(1e-10, this.power / this.n));
      this.power = this.n = 0;
      if (!neuralSpeech) {
        const target = Math.max(-80, Math.min(-32, db));
        const alpha = target < this.floor ? 0.12 : this.frames < 20 ? 0.09 : 0.012;
        this.floor += alpha * (target - this.floor);
        this.frames++;
      }
      const voiced = db > Math.max(-56, this.floor + (this.active ? 4 : 8));
      this.above = voiced ? this.above + 10 : 0;
      this.below = voiced ? 0 : this.below + 10;
      if (voiced) this.lastRise = now;
      if (this.above >= 30) this.active = true;
      if (this.below >= 40) this.active = false;
      if (this.active && voiced) this.lastActive = now;
    }
  }

  recent(now: number, ms: number): boolean {
    return now - this.lastActive <= ms;
  }

  /** A single new frame is enough to wait for neural confirmation at the edge of a pause. */
  rising(now: number): boolean {
    return this.above > 0 && now - this.lastRise <= 40;
  }

  /** Noisier rooms need slightly longer evidence before a short pause is treated as a turn. */
  marginMs(): number {
    return Math.round(Math.max(0, Math.min(100, (this.floor + 52) * 5)));
  }
}

/** Bounded rolling windows for Parakeet (offline, local). Only the final pass sees the entire utterance.
 * Stitch on a word overlap, replacing the unstable suffix. Never dispatch the stitched hypothesis. */
export class LiveTranscript {
  private last = "";
  private offset = 0;
  private prefix = "";
  plan?: TranscriptPlan;

  /** Move in two-second steps, with at least 3 s overlap at normal cadence. */
  window(audio: Float32Array): { samples: Float32Array; offset: number } {
    const offset = Math.max(0, Math.ceil((audio.length - 80_000) / 32_000) * 32_000);
    return { samples: audio.slice(offset), offset };
  }

  accept(text: string, offset: number): string | null {
    if (!text) return null;
    if (offset > this.offset) {
      const old = this.last.split(/\s+/);
      const key = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
      const words = text.split(/\s+/).slice(0, 12).map(key);
      let best = 0, cut = -1;
      for (let i = Math.max(0, old.length - 32); i < old.length; i++) {
        let n = 0;
        while (n < words.length && i + n < old.length && key(old[i + n]) === words[n]) n++;
        if (n >= 2 && n >= best) { best = n; cut = i; }
      }
      // A clipped first word or a revision may make the overlap ambiguous. Display the live
      // window by itself rather than inventing or duplicating words.
      this.prefix = cut > 0 ? old.slice(0, cut).join(" ") + " " : "";
      this.offset = offset;
    }
    const next = this.prefix + text;
    if (next === this.last) return null;
    this.last = next;
    this.plan = planTranscript(next);
    return next;
  }
}

export interface TranscriptPlan {
  text: string;
  unfinished: boolean;
  correctionMs: number;
  task: TaskMatch;
}

/** Pure, reversible speculation only. No prompt, memory access, tools, or provider requests. */
export function planTranscript(text: string): TranscriptPlan {
  return {
    text,
    unfinished: endsMidThought(text) || /\b(?:actually|i mean|make that|sorry|no wait)[.,…]*$/i.test(text),
    // A correction after a value ("six … no, seven") is especially costly to cut off.
    correctionMs: /\b(?:set|schedule|remind|call|send|book|cancel|delete|pay|order|change|move|add|remove|turn|switch(?! to\b)|enable|disable|buy|transfer|unlock|lock|start|dim|shut|post|reply|email)\b/i.test(text) ? 120 : 0,
    task: matchTask(text),
  };
}

/** Short, explicit control words can interrupt. Backchannels shouldn't shut down the reply. */
export function interrupts(text: string): boolean {
  const words = text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];
  const t = words.join(" ");
  return /^(?:stop|cancel|wait|pause|enough|quiet|skip|nevermind|actually)$/.test(t) ||
    (words.length >= 2 && !/^(?:uh huh|mm hmm|oh okay|all right|i see|yeah yeah|okay okay|go on|keep going)$/.test(t));
}
