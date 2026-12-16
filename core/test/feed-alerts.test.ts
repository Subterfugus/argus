/**
 * Alerts before linked calendars' events: a feed's own alarms (VALARM) when it carries them, else the default a
 * new Argus event gets (15 minutes before timed events); none for all-day events or assignments' due times.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { CalendarAlert } from "@jarvis/protocol";
import { CalendarAlerts } from "../src/calendar/alerts.ts";
import { CalendarService } from "../src/calendar/feeds.ts";
import { wallToEpoch } from "../src/calendar/ics.ts";
import { Db } from "../src/db.ts";
import { createLogger } from "../src/util/log.ts";

const Z = "America/New_York";
const ny = (d: number, hh = 0, mm = 0) => wallToEpoch(2026, 11, d, hh, mm, 0, Z);
const cal = (...lines: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", ...lines, "END:VCALENDAR"].join("\r\n");
const ev = (uid: string, title: string, start: string, end: string, ...extra: string[]) => ["BEGIN:VEVENT", `UID:${uid}`, `SUMMARY:${title}`, `DTSTART;TZID=America/New_York:${start}`, `DTEND;TZID=America/New_York:${end}`, ...extra, "END:VEVENT"];
const alarm = (trigger: string) => ["BEGIN:VALARM", "ACTION:DISPLAY", `TRIGGER:${trigger}`, "END:VALARM"];

const GOOGLE = cal(
  ...ev("g1", "Dentist", "20261124T150000", "20261124T160000", "LOCATION:Main St", ...alarm("-P0DT0H30M0S")),
  ...ev("g2", "No reminder", "20261124T170000", "20261124T180000"),
);
const CANVAS = cal(
  ...ev("c1", "Lecture", "20261124T100000", "20261124T110000"),
  "BEGIN:VEVENT",
  "UID:event-assignment-9",
  "SUMMARY:Essay due",
  "DTSTART;TZID=America/New_York:20261124T235900",
  "DTEND;TZID=America/New_York:20261124T235900",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:c3",
  "SUMMARY:Reading week",
  "DTSTART;VALUE=DATE:20261125",
  "DTEND;VALUE=DATE:20261126",
  "END:VEVENT",
);

test("linked calendars' events get alerts: the feed's own alarms, else 15 minutes before timed events", async () => {
  const clock = { now: ny(23, 12) };
  const db = new Db(":memory:");
  const feeds: Record<string, string> = { "https://g.example/a.ics": GOOGLE, "https://c.example/b.ics": CANVAS };
  const svc = new CalendarService(db, createLogger("t"), async (url) => ({ status: 200, text: feeds[url] }), { zone: () => Z, clock: () => clock.now });
  await svc.addFeed("https://g.example/a.ics", "Google");
  await svc.addFeed("https://c.example/b.ics", "School");
  const alerts = new CalendarAlerts(db, svc.jarvis, createLogger("t"), () => clock.now);
  const fired: [CalendarAlert, boolean][] = [];
  alerts.onFire = (a, late) => fired.push([a, late]);
  try {
    const p = alerts.pending();
    // Google carries alarms: Dentist's 30 min only, and "No reminder" none. Canvas has none: the lecture gets 15
    // minutes; the essay's due time and the all-day week get nothing.
    assert.deepEqual(p.map((a) => [a.title, a.dueAt]), [["Lecture", ny(24, 9, 45)], ["Dentist", ny(24, 14, 30)]]);
    assert.equal(p[1].body, "In 30 min · 15:00–16:00 · Main St");
    assert.match(p[0].key, /^cal:feed:cal_[^:]+:[0-9a-f]{16}:15~\d+$/);
    const events = await svc.events(ny(24), ny(25));
    assert.ok(events.some((e) => e.id === p[1].eventId), "eventId is the event calendar.events lists");
    // It fires once, at its time.
    clock.now = ny(24, 9, 45);
    alerts.check();
    alerts.check();
    assert.deepEqual(fired.map(([a, late]) => [a.title, late]), [["Lecture", false]]);
    // A phone showed Dentist's while the PC slept: used up here.
    assert.deepEqual(alerts.delivered([p[1].key]), [p[1].key]);
    clock.now = ny(24, 14, 31);
    alerts.check();
    assert.equal(fired.length, 1);
  } finally {
    alerts.dispose();
    db.close();
  }
});
