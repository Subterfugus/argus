/**
 * What changed since the last briefing. Each briefing stores a small snapshot (when it ran, and the calendar's
 * events for the coming week by id); the next one compares: events added, moved or gone. Finished coding threads
 * and errands are told against the same time.
 */
import type { CalendarEvent } from "@jarvis/protocol";

export interface BriefingSnapshot {
  at: number;
  /** id → [start, title] for events in the week after the briefing. */
  events: Record<string, [number, string]>;
}

export interface CalendarChanges {
  added: CalendarEvent[];
  moved: { e: CalendarEvent; from: number }[];
  removed: { title: string; start: number }[];
}

export function parseSnapshot(raw: string | undefined | null): BriefingSnapshot | null {
  try {
    const v = JSON.parse(raw ?? "") as BriefingSnapshot;
    if (typeof v?.at !== "number" || !v.events || typeof v.events !== "object") return null;
    return v;
  } catch {
    return null;
  }
}

export function snapshotOf(at: number, events: CalendarEvent[]): BriefingSnapshot {
  const out: BriefingSnapshot = { at, events: {} };
  for (const e of events.slice(0, 300)) out.events[e.id] = [e.start, e.title.slice(0, 120)];
  return out;
}

/**
 * Changes between the last snapshot and the events now, for the part of the week both cover (an event that only
 * entered the window because time moved on isn't "new"). Recurring events share ids per occurrence in some feeds,
 * so a moved occurrence is matched by id first.
 */
export function calendarChanges(prev: BriefingSnapshot, now: number, events: CalendarEvent[]): CalendarChanges {
  const horizon = prev.at + 7 * 86400_000;
  const out: CalendarChanges = { added: [], moved: [], removed: [] };
  const seen = new Set<string>();
  for (const e of events) {
    if (e.start >= horizon || e.start < now) continue;
    seen.add(e.id);
    const before = prev.events[e.id];
    if (!before) out.added.push(e);
    else if (Math.abs(before[0] - e.start) >= 60_000) out.moved.push({ e, from: before[0] });
  }
  for (const [id, [start, title]] of Object.entries(prev.events)) {
    if (seen.has(id) || start < now || start >= horizon) continue;
    // Still there under the same id but outside what was fetched now: not removed.
    if (events.some((e) => e.id === id)) continue;
    out.removed.push({ title, start });
  }
  return out;
}
