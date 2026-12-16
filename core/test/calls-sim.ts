/**
 * A simulated phone call for tests: the far end is a scripted person whose lines are fed to Argus as audio,
 * and who "hears" what Argus plays. Two flavours of speech:
 *   • fakeVoice(): deterministic stand-ins (each scripted line is a block of constant amplitude that the fake
 *     VAD/STT decode back to its text), for fast unit tests;
 *   • real engines (Silero VAD, Parakeet, Kokoro) plugged in by calls-real.test.ts.
 * Nothing here dials a phone or plays a sound on the PC.
 */
import { CALL_SR, type CallAudio, type CallLineControl, type CallVad, type CallVoice } from "../src/calls/session.ts";

// ───────────── fake speech engines ─────────────

const BASE = 3000;
const STEP = 40;

/** Registry of fake utterances: id ↔ text. */
export class FakeSpeech {
  texts: string[] = [];
  encode(text: string): Int16Array {
    const id = this.texts.push(text) - 1;
    const words = text.split(/\s+/).length;
    const n = Math.round(CALL_SR * Math.max(0.5, words * 0.18));
    return new Int16Array(n).fill(BASE + id * STEP);
  }
  decode(samples: Float32Array): string {
    const vals: number[] = [];
    for (let i = 0; i < samples.length; i += 37) {
      const v = Math.round(Math.abs(samples[i]!) * 32768);
      if (v > BASE / 2) vals.push(v);
    }
    if (!vals.length) return "";
    vals.sort((a, b) => a - b);
    const id = Math.round((vals[Math.floor(vals.length / 2)]! - BASE) / STEP);
    return this.texts[id] ?? "";
  }
}

/** Energy VAD with Silero-like behaviour: 0.2 s to start, 0.35 s hangover to stop. */
class FakeVad implements CallVad {
  private total = 0;
  private speech = false;
  private run = 0;
  private quiet = 0;
  constructor(private on: (s: boolean, at: number) => void) {}
  push(pcm: Int16Array): void {
    for (let i = 0; i < pcm.length; i += 320) {
      const frame = pcm.subarray(i, i + 320);
      let sum = 0;
      for (const v of frame) sum += Math.abs(v);
      const loud = sum / Math.max(1, frame.length) > 500;
      this.total += frame.length;
      if (loud) {
        this.run += frame.length;
        this.quiet = 0;
        if (!this.speech && this.run >= 0.2 * CALL_SR) {
          this.speech = true;
          this.on(true, this.total);
        }
      } else {
        this.run = 0;
        this.quiet += frame.length;
        if (this.speech && this.quiet >= 0.35 * CALL_SR) {
          this.speech = false;
          this.on(false, this.total);
        }
      }
    }
  }
  close(): void {}
}

export function fakeVoice(speech: FakeSpeech, spoken: string[]): CallVoice {
  return {
    async createVad(on) {
      return new FakeVad(on);
    },
    async transcribe(samples) {
      await new Promise((r) => setTimeout(r, 5));
      return speech.decode(samples);
    },
    async synth(text) {
      spoken.push(text);
      const n = Math.round(CALL_SR * Math.max(0.3, text.split(/\s+/).length * 0.12));
      return { pcm: new Int16Array(n).fill(700), sampleRate: CALL_SR };
    },
  };
}

// ───────────── the far end ─────────────

export interface Step {
  /** What the person says (fed as audio). */
  say?: string;
  /** Raw audio instead of `say` (e.g. a voicemail beep). */
  audio?: Int16Array;
  /** When: "answer" = when the call connects; "reply" = once Argus has finished speaking; "barge" = while Argus is talking. */
  when: "answer" | "reply" | "barge";
  /** Extra wait first (wall ms). */
  delayMs?: number;
  /** Hang up after this step. */
  hangup?: boolean;
}

export interface SimOptions {
  /** Audio is fed this many times faster than real time. */
  speed?: number;
  /** How long it rings before someone answers (wall ms); never = nobody answers. */
  answerAfterMs?: number | "never";
  steps: Step[];
  encode(text: string): Int16Array;
}

/** The phone line + call audio of a simulated call. */
export class SimCall implements CallAudio, CallLineControl {
  onFar: (pcm: Int16Array) => void = () => {};
  onLost: (why: string) => void = () => {};
  dialled = 0;
  hungUp = 0;
  flushes = 0;
  opened = false;
  closed = false;
  openError: string | null = null;
  /** Argus's speech as heard by the far end: [startWall, endWall]. */
  heard: { at: number; ms: number }[] = [];
  /** Wall time each far-end line finished playing. */
  saidEnds: number[] = [];
  private queue: Int16Array[] = [];
  private pump: NodeJS.Timeout | null = null;
  private jarvisUntil = 0;
  private ended = false;
  private speaking = false;
  private readonly speed: number;

  constructor(private o: SimOptions) {
    this.speed = o.speed ?? 4;
  }

  // CallAudio
  async open(): Promise<void> {
    if (this.openError) throw new Error(this.openError);
    this.opened = true;
    const frame = CALL_SR / 50; // 20 ms
    const tickMs = 20 / this.speed;
    // Feed by the wall clock (timers on Windows tick at ~15.6 ms), like the desktop bridge does.
    const t0 = Date.now();
    let sent = 0;
    this.pump = setInterval(() => {
      if (this.closed) return;
      const due = Math.floor(((Date.now() - t0) * this.speed * CALL_SR) / 1000);
      while (sent + frame <= due && !this.closed) {
        const out = new Int16Array(frame);
        let filled = 0;
        while (filled < frame && this.queue.length) {
          const head = this.queue[0]!;
          const n = Math.min(frame - filled, head.length);
          out.set(head.subarray(0, n), filled);
          filled += n;
          if (n === head.length) this.queue.shift();
          else this.queue[0] = head.subarray(n);
        }
        if (this.speaking && !this.queue.length) {
          this.speaking = false;
          this.saidEnds.push(Date.now());
        }
        sent += frame;
        this.onFar(out);
      }
    }, tickMs);
  }
  async close(): Promise<void> {
    this.closed = true;
    if (this.pump) clearInterval(this.pump);
  }
  play(pcm: Int16Array, sampleRate: number): void {
    const ms = (pcm.length / sampleRate) * 1000;
    const start = Math.max(Date.now(), this.jarvisUntil);
    this.jarvisUntil = start + ms;
    this.heard.push({ at: start, ms });
  }
  flush(): void {
    this.flushes++;
    this.jarvisUntil = Date.now();
  }

  // CallLineControl
  async dial(): Promise<void> {
    this.dialled++;
    const a = this.o.answerAfterMs ?? 300;
    if (a === "never") return;
    setTimeout(() => void this.drive(), a);
  }
  async hangup(): Promise<void> {
    this.hungUp++;
    this.ended = true;
  }
  async status(): Promise<"active" | "idle" | "unknown"> {
    return this.ended ? "idle" : "active";
  }

  /** The far end hangs up by itself. */
  hangUpRemote(): void {
    this.ended = true;
  }

  jarvisTalking(): boolean {
    return Date.now() < this.jarvisUntil;
  }

  private say(step: Step): void {
    const pcm = step.audio ?? this.o.encode(step.say ?? "");
    this.queue.push(new Int16Array(CALL_SR / 10), pcm); // 100 ms lead-in
    this.speaking = true;
    if (step.hangup) {
      const ms = ((pcm.length + CALL_SR / 10) / CALL_SR) * 1000;
      setTimeout(() => this.hangUpRemote(), ms / this.speed + 200);
    }
  }

  /** Plays the script: each step waits for its cue, then says its line. */
  private async drive(): Promise<void> {
    for (const step of this.o.steps) {
      if (this.ended || this.closed) return;
      if (step.when === "reply") await this.waitJarvisDone();
      else if (step.when === "barge") await this.waitJarvisStarted();
      if (this.ended || this.closed) return;
      await sleep(step.delayMs ?? (step.when === "barge" ? 250 : 0));
      if (this.ended || this.closed) return;
      this.say(step);
      await this.waitOwnSpeech();
    }
  }

  private async waitJarvisStarted(): Promise<void> {
    const n = this.heard.length;
    while ((this.heard.length === n || !this.jarvisTalking()) && !this.closed && !this.ended) await sleep(10);
  }

  private async waitOwnSpeech(): Promise<void> {
    while (this.speaking && !this.closed) await sleep(10);
  }

  /** Argus spoke and then stopped for a moment. */
  private async waitJarvisDone(): Promise<void> {
    // Wait for Argus to start (a reply takes a moment), then to finish.
    const startBy = Date.now() + 15_000;
    const heardBefore = this.heard.length;
    while (this.heard.length === heardBefore && Date.now() < startBy && !this.closed && !this.ended) await sleep(20);
    let quietSince = 0;
    while (!this.closed && !this.ended) {
      if (this.jarvisTalking()) quietSince = 0;
      else if (!quietSince) quietSince = Date.now();
      else if (Date.now() - quietSince > 400) return;
      await sleep(20);
    }
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** A beep like the one after a voicemail greeting (1 kHz, 0.5 s). */
export function beep(): Int16Array {
  const n = CALL_SR / 2;
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.round(8000 * Math.sin((2 * Math.PI * 1000 * i) / CALL_SR));
  return out;
}
