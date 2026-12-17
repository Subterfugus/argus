import assert from "node:assert/strict";
import { test } from "node:test";
import { addDays, allDaySpans, endOf, eventsOn, monthRange, slotTime, timedBlocks, weekStart } from "../src/dashboard/calendarLayout.ts";

process.env.TZ = "America/New_York";
const monday = new Date(2026, 11, 14);
const dt = (day, h = 0, m = 0) => new Date(2026, 11, 14 + day, h, m).getTime();
const event = (start, end, allDay = false) => ({ id: String(start), title: "Event", feedId: "jarvis", start, end, allDay });

test("weeks start on Monday and month ranges include whole weeks", () => {
  assert.deepEqual(weekStart(new Date(dt(6, 16))), monday);
  assert.deepEqual(weekStart(new Date(dt(0, 18))), monday);
  assert.deepEqual(monthRange(monday), { from: new Date(2026, 10, 30), days: 35 });
  assert.equal(monthRange(new Date(2027, 1, 17)).days, 28);
  assert.equal(monthRange(new Date(2026, 7, 14)).days, 42);
});

test("all-day spans are clipped to the displayed week with an exclusive end", () => {
  const days = Array.from({ length: 7 }, (_, i) => addDays(monday, i));
  const events = [
    event(dt(-2), dt(0), true), event(dt(-1), dt(3), true), event(dt(2), undefined, true),
    event(dt(4), dt(12), true), event(dt(7), dt(9), true), event(dt(1), dt(2)),
  ];
  assert.deepEqual(allDaySpans(events, days).map(({ from, to }) => [from, to]), [[0, 3], [2, 3], [4, 7]]);
  assert.deepEqual(allDaySpans(events, [days[2]]).map(({ from, to }) => [from, to]), [[0, 1], [0, 1]]);
});

test("midnight boundaries keep overnight events and point alarms on the correct days", () => {
  const overnight = event(dt(-1, 22), dt(0, 1));
  const alarm = event(dt(0, 23, 59), dt(0, 23, 59));
  const events = [overnight, alarm, event(dt(-1, 20), dt(0)), event(dt(1), dt(1, 1))];
  assert.deepEqual(eventsOn(events, monday), [overnight, alarm]);
  assert.deepEqual(timedBlocks(events, monday).map(({ start, end }) => [start, end]), [[0, 60], [1410, 1440]]);
  assert.equal(alarm.start, dt(0, 23, 59));
  assert.equal(timedBlocks([overnight], addDays(monday, -1))[0].end, 1440);
});

test("meetings connected by overlaps share widths and release columns at exact endpoints", () => {
  const events = [[9, 11], [10, 12], [11, 13], [11, 14], [14, 15]].map(([a, b]) => event(dt(0, a), dt(0, b)));
  const blocks = timedBlocks(events.reverse(), monday);
  assert.deepEqual(blocks.map(({ column, columns }) => [column, columns]), [[0, 3], [1, 3], [0, 3], [2, 3], [0, 1]]);
  for (const a of blocks) {
    for (const b of blocks) {
      if (a !== b && a.start < b.end && a.end > b.start) assert.notEqual(a.column, b.column);
    }
  }
});

test("short reminders have separate hit targets without changing the actual times", () => {
  const events = [event(dt(0, 8)), event(dt(0, 8, 5)), event(dt(0, 8, 30))];
  const blocks = timedBlocks(events, monday);
  assert.deepEqual(blocks.map((b) => b.column), [0, 1, 0]);
  assert.deepEqual(blocks.map((b) => b.end - b.start), [30, 30, 30]);
  assert.equal(blocks[0].e.end, undefined);
});

test("dates use wall time across both daylight-saving transitions", () => {
  for (const day of [new Date(2026, 2, 8), new Date(2026, 10, 1)]) {
    const allDay = event(day.getTime(), undefined, true);
    assert.equal(endOf(allDay), addDays(day, 1).getTime());
    assert.equal(slotTime(day, .5).getHours(), 12);
    assert.equal(slotTime(day, 1).getHours(), 23);
    assert.equal(slotTime(day, 1).getMinutes(), 30);
    const meeting = event(slotTime(day, .5).getTime(), slotTime(day, 13 / 24).getTime());
    assert.equal(timedBlocks([meeting], day)[0].start, 720);
  }
});
