/**
 * Everything Argus sets to go off is on the calendar (alarms/calendar.ts), past and to come, and rings once,
 * through its own path: PC reminders/timers/routines through TimerService, phone alarms and timers only in the
 * phone's clock app (alarms/phone.ts). Fake clock throughout; phones are stand-ins.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { CalendarEvent } from "@jarvis/protocol";
import { AlarmCalendar, alarmTitle } from "../src/alarms/calendar.ts";
import { alarmLabel, cleanReport, nextClock, onlyOpened, PHONE_ALARM_TOOL, PhoneAlarms, ringDay } from "../src/alarms/phone.ts";
import { CalendarAlerts } from "../src/calendar/alerts.ts";
import { CalendarService } from "../src/calendar/feeds.ts";
import { calendarTool } from "../src/calendar/tool.ts";
import { Db } from "../src/db.ts";
import { classifyPhone } from "../src/notices/phone.ts";
import { cpuToolSet, gpuToolSet } from "../src/providers/budget.ts";
import { listAll, matchPhoneTargets, targetClock, TimerService, timerTools } from "../src/timers.ts";
import type { ToolDef, ToolResult } from "../src/tools/types.ts";
import { createLogger } from "../src/util/log.ts";

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const log = createLogger("t");

/** 08:00 tomorrow, local time: far enough from midnight that day maths stays on one day. */
function base(): number {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 8, 0, 0, 0).getTime();
}

interface Phone {
  deviceId: string;
  deviceName: string;
  kind: string;
  tools: { name: string }[];
}

function setup(o: { phoneTools?: string[]; online?: boolean } = {}) {
  const db = new Db(":memory:");
  let now = base();
  const clock = () => now;
  const fired: string[] = [];
  const timers = new TimerService(db, log, (t) => fired.push(t.id), clock);
  const phone: Phone = { deviceId: "ph1", deviceName: "Test Phone", kind: "phone", tools: (o.phoneTools ?? ["phone_set_alarm", "phone_set_timer", PHONE_ALARM_TOOL]).map((name) => ({ name })) };
  let online = o.online ?? true;
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  let answer = { ok: true, result: "Alarm set for 7:00 AM." };
  let cancelAnswer = { ok: true, result: "Asked the clock app to turn off the alarm." };
  const invoke = async (_d: string, name: string, args: Record<string, unknown>) => {
    calls.push({ name, args });
    return name === PHONE_ALARM_TOOL ? cancelAnswer : answer;
  };
  const phones = new PhoneAlarms({ db, log, clock, phones: () => (online ? [phone] : []), invoke });
  const cal = new CalendarService(db, log, undefined, { clock });
  cal.setAlarmSource(new AlarmCalendar({ timers, phones, clock }));
  return {
    db,
    timers,
    phones,
    cal,
    fired,
    calls,
    wrapped: phones.wrapInvoke(invoke),
    get now() {
      return now;
    },
    set now(v: number) {
      now = v;
    },
    setOnline: (v: boolean) => (online = v),
    setAnswer: (a: { ok: boolean; result: string }) => (answer = a),
    setCancelAnswer: (a: { ok: boolean; result: string }) => (cancelAnswer = a),
    dispose: () => {
      timers.dispose();
      db.close();
    },
  };
}

const ctx = { conversationId: "c", signal: AbortSignal.timeout(10_000) } as never;
const text = (r: ToolResult | string) => (typeof r === "string" ? r : r.text);
const tool = (tools: ToolDef[], name: string) => tools.find((t) => t.name === name)!;
const alarmsOf = (ev: CalendarEvent[]) => ev.filter((e) => e.alarm);

test("PC reminders, timers and routines are on the calendar, without alerts, and only when asked for", async () => {
  const s = setup();
  try {
    const r = s.timers.create("reminder", "Call Mum", s.now + 2 * HOUR);
    const tm = s.timers.create("timer", "Pasta", s.now + 10 * 60_000);
    s.timers.create("routine", "Morning briefing", s.now + DAY, { prompt: "Give me my briefing", repeat: { freq: "daily", time: "08:00" } });
    const ev = await s.cal.events(s.now - HOUR, s.now + 7 * DAY, { alarms: true });
    const reminder = ev.find((e) => e.alarm?.id === r.id)!;
    assert.equal(reminder.title, "Reminder: Call Mum");
    assert.equal(reminder.start, s.now + 2 * HOUR);
    assert.equal(reminder.end, reminder.start, "a point in time, not a block");
    assert.equal(reminder.feedId, "alarms");
    assert.equal(reminder.source, "feed");
    assert.equal(reminder.alerts, undefined, "no alert of its own");
    assert.deepEqual(reminder.alarm, { kind: "reminder", id: r.id, label: "Call Mum", state: "pending" });
    assert.equal(ev.find((e) => e.alarm?.id === tm.id)!.title, "Timer: Pasta");
    // A daily routine: a run on each day of the window (tomorrow+1 .. +6 = 6 runs from base + 1 day).
    const runs = ev.filter((e) => e.alarm?.kind === "routine");
    assert.equal(runs.length, 6);
    assert.equal(runs[0].alarm!.repeat, "every day at 08:00");
    // Readers that compute with events (free time, clashes, meetings, the briefing) never see them.
    assert.equal(alarmsOf(await s.cal.events(s.now - HOUR, s.now + 7 * DAY)).length, 0);
    // CalendarAlerts reads Argus's own events and the ICS feeds only: nothing to ring twice.
    const alerts = new CalendarAlerts(s.db, s.cal.jarvis, log, () => s.now);
    assert.deepEqual(alerts.pending(), []);
  } finally {
    s.dispose();
  }
});

test("history: what went off, was missed or cancelled stays on the calendar", async () => {
  const s = setup();
  try {
    const start = s.now;
    const once = s.timers.create("reminder", "Bins", start + HOUR);
    const daily = s.timers.create("reminder", "Pills", start + 2 * HOUR, { repeat: { freq: "daily", time: "10:00" } });
    const gone = s.timers.create("reminder", "Dentist call", start + 5 * HOUR);
    s.now = start + 30 * 60_000;
    assert.ok(s.timers.cancel(gone.id));
    // The PC "slept" past both: the minute sweep fires them (under 6 h late).
    s.now = start + 3 * HOUR;
    s.timers.sweep();
    assert.deepEqual(s.fired.sort(), [daily.id, once.id].sort());
    const ev = alarmsOf(await s.cal.events(start, start + 2 * DAY, { alarms: true }));
    const bins = ev.find((e) => e.alarm!.id === once.id)!;
    assert.equal(bins.alarm!.state, "fired");
    assert.equal(bins.start, start + HOUR);
    const pills = ev.filter((e) => e.alarm!.id === daily.id);
    assert.equal(pills[0].alarm!.state, "fired", "the run that went off");
    assert.equal(pills[0].start, start + 2 * HOUR);
    assert.equal(pills[1].alarm!.state, "pending", "the next one");
    assert.equal(pills[1].start, start + 2 * HOUR + DAY);
    const dentist = ev.find((e) => e.alarm!.id === gone.id)!;
    assert.equal(dentist.alarm!.state, "cancelled");
    assert.equal(dentist.title, "Reminder: Dentist call (cancelled)");
    // list_timers says what happened lately.
    const listed = listAll(s.timers, s.phones, s.now);
    assert.match(listed, /Recently:/);
    assert.match(listed, /Reminder "Bins" — went off today at/);
    assert.match(listed, /Reminder "Dentist call" — cancelled today at/);
  } finally {
    s.dispose();
  }
});

test("a long-missed one-off is history as missed; a place reminder shows when it went off", async () => {
  const s = setup();
  try {
    const start = s.now;
    const r = s.timers.create("reminder", "Stretch", start + HOUR);
    const place = s.timers.create("reminder", "Buy milk", 0, { place: { name: "Shop", lat: 1, lon: 1, radiusM: 150, on: "arrive", deviceId: "ph1" } });
    assert.equal(alarmsOf(await s.cal.events(start - DAY, start + DAY, { alarms: true })).filter((e) => e.alarm!.id === place.id).length, 0, "no time to put a pending place reminder at");
    s.now = start + 8 * HOUR;
    s.timers.sweep();
    s.timers.placeFired(place.id, s.now - 60_000);
    const ev = alarmsOf(await s.cal.events(start - DAY, start + DAY, { alarms: true }));
    assert.equal(ev.find((e) => e.alarm!.id === r.id)!.alarm!.state, "missed");
    const p = ev.find((e) => e.alarm!.id === place.id)!;
    assert.equal(p.start, s.now - 60_000);
    assert.equal(p.alarm!.trigger, "when you arrive at Shop");
  } finally {
    s.dispose();
  }
});

test("phone_set_alarm through core is recorded, annotated, and on the calendar with no alert", async () => {
  const s = setup();
  try {
    const r = await s.wrapped("ph1", "phone_set_alarm", { hour: 7, minute: 0, label: "Gym" }, AbortSignal.timeout(1000), 1000);
    assert.ok(r.ok);
    assert.match(r.result, /^Alarm set for 7:00 AM\. It rings (?:today|tomorrow, \w+)\. \(For you, not to say unless asked: it's on the calendar and rings only on the phone; cancel_timer cancels it, id pa_/);
    const [a] = s.phones.pending();
    assert.equal(a.label, "Gym");
    assert.equal(a.dueAt, nextClock(7, 0, s.now));
    const ev = alarmsOf(await s.cal.events(s.now, s.now + 2 * DAY, { alarms: true }));
    assert.equal(ev.length, 1);
    assert.equal(ev[0].title, "Phone alarm: Gym");
    assert.deepEqual(ev[0].alarm, { kind: "phone-alarm", id: a.id, label: "Gym", state: "pending", device: "Test Phone" });
    assert.match(ev[0].notes!, /^An alarm in the clock app on Test Phone\. It rings only on the phone\.$/);
    // Nothing on the PC rings for it: no timer, no calendar alert.
    assert.deepEqual(s.timers.pending(), []);
    assert.deepEqual(new CalendarAlerts(s.db, s.cal.jarvis, log, () => s.now).pending(), []);
    // After its time it's history ("rang").
    s.now = a.dueAt + 60_000;
    const later = alarmsOf(await s.cal.events(a.dueAt - HOUR, a.dueAt + HOUR, { alarms: true }));
    assert.equal(later[0].alarm!.state, "fired");
    assert.deepEqual(s.phones.pending(), []);
    assert.match(listAll(s.timers, s.phones, s.now), /Phone alarm "Gym" on Test Phone — rang today at 07:00/);
  } finally {
    s.dispose();
  }
});

test("alarm labels that only restate the time aren't sent or kept; the result says the day it rings (2026-12-03 review)", async () => {
  const junk = ["Alarm for tomorrow", "6:45 am alarm", "Morning alarm", "alarm", "Tomorrow 6:45 a.m.", "Alarm for Thursday", "10 minute timer"];
  const kept = ["Gym", "Excel assignment", "Take meds", "Alarm for the bus", "Wake up"];
  for (const l of junk) assert.equal(alarmLabel(l), "", l);
  for (const l of kept) assert.equal(alarmLabel(l), l, l);
  const s = setup();
  try {
    // "What's my alarm set to?" with none: says what Argus can see rather than nothing (it was answered "I can't read it").
    assert.match(listAll(s.timers, s.phones, s.now), /Phone alarms: none set through Argus now\. Alarms made in the clock app by hand aren't visible/);
    const r = await s.wrapped("ph1", "phone_set_alarm", { hour: 6, minute: 45, label: "Alarm for tomorrow" }, AbortSignal.timeout(1000), 1000);
    assert.equal(s.calls.at(-1)!.args.label, undefined, "not sent to the clock app");
    assert.equal(s.phones.pending()[0].label, "");
    assert.match(r.result, /It rings (?:today|tomorrow, \w+)\./);
  } finally {
    s.dispose();
  }
  const day = (h: number) => new Date(2026, 11, 2, h, 0).getTime();
  assert.equal(ringDay(day(23) + 8 * 3600_000, day(23)), "tomorrow, Thursday");
  assert.equal(ringDay(day(3) + 3600_000, day(3)), "today", "set at 3 am for 4 am: today, whatever the request said");
  assert.equal(ringDay(day(9) + 3 * 86_400_000, day(9)), "on Saturday");
});

test("the same alarm time isn't set twice, unless asked again; failures and other tools aren't recorded", async () => {
  const s = setup();
  try {
    const sig = AbortSignal.timeout(1000);
    await s.wrapped("ph1", "phone_set_alarm", { hour: 6, minute: 30 }, sig, 1000);
    const dup = await s.wrapped("ph1", "phone_set_alarm", { hour: 6, minute: 30, label: "Run" }, sig, 1000);
    assert.ok(dup.ok);
    assert.match(dup.result, /^Not set again: Test Phone already has a 06:30 alarm/);
    assert.equal(s.calls.filter((c) => c.name === "phone_set_alarm").length, 1, "the phone wasn't asked twice");
    // Asked again (it's gone from the clock app, or they want two): set, and the record of the old one is replaced.
    const again = await s.wrapped("ph1", "phone_set_alarm", { hour: 6, minute: 30, label: "Run" }, sig, 1000);
    assert.match(again.result, /^Alarm set/);
    assert.equal(s.phones.pending().length, 1);
    assert.equal(s.phones.pending()[0].label, "Run");
    s.setAnswer({ ok: false, result: "No clock app handles alarms on this phone." });
    const bad = await s.wrapped("ph1", "phone_set_alarm", { hour: 9, minute: 0 }, sig, 1000);
    assert.equal(bad.ok, false);
    assert.equal(s.phones.pending().length, 1);
    s.setAnswer({ ok: true, result: "10 minute timer started — Eggs." });
    await s.wrapped("ph1", "phone_set_timer", { minutes: 10, label: "Eggs" }, sig, 1000);
    const t = s.phones.pending().find((a) => a.kind === "timer")!;
    assert.equal(t.dueAt, s.now + 10 * 60_000);
    assert.equal(t.label, "Eggs");
    await s.wrapped("ph1", "phone_battery", {}, sig, 1000);
    assert.equal(s.phones.pending().length, 2);
  } finally {
    s.dispose();
  }
});

test("alarms.report: offline alarms and timers reach the calendar once; cancels by time or 'the next one'", async () => {
  const s = setup();
  try {
    const at = s.now - 3 * HOUR; // set at 05:00, while the PC was off
    const used = s.phones.report("ph1", "Test Phone", [
      { key: "k1", action: "set", kind: "alarm", hour: 9, minute: 15, label: "Standup", at },
      { key: "k2", action: "set", kind: "timer", seconds: 600, at: s.now - 60_000 },
      { key: "k3", action: "set", kind: "alarm", hour: 22, minute: 0, at },
      { key: "bad", action: "set", kind: "alarm", at }, // no time: refused
      { nonsense: true },
    ]);
    assert.deepEqual(used, ["k1", "k2", "k3"]);
    assert.deepEqual(s.phones.report("ph1", "Test Phone", [{ key: "k1", action: "set", kind: "alarm", hour: 9, minute: 15, at }]), ["k1"], "a retry is taken, not recorded twice");
    const pending = s.phones.pending();
    assert.equal(pending.length, 3);
    assert.equal(pending.find((a) => a.label === "Standup")!.origin, "phone");
    const ev = alarmsOf(await s.cal.events(s.now - HOUR, s.now + DAY, { alarms: true }));
    assert.deepEqual(ev.map((e) => e.title), ["Phone timer", "Phone alarm: Standup", "Phone alarm"]);
    assert.match(ev[1].notes!, /set on the phone while the PC was out of reach/);
    // "Cancel the alarm called gym": only an alarm with that name (none here), not the next one.
    s.phones.report("ph1", "Test Phone", [{ key: "cl", action: "cancel", kind: "alarm", label: "Gym", at: s.now }]);
    assert.equal(s.phones.pending().filter((a) => a.kind === "alarm").length, 2, "a label cancel left the other alarms alone");
    s.phones.report("ph1", "Test Phone", [{ key: "cl2", action: "cancel", kind: "alarm", label: "standup", at: s.now }]);
    assert.deepEqual(s.phones.pending().filter((a) => a.kind === "alarm").map((a) => a.hour), [22], "the named one, whatever its case");
    s.phones.report("ph1", "Test Phone", [{ key: "k1b", action: "set", kind: "alarm", hour: 9, minute: 15, label: "Standup", at }]);
    // "Cancel my 10pm alarm" said offline: that one. "Cancel my alarm": the next one.
    s.phones.report("ph1", "Test Phone", [{ key: "c1", action: "cancel", kind: "alarm", hour: 22, minute: 0, at: s.now }]);
    assert.deepEqual(s.phones.pending().filter((a) => a.kind === "alarm").map((a) => a.label), ["Standup"]);
    s.phones.report("ph1", "Test Phone", [{ key: "c2", action: "cancel", kind: "alarm", at: s.now }]);
    assert.equal(s.phones.pending().filter((a) => a.kind === "alarm").length, 0);
    const after = alarmsOf(await s.cal.events(s.now - HOUR, s.now + DAY, { alarms: true }));
    assert.deepEqual(after.filter((e) => e.alarm!.kind === "phone-alarm").map((e) => e.alarm!.state), ["cancelled", "cancelled", "cancelled"]);
    // A report from another phone doesn't touch this one's.
    s.phones.report("ph2", "Other", [{ key: "c3", action: "cancel", kind: "timer", at: s.now }]);
    assert.equal(s.phones.pending().length, 1);
  } finally {
    s.dispose();
  }
});

test("repeating phone alarms (reported with days) project every ring until cancelled", async () => {
  const s = setup();
  try {
    s.phones.report("ph1", "Test Phone", [{ key: "r1", action: "set", kind: "alarm", hour: 6, minute: 0, days: [1, 2, 3, 4, 5], at: s.now }]);
    const from = s.now;
    const ev = alarmsOf(await s.cal.events(from, from + 14 * DAY, { alarms: true }));
    assert.equal(ev.length, 10, "ten weekdays in two weeks");
    assert.ok(ev.every((e) => [1, 2, 3, 4, 5].includes(new Date(e.start).getDay()) && new Date(e.start).getHours() === 6));
    assert.equal(ev[0].alarm!.repeat, "every weekday");
    s.now = ev[2].start + 60_000;
    const [a] = s.phones.pending();
    assert.ok(s.phones.markCancelled(a.id));
    const after = alarmsOf(await s.cal.events(from, from + 14 * DAY, { alarms: true }));
    assert.equal(after.length, 3, "the rings before it was cancelled stay as history");
    assert.ok(after.every((e) => e.alarm!.state === "fired"));
  } finally {
    s.dispose();
  }
});

test("cancel_timer: 'cancel my 7am alarm' asks that phone's clock app by time and marks it cancelled", async () => {
  const s = setup();
  try {
    const tools = timerTools(s.timers, undefined, undefined, s.phones);
    await s.wrapped("ph1", "phone_set_alarm", { hour: 7, minute: 0, label: "Gym" }, AbortSignal.timeout(1000), 1000);
    await s.wrapped("ph1", "phone_set_alarm", { hour: 8, minute: 30 }, AbortSignal.timeout(1000), 1000);
    const pc = s.timers.create("reminder", "Call Mum", s.now + 2 * HOUR);
    const r = text(await tool(tools, "cancel_timer").run({ target: "my 7am alarm" }, ctx));
    assert.match(r, /Asked the clock app to turn off the alarm/);
    const call = s.calls.find((c) => c.name === PHONE_ALARM_TOOL)!;
    assert.deepEqual(call.args, { action: "cancel", hour: 7, minute: 0, label: "Gym" });
    assert.deepEqual(s.phones.pending().map((a) => a.hour), [8]);
    assert.ok(s.timers.get(pc.id), "the PC reminder is untouched");
    // Two alarms left? Only one: "my alarm" means it.
    s.calls.length = 0;
    await tool(tools, "cancel_timer").run({ target: "alarm" }, ctx);
    assert.equal(s.calls[0].args.hour, 8);
    assert.deepEqual(s.phones.pending(), []);
    // Nothing left to match.
    await assert.rejects(tool(tools, "cancel_timer").run({ target: "7am alarm" }, ctx), /Nothing active matches/);
  } finally {
    s.dispose();
  }
});

test("cancelling a phone alarm: the phone offline or an old app says so and keeps the record", async () => {
  const s = setup({ phoneTools: ["phone_set_alarm"] });
  try {
    const tools = timerTools(s.timers, undefined, undefined, s.phones);
    await s.wrapped("ph1", "phone_set_alarm", { hour: 7, minute: 0 }, AbortSignal.timeout(1000), 1000);
    await assert.rejects(tool(tools, "cancel_timer").run({ target: "7:00" }, ctx), /too old to cancel alarms: switch it off in the clock app/);
    s.setOnline(false);
    await assert.rejects(tool(tools, "cancel_timer").run({ target: "7:00" }, ctx), /Test Phone isn't connected/);
    assert.equal(s.phones.pending().length, 1);
  } finally {
    s.dispose();
  }
});

test("a clock app that only opens its list (Samsung's): the alarm isn't called cancelled and stays as set", async () => {
  const s = setup();
  try {
    const tools = timerTools(s.timers, undefined, undefined, s.phones);
    await s.wrapped("ph1", "phone_set_alarm", { hour: 7, minute: 0, label: "Gym" }, AbortSignal.timeout(1000), 1000);
    s.setCancelAnswer({ ok: true, result: "Opened your alarms. Switch off the 7:00 AM alarm there: this phone's clock app doesn't let Argus turn alarms off." });
    const out = await tool(tools, "cancel_timer").run({ target: "my 7am alarm" }, ctx);
    const r = text(out);
    assert.match(r, /^Opened your alarms\. Switch off the 7:00 AM alarm there/);
    assert.doesNotMatch(r, /Cancelled/);
    assert.match(r, /isn't off yet/);
    assert.equal(s.phones.pending().length, 1, "still set");
    const from = s.now - DAY;
    const [ev] = alarmsOf(await s.cal.events(from, from + 3 * DAY, { alarms: true })).filter((e) => e.alarm!.kind === "phone-alarm");
    assert.equal(ev.alarm!.state, "pending");
    // A running timer the phone can only show, and a launch left as a notification: the same.
    for (const said of [
      "Android doesn't let other apps stop a running timer, so I've opened your timers — tap stop there.",
      "Android blocks this while Argus is in the background, so I've put a notification on the phone — tap it to finish.",
    ]) assert.ok(onlyOpened(said), said);
    assert.ok(!onlyOpened("Asked the clock app to turn off the 7:00 AM alarm."));
    // Once it really turns off, it's marked.
    s.setCancelAnswer({ ok: true, result: "Asked the clock app to turn off the 7:00 AM alarm." });
    assert.match(text(await tool(tools, "cancel_timer").run({ target: "my 7am alarm" }, ctx)), /^Cancelled it\./);
    assert.deepEqual(s.phones.pending(), []);
  } finally {
    s.dispose();
  }
});

test("update_timer moves a phone alarm: cancel in the clock app, then set the new one", async () => {
  const s = setup();
  try {
    const tools = timerTools(s.timers, undefined, undefined, s.phones);
    await s.wrapped("ph1", "phone_set_alarm", { hour: 7, minute: 0, label: "Gym" }, AbortSignal.timeout(1000), 1000);
    s.setAnswer({ ok: true, result: "Alarm set for 7:30 AM — Gym." });
    const r = text(await tool(tools, "update_timer").run({ target: "7am alarm", when: "7:30am" }, ctx));
    assert.match(r, /Alarm set for 7:30 AM/);
    assert.deepEqual(s.calls.map((c) => c.name), ["phone_set_alarm", PHONE_ALARM_TOOL, "phone_set_alarm"]);
    const [a] = s.phones.pending();
    assert.equal(a.hour, 7);
    assert.equal(a.minute, 30);
    assert.equal(a.label, "Gym");
  } finally {
    s.dispose();
  }
});

test("the calendar tool lists alarms and reminders, points edits at the timer tools, and free time ignores them", async () => {
  const s = setup();
  try {
    const cal = calendarTool(s.cal);
    await s.wrapped("ph1", "phone_set_alarm", { hour: 7, minute: 0, label: "Gym" }, AbortSignal.timeout(1000), 1000);
    s.timers.create("reminder", "Call Mum", s.now + 2 * HOUR);
    const found = text(await cal.run({ action: "find", when: "next 3 days" }, ctx));
    assert.match(found, /Phone alarm: Gym \[Test Phone, id pa_/);
    assert.match(found, /Reminder: Call Mum \[id tm_/);
    const alarmsOnly = text(await cal.run({ action: "find", query: "alarms" }, ctx));
    assert.match(alarmsOnly, /Phone alarm: Gym/);
    assert.doesNotMatch(alarmsOnly, /Call Mum/);
    await assert.rejects(cal.run({ action: "delete", query: "gym alarm" }, ctx), /is a phone alarm, not an event: use cancel_timer with target "pa_/);
    await assert.rejects(cal.run({ action: "update", query: "call mum", when: "5pm" }, ctx), /use update_timer with target "tm_/);
    const free = text(await cal.run({ action: "free", when: "tomorrow" }, ctx));
    assert.doesNotMatch(free, /No free/);
  } finally {
    s.dispose();
  }
});

test("targets: times in what the user said", () => {
  assert.equal(targetClock("my 7am alarm"), "07:00");
  assert.equal(targetClock("the 6:30 one"), "06:30");
  assert.equal(targetClock("9pm"), "21:00");
  assert.equal(targetClock("the 7 alarm"), "07:00");
  assert.equal(targetClock("morning alarm"), null, "no digits, no time");
  const list = [
    { id: "pa_1", deviceId: "d", deviceName: "P", kind: "alarm" as const, label: "Gym", hour: 7, minute: 0, dueAt: 1, createdAt: 0, origin: "pc" as const },
    { id: "pa_2", deviceId: "d", deviceName: "P", kind: "timer" as const, label: "Pasta", seconds: 600, dueAt: 2, createdAt: 0, origin: "pc" as const },
  ];
  assert.deepEqual(matchPhoneTargets(list, "gym alarm").map((a) => a.id), ["pa_1"]);
  assert.deepEqual(matchPhoneTargets(list, "the pasta timer").map((a) => a.id), ["pa_2"]);
  assert.deepEqual(matchPhoneTargets(list, "timer").map((a) => a.id), ["pa_2"]);
  assert.deepEqual(matchPhoneTargets(list, "8am alarm"), []);
  assert.deepEqual(matchPhoneTargets(list, "Call Mum"), [], "a PC reminder's name isn't a phone alarm");
});

test("alarm titles and reports are cleaned", () => {
  assert.equal(alarmTitle({ kind: "timer", label: "Timer", state: "pending" }), "Timer");
  assert.equal(alarmTitle({ kind: "phone-alarm", label: "", state: "missed" }), "Phone alarm (missed)");
  assert.equal(alarmTitle({ kind: "call", label: "Wake up", state: "pending" }), "Call: Wake up");
  const now = Date.now();
  assert.equal(cleanReport({ key: "a", action: "set", kind: "timer", seconds: 0, at: now }, now), null);
  assert.equal(cleanReport({ key: "a", action: "set", kind: "alarm", hour: 24, at: now }, now), null);
  assert.equal(cleanReport({ key: "a", action: "set", kind: "alarm", hour: 7, at: now - 40 * DAY }, now), null, "too old");
  assert.deepEqual(cleanReport({ key: "a", action: "cancel", kind: "alarm", at: now + 1e9 }, now), { key: "a", action: "cancel", kind: "alarm", at: now }, "a future time is now");
});

test("the phone's clock app ringing is never a notice on the PC", () => {
  const settings = { digest: true, deliveries: true, apps: [{ pkg: "com.google.android.deskclock", name: "Clock" }], muted: [] } as never;
  const n = { key: "k", pkg: "com.google.android.deskclock", app: "Clock", title: "Alarm", text: "07:00 Gym", postedAt: Date.now(), category: "alarm" };
  assert.equal(classifyPhone(n, settings), null);
  assert.equal(classifyPhone({ ...n, pkg: "com.sec.android.app.clockpackage", category: undefined }, settings), null);
});

test("cloud models read that the timer tools cover phone alarms; the local prompts keep their short text", () => {
  const s = setup();
  try {
    const specs = timerTools(s.timers, undefined, undefined, s.phones).map((t) => ({ name: t.name, description: t.description, parameters: t.parameters, risk: t.risk }));
    assert.match(specs.find((t) => t.name === "cancel_timer")!.description, /phone alarm/);
    for (const set of [cpuToolSet(specs as never), gpuToolSet(specs as never)]) {
      assert.equal(set.find((t) => t.name === "list_timers")!.description, "List active timers, reminders and routines.");
      assert.doesNotMatch(set.find((t) => t.name === "cancel_timer")!.description, /phone/);
    }
  } finally {
    s.dispose();
  }
});
