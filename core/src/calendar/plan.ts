/**
 * Scheduling over the merged calendar (Argus's events + linked feeds): overlaps ("that overlaps Dentist 3–4")
 * and free time. Only timed events block time: all-day events and deadlines (Canvas "due") don't.
 */
import type { CalendarEvent, FreeSlot } from "@jarvis/protocol";
import { addDays, fmtDay, fmtHm, toEpoch, wallOf, type Hm, type Ymd } from "./zone.ts";

export const blocks = (e: CalendarEvent): boolean => !e.allDay && !e.due && e.end !== undefined && e.end > e.start;

/** Other events overlapping any of `spans` (an event's occurrences), first ones first, without duplicates. */
export function overlaps(spans: { start: number; end: number }[], events: CalendarEvent[], exclude?: (e: CalendarEvent) => boolean, max = 5): CalendarEvent[] {
  const out: CalendarEvent[] = [];
  const seen = new Set<string>();
  for (const s of spans) {
    if (!(s.end > s.start)) continue;
    for (const e of events) {
      if (!blocks(e) || exclude?.(e)) continue;
      if (e.start < s.end && e.end! > s.start && !seen.has(e.id)) {
        seen.add(e.id);
        out.push(e);
        if (out.length >= max) return out;
      }
    }
  }
  return out;
}

/** "Dentist (Tue 24 Nov 15:00–16:00)". */
export function eventBrief(e: CalendarEvent, zone: string, nowYear?: number): string {
  const s = wallOf(e.start, zone);
  if (e.allDay) return `${e.title} (${fmtDay(s, nowYear)}, all day)`;
  const end = e.end !== undefined ? `–${fmtHm(wallOf(e.end, zone))}` : "";
  return `${e.title} (${fmtDay(s, nowYear)} ${fmtHm(s)}${end})`;
}

export interface FreeOpts {
  /** Length needed, minutes (default 30). */
  minutes?: number;
  dayStart?: Hm;
  dayEnd?: Hm;
  /** Never before this (now). */
  notBefore?: number;
  /** Round slot starts up to this many minutes (default 15). */
  round?: number;
}

/** Free stretches of at least `minutes` in [from, to), inside dayStart–dayEnd each day, in `zone`. */
export function freeSlots(events: CalendarEvent[], from: number, to: number, zone: string, o: FreeOpts = {}): FreeSlot[] {
  const need = Math.max(5, Math.round(o.minutes ?? 30)) * 60_000;
  const ds = o.dayStart ?? { hh: 9, mm: 0 };
  const de = o.dayEnd ?? { hh: 18, mm: 0 };
  const round = Math.max(1, o.round ?? 15) * 60_000;
  const busy = events
    .filter(blocks)
    .map((e) => [e.start, e.end!] as [number, number])
    .sort((a, b) => a[0] - b[0]);
  const out: FreeSlot[] = [];
  const first = wallOf(from, zone);
  let day: Ymd = { y: first.y, m: first.m, d: first.d };
  for (let i = 0; i < 400; i++, day = addDays(day, 1)) {
    const dayFrom = toEpoch({ ...day, ...ds }, zone);
    if (dayFrom >= to) break;
    const endWall = de.hh === 0 && de.mm === 0 ? { ...addDays(day, 1), hh: 0, mm: 0 } : { ...day, ...de };
    let a = Math.max(dayFrom, from, o.notBefore ?? -Infinity);
    const b = Math.min(toEpoch(endWall, zone), to);
    a = Math.ceil(a / round) * round;
    for (const [s, e] of busy) {
      if (e <= a || s >= b) continue;
      if (s - a >= need) out.push({ start: a, end: s });
      a = Math.max(a, Math.ceil(e / round) * round);
      if (a >= b) break;
    }
    if (b - a >= need) out.push({ start: a, end: b });
  }
  return out;
}

/** "Tue 24 Nov: 09:00–11:30, 14:00–18:00". */
export function describeSlots(slots: FreeSlot[], zone: string, nowYear?: number, maxDays = 7): string {
  const byDay = new Map<string, string[]>();
  for (const s of slots) {
    const w = wallOf(s.start, zone);
    const k = fmtDay(w, nowYear);
    if (!byDay.has(k)) {
      if (byDay.size >= maxDays) break;
      byDay.set(k, []);
    }
    byDay.get(k)!.push(`${fmtHm(w)}–${fmtHm(wallOf(s.end, zone))}`);
  }
  return [...byDay].map(([d, xs]) => `${d}: ${xs.join(", ")}`).join("\n");
}
