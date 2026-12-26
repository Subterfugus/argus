/**
 * Speech recognition (Parakeet TDT 0.6B v2 int8) on top of sherpa-onnx, in a child process of its own
 * (stt-child.ts), loaded only while it's needed (SttEngine). Calls are serialized (sherpa handles are not
 * re-entrant). The voice itself is Google Cloud Text-to-Speech (google.ts).
 */
import type { Logger } from "../util/log.ts";
import { loadRecognizerProcess, type Recognizer } from "./stt-child.ts";

/** Simple FIFO mutex. */
class Serial {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.tail.then(fn, fn);
    this.tail = p.catch(() => {});
    return p;
  }
}

// ───────────────────────────── STT ─────────────────────────────

/**
 * How long the recogniser stays in memory after its last use (or after a load nobody used). Parakeet holds ~700 MB
 * of private memory while loaded and takes ~1.4-2.2 s to load again. Spoken requests on this PC come in short bursts
 * (a request, a follow-up or two, the 5-minute voice chat), and a few a day at most: 10 minutes keeps a whole
 * exchange warm, and frees the memory for the rest of the day.
 */
export const STT_IDLE_MS = 10 * 60_000;

export interface SttEngineOptions {
  idleMs?: number;
  /** Kept loaded while this says so, whatever the idle time (a phone call in progress). */
  keep?: () => boolean;
  /** Stand-in for the child-process loader (tests). */
  create?: (dir: string, threads: number) => Promise<Recognizer>;
}

/**
 * Loaded on demand: `transcribe` waits for a load in progress (or starts one) instead of failing, so a caller only
 * needs the model to be installed (`ready()`). `prepare` starts loading early (the wake word, push-to-talk, a call
 * being set up) so the load overlaps the user still speaking. `hold` keeps it loaded (always-on listening, room
 * listening); otherwise it is dropped after `idleMs` without use.
 */
export class SttEngine {
  private rec: Recognizer | null = null;
  private dir: string | null = null;
  private loading: Promise<Recognizer> | null = null;
  /** Bumped by unload: a load that finishes after it is thrown away. */
  private gen = 0;
  private failedAt: number | null = null;
  private lastUse = 0;
  private busy = 0;
  private scratch = new Float32Array(0);
  private readonly holds = new Set<string | symbol>();
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly q = new Serial();
  private readonly log: Logger;
  private readonly opts: SttEngineOptions;
  constructor(log: Logger, opts: SttEngineOptions = {}) {
    this.log = log;
    this.opts = opts;
  }

  /** Where the installed model is (null: not installed). Clears a failed load, so the next use tries again. */
  setDir(dir: string | null): void {
    if (dir !== this.dir && this.rec) this.unload("model changed");
    this.dir = dir;
    this.failedAt = null;
  }

  /** Installed and usable: a request can be transcribed (loading first if it isn't in memory). */
  ready(): boolean {
    return this.dir !== null && (this.failedAt === null || Date.now() - this.failedAt > LOAD_RETRY_MS);
  }

  /** In memory right now. */
  resident(): boolean {
    return this.rec !== null;
  }

  /** Start loading now if it isn't loaded; resolves when it is (false if it couldn't). Never throws. */
  prepare(why: string): Promise<boolean> {
    if (this.rec) {
      this.touch();
      return Promise.resolve(true);
    }
    if (!this.ready()) return Promise.resolve(false);
    return this.ensure(why).then(
      () => true,
      () => false,
    );
  }

  /** Set the model folder and load it now (scripts). Throws when it can't load. */
  async load(dir: string): Promise<void> {
    this.setDir(dir);
    await this.ensure("load");
  }

  /** Keep it loaded until the returned function is called. Starts loading. */
  hold(why: string): () => void {
    const key = Symbol(why);
    this.holds.add(key);
    void this.prepare(why);
    return () => {
      if (!this.holds.delete(key)) return;
      this.touch();
    };
  }

  /** Load (or join the load in progress). */
  private ensure(why: string): Promise<Recognizer> {
    if (this.rec) return Promise.resolve(this.rec);
    if (this.loading) return this.loading;
    const dir = this.dir;
    if (!dir) return Promise.reject(new Error("Speech recognition isn't installed yet (Settings → Voice)."));
    const gen = this.gen;
    const t0 = Date.now();
    const create = this.opts.create ?? loadRecognizerProcess;
    const p = create(dir, 4).then(
      (rec) => {
        if (this.loading === p) this.loading = null;
        if (gen !== this.gen) {
          rec.close();
          throw new Error("speech recognition was unloaded while loading");
        }
        this.rec = rec;
        this.failedAt = null;
        this.log.info("stt loaded", { ms: Date.now() - t0, why });
        this.touch();
        return rec;
      },
      (e) => {
        if (this.loading === p) this.loading = null;
        if (gen === this.gen) {
          this.failedAt = Date.now();
          this.log.error("voice: STT load failed", { err: e, why });
        }
        throw e;
      },
    );
    this.loading = p;
    p.catch(() => {});
    return p;
  }

  /** Drop the model now (voice off, shutting down, idle). The next transcribe loads it again. */
  unload(why = "asked"): void {
    this.scratch = new Float32Array(0);
    this.gen++;
    this.loading = null;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const rec = this.rec;
    if (!rec) return;
    this.rec = null;
    this.log.info("stt unloaded", { why });
    try {
      rec.close();
    } catch {}
  }

  /** Used just now: the idle clock starts again. */
  private touch(): void {
    this.lastUse = Date.now();
    this.armIdle(this.opts.idleMs ?? STT_IDLE_MS);
  }

  private armIdle(ms: number): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.checkIdle(), Math.max(1000, ms));
    this.idleTimer.unref?.();
  }

  private checkIdle(): void {
    this.idleTimer = null;
    if (!this.rec) return;
    const idleMs = this.opts.idleMs ?? STT_IDLE_MS;
    let keep = false;
    try {
      keep = !!this.opts.keep?.();
    } catch {}
    if (this.holds.size || this.busy || keep) return this.armIdle(idleMs);
    const left = this.lastUse + idleMs - Date.now();
    if (left > 0) return this.armIdle(left);
    this.unload("idle");
  }

  /** 16 kHz mono float samples → text. Waits for the model to load when it isn't in memory. */
  transcribe(samples: Float32Array, obsolete?: () => boolean, onDecode?: () => void): Promise<{ text: string; ms: number }> {
    this.busy++;
    // Start loading at once, not when the queue gets to this one.
    const loading = this.rec ? null : this.ensure("transcribe");
    loading?.catch(() => {});
    return this.q
      .run(async () => {
        // A cancelled capture queued while resident must not restart a child just unloaded by voice-off.
        if (obsolete?.()) return { text: "", ms: 0 };
        const rec = this.rec ?? (await (loading ?? this.ensure("transcribe")));
        // A pending partial can become stale while queued behind a final decode or a cold load.
        if (obsolete?.()) return { text: "", ms: 0 };
        onDecode?.();
        const t0 = performance.now();
        // Parakeet benefits from a little trailing silence.
        // Serial keeps this buffer private to one decode until the child replies.
        // Cap retained space at 32 seconds and send exactly 300 ms of silence.
        const length = samples.length + 4800;
        if (length > this.scratch.length && length <= 512_000)
          this.scratch = new Float32Array(Math.min(512_000, Math.ceil(length / 32_000) * 32_000));
        const padded = length <= this.scratch.length ? this.scratch.subarray(0, length) : new Float32Array(length);
        padded.set(samples);
        const text = await rec.decode(padded).finally(() => padded.fill(0)).catch((e: unknown) => {
          // The child died (crashed, killed): drop it, so the next request loads a new one.
          if (this.rec === rec) this.unload("failed");
          throw e;
        });
        return { text: text.trim(), ms: Math.round(performance.now() - t0) };
      })
      .finally(() => {
        this.busy--;
        if (this.rec) this.touch();
      });
  }
}

/** A failed load (a damaged file, out of memory) is tried again after this long. */
const LOAD_RETRY_MS = 60_000;

// No warm-up decode after a load: measured on this PC (2026-12-08) the first decode of 2.3 s of speech took 119-122 ms
// with or without one (steady state 111-126 ms), so a warm-up only added ~75 ms to every on-demand load.
