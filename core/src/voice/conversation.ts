import type { VoiceDiagnostics } from "@jarvis/protocol";
import { dateChange } from "./corrections.ts";
import type { LatencyEvent, TranscriptPlan, VoiceStage, VoiceTuning } from "./realtime.ts";

const clamp = (x: number, low: number, high: number) => Math.min(high, Math.max(low, x));

/** Learn only from completed directed turns on this device. No words or audio survive a turn. */
export class ConversationRhythm {
  private pause = 0;
  private pace = 300;
  private decodeMs = 90;
  private samples = 0;

  observe(words: number, voicedMs: number, pauseMs: number): void {
    if (words < 2 || voicedMs < 180) return;
    const weight = this.samples++ < 3 ? 0.45 : 0.2;
    this.pace += weight * (clamp(voicedMs / words, 135, 600) - this.pace);
    // Track habitual pauses but don't adapt the mic to one particularly long hesitation.
    this.pause += weight * (clamp(pauseMs - 140, 0, 450) - this.pause);
  }

  decoded(ms: number): void {
    if (Number.isFinite(ms) && ms > 0) this.decodeMs += 0.35 * (clamp(ms, 25, 750) - this.decodeMs);
  }

  partialMs(t: VoiceTuning): number {
    // Limit decoder occupancy on slow CPUs. Fast speakers benefit from more frequent revisions.
    return t.adaptive ? Math.round(clamp(Math.max(t.partialMs + (this.pace - 300) * 0.4, 2.6 * this.decodeMs), 330, 1450)) : t.partialMs;
  }

  pauseMs(): number {
    return Math.round(clamp(this.pause * 0.55 + (this.pace - 300) * 0.24, -28, 245));
  }

  guard(t: VoiceTuning, plan: TranscriptPlan, margin: number, localLight = false, interrupted = false): number {
    if (!t.adaptive) return t.settleMs + margin + plan.correctionMs;
    const adjustment = this.pauseMs();
    if (t.earlyDecode) {
      // Only a complete local on/off plan qualifies. Leave a full 400 ms for a
      // correction plus a detector frame, including in noisy rooms.
      if (!plan.unfinished && localLight && t.lightGuardMs)
        return Math.max(432, t.lightGuardMs) - t.minSilenceMs + Math.max(0, adjustment);
      if (!plan.unfinished && interrupted && dateChange(plan.text)) return Math.max(64, 96 + adjustment - t.minSilenceMs);
      // Keep the previous total silence for unclassified utterances. Only let
      // questions use the shorter delay when there is no action to correct.
      if (!plan.unfinished && !plan.correctionMs && /^(?:who|what|when|where|why|how|is|are|will|does|did)\b/i.test(plan.text)) {
        return Math.max(96, 160 + adjustment - t.minSilenceMs) + margin;
      }
      if (!plan.correctionMs) return Math.max(96, 256 + adjustment - t.minSilenceMs) + margin;
    }
    // Do not learn away the protection against corrections after e.g. an alarm time.
    if (plan.correctionMs) return Math.max(t.settleMs + plan.correctionMs, 465 - t.minSilenceMs) + margin + Math.max(0, adjustment);
    const question = /^(?:what|when|where|who|how|why|is|are|will|can)\b/i.test(plan.text);
    return Math.max(72, t.settleMs + adjustment - (question && !plan.unfinished ? 36 : 0)) + margin;
  }
}

/** An amplitude rise can only change playback gain. Actual cancellation requires a transcript.
 * Match a speech onset against the residual room sound, ignoring the initial echo burst. */
export class PlaybackDucker {
  private floor = 0;
  private highMs = 0;
  private lowMs = 0;
  private onAt = -Infinity;
  private armed = true;
  get on(): boolean { return Number.isFinite(this.onAt); }

  reject(): void {
    this.onAt = -Infinity;
    this.armed = false;
    this.highMs = this.lowMs = 0;
  }

  frame(level: number, ms: number, age: number, now: number): boolean {
    const threshold = Math.max(age < 230 ? 0.076 : 0.029, this.floor * 1.65);
    const high = level >= threshold;
    if (!this.on && (!high || age < 180)) this.floor += (level - this.floor) * (level > this.floor ? 0.19 : 0.08);
    this.highMs = high ? this.highMs + ms : 0;
    this.lowMs = high ? 0 : this.lowMs + ms;
    if (this.lowMs >= 100) this.armed = true;
    if (this.armed && !this.on && this.highMs >= 32) {
      this.onAt = now;
      this.armed = false;
    }
    if (this.on && (now - this.onAt >= 650 || this.lowMs >= 140)) this.onAt = -Infinity;
    return this.on;
  }
}

const intervals: [string, VoiceStage, VoiceStage][] = [
  ["First partial", "vad", "partial"],
  ["Recognition queue", "endpoint", "decodeStart"],
  ["Final decode", "decodeStart", "decoded"],
  ["End check", "decoded", "final"],
  ["Memory recall", "recall", "recalled"],
  ["First model text", "model", "delta"],
  ["Text buffering", "delta", "chunk"],
  ["First speech packet", "synth", "pcm"],
  ["Playback queue", "pcm", "output"],
  ["Endpoint to audio sent", "endpoint", "output"],
  ["Interruption check", "verify", "verified"],
  ["Verified to stop", "verified", "flushed"],
];

type Counts = Pick<VoiceDiagnostics, "turns" | "interruptions" | "ducks" | "errors" | "empty" | "disconnected" | "filtered">;
const counts = (): Counts => ({ turns: 0, interruptions: 0, ducks: 0, errors: 0, empty: 0, disconnected: 0, filtered: 0 });
export class VoiceStats {
  private rows = new Map<number, Partial<Record<VoiceStage, number>>>();
  totals = counts();

  reset(): void {
    this.rows.clear();
    this.totals = counts();
  }

  note(e: LatencyEvent): void {
    if (e.stage === "capture") {
      if (this.rows.size >= 100) this.rows.delete(this.rows.keys().next().value!);
      this.rows.set(e.id, {});
    }
    const r = this.rows.get(e.id);
    if (!r) return;
    if (e.stage === "endpoint") {
      delete r.decoded;
      delete r.decodeStart;
    }
    r[e.stage] = e.atMs;
    switch (e.stage) {
      case "final": this.totals.turns++; break;
      case "flushed": this.totals.interruptions++; break;
      case "empty": this.totals.empty++; break;
      case "error": this.totals.errors++; break;
      case "filtered": this.totals.filtered++; break;
    }
  }

  report(enrolled: boolean, partialMs: number, pauseMs: number): VoiceDiagnostics {
    const rows = [...this.rows.values()];
    return { ...this.totals, enrolled, partialMs, pauseMs, intervals: intervals.flatMap(([label, a, b]) => {
      const v = rows.flatMap(r => r[a] != null && r[b] != null && r[b]! >= r[a]! ? [r[b]! - r[a]!] : []).sort((x, y) => x - y);
      const pct = (p: number) => Math.round(v[Math.ceil(v.length * p) - 1]);
      return v.length ? [{ label, n: v.length, median: pct(0.5), p95: pct(0.95) }] : [];
    }) };
  }
}
