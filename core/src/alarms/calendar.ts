/**
 * Everything Argus set to go off, as entries on the merged calendar: this PC's reminders, timers, routines and
 * calls (TimerService) and phone alarms and timers (PhoneAlarms), still to come and as history (went off, missed,
 * cancelled). A projection, never a copy: the timer rows and the phone records stay the one source of truth, so a
 * snooze, edit or cancel shows here at once.
 *
 * The entries are read-only feed events (feedId "alarms") with `alarm` set, `end` = `start`, and no alerts. They
 * are only merged in when a reader asks (CalendarService.events with `alarms: true`: the UIs and the calendar tool's
 * listings), so free time, clashes, meetings, leave-time notices and the briefing's calendar never see them, and
 * CalendarAlerts (which reads Argus's own events and the ICS feeds only) never alerts for them: each rings once,
 * through its own path.
 */
import type { CalendarAlarmInfo, CalendarEvent } from "@jarvis/protocol";
import { describeRepeat, nextOccurrence } from "../recurrence.ts";
import { contextWhen, placeWhen, type TimerRow, type TimerService } from "../timers.ts";
import { fmtDuration } from "../util/misc.ts";
import { alarmClock, occurrencesOf, type PhoneAlarm, type PhoneAlarms } from "./phone.ts";

export const ALARMS_FEED_ID = "alarms";
export const ALARMS_CALENDAR_NAME = "Alarms & reminders";
/** Repeat runs listed per item and window (a month view of a daily reminder is ~42). */
const MAX_RUNS = 400;

const KIND_WORD: Record<CalendarAlarmInfo["kind"], string> = {
  reminder: "Reminder",
  timer: "Timer",
  routine: "Routine",
  call: "Call",
  "phone-alarm": "Phone alarm",
  "phone-timer": "Phone timer",
};

/** "Phone alarm: Gym", "Timer", "Reminder: Call Mum (cancelled)": the title older apps show as it is. */
export function alarmTitle(info: Pick<CalendarAlarmInfo, "kind" | "label" | "state">): string {
  const word = KIND_WORD[info.kind];
  const label = info.label && info.label.toLowerCase() !== word.toLowerCase() && !(info.kind === "timer" && /^timer$/i.test(info.label)) ? `: ${info.label}` : "";
  const state = info.state === "cancelled" ? " (cancelled)" : info.state === "missed" ? " (missed)" : "";
  return `${word}${label}${state}`;
}

const timerKind = (t: TimerRow): CalendarAlarmInfo["kind"] => (t.call ? "call" : t.kind);

function entry(info: CalendarAlarmInfo, at: number, notes?: string): CalendarEvent {
  const e: CalendarEvent = {
    id: `alarm:${info.id}:${at}`,
    feedId: ALARMS_FEED_ID,
    title: alarmTitle(info),
    start: at,
    end: at,
    source: "feed",
    calendarName: ALARMS_CALENDAR_NAME,
    alarm: info,
  };
  if (notes) e.notes = notes;
  return e;
}

function timerInfo(t: TimerRow, state: CalendarAlarmInfo["state"]): CalendarAlarmInfo {
  const info: CalendarAlarmInfo = { kind: timerKind(t), id: t.id, label: t.label, state };
  if (t.repeat) info.repeat = describeRepeat(t.repeat);
  if (t.place) info.trigger = placeWhen(t.place);
  else if (t.context) info.trigger = contextWhen(t.context);
  return info;
}

function timerNotes(t: TimerRow): string | undefined {
  if (t.call) return `Argus phones you: ${t.call.purpose}`;
  if (t.kind === "routine" && t.prompt) return `Argus runs: ${t.prompt}`;
  return undefined;
}

function phoneInfo(a: PhoneAlarm, state: CalendarAlarmInfo["state"]): CalendarAlarmInfo {
  const info: CalendarAlarmInfo = { kind: a.kind === "timer" ? "phone-timer" : "phone-alarm", id: a.id, label: a.label, state, device: a.deviceName };
  if (a.kind === "alarm" && a.days?.length) info.repeat = alarmClock(a).replace(/^\d\d:\d\d /, "");
  return info;
}

function phoneNotes(a: PhoneAlarm): string {
  const what = a.kind === "timer" ? `A ${fmtDuration(a.seconds ?? 0)} timer` : "An alarm";
  return `${what} in the clock app on ${a.deviceName}${a.origin === "phone" ? ", set on the phone while the PC was out of reach" : ""}. It rings only on the phone.`;
}

export interface AlarmCalendarDeps {
  timers: TimerService;
  phones?: PhoneAlarms;
  clock?: () => number;
}

/** The calendar source (CalendarService.setAlarmSource). */
export class AlarmCalendar {
  private readonly clock: () => number;

  constructor(private d: AlarmCalendarDeps) {
    this.clock = d.clock ?? Date.now;
  }

  /** Entries overlapping [from, to), soonest first. */
  events(from: number, to: number): CalendarEvent[] {
    const now = this.clock();
    const out: CalendarEvent[] = [];
    // Still to come: one-offs at their time, repeating ones at every run in the window, paused ones at their next.
    for (const t of this.d.timers.pending()) {
      if (t.place || t.context) continue; // no time to put them at (list_timers lists them)
      if (t.paused) {
        if (t.kind === "timer") continue; // a paused countdown has no end time
        if (t.dueAt >= from && t.dueAt < to) out.push(entry(timerInfo(t, "paused"), t.dueAt, timerNotes(t)));
        continue;
      }
      if (!t.repeat || t.repeat.freq === "interval") {
        // An every-N-minutes reminder shows its next run only, not a wall of them.
        if (t.dueAt >= from && t.dueAt < to) out.push(entry(timerInfo(t, "pending"), t.dueAt, timerNotes(t)));
        continue;
      }
      let at = t.dueAt;
      for (let i = 0; i < MAX_RUNS * 4 && at < to; i++) {
        if (at >= from) out.push(entry(timerInfo(t, "pending"), at, timerNotes(t)));
        if (out.length > 5000) break;
        try {
          at = nextOccurrence(t.repeat, at, t.dueAt);
        } catch {
          break;
        }
      }
    }
    // What went off, was missed or cancelled.
    for (const h of this.d.timers.history(from, to)) out.push(entry(timerInfo(h.timer, h.state), h.at, timerNotes(h.timer)));
    // Phone alarms and timers, past and to come.
    for (const a of this.d.phones?.overlapping(from, to) ?? []) for (const o of occurrencesOf(a, from, to, now, MAX_RUNS)) out.push(entry(phoneInfo(a, o.state), o.at, phoneNotes(a)));
    return out.sort((a, b) => a.start - b.start || a.title.localeCompare(b.title));
  }
}
