/**
 * Google and Outlook calendars next to Argus's own and the ICS feeds. Each account's events for the next weeks
 * are fetched every few minutes and kept in memory; CalendarService merges them (as read-through "feed" events with
 * feedId `acct:<account>`), so the `calendar` tool, the briefing, leave-time notices and the UIs all see them.
 * Writing goes through account_calendar (tools.ts).
 *
 * Also here: what changed since the last look that the owner didn't do (moved or cancelled by the organiser),
 * conflicts (overlaps, and back-to-back events too far apart to get between), and free time within working hours
 * with a buffer around meetings.
 */
import type { CalendarEvent, FreeSlot } from "@jarvis/protocol";
import { blocks, freeSlots } from "../calendar/plan.ts";
import type { FeedAlertEvent } from "../calendar/store.ts";
import { addDays, fmtDay, fmtHm, toEpoch, wallOf, weekdayOf, type Hm } from "../calendar/zone.ts";
import type { AcctEvent, CalProvider } from "./types.ts";

export const SYNC_FROM_MS = 86400_000;
export const SYNC_DAYS = 35;
const MINE_MS = 15 * 60_000;

export interface CalAccount {
  id: string;
  email: string;
  provider: "google" | "microsoft";
  cal: CalProvider;
  /** When the account was connected (alerts due before that aren't shown). */
  addedAt?: number;
}

/** Minutes before a timed account event when the provider didn't say (the same default as a linked iCal feed). */
const DEFAULT_ACCOUNT_ALERT = 15;

export interface CalChange {
  kind: "moved" | "cancelled";
  account: string;
  event: AcctEvent;
  /** moved: where it was. */
  before?: { start: number; end: number };
}

export interface WorkHours {
  start: Hm;
  end: Hm;
  /** 0 = Sunday … 6 = Saturday. */
  days: number[];
}

export const DEFAULT_WORK: WorkHours = { start: { hh: 9, mm: 0 }, end: { hh: 17, mm: 30 }, days: [1, 2, 3, 4, 5] };

const label = (a: CalAccount, ev: AcctEvent) => (ev.calendarName.toLowerCase() === a.email.toLowerCase() || /^calendar$/i.test(ev.calendarName) ? `${a.provider === "google" ? "Google" : "Outlook"} (${a.email})` : `${ev.calendarName} (${a.provider === "google" ? "Google" : "Outlook"})`);

/** An account event as a merged-calendar event (none for cancelled or declined ones). */
export function toCalendarEvent(a: CalAccount, ev: AcctEvent): CalendarEvent | null {
  if (ev.cancelled || ev.myResponse === "declined") return null;
  const e: CalendarEvent = { id: `acct:${a.id}:${ev.id}`, feedId: `acct:${a.id}`, title: ev.title, start: ev.start, end: ev.end, source: "feed", calendarName: label(a, ev) };
  if (ev.allDay) e.allDay = true;
  if (ev.location) e.location = ev.location;
  if (ev.notes) e.notes = ev.notes;
  if (ev.updated) e.updatedAt = ev.updated;
  return e;
}

export class AccountCalendars {
  private cache = new Map<string, { from: number; to: number; at: number; events: AcctEvent[] }>();
  private errors = new Map<string, string>();
  /** Events Argus itself changed lately (`account|id` → when), so they aren't reported as someone else's change. */
  private mine = new Map<string, number>();
  private syncing: Promise<CalChange[]> | null = null;
  /** After a sync or a patch changed what's loaded (CalendarService sets it: alerts re-arm, clients refetch). */
  onChange: () => void = () => {};

  constructor(
    private accounts: () => CalAccount[],
    private now: () => number = Date.now,
  ) {}

  any(): boolean {
    return this.accounts().length > 0;
  }

  error(account: string): string | undefined {
    return this.errors.get(account);
  }

  lastSync(account: string): number | undefined {
    return this.cache.get(account)?.at;
  }

  /** Argus changed this event: don't call it someone else's change. */
  touched(account: string, id: string): void {
    this.mine.set(`${account}|${id}`, this.now());
  }

  /** Refresh every account's window; returns changes someone else made since the last sync. Never throws. */
  sync(): Promise<CalChange[]> {
    if (this.syncing) return this.syncing;
    this.syncing = this.doSync().finally(() => (this.syncing = null));
    return this.syncing;
  }

  private async doSync(): Promise<CalChange[]> {
    const now = this.now();
    for (const [k, t] of this.mine) if (now - t > MINE_MS) this.mine.delete(k);
    const changes: CalChange[] = [];
    const ids = new Set<string>();
    for (const a of this.accounts()) {
      ids.add(a.id);
      const from = now - SYNC_FROM_MS;
      const to = now + SYNC_DAYS * 86400_000;
      let events: AcctEvent[];
      try {
        events = await a.cal.events(from, to);
        this.errors.delete(a.id);
      } catch (e) {
        this.errors.set(a.id, (e as Error).message);
        continue;
      }
      const prev = this.cache.get(a.id);
      if (prev) changes.push(...diffEvents(a.id, prev.events, events, now, (id) => this.mine.has(`${a.id}|${id}`)));
      this.cache.set(a.id, { from, to, at: now, events });
    }
    for (const k of this.cache.keys()) if (!ids.has(k)) this.cache.delete(k);
    this.onChange();
    return changes;
  }

  /** Raw account events overlapping [from, to) from what's loaded, with their account. */
  raw(from: number, to: number): { account: CalAccount; event: AcctEvent }[] {
    const out: { account: CalAccount; event: AcctEvent }[] = [];
    for (const a of this.accounts()) for (const ev of this.cache.get(a.id)?.events ?? []) if (ev.start < to && Math.max(ev.end, ev.start + 1) > from) out.push({ account: a, event: ev });
    return out;
  }

  /** Merged-calendar events overlapping [from, to). Inside the synced window from memory; outside it, fetched (up to
   *  8 s per account, skipped on failure). */
  async events(from: number, to: number): Promise<CalendarEvent[]> {
    const out: CalendarEvent[] = [];
    for (const a of this.accounts()) {
      const c = this.cache.get(a.id);
      let list: AcctEvent[] = [];
      if (c && from >= c.from && to <= c.to) list = c.events;
      else {
        try {
          list = await Promise.race([a.cal.events(from, to), new Promise<AcctEvent[]>((_, bad) => setTimeout(() => bad(new Error("timeout")), 8000).unref?.())]);
        } catch {
          list = c?.events ?? [];
        }
      }
      for (const ev of list) {
        if (!(ev.start < to && Math.max(ev.end, ev.start + 1) > from)) continue;
        const e = toCalendarEvent(a, ev);
        if (e) out.push(e);
      }
    }
    return out;
  }

  /**
   * Account events in [from, to) that get an alert, from what's loaded (never fetches): each event's own reminders
   * (Google's popups or the calendar's defaults, Outlook's reminder), none when they're turned off there, and 15
   * minutes before a timed event when the provider didn't say. Cancelled and declined events get none.
   */
  alertEvents(from: number, to: number): FeedAlertEvent[] {
    const out: FeedAlertEvent[] = [];
    for (const { account: a, event: ev } of this.raw(from, to)) {
      const e = toCalendarEvent(a, ev);
      if (!e) continue;
      const alerts = ev.reminders ?? (ev.allDay ? [] : [DEFAULT_ACCOUNT_ALERT]);
      if (!alerts.length) continue;
      out.push({ id: e.id, feedId: e.feedId, title: e.title, start: e.start, end: e.end, allDay: !!e.allDay, ...(e.location ? { location: e.location } : {}), alerts, since: a.addedAt ?? 0 });
    }
    return out;
  }

  /** Put a changed event straight into the cache (no wait for the next sync). */
  patch(account: string, ev: AcctEvent | { id: string; removed: true }): void {
    const c = this.cache.get(account);
    if (!c) return;
    c.events = c.events.filter((e) => e.id !== ev.id);
    if (!("removed" in ev)) c.events.push(ev);
    c.events.sort((a, b) => a.start - b.start);
    this.onChange();
  }
}

/** Changes between two snapshots that the owner didn't make: start/end moved, or newly cancelled. Only events still
 *  to come, and only ones someone else organises (moving your own meeting isn't news to you). */
export function diffEvents(account: string, before: AcctEvent[], after: AcctEvent[], now: number, byJarvis: (id: string) => boolean): CalChange[] {
  const old = new Map(before.map((e) => [e.id, e]));
  const out: CalChange[] = [];
  for (const n of after) {
    const p = old.get(n.id);
    if (!p || n.isOrganizer || byJarvis(n.id)) continue;
    if (Math.max(n.start, p.start) < now) continue;
    if (n.cancelled && !p.cancelled) out.push({ kind: "cancelled", account, event: n });
    else if (!n.cancelled && (n.start !== p.start || n.end !== p.end)) out.push({ kind: "moved", account, event: n, before: { start: p.start, end: p.end } });
  }
  return out;
}

// ───────────── conflicts ─────────────

export interface Conflict {
  kind: "overlap" | "travel";
  a: CalendarEvent;
  b: CalendarEvent;
  /** travel: minutes needed and minutes there are. */
  needMin?: number;
  gapMin?: number;
  /** One line: what to do about it. */
  fix: string;
}

/** Travel time in seconds between two places (null = unknown). */
export type Travel = (from: string, to: string) => Promise<number | null>;

const ONLINE = /\b(zoom|teams|meet\.google|google meet|webex|skype|online|virtual|phone call|call|remote|hangout)\b|https?:\/\//i;
const normPlace = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Same meeting on two calendars (an invite that is on both the Google and the Outlook calendar). */
const sameMeeting = (a: CalendarEvent, b: CalendarEvent) => a.start === b.start && a.end === b.end && normPlace(a.title) === normPlace(b.title);

export async function findConflicts(events: CalendarEvent[], o: { zone: string; travel?: Travel; work?: WorkHours; bufferMin?: number; now?: number; maxTravelChecks?: number }): Promise<Conflict[]> {
  const ev = events.filter(blocks).sort((x, y) => x.start - y.start);
  const out: Conflict[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < ev.length; i++)
    for (let j = i + 1; j < ev.length && ev[j].start < ev[i].end!; j++) {
      const a = ev[i];
      const b = ev[j];
      if (sameMeeting(a, b)) continue;
      const k = `${a.id}|${b.id}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ kind: "overlap", a, b, fix: overlapFix(a, b, events, o) });
    }
  if (o.travel) {
    let checks = 0;
    for (let i = 0; i + 1 < ev.length; i++) {
      const a = ev[i];
      // The next event that starts after this one ends (an overlap is already reported).
      const b = ev.slice(i + 1).find((x) => x.start >= a.end! && !sameMeeting(a, x));
      if (!b || !a.location || !b.location) continue;
      const gap = (b.start - a.end!) / 60_000;
      if (gap > 180) continue;
      if (ONLINE.test(a.location) || ONLINE.test(b.location) || normPlace(a.location) === normPlace(b.location)) continue;
      if (checks++ >= (o.maxTravelChecks ?? 8)) break;
      const s = await o.travel(a.location, b.location).catch(() => null);
      if (s === null) continue;
      const need = Math.ceil(s / 60);
      if (need <= gap) continue;
      out.push({ kind: "travel", a, b, needMin: need, gapMin: Math.round(gap), fix: travelFix(a, b, need, events, o) });
    }
  }
  return out;
}

const brief = (e: CalendarEvent, zone: string) => `${e.title} (${fmtHm(wallOf(e.start, zone))}–${fmtHm(wallOf(e.end!, zone))})`;

/** A later free slot of the same length on that day, within working hours and with the buffer. */
function laterSlot(e: CalendarEvent, events: CalendarEvent[], o: { zone: string; work?: WorkHours; bufferMin?: number; now?: number }): FreeSlot | null {
  const len = e.end! - e.start;
  const d = wallOf(e.start, o.zone);
  const dayStart = toEpoch({ y: d.y, m: d.m, d: d.d }, o.zone);
  const dayEnd = toEpoch(addDays(d, 1), o.zone);
  const slots = freeWithin(
    events.filter((x) => x.id !== e.id),
    dayStart,
    dayEnd,
    o.zone,
    { minutes: Math.round(len / 60_000), work: o.work ?? DEFAULT_WORK, bufferMin: o.bufferMin ?? 0, notBefore: o.now, anyDay: true },
  );
  return slots[0] ?? null;
}

function overlapFix(a: CalendarEvent, b: CalendarEvent, events: CalendarEvent[], o: { zone: string; work?: WorkHours; bufferMin?: number; now?: number }): string {
  // Move the one that's easier to move: Argus's own first, then the later one.
  const mover = a.source === "jarvis" && b.source !== "jarvis" ? a : b;
  const keep = mover === a ? b : a;
  const slot = laterSlot(mover, events, o);
  if (slot) return `Move ${mover.title} to ${fmtHm(wallOf(slot.start, o.zone))}, after ${keep.title}, or decline one of them.`;
  return `Decline one of them, or move ${mover.title} to another day.`;
}

function travelFix(a: CalendarEvent, b: CalendarEvent, need: number, events: CalendarEvent[], o: { zone: string; work?: WorkHours; bufferMin?: number; now?: number }): string {
  const short = need - Math.round((b.start - a.end!) / 60_000);
  const later = laterSlot({ ...b, start: a.end! + need * 60_000 - 1, end: a.end! + need * 60_000 - 1 + (b.end! - b.start) }, events, o);
  const move = later && later.start >= a.end! + need * 60_000 ? ` or move ${b.title} to ${fmtHm(wallOf(later.start, o.zone))}` : "";
  return `Leave ${a.title} ${short} min early${move}.`;
}

export function conflictText(c: Conflict, zone: string, nowYear?: number): string {
  const day = fmtDay(wallOf(c.a.start, zone), nowYear);
  if (c.kind === "overlap") return `${day}: ${brief(c.a, zone)} overlaps ${brief(c.b, zone)}. ${c.fix}`;
  return `${day}: ${c.needMin} min to get from ${c.a.title} (${c.a.location}) to ${c.b.title} (${c.b.location}), but only ${c.gapMin} min between them. ${c.fix}`;
}

// ───────────── free time ─────────────

/** Free stretches of at least `minutes` inside working hours on working days, keeping `bufferMin` clear around
 *  every meeting. `anyDay`: weekends and other days off count too (still within the hours). */
export function freeWithin(events: CalendarEvent[], from: number, to: number, zone: string, o: { minutes: number; work: WorkHours; bufferMin: number; notBefore?: number; anyDay?: boolean }): FreeSlot[] {
  const buf = Math.max(0, o.bufferMin) * 60_000;
  const padded = events.filter(blocks).map((e) => ({ ...e, start: e.start - buf, end: e.end! + buf }));
  const slots = freeSlots(padded, from, to, zone, { minutes: o.minutes, dayStart: o.work.start, dayEnd: o.work.end, notBefore: o.notBefore });
  if (o.anyDay) return slots;
  return slots.filter((s) => o.work.days.includes(weekdayOf(wallOf(s.start, zone))));
}
