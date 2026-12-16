/**
 * Argus's own calendar: events it can read and write (Proton Calendar and other linked calendars are read-only
 * feeds, feeds.ts). Stored in SQLite (db v9 `calendar_events`) as wall-clock times plus an IANA zone, with an
 * RRULE for repeats, so expansion (ics.ts expandRrule) keeps a weekly 09:00 at 09:00 across DST.
 *
 * A repeating event is one master row. "This one" changes make an override row (series_id + recurrence_id = the
 * occurrence's original start); "this one" deletes add an exdate; "this and following" splits the series (the
 * master ends the day before, a new series starts there); "all" changes the master, moving exdates and overrides
 * with it when its timing moves. Deletes are soft (deleted_at) so phone sync and undo can see them.
 *
 * Every change returns an UndoSpec (calendar_restore: the series' rows as they were, plus rows the change made).
 */
import type { CalendarEvent, CalendarRepeat } from "@jarvis/protocol";
import type { Db } from "../db.ts";
import type { UndoSpec } from "../tools/types.ts";
import { shortId } from "../util/misc.ts";
import { expandRrule, type IcsDate } from "./ics.ts";
import { fromRrule, toRrule, validateCalRepeat } from "./rules.ts";
import { addDays, daysBetween, fmtWall, fmtYmd, parseLocal, systemZone, toEpoch, validZone, wallOf, type Wall, type Ymd } from "./zone.ts";

export const JARVIS_FEED_ID = "jarvis";
export const JARVIS_CALENDAR_NAME = "Argus";
export const TITLE_CHARS = 200;
const TEXT_CHARS = 2000;
const MAX_ALERTS = 5;
const MAX_EVENTS = 20_000;
/** Series moves remembered for [JarvisCalendar.resolve]. */
const MAX_MOVES = 200;
/** Deleted rows are kept this long (sync and undo), then purged. */
const PURGE_AFTER_MS = 60 * 86400_000;

export interface EventRow {
  id: string;
  title: string;
  start_local: string;
  end_local: string;
  tz: string;
  all_day: number;
  location: string | null;
  notes: string | null;
  alerts_json: string | null;
  rrule: string | null;
  exdates_json: string | null;
  series_id: string | null;
  recurrence_id: number | null;
  client_key: string | null;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

/** An event's definition in wall-clock terms. `end` is exclusive (all-day: the day after the last day). */
export interface EventDef {
  title: string;
  start: Wall;
  end: Wall;
  tz: string;
  allDay: boolean;
  location?: string;
  notes?: string;
  alerts: number[];
  repeat?: CalendarRepeat;
}

export type Scope = "one" | "following" | "all";

/** Changes to an event, already resolved to wall-clock times (null clears a text field / stops repeating). */
export interface EventChanges {
  title?: string;
  start?: Wall;
  end?: Wall;
  allDay?: boolean;
  tz?: string;
  location?: string | null;
  notes?: string | null;
  alerts?: number[];
  repeat?: CalendarRepeat | null;
}

export class CalendarError extends Error {}
/** A repeating event was changed or deleted without saying which occurrences ("one", "following" or "all"). */
export class ScopeNeeded extends CalendarError {
  constructor() {
    super("This event repeats: say whether to change just this one, this and the following ones, or all of them.");
  }
}

// ───────────────────────────── row helpers ─────────────────────────────

const parseJson = <T>(s: string | null | undefined, d: T): T => {
  if (!s) return d;
  try {
    return JSON.parse(s) as T;
  } catch {
    return d;
  }
};

export function cleanTitle(s: unknown): string {
  const t = String(s ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > TITLE_CHARS ? t.slice(0, TITLE_CHARS - 1).trimEnd() + "…" : t;
}
const cleanText = (s: unknown, n = TEXT_CHARS): string | undefined => {
  const t = String(s ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, " ").trim();
  return t ? t.slice(0, n) : undefined;
};
export function cleanAlerts(a: unknown): number[] {
  const arr = Array.isArray(a) ? a : a === undefined || a === null ? [] : [a];
  return [...new Set(arr.map((x) => Math.round(Number(x))).filter((x) => Number.isFinite(x) && x >= 0 && x <= 4 * 7 * 1440))].sort((x, y) => x - y).slice(0, MAX_ALERTS);
}

function wallFrom(s: string, allDay: boolean): Wall {
  const p = parseLocal(s);
  if (!p) throw new CalendarError("A stored event has a broken time.");
  return { y: p.y, m: p.m, d: p.d, hh: allDay ? 0 : (p.hh ?? 0), mm: allDay ? 0 : (p.mm ?? 0) };
}
const fmtFor = (w: Wall, allDay: boolean) => (allDay ? fmtYmd(w) : fmtWall(w));

export function defOf(r: EventRow): EventDef {
  const allDay = !!r.all_day;
  const d: EventDef = { title: r.title, start: wallFrom(r.start_local, allDay), end: wallFrom(r.end_local, allDay), tz: r.tz, allDay, alerts: cleanAlerts(parseJson(r.alerts_json, [])) };
  if (r.location) d.location = r.location;
  if (r.notes) d.notes = r.notes;
  if (r.rrule) {
    const rep = fromRrule(r.rrule, r.tz);
    if (rep) d.repeat = rep;
  }
  return d;
}

const epochOf = (w: Wall, tz: string) => toEpoch(w, tz);
const startEpoch = (d: EventDef) => epochOf(d.start, d.tz);
const endEpoch = (d: EventDef) => epochOf(d.end, d.tz);
const sameWall = (a: Wall, b: Wall) => a.y === b.y && a.m === b.m && a.d === b.d && a.hh === b.hh && a.mm === b.mm;
const dateOf = (w: Wall): Ymd => ({ y: w.y, m: w.m, d: w.d });
const withDate = (w: Wall, d: Ymd): Wall => ({ ...w, y: d.y, m: d.m, d: d.d });

/** Validates a definition (throws CalendarError with a plain reason). */
export function checkDef(d: EventDef): EventDef {
  if (!d.title) throw new CalendarError("The event needs a title.");
  if (!validZone(d.tz)) throw new CalendarError(`Unknown time zone "${d.tz}".`);
  if (d.allDay) {
    d.start = { ...d.start, hh: 0, mm: 0 };
    d.end = { ...d.end, hh: 0, mm: 0 };
    if (daysBetween(d.start, d.end) < 1) d.end = { ...addDays(d.start, 1), hh: 0, mm: 0 };
  }
  const s = startEpoch(d);
  const e = endEpoch(d);
  if (!(e > s)) throw new CalendarError("The end must be after the start.");
  if (e - s > 366 * 86400_000) throw new CalendarError("An event can't be longer than a year.");
  if (d.start.y < 1970 || d.start.y > 2200) throw new CalendarError("That date is out of range.");
  if (d.repeat) d.repeat = validateCalRepeat(d.repeat);
  return d;
}

// ───────────────────────────── expansion ─────────────────────────────

export interface Instance {
  /** The master (series) id. */
  eventId: string;
  /** Original start of a repeating event's occurrence (undefined for one-offs). */
  occurrence?: number;
  start: number;
  end: number;
  def: EventDef;
  row: EventRow;
}

function icsStart(d: EventDef): IcsDate {
  // All-day events expand at midnight in their own zone (not as "floating").
  return { y: d.start.y, m: d.start.m, d: d.start.d, hh: d.allDay ? 0 : d.start.hh, mm: d.allDay ? 0 : d.start.mm, ss: 0, zone: d.tz, allDay: false };
}

/** End of an instance that starts at `s` (all-day: the same number of days later; timed: the same length). */
function instanceEnd(d: EventDef, s: number): number {
  if (d.allDay) {
    const w = wallOf(s, d.tz);
    return toEpoch(addDays(w, daysBetween(d.start, d.end)), d.tz);
  }
  return s + (endEpoch(d) - startEpoch(d));
}

/** Occurrence starts of a master row overlapping [from, to) (before exdates/overrides are taken out). */
export function seriesStarts(r: EventRow, d: EventDef, from: number, to: number): number[] {
  const len = endEpoch(d) - startEpoch(d);
  if (!r.rrule) {
    const s = startEpoch(d);
    return s < to && s + len > from ? [s] : [];
  }
  return expandRrule(icsStart(d), r.rrule, from - len, to);
}

// ───────────────────────────── store ─────────────────────────────

export interface StoreOpts {
  zone?: () => string;
  clock?: () => number;
}

/** An event of a linked calendar with the alerts it gets (calendar/alerts.ts). */
export interface FeedAlertEvent {
  /** The CalendarEvent id calendar.events gives this occurrence. */
  id: string;
  feedId: string;
  title: string;
  start: number;
  end?: number;
  allDay: boolean;
  location?: string;
  /** Minutes before the start. */
  alerts: number[];
  /** When the calendar was linked: alerts due before that aren't shown. */
  since: number;
}

export class JarvisCalendar {
  /** After every change (create, update, delete, restore). */
  onChange: () => void = () => {};
  /** The linked calendars' events in [from, to) that get alerts, from what's already loaded (never fetches). Set by
   *  CalendarService, so the alerts that read this store see the linked calendars too. */
  feedAlertEvents?: (from: number, to: number) => FeedAlertEvent[];
  readonly zone: () => string;
  private clock: () => number;
  /**
   * Series moved ("all" with a new time or day) or split ("this and following") by this process, oldest first. A phone
   * replaying offline edits names occurrences as they were when it last fetched the calendar: its screen keeps those
   * ids, also for occurrences its own queued edits moved, until it fetches again after the whole queue. [resolve]
   * finds where they went. `oldDef` → `newDef`: what the moved occurrences were and became; `fromDef`: the `from`
   * series just before. In memory only (a replay is minutes, not days), at most MAX_MOVES.
   */
  private moves: { seq: number; from: string; minOcc: number; to: string; oldDef: EventDef; newDef: EventDef; fromDef: EventDef; appliedAt: number }[] = [];
  private moveSeq = 0;
  /** Per device, how many moves there had been when it last fetched the calendar ([seenBy]). */
  private fetched = new Map<string, number>();

  constructor(
    private db: Db,
    opts: StoreOpts = {},
  ) {
    this.zone = opts.zone ?? systemZone;
    this.clock = opts.clock ?? Date.now;
    this.purge();
  }

  private purge(): void {
    try {
      this.db.run("DELETE FROM calendar_events WHERE deleted_at IS NOT NULL AND deleted_at < ?", this.clock() - PURGE_AFTER_MS);
    } catch {}
  }

  row(id: string): EventRow | undefined {
    return this.db.get<EventRow>("SELECT * FROM calendar_events WHERE id = ?", id);
  }

  /** When an event's series last changed (what `at` is compared with), or undefined when it's gone. */
  changedAt(eventId: string): number | undefined {
    try {
      return Number(this.master(eventId).updated_at);
    } catch {
      return undefined;
    }
  }

  /**
   * Where an occurrence named before a move or split now is: the moves since, oldest first, each followed or not.
   *  - A split ("this and following") named by the old series and a date at or after the split: always followed (a
   *    caller that had seen the split would name the new series).
   *  - A move of the whole series the caller hasn't seen: followed, even when the old date is still one of the
   *    series' (a daily series moved a day, a weekly one a week, Mon/Wed moved to Wed/Fri). Unseen: made since the
   *    device last fetched the calendar ([seenBy]), or applied after the edit was made (`at`, on this PC's clock, not
   *    raised by OwnWrites).
   *  - One it may have seen (a device that hasn't fetched since this process started, a client with no device):
   *    followed only when the date doesn't fit the series as the caller last saw it, and fits the move's old shape
   *    and not its new one. So a date the caller already sees at its new place is never moved again, and one deleted
   *    there ("delete this one") isn't handed on to its neighbour.
   */
  resolve(eventId: string, occurrence: number | undefined, at?: number, device?: string): { eventId: string; occurrence: number | undefined } {
    if (occurrence === undefined) return { eventId, occurrence };
    const after = at !== undefined && Number.isFinite(at) ? at : Infinity;
    const known = device !== undefined ? this.fetched.get(device) : undefined;
    const cut = this.moves.findIndex((m) => (known !== undefined && m.seq > known) || m.appliedAt > after);
    const seen = cut < 0 ? this.moves : this.moves.slice(0, cut);
    const unseen = cut < 0 ? [] : this.moves.slice(cut);
    type Move = (typeof this.moves)[number];
    type Occ = { eventId: string; occurrence: number };
    const applies = (m: Move, c: Occ) => m.from === c.eventId && c.occurrence >= m.minOcc;
    const step = (m: Move, c: Occ): Occ => ({ eventId: m.to, occurrence: this.remapOne(m.oldDef, m.newDef, c.occurrence) });
    let cur: Occ = { eventId, occurrence };
    // The series as the caller saw it last: just before the first move it hasn't seen, else as it is now.
    let shown: EventDef | undefined = unseen.find((m) => m.from === eventId)?.fromDef;
    if (!shown) {
      try {
        shown = defOf(this.master(eventId));
      } catch {}
    }
    if (!shown || !fits(shown, occurrence)) {
      for (const m of seen) {
        if (applies(m, cur) && (m.from !== m.to || (!fits(m.newDef, cur.occurrence) && fits(m.oldDef, cur.occurrence)))) cur = step(m, cur);
      }
    }
    for (const m of unseen) if (applies(m, cur)) cur = step(m, cur);
    return cur;
  }

  /** `device` just read the calendar (calendar.events): it has seen every move so far. */
  seenBy(device: string): void {
    this.fetched.delete(device);
    this.fetched.set(device, this.moveSeq);
    if (this.fetched.size > 64) this.fetched.delete(this.fetched.keys().next().value!);
  }

  private moved(from: string, minOcc: number, to: string, oldDef: EventDef, newDef: EventDef, fromDef: EventDef): void {
    this.moves.push({ seq: ++this.moveSeq, from, minOcc, to, oldDef, newDef, fromDef, appliedAt: this.clock() });
    if (this.moves.length > MAX_MOVES) this.moves.shift();
  }
  private live(): EventRow[] {
    return this.db.all<EventRow>("SELECT * FROM calendar_events WHERE deleted_at IS NULL ORDER BY start_local ASC");
  }
  private overridesOf(seriesId: string, includeDeleted = false): EventRow[] {
    return this.db.all<EventRow>(`SELECT * FROM calendar_events WHERE series_id = ?${includeDeleted ? "" : " AND deleted_at IS NULL"}`, seriesId);
  }
  /** A live master (series or one-off) by id; throws when it's gone. */
  master(id: string): EventRow {
    const r = this.row(id);
    if (!r || r.deleted_at) throw new CalendarError("That event isn't on Argus's calendar any more.");
    if (r.series_id) return this.master(r.series_id);
    return r;
  }
  count(): number {
    return Number(this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM calendar_events WHERE deleted_at IS NULL AND series_id IS NULL")?.n ?? 0);
  }

  /** Every instance overlapping [from, to), sorted by start. */
  instances(from: number, to: number): Instance[] {
    const rows = this.live();
    const overrides = new Map<string, EventRow[]>();
    for (const r of rows) if (r.series_id) (overrides.get(r.series_id) ?? overrides.set(r.series_id, []).get(r.series_id)!).push(r);
    const out: Instance[] = [];
    for (const r of rows) {
      if (r.series_id) continue;
      let d: EventDef;
      try {
        d = defOf(r);
      } catch {
        continue;
      }
      const ov = overrides.get(r.id) ?? [];
      if (r.rrule) {
        const skip = new Set<number>([...parseJson<number[]>(r.exdates_json, []), ...ov.map((o) => Number(o.recurrence_id))]);
        for (const s of seriesStarts(r, d, from, to)) if (!skip.has(s)) out.push({ eventId: r.id, occurrence: s, start: s, end: instanceEnd(d, s), def: d, row: r });
        for (const o of ov) {
          let od: EventDef;
          try {
            od = defOf(o);
          } catch {
            continue;
          }
          const s = startEpoch(od);
          const e = endEpoch(od);
          if (s < to && e > from) out.push({ eventId: r.id, occurrence: Number(o.recurrence_id), start: s, end: e, def: { ...od, ...(d.repeat ? { repeat: d.repeat } : {}) }, row: o });
        }
      } else {
        const s = startEpoch(d);
        const e = endEpoch(d);
        if (s < to && e > from) out.push({ eventId: r.id, start: s, end: e, def: d, row: r });
      }
      if (out.length > MAX_EVENTS) break;
    }
    return out.sort((a, b) => a.start - b.start || a.def.title.localeCompare(b.def.title));
  }

  /** Protocol view of an instance. */
  static view(i: Instance): CalendarEvent {
    const e: CalendarEvent = {
      id: i.occurrence !== undefined ? `j:${i.eventId}:${i.occurrence}` : `j:${i.eventId}`,
      feedId: JARVIS_FEED_ID,
      source: "jarvis",
      calendarName: JARVIS_CALENDAR_NAME,
      eventId: i.eventId,
      title: i.def.title,
      start: i.start,
      end: i.end,
      tz: i.def.tz,
      updatedAt: Number(i.row.updated_at),
    };
    if (i.def.allDay) e.allDay = true;
    if (i.def.location) e.location = i.def.location;
    if (i.def.notes) e.notes = i.def.notes;
    if (i.def.alerts.length) e.alerts = i.def.alerts;
    if (i.occurrence !== undefined) e.occurrence = i.occurrence;
    if (i.def.repeat) e.repeat = i.def.repeat;
    return e;
  }

  events(from: number, to: number): CalendarEvent[] {
    return this.instances(from, to).map(JarvisCalendar.view);
  }

  /** The instance of `eventId` named by `occurrence` (or the one-off / the series' next one). */
  instance(eventId: string, occurrence?: number): Instance | undefined {
    const m = this.master(eventId);
    const d = defOf(m);
    if (!m.rrule) return { eventId: m.id, start: startEpoch(d), end: endEpoch(d), def: d, row: m };
    if (occurrence === undefined) {
      const now = this.clock();
      return this.instances(now - 86400_000, now + 800 * 86400_000).find((i) => i.eventId === m.id && i.end > now) ?? this.instances(startEpoch(d), startEpoch(d) + 1).find((i) => i.eventId === m.id);
    }
    const ov = this.overridesOf(m.id).find((o) => Number(o.recurrence_id) === occurrence);
    if (ov) {
      const od = defOf(ov);
      return { eventId: m.id, occurrence, start: startEpoch(od), end: endEpoch(od), def: { ...od, ...(d.repeat ? { repeat: d.repeat } : {}) }, row: ov };
    }
    const ex = new Set(parseJson<number[]>(m.exdates_json, []));
    if (ex.has(occurrence) || !seriesStarts(m, d, occurrence, occurrence + 1).includes(occurrence)) return undefined;
    return { eventId: m.id, occurrence, start: occurrence, end: instanceEnd(d, occurrence), def: d, row: m };
  }

  // ───────────── writes ─────────────

  // Sync compares the time of the change. Stamping a replay with the time of reconnect blocks
  // every subsequent offline edit of that series, even edits to different occurrences.
  private editedAt(at?: number): number {
    const now = this.clock();
    return at !== undefined && Number.isFinite(at) && at > 0 ? Math.min(at, now) : now;
  }

  private insert(id: string, d: EventDef, extra: { seriesId?: string; recurrenceId?: number; clientKey?: string; exdates?: number[]; rrule?: string | null; createdAt?: number; at?: number } = {}): void {
    const now = this.editedAt(extra.at);
    const rrule = extra.rrule !== undefined ? extra.rrule : d.repeat ? toRrule(d.repeat, d.start, d.tz) : null;
    this.db.run(
      `INSERT INTO calendar_events(id, title, start_local, end_local, tz, all_day, location, notes, alerts_json, rrule, exdates_json, series_id, recurrence_id, client_key, created_at, updated_at, deleted_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      id,
      d.title,
      fmtFor(d.start, d.allDay),
      fmtFor(d.end, d.allDay),
      d.tz,
      d.allDay ? 1 : 0,
      d.location ?? null,
      d.notes ?? null,
      JSON.stringify(d.alerts),
      rrule,
      extra.exdates?.length ? JSON.stringify(extra.exdates) : null,
      extra.seriesId ?? null,
      extra.recurrenceId ?? null,
      extra.clientKey ?? null,
      extra.createdAt ?? now,
      now,
    );
  }

  private write(id: string, d: EventDef, exdates: number[] | undefined, rrule?: string | null, at?: number): void {
    const r = rrule !== undefined ? rrule : d.repeat ? toRrule(d.repeat, d.start, d.tz) : null;
    this.db.run(
      "UPDATE calendar_events SET title = ?, start_local = ?, end_local = ?, tz = ?, all_day = ?, location = ?, notes = ?, alerts_json = ?, rrule = ?, exdates_json = ?, updated_at = ?, deleted_at = NULL WHERE id = ?",
      d.title,
      fmtFor(d.start, d.allDay),
      fmtFor(d.end, d.allDay),
      d.tz,
      d.allDay ? 1 : 0,
      d.location ?? null,
      d.notes ?? null,
      JSON.stringify(d.alerts),
      r,
      exdates?.length ? JSON.stringify(exdates) : null,
      this.editedAt(at),
      id,
    );
  }

  private softDelete(ids: string[]): void {
    const now = this.clock();
    for (const id of ids) this.db.run("UPDATE calendar_events SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL", now, now, id);
  }

  /** Rows of a series as they are now (for undo). */
  private snapshot(masterId: string): EventRow[] {
    const m = this.row(masterId);
    return m ? [m, ...this.overridesOf(masterId, true)] : [];
  }

  /** Normalise a start so a repeating event begins on its first real occurrence ("first Monday" from a Tuesday). */
  private alignStart(d: EventDef): EventDef {
    if (!d.repeat) return d;
    const rr = toRrule(d.repeat, d.start, d.tz);
    const s = startEpoch(d);
    const first = expandRrule(icsStart(d), rr, s, s + 800 * 86400_000, 5000)[0];
    if (first === undefined) throw new CalendarError("That repeat never happens.");
    if (first === s) return d;
    const w = wallOf(first, d.tz);
    const shift = daysBetween(d.start, w);
    const out = { ...d, start: withDate(d.start, w), end: withDate(d.end, addDays(dateOf(d.end), shift)) };
    return out;
  }

  create(input: EventDef, opts: { key?: string; at?: number } = {}): { instance: Instance; undo: UndoSpec; existing?: boolean } {
    const key = opts.key ? String(opts.key).slice(0, 120) : undefined;
    if (key) {
      const old = this.db.get<EventRow>("SELECT * FROM calendar_events WHERE client_key = ?", key);
      if (old) {
        const inst = old.deleted_at ? undefined : this.instance(old.id);
        if (inst) return { instance: inst, undo: { kind: "calendar_restore", rows: [], created: [] }, existing: true };
        throw new CalendarError("That event was already added and then deleted.");
      }
    }
    if (this.count() >= MAX_EVENTS) throw new CalendarError("Argus's calendar is full.");
    let d = checkDef({ ...input, title: cleanTitle(input.title), alerts: cleanAlerts(input.alerts), location: cleanText(input.location, 200), notes: cleanText(input.notes) });
    // A repeating event's monthly-nth weekday comes from its start; keep the rule tied to the given start.
    const rrule = d.repeat ? toRrule(d.repeat, d.start, d.tz) : null;
    d = this.alignStart(d);
    const id = shortId("ev_");
    this.insert(id, d, { clientKey: key, rrule, at: opts.at });
    this.onChange();
    return { instance: this.instance(id)!, undo: { kind: "calendar_restore", rows: [], created: [id] } };
  }

  /**
   * Change an event. `occurrence` names the instance being edited (repeating events); `scope` says which ones.
   * Start/end changes on "all" or "following" move every occurrence by the same amount as the named one moved.
   * `at` (phone sync): an event changed after that keeps its newer state (kept).
   */
  update(eventId: string, occurrence: number | undefined, scope: Scope | undefined, ch: EventChanges, at?: number): { instance?: Instance; undo: UndoSpec; kept?: boolean } {
    const m = this.master(eventId);
    if (at !== undefined && Number.isFinite(at) && Number(m.updated_at) > at) return { instance: this.instance(m.id, occurrence), undo: noUndo, kept: true };
    const before = this.snapshot(m.id);
    const created: string[] = [];
    const md = defOf(m);
    if (!m.rrule || scope === undefined) {
      if (m.rrule) throw new ScopeNeeded();
      const nd = this.alignStart(checkDef(applyChanges(md, ch)));
      this.write(m.id, nd, undefined, undefined, at);
      this.onChange();
      return { instance: this.instance(m.id), undo: { kind: "calendar_restore", rows: before, created } };
    }
    const target = this.instance(m.id, occurrence);
    if (occurrence !== undefined && !target) throw new CalendarError("That occurrence isn't on the calendar any more.");
    const firstOcc = this.firstOccurrence(m, md);
    if (scope === "following" && (occurrence === undefined || occurrence <= firstOcc)) scope = "all";
    if (scope === "one") {
      if (occurrence === undefined || !target) throw new CalendarError("Say which occurrence to change.");
      // An occurrence that isn't an override yet carries the series' own definition, whose start is the series' first
      // day: take its own day and times, or a change that names no time ("rename this one", as the phone sends it)
      // moved it to the first day of the series.
      const wall = (ms: number): Wall => {
        const { wd: _wd, ...w } = wallOf(ms, target.def.tz);
        return w;
      };
      const own: EventDef = target.row.series_id ? target.def : { ...target.def, start: wall(target.start), end: wall(target.end) };
      const base: EventDef = { ...own, repeat: undefined };
      const nd = checkDef(applyChanges(base, { ...ch, repeat: undefined }));
      delete nd.repeat;
      if (target.row.series_id) this.write(target.row.id, nd, undefined, null, at);
      else {
        const id = shortId("ev_");
        this.insert(id, nd, { seriesId: m.id, recurrenceId: occurrence, rrule: null, at });
        created.push(id);
      }
      this.db.run("UPDATE calendar_events SET updated_at = ? WHERE id = ?", this.editedAt(at), m.id);
      this.onChange();
      return { instance: this.instance(m.id, occurrence), undo: { kind: "calendar_restore", rows: before, created } };
    }
    // "all" / "following": move the series by however much the named occurrence moved.
    const ref = target ?? this.instance(m.id, firstOcc)!;
    const moved = movedSeries(md, ref, ch);
    if (scope === "all") {
      const nd = checkDef(moved);
      const { exdates, keepOverrides, dropOverrides } = this.remapExceptions(m, md, nd);
      this.write(m.id, nd, exdates, undefined, at);
      if (JSON.stringify([nd.start, nd.tz, nd.allDay]) !== JSON.stringify([md.start, md.tz, md.allDay])) this.moved(m.id, -Infinity, m.id, md, nd, md);
      for (const [o, rid] of keepOverrides) this.db.run("UPDATE calendar_events SET recurrence_id = ?, updated_at = ? WHERE id = ?", rid, this.clock(), o.id);
      this.softDelete(dropOverrides.map((o) => o.id));
      // Plain fields changed for all of them apply to the moved-off ones too.
      for (const [o] of keepOverrides) {
        const od = followSeries(defOf(o), Number(o.recurrence_id), md, nd);
        const pd = applyChanges(od, { title: ch.title, location: ch.location, notes: ch.notes, alerts: ch.alerts });
        this.write(o.id, checkDef(pd), undefined, null, at);
      }
      this.onChange();
      return { instance: this.instance(m.id, occurrence !== undefined ? this.remapOne(md, nd, occurrence) : undefined), undo: { kind: "calendar_restore", rows: before, created } };
    }
    // following: end the old series the day before, start a new one at the occurrence.
    const occ = occurrence!;
    const occWall = wallOf(occ, md.tz);
    const head: EventDef = { ...md, repeat: { ...md.repeat!, until: fmtYmd(addDays(occWall, -1)) } };
    delete head.repeat!.count;
    const tailRepeat = md.repeat ? { ...md.repeat } : undefined;
    if (tailRepeat?.count) {
      const n = seriesStarts(m, md, startEpoch(md), occ).filter((s) => s < occ).length;
      tailRepeat.count = Math.max(1, tailRepeat.count - n);
    }
    const tailBase: EventDef = { ...md, start: withDate(md.start, occWall), end: withDate(md.end, addDays(dateOf(md.end), daysBetween(md.start, occWall))), ...(tailRepeat ? { repeat: tailRepeat } : {}) };
    const tailRef: Instance = { ...ref, def: tailBase };
    const tail = checkDef(movedSeries(tailBase, tailRef, ch));
    if (ch.repeat === null) delete tail.repeat;
    const tailId = shortId("ev_");
    const ex = parseJson<number[]>(m.exdates_json, []);
    const overrides = this.overridesOf(m.id);
    this.write(m.id, checkDef(head), ex.filter((x) => x < occ), undefined, at);
    const tailRrule = tail.repeat ? toRrule(tail.repeat, tail.start, tail.tz) : null;
    this.insert(tailId, tail, { rrule: tailRrule, exdates: ex.filter((x) => x >= occ).map((x) => this.remapOne(tailBase, tail, x)), at });
    created.push(tailId);
    this.moved(m.id, occ, tailId, tailBase, tail, md);
    for (const o of overrides) {
      if (Number(o.recurrence_id) < occ) continue;
      this.db.run("UPDATE calendar_events SET series_id = ?, recurrence_id = ?, updated_at = ? WHERE id = ?", tailId, this.remapOne(tailBase, tail, Number(o.recurrence_id)), this.clock(), o.id);
      // As for "all": it moves with the rest, and plain fields changed for all of them apply to it too.
      const pd = applyChanges(followSeries(defOf(o), Number(o.recurrence_id), tailBase, tail), { title: ch.title, location: ch.location, notes: ch.notes, alerts: ch.alerts });
      this.write(o.id, checkDef(pd), undefined, null, at);
    }
    this.onChange();
    return { instance: this.instance(tailId), undo: { kind: "calendar_restore", rows: before, created } };
  }

  private firstOccurrence(m: EventRow, d: EventDef): number {
    const s = startEpoch(d);
    return seriesStarts(m, d, s, s + 800 * 86400_000)[0] ?? s;
  }

  /** Where an occurrence of `oldDef` lands in `newDef` (same day shift and the new time of day). */
  private remapOne(oldDef: EventDef, newDef: EventDef, occ: number): number {
    const w = wallOf(occ, oldDef.tz);
    const shift = daysBetween(oldDef.start, newDef.start);
    const nd = addDays(w, shift);
    return toEpoch({ ...nd, hh: newDef.allDay ? 0 : newDef.start.hh, mm: newDef.allDay ? 0 : newDef.start.mm }, newDef.tz);
  }

  /** Exdates and overrides carried over to a changed series: moved with it, dropped when they no longer fall on it. */
  private remapExceptions(m: EventRow, oldDef: EventDef, newDef: EventDef): { exdates: number[]; keepOverrides: [EventRow, number][]; dropOverrides: EventRow[] } {
    const rr = newDef.repeat ? toRrule(newDef.repeat, newDef.start, newDef.tz) : null;
    const fake = { ...m, rrule: rr } as EventRow;
    const valid = (t: number) => (rr ? seriesStarts(fake, newDef, t, t + 1).includes(t) : false);
    const exdates = parseJson<number[]>(m.exdates_json, [])
      .map((x) => this.remapOne(oldDef, newDef, x))
      .filter(valid);
    const keepOverrides: [EventRow, number][] = [];
    const dropOverrides: EventRow[] = [];
    for (const o of this.overridesOf(m.id)) {
      const rid = this.remapOne(oldDef, newDef, Number(o.recurrence_id));
      if (valid(rid)) keepOverrides.push([o, rid]);
      else dropOverrides.push(o);
    }
    return { exdates, keepOverrides, dropOverrides };
  }

  /** Delete an event, one occurrence, or one and the rest. */
  remove(eventId: string, occurrence: number | undefined, scope: Scope | undefined, at?: number): { title: string; undo: UndoSpec; kept?: boolean; what: Scope | "event" } {
    const m = this.master(eventId);
    if (at !== undefined && Number.isFinite(at) && Number(m.updated_at) > at) return { title: m.title, undo: noUndo, kept: true, what: "event" };
    const before = this.snapshot(m.id);
    const md = defOf(m);
    const undo: UndoSpec = { kind: "calendar_restore", rows: before, created: [] };
    if (!m.rrule) {
      this.softDelete([m.id]);
      this.onChange();
      return { title: m.title, undo, what: "event" };
    }
    if (scope === undefined) throw new ScopeNeeded();
    const firstOcc = this.firstOccurrence(m, md);
    if (scope !== "all" && occurrence === undefined) throw new CalendarError("Say which occurrence to delete.");
    if (scope === "following" && occurrence! <= firstOcc) scope = "all";
    if (scope === "all") {
      this.softDelete([m.id, ...this.overridesOf(m.id).map((o) => o.id)]);
      this.onChange();
      return { title: m.title, undo, what: "all" };
    }
    const occ = occurrence!;
    const ov = this.overridesOf(m.id);
    const title = ov.find((o) => Number(o.recurrence_id) === occ)?.title ?? m.title;
    if (scope === "one") {
      const ex = new Set(parseJson<number[]>(m.exdates_json, []));
      ex.add(occ);
      this.softDelete(ov.filter((o) => Number(o.recurrence_id) === occ).map((o) => o.id));
      this.write(m.id, md, [...ex].sort((a, b) => a - b), m.rrule, at);
      // Nothing left of a series with an end: delete it.
      if (md.repeat?.until || md.repeat?.count) {
        const s = startEpoch(md);
        const left = seriesStarts(m, md, s, s + 30 * 366 * 86400_000).filter((t) => !ex.has(t));
        const ovLeft = ov.some((o) => Number(o.recurrence_id) !== occ);
        if (!left.length && !ovLeft) this.softDelete([m.id]);
      }
      this.onChange();
      return { title, undo, what: "one" };
    }
    const occWall = wallOf(occ, md.tz);
    const head: EventDef = { ...md, repeat: { ...md.repeat!, until: fmtYmd(addDays(occWall, -1)) } };
    delete head.repeat!.count;
    this.write(m.id, checkDef(head), parseJson<number[]>(m.exdates_json, []).filter((x) => x < occ), undefined, at);
    this.softDelete(ov.filter((o) => Number(o.recurrence_id) >= occ).map((o) => o.id));
    this.onChange();
    return { title, undo, what: "following" };
  }

  /** Undo: put the series' rows back as they were and take away the rows the change made. Returns rows changed. */
  restore(spec: Extract<UndoSpec, { kind: "calendar_restore" }>): number {
    let n = 0;
    const now = this.clock();
    this.db.tx(() => {
      for (const id of spec.created ?? []) n += this.db.run("UPDATE calendar_events SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL", now, now, id).changes;
      for (const r of (spec.rows ?? []) as unknown as EventRow[]) {
        const cur = this.row(r.id);
        const same = cur && cur.title === r.title && cur.start_local === r.start_local && cur.end_local === r.end_local && cur.rrule === r.rrule && cur.exdates_json === r.exdates_json && (cur.deleted_at ?? null) === (r.deleted_at ?? null) && cur.series_id === r.series_id && cur.recurrence_id === r.recurrence_id && cur.location === r.location && cur.notes === r.notes && cur.alerts_json === r.alerts_json && cur.all_day === r.all_day && cur.tz === r.tz;
        if (same) continue;
        this.db.run(
          `INSERT INTO calendar_events(id, title, start_local, end_local, tz, all_day, location, notes, alerts_json, rrule, exdates_json, series_id, recurrence_id, client_key, created_at, updated_at, deleted_at)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET title = excluded.title, start_local = excluded.start_local, end_local = excluded.end_local, tz = excluded.tz, all_day = excluded.all_day,
             location = excluded.location, notes = excluded.notes, alerts_json = excluded.alerts_json, rrule = excluded.rrule, exdates_json = excluded.exdates_json,
             series_id = excluded.series_id, recurrence_id = excluded.recurrence_id, updated_at = excluded.updated_at, deleted_at = excluded.deleted_at`,
          r.id,
          r.title,
          r.start_local,
          r.end_local,
          r.tz,
          r.all_day,
          r.location,
          r.notes,
          r.alerts_json,
          r.rrule,
          r.exdates_json,
          r.series_id,
          r.recurrence_id,
          r.client_key,
          r.created_at,
          now,
          r.deleted_at ?? null,
        );
        n++;
      }
    });
    if (n) {
      // The series is back where it was: an occurrence named by its old id is there again, so its moves are forgotten.
      const ids = new Set([...(spec.created ?? []), ...((spec.rows ?? []) as unknown as EventRow[]).map((r) => r.id)]);
      this.moves = this.moves.filter((m) => !ids.has(m.from) && !ids.has(m.to));
      this.onChange();
    }
    return n;
  }

  /** Live master rows and their overrides (for export). */
  allRows(): EventRow[] {
    return this.live();
  }
}

const noUndo: UndoSpec = { kind: "calendar_restore", rows: [], created: [] };

/** Apply plain changes to a definition (times already absolute). Keeps the length when only the start moves. */
export function applyChanges(d: EventDef, ch: EventChanges): EventDef {
  const out: EventDef = { ...d, alerts: [...d.alerts] };
  if (ch.title !== undefined) out.title = cleanTitle(ch.title) || d.title;
  if (ch.tz !== undefined && validZone(ch.tz)) out.tz = ch.tz;
  if (ch.allDay !== undefined) out.allDay = ch.allDay;
  if (ch.start) {
    const len = d.allDay ? daysBetween(d.start, d.end) * 86400_000 : endEpoch(d) - startEpoch(d);
    out.start = ch.start;
    if (!ch.end) {
      if (out.allDay) out.end = { ...addDays(ch.start, Math.max(1, Math.round(len / 86400_000))), hh: 0, mm: 0 };
      else if (d.allDay) out.end = wallOf(toEpoch(ch.start, out.tz) + 3600_000, out.tz);
      else out.end = wallOf(toEpoch(ch.start, out.tz) + len, out.tz);
    }
  }
  if (ch.end) out.end = ch.end;
  if (ch.allDay === false && d.allDay && !ch.start) {
    out.start = { ...d.start, hh: 9, mm: 0 };
    out.end = { ...d.start, hh: 10, mm: 0 };
  }
  if (ch.location !== undefined) out.location = cleanText(ch.location, 200);
  if (ch.notes !== undefined) out.notes = cleanText(ch.notes);
  if (ch.alerts !== undefined) out.alerts = cleanAlerts(ch.alerts);
  if (ch.repeat !== undefined) {
    if (ch.repeat === null) delete out.repeat;
    else out.repeat = validateCalRepeat(ch.repeat);
  }
  if (!out.location) delete out.location;
  if (!out.notes) delete out.notes;
  return out;
}

/** Whether `occ` is one of `def`'s occurrence starts (its own pattern and end; exdates and overrides aside). */
function fits(def: EventDef, occ: number): boolean {
  if (!def.repeat) return startEpoch(def) === occ;
  return expandRrule(icsStart(def), toRrule(def.repeat, def.start, def.tz), occ, occ + 1).includes(occ);
}

/**
 * An occurrence changed on its own (an override, standing in for occurrence `rid`), moved as its series moved from
 * `oldDef` to `newDef`. One still on its own day takes the same day shift (left behind, it sat on a day another
 * occurrence now has, and its own was empty); one the user moved to another day stays where they put it. One still in
 * its own slot (renamed, new alerts) takes the new time of day too, like the rest; one moved to a time of its own
 * keeps that time.
 */
function followSeries(od: EventDef, rid: number, oldDef: EventDef, newDef: EventDef): EventDef {
  const ridDay = wallOf(rid, oldDef.tz);
  if (daysBetween(od.start, ridDay) !== 0) return od;
  const days = daysBetween(oldDef.start, newDef.start);
  const inSlot = !od.allDay && !oldDef.allDay && !newDef.allDay && toEpoch(od.start, od.tz) === rid;
  const mins = inSlot ? newDef.start.hh * 60 + newDef.start.mm - (oldDef.start.hh * 60 + oldDef.start.mm) : 0;
  if (!days && !mins) return od;
  const move = (w: Wall): Wall => {
    const d = withDate(w, addDays(dateOf(w), days));
    if (!mins) return d;
    const { wd: _wd, ...out } = wallOf(toEpoch(d, od.tz) + mins * 60_000, od.tz);
    return out;
  };
  return { ...od, start: move(od.start), end: move(od.end) };
}

/** A series' definition after the named instance `ref` moved as `ch` says (the same day shift / new time for all). */
function movedSeries(md: EventDef, ref: Instance, ch: EventChanges): EventDef {
  if (!ch.start && !ch.end && ch.allDay === undefined) return applyChanges(md, ch);
  // What the named occurrence becomes…
  const refDef: EventDef = { ...md, start: wallOf(ref.start, md.tz), end: md.allDay ? withDate(md.end, addDays(wallOf(ref.start, md.tz), daysBetween(md.start, md.end))) : wallOf(ref.end, md.tz) };
  if (md.allDay) refDef.start = { ...refDef.start, hh: 0, mm: 0 };
  const after = applyChanges(refDef, ch);
  // …then the same day shift from the series start.
  const shift = daysBetween(refDef.start, after.start);
  const start: Wall = { ...addDays(md.start, shift), hh: after.start.hh, mm: after.start.mm };
  const lenDays = daysBetween(after.start, after.end);
  const end: Wall = { ...addDays(start, lenDays), hh: after.end.hh, mm: after.end.mm };
  const out: EventDef = { ...after, start, end };
  // The repeat follows the move ("every Friday" moved to Thursday becomes every Thursday) unless it was changed.
  if (ch.repeat === undefined && md.repeat?.freq === "weekly" && shift % 7 !== 0 && md.repeat.days?.length) {
    out.repeat = { ...md.repeat, days: md.repeat.days.map((d) => (((d + shift) % 7) + 7) % 7).sort((a, b) => a - b) };
  }
  // …and so does its end, so it keeps its occurrences (left, a move later lost the last ones, and the first part of a
  // split moved earlier gained one on the day the rest begin; the phone shows every occurrence moved).
  const until = /^(\d{4})-(\d{2})-(\d{2})$/.exec(out.repeat?.until ?? "");
  if (ch.repeat === undefined && shift && until && out.repeat) out.repeat = { ...out.repeat, until: fmtYmd(addDays({ y: +until[1], m: +until[2], d: +until[3] }, shift)) };
  if (sameWall(start, md.start) && sameWall(end, md.end)) return { ...out, start: md.start, end: md.end };
  return out;
}

/** "jarvis" event input from a UI/phone (epoch ms) → a definition in `tz`. */
export function defFromInput(inp: { title?: string; start?: number; end?: number; allDay?: boolean; tz?: string; location?: string; notes?: string; alerts?: number[]; repeat?: CalendarRepeat | null }, zone: string): EventDef {
  const tz = inp.tz && validZone(inp.tz) ? inp.tz : zone;
  const start = Number(inp.start);
  if (!Number.isFinite(start)) throw new CalendarError("The event needs a start time.");
  const allDay = !!inp.allDay;
  const sw = wallOf(start, tz);
  let ew: Wall;
  if (inp.end !== undefined && Number.isFinite(Number(inp.end))) {
    ew = wallOf(Number(inp.end), tz);
    if (allDay && (ew.hh || ew.mm)) ew = { ...addDays(ew, 1), hh: 0, mm: 0 };
  } else ew = allDay ? { ...addDays(sw, 1), hh: 0, mm: 0 } : wallOf(start + 3600_000, tz);
  const d: EventDef = { title: cleanTitle(inp.title), start: allDay ? { ...sw, hh: 0, mm: 0 } : sw, end: ew, tz, allDay, alerts: cleanAlerts(inp.alerts ?? []) };
  if (inp.location) d.location = String(inp.location);
  if (inp.notes) d.notes = String(inp.notes);
  if (inp.repeat) d.repeat = validateCalRepeat(inp.repeat);
  return d;
}

/** Changes from a UI/phone (epoch ms) → wall-clock changes in the event's zone. */
export function changesFromInput(inp: { title?: string; start?: number; end?: number; allDay?: boolean; tz?: string; location?: string; notes?: string; alerts?: number[]; repeat?: CalendarRepeat | null }, current: EventDef): EventChanges {
  const tz = inp.tz && validZone(inp.tz) ? inp.tz : current.tz;
  const ch: EventChanges = {};
  if (inp.title !== undefined) ch.title = inp.title;
  if (inp.tz !== undefined && validZone(inp.tz)) ch.tz = inp.tz;
  if (inp.allDay !== undefined) ch.allDay = !!inp.allDay;
  const allDay = ch.allDay ?? current.allDay;
  if (inp.start !== undefined && Number.isFinite(Number(inp.start))) {
    const w = wallOf(Number(inp.start), tz);
    ch.start = allDay ? { ...w, hh: 0, mm: 0 } : w;
  }
  if (inp.end !== undefined && Number.isFinite(Number(inp.end))) {
    let w: Wall = wallOf(Number(inp.end), tz);
    if (allDay && (w.hh || w.mm)) w = { ...addDays(w, 1), hh: 0, mm: 0 };
    ch.end = w;
  }
  if (inp.location !== undefined) ch.location = inp.location;
  if (inp.notes !== undefined) ch.notes = inp.notes;
  if (inp.alerts !== undefined) ch.alerts = inp.alerts;
  if (inp.repeat !== undefined) ch.repeat = inp.repeat;
  return ch;
}
