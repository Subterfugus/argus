/**
 * Leave-time: when to tell the user to set off for a calendar event with a place, and what to say.
 * Times are epoch ms throughout (the ICS parser already applied the event's TZID); only the clock shown
 * in the text uses a time zone, the PC's unless one is given.
 */
import type { CalendarEvent } from "@jarvis/protocol";

/** Time to park, walk in, find the room. */
export const LEAVE_BUFFER_MS = 5 * 60_000;
/** The heads-up comes this long before the moment to leave. */
export const HEADS_UP_MS = 10 * 60_000;
/** A trip shorter than this isn't worth an alert. */
export const MIN_TRAVEL_S = 4 * 60;
/** Look this far ahead for events (the longest trip we warn about is about this long). */
export const LOOKAHEAD_MS = 4 * 3600_000;

const ONLINE =
  /(https?:\/\/|www\.|\bzoom\b|\bteams\b|microsoft teams|meet\.google|google meet|\bwebex\b|\bskype\b|\bdiscord\b|\bonline\b|\bvirtual\b|\bremote\b|\bphone call\b|\bby phone\b|\bfacetime\b|\btbd\b|\btba\b|^n\/?a$)/i;

/** True when an event's location is a place to travel to (not a meeting link, not "online", not blank). */
export function isTravelLocation(loc: string | undefined): boolean {
  const l = (loc ?? "").trim();
  if (l.length < 3) return false;
  return !ONLINE.test(l);
}

/** Events worth a leave-time check: timed (not all-day or a deadline), with a real place, still ahead. */
export function leaveCandidates(events: CalendarEvent[], now: number): CalendarEvent[] {
  return events.filter((e) => !e.allDay && !e.due && e.start > now && e.start - now <= LOOKAHEAD_MS && isTravelLocation(e.location));
}

export type LeaveStage = "heads-up" | "leave-now";

export interface LeavePlan {
  /** When to set off (start − travel − buffer). */
  leaveAt: number;
  headsUpAt: number;
  /** What's due now: nothing yet, the heads-up, or "leave now". */
  due: LeaveStage | null;
}

/**
 * `sent` = the stages already told for this event. The heads-up is skipped when it's already time to leave
 * (only "leave now" is said); "leave now" needs `stillHere` (evidence the user hasn't set off).
 */
export function planLeave(startMs: number, travelS: number, now: number, sent: ReadonlySet<LeaveStage>, stillHere: boolean): LeavePlan {
  const leaveAt = startMs - travelS * 1000 - LEAVE_BUFFER_MS;
  const headsUpAt = leaveAt - HEADS_UP_MS;
  let due: LeaveStage | null = null;
  if (travelS < MIN_TRAVEL_S || now >= startMs) due = null;
  else if (now >= leaveAt) due = !sent.has("leave-now") && stillHere ? "leave-now" : null;
  else if (now >= headsUpAt && !sent.has("heads-up")) due = "heads-up";
  return { leaveAt, headsUpAt, due };
}

/** "3:00 pm", "3:30 pm" in the given (or the PC's) time zone. */
export function clock(ms: number, timeZone?: string): string {
  const s = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", hour12: true, ...(timeZone ? { timeZone } : {}) }).format(new Date(ms));
  return s.replace(/\s?AM$/i, " am").replace(/\s?PM$/i, " pm");
}

/** "22 min", "1 h 5 min". */
export function travelText(s: number): string {
  const m = Math.max(1, Math.round(s / 60));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

/** "22 minute", "1 hour 5 minute" (as in "a 22 minute drive"). */
function spokenTravel(s: number): string {
  const m = Math.max(1, Math.round(s / 60));
  if (m < 60) return `${m} minute`;
  const h = Math.floor(m / 60);
  return `${h} hour${m % 60 ? ` ${m % 60} minute` : ""}`;
}

const short = (t: string) => (t.length > 40 ? `${t.slice(0, 39).trimEnd()}…` : t);

export interface LeaveText {
  title: string;
  body: string;
  speech: string;
}

/**
 * "Leave in 10 min for Dentist (3:00 pm), 22 min drive." / "Leave now for Dentist (3:00 pm), 22 min drive."
 * / "Leave now for Dentist (3:00 pm): 22 min drive, about 6 min late." `traffic` = the time includes live traffic.
 */
export function leaveText(stage: LeaveStage, title: string, startMs: number, travelS: number, now: number, opts: { timeZone?: string; traffic?: boolean } = {}): LeaveText {
  const what = short(title.trim() || "your event");
  const at = clock(startMs, opts.timeZone);
  const drive = `${travelText(travelS)} drive${opts.traffic ? " with traffic" : ""}`;
  const leaveAt = startMs - travelS * 1000 - LEAVE_BUFFER_MS;
  const lateMin = Math.round((now + travelS * 1000 - startMs) / 60_000);
  if (stage === "heads-up") {
    const mins = Math.max(1, Math.round((leaveAt - now) / 60_000));
    return {
      title: `Leave in ${mins} min`,
      body: `Leave in ${mins} min for ${what} (${at}), ${drive}.`,
      speech: `Leave in ${mins} minute${mins === 1 ? "" : "s"} for ${what} at ${at}. It's a ${spokenTravel(travelS)} drive.`,
    };
  }
  if (lateMin > 0) {
    return {
      title: "Leave now",
      body: `Leave now for ${what} (${at}): ${drive}, about ${lateMin} min late.`,
      speech: `Leave now for ${what} at ${at}. You'll be about ${lateMin} minutes late.`,
    };
  }
  return { title: "Leave now", body: `Leave now for ${what} (${at}), ${drive}.`, speech: `Time to leave for ${what} at ${at}.` };
}

/** Metres between two points (haversine). */
export function metersBetween(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const R = 6_371_000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** "Coordinates: 41.878100, -87.629800 (accuracy ±12 m, provider fused, fix 3 min old)." from phone_location. */
export function parsePhoneFix(text: string, now = Date.now()): { lat: number; lon: number; at: number; accuracyM?: number } | null {
  const m = /Coordinates:\s*(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)/.exec(text);
  if (!m) return null;
  const lat = Number(m[1]);
  const lon = Number(m[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  const age = /fix (just now|(\d+) s old|(\d+) min old|(\d+) h old)/.exec(text);
  const ageMs = !age ? 3600_000 : age[1] === "just now" ? 0 : age[2] ? Number(age[2]) * 1000 : age[3] ? Number(age[3]) * 60_000 : Number(age[4]) * 3600_000;
  const acc = /accuracy ±(\d+) m/.exec(text);
  return { lat, lon, at: now - ageMs, ...(acc ? { accuracyM: Number(acc[1]) } : {}) };
}
