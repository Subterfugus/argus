/**
 * Keeping Argus's Google Voice page able to ring (calling in, calls/incoming.ts). The watcher (page.ts watch())
 * reads the page every two seconds; this decides, from how those reads went, when the page needs help.
 *
 * Before 2026-12-03 a read that hung (a page frozen or a renderer stuck) stopped the watching for good with nothing
 * in the log, and a page that read as nothing (a crashed tab, a blank page) was retried silently forever: either way
 * the user's next call went to voicemail, and the first sign was that. Now:
 *  • a read that takes longer than LOOK_TIMEOUT_MS is a stall: the loop goes on without it;
 *  • a page that has been unreadable for BAD_ACT_MS (or stalled) gets help, one step at a time, ACT_GAP_MS apart:
 *    reload it, then drop the connection and connect again, then close that tab and open a fresh one; after that
 *    the last two take turns, every RETRY_GAP_MS;
 *  • a page that has worked without a reload for REFRESH_MS is reloaded while nothing rings, so a page left open
 *    for days (Google's connection behind it gone stale) starts fresh. That reload is also the log's heartbeat.
 * The user is told ("I can't pick up your calls") only when the page is still unusable WATCH_PROBLEM_MS after it
 * went bad, by then after a reload and a reconnect: the watcher's own health() does that.
 */

/** A read of the page that hasn't come back after this is given up on. */
export const LOOK_TIMEOUT_MS = 30_000;
/** A page unreadable this long gets its first help. */
export const BAD_ACT_MS = 20_000;
/** At least this long between two steps of help. */
export const ACT_GAP_MS = 30_000;
/** Once every step has been tried: this long between tries. */
export const RETRY_GAP_MS = 120_000;
/** A page that's worked this long since it last loaded is reloaded (while nothing rings). */
export const REFRESH_MS = 6 * 3600_000;
/** Never refresh within this long of a ring. */
export const QUIET_AFTER_RING_MS = 5 * 60_000;

export const WATCH_NOT_ANSWERING = "Argus's Google Voice page has stopped responding, and reloading it didn't help.";

/** How one read of the page went. `skip`: nothing to judge (on a call, the window not open, signed out). */
export type LookOutcome = "ok" | "ringing" | "blank" | "stalled" | "skip";

/** What the page needs. */
export type Help = "reload" | "reconnect" | "replace";

const STEPS: Help[] = ["reload", "reconnect", "replace"];

export interface MinderCounts {
  looks: number;
  blank: number;
  stalled: number;
  helped: number;
}

export class PageMinder {
  private badSince = 0;
  private step = 0;
  private lastHelp = 0;
  private loadedAt: number;
  private lastRing = 0;
  private counts: MinderCounts = { looks: 0, blank: 0, stalled: 0, helped: 0 };

  constructor(private now: () => number = Date.now) {
    this.loadedAt = now();
  }

  /** One read happened. Returns the help the page needs now, if any. */
  saw(o: LookOutcome): Help | null {
    const now = this.now();
    if (o === "skip") return null;
    this.counts.looks++;
    if (o === "ok" || o === "ringing") {
      if (o === "ringing") this.lastRing = now;
      this.badSince = 0;
      this.step = 0;
      return null;
    }
    this.counts[o]++;
    this.badSince ||= now;
    // A stall already took LOOK_TIMEOUT_MS; a blank page gets a little while (it may only be loading).
    if (o === "blank" && now - this.badSince < BAD_ACT_MS) return null;
    const gap = this.step >= STEPS.length ? RETRY_GAP_MS : ACT_GAP_MS;
    if (this.lastHelp && now - this.lastHelp < gap) return null;
    const help = this.step < STEPS.length ? STEPS[this.step]! : this.step % 2 ? "reconnect" : "replace";
    this.step++;
    this.lastHelp = now;
    this.counts.helped++;
    if (help !== "reconnect") this.loadedAt = now;
    return help;
  }

  /** The page is bad right now (since when), or 0. */
  badFor(): number {
    return this.badSince ? this.now() - this.badSince : 0;
  }

  /** The page has worked for REFRESH_MS since it last loaded, and nothing has rung lately: reload it now. */
  refreshDue(): boolean {
    const now = this.now();
    return !this.badSince && now - this.loadedAt >= REFRESH_MS && now - this.lastRing >= QUIET_AFTER_RING_MS;
  }

  /** No call has rung for QUIET_AFTER_RING_MS (tabs may be tidied: closing one never lands on a ring). */
  ringQuiet(): boolean {
    return this.now() - this.lastRing >= QUIET_AFTER_RING_MS;
  }

  /** The page was (re)loaded: count from here. Returns the counts since the last load, and starts them again. */
  loaded(): MinderCounts {
    this.loadedAt = this.now();
    const c = this.counts;
    this.counts = { looks: 0, blank: 0, stalled: 0, helped: 0 };
    return c;
  }
}

/** `p`, or a rejection after `ms` (the work itself isn't stopped: its result is only no longer waited for). */
export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    t = setTimeout(() => reject(new Error(`took longer than ${Math.round(ms / 1000)} s`)), ms);
    t.unref?.();
  });
  return Promise.race([p, late]).finally(() => clearTimeout(t));
}
