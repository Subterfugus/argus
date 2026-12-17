/**
 * Timers, reminders and routines, persisted in SQLite so they survive restarts. When due they fire
 * through a callback: core turns that into a toast and a `notify` event (phones show a notification),
 * speaks only when Settings.announce says so, and runs a routine's prompt as a new chat. Repeating
 * reminders and routines re-arm to their next occurrence (recurrence.ts) as they fire. Items missed
 * while core was down (or the PC slept: a once-a-minute wall-clock sweep) fire if < 6 h late; one-offs
 * missed by more are reported (onMissed, then the next briefing), never dropped silently.
 *
 * Place reminders (TimerInfo.place, dueAt 0) live here too, so listing, changing and cancelling work the same,
 * but they're never armed: the phone watches the place and reports placeFired.
 *
 * Context reminders (TimerInfo.context, dueAt 0: "when I next sit at the PC", "when I open Spotify", "when I next
 * talk to Sam", "after this meeting") are kept the same way; core's proactive service watches for the moment
 * (src/proactive/context.ts) and reports contextFired.
 */
import { isDeepStrictEqual } from "node:util";
import type { ContextTrigger, PlaceTrigger, ScheduledCall, TimerInfo } from "@jarvis/protocol";
import type { Db } from "./db.ts";
import type { Logger } from "./util/log.ts";
import { fmtDuration, shortId, truncate } from "./util/misc.ts";
import { defineTool, ToolError, type ToolDef } from "./tools/types.ts";
import { describeRepeat, nextOccurrence, occursOn, parseClockIn, parseRepeat, repeatTrouble, validateRepeat } from "./recurrence.ts";
import { describePhoneAlarm, kindWord, RECENT_MS, type PhoneAlarm, type PhoneAlarms } from "./alarms/phone.ts";
import type { Repeat } from "@jarvis/protocol";
import { normalizeTimeWords, parseWhen as parseCalendarWhen } from "./calendar/when.ts";
import { systemZone, toEpoch, wallOf } from "./calendar/zone.ts";
import { parseRadius, placeFromWhen, placeInText, radiusInText, resolvePlace, type PlaceEnv, type ResolvedPlace } from "./places.ts";
import { contextFromText, type ContextSpec } from "./proactive/context.ts";

/** What context reminders need from core (proactive): is the user at the PC, the meeting now or next. */
export interface MomentEnv {
  atPc(): boolean;
  /** The meeting on now, or starting within 15 min. */
  meeting(): Promise<{ title: string; end: number } | null>;
}

const MOMENT_TRIGGERS: Record<string, ContextSpec["on"]> = { pc: "pc", app: "app", person: "person", after_meeting: "meeting-end" };

/** A pending timer/reminder/routine (same shape as the protocol's TimerInfo). */
export type TimerRow = TimerInfo;

const MAX_DELAY = 2 ** 31 - 1;
const MISSED_GRACE_MS = 6 * 3600_000;
/** How long after a one-off timer/reminder went off its notification's Snooze still works. */
const SNOOZE_AFTER_FIRE_MS = 12 * 3600_000;
const MAX_AHEAD_MS = 5 * 366 * 86400_000;
/** Wall-clock check: setTimeout doesn't advance while the PC sleeps. */
const SWEEP_MS = 60_000;
/** Found this late by the sweep = the PC slept through it (setTimeout itself runs a few ms late at most). */
const LATE_MS = 2 * 60_000;

const SMALL = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const TENS = "twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
/** "5", "1.5", "a", "half an", "twenty five", "forty": the number of one duration part. NaN when it isn't one. */
function durationNumber(s: string): number {
  if (s === "a" || s === "an") return 1;
  if (/^(?:a )?half(?: an?)?$/.test(s)) return 0.5;
  if (/^[\d.]/.test(s)) return Number(s);
  const [first, second] = s.split(" ");
  const tens = TENS.indexOf(first);
  if (tens < 0) return second ? NaN : SMALL.indexOf(first);
  const ones = second ? SMALL.indexOf(second) : 0;
  return ones < 0 || ones > 9 ? NaN : (tens + 2) * 10 + ones;
}

const UNIT_SECS: Record<string, number> = { d: 86400, h: 3600, m: 60, s: 1 };

/**
 * "10m", "1h30m", "1 hour and 30 minutes", "an hour and a half", "two and a half hours", "twenty-five minutes",
 * "1.5 hours", "1 day and 2 hours", "90 seconds", "1:30" (m:s), "PT1H30M", a bare number (minutes) → seconds.
 * The whole text must be read, or it's null (review 1.19 #2): the old parser added up whatever pieces it knew, so
 * "1h30m" was 30 minutes, "twenty five minutes" 5 and "1.5 hours" 5 hours. A null goes to the model, which asks.
 * Words around a length don't change it ("about 10 minutes", "for 10 minutes", "10 minutes from now"), and a few
 * spoken forms are read as the phone reads them: "a quarter of an hour", "an hour and a quarter", "a couple of
 * minutes" (2), "a few minutes" (3), "1 1/2 hours".
 */
export function parseDuration(s: string): number | null {
  const t = String(s)
    .toLowerCase()
    .trim()
    .replace(/[.!]+$/, "")
    .replace(/(?<=[a-z0-9])-(?=[a-z])/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^(?:in |for )?(?:about |around |roughly |approximately |approx\.? |just |like |another |a further )?/, "")
    .replace(/ (?:from now|or so)$/, "")
    .replace(/\b(\d+)(?: 1\/2| ?½)/g, "$1.5")
    .replace(/\b(?:three|3) quarters of an? hour\b/g, "45 minutes")
    .replace(/\b(?:an? |one )?quarter(?: of)?(?: an?)? hour\b/g, "15 minutes")
    .replace(/\b(\d+|an?|one) hours? and a quarter\b/g, "$1 hour 15 minutes")
    .replace(/\b(?:a )?couple(?: of)? (?=(?:hours?|hrs?|minutes?|mins?|seconds?|secs?)\b)/g, "2 ")
    .replace(/\b(?:a )?few (?=(?:hours?|hrs?|minutes?|mins?|seconds?|secs?)\b)/g, "3 ")
    .trim();
  if (!t) return null;
  if (/^(?:\d+(\.\d+)?|\.\d+)$/.test(t)) return Math.round(Number(t) * 60) || null; // bare number = minutes
  const mmss = t.match(/^(\d+):(\d{2})(?::(\d{2}))?$/);
  if (mmss) return mmss[3] ? Number(mmss[1]) * 3600 + Number(mmss[2]) * 60 + Number(mmss[3]) : Number(mmss[1]) * 60 + Number(mmss[2]);
  // ISO 8601, as a model sometimes writes it.
  const iso = t.match(/^p(?=\d|t\d)(?:(\d+(?:\.\d+)?)d)?(?:t(?=\d)(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?)?$/);
  if (iso) {
    const total = Number(iso[1] ?? 0) * 86400 + Number(iso[2] ?? 0) * 3600 + Number(iso[3] ?? 0) * 60 + Number(iso[4] ?? 0);
    return total > 0 && Number.isFinite(total) ? Math.round(total) : null;
  }
  let total = 0;
  // One part: a number (digits, or one or two number words: "a", "half an", "twenty five"), "and a half" before or
  // after the unit, then a unit that isn't the start of a longer word ("2 months" isn't 2 minutes).
  const part = /(\d+(?:\.\d+)?|\.\d+|[a-z]+(?: [a-z]+)?(?= ))( and a half)? *(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])( and a half\b)?/y;
  // Between parts: ", ", ", and ", " ", " and ", or nothing before a digit ("1h30m").
  const separator = /(?:, *(?:and )?| (?:and )?|(?=\d))/y;
  while (part.lastIndex < t.length) {
    const m = part.exec(t);
    if (!m || (m[2] && m[4])) return null;
    const n = durationNumber(m[1]);
    if (!Number.isFinite(n) || n < 0) return null;
    total += (n + (m[2] || m[4] ? 0.5 : 0)) * UNIT_SECS[m[3][0]];
    if (part.lastIndex === t.length) break;
    separator.lastIndex = part.lastIndex;
    if (!separator.test(t) || separator.lastIndex === t.length) return null;
    part.lastIndex = separator.lastIndex;
  }
  return Number.isFinite(total) && total > 0 ? Math.round(total) : null;
}

/**
 * Parse when a reminder goes off: "15:30", "3:30 pm", "at 3", "noon", "in 20 minutes", and everything the calendar
 * reads ("tomorrow 9am", "monday at 9", "tonight at 8", "9:30pm tomorrow", "next Tuesday at 10:15", "Nov 30 at
 * 7:45", "in 2 days", "2026-11-25", "2026-11-18T15:30"). Returns epoch ms or null. A bare time is its next
 * occurrence, am or pm, whichever comes first ("3:45" at 15:40 is in five minutes); a day with no time is 09:00.
 */
export function parseWhen(s: string, now = new Date()): number | null {
  // "half past six", "quarter to 9", "6:30ish", "7 tonight": as written times (calendar/when.ts).
  const t = normalizeTimeWords(
    String(s)
      .toLowerCase()
      .trim()
      .replace(/\s+/g, " ")
      // Spoken padding (2026-12-03 review): "at like 2:30", "due Friday at midnight", "in a half hour".
      .replace(/^(?:due|by)\s+/, "")
      .replace(/\blike\s+(?=\d)/g, "")
      .replace(/\ba half(?:-| )hour\b/g, "half an hour"),
  ).trim();
  if (!t) return null;
  // "In 2 days" / "in a day" stay the calendar's (that day at 09:00, as before parseDuration read days); "in 1 day and
  // 2 hours" is a duration. "In about 20 minutes": the old parser skipped words it didn't know, this one needs them gone.
  const rel = t.match(/^in (?:about |around |roughly |approximately |just )?(.+)$/);
  if (rel && !/^(?:\d+|[a-z]+) ?days?$/.test(rel[1])) {
    const d = parseDuration(rel[1]);
    if (d) return now.getTime() + d * 1000;
    // A length it couldn't read whole isn't a date either: "in 3/4 hours" went to the calendar as 4 March.
    if (/\b(?:hours?|hrs?|minutes?|mins?|seconds?|secs?)\b/.test(rel[1])) return null;
  }
  const bare = bareTime(t, now);
  if (bare !== undefined) return bare;
  return calendarTime(t, now.getTime());
}

/** The error for a time that has gone: says when it was and what time it is now, so the reply can ask "tomorrow?". */
export function pastTime(at: number, now = Date.now()): string {
  const hm = (ms: number) => new Date(ms).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  return `That time (${pastWhen(at, now)}) has already passed; it is ${hm(now)} now. Ask in a few words whether they meant tomorrow, unless they clearly did.`;
}

/** A time with no day ("15:30", "3:30 pm", "at 3", "today at noon"): its next occurrence. undefined = not one. */
function bareTime(t: string, now: Date): number | null | undefined {
  // "today 5pm" / "5pm today" at 9 pm stays today (and so is refused as past) instead of quietly becoming tomorrow.
  const saidToday = /^today\b|\btoday$/.test(t);
  let rest = t.replace(/^today( at)?|\s*\btoday$/, "").trim().replace(/^at /, "");
  if (rest === "noon" || rest === "midday") rest = "12:00";
  if (rest === "midnight") rest = "0:00";
  const m = rest.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?$/);
  if (!m) return undefined;
  let h = Number(m[1]);
  const min = Number(m[2] ?? 0);
  const ap = m[3]?.replace(/\./g, "");
  if (h > 23 || min > 59 || (ap && (h < 1 || h > 12))) return null;
  if (ap === "pm" && h < 12) h += 12;
  if (ap === "am" && h === 12) h = 0;
  const d = new Date(now);
  d.setHours(h, min, 0, 0);
  if (d.getTime() > now.getTime()) return d.getTime();
  // "3:30" without am/pm: 15:30 when that's still to come today (the whole time, not just the hour).
  // "09:30" written with a leading zero means the morning.
  if (!ap && h >= 1 && h < 12 && !m[1].startsWith("0")) {
    d.setHours(h + 12, min, 0, 0);
    if (d.getTime() > now.getTime()) return d.getTime();
    // "today at 2" said at 9 pm: the 2 pm that has gone is the one meant (and named in the past-time error).
    if (!saidToday) d.setHours(h, min, 0, 0);
  }
  // "today at midnight" is the end of today, never the midnight already gone.
  if (saidToday && !(h === 0 && min === 0)) return d.getTime();
  d.setDate(d.getDate() + 1);
  d.setHours(h, min, 0, 0);
  return d.getTime();
}

/** Words that may be left over around a time ("at 3 o'clock sharp", "at lunch"). */
const TIME_FILLER = /\b(o'?clock|sharp|please|lunch|lunchtime|a|the|me|remind|then)\b/g;

/** A day and/or time the calendar understands, in this PC's zone. null when something else is left over. */
function calendarTime(t: string, now: number): number | null {
  const zone = systemZone();
  const p = parseCalendarWhen(t, now, zone);
  if (p.repeat || p.range || p.endDate || (!p.date && !p.time)) return null;
  if (p.rest.replace(TIME_FILLER, " ").replace(/[^a-z0-9]+/g, "")) return null;
  const time = p.time ?? { hh: 9, mm: 0 };
  const today = wallOf(now, zone);
  let date = p.date ?? { y: today.y, m: today.m, d: today.d };
  let at = toEpoch({ ...date, ...time }, zone);
  if (at <= now) {
    const isToday = date.y === today.y && date.m === today.m && date.d === today.d;
    // No day, or a weekday name that is today ("friday 9am" on Friday at 10): the next one.
    const step = !p.date ? 1 : isToday && /\b(sun|mon|tue|wed|thu|fri|sat)[a-z]*\b/.test(t) && !/\b(today|tonight)\b/.test(t) ? 7 : 0;
    if (step) {
      const n = new Date(Date.UTC(date.y, date.m - 1, date.d + step));
      date = { y: n.getUTCFullYear(), m: n.getUTCMonth() + 1, d: n.getUTCDate() };
      at = toEpoch({ ...date, ...time }, zone);
    }
  }
  return at;
}

/**
 * When something will happen, always with its weekday so a wrong guess shows: "Monday at 09:00 (today)",
 * "Tuesday at 09:00 (tomorrow)", "Thursday 26 November at 09:00". For confirmations.
 */
export function fmtWhen(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  const wd = d.toLocaleDateString("en-GB", { weekday: "long" });
  if (new Date(now).toDateString() === d.toDateString()) return `${wd} at ${time} (today)`;
  const tm = new Date(now);
  if (new Date(tm.getFullYear(), tm.getMonth(), tm.getDate() + 1).toDateString() === d.toDateString()) return `${wd} at ${time} (tomorrow)`;
  return `${d.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", ...(d.getFullYear() !== tm.getFullYear() ? { year: "numeric" } : {}) })} at ${time}`;
}

export function fmtClock(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const time = d.toLocaleTimeString("en-GB", { hour: "numeric", minute: "2-digit" });
  const sameDay = new Date(now).toDateString() === d.toDateString();
  const tomorrow = new Date(now + 86400_000).toDateString() === d.toDateString();
  if (sameDay) return time;
  if (tomorrow) return `tomorrow at ${time}`;
  return `${d.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" })} at ${time}`;
}

/** When something already happened: "today at 07:00", "yesterday at 21:30", "Sunday 22 November at 09:00". */
export function pastWhen(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  const n = new Date(now);
  if (n.toDateString() === d.toDateString()) return `today at ${time}`;
  if (new Date(n.getFullYear(), n.getMonth(), n.getDate() - 1).toDateString() === d.toDateString()) return `yesterday at ${time}`;
  return `${d.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" })} at ${time}`;
}

export interface CreateTimerOpts {
  conversationId?: string;
  repeat?: Repeat;
  prompt?: string;
  /** timers.create de-duplication key from a phone (stored; byClientKey finds the item again). */
  clientKey?: string;
  /** A place reminder (its dueAt is 0). */
  place?: PlaceTrigger;
  /** A context reminder (its dueAt is 0). */
  context?: ContextTrigger;
  /** A routine that phones the user (calls/scheduled.ts). */
  call?: ScheduledCall;
  /** A timed reminder that becomes a call when nobody answers it within this many minutes (calls/escalate.ts). */
  callAfterMin?: number;
}

/** A reminder's "call me if I don't answer" wait: 1..120 minutes, or undefined. */
export const CALL_AFTER_DEFAULT_MIN = 10;
export function cleanCallAfter(v: unknown): number | undefined {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 1 ? Math.min(120, n) : undefined;
}

/** Goes off by a place or a moment, not a time (never armed). */
export const untimed = (t: Pick<TimerRow, "place" | "context">): boolean => !!t.place || !!t.context;

interface TimerDbRow {
  id: string;
  kind: string;
  label: string;
  due_at: number;
  created_at: number;
  conversation_id: string | null;
  repeat_json: string | null;
  prompt: string | null;
  paused?: number | null;
  place_json?: string | null;
  remaining_ms?: number | null;
  context_json?: string | null;
  call_json?: string | null;
  call_after_min?: number | null;
}

function fromRow(r: TimerDbRow): TimerRow {
  const t: TimerRow = { id: r.id, kind: r.kind as TimerRow["kind"], label: r.label, dueAt: Number(r.due_at), createdAt: Number(r.created_at) };
  if (r.conversation_id) t.conversationId = r.conversation_id;
  if (r.prompt) t.prompt = r.prompt;
  if (r.repeat_json) {
    try {
      t.repeat = validateRepeat(JSON.parse(r.repeat_json));
    } catch {}
  }
  if (r.paused) t.paused = true;
  if (r.paused && r.remaining_ms != null) t.remainingMs = Number(r.remaining_ms);
  if (r.place_json) {
    try {
      t.place = JSON.parse(r.place_json) as PlaceTrigger;
    } catch {}
  }
  if (r.context_json) {
    try {
      t.context = JSON.parse(r.context_json) as ContextTrigger;
    } catch {}
  }
  if (r.call_json) {
    try {
      t.call = cleanCall(JSON.parse(r.call_json) as ScheduledCall);
    } catch {}
  }
  const after = cleanCallAfter(r.call_after_min);
  if (after && t.kind === "reminder") t.callAfterMin = after;
  return t;
}

/** The id a fired repeating reminder's notification carries: that run, not the series (Snooze copies it). */
export const firedRunId = (t: TimerRow): string => (t.repeat ? `${t.id}~${t.dueAt}` : t.id);

/** Stable key of one run ("<id>~<dueAt>", one-offs too): phones back up each run under it and de-duplicate by it. */
export const runKey = (t: Pick<TimerRow, "id" | "dueAt">): string => `${t.id}~${t.dueAt}`;

/** "<id>~<dueAt>" → its parts, or null. */
export function parseRunKey(key: string): { id: string; dueAt: number } | null {
  const m = /^(.+)~(\d{1,16})$/.exec(String(key));
  return m ? { id: m[1], dueAt: Number(m[2]) } : null;
}

/** Snooze from a phone that couldn't reach the PC at the time (synced later). */
export interface SnoozeOpts {
  /** When it should go off (epoch ms), instead of `minutes` from now. */
  at?: number;
  /** De-duplication key: the same key again returns what the first call made. */
  key?: string;
}

/** A run that went off, was missed or was cancelled (TimerService.history). */
export interface TimerHistoryItem {
  /** The item (a repeating one with dueAt = that run's time). */
  timer: TimerRow;
  at: number;
  state: "fired" | "missed" | "cancelled";
}

/** Why an item went off when it did. */
export interface FireInfo {
  /** Went off late: core was off, or the PC slept through it. Never spoken. */
  late: boolean;
  /** "off" = found overdue at startup; "asleep" = the minute sweep caught it (setTimeout slept). */
  why?: "off" | "asleep";
  /** Due before a restore (catchUp): it may have gone off already after the backup was made, so no call is lined up. */
  restored?: boolean;
}

/** What `update` can change. `repeat: null` = make it a one-off. */
export interface TimerChanges {
  label?: string;
  at?: number;
  repeat?: Repeat | null;
  prompt?: string;
  paused?: boolean;
  /** Make it a place reminder, or (null) a timed one again (with `at` or `repeat`). */
  place?: PlaceTrigger | null;
  /** Minutes before an unanswered reminder becomes a call to the user; null = it no longer calls. */
  callAfterMin?: number | null;
}

export class TimerService {
  private handles = new Map<string, NodeJS.Timeout>();
  private sweeper: NodeJS.Timeout | null = null;
  /** Called after every change (create, cancel, snooze, fire) with the full pending list. */
  onChange: (pending: TimerRow[]) => void = () => {};
  /** One-offs found more than 6 h overdue: not fired, reported here (and in the next briefing) instead. */
  onMissed: (items: TimerRow[], why: "off" | "asleep") => void = () => {};
  /** The user dealt with an item (snoozed or cancelled it), by the id they used: a reminder that would call them
   *  when unanswered has been answered (calls/escalate.ts). */
  onAnswered: (id: string) => void = () => {};
  /** Set by the first start after a restore: the due routines and calling reminders it didn't run again (maybe none). */
  restoreSkipped?: TimerRow[];

  constructor(
    private db: Db,
    private log: Logger,
    private fire: (t: TimerRow, opts: FireInfo) => void,
    private clock: () => number = Date.now,
  ) {
    // Added here rather than as a numbered migration: harmless to run again.
    const cols = this.db.all<{ name: string }>("PRAGMA table_info(timers)");
    if (cols.length && !cols.some((c) => c.name === "place_json")) this.db.run("ALTER TABLE timers ADD COLUMN place_json TEXT");
    // A paused countdown timer's time left (ms).
    if (cols.length && !cols.some((c) => c.name === "remaining_ms")) this.db.run("ALTER TABLE timers ADD COLUMN remaining_ms INTEGER");
    // A context reminder's trigger (proactive).
    if (cols.length && !cols.some((c) => c.name === "context_json")) this.db.run("ALTER TABLE timers ADD COLUMN context_json TEXT");
    // A routine that phones the user (scheduled calls).
    if (cols.length && !cols.some((c) => c.name === "call_json")) this.db.run("ALTER TABLE timers ADD COLUMN call_json TEXT");
    // A reminder that becomes a call when it isn't answered (minutes to wait).
    if (cols.length && !cols.some((c) => c.name === "call_after_min")) this.db.run("ALTER TABLE timers ADD COLUMN call_after_min INTEGER");
    // When it was cancelled (the calendar's history; older rows have none).
    if (cols.length && !cols.some((c) => c.name === "cancelled_at")) this.db.run("ALTER TABLE timers ADD COLUMN cancelled_at INTEGER");
    // Each run of a repeating item that went off or was missed (a one-off's own row says that), for the calendar.
    this.db.run("CREATE TABLE IF NOT EXISTS timer_runs (timer_id TEXT NOT NULL, due_at INTEGER NOT NULL, fired_at INTEGER NOT NULL, missed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (timer_id, due_at))");
    // An acknowledgement can be lost just before a restart. Keep the receipt with the timer change.
    this.db.run("CREATE TABLE IF NOT EXISTS timer_snoozes (source TEXT NOT NULL, request_key TEXT NOT NULL, timer_id TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (source, request_key))");
  }

  /** A repeating item's run went off (or was missed): kept for the calendar's history. */
  private logRun(id: string, dueAt: number, missed = false): void {
    try {
      this.db.run("INSERT OR IGNORE INTO timer_runs(timer_id, due_at, fired_at, missed) VALUES(?, ?, ?, ?)", id, dueAt, this.clock(), missed ? 1 : 0);
    } catch (e) {
      this.log.warn("run not logged", { err: String(e) });
    }
  }

  /**
   * What went off, was missed or cancelled with its time in [from, to), soonest first (the calendar's history).
   * One-offs at their due time; a repeating item's past runs from timer_runs; a place or moment reminder at the time
   * it went off. A cancelled repeating item's future isn't history.
   */
  history(from: number, to: number): TimerHistoryItem[] {
    const out: TimerHistoryItem[] = [];
    for (const r of this.db.all<TimerDbRow & { fired_at: number | null; cancelled: number; missed: number }>(
      "SELECT * FROM timers WHERE repeat_json IS NULL AND due_at > 0 AND due_at >= ? AND due_at < ? AND (fired_at IS NOT NULL OR cancelled = 1)",
      from,
      to,
    ))
      out.push({ timer: fromRow(r), at: Number(r.due_at), state: r.cancelled ? "cancelled" : r.missed ? "missed" : "fired" });
    for (const r of this.db.all<TimerDbRow & { fired_at: number }>("SELECT * FROM timers WHERE due_at = 0 AND cancelled = 0 AND fired_at >= ? AND fired_at < ?", from, to))
      out.push({ timer: fromRow(r), at: Number(r.fired_at), state: "fired" });
    for (const r of this.db.all<TimerDbRow & { run_due: number; run_missed: number }>(
      "SELECT t.*, r.due_at AS run_due, r.missed AS run_missed FROM timer_runs r JOIN timers t ON t.id = r.timer_id WHERE r.due_at >= ? AND r.due_at < ?",
      from,
      to,
    ))
      out.push({ timer: { ...fromRow(r), dueAt: Number(r.run_due) }, at: Number(r.run_due), state: r.run_missed ? "missed" : "fired" });
    return out.sort((a, b) => a.at - b.at);
  }

  start(): void {
    this.catchUp("off");
    for (const t of this.pending()) if (!t.paused && !untimed(t) && !this.handles.has(t.id)) this.arm(t);
    // setTimeout doesn't count time the PC sleeps: check the wall clock once a minute.
    this.sweeper = setInterval(() => this.sweep(), SWEEP_MS);
    this.sweeper.unref?.();
  }

  /** Fire anything overdue by the wall clock (the PC slept through its setTimeout). Runs every minute. */
  sweep(): void {
    this.catchUp("asleep");
  }

  /**
   * Overdue items: fire if under 6 h late; a long-missed repeating item skips to its next run; a long-missed
   * one-off is marked missed and reported through onMissed (and the next briefing), never dropped silently.
   */
  private catchUp(why: "off" | "asleep"): void {
    const now = this.clock();
    // Set in the restored copy by backup.ts applyPendingRestore (when it was put in place), read at the first start.
    const restoredAt = why === "off" ? Number(this.db.getMeta("restore.routinesBefore")) || 0 : 0;
    const missed: TimerRow[] = [];
    const skipped: TimerRow[] = [];
    let changed = false;
    for (const t of this.pending()) {
      if (t.paused || untimed(t) || t.dueAt > now) continue;
      const overdue = now - t.dueAt;
      // Due before the restore: the copy can't say whether it already ran after the backup was made, so a routine (a
      // scheduled call is one) or a reminder that calls isn't done again: skipped like one missed for hours. A plain
      // reminder still goes off (a second notice is harmless).
      const restoredAction = t.dueAt <= restoredAt && (t.kind === "routine" || !!t.callAfterMin);
      if (restoredAction) skipped.push(t);
      if (!restoredAction && overdue < MISSED_GRACE_MS) {
        // The sweep also sees items whose setTimeout is about to run: those aren't late.
        this.trigger(t.id, why === "off" || overdue > LATE_MS ? { late: true, why, ...(t.dueAt <= restoredAt ? { restored: true } : {}) } : { late: false });
      } else if (t.repeat) {
        this.logRun(t.id, t.dueAt, true);
        this.reschedule(t, nextOccurrence(t.repeat, now, t.dueAt));
        changed = true;
      } else {
        this.disarm(t.id);
        this.db.run("UPDATE timers SET fired_at = ?, missed = 1 WHERE id = ?", now, t.id);
        // Skipped for a restore: said in core's one restore notice (Core.tellRestoreHeld), not as "missed while off".
        if (!restoredAction) missed.push(t);
        changed = true;
      }
    }
    if (restoredAt) {
      this.restoreSkipped = skipped;
      if (skipped.length) this.log.info("not run again after a restore", { n: skipped.length, ids: skipped.map((t) => t.id), repeating: skipped.filter((t) => t.repeat).length });
      this.db.run("DELETE FROM meta WHERE key = 'restore.routinesBefore'");
    }
    if (changed) this.changed();
    if (missed.length) {
      this.log.info("missed one-offs", { n: missed.length, why });
      try {
        this.onMissed(missed, why);
      } catch (e) {
        this.log.error("missed report failed", { err: e });
      }
    }
  }

  /** One-offs missed in the last 3 days that no briefing has mentioned yet; marks them mentioned. */
  takeMissed(): TimerRow[] {
    const rows = this.db.all<TimerDbRow>("SELECT * FROM timers WHERE missed = 1 AND cancelled = 0 AND fired_at > ? ORDER BY due_at ASC", this.clock() - 3 * 86400_000);
    if (rows.length) this.db.run("UPDATE timers SET missed = 2 WHERE missed = 1");
    return rows.map(fromRow);
  }

  /** Items cancelled since `since` (newest first), for list_timers' "recently". */
  recentlyCancelled(since: number): { timer: TimerRow; at: number }[] {
    return this.db
      .all<TimerDbRow & { cancelled_at: number }>("SELECT * FROM timers WHERE cancelled = 1 AND cancelled_at >= ? ORDER BY cancelled_at DESC LIMIT 20", since)
      .map((r) => ({ timer: fromRow(r), at: Number(r.cancelled_at) }));
  }

  /** Pending timers, reminders and routines (paused ones too), soonest first. */
  pending(): TimerRow[] {
    return this.db.all<TimerDbRow>("SELECT * FROM timers WHERE fired_at IS NULL AND cancelled = 0 ORDER BY due_at ASC, created_at ASC").map(fromRow);
  }

  get(id: string): TimerRow | undefined {
    const r = this.db.get<TimerDbRow>("SELECT * FROM timers WHERE id = ? AND fired_at IS NULL AND cancelled = 0", id);
    return r ? fromRow(r) : undefined;
  }

  /** The item a phone created with this de-duplication key (pending, fired or cancelled), or undefined. */
  byClientKey(key: string): TimerRow | undefined {
    const r = this.db.get<TimerDbRow>("SELECT * FROM timers WHERE client_key = ?", key);
    return r ? fromRow(r) : undefined;
  }

  create(kind: TimerRow["kind"], label: string, dueAt: number, opts: CreateTimerOpts | string = {}): TimerRow {
    let o: CreateTimerOpts = typeof opts === "string" ? { conversationId: opts } : opts;
    if (o.call && !o.prompt?.trim()) o = { ...o, prompt: String(o.call.purpose ?? "") };
    if (kind === "timer" && o.repeat) throw new Error("Countdown timers don't repeat; use a reminder.");
    if (kind === "routine" && !o.prompt?.trim()) throw new Error("A routine needs a prompt (what Argus should do).");
    if (o.place && kind !== "reminder") throw new Error("Only reminders can go off at a place.");
    if (o.context && (kind !== "reminder" || o.place)) throw new Error("Only reminders can go off at a moment like that.");
    if (o.call && kind !== "routine") throw new Error("Only routines can be calls.");
    const callAfter = cleanCallAfter(o.callAfterMin);
    if (callAfter && (kind !== "reminder" || o.place || o.context)) throw new Error("Only a reminder with a time can call you when it isn't answered.");
    // Checked before the insert: a bad time (NaN, or past what Date can show) must never be stored.
    if (o.place || o.context) dueAt = 0;
    else this.checkDue(dueAt);
    const t: TimerRow = { id: shortId("tm_"), kind, label: label.trim().slice(0, 200) || (kind === "timer" ? "Timer" : "Reminder"), dueAt, createdAt: this.clock() };
    if (o.conversationId) t.conversationId = o.conversationId;
    if (o.repeat) t.repeat = validateRepeat(o.repeat);
    if (o.prompt?.trim()) t.prompt = o.prompt.trim().slice(0, 4000);
    if (o.place) {
      t.place = cleanPlace(o.place);
      delete t.repeat;
    }
    if (o.context) {
      t.context = cleanContext(o.context);
      delete t.repeat;
    }
    if (o.call) {
      t.call = cleanCall(o.call);
      // Older phone apps list it as a routine: its prompt says what the call is for.
      t.prompt = t.call.purpose;
    }
    if (callAfter) t.callAfterMin = callAfter;
    this.db.run(
      "INSERT INTO timers(id, kind, label, due_at, created_at, conversation_id, repeat_json, prompt, client_key, place_json, context_json, call_json, call_after_min) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      t.id,
      t.kind,
      t.label,
      t.dueAt,
      t.createdAt,
      t.conversationId ?? null,
      t.repeat ? JSON.stringify(t.repeat) : null,
      t.prompt ?? null,
      o.clientKey ?? null,
      t.place ? JSON.stringify(t.place) : null,
      t.context ? JSON.stringify(t.context) : null,
      t.call ? JSON.stringify(t.call) : null,
      t.callAfterMin ?? null,
    );
    this.arm(t);
    if (t.place) this.log.info("place reminder set", { id: t.id, on: t.place.on, radiusM: t.place.radiusM, every: !!t.place.every });
    else if (t.context) this.log.info("context reminder set", { id: t.id, on: t.context.on });
    else this.log.info("timer set", { id: t.id, kind, dueAt: new Date(dueAt).toISOString(), repeat: t.repeat?.freq, ...(t.call ? { call: t.call.kind } : {}) });
    this.changed();
    return t;
  }

  private checkDue(dueAt: number): void {
    if (!Number.isFinite(dueAt) || dueAt > this.clock() + MAX_AHEAD_MS) throw new Error("That's too far ahead: reminders can be up to 5 years away.");
  }

  /** Cancel a pending item (a repeating one stops for good; `restore` brings it back). */
  cancel(id: string): boolean {
    this.disarm(id);
    const ok = this.db.run("UPDATE timers SET cancelled = 1, cancelled_at = ? WHERE id = ? AND fired_at IS NULL AND cancelled = 0", this.clock(), id).changes > 0;
    if (ok) this.changed();
    this.answered(id);
    return ok;
  }

  /** Undo a cancel. A repeating item picks up at its next run; a one-off whose time passed can't come back. */
  restore(id: string): TimerRow {
    const r = this.db.get<TimerDbRow>("SELECT * FROM timers WHERE id = ? AND fired_at IS NULL AND cancelled = 1", id);
    if (!r) throw new Error("It's no longer cancelled.");
    const t = fromRow(r);
    const now = this.clock();
    if (t.dueAt < now && !untimed(t) && !(t.paused && t.kind === "timer")) {
      if (!t.repeat) throw new Error("Its time has already passed.");
      t.dueAt = nextOccurrence(t.repeat, now, t.dueAt);
    }
    this.db.run("UPDATE timers SET cancelled = 0, cancelled_at = NULL, due_at = ? WHERE id = ?", t.dueAt, id);
    if (!t.paused) this.arm(t);
    this.changed();
    return t;
  }

  /** Skip the next run of a repeating item (it moves to the run after). Returns undefined for a one-off:
   *  the caller cancels that instead. */
  skip(id: string): TimerRow | undefined {
    const t = this.get(id);
    if (!t) throw new Error("That timer or reminder is no longer pending.");
    if (t.place?.every) throw new Error("A place reminder has no next run to skip: pause or cancel it.");
    if (!t.repeat || untimed(t)) return undefined;
    const next = nextOccurrence(t.repeat, Math.max(this.clock(), t.dueAt), t.dueAt);
    if (t.paused) this.db.run("UPDATE timers SET due_at = ? WHERE id = ?", next, id);
    else this.reschedule(t, next);
    this.changed();
    return { ...t, dueAt: next };
  }

  /** Push a pending item back `minutes` from now, or bring back what just went off (the notification's Snooze):
   *  a one-off that went off in the last 12 h comes back; a repeating reminder's run ("<id>~<dueAt>", see
   *  firedRunId) comes back as a one-off copy, so the series keeps its schedule. */
  snooze(id: string, minutes: number, opts: SnoozeOpts = {}): TimerRow {
    const now = this.clock();
    const run = parseRunKey(id);
    // A fired run has only one notification to snooze. Older phones sent its initial request
    // without a key and the retry with a new key. A subsequent snooze uses the copy's own ID.
    const key = run ? "" : typeof opts.key === "string" && opts.key.length <= 100 && opts.key ? opts.key : undefined;
    const at = opts.at === undefined || opts.at === null ? undefined : Number(opts.at);
    const m = at !== undefined && Number.isFinite(at) ? Math.ceil((at - now) / 60_000) : Math.round(Number(minutes));
    if (!Number.isFinite(m) || m < 1 || m > 1440) throw new Error("Snooze for 1 to 1440 minutes.");
    const due = at !== undefined && Number.isFinite(at) ? at : now + m * 60_000;
    let t: TimerRow;
    if (key === undefined) t = this.snoozeTo(id, m, due, now);
    else {
      if (run && now - run.dueAt > SNOOZE_AFTER_FIRE_MS) throw new Error("That timer or reminder is no longer pending.");
      this.db.run("DELETE FROM timer_snoozes WHERE created_at < ?", now - 86400_000);
      const seen = this.db.get<TimerDbRow>("SELECT t.* FROM timer_snoozes s JOIN timers t ON t.id = s.timer_id WHERE s.source = ? AND s.request_key = ?", id, key);
      if (seen) return fromRow(seen);
      t = this.db.tx(() => {
        const item = this.snoozeTo(id, m, due, now);
        this.db.run("INSERT OR REPLACE INTO timer_snoozes(source,request_key,timer_id,created_at) VALUES(?,?,?,?)", id, key, item.id, now);
        return item;
      });
    }
    this.answered(id);
    return t;
  }

  private answered(id: string): void {
    try {
      this.onAnswered(id);
    } catch (e) {
      this.log.warn("onAnswered failed", { err: String(e) });
    }
  }

  private snoozeTo(id: string, m: number, due: number, now: number): TimerRow {
    const run = parseRunKey(id);
    if (run) {
      const r = this.db.get<TimerDbRow>("SELECT * FROM timers WHERE id = ?", run.id);
      if (!r || r.kind === "routine" || now - run.dueAt > SNOOZE_AFTER_FIRE_MS) throw new Error("That timer or reminder is no longer pending.");
      return this.create(r.kind as TimerRow["kind"], r.label, due, { conversationId: r.conversation_id ?? undefined, ...(r.kind === "reminder" ? { callAfterMin: cleanCallAfter(r.call_after_min) } : {}) });
    }
    const t = this.get(id);
    if (!t) {
      // "Snooze 10 min" on the notification of a one-off timer/reminder that just went off: bring it back.
      const r = this.db.get<TimerDbRow & { fired_at: number | null }>("SELECT * FROM timers WHERE id = ? AND cancelled = 0 AND fired_at IS NOT NULL", id);
      if (!r || r.kind === "routine" || r.repeat_json || now - Number(r.fired_at) > SNOOZE_AFTER_FIRE_MS) throw new Error("That timer or reminder is no longer pending.");
      // A place reminder that went off comes back as a timed copy.
      if (r.place_json || r.context_json) return this.create("reminder", r.label, due, { conversationId: r.conversation_id ?? undefined });
      this.db.run("UPDATE timers SET fired_at = NULL, missed = 0, due_at = ? WHERE id = ?", due, id);
      const revived = { ...fromRow(r), dueAt: due };
      this.arm(revived);
      this.changed();
      return revived;
    }
    if (t.place) {
      // A repeating place reminder that just went off: a timed copy; the place keeps being watched.
      if (t.place.firedAt && now - t.place.firedAt < SNOOZE_AFTER_FIRE_MS) return this.create("reminder", t.label, due, { conversationId: t.conversationId });
      throw new Error("A place reminder goes off at the place, not at a time.");
    }
    if (t.context) throw new Error("That reminder goes off at a moment, not at a time: give it a time to make it a timed one.");
    // Still pending: push it back by that much from when it's due, never pull it earlier.
    const later = Math.max(t.dueAt, now) + m * 60_000;
    if (t.paused) this.db.run("UPDATE timers SET due_at = ? WHERE id = ?", later, id);
    else this.reschedule(t, later);
    this.changed();
    return { ...t, dueAt: later };
  }

  /**
   * A phone showed these runs itself (its backup alarm went off while it couldn't reach this PC). A run that's
   * still pending here is used up without a notice of its own: a one-off is marked fired, a repeating item moves
   * to its next run. A one-off already reported as missed won't be mentioned again. Unknown or older runs are
   * ignored. Returns the keys it used up.
   */
  delivered(keys: string[]): string[] {
    const now = this.clock();
    const used: string[] = [];
    for (const key of keys.slice(0, 200)) {
      const run = parseRunKey(key);
      if (!run) continue;
      const t = this.get(run.id);
      if (t && t.dueAt === run.dueAt && !t.paused && t.kind !== "routine") {
        if (t.repeat) {
          this.logRun(t.id, t.dueAt);
          this.reschedule(t, nextOccurrence(t.repeat, Math.max(now, t.dueAt), t.dueAt));
        } else {
          this.disarm(t.id);
          this.db.run("UPDATE timers SET fired_at = ? WHERE id = ?", now, t.id);
        }
        used.push(key);
      } else if (!t) {
        this.db.run("UPDATE timers SET missed = 2 WHERE id = ? AND missed = 1 AND due_at = ?", run.id, run.dueAt);
      }
    }
    if (used.length) {
      this.log.info("runs delivered by a phone", { n: used.length });
      this.changed();
    }
    return used;
  }

  /** Change a pending item in place. It keeps its repeat unless `repeat` is given (null = one-off); a new repeat
   *  without a time starts at its next run. Pausing is for countdown timers (they keep the time left, across
   *  restarts too), routines and repeating reminders; resuming one whose run went by moves it to the next run. */
  update(id: string, c: TimerChanges): TimerRow {
    const t = this.get(id);
    if (!t) throw new Error("That timer or reminder is no longer pending.");
    const now = this.clock();
    const next: TimerRow = { ...t };
    if (c.label !== undefined) {
      const l = String(c.label).trim().slice(0, 200);
      if (!l) throw new Error("Give it a name.");
      next.label = l;
    }
    if (c.prompt !== undefined) {
      if (t.kind !== "routine") throw new Error("Only routines have a prompt.");
      const p = String(c.prompt).trim().slice(0, 4000);
      if (!p) throw new Error("A routine needs a prompt.");
      next.prompt = p;
      // A call's prompt is its purpose. Rewritten (update_timer is safe, so this needs no card), it's no longer the
      // purpose the user approved or said: only a topic on the call (ScheduledCall.vetted).
      if (next.call && next.call.purpose !== p.slice(0, 300)) {
        const { vetted: _was, ...call } = next.call;
        next.call = { ...call, purpose: p.slice(0, 300) };
      }
    }
    if (c.place) {
      if (t.kind !== "reminder") throw new Error("Only reminders can go off at a place.");
      if (c.at !== undefined || c.repeat) throw new Error("A place reminder can't also have a time.");
      next.place = cleanPlace(c.place);
      delete next.repeat;
      next.dueAt = 0;
    } else if (next.place && (c.place === null || c.at !== undefined || c.repeat)) {
      // Given a time: a timed reminder from now on.
      delete next.place;
      if (c.at === undefined && !c.repeat) throw new Error("Give it a time.");
    }
    // A context reminder given a place or a time becomes that kind.
    if (next.context && (c.place || c.at !== undefined || c.repeat)) delete next.context;
    if (!untimed(next) && c.repeat !== undefined) {
      if (c.repeat === null) delete next.repeat;
      else {
        if (t.kind === "timer") throw new Error("Countdown timers don't repeat; use a reminder.");
        next.repeat = validateRepeat(c.repeat);
      }
    }
    if (untimed(next)) {
      // No time to check.
    } else if (c.at !== undefined) {
      const at = Number(c.at);
      this.checkDue(at);
      if (at < now - 1000) throw new Error("That time is in the past.");
      next.dueAt = at;
    } else if (c.repeat) {
      const repeat = next.repeat!;
      // Changing just the clock preserves skipped dates, a later start and the phase of an every-N series.
      if (t.repeat?.time && repeat.time && isDeepStrictEqual({ ...t.repeat, time: repeat.time }, repeat)) {
        if (repeat.time !== t.repeat.time) {
          const [hour, minute] = repeat.time.split(":").map(Number);
          const moved = new Date(t.dueAt).setHours(hour, minute, 0, 0);
          next.dueAt = moved > now ? moved : nextOccurrence(repeat, now, t.dueAt);
        }
      } else next.dueAt = nextOccurrence(repeat, now);
    }
    // A one-off reminder has no pause control. Setting its time must also revive legacy paused one-offs.
    if (t.kind === "reminder" && !next.repeat && !next.place?.every && (c.at !== undefined || c.repeat === null || c.place)) delete next.paused;
    if (t.kind === "timer" && t.paused && c.at !== undefined) next.remainingMs = Math.max(1000, next.dueAt - now);
    if (c.paused !== undefined) {
      if (c.paused && !next.repeat && !next.place?.every && t.kind !== "routine" && t.kind !== "timer") throw new Error("Only timers, routines and repeating reminders can be paused.");
      if (t.kind === "timer" && c.paused && !t.paused) next.remainingMs = Math.max(1000, next.dueAt - now);
      if (t.kind === "timer" && !c.paused && t.paused) {
        // Resumed: the time it had left when it was paused.
        next.dueAt = now + (next.remainingMs ?? Math.max(1000, t.dueAt - now));
        delete next.remainingMs;
      }
      if (c.paused) next.paused = true;
      else delete next.paused;
    }
    if (!untimed(next) && !next.paused && next.dueAt < now) {
      // Resumed after its run went by.
      if (!next.repeat) throw new Error("Its time has passed: give it a new time.");
      next.dueAt = nextOccurrence(next.repeat, now, next.dueAt);
    }
    if (c.callAfterMin === null) delete next.callAfterMin;
    else if (c.callAfterMin !== undefined) {
      const m = cleanCallAfter(c.callAfterMin);
      if (!m) throw new Error("Say how many minutes to wait before calling, 1 to 120.");
      if (t.kind !== "reminder" || untimed(next)) throw new Error("Only a reminder with a time can call you when it isn't answered.");
      next.callAfterMin = m;
    }
    // One that became a place or moment reminder no longer calls.
    if (next.callAfterMin && untimed(next)) delete next.callAfterMin;
    this.db.run(
      "UPDATE timers SET label = ?, due_at = ?, repeat_json = ?, prompt = ?, paused = ?, place_json = ?, remaining_ms = ?, context_json = ?, call_json = ?, call_after_min = ? WHERE id = ?",
      next.label,
      next.dueAt,
      next.repeat ? JSON.stringify(next.repeat) : null,
      next.prompt ?? null,
      next.paused ? 1 : 0,
      next.place ? JSON.stringify(next.place) : null,
      next.paused && next.remainingMs !== undefined ? next.remainingMs : null,
      next.context ? JSON.stringify(next.context) : null,
      next.call ? JSON.stringify(next.call) : null,
      next.callAfterMin ?? null,
      id,
    );
    if (next.paused || untimed(next)) this.disarm(id);
    else this.arm(next);
    this.log.info("timer updated", { id, ...(next.place ? { on: next.place.on, radiusM: next.place.radiusM } : { dueAt: new Date(next.dueAt).toISOString() }), repeat: next.repeat?.freq, paused: !!next.paused });
    this.changed();
    return next;
  }

  private reschedule(t: TimerRow, dueAt: number): void {
    this.disarm(t.id);
    this.db.run("UPDATE timers SET due_at = ? WHERE id = ?", dueAt, t.id);
    this.arm({ ...t, dueAt });
  }

  private disarm(id: string): void {
    const h = this.handles.get(id);
    if (h) clearTimeout(h);
    this.handles.delete(id);
  }

  private arm(t: TimerRow): void {
    this.disarm(t.id);
    if (untimed(t)) return;
    const delay = t.dueAt - this.clock();
    // setTimeout caps at ~24.8 days: wait the cap, then arm again for the rest.
    const h = setTimeout(() => (delay > MAX_DELAY ? this.arm(t) : this.trigger(t.id, { late: false })), Math.max(0, Math.min(delay, MAX_DELAY)));
    this.handles.set(t.id, h);
  }

  private trigger(id: string, info: FireInfo): void {
    this.disarm(id);
    const row = this.get(id);
    if (!row || row.paused) return;
    const now = this.clock();
    if (row.repeat) {
      // Re-arm first, so a crash in the announcement can't lose the schedule.
      this.logRun(row.id, row.dueAt);
      this.reschedule(row, nextOccurrence(row.repeat, Math.max(now, row.dueAt), row.dueAt));
    } else this.db.run("UPDATE timers SET fired_at = ? WHERE id = ?", now, id);
    this.changed();
    try {
      this.fire(row, info);
    } catch (e) {
      this.log.error("timer fire failed", { err: e });
    }
  }

  /**
   * A phone's geofence went off at `at`. A one-off is done; a repeating one records when (the phone keeps the
   * cooldown; this only drops a second report of the same event). Returns the reminder, or undefined when it's
   * gone, paused, or this report was already counted.
   */
  placeFired(id: string, at: number): TimerRow | undefined {
    const t = this.get(id);
    if (!t?.place || t.paused || !Number.isFinite(at)) return undefined;
    const when = Math.min(Math.round(at), this.clock());
    if (t.place.every) {
      if (t.place.firedAt !== undefined && Math.abs(when - t.place.firedAt) < 60_000) return undefined;
      const place = { ...t.place, firedAt: when };
      this.db.run("UPDATE timers SET place_json = ? WHERE id = ?", JSON.stringify(place), id);
      this.changed();
      return { ...t, place };
    }
    this.db.run("UPDATE timers SET fired_at = ? WHERE id = ?", when, id);
    this.changed();
    return t;
  }

  /** A context reminder's moment came (proactive). Done (one-off); undefined when it's gone or paused. */
  contextFired(id: string, at = this.clock()): TimerRow | undefined {
    const t = this.get(id);
    if (!t?.context || t.paused) return undefined;
    this.db.run("UPDATE timers SET fired_at = ? WHERE id = ?", Math.round(at), id);
    this.changed();
    return t;
  }

  /** Mark a context reminder ready to go off (the user left the PC after setting "when I next sit at the PC"). */
  armContext(id: string): void {
    const t = this.get(id);
    if (!t?.context || t.context.armed) return;
    this.db.run("UPDATE timers SET context_json = ? WHERE id = ?", JSON.stringify({ ...t.context, armed: true }), id);
  }

  private changed(): void {
    try {
      this.onChange(this.pending());
    } catch {}
  }

  dispose(): void {
    for (const h of this.handles.values()) clearTimeout(h);
    this.handles.clear();
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
  }
}

/**
 * First fire time for a reminder/routine from a `when` and/or a parsed repeat. With both, the first run is on one of
 * the repeat's own days: a `when` that falls on one is kept (at its own time); otherwise it's the repeat's first
 * run on or after that day ("every weekday at 8" said on Friday evening starts on Monday, not Saturday).
 */
export function firstDue(when: string | undefined, repeat: Repeat | undefined, now = Date.now()): number | null {
  if (when?.trim()) {
    const at = parseWhen(when, new Date(now));
    if (at !== null) {
      if (!repeat) return at;
      // A repeat starting "today at 5pm" said at 9 pm starts with its next run, not a past-time error.
      if (at <= now) return nextOccurrence(repeat, now);
      if (repeat.freq === "interval") return at;
      const d = new Date(at);
      if (occursOn(repeat, d.getFullYear(), d.getMonth() + 1, d.getDate())) return at;
      const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
      return nextOccurrence(repeat, Math.max(now, dayStart - 1));
    }
    if (!repeat) return null;
  }
  return repeat ? nextOccurrence(repeat, now) : null;
}

export const DEFAULT_RADIUS_M = 150;
/** Under ~100 m a phone's fix (wifi or cell, GPS indoors) wanders across the edge. */
export const MIN_RADIUS_M = 100;
export const MAX_RADIUS_M = 5000;

/** Only the fields a place trigger has, in range. */
export function cleanPlace(p: PlaceTrigger): PlaceTrigger {
  const lat = Number(p.lat);
  const lon = Number(p.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) throw new Error("That place has no valid position.");
  if (!String(p.deviceId ?? "").trim()) throw new Error("No phone to watch that place.");
  const out: PlaceTrigger = {
    name: String(p.name ?? "").trim().slice(0, 120) || "that place",
    lat,
    lon,
    radiusM: Math.round(Math.max(MIN_RADIUS_M, Math.min(MAX_RADIUS_M, Number(p.radiusM) || DEFAULT_RADIUS_M))),
    on: p.on === "leave" ? "leave" : "arrive",
    deviceId: String(p.deviceId).trim().slice(0, 80),
  };
  if (p.every) out.every = true;
  if (p.firedAt !== undefined && Number.isFinite(Number(p.firedAt))) out.firedAt = Number(p.firedAt);
  return out;
}

/** Only the fields a context trigger has, in range. */
export function cleanContext(c: ContextTrigger): ContextTrigger {
  const on = c.on;
  if (on !== "pc" && on !== "app" && on !== "person" && on !== "meeting-end") throw new Error("Unknown kind of moment.");
  const out: ContextTrigger = { on };
  const name = String(c.name ?? "").trim().slice(0, 80);
  if ((on === "app" || on === "person") && !name) throw new Error(on === "app" ? "Which app?" : "Who?");
  if (name) out.name = name;
  if (on === "meeting-end") {
    const until = Number(c.until);
    if (!Number.isFinite(until) || until <= 0) throw new Error("That meeting has no end time.");
    out.until = Math.round(until);
  }
  if (c.armed) out.armed = true;
  return out;
}

const CALL_KINDS = new Set<ScheduledCall["kind"]>(["wake", "briefing", "reminder", "checkin", "custom"]);

/** Only the fields a scheduled call has, in range. */
export function cleanCall(c: ScheduledCall): ScheduledCall {
  const purpose = String(c?.purpose ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
  if (!purpose) throw new Error("Say what the call is for.");
  const out: ScheduledCall = { purpose, kind: CALL_KINDS.has(c.kind) ? c.kind : "custom" };
  if (c.retries !== undefined && Number.isFinite(Number(c.retries))) out.retries = Math.max(0, Math.min(3, Math.round(Number(c.retries))));
  if (c.snoozed !== undefined && Number.isFinite(Number(c.snoozed)) && Number(c.snoozed) > 0) out.snoozed = Math.min(3, Math.round(Number(c.snoozed)));
  if (c.vetted === true) out.vetted = true;
  return out;
}

/** "when you next sit at the PC", "when you open Spotify", "when you next talk to Sam", "after Standup". */
export function contextWhen(c: Pick<ContextTrigger, "on" | "name">): string {
  if (c.on === "pc") return "when you next sit at the PC";
  if (c.on === "app") return `when you open ${c.name}`;
  if (c.on === "person") return `when you next talk to ${c.name}`;
  return `after ${c.name || "the meeting"}`;
}

/** "when you arrive at Home", "every time you leave Work". */
export function placeWhen(p: Pick<PlaceTrigger, "on" | "name" | "every">): string {
  return `${p.every ? "every time" : "when"} you ${p.on === "leave" ? "leave" : "arrive at"} ${p.name}`;
}

const kindName = (t: Pick<TimerRow, "kind" | "call">) => (t.call ? "Call" : t.kind === "timer" ? "Timer" : t.kind === "routine" ? "Routine" : "Reminder");

/** One line per pending item, for the model. */
export function describeTimers(ts: TimerRow[], now = Date.now()): string {
  if (!ts.length) return "No active timers, reminders or routines.";
  return ts
    .map((t) => {
      if (t.place) return `Reminder "${t.label}" — ${placeWhen(t.place)}${t.paused ? " (paused)" : ""}, id ${t.id}`;
      if (t.context) return `Reminder "${t.label}" — ${contextWhen(t.context)}${t.paused ? " (paused)" : ""}, id ${t.id}`;
      const rep = t.repeat ? `, repeats ${describeRepeat(t.repeat)}` : "";
      const prompt = t.call ? ` — phones you to: ${truncate(t.call.purpose, 80)}` : t.prompt ? ` — runs "${truncate(t.prompt, 80)}"` : "";
      const when = t.paused
        ? `paused${t.kind === "timer" && t.remainingMs ? ` with ${fmtDuration(t.remainingMs / 1000)} left` : ""}`
        : `next ${fmtClock(t.dueAt, now)} (in ${fmtDuration((t.dueAt - now) / 1000)})`;
      const call = t.callAfterMin ? ` — phones you if it isn't answered in ${t.callAfterMin} min` : "";
      return `${kindName(t)} "${t.label}" — ${when}${rep}${prompt}${call}, id ${t.id}`;
    })
    .join("\n");
}

/** What cloud models read; the local models get the shorter LOCAL_DESCRIPTIONS (providers/budget.ts). */
export const LIST_TIMERS_DESCRIPTION = "List active timers, reminders, routines and the phone alarms/timers Argus set, plus what went off or was cancelled lately. Use it for \"what's my alarm set to?\".";
export const CANCEL_TIMER_DESCRIPTION = "Cancel a timer, reminder, routine, or a phone alarm/timer Argus set, by id, label or time ('all' cancels everything; list_timers if unsure).";

export const REPEAT_HELP =
  'Plain English: "every weekday at 7:30", "every Mon and Thu at 6pm", "every 2 weeks", "monthly on the 1st", "last Fri of the month", "every year on 14 March", "every 2 hours".';

export function parseRepeatArg(repeat: string | undefined, when: string | undefined): Repeat | undefined {
  if (!repeat?.trim()) return undefined;
  let defaultTime: string | undefined;
  let defaultAt: number | undefined;
  if (when?.trim()) {
    const at = parseWhen(when);
    if (at !== null) {
      const d = new Date(at);
      defaultTime = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
      defaultAt = at;
    }
  }
  const r = parseRepeat(repeat, defaultTime, defaultAt);
  // Say what was wrong when it's known ("25:30" isn't a time, a window can't be kept…), so the model can ask or rephrase.
  if (!r) throw new ToolError(`Couldn't understand the repeat "${repeat}". ${repeatTrouble(repeat) ?? ""} ${REPEAT_HELP}`.replace(/ {2,}/g, " "));
  return r;
}

/** "5 minutes left", "paused", "tomorrow at 09:00": what tells two same-named items apart. */
function leftText(t: TimerRow, now = Date.now()): string {
  if (t.place) return placeWhen(t.place);
  if (t.context) return contextWhen(t.context);
  if (t.paused) return t.remainingMs ? `paused, ${fmtDuration(Math.ceil(t.remainingMs / 60_000) * 60)} left` : "paused";
  const sec = (t.dueAt - now) / 1000;
  return t.dueAt - now < 6 * 3600_000 ? `${fmtDuration(sec > 60 ? Math.ceil(sec / 60) * 60 : sec)} left` : fmtClock(t.dueAt, now);
}

const norm = (x: string) => x.toLowerCase().replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
/** Words in a target that only say what kind of thing it is ("my 7am alarm", "the pasta timer"). */
const KIND_WORDS = /\b(?:my|the|our|a|an|phone|phones|alarms?|timers?|reminders?|routines?|calls?|for|at|set|o'?clock|today|tomorrow|tonight|on|that|one)\b/g;

const hhmm = (ms: number) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

/** The clock time a target names ("7am alarm", "the 06:30 one", "7 o'clock alarm") as "HH:MM", or null. Needs digits. */
export function targetClock(target: string): string | null {
  const t = norm(target);
  if (!/\d/.test(t)) return null;
  const clock = parseClockIn(t);
  if (clock) return clock;
  // A bare hour ("cancel the 7 alarm"): that hour, as said.
  const bare = /^\D*?\b(\d{1,2})\b\D*$/.exec(t);
  return bare && Number(bare[1]) <= 23 ? `${bare[1].padStart(2, "0")}:00` : null;
}

/** What's left of a target once its kind words and time are gone ("gym" of "my 7am gym alarm"). */
function leftover(target: string): string {
  return norm(target)
    .replace(/\b\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)?/g, " ")
    .replace(KIND_WORDS, " ")
    .replace(/[^a-z0-9' ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Pending items a tool's `target` (id, part of a label, or the time it goes off: "my 3pm reminder") means. */
function matchTargets(svc: TimerService, target: string): TimerRow[] {
  const q = norm(target).replace(/^(?:my|the|our) /, "");
  // A call also answers to "Call: Wake up", "wake-up call" and its purpose.
  const names = (t: TimerRow) => (t.call ? [t.label, `call: ${t.label}`, `call ${t.label}`, `${t.label} call`, t.call.purpose] : [t.label]).map(norm);
  const pending = svc.pending();
  const hits = pending.filter((t) => t.id === target.trim() || (q && names(t).some((n) => n.includes(q))));
  if (hits.length) return hits;
  // "my 3pm reminder", "the 7:30 call": what goes off at that time (and, if the rest names one, that one).
  const at = targetClock(target);
  if (!at) return [];
  const rest = leftover(target);
  return pending.filter((t) => !untimed(t) && !t.paused && hhmm(t.dueAt) === at && (!rest || names(t).some((n) => n.includes(rest))));
}

/** Pending phone alarms and timers a target means: id, label, time ("7am"), or just "my alarm" / "the timer". */
export function matchPhoneTargets(list: PhoneAlarm[], target: string): PhoneAlarm[] {
  const byId = list.filter((a) => a.id === target.trim());
  if (byId.length) return byId;
  const t = norm(target);
  const at = targetClock(target);
  const rest = leftover(target);
  const saysAlarm = /\balarms?\b/.test(t);
  const saysTimer = /\btimers?\b/.test(t);
  return list.filter((a) => {
    if (at && (a.kind !== "alarm" || `${String(a.hour).padStart(2, "0")}:${String(a.minute).padStart(2, "0")}` !== at)) return false;
    if (saysAlarm !== saysTimer && (saysAlarm ? a.kind !== "alarm" : a.kind !== "timer")) return false;
    if (rest) return !!a.label && (norm(a.label).includes(rest) || rest.includes(norm(a.label)));
    return !!at || saysAlarm || saysTimer;
  });
}

/** list_timers' "Recently": what went off, was missed or cancelled in the last 48 h, newest first (at most 8). */
function recentLines(svc: TimerService, phones: PhoneAlarms | undefined, now: number): string[] {
  const since = now - RECENT_MS;
  const items: { at: number; line: string }[] = [];
  for (const h of svc.history(since, now + 1)) {
    if (h.state === "cancelled") continue; // listed by when it was cancelled, below
    items.push({ at: h.at, line: `${kindName(h.timer)} "${h.timer.label}" — ${h.state === "missed" ? "missed" : "went off"} ${pastWhen(h.at, now)}` });
  }
  for (const c of svc.recentlyCancelled(since)) items.push({ at: c.at, line: `${kindName(c.timer)} "${c.timer.label}" — cancelled ${pastWhen(c.at, now)}${untimed(c.timer) ? "" : ` (was for ${fmtClock(c.timer.dueAt, now)})`}` });
  for (const r of phones?.recent() ?? []) {
    const name = r.alarm.label ? ` "${r.alarm.label}"` : "";
    items.push({ at: r.at, line: `${kindWord(r.alarm)}${name} on ${r.alarm.deviceName} — ${r.state === "fired" ? "rang" : "cancelled"} ${pastWhen(r.at, now)}` });
  }
  return items
    .sort((a, b) => b.at - a.at)
    .slice(0, 8)
    .map((i) => i.line);
}

/** repeat on a place reminder: anything but "none"/"once" means every time. */
const everyTime = (repeat: string | undefined) => !!repeat?.trim() && !/^(none|once|no|never|one ?off|just once|next time)$/i.test(repeat.trim());

/** What set_reminder / update_timer say about a place they just resolved. */
function placeNotes(r: ResolvedPlace, on: "arrive" | "leave"): string {
  const out: string[] = [];
  if (r.offline) out.push(`${r.deviceName} isn't connected: it starts watching when it is.`);
  else if (r.insideNow && on === "arrive") out.push("The phone is there now, so it goes off the next time they arrive.");
  else if (r.insideNow === false && on === "leave") out.push("It goes off after they've been there and leave.");
  return [...out, ...r.notes].map((s) => ` ${s}`).join("");
}

/** list_timers: the full picture (PC items, phone alarms and timers, and what happened lately). */
export function listAll(svc: TimerService, phones?: PhoneAlarms, now = Date.now()): string {
  const out = [describeTimers(svc.pending(), now)];
  const ph = phones?.pending() ?? [];
  if (ph.length) out.push(`Phone alarms and timers (in the phone's clock app; they ring only there; cancel_timer / update_timer work on them):\n${ph.map((a) => describePhoneAlarm(a, now, fmtClock)).join("\n")}`);
  // "What's my alarm set to?" got "I can't read your alarms" (2026-11-24): say what Argus can and can't see.
  else if (phones) out.push("Phone alarms: none set through Argus now. Alarms made in the clock app by hand aren't visible to Argus.");
  const recent = recentLines(svc, phones, now);
  if (recent.length) out.push(`Recently:\n${recent.join("\n")}`);
  return out.join("\n\n");
}

/** set_reminder's cloud-only argument (the local prefixes have no room: providers/budget.ts strips it there). */
export const CALL_AFTER_HELP = ` call_after: minutes; if the user doesn't answer the reminder in that time, phone them with it ("and call me if I don't respond", 10 unless they say).`;
/** update_timer's, cloud only in the same way. */
export const CALL_AFTER_UPDATE_HELP = ` call_after: minutes until an unanswered reminder phones them (0 = it doesn't).`;
const CALLS_NEVER = "Calling for unanswered reminders is switched off (Settings → Calls for me → When a reminder goes unanswered).";

/** What a reminder that may call needs from the call stack (absent: such reminders aren't offered here). */
export interface ReminderCallEnv {
  /** Why Argus can't call the user (Calls for me off, no number), or null. */
  problem(): string | null;
  /** "(415) 555-2100", for the card. */
  number(): string | null;
  /** Settings.calls.reminderCalls: "off" = the user never wants these calls (asking for one is refused). */
  mode?(): "asked" | "all" | "off" | undefined;
}

export function timerTools(svc: TimerService, places?: PlaceEnv, moments?: MomentEnv, phones?: PhoneAlarms, calls?: ReminderCallEnv): ToolDef[] {
  const resolve = (where: string, signal: AbortSignal) => {
    if (!places) throw new ToolError("Place reminders aren't available here.");
    return resolvePlace(where, places, signal);
  };
  return [
    defineTool({
      name: "set_timer",
      description:
        "Start a countdown timer (notifies the PC and phone when done).",
      parameters: {
        type: "object",
        properties: {
          duration: { type: "string", description: "e.g. '10 minutes', '1h30m', '45s'" },
          label: { type: "string", description: "What it's for (optional)" },
        },
        required: ["duration"],
      },
      risk: "safe",
      label: (a) => `Setting a ${a.duration} timer`,
      async run(a: { duration: string; label?: string }, ctx) {
        const secs = parseDuration(a.duration);
        if (!secs) throw new ToolError(`Couldn't understand the duration "${a.duration}". Use e.g. "10 minutes".`);
        if (secs > 7 * 86400) throw new ToolError("Timers can be at most 7 days; use a reminder instead.");
        const t = svc.create("timer", a.label?.trim() || "Timer", Date.now() + secs * 1000, { conversationId: ctx.conversationId });
        return {
          text: `Timer set for ${fmtDuration(secs)}${a.label ? ` (${a.label})` : ""}; it goes off at ${fmtClock(t.dueAt)}.`,
          summary: `Set a ${fmtDuration(secs)} timer${a.label ? ` (${a.label})` : ""}`,
          undo: { kind: "timer", id: t.id },
        };
      },
    }),
    defineTool({
      name: "set_reminder",
      description:
        "Set a reminder (notifies the PC and phone when due). when: '15:30', 'tomorrow 9am', 'in 20 minutes' or '2026-11-20T09:00'. " +
        `To repeat, add repeat (when is then optional). ${REPEAT_HELP} ` +
        "At a place instead (\"when I get home\"): where + on; repeat 'always' = every time. " +
        "Or a moment: trigger (pc = next at the PC; app or person + name; after_meeting)." +
        CALL_AFTER_HELP,
      parameters: {
        type: "object",
        properties: {
          text: { type: "string", description: "e.g. 'call Mum'" },
          when: { type: "string", description: "First time, if it repeats." },
          repeat: { type: "string" },
          where: { type: "string", description: "home, work, here, a place or address (+ 'within 300 m')" },
          on: { type: "string", enum: ["arrive", "leave"] },
          trigger: { type: "string", enum: ["pc", "app", "person", "after_meeting"] },
          name: { type: "string" },
          call_after: { type: "number" },
        },
        required: ["text"],
      },
      risk: "safe",
      timeoutMs: 45_000,
      label: (a) => `Setting a reminder: ${a.text}`,
      // A reminder that may phone the user is risky like schedule_call, and like it only ever rings their own number:
      // on their own clean request it's just done (ownerOnly); elsewhere the card shows the number.
      check: (a) => {
        if (cleanCallAfter(a.call_after) === undefined) return undefined;
        if (!calls) throw new ToolError("Reminders can't call you from here. Set it without call_after.");
        if (calls.mode?.() === "off") throw new ToolError(`${CALLS_NEVER} Set the reminder without call_after and tell them.`);
        const problem = calls.problem();
        if (problem) throw new ToolError(`${problem} Until then, set the reminder without call_after.`);
        return { risk: "risky", ownerOnly: true };
      },
      confirm: (a) => {
        const after = calls ? cleanCallAfter(a.call_after) : undefined;
        const when = [a.when, a.repeat, a.where].map((x) => String(x ?? "").trim()).filter(Boolean).join(", ");
        const what = `${String(a.text ?? "").trim()}${when ? ` (${when})` : ""}`;
        if (after === undefined) return { title: "Set a reminder?", detail: what };
        return {
          title: "Set a reminder that can call you?",
          detail: `${what}\n\nIf you don't answer it within ${after} minute${after === 1 ? "" : "s"} (Done, Snooze, dismissing it, or talking to me), I'll call you at ${calls!.number() ?? "your number"} with it. It only ever calls your own number (Settings → Calls for me).`,
        };
      },
      async run(a: { text: string; when?: string; repeat?: string; where?: string; on?: string; trigger?: string; name?: string; call_after?: number }, ctx) {
        const callAfterMin = cleanCallAfter(a.call_after);
        if (callAfterMin && (a.where?.trim() || a.trigger)) throw new ToolError("call_after only works on a reminder with a time. Set this one without it.");
        // A moment ("when I next sit at the PC", "when I open Spotify", "after this meeting"): a context reminder.
        const said = !a.where?.trim() && a.when?.trim() && parseWhen(a.when) === null ? contextFromText(a.when) : null;
        const spec: ContextSpec | null = a.trigger && MOMENT_TRIGGERS[a.trigger] ? { on: MOMENT_TRIGGERS[a.trigger], name: a.name?.trim() || (said?.on === MOMENT_TRIGGERS[a.trigger] ? said.name : undefined) } : said;
        if (spec) {
          if (!moments) throw new ToolError("Reminders for a moment like that aren't available here.");
          if ((spec.on === "app" || spec.on === "person") && !spec.name) throw new ToolError(spec.on === "app" ? "Which app? Give name." : "Who? Give name.");
          const c: ContextTrigger = { on: spec.on, ...(spec.name ? { name: spec.name } : {}) };
          if (spec.on === "meeting-end") {
            const m = await moments.meeting();
            if (!m) throw new ToolError("There's no meeting on the calendar now or in the next 15 minutes. Give a time instead.");
            c.name = m.title;
            c.until = m.end;
          }
          if (spec.on === "pc" && !moments.atPc()) c.armed = true;
          const t = svc.create("reminder", a.text.trim(), 0, { conversationId: ctx.conversationId, context: c });
          const note =
            c.on === "app"
              ? ` It goes off when ${c.name} comes to the front on this PC.`
              : c.on === "person"
                ? " It goes off when they message or call (as your phone shows it), or when you ask me to contact them."
                : c.on === "pc"
                  ? c.armed
                    ? ""
                    : " It goes off the next time you come back to the PC after a break."
                  : ` (it ends at ${fmtClock(c.until!)}).`;
          return { text: `Reminder set ${contextWhen(t.context!)}: ${t.label}.${note}`, summary: `Set a reminder: ${t.label} (${contextWhen(t.context!)})`, undo: { kind: "timer", id: t.id } };
        }
        // A place said as the time ("when I get home") is a place reminder too.
        const slip = !a.where?.trim() && a.when?.trim() && parseWhen(a.when) === null ? placeFromWhen(a.when) : null;
        let where = a.where?.trim() || slip?.where;
        let slipOn = slip?.on;
        // The verb in `where`: "leave work" / "get home" → the place; a bare "leave" → the place the user named.
        const verb = where ? placeFromWhen(where) : null;
        if (verb) ({ where, on: slipOn } = verb);
        else if (where && /^(?:leav(?:e|ing)|arriv(?:e|ing)|get(?:ting)? (?:there|back)|depart(?:ing)?)$/i.test(where)) {
          const said = ctx.userText ? placeInText(ctx.userText) : null;
          if (!said) throw new ToolError(`"${where}" isn't a place. where = the place (home, work, here, a name or address), on = arrive or leave.`);
          ({ where, on: slipOn } = said);
        }
        // "within 500 m" the user said but the model left out.
        if (where && ctx.userText && parseRadius(where).radiusM === undefined) where += radiusInText(ctx.userText) ?? "";
        if (where) {
          const on = a.on === "leave" || (!a.on && slipOn === "leave") ? "leave" : "arrive";
          const r = await resolve(where, ctx.signal);
          const every = everyTime(a.repeat) || /^(every time|whenever)\b/i.test(a.when?.trim() ?? "");
          const t = svc.create("reminder", a.text.trim(), 0, {
            conversationId: ctx.conversationId,
            place: { name: r.name, lat: r.lat, lon: r.lon, radiusM: r.radiusM, on, every, deviceId: r.deviceId },
          });
          const p = t.place!;
          return {
            text: `Reminder set ${placeWhen(p)} (within ${p.radiusM} m, on ${r.deviceName}): ${t.label}.${placeNotes(r, on)}`,
            summary: `Set a reminder: ${t.label} (${placeWhen(p)})`,
            undo: { kind: "timer", id: t.id },
          };
        }
        const repeat = parseRepeatArg(a.repeat, a.when);
        if (!a.when?.trim() && !repeat) throw new ToolError("Say when: a time like '15:30' or 'tomorrow 9am', or a repeat like 'every weekday at 8'.");
        const at = firstDue(a.when, repeat);
        if (!at) throw new ToolError(`Couldn't understand the time "${a.when}". Try "15:30", "tomorrow 9am" or "in 20 minutes".`);
        if (at < Date.now() - 1000) throw new ToolError(pastTime(at));
        const t = svc.create("reminder", a.text.trim(), at, { conversationId: ctx.conversationId, repeat, ...(callAfterMin ? { callAfterMin } : {}) });
        const rep = t.repeat ? ` It repeats ${describeRepeat(t.repeat)}.` : "";
        const call = t.callAfterMin ? ` If they don't answer it within ${t.callAfterMin} minute${t.callAfterMin === 1 ? "" : "s"}, you'll phone them with it: tell them so.` : "";
        return { text: `Reminder set for ${fmtWhen(t.dueAt)}: ${t.label}.${rep}${call}`, summary: `Set a reminder: ${t.label}${t.callAfterMin ? " (calls if unanswered)" : ""}`, undo: { kind: "timer", id: t.id } };
      },
    }),
    defineTool({
      name: "set_routine",
      description:
        "Schedule a routine: at that time Argus runs prompt as a new chat by itself and notifies the user with the answer. " +
        '"every weekday at 7:30 give me my briefing" → prompt "Give me my briefing", repeat "every weekday at 7:30"; "tomorrow at 9 check the weather" → when "tomorrow 9am". ' +
        REPEAT_HELP,
      parameters: {
        type: "object",
        properties: {
          label: { type: "string", description: "Short name, e.g. \"Morning briefing\"" },
          prompt: { type: "string", description: "The request to run, in the user's words" },
          repeat: { type: "string" },
          when: { type: "string", description: "First or only run (optional with repeat)" },
        },
        required: ["label", "prompt"],
      },
      risk: "safe",
      label: (a) => `Scheduling a routine: ${a.label}`,
      async run(a: { label: string; prompt: string; repeat?: string; when?: string }, ctx) {
        const repeat = parseRepeatArg(a.repeat, a.when);
        if (!a.when?.trim() && !repeat) throw new ToolError("Say when the routine runs: a repeat like 'every weekday at 7:30' or a time like 'tomorrow 9am'.");
        const at = firstDue(a.when, repeat);
        if (!at) throw new ToolError(`Couldn't understand the time "${a.when}".`);
        if (at < Date.now() - 1000) throw new ToolError(pastTime(at));
        if (!a.prompt.trim()) throw new ToolError("The routine needs a prompt.");
        const t = svc.create("routine", a.label.trim() || "Routine", at, { conversationId: ctx.conversationId, repeat, prompt: a.prompt });
        const rep = t.repeat ? `, then ${describeRepeat(t.repeat)}` : "";
        return { text: `Routine "${t.label}" scheduled: first run ${fmtWhen(t.dueAt)}${rep}.`, summary: `Scheduled a routine: ${t.label}`, undo: { kind: "timer", id: t.id } };
      },
    }),
    defineTool({
      name: "list_timers",
      description: LIST_TIMERS_DESCRIPTION,
      parameters: { type: "object", properties: {} },
      risk: "safe",
      label: () => "Checking timers",
      async run(_a, ctx) {
        // A locked phone sees only what this chat set (locked.ts): the owner's other reminders can be private.
        if (ctx.locked) return `${describeTimers(svc.pending().filter((t) => t.conversationId === ctx.conversationId), Date.now())}
(Only what was set from the locked phone; the rest needs the phone unlocked.)`;
        return listAll(svc, phones);
      },
    }),
    defineTool({
      name: "cancel_timer",
      description: CANCEL_TIMER_DESCRIPTION,
      parameters: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
      risk: "safe",
      timeoutMs: 45_000,
      label: () => "Cancelling a timer",
      async run(a: { target: string }, ctx) {
        const all = a.target.toLowerCase().trim() === "all";
        // A locked phone may cancel only what this chat set (locked.ts); the phone cancels its own clock alarms itself.
        const mine = (t: TimerRow) => !ctx.locked || t.conversationId === ctx.conversationId;
        const hits = (all ? svc.pending() : matchTargets(svc, a.target)).filter(mine);
        // Phone alarms and timers Argus set ("cancel my 7am alarm"): asked of the phone's clock app.
        const ph = phones && !ctx.locked ? (all ? phones.pending() : matchPhoneTargets(phones.pending(), a.target)) : [];
        if (!hits.length && !ph.length) throw new ToolError(`Nothing active matches "${a.target}".`);
        if (!all && hits.length && ph.length)
          return `Several match: ${[...hits.map((h) => `"${h.label}" (${leftText(h)}, ${h.id})`), ...ph.map((p) => describePhoneAlarm(p, Date.now(), fmtClock))].join("; ")}. Which one?`;
        if (!all && ph.length > 1) return `Several match: ${ph.map((p) => describePhoneAlarm(p, Date.now(), fmtClock)).join("; ")}. Which one?`;
        // Same name: copies of one item go together, but unnamed timers/reminders ("Timer") are different ones.
        const same = hits.every((h) => h.label === hits[0].label);
        if (hits.length > 1 && !all && (!same || /^(timer|reminder)$/i.test(hits[0].label)))
          return `Several match: ${hits.map((h) => `"${h.label}" (${leftText(h)}, ${h.id})`).join(", ")}. Which one?`;
        const ids = hits.filter((h) => svc.cancel(h.id)).map((h) => h.id);
        const said: string[] = [];
        const failed: string[] = [];
        // Left to the user: the phone only opened its alarm list (Samsung's clock), so it isn't off yet.
        const opened: string[] = [];
        for (const p of ph) {
          try {
            const out = await phones!.cancelOutcome(p.id, ctx.signal);
            (out.done ? said : opened).push(out.text);
          } catch (e) {
            failed.push(e instanceof Error ? e.message : String(e));
          }
        }
        if (!hits.length && ph.length === 1 && failed.length) throw new ToolError(failed[0]);
        if (!hits.length && !said.length && !failed.length && opened.length) return { text: opened.join(" "), summary: "Opened the phone's alarms" };
        const n = hits.length + said.length;
        const what = n === 1 && hits.length ? `"${hits[0].label}"` : n === 1 ? "it" : `${n} items`;
        const text = [n ? `Cancelled ${what}.` : "", ...said, ...opened, ...failed].filter(Boolean).join(" ");
        return { text, summary: n ? `Cancelled ${what === "it" ? `the ${kindWord(ph[0]).toLowerCase()}` : what}` : "Couldn't cancel", ...(ids.length ? { undo: { kind: "timerRestore" as const, ids } } : {}) };
      },
    }),
    defineTool({
      name: "update_timer",
      description: "Change a timer, reminder or routine (keeps the rest): when, where/on, text, repeat ('none' = once), prompt, paused." + CALL_AFTER_UPDATE_HELP,
      parameters: {
        type: "object",
        properties: {
          target: { type: "string", description: "id or label" },
          when: { type: "string" },
          where: { type: "string" },
          on: { type: "string", enum: ["arrive", "leave"] },
          text: { type: "string" },
          repeat: { type: "string" },
          prompt: { type: "string" },
          paused: { type: "boolean" },
          call_after: { type: "number" },
        },
        required: ["target"],
      },
      risk: "safe",
      timeoutMs: 45_000,
      label: () => "Changing a reminder",
      // Making a reminder one that may phone the user is risky, as when it's set (ownerOnly too); taking the call off isn't.
      check: (a) => {
        if (cleanCallAfter(a.call_after) === undefined) return undefined;
        if (!calls) throw new ToolError("Reminders can't call you from here.");
        if (calls.mode?.() === "off") throw new ToolError(CALLS_NEVER);
        const problem = calls.problem();
        if (problem) throw new ToolError(problem);
        return { risk: "risky", ownerOnly: true };
      },
      confirm: (a) => {
        const after = calls ? cleanCallAfter(a.call_after) : undefined;
        const what = String(a.target ?? "").trim();
        if (after === undefined) return { title: "Change a reminder?", detail: what };
        return {
          title: "Let this reminder call you?",
          detail: `${what}\n\nIf you don't answer it within ${after} minute${after === 1 ? "" : "s"} (Done, Snooze, dismissing it, or talking to me), I'll call you at ${calls!.number() ?? "your number"} with it. It only ever calls your own number (Settings → Calls for me).`,
        };
      },
      async run(a: { target: string; when?: string; where?: string; on?: string; text?: string; repeat?: string; prompt?: string; paused?: boolean; call_after?: number }, ctx) {
        const hits = matchTargets(svc, a.target);
        const ph = phones && !hits.length ? matchPhoneTargets(phones.pending(), a.target) : [];
        if (ph.length > 1) return `Several match: ${ph.map((p) => describePhoneAlarm(p, Date.now(), fmtClock)).join("; ")}. Which one?`;
        if (ph.length === 1) {
          // A phone alarm moves by cancelling it in the clock app and setting the new one (Android can't edit one).
          const p = ph[0];
          if (p.kind === "timer") throw new ToolError("A phone timer can't be changed: cancel it (cancel_timer) and start a new one.");
          let hour = p.hour ?? 0;
          let minute = p.minute ?? 0;
          if (a.when?.trim()) {
            const at = parseWhen(a.when);
            if (at === null) throw new ToolError(`Couldn't understand the time "${a.when}". Try "7:30" or "6am".`);
            const d = new Date(at);
            hour = d.getHours();
            minute = d.getMinutes();
          }
          const label = a.text?.trim() ?? p.label;
          if (hour === p.hour && minute === p.minute && label === p.label) throw new ToolError("Say what to change: a new time or label.");
          try {
            const moved = await phones!.move(p.id, hour, minute, label, ctx.signal);
            return { text: moved.text, summary: `Moved the phone alarm to ${hhmm(moved.alarm.dueAt)}` };
          } catch (e) {
            throw new ToolError(e instanceof Error ? e.message : String(e));
          }
        }
        if (!hits.length) throw new ToolError(`Nothing active matches "${a.target}".`);
        if (hits.length > 1) return `Several match: ${hits.map((h) => `"${h.label}" (${leftText(h)}, ${h.id})`).join(", ")}. Which one?`;
        const t = hits[0];
        const c: TimerChanges = {};
        if (a.text?.trim()) c.label = a.text;
        if (a.prompt?.trim()) c.prompt = a.prompt;
        if (typeof a.paused === "boolean") c.paused = a.paused;
        const rep = a.repeat?.trim().toLowerCase();
        let notes = "";
        // A place reminder (or one becoming one): where/on/repeat change the trigger; a time makes it timed again.
        if (a.where?.trim() || (t.place && !a.when?.trim() && (a.on || rep))) {
          const on = a.on === "leave" || a.on === "arrive" ? a.on : (t.place?.on ?? "arrive");
          const every = rep ? everyTime(a.repeat) : !!t.place?.every;
          if (a.where?.trim()) {
            const r = await resolve(a.where, ctx.signal);
            c.place = { name: r.name, lat: r.lat, lon: r.lon, radiusM: r.radiusM, on, every, deviceId: r.deviceId };
            notes = placeNotes(r, on);
          } else c.place = { ...t.place!, on, every };
        } else if (rep === "none" || rep === "once" || rep === "no") c.repeat = null;
        else if (rep) c.repeat = parseRepeatArg(a.repeat, a.when);
        if (a.when?.trim() && !c.place) {
          const at = parseWhen(a.when);
          if (at === null) throw new ToolError(`Couldn't understand the time "${a.when}". Try "15:30", "tomorrow 9am" or "in 20 minutes".`);
          const keep = c.repeat === undefined && !t.place ? t.repeat : (c.repeat ?? undefined);
          // A daily/weekly item moved to another time: its repeat moves too.
          if (keep?.time && c.repeat === undefined) c.repeat = { ...keep, time: hhmm(at) };
          if (!keep?.time) c.at = at;
        }
        if (typeof a.call_after === "number" && Number.isFinite(a.call_after)) {
          if (a.call_after <= 0) {
            if (t.callAfterMin) c.callAfterMin = null;
            else if (!Object.keys(c).length) return `"${t.label}" doesn't call them as it is.`;
          } else c.callAfterMin = a.call_after;
        }
        if (!Object.keys(c).length) throw new ToolError("Say what to change: when, where, text, repeat, prompt or paused.");
        let u: TimerRow;
        try {
          u = svc.update(t.id, c);
        } catch (e) {
          throw new ToolError(e instanceof Error ? e.message : String(e));
        }
        const state = u.place
          ? `${placeWhen(u.place)} (within ${u.place.radiusM} m)${u.paused ? ", paused" : ""}`
          : u.paused
            ? `paused${u.remainingMs ? ` with ${fmtDuration(Math.round(u.remainingMs / 1000))} left` : ""}`
            : u.kind === "timer"
              ? `goes off at ${fmtClock(u.dueAt)} (in ${fmtDuration(Math.round((u.dueAt - Date.now()) / 1000))})`
              : `next ${fmtWhen(u.dueAt)}${u.repeat ? `, then ${describeRepeat(u.repeat)}` : ""}`;
        const call = c.callAfterMin === null ? " It won't phone them any more." : u.callAfterMin && c.callAfterMin ? ` If they don't answer it within ${u.callAfterMin} minute${u.callAfterMin === 1 ? "" : "s"}, you'll phone them with it.` : "";
        return { text: `Updated "${u.label}": ${state}.${notes}${call}`, summary: `Changed "${u.label}"` };
      },
    }),
  ];
}
