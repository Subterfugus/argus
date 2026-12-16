/**
 * Place reminders and the parking spot, core side: what the user said → a point and radius (in code, once, when
 * it's set), the refusals that keep a reminder from being made that could never go off, the timer service
 * storing them without arming a time, and the parking spot's newest-wins sync.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ParkingSpot } from "@jarvis/protocol";
import { Db } from "../src/db.ts";
import {
  addressFromMemory,
  ago,
  loadPlaces,
  ParkingStore,
  parkingTool,
  parsePhoneGeo,
  parseRadius,
  parseWhere,
  pickPlace,
  placeFromWhen,
  placeInText,
  radiusInText,
  venueRadius,
  type PhoneGeo,
  type PlaceEnv,
} from "../src/places.ts";
import type { Place } from "../src/tools/data/geo.ts";
import { describeTimers, TimerService, timerTools, type TimerRow } from "../src/timers.ts";
import { createLogger } from "../src/util/log.ts";

const HOME_PT = { lat: 53.8008, lon: -1.5491 };
const ctx = { conversationId: "c", signal: new AbortController().signal } as never;

function phone(over: Partial<PhoneGeo> = {}): PhoneGeo {
  return { deviceId: "s21", deviceName: "S21 FE", enabled: true, background: true, fix: { lat: 53.81, lon: -1.56, accuracyM: 12, at: Date.now() }, ...over };
}

function env(db: Db, o: { phone?: PhoneGeo | null; hits?: (q: string) => Place[]; memories?: string[]; last?: boolean } = {}): PlaceEnv {
  return {
    db,
    settings: () => ({ units: "metric" }) as never,
    phone: async () => (o.phone === undefined ? phone() : o.phone),
    lastPhone: () => (o.last ? { deviceId: "s21", deviceName: "S21 FE" } : null),
    memories: () => o.memories ?? [],
    search: async (q) => o.hits?.(q) ?? [],
  };
}

function setup(o: Parameters<typeof env>[1] = {}) {
  const db = new Db(":memory:");
  const fired: TimerRow[] = [];
  const svc = new TimerService(db, createLogger("t"), (t) => fired.push(t));
  const tools = timerTools(svc, env(db, o));
  const tool = (n: string) => tools.find((t) => t.name === n)!;
  const text = async (n: string, a: Record<string, unknown>, userText?: string) => {
    const r = await tool(n).run(a, userText === undefined ? ctx : ({ ...(ctx as object), userText } as never));
    return typeof r === "string" ? r : r.text;
  };
  return { db, svc, fired, tool, text, done: () => (svc.dispose(), db.close()) };
}

const place = (name: string, lat: number, lon: number, extra: Partial<Place> = {}): Place => ({ name, lat, lon, address: `${name}, Somewhere Road, Leeds`, ...extra });

test("where text: saved names, here, a radius, saving an address", () => {
  assert.deepEqual(parseWhere("home"), { key: "home" });
  assert.deepEqual(parseWhere("my house"), { key: "home" });
  assert.deepEqual(parseWhere("the office"), { key: "work" });
  assert.deepEqual(parseWhere("right here"), { key: "here" });
  assert.deepEqual(parseWhere("Costco within 500 m"), { query: "Costco", radiusM: 500 });
  assert.deepEqual(parseWhere("home: 12 Main St, Leeds"), { save: "home", query: "12 Main St, Leeds" });
  assert.deepEqual(parseWhere("work: here"), { save: "work", key: "here" });
  assert.deepEqual(parseWhere("53.8,-1.55"), { point: { lat: 53.8, lon: -1.55 } });
  assert.equal(parseRadius("the gym within 1 km").radiusM, 1000);
  assert.equal(parseRadius("the park, 300 yards").radiusM, 274);
  assert.equal(parseRadius("Unit 5").radiusM, undefined);
});

test("a place said as the time is still a place", () => {
  assert.deepEqual(placeFromWhen("when I get home"), { where: "home", on: "arrive" });
  assert.deepEqual(placeFromWhen("next time I'm at Costco"), { where: "Costco", on: "arrive" });
  assert.deepEqual(placeFromWhen("when I leave work"), { where: "work", on: "leave" });
  assert.deepEqual(placeFromWhen("as soon as I get back home"), { where: "home", on: "arrive" });
  assert.equal(placeFromWhen("at 5pm"), null);
  assert.equal(placeFromWhen("tomorrow 9am"), null);
});

test("the verb in where, or a radius the model dropped, is taken from the user's words", async () => {
  assert.deepEqual(placeInText("when I leave work remind me to buy milk"), { where: "work", on: "leave" });
  assert.deepEqual(placeInText("remind me to call the vet when I leave here, thanks"), { where: "here", on: "leave" });
  assert.deepEqual(placeInText("next time I'm at Tesco remind me to get batteries"), { where: "Tesco", on: "arrive" });
  assert.equal(placeInText("remind me at 5 to call Dana"), null);
  assert.equal(radiusInText("water the plants when I get back home, within 500 metres"), " within 500 metres");
  assert.equal(radiusInText("remind me within 5 minutes"), null);
  const t = setup({ hits: (q) => (q === "Costco" ? [place("Costco", 53.79, -1.6, { sizeM: 200 })] : []) });
  // The 9B sent where "leave" for "when I leave work"; "work" isn't saved here, so it asks for that address.
  await assert.rejects(t.text("set_reminder", { text: "buy milk", where: "leave", on: "leave" }, "when I leave work remind me to buy milk"), /Work isn't saved yet/);
  await assert.rejects(t.text("set_reminder", { text: "buy milk", where: "leave" }, "remind me to buy milk"), /"leave" isn't a place/);
  const v = await t.text("set_reminder", { text: "buy batteries", where: "leave Costco" });
  assert.match(v, /when you leave Costco/);
  const r = await t.text("set_reminder", { text: "get tyres", where: "Costco" }, "remind me to get tyres when I'm at Costco, within 500 m");
  assert.match(r, /within 500 m/);
  t.done();
});

test("chains: the nearest branch; different places close together are asked about", () => {
  const ref = { lat: 53.8, lon: -1.55 };
  const near = place("Costco", 53.79, -1.6);
  const far = place("Costco", 53.6, -1.2);
  assert.equal(pickPlace("Costco", [far, near], ref, "metric").place, near);
  const fuel = place("Costco Gas", 53.7901, -1.6001, { type: "fuel" });
  assert.equal(pickPlace("Costco", [fuel, near], ref, "metric").place, near, "not the petrol station");
  const parkA = place("Roundhay Park", 53.802, -1.552);
  const parkB = place("Potternewton Park", 53.799, -1.545);
  assert.throws(() => pickPlace("the park", [parkA, parkB], ref, "metric"), /could be Roundhay Park .* or Potternewton Park .*Ask which one/);
  // Two branches about as close: the nearest, with a note.
  const twin = place("Costco", 53.807, -1.545);
  const r = pickPlace("Costco", [twin, place("Costco", 53.795, -1.556)], ref, "metric");
  assert.equal(r.notes.length, 1);
  // No phone fix and no home: branches in different towns can't be told apart.
  assert.throws(() => pickPlace("Costco", [near, far], null, "metric"), /different areas/);
});

test("big venues get a bigger circle", () => {
  assert.equal(venueRadius(undefined), 150);
  assert.equal(venueRadius(40), 150);
  assert.equal(venueRadius(300), 360);
  assert.equal(venueRadius(5000), 1000);
});

test("home from memory only when it looks like an address", () => {
  assert.equal(addressFromMemory("home", ["User lives at 12 Main St, Leeds LS1"]), "12 Main St, Leeds LS1");
  assert.equal(addressFromMemory("home", ["User lives in Leeds"]), null);
  assert.equal(addressFromMemory("work", ["Works at Google"]), null);
  assert.equal(addressFromMemory("work", ["Office address: 1 Park Row, LS1 5AB"]), "1 Park Row, LS1 5AB");
});

test("set_reminder at a place: stored with dueAt 0, never armed, listed and changed like any reminder", async () => {
  const t = setup({ hits: (q) => (q === "Costco" ? [place("Costco", 53.79, -1.6, { sizeM: 200 })] : []) });
  const out = await t.text("set_reminder", { text: "buy batteries", where: "Costco" });
  assert.match(out, /^Reminder set when you arrive at Costco.* \(within 260 m, on S21 FE\): buy batteries\./);
  const [r] = t.svc.pending();
  assert.equal(r.dueAt, 0);
  assert.equal(r.place?.deviceId, "s21");
  assert.equal(r.place?.on, "arrive");
  t.svc.sweep(); // dueAt 0 is not "overdue"
  assert.equal(t.fired.length, 0);
  assert.match(describeTimers(t.svc.pending()), /Reminder "buy batteries" — when you arrive at Costco/);
  // Change it to "every time I leave".
  const u = await t.text("update_timer", { target: "batteries", on: "leave", repeat: "always" });
  assert.match(u, /every time you leave Costco/);
  assert.equal(t.svc.get(r.id)?.place?.every, true);
  // A time instead: a timed reminder again.
  await t.text("update_timer", { target: "batteries", when: "in 20 minutes" });
  const timed = t.svc.get(r.id)!;
  assert.equal(timed.place, undefined);
  assert.ok(timed.dueAt > Date.now());
  t.done();
});

test("set_reminder: 'when I get home' in when, home unknown → ask for the address; once given it's saved", async () => {
  const t = setup({ hits: (q) => (q === "12 Main St, Leeds" ? [place("12 Main St", HOME_PT.lat, HOME_PT.lon)] : []) });
  await assert.rejects(t.text("set_reminder", { text: "take the bins out", when: "when I get home" }), /Home isn't saved yet\. Ask the user for their home address, then call again with where "home: <address>"/);
  const out = await t.text("set_reminder", { text: "take the bins out", where: "home: 12 Main St, Leeds" });
  assert.match(out, /when you arrive at Home .*Saved as home for next time\./);
  assert.deepEqual({ lat: loadPlaces(t.db).home?.lat, lon: loadPlaces(t.db).home?.lon }, HOME_PT);
  const again = await t.text("set_reminder", { text: "water the plants", when: "next time I get home" });
  assert.match(again, /when you arrive at Home/);
  t.done();
});

test("set_reminder at a place refuses what could never go off", async () => {
  const bg = setup({ phone: phone({ background: false }) });
  await assert.rejects(bg.text("set_reminder", { text: "x", where: "here" }), /only lets Argus use location while the app is open.*"Allow all the time"/);
  assert.equal(bg.svc.pending().length, 0);
  bg.done();
  const none = setup({ phone: null });
  await assert.rejects(none.text("set_reminder", { text: "x", where: "here" }), /need the Argus app on the phone/);
  none.done();
  // Known phone, offline: made, and it says so.
  const off = setup({ phone: null, last: true, hits: () => [place("Tesco", 53.8, -1.55)] });
  assert.match(await off.text("set_reminder", { text: "milk", where: "Tesco" }), /S21 FE isn't connected: it starts watching when it is\./);
  off.done();
});

test("'here' while there: an arrive reminder says it goes off next time; leave is fine", async () => {
  const t = setup({ phone: phone({ address: "4 Elm Grove, Leeds LS6, UK" }) });
  assert.equal(await t.text("set_reminder", { text: "lock the shed", where: "here", on: "leave" }), "Reminder set when you leave 4 Elm Grove (within 150 m, on S21 FE): lock the shed.");
  assert.match(await t.text("set_reminder", { text: "feed the cat", where: "here" }), /The phone is there now, so it goes off the next time they arrive\./);
  t.done();
});

test("placeFired: a one-off is done; a repeating one records when and ignores the same report twice", () => {
  const t = setup();
  const p = { name: "Home", lat: 1, lon: 2, radiusM: 150, on: "arrive" as const, deviceId: "s21" };
  const once = t.svc.create("reminder", "bins", 0, { place: p });
  const every = t.svc.create("reminder", "kettle", 0, { place: { ...p, every: true } });
  const at = Date.now() - 1000;
  assert.equal(t.svc.placeFired(once.id, at)?.id, once.id);
  assert.equal(t.svc.get(once.id), undefined, "one-off done");
  assert.equal(t.svc.placeFired(once.id, at), undefined, "second report ignored");
  assert.equal(t.svc.placeFired(every.id, at)?.place?.firedAt, at);
  assert.equal(t.svc.placeFired(every.id, at + 5000), undefined, "same event reported twice");
  assert.ok(t.svc.get(every.id), "repeating one stays");
  // Snooze on the notification: a timed copy, the place keeps being watched.
  const copy = t.svc.snooze(every.id, 10);
  assert.notEqual(copy.id, every.id);
  assert.equal(copy.place, undefined);
  assert.ok(t.svc.get(every.id)?.place);
  t.done();
});

test("phone_core_place status JSON", () => {
  const g = parsePhoneGeo('{"enabled":true,"background":false,"fix":{"lat":53.8,"lon":-1.5,"accuracyM":9,"at":5}}', "id", "S21");
  assert.deepEqual(g, { deviceId: "id", deviceName: "S21", enabled: true, background: false, fix: { lat: 53.8, lon: -1.5, at: 5, accuracyM: 9 } });
  assert.equal(parsePhoneGeo("Unknown tool", "id", "S21"), null);
});

test("parking: newest save wins, clear hides it, the tool says how long ago and how far", async () => {
  const db = new Db(":memory:");
  const store = new ParkingStore(db);
  const seen: (ParkingSpot | null)[] = [];
  store.onChange = (s) => seen.push(s);
  const now = Date.now();
  const spot: ParkingSpot = { lat: 53.8, lon: -1.55, at: now - 2 * 3600_000 - 5 * 60_000, note: "level 3, row F", address: "Trinity car park" };
  assert.equal(store.set(spot)?.note, "level 3, row F");
  assert.equal(store.set({ ...spot, at: spot.at - 1, note: "older" })?.note, "level 3, row F", "an older save from an offline phone loses");
  const tool = parkingTool({
    store,
    settings: () => ({ units: "metric" }) as never,
    phone: async () => phone({ fix: { lat: 53.803, lon: -1.55, at: Date.now() } }),
    park: async () => ({ lat: 1, lon: 1, at: Date.now() }),
  });
  const r = (await tool.run({ action: "find" }, ctx)) as { text: string; visual?: { kind: string; markers?: unknown[] } };
  assert.match(r.text, /^You parked 2 hours 5 minutes ago at Trinity car park \(level 3, row F\)\. It's 330 m from you\.$/);
  assert.equal(r.visual?.kind, "map");
  assert.equal(r.visual?.markers?.length, 2);
  assert.match(((await tool.run({ action: "clear" }, ctx)) as { text: string }).text, /cleared/);
  assert.equal(store.get(), null);
  assert.equal(store.set(spot), null, "the cleared record is newer than the old spot");
  assert.equal(seen.at(-1), null);
  assert.equal(ago(30_000), "just now");
  assert.equal(ago(26 * 3600_000), "1 day 2 hours ago");
  db.close();
});
