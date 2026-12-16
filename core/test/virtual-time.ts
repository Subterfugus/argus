/**
 * Simulated time for test files whose tests mostly wait (simulated phone calls, voice turns).
 *
 * Import it FIRST in a test file (`import "./virtual-time.ts";`, before anything from src): it replaces the global
 * setTimeout / setInterval / clearTimeout / clearInterval, Date (no-argument `new Date()` and `Date.now()`) and
 * performance.now with a clock that jumps straight to the next timer whenever the process has nothing else to do.
 * Everything that reads the clock or waits on a timer sees consistent time, so a call that takes 40 s of
 * simulated time runs in well under a second, and its timing rules are tested exactly as before.
 *
 * "Nothing else to do": a few event-loop turns with no timer due and no file, DNS, write or connect request in
 * flight (`process.getActiveResourcesInfo()`). Data arriving on an already-open socket or pipe can't be seen,
 * so don't use this in a file that waits on a real server, browser or child process.
 *
 * Not touched: setImmediate, queueMicrotask, AbortSignal.timeout and node:timers' own exports (node:test's
 * per-test timeouts stay in real time).
 *
 * JARVIS_REAL_TIME=1 turns it off, to run the same tests on the real clock (slow; for checking a test isn't
 * passing only because the clock is simulated).
 */
import { promisify } from "node:util";

const real = {
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
  setImmediate: globalThis.setImmediate,
  Date: globalThis.Date,
  perfNow: performance.now.bind(performance),
};

/** Turns of the event loop with nothing due and no request in flight before the clock jumps. */
const IDLE_TURNS = 3;
const MAX_DELAY = 2 ** 31 - 1;
/** Request handles: while one is in flight, real work is under way and the clock waits for it. */
const REQUEST = /Req|WriteWrap|ShutdownWrap|ConnectWrap/;

class VirtualTimeout {
  readonly id: number;
  readonly seq: number;
  due: number;
  cancelled = false;
  private refed = true;
  constructor(
    id: number,
    private readonly delay: number,
    readonly fn: (...a: unknown[]) => void,
    readonly args: unknown[],
    readonly repeat: boolean,
  ) {
    this.id = id;
    this.seq = id;
    this.due = clock.now + delay;
  }
  get interval(): number {
    return this.delay;
  }
  ref(): this {
    this.refed = true;
    clock.wake();
    return this;
  }
  unref(): this {
    this.refed = false;
    return this;
  }
  hasRef(): boolean {
    return this.refed;
  }
  refresh(): this {
    // Like Node: re-arms a timer that already fired, not one that was cleared.
    this.due = clock.now + this.delay;
    if (!this.cancelled && !clock.timers.has(this.id)) clock.add(this);
    return this;
  }
  close(): this {
    clock.cancel(this);
    return this;
  }
  [Symbol.toPrimitive](): number {
    return this.id;
  }
}

const clock = {
  now: real.Date.now(),
  timers: new Map<number, VirtualTimeout>(),
  nextId: 1,
  idle: 0,
  /** The real setImmediate that runs the next turn (unref'd while every timer is). */
  handle: null as NodeJS.Immediate | null,

  add(t: VirtualTimeout): void {
    this.timers.set(t.id, t);
    this.wake();
  },
  cancel(t: VirtualTimeout | undefined): void {
    if (!t) return;
    t.cancelled = true;
    this.timers.delete(t.id);
  },
  earliest(): VirtualTimeout | undefined {
    let best: VirtualTimeout | undefined;
    for (const t of this.timers.values()) if (!best || t.due < best.due || (t.due === best.due && t.seq < best.seq)) best = t;
    return best;
  },
  wake(): void {
    let anyRef = false;
    for (const t of this.timers.values()) if (t.hasRef()) { anyRef = true; break; }
    if (this.handle) {
      if (anyRef) this.handle.ref();
      return;
    }
    if (!this.timers.size) return;
    this.handle = real.setImmediate(() => {
      this.handle = null;
      this.turn();
    });
    // A ref'd timer keeps the process alive, as a real one would; unref'd ones mustn't.
    if (!anyRef) this.handle.unref();
  },
  turn(): void {
    const next = this.earliest();
    if (!next) return;
    if (next.due <= this.now) {
      this.idle = 0;
      this.fire(next);
    } else if (process.getActiveResourcesInfo().some((r) => REQUEST.test(r))) {
      this.idle = 0;
    } else if (++this.idle >= IDLE_TURNS) {
      this.idle = 0;
      this.now = next.due;
      this.fire(next);
    }
    this.wake();
  },
  fire(t: VirtualTimeout): void {
    if (t.repeat) t.due = this.now + t.interval;
    else this.timers.delete(t.id);
    try {
      t.fn(...t.args);
    } catch (e) {
      // Same as a real timer: the error surfaces as uncaught, not in the clock.
      real.setImmediate(() => {
        throw e;
      });
    }
  },
};

function delayOf(ms: unknown): number {
  const n = Number(ms);
  return !(n >= 1 && n <= MAX_DELAY) ? 1 : Math.trunc(n);
}

function toTimer(t: unknown): VirtualTimeout | undefined {
  if (t instanceof VirtualTimeout) return t;
  if (typeof t === "number" || typeof t === "string") return clock.timers.get(Number(t));
  return undefined;
}

function install(): void {
  const setTimeoutV = (fn: (...a: unknown[]) => void, ms?: unknown, ...args: unknown[]) => {
    const t = new VirtualTimeout(clock.nextId++, delayOf(ms), fn, args, false);
    clock.add(t);
    return t;
  };
  (setTimeoutV as unknown as Record<symbol, unknown>)[promisify.custom] = <T>(ms?: number, value?: T) =>
    new Promise<T | undefined>((r) => setTimeoutV(() => r(value), ms));
  const setIntervalV = (fn: (...a: unknown[]) => void, ms?: unknown, ...args: unknown[]) => {
    const t = new VirtualTimeout(clock.nextId++, delayOf(ms), fn, args, true);
    clock.add(t);
    return t;
  };
  const clearV = (t: unknown) => {
    const v = toTimer(t);
    if (v) clock.cancel(v);
    else if (t) real.clearTimeout(t as NodeJS.Timeout);
  };

  const RealDate = real.Date;
  class VirtualDate extends RealDate {
    constructor(...a: unknown[]) {
      if (a.length === 0) super(clock.now);
      else super(...(a as [string]));
    }
    static override now(): number {
      return clock.now;
    }
  }

  const g = globalThis as unknown as Record<string, unknown>;
  g.setTimeout = setTimeoutV;
  g.setInterval = setIntervalV;
  g.clearTimeout = clearV;
  g.clearInterval = clearV;
  // Called without `new`, Date() is the time as a string (a class alone would throw).
  g.Date = new Proxy(VirtualDate, { apply: () => new RealDate(clock.now).toString() });
  const perf0 = real.perfNow();
  const clock0 = clock.now;
  performance.now = () => perf0 + (clock.now - clock0);
}

if (!process.env.JARVIS_REAL_TIME) install();
