/**
 * The notice engine (src/notices): interrupt policy, leave-time math, phone-notification filtering and the
 * digest. Everything runs on fakes: no network, no phone, never any audio.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { CalendarEvent, PhoneNoticeIn, Settings } from "@jarvis/protocol";
import { defaultSettings, sanitizeSettings } from "../src/settings.ts";
import { decide, newPolicyState, noteDelivered, RATE_MAX, type Facts, type Notice } from "../src/notices/policy.ts";
import { clock, HEADS_UP_MS, isTravelLocation, LEAVE_BUFFER_MS, leaveCandidates, leaveText, parsePhoneFix, planLeave, travelText } from "../src/notices/leave.ts";
import { classifyPhone, digestText, groupItems, isSensitive, looksDelivered, replyNote, toPhoneItem } from "../src/notices/phone.ts";
import { NoticeEngine, SETTLE_MS, type NoticeDeps } from "../src/notices/engine.ts";
import { parseIcs, occurrences } from "../src/calendar/ics.ts";
import { noticesPlan } from "../src/tools/jarvis-settings.ts";
import { createLogger } from "../src/util/log.ts";

const MIN = 60_000;
const T0 = Date.UTC(2026, 10, 21, 18, 0, 0); // 2026-11-21 18:00 UTC

const facts = (o: Partial<Facts> = {}): Facts => ({ now: T0, quiet: false, busy: null, atPc: true, atThisPc: true, phoneOnline: true, phoneDnd: false, canSpeak: true, ...o });
const notice = (o: Partial<Notice> = {}): Notice => ({ key: "k1", source: "digest", title: "On your phone", body: "Mom texted twice.", speech: "Mom texted twice.", urgent: false, createdAt: T0, ...o });
const leaveNotice = (o: Partial<Notice> = {}) => notice({ key: "leave:e1:heads-up", source: "leave", title: "Leave in 10 min", body: "Leave in 10 min for Dentist (3:00 pm), 22 min drive.", urgent: true, expiresAt: T0 + 40 * MIN, ...o });

// ───────────── policy ─────────────

test("policy: at the PC and free → shown and spoken there", () => {
  const d = decide(leaveNotice(), facts(), newPolicyState());
  assert.deepEqual(d, { act: "deliver", to: "pc", speak: true, silent: false, why: "you're at the PC" });
  const ds = decide(notice(), facts(), newPolicyState());
  assert.equal(ds.act, "deliver");
});

test("policy: speaking only at this PC, and only when spoken announcements are on", () => {
  assert.equal((decide(leaveNotice(), facts({ canSpeak: false }), newPolicyState()) as { speak: boolean }).speak, false);
  // At a paired laptop: shown on the PCs, never spoken here.
  assert.equal((decide(leaveNotice(), facts({ atThisPc: false }), newPolicyState()) as { speak: boolean }).speak, false);
});

test("policy: in a game → leave-time shown silently on the PC and the phone; the digest waits", () => {
  const f = facts({ busy: "in a game" });
  const d = decide(leaveNotice(), f, newPolicyState());
  assert.equal(d.act, "deliver");
  assert.equal((d as { to: string }).to, "both");
  assert.equal((d as { speak: boolean }).speak, false);
  assert.deepEqual(decide(notice(), f, newPolicyState()), { act: "hold", why: "you're in a game" });
});

test("policy: quiet hours → urgent shown silently, nothing spoken; the digest waits", () => {
  const d = decide(leaveNotice(), facts({ quiet: true }), newPolicyState());
  assert.deepEqual(d, { act: "deliver", to: "pc", speak: false, silent: true, why: "quiet hours: shown silently" });
  assert.deepEqual(decide(notice(), facts({ quiet: true }), newPolicyState()), { act: "hold", why: "quiet hours" });
});

test("policy: away → leave-time goes to the phone (silent under DND), phone items wait for the PC", () => {
  const away = facts({ atPc: false, atThisPc: false });
  assert.deepEqual(decide(leaveNotice(), away, newPolicyState()), { act: "deliver", to: "phone", speak: false, silent: false, why: "you're away from the PC: sent to your phone" });
  const dnd = decide(leaveNotice(), { ...away, phoneDnd: true }, newPolicyState());
  assert.equal((dnd as { silent: boolean }).silent, true);
  assert.deepEqual(decide(notice(), away, newPolicyState()), { act: "hold", why: "you're away from the PC" });
  // No phone connected: shown here and kept for the phone.
  assert.equal((decide(leaveNotice(), { ...away, phoneOnline: false }, newPolicyState()) as { to: string }).to, "both");
});

test("policy: phone DND holds the digest even at the PC", () => {
  assert.deepEqual(decide(notice(), facts({ phoneDnd: true }), newPolicyState()), { act: "hold", why: "your phone is on Do Not Disturb" });
});

test("policy: expiry, dedupe and the rate limit", () => {
  assert.equal(decide(leaveNotice(), facts({ now: T0 + 40 * MIN }), newPolicyState()).act, "drop");
  const st = newPolicyState();
  noteDelivered(leaveNotice(), T0, st);
  assert.deepEqual(decide(leaveNotice(), facts({ now: T0 + MIN }), st), { act: "drop", why: "already told you" });
  for (let i = 0; i < RATE_MAX; i++) noteDelivered(notice({ key: `n${i}` }), T0 + i * 1000, st);
  assert.equal(decide(notice({ key: "n9" }), facts({ now: T0 + 5000 }), st).act, "hold");
  // Urgent ones are never rate limited.
  assert.equal(decide(leaveNotice({ key: "leave:e2:heads-up" }), facts({ now: T0 + 5000 }), st).act, "deliver");
  // After the window, the next one goes out.
  assert.equal(decide(notice({ key: "n9" }), facts({ now: T0 + 11 * MIN }), st).act, "deliver");
});

// ───────────── leave-time math ─────────────

test("leave-time: heads-up 10 min before leaving, then leave now only if still here; nothing after the start", () => {
  const start = T0 + 60 * MIN;
  const travel = 22 * 60;
  const leaveAt = start - travel * 1000 - LEAVE_BUFFER_MS;
  const none = new Set<"heads-up" | "leave-now">();
  assert.equal(planLeave(start, travel, leaveAt - HEADS_UP_MS - MIN, none, true).due, null);
  assert.equal(planLeave(start, travel, leaveAt - HEADS_UP_MS, none, true).due, "heads-up");
  assert.equal(planLeave(start, travel, leaveAt - 5 * MIN, new Set(["heads-up"]), true).due, null);
  assert.equal(planLeave(start, travel, leaveAt, new Set(["heads-up"]), true).due, "leave-now");
  assert.equal(planLeave(start, travel, leaveAt, new Set(["heads-up"]), false).due, null, "already left: no 'leave now'");
  assert.equal(planLeave(start, travel, leaveAt + MIN, new Set(["heads-up", "leave-now"]), true).due, null);
  assert.equal(planLeave(start, travel, start, none, true).due, null);
  // Too late for a heads-up: only "leave now".
  assert.equal(planLeave(start, travel, leaveAt + 2 * MIN, none, true).due, "leave-now");
  // A 3-minute trip isn't worth an alert.
  assert.equal(planLeave(start, 180, start - 10 * MIN, none, true).due, null);
});

test("leave-time: the text says when, where and how long", () => {
  const start = Date.UTC(2026, 10, 21, 20, 0); // 3:00 pm in New York
  const travel = 22 * 60;
  const leaveAt = start - travel * 1000 - LEAVE_BUFFER_MS;
  const t = leaveText("heads-up", "Dentist", start, travel, leaveAt - 10 * MIN, { timeZone: "America/New_York" });
  assert.equal(t.body, "Leave in 10 min for Dentist (3:00 pm), 22 min drive.");
  assert.equal(t.speech, "Leave in 10 minutes for Dentist at 3:00 pm. It's a 22 minute drive.");
  assert.equal(leaveText("leave-now", "Dentist", start, travel, leaveAt, { timeZone: "America/New_York" }).body, "Leave now for Dentist (3:00 pm), 22 min drive.");
  const late = leaveText("leave-now", "Dentist", start, travel, start - 16 * MIN, { timeZone: "America/New_York" });
  assert.equal(late.body, "Leave now for Dentist (3:00 pm): 22 min drive, about 6 min late.");
  assert.match(leaveText("heads-up", "Dentist", start, travel, leaveAt - 10 * MIN, { timeZone: "America/New_York", traffic: true }).body, /22 min drive with traffic/);
  assert.equal(travelText(65 * 60), "1 h 5 min");
});

test("leave-time: time zones — an event in another zone shows the user's local clock; the math is in epoch ms", () => {
  const ics = [
    "BEGIN:VCALENDAR",
    "BEGIN:VEVENT",
    "UID:tz1",
    "SUMMARY:Flight check-in",
    "LOCATION:O'Hare International Airport, Chicago",
    "DTSTART;TZID=America/Chicago:20261121T150000",
    "DTEND;TZID=America/Chicago:20261121T160000",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  const [o] = occurrences(parseIcs(ics), T0, T0 + 86400_000);
  assert.equal(o.start, Date.UTC(2026, 10, 21, 21, 0)); // 15:00 CST = 21:00 UTC
  assert.equal(clock(o.start, "America/Chicago"), "3:00 pm");
  assert.equal(clock(o.start, "America/New_York"), "4:00 pm");
  assert.equal(clock(o.start, "Europe/London"), "9:00 pm");
  // Across a DST change the offset is the event's own (Chicago is UTC-5 in summer).
  const summer = parseIcs(ics.replace(/20261121/g, "20260715"));
  assert.equal(occurrences(summer, Date.UTC(2026, 6, 15), Date.UTC(2026, 6, 16))[0].start, Date.UTC(2026, 6, 15, 20, 0));
  const leaveAt = planLeave(o.start, 40 * 60, o.start - 3 * 3600_000, new Set(), true).leaveAt;
  assert.equal(leaveAt, o.start - 45 * MIN);
});

test("leave-time: only timed events at a real place", () => {
  const ev = (o: Partial<CalendarEvent>): CalendarEvent => ({ id: "x", feedId: "f", title: "T", start: T0 + 60 * MIN, location: "12 Main St, Springfield", ...o });
  const kept = leaveCandidates(
    [
      ev({ id: "ok" }),
      ev({ id: "allday", allDay: true }),
      ev({ id: "due", due: true }),
      ev({ id: "noloc", location: undefined }),
      ev({ id: "zoom", location: "https://zoom.us/j/123" }),
      ev({ id: "teams", location: "Microsoft Teams Meeting" }),
      ev({ id: "online", location: "Online" }),
      ev({ id: "past", start: T0 - MIN }),
      ev({ id: "far", start: T0 + 30 * 3600_000 }),
    ],
    T0,
  );
  assert.deepEqual(kept.map((e) => e.id), ["ok"]);
  assert.equal(isTravelLocation("Room 204"), true);
  assert.equal(isTravelLocation("meet.google.com/abc-defg-hij"), false);
});

test("leave-time: phone_location's text → a fix with its age", () => {
  const fix = parsePhoneFix("The phone is at 1 Main St.\nCoordinates: 41.878100, -87.629800 (accuracy ±12 m, provider fused, fix 3 min old).\nMap: …", T0);
  assert.deepEqual(fix, { lat: 41.8781, lon: -87.6298, at: T0 - 3 * MIN, accuracyM: 12 });
  assert.equal(parsePhoneFix("Coordinates: 1.0, 2.0 (accuracy unknown, provider gps, fix just now).", T0)!.at, T0);
  assert.equal(parsePhoneFix("Couldn't get a location fix right now.", T0), null);
});

// ───────────── phone notifications ─────────────

const allowApps = (o: Partial<Settings["notices"] & object> = {}) => ({
  ...defaultSettings().notices!,
  digest: true,
  apps: [
    { pkg: "com.google.android.apps.messaging", name: "Messages" },
    { pkg: "com.whatsapp", name: "WhatsApp" },
    { pkg: "com.google.android.dialer", name: "Phone" },
  ],
  ...o,
});
const pn = (o: Partial<PhoneNoticeIn>): PhoneNoticeIn => ({ key: "k", pkg: "com.google.android.apps.messaging", app: "Messages", title: "Mom", text: "Call me when you can", postedAt: T0, category: "msg", ...o });

test("phone filter: codes, sign-in, banking and authenticator apps are always dropped", () => {
  const s = allowApps();
  for (const text of [
    "Your verification code is 482913",
    "G-482913 is your Google verification code.",
    "482913 is your one-time passcode",
    "Use code 7731 to sign in",
    "Your Chase card ending 1234 was charged $52.10",
    "Transaction alert: $200 debited from your account",
    "Reset your password here",
    "Your PIN is 4821",
  ]) {
    assert.equal(isSensitive(pn({ text })), true, text);
    assert.equal(classifyPhone(pn({ text }), s), null, text);
  }
  assert.equal(classifyPhone(pn({ pkg: "com.google.android.apps.authenticator2", app: "Authenticator" }), { ...s, apps: [...s.apps, { pkg: "com.google.android.apps.authenticator2", name: "Authenticator" }] }), null);
  assert.equal(isSensitive(pn({ pkg: "com.chase.sig.android", app: "Chase", text: "Hello" })), true);
  assert.equal(isSensitive(pn({ text: "Dinner at 7?" })), false);
});

test("phone filter: only allowed apps, only messages and missed calls (deliveries from delivery apps without picking them)", () => {
  const s = allowApps();
  assert.equal(classifyPhone(pn({}), s), "message");
  assert.equal(classifyPhone(pn({ pkg: "com.reddit.frontpage", app: "Reddit", category: "social" }), s), null, "not an allowed app");
  assert.equal(classifyPhone(pn({}), { ...s, digest: false }), null, "digest off");
  assert.equal(classifyPhone(pn({ pkg: "com.google.android.dialer", app: "Phone", title: "Missed call", text: "Dad", category: "missed_call" }), s), "call");
  assert.equal(classifyPhone(pn({ pkg: "com.google.android.dialer", app: "Phone", title: "Incoming call", text: "Dad", category: "call" }), s), null, "a ringing phone isn't news");
  const amazon = pn({ pkg: "com.amazon.mShop.android.shopping", app: "Amazon", title: "Delivered: Your package", text: "Your package was left at the front door.", category: undefined });
  assert.equal(classifyPhone(amazon, { ...s, digest: false, apps: [] }), "delivery");
  assert.equal(classifyPhone(amazon, { ...s, deliveries: false, apps: [] }), null);
  assert.equal(looksDelivered("Out for delivery", "Your package will be delivered today by 8 pm"), false);
  assert.equal(looksDelivered("Arriving today", "Your package is out for delivery"), false);
  assert.equal(looksDelivered("Delivered", "Your package has been delivered"), true);
  assert.equal(looksDelivered("Delivery attempted", "We couldn't deliver your package"), false);
});

test("phone filter: a muted person or app is left out", () => {
  const s = allowApps({ muted: ["mom"] });
  assert.equal(toPhoneItem(pn({}), s), null);
  assert.ok(toPhoneItem(pn({ title: "Dad" }), s));
  assert.equal(toPhoneItem(pn({ pkg: "com.whatsapp", app: "WhatsApp", title: "Alex" }), allowApps({ muted: ["whatsapp"] })), null);
});

test("digest: grouped by person; a re-posted notification isn't a second message", () => {
  const s = allowApps();
  const items = [
    pn({ key: "sms|mom", text: "Call me" }),
    pn({ key: "sms|mom", text: "Call me" }), // re-posted, same text
    pn({ key: "sms|mom", text: "It's about Sunday" }),
    pn({ key: "call|1", pkg: "com.google.android.dialer", app: "Phone", title: "Missed call from Dad", text: "", category: "missed_call" }),
    pn({ key: "call|2", pkg: "com.google.android.dialer", app: "Phone", title: "Missed call from Dad", text: "11:02", category: "missed_call" }),
    pn({ key: "wa|alex", pkg: "com.whatsapp", app: "WhatsApp", title: "Alex", text: "lol", category: "msg" }),
    pn({ key: "wa|alex", pkg: "com.whatsapp", app: "WhatsApp", title: "Alex", text: "you there?", category: "msg" }),
    pn({ key: "wa|alex", pkg: "com.whatsapp", app: "WhatsApp", title: "Alex", text: "ok", category: "msg" }),
  ]
    .map((n) => toPhoneItem(n, s))
    .filter((x) => x !== null);
  const groups = groupItems(items);
  const { body, speech } = digestText(groups);
  assert.equal(body, "2 missed calls from Dad. Alex sent 3 WhatsApp messages. Mom texted twice.");
  assert.equal(speech, "2 missed calls from Dad, Alex sent 3 WhatsApp messages, and 1 more.");
  assert.doesNotMatch(body, /Sunday|lol|you there/, "never the message text");
});

// ───────────── the engine (fakes only) ─────────────

function harness(all: Partial<Omit<NoticeDeps, "settings">> & { settings?: Settings } = {}) {
  const { settings: given0, ...over } = all;
  let now = T0;
  const settings = given0 ??sanitizeSettings({ ...defaultSettings(), location: { name: "Home", lat: 41.9, lon: -87.65 }, notices: allowApps() });
  const given: { title: string; body: string; to: string; speak: boolean }[] = [];
  const log: { label: string; detail: string }[] = [];
  let desktop = true;
  const deps: NoticeDeps = {
    log: createLogger("test"),
    settings: () => settings,
    now: () => now,
    events: async () => [],
    geocode: async () => ({ lat: 41.95, lon: -87.7 }),
    route: async () => ({ durationS: 22 * 60 }),
    phoneFix: async () => null,
    quiet: () => false,
    canSpeak: () => true,
    desktopConnected: () => desktop,
    onlinePhones: () => ["phone1"],
    deliver: (n, d) => given.push({ title: n.title, body: n.body, to: d.to, speak: d.speak }),
    record: (label, detail) => log.push({ label, detail }),
    ...over,
  };
  const engine = new NoticeEngine(deps);
  return {
    engine,
    given,
    log,
    advance: (ms: number) => (now += ms),
    get now() {
      return now;
    },
    setDesktop: (v: boolean) => (desktop = v),
  };
}

test("engine: texts during a game are held, then one digest when the game closes", () => {
  const h = harness();
  h.engine.onPresence("local", 1000, "game");
  assert.equal(h.engine.onPhone("phone1", { items: [pn({ key: "m", text: "Call me" }), pn({ key: "m", text: "Now please" })] }), 2);
  h.advance(SETTLE_MS + 1000);
  h.engine.flush();
  assert.equal(h.given.length, 0);
  assert.deepEqual(h.log, [{ label: "Held: Mom texted", detail: "Held: you're in a game. You'll get it when you're free." }]);
  h.advance(10 * MIN);
  h.engine.onPresence("local", 2000, null);
  assert.equal(h.given.length, 1);
  assert.deepEqual(h.given[0], { title: "While you were in a game", body: "Mom texted twice.", to: "pc", speak: true });
  assert.match(h.log[1].detail, /^Said and shown on the PC: you're at the PC\.$/);
  // Told once.
  h.engine.onPhone("phone1", { items: [pn({ key: "m", text: "Call me" })] });
  h.advance(SETTLE_MS + 1000);
  h.engine.flush();
  assert.equal(h.given.length, 1);
});

test("engine: what the user dismissed on the phone while away is dropped; the rest waits for the PC", () => {
  const h = harness();
  h.engine.onPresence("local", 20 * MIN, null); // away
  h.engine.onPhone("phone1", { items: [pn({ key: "mom", title: "Mom" }), pn({ key: "dad", title: "Dad", text: "Hi" })] });
  h.advance(SETTLE_MS + 1000);
  h.engine.flush();
  assert.equal(h.given.length, 0);
  h.engine.onPhone("phone1", { removed: ["mom"] });
  h.engine.onPresence("local", 500, null); // back
  assert.equal(h.given.length, 1);
  assert.equal(h.given[0].title, "While you were away");
  assert.equal(h.given[0].body, "Dad texted.");
});

test("engine: a fresh burst settles first, so two texts become one notice", () => {
  const h = harness();
  h.engine.onPresence("local", 1000, null);
  h.engine.onPhone("phone1", { items: [pn({ key: "m", text: "a" })] });
  h.engine.flush();
  assert.equal(h.given.length, 0, "waits for the burst to settle");
  h.advance(10_000);
  h.engine.onPhone("phone1", { items: [pn({ key: "m", text: "b" })] });
  h.advance(SETTLE_MS + 1000);
  h.engine.flush();
  assert.deepEqual(h.given.map((g) => g.body), ["Mom texted twice."]);
});

test("engine: a delivery on its own reads as a delivery", () => {
  const h = harness();
  h.engine.onPresence("local", 1000, null);
  h.engine.onPhone("phone1", { items: [pn({ key: "amz", pkg: "com.amazon.mShop.android.shopping", app: "Amazon", title: "Delivered", text: "Your package was delivered.", category: undefined })] });
  h.advance(SETTLE_MS + 1000);
  h.engine.flush();
  assert.deepEqual(h.given[0], { title: "Package delivered", body: "Amazon: your package was delivered.", to: "pc", speak: true });
});

test("engine: a sensitive notification never gets in, even from an allowed app", () => {
  const h = harness();
  assert.equal(h.engine.onPhone("phone1", { items: [pn({ text: "Your code is 551203" })] }), 0);
});

test("engine: leave-time heads-up at the PC, 'leave now' while still at the PC, nothing after the start", async () => {
  const start = T0 + 60 * MIN;
  const ev: CalendarEvent = { id: "e1", feedId: "f", title: "Dentist", start, location: "Smile Dental, 12 Main St, Chicago" };
  const h = harness({ events: async () => [ev] });
  h.engine.onPresence("local", 1000, null);
  await h.engine.checkLeave();
  assert.equal(h.given.length, 0, "too early");
  const leaveAt = start - 22 * MIN - LEAVE_BUFFER_MS;
  h.advance(leaveAt - HEADS_UP_MS - h.now);
  h.engine.onPresence("local", 1000, null);
  await h.engine.checkLeave();
  assert.equal(h.given.length, 1);
  assert.match(h.given[0].body, /^Leave in 10 min for Dentist \(\d{1,2}:\d{2} [ap]m\), 22 min drive\.$/);
  assert.equal(h.given[0].to, "pc");
  await h.engine.checkLeave();
  assert.equal(h.given.length, 1, "one heads-up");
  h.advance(leaveAt - h.now);
  h.engine.onPresence("local", 1000, null);
  await h.engine.checkLeave();
  assert.equal(h.given.length, 2);
  assert.equal(h.given[1].title, "Leave now");
  h.advance(start - h.now + MIN);
  await h.engine.checkLeave();
  assert.equal(h.given.length, 2);
  assert.ok(h.log.every((l) => /: you're at the PC/.test(l.detail)));
});

test("engine: away with the phone already gone from home → heads-up on the phone, no 'leave now'", async () => {
  const start = T0 + 60 * MIN;
  const ev: CalendarEvent = { id: "e2", feedId: "f", title: "Dentist", start, location: "12 Main St, Chicago" };
  const home = { lat: 41.9, lon: -87.65 };
  let fix = { ...home, at: T0 };
  const h = harness({ events: async () => [ev], phoneFix: async () => ({ ...fix, at: h.now }) });
  h.setDesktop(false);
  const leaveAt = start - 22 * MIN - LEAVE_BUFFER_MS;
  h.advance(leaveAt - HEADS_UP_MS - h.now);
  await h.engine.checkLeave();
  assert.equal(h.given.length, 1);
  assert.equal(h.given[0].to, "phone");
  fix = { lat: 41.93, lon: -87.68, at: 0 }; // ~4 km away: on the way
  h.advance(leaveAt - h.now + 6 * MIN);
  await h.engine.checkLeave();
  assert.equal(h.given.length, 1, "already left: no 'leave now'");
});

test("engine: events without a place, all-day or online ones never alert; leave-time off means none at all", async () => {
  const start = T0 + 30 * MIN;
  const events: CalendarEvent[] = [
    { id: "a", feedId: "f", title: "Standup", start, location: "https://meet.google.com/x" },
    { id: "b", feedId: "f", title: "Holiday", start, allDay: true, location: "Paris" },
    { id: "c", feedId: "f", title: "Think", start },
  ];
  const h = harness({ events: async () => events });
  await h.engine.checkLeave();
  assert.equal(h.given.length, 0);
  const off = sanitizeSettings({ ...defaultSettings(), location: { name: "Home", lat: 1, lon: 1 }, notices: { leaveTime: false } });
  let asked = false;
  const h2 = harness({ settings: off, events: async () => ((asked = true), []) });
  await h2.engine.checkLeave();
  assert.equal(asked, false);
});

// ───────────── settings and voice control ─────────────

test("settings: sensible defaults — leave-time and deliveries on, the phone digest off until apps are picked", () => {
  const n = sanitizeSettings({}).notices!;
  assert.deepEqual(n, { leaveTime: true, deliveries: true, digest: false, apps: [], muted: [] });
  const bad = sanitizeSettings({ notices: { digest: "yes", apps: [{ pkg: "not a package" }, { pkg: "com.whatsapp", name: " WhatsApp " }, { pkg: "com.whatsapp" }], muted: ["  Mom ", "mom", 5] } }).notices!;
  assert.deepEqual(bad, { leaveTime: true, deliveries: true, digest: false, apps: [{ pkg: "com.whatsapp", name: "WhatsApp" }], muted: ["mom"] });
});

test("jarvis_settings notices: 'stop telling me about X'", () => {
  const s = sanitizeSettings({ notices: { apps: [{ pkg: "com.whatsapp", name: "WhatsApp" }] } });
  assert.deepEqual(noticesPlan("deliveries off", s).patch, { notices: { deliveries: false } });
  assert.deepEqual(noticesPlan("leave times off", s).patch, { notices: { leaveTime: false } });
  assert.deepEqual(noticesPlan("texts on", s).patch, { notices: { digest: true } });
  assert.deepEqual(noticesPlan("mom off", s).patch, { notices: { muted: ["mom"] } });
  assert.deepEqual(noticesPlan("mom on", sanitizeSettings({ notices: { muted: ["mom", "dad"] } })).patch, { notices: { muted: ["dad"] } });
  assert.throws(() => noticesPlan("digest on", sanitizeSettings({})), /apps picked first/);
  assert.throws(() => noticesPlan("mom", s), /on or off/);
});

// ───────────── replying right after a message notice ─────────────

test("reply note: names who a bare \"reply\" is for and how to send it, never the message text", () => {
  const s = allowApps();
  const items = [
    pn({ key: "m1", title: "Mom", text: "Dinner at 7?", postedAt: T0 }),
    pn({ key: "wa", pkg: "com.whatsapp", app: "WhatsApp", title: "Alex", text: "running late", postedAt: T0 + 60_000 }),
  ]
    .map((n) => toPhoneItem(n, s))
    .filter((x) => x !== null);
  const note = replyNote(groupItems(items))!;
  assert.match(note, /^Just announced a new WhatsApp message from Alex\. .*send their words with phone_reply to="Alex" app="WhatsApp"/, "the newest one first");
  assert.match(note, /Also announced: Mom \(Messages\): phone_send_sms contact="Mom"\.$/);
  assert.doesNotMatch(note, /Dinner|running late/);
  assert.equal(replyNote(groupItems([toPhoneItem(pn({ title: "Missed call from Dad", text: "", category: "missed_call", pkg: "com.google.android.dialer", app: "Phone" }), s)!])), null);
});

test("engine: a delivered message digest gives turns a reply note for 10 minutes; a held one doesn't", () => {
  const h = harness();
  assert.equal(h.engine.replyContext(h.now), null);
  h.engine.onPresence("local", 1000, "game");
  h.engine.onPhone("phone1", { items: [pn({ key: "m", text: "Call me" })] });
  h.advance(SETTLE_MS + 1000);
  h.engine.flush();
  assert.equal(h.given.length, 0);
  assert.equal(h.engine.replyContext(h.now), null, "held: nothing was said yet");
  h.engine.onPresence("local", 2000, null);
  assert.equal(h.given.length, 1);
  assert.match(h.engine.replyContext(h.now) ?? "", /phone_send_sms contact="Mom"/);
  h.advance(11 * MIN);
  assert.equal(h.engine.replyContext(h.now), null);
});
