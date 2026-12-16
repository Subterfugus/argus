/**
 * The weather's "here" (the phone's place on a phone turn when it's far from home, and in the briefing), any day up
 * to 16 ahead (`date`), and US National Weather Service alerts: in the answer, the widget, and the "severe weather
 * near home" notice (raised once per alert). fetch is stubbed: nothing touches the network.
 */
import "./virtual-time.ts";
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { Settings, WeatherVisual } from "@jarvis/protocol";
import { webTools, forecastDates } from "../src/tools/web.ts";
import { alertsLine, alertTime, inNwsArea, parseNwsAlerts, SevereWeatherWatch, type WeatherAlert } from "../src/tools/web/alerts.ts";
import { awayPlace, forgetPhoneFixes, phoneFixFor } from "../src/tools/web/here.ts";
import { formatDays, forecastUrl, weatherWidget, type Forecast } from "../src/tools/web/weather.ts";
import { clearDataCache } from "../src/tools/data/net.ts";
import { addDays, startOfDay, systemZone } from "../src/calendar/zone.ts";
import { today } from "../src/calendar/when.ts";
import { defaultSettings } from "../src/settings.ts";
import { createLogger } from "../src/util/log.ts";
import { ToolError, type ToolContext, type ToolResult } from "../src/tools/types.ts";

// Fictional test places: home in Denver, the phone in Chicago (far) or across Denver (near).
const HOME = { name: "Denver", lat: 39.7392, lon: -104.9903 };
const CHICAGO = { lat: 41.8781, lon: -87.6298 };
const NEAR = { lat: 39.68, lon: -104.94 };

const ymd = (d: { y: number; m: number; d: number }) => `${d.y}-${String(d.m).padStart(2, "0")}-${String(d.d).padStart(2, "0")}`;
const t0 = today(Date.now(), systemZone());
/** A 16-day Open-Meteo answer starting today (the tool reads dates against the real clock). */
function forecast(days = 16): Forecast {
  const time = Array.from({ length: days }, (_, i) => ymd(addDays(t0, i)));
  const hourT = time.slice(0, 2).flatMap((d) => Array.from({ length: 24 }, (_, h) => `${d}T${String(h).padStart(2, "0")}:00`));
  return {
    current: { time: `${time[0]}T10:00`, temperature_2m: 5, apparent_temperature: 2, relative_humidity_2m: 60, weather_code: 3, wind_speed_10m: 12, is_day: 1 },
    hourly: { time: hourT, temperature_2m: hourT.map(() => 5), precipitation_probability: hourT.map(() => 10), weather_code: hourT.map(() => 3) },
    daily: {
      time,
      weather_code: time.map((_, i) => (i === 10 ? 63 : 1)),
      temperature_2m_max: time.map((_, i) => 8 + i),
      temperature_2m_min: time.map((_, i) => i - 2),
      precipitation_probability_max: time.map((_, i) => (i === 10 ? 80 : 5)),
      precipitation_sum: time.map((_, i) => (i === 10 ? 6.2 : 0)),
      sunrise: time.map((d) => `${d}T07:05`),
      sunset: time.map((d) => `${d}T16:40`),
    },
  };
}

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "+00:00");
function nws(features: { id: string; event: string; severity: string; urgency?: string; ends?: string; status?: string; messageType?: string; instruction?: string }[]) {
  return {
    type: "FeatureCollection",
    features: features.map((f) => ({
      properties: { id: f.id, event: f.event, severity: f.severity, urgency: f.urgency ?? "Expected", headline: `${f.event} issued by NWS`, areaDesc: "Test County", ends: f.ends ?? iso(Date.now() + 6 * 3600_000), status: f.status ?? "Actual", messageType: f.messageType ?? "Alert", instruction: f.instruction ?? null },
    })),
  };
}

// ───────────── fetch stub ─────────────

type Route = { match: RegExp; body: unknown; status?: number };
let routes: Route[] = [];
const seen: { url: string; ua: string | null }[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  seen.push({ url, ua: new Headers(init?.headers).get("User-Agent") });
  const r = routes.find((x) => x.match.test(url));
  if (!r) throw new Error(`unexpected fetch in test: ${url}`);
  return new Response(typeof r.body === "string" ? r.body : JSON.stringify(r.body), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;
after(() => {
  globalThis.fetch = realFetch;
});
beforeEach(() => {
  clearDataCache();
  seen.length = 0;
  routes = [
    { match: /api\.open-meteo\.com/, body: forecast() },
    { match: /nominatim\.openstreetmap\.org\/reverse.*lat=41\.8781/, body: { address: { city: "Chicago", state: "Illinois", country_code: "us" } } },
    { match: /nominatim\.openstreetmap\.org\/reverse/, body: { address: { city: "Denver", state: "Colorado", country_code: "us" } } },
    { match: /api\.weather\.gov\/alerts\/active\?point=39\.7392,-104\.9903/, body: nws([{ id: "urn:a1", event: "Winter Storm Warning", severity: "Severe", ends: "2030-01-02T18:00:00-07:00", instruction: "Travel could be very difficult." }]) },
    { match: /api\.weather\.gov/, body: nws([]) },
  ];
});

const settings: Settings = { ...defaultSettings(), units: "metric", location: HOME };
function services(fix: { lat: number; lon: number } | null, ageMs = 60_000) {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    phonePosition: async () => {
      calls++;
      return fix ? { ...fix, at: Date.now() - ageMs } : null;
    },
  };
}
function ctx(over: Partial<ToolContext> = {}): ToolContext {
  return { conversationId: "c", callId: "k", signal: new AbortController().signal, log: createLogger("test"), dataDir: ".", settings: () => settings, voice: false, services: {}, ...over };
}
const weather = webTools.find((t) => t.name === "weather")!;
const run = async (args: Record<string, unknown>, c: ToolContext): Promise<ToolResult> => {
  const r = await weather.run(args as never, c);
  return typeof r === "string" ? { text: r } : r;
};

// ───────────── here ─────────────

test("weather 'here' on a phone turn: the phone's place when it's far from home, home when it's near", async () => {
  const far = services(CHICAGO);
  const r = await run({}, ctx({ source: "phone-voice", services: far }));
  assert.match(r.text, /^Chicago, Illinois \(where your phone is\) now/m);
  assert.equal((r.visual as WeatherVisual).place, "Chicago, Illinois");
  assert.ok(seen.some((s) => /open-meteo.*latitude=41\.8781/.test(s.url)));
  assert.ok(!seen.some((s) => /api\.weather\.gov.*39\.7392/.test(s.url)), "alerts for where the user is, not home");

  const near = services(NEAR);
  const h = await run({}, ctx({ source: "phone-text", services: near }));
  assert.match(h.text, /^Denver now/m);

  // A typed turn at this PC stays at home and never asks the phone.
  const pc = services(CHICAGO);
  assert.match((await run({}, ctx({ source: "desktop-text", services: pc }))).text, /^Denver now/m);
  assert.equal(pc.calls, 0);
  // "home" is home, even from the phone.
  assert.match((await run({ location: "home" }, ctx({ source: "phone-text", services: services(CHICAGO) }))).text, /^Denver now/m);
});

test("phone fixes: asked at most every 5 minutes, stale ones ignored, no phone → home", async () => {
  const s = services(CHICAGO);
  const sig = new AbortController().signal;
  assert.deepEqual(await phoneFixFor(s, sig), CHICAGO);
  assert.deepEqual(await phoneFixFor(s, sig), CHICAGO);
  assert.equal(s.calls, 1);
  forgetPhoneFixes(s);
  const old = services(CHICAGO, 2 * 3600_000);
  assert.equal(await phoneFixFor(old, sig), null, "a two-hour-old fix isn't here");
  assert.equal(await awayPlace({}, HOME, sig), null, "no phone");
  assert.equal(await awayPlace(services(null), HOME, sig), null);
  const noHome = await awayPlace(services(NEAR), null, sig);
  assert.equal(noHome?.name, "Denver, Colorado", "no home set: wherever the phone is");
});

test("coordinates are named for the widget (Nominatim reverse)", async () => {
  const r = await run({ location: "41.8781,-87.6298" }, ctx());
  assert.equal((r.visual as WeatherVisual).place, "Chicago, Illinois");
  assert.ok(seen.filter((s) => /nominatim|weather\.gov/.test(s.url)).every((s) => s.ua?.startsWith("Argus/") && !/@/.test(s.ua)), "generic User-Agent, no email");
});

// ───────────── days ahead ─────────────

test("date: any day up to 16 ahead, spans up to a week, refusals past that", async () => {
  const z = systemZone();
  const now = startOfDay(Date.now(), z) + 12 * 3600_000; // noon: before 04:00 "tomorrow" is the day that's starting
  assert.deepEqual(forecastDates("tomorrow", now, z), [ymd(addDays(t0, 1))]);
  assert.deepEqual(forecastDates("in 10 days", now, z), [ymd(addDays(t0, 10))]);
  assert.equal(forecastDates("this weekend", now, z).length >= 1, true);
  assert.throws(() => forecastDates("in 20 days", now, z), (e: Error) => e instanceof ToolError && /Forecasts reach 16 days ahead .*20 days away/.test(e.message));
  assert.throws(() => forecastDates("yesterday", now, z), /already passed/);
  assert.throws(() => forecastDates("someday", now, z), /Couldn't read "someday"/);

  const r = await run({ date: "in 10 days" }, ctx());
  assert.ok(seen.some((s) => /forecast_days=16/.test(s.url)));
  assert.match(r.text, /^Denver, forecast:\n\w{3}, \w{3} \d+: rain, high 18, low 8°C, 80% chance of rain \(6\.2 mm\) \(a rough guide this far ahead\)\./);
  const v = r.visual as WeatherVisual;
  assert.equal(v.days?.length, 1);
  assert.match(v.days![0]!.day, /^\w{3} \d+$/, "a day more than a week out carries its date");
  // Without a date: 4 days, as before.
  await run({}, ctx());
  assert.ok(seen.some((s) => /forecast_days=4/.test(s.url)));
  assert.match(forecastUrl(1, 2, "metric", 99), /forecast_days=16/);
});

test("formatDays and the widget's asked-for days", () => {
  const f = forecast();
  const d3 = ymd(addDays(t0, 3));
  assert.match(formatDays("X", f, "metric", [d3]), /high 11, low 1°C, little chance of rain\.$/);
  assert.equal(formatDays("X", f, "metric", ["1999-01-01"]), "");
  const v = weatherWidget("X", f, "metric", { dates: [d3, ymd(addDays(t0, 4))] })!;
  assert.deepEqual(v.days!.map((d) => d.high), [11, 12]);
  assert.equal(weatherWidget("X", f, "metric")!.days!.length, 3);
});

// ───────────── alerts ─────────────

test("NWS alerts: parsed, current and actual only, most severe first, one per kind; in the answer and the widget", async () => {
  const now = Date.now();
  const a = parseNwsAlerts(
    nws([
      { id: "1", event: "Wind Advisory", severity: "Moderate" },
      { id: "2", event: "Tornado Warning", severity: "Extreme", urgency: "Immediate" },
      { id: "3", event: "Tornado Warning", severity: "Extreme" },
      { id: "4", event: "Flood Watch", severity: "Severe", ends: iso(now - 60_000) },
      { id: "5", event: "Test Message", severity: "Minor", status: "Test" },
      { id: "6", event: "Frost Advisory", severity: "Minor", messageType: "Cancel" },
    ]),
    now,
  );
  assert.deepEqual(a.map((x) => x.event), ["Tornado Warning", "Wind Advisory"]);
  assert.deepEqual(parseNwsAlerts({ nope: 1 }), []);
  assert.equal(alertTime("2026-11-25T18:00:00-05:00"), "Wed 6pm");
  assert.equal(alertTime("2026-11-25T06:30:00-05:00"), "Wed 6:30am");
  assert.equal(alertsLine([]), "");
  assert.ok(inNwsArea(HOME.lat, HOME.lon) && inNwsArea(61.2, -149.9) && inNwsArea(21.3, -157.8));
  assert.ok(!inNwsArea(48.85, 2.35) && !inNwsArea(51.5, -0.12) && !inNwsArea(-33.9, 151.2));

  const r = await run({}, ctx());
  assert.match(r.text, /Alerts \(National Weather Service\): Winter Storm Warning until Wed 6pm \(Travel could be very difficult\)\./);
  assert.deepEqual((r.visual as WeatherVisual).alerts, [{ event: "Winter Storm Warning", until: "Wed 6pm", severe: true }]);
  assert.match((r.visual as WeatherVisual).caption!, /National Weather Service/);

  // Outside the US: no request at all.
  await run({ location: "48.85,2.35" }, ctx());
  assert.ok(!seen.some((s) => /weather\.gov.*48\.85/.test(s.url)));
  // NWS failing (or 400 "out of bounds") never fails the weather.
  clearDataCache();
  routes.unshift({ match: /api\.weather\.gov/, body: { title: "Invalid Parameter" }, status: 400 });
  const ok = await run({}, ctx());
  assert.doesNotMatch(ok.text, /Alerts/);
});

test("severe weather near home: raised once per alert and kind, Severe/Extreme only, tornadoes break through", async () => {
  let store: string | null = null;
  const raised: { key: string; title: string; importance: number; urgency: number; urgent?: boolean }[] = [];
  let alerts: WeatherAlert[] = [];
  const home: { lat: number; lon: number } | null = HOME;
  const w = new SevereWeatherWatch({
    home: () => home,
    raise: (n) => raised.push(n),
    store: { load: () => store, save: (j) => void (store = j) },
    fetch: async () => alerts,
  });
  const ends = iso(Date.now() + 3 * 3600_000);
  alerts = parseNwsAlerts(nws([{ id: "t1", event: "Tornado Warning", severity: "Extreme", urgency: "Immediate", ends, instruction: "Take shelter now." }, { id: "w1", event: "Wind Advisory", severity: "Moderate", ends }]));
  assert.equal((await w.check()).length, 1);
  assert.deepEqual(raised.map((r) => [r.key, r.title, r.importance, r.urgency, r.urgent]), [["weather:t1", "Severe weather near home: Tornado Warning", 5, 5, true]]);
  // The same alert, and an update of it under a new id: nothing new.
  alerts = parseNwsAlerts(nws([{ id: "t2", event: "Tornado Warning", severity: "Extreme", urgency: "Immediate", ends }]));
  assert.equal((await w.check()).length, 0);
  // A different severe alert: raised, not urgent.
  alerts = parseNwsAlerts(nws([{ id: "s1", event: "Winter Storm Warning", severity: "Severe", ends }]));
  await w.check();
  assert.equal(raised.length, 2);
  assert.equal(raised[1]!.urgent, undefined);
  assert.equal(raised[1]!.importance, 4);
  // Remembered across restarts (db meta), and pruned once expired.
  const w2 = new SevereWeatherWatch({ home: () => home, raise: (n) => raised.push(n), store: { load: () => store, save: (j) => void (store = j) }, fetch: async () => alerts });
  assert.equal((await w2.check()).length, 0);
  const w3 = new SevereWeatherWatch({ home: () => home, raise: (n) => raised.push(n), store: { load: () => store, save: (j) => void (store = j) }, fetch: async () => [], now: () => Date.now() + 4 * 3600_000 });
  await w3.check();
  assert.deepEqual(JSON.parse(store!), {});
  // No home, or a home outside the US: no request.
  let asked = 0;
  const off = new SevereWeatherWatch({ home: () => ({ lat: 51.5, lon: -0.12 }), raise: () => {}, store: { load: () => null, save: () => {} }, fetch: async () => (asked++, []) });
  await off.check();
  assert.equal(asked, 0);
});
