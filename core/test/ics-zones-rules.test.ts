/**
 * Calendar feeds as Outlook, Google and Exchange really write them: Outlook display-name time zones, a feed's own
 * VTIMEZONE blocks, BYSETPOS ("2nd Tuesday"), UNTIL without a zone, date-only EXDATEs, all-day events across DST,
 * and VALARM triggers.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { expandRrule, occurrences, parseIcs, parseIcsDate, resolveZone } from "../src/calendar/ics.ts";

const U = (s: string) => Date.parse(s);
const cal = (...lines: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", ...lines, "END:VCALENDAR"].join("\r\n");

test("Outlook display-name zones aren't read as UTC; a bare (UTC±hh:mm) label is the last resort", () => {
  assert.equal(resolveZone("(UTC-05:00) Eastern Time (US & Canada)"), "America/New_York");
  assert.equal(resolveZone("(UTC-08:00) Pacific Time (US & Canada)"), "America/Los_Angeles");
  assert.equal(resolveZone("(UTC+01:00) Amsterdam, Berlin, Bern, Rome, Stockholm, Vienna"), "Europe/Berlin");
  assert.equal(resolveZone("(UTC+00:00) Dublin, Edinburgh, Lisbon, London"), "Europe/London");
  assert.equal(resolveZone("(UTC) Coordinated Universal Time"), "UTC");
  assert.equal(resolveZone("(UTC+10:00) Canberra, Melbourne, Sydney"), "Australia/Sydney");
  // Never a loose "UTC" match for an unknown label: its offset is used instead.
  assert.equal(resolveZone("(UTC-03:00) Somewhere New"), "Etc/GMT+3");
  const ist = resolveZone("(UTC+05:30) Unknown City");
  const d = parseIcsDate("20261118T100000", { TZID: "(UTC+05:30) Unknown City" })!;
  assert.notEqual(ist, "UTC");
  assert.equal(occurrences(parseIcs(cal("BEGIN:VEVENT", "UID:a", "SUMMARY:x", `DTSTART;TZID="(UTC+05:30) Unknown City":20261118T100000`, "END:VEVENT")), 0, U("2030-01-01"))[0].start, U("2026-11-18T04:30:00Z"));
  assert.equal(d.hh, 10);
  // Windows names still work, and "Eastern Standard Time" isn't confused with UTC.
  assert.equal(resolveZone("Eastern Standard Time"), "America/New_York");
  assert.equal(resolveZone("Mountain Standard Time (Mexico)"), "America/Mazatlan");
});

test("an Outlook event at 10:00 Eastern shows at 10:00 Eastern, not 05:00", () => {
  const ics = cal(
    "BEGIN:VTIMEZONE",
    "TZID:(UTC-05:00) Eastern Time (US & Canada)",
    "BEGIN:STANDARD",
    "DTSTART:16010101T020000",
    "TZOFFSETFROM:-0400",
    "TZOFFSETTO:-0500",
    "RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=1SU;BYMONTH=11",
    "END:STANDARD",
    "BEGIN:DAYLIGHT",
    "DTSTART:16010101T020000",
    "TZOFFSETFROM:-0500",
    "TZOFFSETTO:-0400",
    "RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=2SU;BYMONTH=3",
    "END:DAYLIGHT",
    "END:VTIMEZONE",
    "BEGIN:VEVENT",
    "UID:o1",
    "SUMMARY:Standup",
    'DTSTART;TZID="(UTC-05:00) Eastern Time (US & Canada)":20261124T100000',
    'DTEND;TZID="(UTC-05:00) Eastern Time (US & Canada)":20261124T103000',
    "END:VEVENT",
  );
  const [o] = occurrences(parseIcs(ics), U("2026-11-24T00:00:00Z"), U("2026-11-25T00:00:00Z"));
  assert.equal(o.start, U("2026-11-24T15:00:00Z"));
  assert.equal(o.end, U("2026-11-24T15:30:00Z"));
});

test("a feed's own VTIMEZONE is used for names Argus doesn't know (\"Customized Time Zone\"), DST included", () => {
  // A made-up zone at UTC+3 / +4 in summer (last Sunday of March to last Sunday of October), so it can't be the PC's.
  const ics = cal(
    "BEGIN:VTIMEZONE",
    "TZID:Customized Time Zone",
    "BEGIN:STANDARD",
    "DTSTART:16010101T030000",
    "TZOFFSETFROM:+0400",
    "TZOFFSETTO:+0300",
    "RRULE:FREQ=YEARLY;BYDAY=-1SU;BYMONTH=10",
    "END:STANDARD",
    "BEGIN:DAYLIGHT",
    "DTSTART:16010101T020000",
    "TZOFFSETFROM:+0300",
    "TZOFFSETTO:+0400",
    "RRULE:FREQ=YEARLY;BYDAY=-1SU;BYMONTH=3",
    "END:DAYLIGHT",
    "END:VTIMEZONE",
    "BEGIN:VEVENT",
    "UID:c1",
    "SUMMARY:Weekly",
    'DTSTART;TZID="Customized Time Zone":20261019T090000',
    'DTEND;TZID="Customized Time Zone":20261019T100000',
    "RRULE:FREQ=WEEKLY;COUNT=3",
    "EXDATE;TZID=\"Customized Time Zone\":20261026T090000",
    "END:VEVENT",
  );
  const occ = occurrences(parseIcs(ics), U("2026-10-01T00:00:00Z"), U("2026-12-01T00:00:00Z"));
  // 19 Oct: summer (+4) → 05:00Z. 26 Oct excluded. 2 Nov: winter (+3) → 06:00Z.
  assert.deepEqual(
    occ.map((o) => new Date(o.start).toISOString()),
    ["2026-10-19T05:00:00.000Z", "2026-11-02T06:00:00.000Z"],
  );
});

test("BYSETPOS: \"2nd Tuesday\" and \"last weekday of the month\" aren't every Tuesday / every weekday", () => {
  const start = parseIcsDate("20261110T090000", { TZID: "America/New_York" })!;
  const second = expandRrule(start, "FREQ=MONTHLY;BYDAY=TU;BYSETPOS=2", 0, U("2027-02-01T00:00:00Z"));
  assert.deepEqual(second.map((t) => new Date(t).toISOString().slice(0, 10)), ["2026-11-10", "2026-12-08", "2027-01-12"]);
  const lastWd = expandRrule(parseIcsDate("20261130T090000", { TZID: "America/New_York" })!, "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;COUNT=3", 0, U("2028-01-01T00:00:00Z"));
  assert.deepEqual(lastWd.map((t) => new Date(t).toISOString().slice(0, 10)), ["2026-11-30", "2026-12-31", "2027-01-29"]);
  // Yearly with BYSETPOS over the months it names: the first Sunday of March or November, whichever is first, each year.
  const y = expandRrule(parseIcsDate("20260301T090000", { TZID: "UTC" })!, "FREQ=YEARLY;BYMONTH=3,11;BYDAY=SU;BYSETPOS=1;COUNT=2", 0, U("2030-01-01T00:00:00Z"));
  assert.deepEqual(y.map((t) => new Date(t).toISOString().slice(0, 10)), ["2026-03-01", "2027-03-07"]);
});

test("BYMONTHDAY=-1 is the last day; UNTIL without Z is the event's own zone, not the PC's", () => {
  const start = parseIcsDate("20261130T090000", { TZID: "Asia/Tokyo" })!;
  const last = expandRrule(start, "FREQ=MONTHLY;BYMONTHDAY=-1;COUNT=3", 0, U("2028-01-01T00:00:00Z"));
  assert.deepEqual(last.map((t) => new Date(t + 9 * 3600_000).toISOString().slice(0, 10)), ["2026-11-30", "2026-12-31", "2027-01-31"]);
  // UNTIL 09:00 Los Angeles on 2 Dec (a floating UNTIL some feeds write): the 2 Dec run is included, though
  // 09:00 in this PC's zone (New York) is earlier.
  const daily = expandRrule(parseIcsDate("20261130T090000", { TZID: "America/Los_Angeles" })!, "FREQ=DAILY;UNTIL=20261202T090000", 0, U("2028-01-01T00:00:00Z"));
  assert.equal(daily.length, 3);
});

test("a date-only EXDATE removes that day's run of a timed series; RECURRENCE-ID moves one run", () => {
  const ics = cal(
    "BEGIN:VEVENT",
    "UID:s1",
    "SUMMARY:Class",
    "DTSTART;TZID=America/New_York:20261116T090000",
    "DTEND;TZID=America/New_York:20261116T100000",
    "RRULE:FREQ=DAILY;COUNT=4",
    "EXDATE;VALUE=DATE:20261117",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:s1",
    "SUMMARY:Class (moved)",
    "RECURRENCE-ID:20261118T140000Z",
    "DTSTART;TZID=America/New_York:20261118T110000",
    "DTEND;TZID=America/New_York:20261118T120000",
    "END:VEVENT",
  );
  const occ = occurrences(parseIcs(ics), U("2026-11-15T00:00:00Z"), U("2026-11-25T00:00:00Z"));
  assert.deepEqual(
    occ.map((o) => `${new Date(o.start).toISOString().slice(5, 16)} ${o.title}`),
    ["11-16T14:00 Class", "11-18T16:00 Class (moved)", "11-19T14:00 Class"],
  );
});

test("a weekly all-day event stays one day long on the day the clocks change", () => {
  // 2026-11-01 is the end of DST in New York (a 25-hour day); the series starts the week before (24 h).
  const ics = cal("BEGIN:VEVENT", "UID:ad", "SUMMARY:Bins", "DTSTART;VALUE=DATE:20261025", "DTEND;VALUE=DATE:20261026", "RRULE:FREQ=WEEKLY;COUNT=3", "END:VEVENT");
  const ev = parseIcs(ics);
  const nov1 = new Date(2026, 10, 1).getTime();
  const nov2 = new Date(2026, 10, 2).getTime();
  const occ = occurrences(ev, nov1, nov1 + 25 * 3600_000);
  assert.equal(occ.length, 1);
  assert.equal(occ[0].end, nov2, "ends at the next midnight, not an hour early");
  // And it isn't still showing on 2 Nov.
  assert.equal(occurrences(ev, nov2, nov2 + 3600_000).length, 0);
});

test("VALARM triggers before the start are kept on the event (minutes before)", () => {
  const ics = cal(
    "BEGIN:VEVENT",
    "UID:v1",
    "SUMMARY:Dentist",
    "DTSTART:20261124T150000Z",
    "BEGIN:VALARM",
    "ACTION:DISPLAY",
    "DESCRIPTION:This is an event reminder",
    "TRIGGER:-P0DT0H30M0S",
    "END:VALARM",
    "BEGIN:VALARM",
    "TRIGGER;RELATED=START:-PT10M",
    "END:VALARM",
    "END:VEVENT",
  );
  assert.deepEqual(parseIcs(ics)[0].alarms, [10, 30]);
});
