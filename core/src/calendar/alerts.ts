/**
 * Alerts of Argus's own events ("15 minutes before") and of linked calendars' events (their own alarms, or the
 * default a new Argus event gets: see CalendarService.feedAlertEvents). Each alert run has a key "<id>~<dueAt>" like a reminder run,
 * so it goes out through core's notify path (Windows toast, phones) with runKeys, and phones keep a backup alarm
 * for it (calendar.alerts / calendar.updated): when the PC is asleep or off the phone still shows it, then reports
 * it with timers.delivered, which uses the run up here. A run is shown once: core records it in
 * calendar_alerts_sent before firing. All-day events count their alert back from 09:00 on the day.
 * Missed alerts fire late while the event hasn't started yet, else they're dropped.
 */
import type { CalendarAlert } from "@jarvis/protocol";
import type { Db } from "../db.ts";
import type { Logger } from "../util/log.ts";
import type { FeedAlertEvent, JarvisCalendar, Instance } from "./store.ts";
import { fmtHm, wallOf } from "./zone.ts";

/** How far ahead alerts are listed (phones back these up). */
export const ALERT_HORIZON_MS = 8 * 86400_000;
const SWEEP_MS = 60_000;
const LATE_MS = 2 * 60_000;
const MAX_DELAY = 2 ** 31 - 1;
/** All-day events: alerts count back from this time on the day. */
const ALL_DAY_ALERT_HOUR = 9;
const KEEP_SENT_MS = 40 * 86400_000;

export const alertId = (eventId: string, occ: number, minutes: number) => `cal:${eventId}:${occ}:${minutes}`;

function lead(minutes: number): string {
  if (minutes === 0) return "Now";
  if (minutes < 60) return `In ${minutes} min`;
  if (minutes % 1440 === 0) return minutes === 1440 ? "Tomorrow" : `In ${minutes / 1440} days`;
  if (minutes % 60 === 0) return `In ${minutes / 60} hour${minutes === 60 ? "" : "s"}`;
  return `In ${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

export function alertFor(i: Instance, minutes: number): CalendarAlert {
  const occ = i.occurrence ?? i.start;
  const dueAt = i.def.allDay ? i.start + ALL_DAY_ALERT_HOUR * 3600_000 - minutes * 60_000 : i.start - minutes * 60_000;
  const id = alertId(i.eventId, occ, minutes);
  const when = i.def.allDay ? "All day" : `${fmtHm(wallOf(i.start, i.def.tz))}–${fmtHm(wallOf(i.end, i.def.tz))}`;
  const head = i.def.allDay ? (minutes === 0 ? "Today" : lead(minutes)) : lead(minutes);
  const body = [head, when, i.def.location].filter(Boolean).join(" · ");
  return { key: `${id}~${dueAt}`, id, dueAt, title: i.def.title, body, eventId: i.eventId, eventStart: i.start };
}

/** An alert of a linked calendar's event (see CalendarService.feedAlertEvents for which ones get one). */
export function feedAlertFor(e: FeedAlertEvent, minutes: number, zone: string): CalendarAlert {
  const dueAt = e.allDay ? e.start + ALL_DAY_ALERT_HOUR * 3600_000 - minutes * 60_000 : e.start - minutes * 60_000;
  const id = `cal:feed:${e.feedId}:${e.id}:${minutes}`;
  const when = e.allDay ? "All day" : e.end !== undefined && e.end > e.start ? `${fmtHm(wallOf(e.start, zone))}–${fmtHm(wallOf(e.end, zone))}` : fmtHm(wallOf(e.start, zone));
  const head = e.allDay && minutes === 0 ? "Today" : lead(minutes);
  const body = [head, when, e.location].filter(Boolean).join(" · ");
  return { key: `${id}~${dueAt}`, id, dueAt, title: e.title, body, eventId: e.id, eventStart: e.start };
}

export class CalendarAlerts {
  /** An alert went off (late = core was off or the PC slept through it). */
  onFire: (a: CalendarAlert, late: boolean) => void = () => {};
  /** The pending list changed (calendar.updated). */
  onChange: (alerts: CalendarAlert[]) => void = () => {};
  private timer: NodeJS.Timeout | null = null;
  private sweeper: NodeJS.Timeout | null = null;
  private lastSig = "";

  constructor(
    private db: Db,
    private store: JarvisCalendar,
    private log: Logger,
    private clock: () => number = Date.now,
  ) {}

  start(): void {
    try {
      this.db.run("DELETE FROM calendar_alerts_sent WHERE at < ?", this.clock() - KEEP_SENT_MS);
    } catch {}
    this.check();
    this.sweeper = setInterval(() => this.check(), SWEEP_MS);
    this.sweeper.unref?.();
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.sweeper) clearInterval(this.sweeper);
    this.timer = this.sweeper = null;
  }

  private sent(key: string): boolean {
    return !!this.db.get("SELECT 1 AS x FROM calendar_alerts_sent WHERE key = ?", key);
  }
  private markSent(key: string): boolean {
    return this.db.run("INSERT OR IGNORE INTO calendar_alerts_sent(key, at) VALUES(?, ?)", key, this.clock()).changes > 0;
  }

  /** Every alert from a little in the past (still due to fire) to the horizon, not yet shown, soonest first. */
  private upcoming(now: number, horizon = ALERT_HORIZON_MS): CalendarAlert[] {
    const out: CalendarAlert[] = [];
    // Alerts can be up to 4 weeks before; all-day ones up to 9 h after midnight.
    for (const i of this.store.instances(now - 86400_000, now + horizon + 29 * 86400_000)) {
      for (const m of i.def.alerts) {
        const a = alertFor(i, m);
        if (a.dueAt > now + horizon) continue;
        // Long overdue for an event that's already started: not an alert any more.
        if (a.dueAt < now - LATE_MS && i.start <= now) continue;
        // Due before the event was made or last changed (made 5 minutes before it starts): nothing to warn about.
        if (a.dueAt < Number(i.row.updated_at) && a.dueAt <= now) continue;
        out.push(a);
      }
    }
    // Linked calendars: the same rules, counted from when the calendar was linked.
    const zone = this.store.zone();
    for (const e of this.store.feedAlertEvents?.(now - 86400_000, now + horizon + 29 * 86400_000) ?? []) {
      for (const m of e.alerts) {
        const a = feedAlertFor(e, m, zone);
        if (a.dueAt > now + horizon) continue;
        if (a.dueAt < now - LATE_MS && e.start <= now) continue;
        if (a.dueAt < e.since && a.dueAt <= now) continue;
        out.push(a);
      }
    }
    return out.filter((a) => !this.sent(a.key)).sort((a, b) => a.dueAt - b.dueAt);
  }

  /** calendar.alerts. */
  pending(): CalendarAlert[] {
    return this.upcoming(this.clock());
  }

  /** Phones showed these (timers.delivered): use them up so core doesn't show them again. Returns the ones used. */
  delivered(keys: string[]): string[] {
    const used: string[] = [];
    for (const k of keys) if (typeof k === "string" && k.startsWith("cal:") && this.markSent(k)) used.push(k);
    if (used.length) this.check();
    return used;
  }

  /** Fire what's due, re-arm for the next one, and tell clients when the list changed (`force`: tell them anyway,
   *  after an event changed). Call after every change. */
  check(force = false): void {
    const now = this.clock();
    let list: CalendarAlert[];
    try {
      list = this.upcoming(now);
    } catch (e) {
      this.log.warn("calendar alerts failed", { err: String(e) });
      return;
    }
    const due = list.filter((a) => a.dueAt <= now);
    for (const a of due) {
      if (!this.markSent(a.key)) continue;
      const late = now - a.dueAt > LATE_MS;
      this.log.info("calendar alert", { late });
      try {
        this.onFire(a, late);
      } catch (e) {
        this.log.warn("calendar alert notify failed", { err: String(e) });
      }
    }
    const rest = due.length ? list.filter((a) => a.dueAt > now) : list;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (rest.length) {
      this.timer = setTimeout(() => this.check(), Math.min(MAX_DELAY, Math.max(250, rest[0].dueAt - now)));
      this.timer.unref?.();
    }
    const sig = rest.map((a) => a.key + a.title + a.body).join("|");
    if (sig !== this.lastSig || force) {
      this.lastSig = sig;
      this.onChange(rest);
    }
  }
}
