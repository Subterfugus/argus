import { test } from "node:test";
import assert from "node:assert/strict";
import { expandRrule, isDue, occurrences, parseDurationIcs, parseIcs, parseIcsDate, parseLine, resolveZone, unescapeText, unfold, wallToEpoch } from "../src/calendar/ics.ts";
import { CalendarService, defaultFeedName, normalizeFeedUrl, type Fetcher } from "../src/calendar/feeds.ts";
import { Db } from "../src/db.ts";
import { createLogger } from "../src/util/log.ts";

const U = (s: string) => Date.parse(s);

test("unfolding, parameters with quotes, escapes", () => {
  assert.deepEqual(unfold("SUMMARY:Long\r\n  title\r\nX:1\r\n"), ["SUMMARY:Long title", "X:1"]);
  assert.deepEqual(parseLine('DTSTART;TZID="America/New_York";VALUE=DATE-TIME:20261118T090000'), { name: "DTSTART", params: { TZID: "America/New_York", VALUE: "DATE-TIME" }, value: "20261118T090000" });
  assert.deepEqual(parseLine("ATTENDEE;CN=\"Doe: J\":mailto:j@x.org")?.value, "mailto:j@x.org");
  assert.equal(unescapeText("a\\, b\\; c\\nd\\\\e"), "a, b; c\nd\\e");
});

test("dates: UTC, TZID wall time, floating, all-day; zones", () => {
  const utc = parseIcsDate("20261118T150000Z")!;
  assert.equal(wallToEpoch(utc.y, utc.m, utc.d, utc.hh, utc.mm, utc.ss, utc.zone), U("2026-11-18T15:00:00Z"));
  assert.equal(wallToEpoch(2026, 11, 18, 9, 0, 0, "America/New_York"), U("2026-11-18T14:00:00Z"), "EST is UTC-5");
  assert.equal(wallToEpoch(2026, 7, 1, 9, 0, 0, "America/New_York"), U("2026-07-01T13:00:00Z"), "EDT is UTC-4");
  assert.equal(wallToEpoch(2026, 7, 1, 9, 0, 0, "Europe/London"), U("2026-07-01T08:00:00Z"));
  // Spring-forward gap (02:30 doesn't exist on 2026-03-08 in New York) → after the gap.
  assert.equal(wallToEpoch(2026, 3, 8, 2, 30, 0, "America/New_York"), U("2026-03-08T07:30:00Z"));
  const allDay = parseIcsDate("20261118", { VALUE: "DATE" })!;
  assert.equal(allDay.allDay, true);
  assert.equal(resolveZone("Eastern Standard Time"), "America/New_York");
  assert.equal(resolveZone("/mozilla.org/20070129_1/Europe/Berlin"), "Europe/Berlin");
  assert.equal(resolveZone("Made Up Zone"), "floating");
  assert.equal(parseDurationIcs("PT1H30M"), 90 * 60_000);
  assert.equal(parseDurationIcs("P1W"), 7 * 86400_000);
});

test("RRULE expansion: weekly BYDAY with COUNT, keeps wall time across DST", () => {
  const start = parseIcsDate("20261026T090000", { TZID: "America/New_York" })!;
  const all = expandRrule(start, "FREQ=WEEKLY;BYDAY=MO,WE;COUNT=6", 0, U("2027-01-01T00:00:00Z"));
  assert.equal(all.length, 6);
  // 26 Oct (EDT, 13:00Z) … after 1 Nov DST ends → 14:00Z
  assert.equal(all[0], U("2026-10-26T13:00:00Z"));
  assert.equal(all[1], U("2026-10-28T13:00:00Z"));
  assert.equal(all[2], U("2026-11-02T14:00:00Z"));
  // Window only: COUNT still counts the earlier ones.
  const win = expandRrule(start, "FREQ=WEEKLY;BYDAY=MO,WE;COUNT=6", U("2026-11-03T00:00:00Z"), U("2027-01-01T00:00:00Z"));
  assert.equal(win.length, 3);
});

test("RRULE: DAILY INTERVAL UNTIL, MONTHLY BYDAY ordinal and BYMONTHDAY, YEARLY", () => {
  const s = parseIcsDate("20261101T080000Z")!;
  const d = expandRrule(s, "FREQ=DAILY;INTERVAL=2;UNTIL=20261107T080000Z", 0, U("2027-01-01T00:00:00Z"));
  assert.deepEqual(d.map((t) => new Date(t).toISOString().slice(0, 10)), ["2026-11-01", "2026-11-03", "2026-11-05", "2026-11-07"]);
  const m = expandRrule(parseIcsDate("20260914T170000Z")!, "FREQ=MONTHLY;BYDAY=2MO", 0, U("2026-12-31T00:00:00Z"));
  assert.deepEqual(m.map((t) => new Date(t).toISOString().slice(0, 10)), ["2026-09-14", "2026-10-12", "2026-11-09", "2026-12-14"]);
  const last = expandRrule(parseIcsDate("20260930T170000Z")!, "FREQ=MONTHLY;BYDAY=-1FR", 0, U("2026-12-31T00:00:00Z"));
  assert.deepEqual(last.map((t) => new Date(t).toISOString().slice(0, 10)), ["2026-10-30", "2026-11-27", "2026-12-25"]);
  const md = expandRrule(parseIcsDate("20260131T120000Z")!, "FREQ=MONTHLY;COUNT=3", 0, U("2027-12-31T00:00:00Z"));
  assert.deepEqual(md.map((t) => new Date(t).toISOString().slice(0, 10)), ["2026-01-31", "2026-03-31", "2026-05-31"], "months without the 31st are skipped");
  const y = expandRrule(parseIcsDate("20200229", { VALUE: "DATE" })!, "FREQ=YEARLY", 0, new Date(2029, 0, 1).getTime());
  assert.equal(y.length, 3, "Feb 29 only in leap years (2020, 2024, 2028)");
});

const FEED = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "BEGIN:VTIMEZONE",
  "TZID:America/New_York",
  "END:VTIMEZONE",
  "BEGIN:VEVENT",
  "UID:class-1",
  "SUMMARY:Biology\\, lecture",
  "LOCATION:Hall B",
  "DTSTART;TZID=America/New_York:20261116T090000",
  "DTEND;TZID=America/New_York:20261116T101500",
  "RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR",
  "EXDATE;TZID=America/New_York:20261120T090000",
  "BEGIN:VALARM",
  "TRIGGER:-PT15M",
  "SUMMARY:alarm text must not leak",
  "END:VALARM",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:class-1",
  "RECURRENCE-ID;TZID=America/New_York:20261118T090000",
  "SUMMARY:Biology (moved)",
  "DTSTART;TZID=America/New_York:20261118T130000",
  "DTEND;TZID=America/New_York:20261118T141500",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:event-assignment-4242",
  "SUMMARY:Essay 2",
  "DTSTART;VALUE=DATE:20261119",
  "DTEND;VALUE=DATE:20261120",
  "URL:https://school.instructure.com/courses/1/assignments/4242",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:cancelled-1",
  "SUMMARY:Cancelled thing",
  "STATUS:CANCELLED",
  "DTSTART:20261118T200000Z",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:dur-1",
  "SUMMARY:Gym",
  "DTSTART:20261121T150000Z",
  "DURATION:PT1H",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

test("occurrences: overrides, EXDATE, VALARM ignored, cancelled skipped, Canvas due flag", () => {
  const evs = parseIcs(FEED);
  assert.equal(evs.length, 5);
  assert.equal(evs[0].summary, "Biology, lecture");
  const occ = occurrences(evs, U("2026-11-16T00:00:00Z"), U("2026-11-23T00:00:00Z"));
  const titles = occ.map((o) => `${o.title}@${new Date(o.start).toISOString().slice(0, 16)}`);
  assert.ok(titles.includes("Biology, lecture@2026-11-16T14:00"));
  assert.ok(titles.includes("Biology (moved)@2026-11-18T18:00"));
  assert.ok(!titles.includes("Biology, lecture@2026-11-18T14:00"), "overridden instance replaced");
  assert.ok(!titles.some((t) => t.startsWith("Biology, lecture@2026-11-20")), "EXDATE removed");
  assert.ok(!titles.some((t) => t.startsWith("Cancelled")));
  assert.ok(!titles.some((t) => /alarm/.test(t)));
  const essay = occ.find((o) => o.title === "Essay 2")!;
  assert.equal(essay.due, true);
  assert.equal(essay.allDay, true);
  assert.equal(occ.find((o) => o.title === "Gym")!.end, U("2026-11-21T16:00:00Z"));
  assert.ok(isDue({ uid: "x", url: "https://c.instructure.com/courses/2/assignments/9" }));
  assert.ok(!isDue({ uid: "lecture-1" }));
});

test("feed URLs: webcal → https, friendly errors, default names", () => {
  assert.equal(normalizeFeedUrl("webcal://p01-calendars.icloud.com/x.ics").toString(), "https://p01-calendars.icloud.com/x.ics");
  assert.throws(() => normalizeFeedUrl(""), /Paste/);
  assert.throws(() => normalizeFeedUrl("ftp://x/y.ics"), /https/);
  assert.equal(defaultFeedName("school.instructure.com"), "School (Canvas)");
  assert.equal(defaultFeedName("calendar.google.com"), "Google Calendar");
  assert.equal(defaultFeedName("outlook.office365.com"), "Outlook");
});

test("CalendarService: validates before saving, never exposes the URL, refresh keeps the last good copy", async () => {
  const db = new Db(":memory:");
  let body = FEED;
  let status = 200;
  const fetcher: Fetcher = async () => ({ status, text: body });
  const lines: string[] = [];
  const log = createLogger("cal");
  const spy = new Proxy(log, { get: (t, k) => (k === "info" || k === "warn" ? (msg: string, f?: unknown) => lines.push(`${msg} ${JSON.stringify(f)}`) : (t as never)[k]) });
  const svc = new CalendarService(db, spy, fetcher);
  const secret = "https://calendar.google.com/calendar/ical/me%40gmail.com/private-abc123secret/basic.ics";
  const feed = await svc.addFeed(secret);
  assert.equal(feed.name, "Google Calendar");
  assert.equal(feed.host, "calendar.google.com");
  assert.equal(feed.ok, true);
  assert.equal(JSON.stringify(svc.feeds()).includes("secret"), false);
  await assert.rejects(svc.addFeed(secret), /already added/);
  body = "<!doctype html><html>login</html>";
  await assert.rejects(svc.addFeed("https://example.com/cal"), /web page, not a calendar/);
  status = 404;
  await assert.rejects(svc.addFeed("https://example.com/other.ics"), /doesn't exist any more/);
  // A failing refresh keeps serving the cached events.
  await svc.refresh(feed.id);
  const f2 = svc.feeds()[0];
  assert.equal(f2.ok, false);
  assert.match(f2.lastError!, /doesn't exist/);
  const ev = await svc.events(U("2026-11-16T00:00:00Z"), U("2026-11-23T00:00:00Z"));
  assert.ok(ev.some((e) => e.title === "Essay 2" && e.due));
  assert.ok(ev.every((e) => e.feedId === feed.id && e.id.length === 16));
  assert.ok(lines.length > 0 && lines.every((l) => !l.includes("secret") && !l.includes("private-abc")), "URL never logged");
  assert.ok(svc.removeFeed(feed.id));
  assert.deepEqual(svc.feeds(), []);
  svc.dispose();
  db.close();
});
