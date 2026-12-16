/**
 * The one place the notice engine reads the calendar: the merged upcoming events (Argus's own events plus the
 * linked ICS feeds), so Argus's own events get leave-time notices too.
 */
import type { CalendarEvent } from "@jarvis/protocol";
import type { CalendarService } from "../calendar/feeds.ts";

export type UpcomingEvents = (from: number, to: number) => Promise<CalendarEvent[]>;

export function calendarAdapter(cal: CalendarService): UpcomingEvents {
  return (from, to) => (cal.hasAny() ? cal.upcomingEvents(from, to) : Promise.resolve([]));
}
