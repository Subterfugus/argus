import type { SpeechEngine } from "./types.ts";

/** Timing only. A voice that is replaced or disposed takes its measurements with it. */
const delays = new WeakMap<SpeechEngine, { spare: number; at: number }>();

/**
 * Measure lateness against the audio supplied by the preceding packet, including scheduling
 * delays on this PC. Start a healthy stream immediately. After stalls, accumulate a small reserve
 * before the next start, releasing it early on a burst, end or interruption.
 */
export class Playout {
  private previous?: { at: number; ms: number };
  private reserve: number;
  private release?: () => void;
  private queued = 0;

  constructor(private engine: SpeechEngine, private signal: AbortSignal, allowWait: boolean) {
    const previous = delays.get(engine);
    if (previous && performance.now() - previous.at > 60_000) delays.delete(engine);
    this.reserve = allowWait ? delays.get(engine)?.spare ?? 0 : 0;
  }

  /** Per-sentence accounting keeps a pause between sentences or a tool wait out of the estimate. */
  packet(ms: number, now: number): void {
    const prev = this.previous;
    if (prev) {
      const elapsed = now - prev.at;
      if (elapsed < 2) {
        prev.ms += ms; // one synchronous burst
        return;
      }
      const late = elapsed - prev.ms;
      const spare = delays.get(this.engine)?.spare ?? 0;
      // Follow a stall quickly and release the reserve over several healthy packets.
      const target = late >= 8 ? Math.min(90, late + 8) : 0;
      delays.set(this.engine, { spare: Math.floor(Math.max(target, spare * 0.85)), at: now });
    }
    this.previous = { at: now, ms };
  }

  /** Unlike a desktop speaker, a phone plays each WAV immediately. When packets are already
   * late, pass them on in smaller batches instead of waiting to fill a large chunk. */
  sinkMs(): number {
    return Math.max(100, 160 - (delays.get(this.engine)?.spare ?? 0));
  }

  /** Only the first short packet may wait. Later packets can unblock its ordered write. */
  beforeOutput(ms: number, end: boolean): Promise<void> | undefined {
    this.queued += ms;
    if (end || this.signal.aborted || this.queued >= 150) {
      this.release?.();
      this.reserve = 0;
    }
    if (this.reserve < 10) return;
    const delay = this.reserve;
    this.reserve = 0;
    return new Promise((resolve) => {
      const release = () => {
        clearTimeout(timer);
        this.signal.removeEventListener("abort", release);
        this.release = undefined;
        resolve();
      };
      const timer = setTimeout(release, delay);
      this.signal.addEventListener("abort", release, { once: true });
      this.release = release;
    });
  }
}
