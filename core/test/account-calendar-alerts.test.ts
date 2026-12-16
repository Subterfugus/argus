/**
 * Google / Outlook calendars (CalendarService.addSource, feedId `acct:`) get alerts from each event's own reminders,
 * the same calendar linked twice (an iCal link and the account) shows and rings once, a feed that is an account's
 * calendar again is offered for removal once, and the linked-calendar cap holds across feeds.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { CalendarEvent } from "@jarvis/protocol";
import { CalendarAlerts } from "../src/calendar/alerts.ts";
import { CalendarService, MAX_FEED_EVENTS, type DuplicateFeed } from "../src/calendar/feeds.ts";
import { wallToEpoch } from "../src/calendar/ics.ts";
import { Db } from "../src/db.ts";
import { AccountCalendars } from "../src/mail/calendars.ts";
import type { AcctEvent, CalProvider } from "../src/mail/types.ts";
import { createLogger } from "../src/util/log.ts";

const Z = "America/New_York";
const ny = (d: number, hh = 0, mm = 0) => wallToEpoch(2026, 11, d, hh, mm, 0, Z);
const cal = (...lines: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", ...lines, "END:VCALENDAR"].join("\r\n");
const ics = (uid: string, title: string, start: string, end: string) => ["BEGIN:VEVENT", `UID:${uid}`, `SUMMARY:${title}`, `DTSTART;TZID=America/New_York:${start}`, `DTEND;TZID=America/New_York:${end}`, "END:VEVENT"];

function acctEvent(id: string, title: string, start: number, end: number, extra: Partial<AcctEvent> = {}): AcctEvent {
  return { id, calendarId: "primary", calendarName: "sam@example.com", title, start, end, allDay: false, isOrganizer: true, attendees: 0, cancelled: false, updated: 0, online: false, ...extra };
}

function accounts(list: AcctEvent[], addedAt = 0) {
  const provider = { events: async () => list } as unknown as CalProvider;
  return new AccountCalendars(() => [{ id: "g_1", email: "sam@example.com", provider: "google" as const, cal: provider, addedAt }], () => ny(23, 12));
}

test("account calendars ring with each event's own reminders; none when turned off; 15 min when the provider didn't say", async () => {
  const clock = { now: ny(23, 12) };
  const db = new Db(":memory:");
  const svc = new CalendarService(db, createLogger("t"), async () => ({ status: 404, text: "" }), { zone: () => Z, clock: () => clock.now });
  const acct = accounts([
    acctEvent("a1", "Standup", ny(24, 9), ny(24, 9, 15), { reminders: [10] }),
    acctEvent("a2", "Lunch", ny(24, 12), ny(24, 13), { reminders: [] }),
    acctEvent("a3", "Review", ny(24, 15), ny(24, 16)),
    acctEvent("a4", "Holiday", ny(25), ny(26), { allDay: true }),
    acctEvent("a5", "Cancelled one", ny(24, 17), ny(24, 18), { cancelled: true, reminders: [10] }),
    acctEvent("a6", "Declined one", ny(24, 18), ny(24, 19), { myResponse: "declined", reminders: [10] }),
  ]);
  svc.addSource(acct);
  let changed = 0;
  svc.onChange = () => changed++;
  await acct.sync();
  assert.ok(changed >= 1, "a sync tells the calendar (alerts re-arm)");
  const alerts = new CalendarAlerts(db, svc.jarvis, createLogger("t"), () => clock.now);
  try {
    const p = alerts.pending();
    assert.deepEqual(p.map((a) => [a.title, a.dueAt]), [["Standup", ny(24, 8, 50)], ["Review", ny(24, 14, 45)]]);
    const events = await svc.events(ny(24), ny(25));
    assert.ok(events.some((e) => e.id === p[0].eventId), "the alert's eventId is the merged calendar's id");
  } finally {
    alerts.dispose();
    svc.dispose();
    db.close();
  }
});

test("the same calendar as an iCal link and an account: each event once (the account's copy), one alert, and one offer to remove the link", async () => {
  const clock = { now: ny(23, 12) };
  const db = new Db(":memory:");
  const feed = cal(...ics("x1", "Standup", "20261124T090000", "20261124T091500"), ...ics("x2", "Review", "20261124T150000", "20261124T160000"), ...ics("x3", "Gym", "20261125T070000", "20261125T080000"), ...ics("x4", "Only on the link", "20261126T100000", "20261126T110000"));
  const svc = new CalendarService(db, createLogger("t"), async () => ({ status: 200, text: feed }), { zone: () => Z, clock: () => clock.now });
  await svc.addFeed("https://calendar.google.com/x/basic.ics", "Google Calendar");
  const acct = accounts([acctEvent("a1", "Standup", ny(24, 9), ny(24, 9, 15)), acctEvent("a2", "review ", ny(24, 15), ny(24, 16)), acctEvent("a3", "Gym", ny(25, 7), ny(25, 8))]);
  svc.addSource(acct);
  await acct.sync();
  const told: DuplicateFeed[] = [];
  svc.onDuplicateFeed = (d) => told.push(d);
  const alerts = new CalendarAlerts(db, svc.jarvis, createLogger("t"), () => clock.now);
  try {
    const events = await svc.events(ny(24), ny(27));
    assert.deepEqual(
      events.map((e) => [e.title, e.feedId.startsWith("acct:") ? "acct" : "ics"]),
      [["Standup", "acct"], ["review ", "acct"], ["Gym", "acct"], ["Only on the link", "ics"]],
    );
    // Alerts: once per event, the account's.
    const p = alerts.pending().filter((a) => a.dueAt < ny(25));
    assert.deepEqual(p.map((a) => a.title), ["Standup", "review "]);
    // Offered once, remembered across checks.
    assert.equal((await svc.checkDuplicateFeeds()).length, 1);
    assert.equal(told.length, 1);
    assert.equal(told[0].feedName, "Google Calendar");
    assert.match(told[0].calendarName, /Google \(sam@example\.com\)/);
    assert.equal(told[0].matched, 3);
    assert.equal((await svc.checkDuplicateFeeds()).length, 0);
    assert.equal(told.length, 1);
  } finally {
    alerts.dispose();
    svc.dispose();
    db.close();
  }
});

test("a different calendar that shares one event isn't called a duplicate", async () => {
  const db = new Db(":memory:");
  const feed = cal(...ics("x1", "Standup", "20261124T090000", "20261124T091500"), ...ics("x2", "Class", "20261124T100000", "20261124T110000"), ...ics("x3", "Class 2", "20261125T100000", "20261125T110000"));
  const svc = new CalendarService(db, createLogger("t"), async () => ({ status: 200, text: feed }), { zone: () => Z, clock: () => ny(23, 12) });
  await svc.addFeed("https://school.example/c.ics", "School");
  const acct = accounts([acctEvent("a1", "Standup", ny(24, 9), ny(24, 9, 15))]);
  svc.addSource(acct);
  await acct.sync();
  try {
    assert.deepEqual(await svc.duplicateFeeds(), []);
  } finally {
    svc.dispose();
    db.close();
  }
});

test("the linked-calendar cap counts all feeds together", async () => {
  const db = new Db(":memory:");
  const many = (p: string) => cal(...Array.from({ length: 1500 }, (_, i) => ics(`${p}${i}`, `${p} ${i}`, `20261124T${String(8 + Math.floor(i / 200)).padStart(2, "0")}${String(i % 60).padStart(2, "0")}00`, `20261124T${String(8 + Math.floor(i / 200)).padStart(2, "0")}${String(i % 60).padStart(2, "0")}30`)).flat());
  const feeds: Record<string, string> = { "https://a.example/a.ics": many("A"), "https://b.example/b.ics": many("B") };
  const svc = new CalendarService(db, createLogger("t"), async (url) => ({ status: 200, text: feeds[url] }), { zone: () => Z, clock: () => ny(23, 12) });
  await svc.addFeed("https://a.example/a.ics", "A");
  await svc.addFeed("https://b.example/b.ics", "B");
  try {
    const ev: CalendarEvent[] = await svc.feedEvents(ny(24), ny(25));
    assert.equal(ev.length, MAX_FEED_EVENTS);
  } finally {
    svc.dispose();
    db.close();
  }
});
