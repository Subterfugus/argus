/**
 * Reminders that become a call (1.16). "Remind me at 5 to take the chicken out, and call me if I don't respond":
 * set_reminder's call_after puts `callAfterMin` on the reminder (TimerInfo). When it goes off, the usual notice goes
 * out and a call is lined up here for that many minutes later. Anything that shows the user saw it takes the call
 * off again:
 *  - Done, a tap or a swipe on the phone's notification, or closing the PC's toast (RPC timers.ack);
 *  - Snooze (the snoozed copy keeps `callAfterMin`, so it can call the next time);
 *  - cancelling the reminder;
 *  - talking to Argus at all, typed or spoken, from the PC or a phone (they're there, and the reminder is on screen).
 * Unanswered, the call is a normal call to the user (ScheduledCalls.fire, kind "reminder"): only ever their own
 * number, the same pre-dial checks, retries and "couldn't call" notice, and its outcome in the reminder's chat.
 *
 * The waiting calls are kept in their own small table, not as timers: nearly all of them are answered, and each
 * would otherwise leave a cancelled call on the calendar. Checked every 20 s by the wall clock, so a call still
 * happens after the PC slept through its moment or Argus restarted (ScheduledCalls skips one that's 15 min late and
 * says so).
 */
import type { ScheduledCall } from "@jarvis/protocol";
import type { Db } from "../db.ts";
import { CALL_AFTER_DEFAULT_MIN, firedRunId, fmtClock, type FireInfo, type TimerRow } from "../timers.ts";
import type { Logger } from "../util/log.ts";
import { shortId, truncate } from "../util/misc.ts";

/** How often the waiting calls are looked at. */
export const ESCALATE_TICK_MS = 20_000;
/** Never more than this many waiting at once (a burst of reminders isn't a burst of calls): the rest are dropped. */
const MAX_WAITING = 5;

export interface WaitingCall {
  /** The fired reminder's notification id (firedRunId: "<id>", or "<id>~<dueAt>" for a repeating one). */
  key: string;
  label: string;
  /** When the reminder went off, and when the call is made if nobody answers it. */
  firedAt: number;
  callAt: number;
  conversationId?: string;
}

export interface ReminderCallDeps {
  db: Db;
  log: Logger;
  /** Why Argus can't call the user right now (Calls for me off, no number), or null. */
  problem(): string | null;
  /** Settings.calls.reminderCalls: "all" = every timed reminder calls when unanswered, "off" = none does. */
  mode?(): "asked" | "all" | "off" | undefined;
  /** Place the call (ScheduledCalls.fire with a one-off call row that isn't in the timers table). */
  call(row: TimerRow, info: FireInfo): void;
  /** Tell the user a call they asked for won't happen, and why. */
  notify(title: string, body: string, conversationId: string | undefined): void;
  clock?(): number;
}

interface Row {
  key: string;
  label: string;
  fired_at: number;
  call_at: number;
  conversation_id: string | null;
}

const fromRow = (r: Row): WaitingCall => ({ key: r.key, label: r.label, firedAt: Number(r.fired_at), callAt: Number(r.call_at), ...(r.conversation_id ? { conversationId: r.conversation_id } : {}) });

/** What the call is for, as the call's prompt reads it ("What <user> asked for: …"). */
export function escalationPurpose(label: string, firedAt: number, now: number): string {
  return `Remind them: ${truncate(label, 200)}. (Their ${fmtClock(firedAt, now)} reminder went unanswered, and they want a call when that happens.)`;
}

export class ReminderCalls {
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly d: ReminderCallDeps) {
    d.db.run("CREATE TABLE IF NOT EXISTS reminder_calls (key TEXT PRIMARY KEY, label TEXT NOT NULL, fired_at INTEGER NOT NULL, call_at INTEGER NOT NULL, conversation_id TEXT)");
  }

  private now(): number {
    return this.d.clock ? this.d.clock() : Date.now();
  }

  start(): void {
    this.tick();
    this.timer = setInterval(() => this.tick(), ESCALATE_TICK_MS);
    this.timer.unref?.();
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  waiting(): WaitingCall[] {
    return this.d.db.all<Row>("SELECT * FROM reminder_calls ORDER BY call_at ASC").map(fromRow);
  }

  /**
   * A reminder went off (core's onTimerFired). Lines up its call when it asked for one (`callAfterMin`), or when the
   * user has every timed reminder call (Settings.calls.reminderCalls "all"; place and moment reminders never do).
   * Returns the minutes until the call, or undefined when none was lined up.
   */
  fired(t: TimerRow): number | undefined {
    if (t.kind !== "reminder") return undefined;
    const mode = this.d.mode?.();
    if (mode === "off") return undefined;
    const wait = t.callAfterMin ?? (mode === "all" && !t.place && !t.context ? CALL_AFTER_DEFAULT_MIN : undefined);
    if (!wait) return undefined;
    const problem = this.d.problem();
    if (problem) {
      // Set while calls were on, switched off since: say so once, where the reminder is, instead of going quiet.
      // (With "every reminder", calls being off needs no notice on each one.)
      this.d.log.info("reminder call not lined up", { id: t.id, why: problem });
      if (t.callAfterMin) this.d.notify(`No call for: ${truncate(t.label, 60)}`, `You asked me to call if this reminder went unanswered, but I can't: ${problem}`, t.conversationId);
      return undefined;
    }
    const now = this.now();
    const key = firedRunId(t);
    if (this.waiting().length >= MAX_WAITING && !this.d.db.get<Row>("SELECT * FROM reminder_calls WHERE key = ?", key)) {
      this.d.log.warn("reminder call not lined up: too many waiting", { id: t.id });
      return undefined;
    }
    this.d.db.run(
      "INSERT OR REPLACE INTO reminder_calls(key, label, fired_at, call_at, conversation_id) VALUES(?, ?, ?, ?, ?)",
      key,
      t.label,
      now,
      now + wait * 60_000,
      t.conversationId ?? null,
    );
    this.d.log.info("reminder call lined up", { id: t.id, inMin: wait, asked: !!t.callAfterMin });
    return wait;
  }

  /**
   * The user answered a reminder: `id` is its notification's id, or the reminder's own id (a repeating one's series
   * id takes every run of it). True when a call was waiting on it.
   */
  ack(id: string, how: string): boolean {
    if (!id) return false;
    const n = this.d.db.run("DELETE FROM reminder_calls WHERE key = ? OR key LIKE ? ESCAPE '\\'", id, `${id.replace(/[\\%_]/g, "\\$&")}~%`).changes;
    if (n) this.d.log.info("reminder call called off", { how, n });
    return n > 0;
  }

  /** The user is talking to Argus: nothing that's waiting needs a call. Returns how many were called off. */
  ackAll(how: string): number {
    const n = this.d.db.run("DELETE FROM reminder_calls").changes;
    if (n) this.d.log.info("reminder calls called off", { how, n });
    return n;
  }

  /** Make the calls whose wait is over. */
  tick(): void {
    const now = this.now();
    let due: WaitingCall[];
    try {
      due = this.waiting().filter((w) => w.callAt <= now);
    } catch (e) {
      this.d.log.warn("reminder calls: couldn't read the waiting list", { err: String(e) });
      return;
    }
    for (const w of due) {
      this.d.db.run("DELETE FROM reminder_calls WHERE key = ?", w.key);
      const call: ScheduledCall = { purpose: escalationPurpose(w.label, w.firedAt, now), kind: "reminder" };
      const row: TimerRow = {
        id: shortId("rc_"),
        kind: "routine",
        label: w.label,
        dueAt: w.callAt,
        createdAt: w.firedAt,
        prompt: call.purpose,
        call,
        ...(w.conversationId ? { conversationId: w.conversationId } : {}),
      };
      this.d.log.info("reminder unanswered: calling", { waitedMin: Math.round((now - w.firedAt) / 60_000) });
      try {
        // More than a little late means the PC slept or Argus was off: ScheduledCalls decides whether it's still worth it.
        this.d.call(row, now - w.callAt > 2 * ESCALATE_TICK_MS ? { late: true, why: "asleep" } : { late: false });
      } catch (e) {
        this.d.log.error("reminder call failed to start", { err: String(e) });
      }
    }
  }
}
