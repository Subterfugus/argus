/**
 * Phone sync of lists and Argus's calendar: which of two writes is newer.
 *
 * A phone queues the edits made with the PC out of reach and replays them when it reconnects, one at a time and in
 * the order they were made. Each carries `at`, when it was made on the phone's clock, and the PC keeps whichever
 * write is newer (last write wins per list item, per calendar series). Two things upset that comparison:
 *
 *  - The phone's clock isn't the PC's. A phone ten minutes fast beat every PC edit of the last ten minutes; a slow one
 *    lost to them. Since 1.19.1 the phone also sends `sentAt`, its clock as it sent the request, and [pcTime] moves
 *    `at` onto the PC's clock by the difference. Under SKEW_MS the difference is mostly network delay, not a wrong
 *    clock, and is left alone (it would only add jitter between two edits made a moment apart).
 *  - The device's own earlier write. Its queue is in order, so its next edit is newer than its last one whatever the
 *    times say: a 1.19.0 phone sends no `at` with an add or a new event, which the PC then stamped with its own later
 *    clock, so the phone's next queued tick or rename "lost" to its own add (1.19 review, finding 3); a phone clock set
 *    back between two edits did the same. [OwnWrites] remembers which device last wrote a row and the stamp it left;
 *    while the row still has that stamp nothing else has written it since, and the device's next edit counts as newer.
 *    Another writer (the PC's own screens, the model's tools, another phone) changes the stamp, and then the times
 *    decide as before. Kept in memory: after a restart the times alone decide.
 */

/** A clock difference smaller than this is network delay, not a wrong clock. */
const SKEW_MS = 5000;

/** A phone's edit time on this PC's clock; undefined when there's none (then nothing is compared). */
export function pcTime(at: unknown, sentAt?: unknown, now = Date.now()): number | undefined {
  if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) return undefined;
  if (typeof sentAt !== "number" || !Number.isFinite(sentAt) || sentAt <= 0) return at;
  // An edit can't be made after it was sent.
  const made = Math.min(at, sentAt);
  const skew = now - sentAt;
  return Math.abs(skew) > SKEW_MS ? made + skew : made;
}

/** A device's own `at` as it sent it (its clock), or undefined: what [OwnWrites] orders one device's edits by. */
export function rawAt(at: unknown): number | undefined {
  return typeof at === "number" && Number.isFinite(at) ? at : undefined;
}

export class OwnWrites {
  private last = new Map<string, { device: string; stamp: number; raw?: number }>();

  constructor(private max = 4000) {}

  /**
   * The `at` to compare for `device`'s write to `key`, whose stamp is `stamp` now: raised to that stamp when the
   * device's own write left it there (nothing else has written the row since), so the write goes ahead. Not when it
   * is older than that write by the device's own clock (`raw`, its `at` as sent): that's the same request sent again
   * after its answer was lost, behind a later one already taken, and it must not undo the later one.
   */
  order(device: string | undefined, key: string, stamp: number | undefined, at: number | undefined, raw?: number): number | undefined {
    if (at === undefined || !device || stamp === undefined) return at;
    const w = this.last.get(key);
    if (!w || w.device !== device || w.stamp !== stamp || stamp <= at) return at;
    return raw !== undefined && w.raw !== undefined && raw < w.raw ? at : stamp;
  }

  /**
   * After a write by `device` (one that wasn't kept out as older) left `key` with the stamp `after` (undefined = the row
   * is gone); `raw` = its `at` as sent. Every write through the handlers is noted, a PC screen's too, so a stamp that
   * only looks the same (two writes in one millisecond) still changes hands. Writes that bypass them (the model's
   * tools) change the stamp.
   */
  note(device: string | undefined, key: string, after: number | undefined, raw?: number): void {
    this.last.delete(key);
    if (after === undefined || !device) return;
    this.last.set(key, { device, stamp: after, ...(raw !== undefined ? { raw } : {}) });
    if (this.last.size > this.max) this.last.delete(this.last.keys().next().value!);
  }
}
