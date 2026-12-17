import type { CalendarEvent } from "@jarvis/protocol";

export function sod(d: Date | number) {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}
export const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
export const weekStart = (d: Date) => addDays(d, -((d.getDay() + 6) % 7));
export const sameDay = (a: Date | number, b: Date | number) => sod(a).getTime() === sod(b).getTime();

export function monthRange(cursor: Date) {
  const first = new Date(cursor.getFullYear(), cursor.getMonth(), 1);
  const last = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 0);
  const weeks = Math.ceil(((first.getDay() + 6) % 7 + last.getDate()) / 7);
  return { from: weekStart(first), days: weeks * 7 };
}

// Calendar days can be 23 or 25 hours. All-day spans end at the next local midnight.
export function endOf(e: CalendarEvent) {
  if (e.end != null && e.end > e.start) return e.end;
  return e.allDay ? addDays(new Date(e.start), 1).getTime() : e.start;
}

export function eventsOn(events: CalendarEvent[], day: Date) {
  const a = day.getTime();
  const b = addDays(day, 1).getTime();
  return events
    .filter((e) => e.start < b && (e.start >= a || endOf(e) > a))
    .sort((x, y) => Number(!!y.allDay) - Number(!!x.allDay) || x.start - y.start || x.title.localeCompare(y.title));
}

export function allDaySpans(events: CalendarEvent[], days: Date[]) {
  const after = addDays(days[days.length - 1]!, 1).getTime();
  return events
    .filter((e) => e.allDay && e.start < after && endOf(e) > days[0]!.getTime())
    .map((e) => {
      const start = days.filter((day) => day.getTime() <= e.start).length;
      const end = days.filter((day) => day.getTime() < endOf(e)).length;
      return { e, from: Math.max(0, start - 1), to: end };
    })
    .sort((a, b) => a.from - b.from || b.to - a.to || a.e.title.localeCompare(b.e.title));
}

export function minuteOfDay(ms: number) {
  const d = new Date(ms);
  return d.getHours() * 60 + d.getMinutes();
}

export function slotTime(day: Date, fraction: number) {
  const d = new Date(day);
  d.setHours(0, Math.max(0, Math.min(47, Math.floor(fraction * 48))) * 30, 0, 0);
  return d;
}

// Use local wall time for the shared grid. A point reminder needs a clickable block, even at 23:59.
// Its real time stays intact for labels and the editor. Clip overnight spans to each day.
export function timedBlocks(events: CalendarEvent[], day: Date) {
  const midnight = day.getTime();
  const next = addDays(day, 1).getTime();
  const blocks = eventsOn(events, day)
    .filter((e) => !e.allDay)
    .map((e) => {
      const start = e.start < midnight ? 0 : Math.min(1410, minuteOfDay(e.start));
      const end = endOf(e) >= next ? 1440 : Math.max(start + 30, minuteOfDay(endOf(e)));
      return { e, start, end, column: 0, columns: 1 };
    })
    .sort((a, b) => a.start - b.start || b.end - a.end);

  // All members of a connected set of overlaps share the same column width, including chains
  // where the last meeting begins after the first has finished.
  const ends: number[] = [];
  let first = 0;
  let until = 0;
  function finishGroup(stop: number) {
    for (let i = first; i < stop; i++) blocks[i]!.columns = ends.length;
    first = stop;
    ends.length = 0;
  }
  blocks.forEach((block, i) => {
    if (block.start >= until) finishGroup(i);
    const free = ends.findIndex((end) => end <= block.start);
    block.column = free < 0 ? ends.length : free;
    ends[block.column] = block.end;
    until = Math.max(until, block.end);
  });
  finishGroup(blocks.length);
  return blocks;
}
