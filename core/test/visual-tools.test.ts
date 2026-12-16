/**
 * Visual answers + data tools. Network responses are recorded fixtures (test/fixtures/visual/*.json,
 * captured from the live services); fetch is stubbed, nothing touches the network.
 */
import "./virtual-time.ts";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { ChartVisual, MapVisual, CardVisual, ChatMessage, Settings, ToolCallView } from "@jarvis/protocol";
import { addressFallbacks, fmtDistance, fmtTravelTime, haversine, overpassQuery, parseLatLon, parseNominatim, parseOsrm, parseOverpass, simplifyLine } from "../src/tools/data/geo.ts";
import { calculate, convert, evaluate } from "../src/tools/data/calc.ts";
import { cardVisual, chartVisual, checklistVisual, diagramVisual, quizVisual, tableVisual, timelineVisual } from "../src/tools/data/visuals.ts";
import { clearDataCache } from "../src/tools/data/net.ts";
import { guardDeps } from "../src/tools/web/guard.ts";
import { geoTools } from "../src/tools/geo.ts";
import { knowledgeTools, wikiCard } from "../src/tools/knowledge.ts";
import { visualTools } from "../src/tools/visual.ts";
import { weatherChart, type Forecast } from "../src/tools/web/weather.ts";
import { imageVisual, MAX_SHOWN_IMAGE, ToolRegistry, ToolRunner, type TurnToolState } from "../src/tools/runner.ts";
import type { ToolContext, ToolDef, ToolResult } from "../src/tools/types.ts";
import { defaultSettings } from "../src/settings.ts";
import { createLogger } from "../src/util/log.ts";
import { ChatEngine, type ChatDeps } from "../src/chat.ts";
import { Db } from "../src/db.ts";

const FIX = path.join(import.meta.dirname, "fixtures", "visual");
const fixture = (f: string) => fs.readFileSync(path.join(FIX, f), "utf8");
const json = (f: string) => JSON.parse(fixture(f));

// ───────────────────────────── fetch stub ─────────────────────────────

type Route = { match: RegExp; body: string; status?: number };
let routes: Route[] = [];
const seen: { url: string; ua: string | null; body?: string }[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  const headers = new Headers(init?.headers);
  seen.push({ url, ua: headers.get("User-Agent"), body: init?.body ? String(init.body) : undefined });
  const r = routes.find((x) => x.match.test(url));
  if (!r) throw new Error(`unexpected fetch in test: ${url}`);
  return new Response(r.body, { status: r.status ?? 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;
after(() => {
  globalThis.fetch = realFetch;
});

const settings: Settings = { ...defaultSettings(), units: "metric", location: { name: "Paris", lat: 48.8566, lon: 2.3522 } };
function ctx(over: Partial<ToolContext> = {}): ToolContext {
  return {
    conversationId: "c",
    callId: "k",
    signal: new AbortController().signal,
    log: createLogger("test"),
    dataDir: ".",
    settings: () => settings,
    voice: false,
    services: {},
    ...over,
  };
}
const tool = (name: string): ToolDef => [...geoTools, ...knowledgeTools, ...visualTools].find((t) => t.name === name)!;
const asResult = (r: string | ToolResult): ToolResult => (typeof r === "string" ? { text: r } : r);

// ───────────────────────────── pure parsing ─────────────────────────────

test("parseLatLon accepts pairs and rejects names / out-of-range", () => {
  assert.deepEqual(parseLatLon("48.85, 2.35"), { lat: 48.85, lon: 2.35 });
  assert.deepEqual(parseLatLon("(-33.9 151.2)"), { lat: -33.9, lon: 151.2 });
  assert.equal(parseLatLon("Paris"), null);
  assert.equal(parseLatLon("91, 10"), null);
});

test("Nominatim fixture → places", () => {
  const p = parseNominatim(json("nominatim.json"));
  assert.ok(p.length >= 1);
  assert.equal(p[0].name, "Eiffel Tower");
  assert.ok(Math.abs(p[0].lat - 48.858) < 0.01 && Math.abs(p[0].lon - 2.294) < 0.01);
  assert.match(p[0].address, /Paris/);
  assert.deepEqual(parseNominatim({ error: "x" }), []);
});

test("Overpass query is escaped and the fixture parses nearest-first", () => {
  const q = overpassQuery({ category: "cafe", name: 'Joe"s (.*)', at: { lat: 48.85837, lon: 2.294481 }, radiusM: 600, limit: 6 });
  assert.match(q, /^\[out:json\]/);
  assert.match(q, /nwr\["amenity"="cafe"\]\["name"~"Joe\\"s \\\(\\\.\\\*\\\)",i\]\(around:600,48\.858370,2\.294481\);/);
  const origin = { lat: 48.85837, lon: 2.294481 };
  const places = parseOverpass(json("overpass.json"), origin, 5);
  assert.equal(places.length, 5);
  for (let i = 1; i < places.length; i++) assert.ok(places[i].distanceM >= places[i - 1].distanceM);
  assert.ok(places.every((p) => p.name && p.distanceM < 700));
  assert.deepEqual(parseOverpass({ remark: "runtime error" }, origin, 5), []);
});

test("OSRM fixture → distance, time, simplified route, readable steps", () => {
  const r = parseOsrm(json("osrm.json"), "metric");
  assert.ok(!("error" in r));
  if ("error" in r) return;
  assert.ok(r.distanceM > 3000 && r.distanceM < 6000);
  assert.ok(r.durationS > 300);
  assert.ok(r.points.length >= 2 && r.points.length <= 500);
  // [lat, lon] order (Paris: lat ≈ 48.8, lon ≈ 2.3)
  assert.ok(r.points.every(([lat, lon]) => lat > 48 && lat < 49 && lon > 2 && lon < 3));
  assert.match(r.steps[0], /^Start/);
  assert.match(r.steps.at(-1)!, /^Arrive/);
  const foot = parseOsrm(json("osrm-foot.json"), "imperial");
  assert.ok(!("error" in foot));
  assert.deepEqual(parseOsrm({ code: "NoRoute", message: "Impossible route between points", routes: [] }, "metric"), {
    error: "No route found between those places (they may not be connected by road/path).",
  });
});

test("route simplification keeps the ends and respects the cap", () => {
  const line: [number, number][] = Array.from({ length: 3000 }, (_, i) => [48 + i * 1e-4, 2 + Math.sin(i / 50) * 1e-2]);
  const s = simplifyLine(line, 500);
  assert.ok(s.length <= 500 && s.length > 10);
  assert.deepEqual(s[0], line[0]);
  assert.deepEqual(s.at(-1), line.at(-1));
});

test("distance / duration formatting", () => {
  assert.equal(fmtDistance(850, "metric"), "850 m");
  assert.equal(fmtDistance(4306, "metric"), "4.3 km");
  assert.equal(fmtDistance(16093, "imperial"), "10 mi");
  assert.equal(fmtTravelTime(634), "11 min");
  assert.equal(fmtTravelTime(5400), "1 h 30 min");
  assert.ok(Math.abs(haversine({ lat: 51.5, lon: -0.12 }, { lat: 48.85, lon: 2.35 }) - 342_000) < 5000);
});

// ───────────────────────────── calculator ─────────────────────────────

test("calculator: arithmetic, precedence, functions, percent", () => {
  assert.equal(evaluate("2 + 3 * 4"), 14);
  assert.equal(evaluate("2^3^2"), 512);
  assert.equal(evaluate("-(2+3)*2"), -10);
  assert.equal(evaluate("sqrt(16) + abs(-2)"), 6);
  assert.equal(evaluate("15% of 80"), 12);
  assert.equal(evaluate("200 * 15%"), 30);
  assert.equal(evaluate("5!"), 120);
  assert.equal(evaluate("10 mod 3"), 1);
  assert.equal(evaluate("1,000,000 / 4"), 250000);
  assert.equal(evaluate("round(pi, 2)"), 3.14);
  assert.equal(evaluate("2(3+4)"), 14);
  assert.throws(() => evaluate("process.exit()"), /Unknown name|Unexpected/);
  assert.throws(() => evaluate("2 +"), /end of expression/);
  assert.throws(() => evaluate("constructor"), /Unknown name/);
  assert.throws(() => evaluate("constructor(1)"), /Unknown name/);
  assert.throws(() => evaluate("__proto__"), /Unknown name/);
  assert.equal(calculate("0.1 + 0.2").text, "0.1 + 0.2 = 0.3");
});

test("unit conversion", () => {
  assert.ok(Math.abs(convert(5, "km", "mi").value - 3.10686) < 1e-4);
  assert.equal(Math.round(convert(212, "F", "C").value), 100);
  assert.equal(calculate("72 f to c").text, "72 °F = 22.22222222 °C");
  assert.equal(calculate("1.5 GiB to MB").text, "1.5 GiB = 1,610.612736 MB");
  assert.equal(calculate("60 mph to km/h").text, "60 mph = 96.56064 km/h");
  assert.equal(calculate("12 in in cm").text, "12 in = 30.48 cm");
  assert.throws(() => convert(1, "kg", "m"), /Can't convert mass/);
});

// ───────────────────────────── visual normalizers ─────────────────────────────

test("visual normalizers clamp, coerce and reject junk", () => {
  const c = chartVisual({ type: "line", labels: ["Mon", "Tue", "Wed"], series: [{ name: "Temp", values: [1, "2.5", "n/a"] }, { name: "Empty", values: [] }], unit: "°C" });
  assert.deepEqual(c.series, [{ name: "Temp", values: [1, 2.5, null] }]);
  assert.throws(() => chartVisual({ labels: [], series: [] }), /labels/);

  const t = tableVisual({ columns: ["Plan", "Price"], rows: [["Basic", "$5"], ["Pro", "$12.50"], ["", ""]] });
  assert.equal(t.rows.length, 2);
  assert.deepEqual(t.align, ["left", "right"]);

  const card = cardVisual({ title: "X", image_url: "javascript:alert(1)", links: [{ url: "http://ok.example/a" }, { label: "bad", url: "file:///c:/x" }], facts: [{ label: "A", value: "" }] });
  assert.equal(card.image, undefined);
  assert.deepEqual(card.links, [{ label: "ok.example", url: "http://ok.example/a" }]);
  assert.equal(card.facts, undefined);
  assert.equal(cardVisual({ title: "Y", image_url: "http://insecure.example/i.png" }).image, undefined, "images must be https");

  assert.equal(timelineVisual({ items: [{ date: "1815", title: "Born" }, { title: "" }] }).items.length, 1);
  assert.equal(checklistVisual({ style: "checklist", items: ["Passport", { text: "Charger", done: true }] }).items[1].done, true);
  const d = diagramVisual({ nodes: [{ id: "a", label: "Start" }], edges: [{ from: "a", to: "b" }, { from: "a", to: "a" }] });
  assert.equal(d.nodes.length, 2, "undeclared edge endpoints become nodes");
  assert.equal(d.edges.length, 1, "self-loops dropped");
  assert.throws(() => quizVisual({ question: "?", options: ["a", "b"], answer: 2 }), /0-based/);
});

test("weather chart from an Open-Meteo forecast", () => {
  const time = Array.from({ length: 48 }, (_, i) => `2026-11-18T${String(i % 24).padStart(2, "0")}:00`.replace(/T(\d\d)/, (_m, h) => `T${h}`));
  const f: Forecast = {
    current: { time: "2026-11-18T09:15", temperature_2m: 11.4, apparent_temperature: 9, relative_humidity_2m: 80, weather_code: 3, wind_speed_10m: 10, is_day: 1 },
    hourly: { time, temperature_2m: time.map((_, i) => 8 + (i % 24) / 3), precipitation_probability: time.map(() => 50) },
  };
  const v = weatherChart("Paris", f, "metric")!;
  assert.equal(v.kind, "chart");
  assert.equal(v.type, "area");
  assert.equal(v.labels[0], "9am");
  assert.ok(v.labels.length >= 4);
  assert.match(v.title!, /Paris · 11°C, overcast/);
  assert.match(v.caption!, /rain chance up to 50%/);
});

// ───────────────────────────── tools end-to-end (stubbed fetch) ─────────────────────────────

test("find_place → map visual; polite User-Agent", async () => {
  clearDataCache();
  routes = [{ match: /nominatim\.openstreetmap\.org\/search/, body: fixture("nominatim.json") }];
  seen.length = 0;
  const r = asResult(await tool("find_place").run({ query: "Eiffel Tower" }, ctx()));
  const v = r.visual as MapVisual;
  assert.equal(v.kind, "map");
  assert.equal(v.markers![0].label, "Eiffel Tower");
  assert.match(r.text, /Eiffel Tower/);
  assert.match(seen[0].ua!, /^Argus\/1\.\d+ \(personal/);
  assert.match(seen[0].url, /viewbox=/, "biased towards home");
  // cached: the second call doesn't refetch
  await tool("find_place").run({ query: "Eiffel Tower" }, ctx());
  assert.equal(seen.length, 1);
  const noMap = asResult(await tool("find_place").run({ query: "Eiffel Tower", show_map: false }, ctx()));
  assert.equal(noMap.visual, undefined);
});

test("nearby_places with explicit coordinates → you + places on the map", async () => {
  clearDataCache();
  routes = [{ match: /overpass/, body: fixture("overpass.json") }];
  seen.length = 0;
  const r = asResult(await tool("nearby_places").run({ category: "cafe", near: "48.85837,2.294481", radius_m: 600, limit: 4 }, ctx()));
  const v = r.visual as MapVisual;
  assert.equal(v.markers!.length, 5);
  assert.equal(v.markers![0].role, "you");
  assert.equal(v.fit, true);
  assert.match(r.text, /^cafe near 48\.85837, 2\.29448/);
  assert.match(decodeURIComponent(seen[0].body!.replace(/\+/g, " ")), /\["amenity"="cafe"\]/);
});

test("nearby_places falls back to the Overpass mirror when the main server is at capacity", async () => {
  clearDataCache();
  routes = [
    { match: /overpass-api\.de/, body: "at capacity", status: 502 },
    { match: /overpass\.private\.coffee/, body: fixture("overpass.json") },
  ];
  const r = asResult(await tool("nearby_places").run({ category: "cafe", near: "48.85837,2.294481", radius_m: 600 }, ctx()));
  assert.ok((r.visual as MapVisual).markers!.length > 1);
});

test("directions: home → coordinates, route visual with steps", async () => {
  clearDataCache();
  routes = [{ match: /router\.project-osrm\.org\/route\/v1\/driving\/2\.352200,48\.856600;2\.337644,48\.860611/, body: fixture("osrm.json") }];
  const r = asResult(await tool("directions").run({ to: "48.860611,2.337644" }, ctx()));
  const v = r.visual as MapVisual;
  assert.equal(v.route!.mode, "driving");
  assert.ok(v.route!.points.length > 2);
  assert.equal(v.markers![0].role, "origin");
  assert.equal(v.markers![0].label, "Paris");
  assert.match(r.text, /Paris → 48\.86061, 2\.33764: 4\.3 km, about 11 min drive/);
  assert.match(r.text, /google\.com\/maps\/dir\/\?api=1/);
  // walking uses the FOSSGIS foot server
  routes = [{ match: /routing\.openstreetmap\.de\/routed-foot\/route\/v1\/driving\//, body: fixture("osrm-foot.json") }];
  const w = asResult(await tool("directions").run({ from: "48.85837,2.294481", to: "48.860611,2.337644", mode: "walking" }, ctx()));
  assert.equal((w.visual as MapVisual).route!.mode, "walking");
  // no home + no from → actionable error mentioning phone_location
  await assert.rejects(tool("directions").run({ to: "48.86,2.33" }, ctx({ settings: () => ({ ...settings, location: undefined }) })), /phone_location/);
});

test("directions: a street address the map lacks falls back to the street, says so, and links Google to the full address", async () => {
  const street = (town: string) =>
    JSON.stringify([{ lat: "40.3", lon: "-83.3", name: "Example Drive", display_name: `Example Drive, ${town}, Bigg County, Ohio, United States` }]);
  assert.deepEqual(
    addressFallbacks("123 Example Dr, Sometown OH 43000").map((f) => `${f.level}: ${f.q}`),
    ["exact: 123 Example Dr, Sometown OH 43000", "exact: 123 Example Dr, Sometown OH", "street: Example Dr, Sometown OH", "town: Sometown OH"],
  );
  assert.deepEqual(addressFallbacks("Eiffel Tower"), [{ q: "Eiffel Tower", level: "exact" }], "not an address: searched as written");
  clearDataCache();
  routes = [
    { match: /nominatim.*search\?q=123/, body: "[]" },
    { match: /nominatim.*search\?q=Example\+Dr/, body: street("Sometown") },
    { match: /router\.project-osrm\.org\/route\/v1\/driving\//, body: fixture("osrm.json") },
  ];
  seen.length = 0;
  const r = asResult(await tool("directions").run({ from: "123 Example Dr, Sometown OH 43000", to: "48.860611,2.337644" }, ctx()));
  assert.equal(seen.filter((s) => /nominatim/.test(s.url)).length, 3, "full, without the ZIP, then the street");
  assert.match(r.text, /The map hasn't got "123 Example Dr, Sometown OH 43000" itself, so the start on this map is that street \(Example Drive, Sometown, Bigg County, Ohio\)/);
  assert.match(r.text, /origin=123\+Example\+Dr%2C\+Sometown\+OH\+43000&destination=48\.86061%2C2\.33764/);
  // A street of that name in another town (the search is only biased towards home) is never taken silently: the town
  // is tried next, and a town of that name elsewhere neither.
  clearDataCache();
  routes = [
    { match: /nominatim.*search\?q=123/, body: "[]" },
    { match: /nominatim.*search\?q=Example\+Dr/, body: street("Othertown") },
    { match: /nominatim.*search\?q=Sometown/, body: JSON.stringify([{ lat: "40.1", lon: "-83.4", name: "Sometown", display_name: "Sometown, Bigg County, Ohio, United States" }]) },
    { match: /router\.project-osrm\.org\/route\/v1\/driving\//, body: fixture("osrm.json") },
  ];
  const t = asResult(await tool("directions").run({ from: "123 Example Dr, Sometown OH 43000", to: "48.860611,2.337644" }, ctx()));
  assert.match(t.text, /the start on this map is the town \(Sometown, Bigg County, Ohio, United States\)/);
  clearDataCache();
  routes = [
    { match: /nominatim.*search\?q=123/, body: "[]" },
    { match: /nominatim.*search\?q=Example\+Dr/, body: street("Othertown") },
    { match: /nominatim.*search\?q=Sometown/, body: JSON.stringify([{ lat: "40.1", lon: "-89.4", name: "Sometown Road", display_name: "Sometown Road, Othertown, Illinois, United States" }]) },
  ];
  await assert.rejects(tool("directions").run({ from: "123 Example Dr, Sometown OH 43000", to: "48.86,2.33" }, ctx()), /couldn't find "123 Example Dr, Sometown OH 43000" on the map/);
  // Nothing found at any level: the same plain error as before.
  clearDataCache();
  routes = [{ match: /nominatim/, body: "[]" }];
  await assert.rejects(tool("directions").run({ from: "1 Nowhere Ln, Noplace", to: "48.86,2.33" }, ctx()), /couldn't find "1 Nowhere Ln, Noplace" on the map/);
});

test("wikipedia: summary → card; disambiguation falls back to search", async () => {
  clearDataCache();
  routes = [{ match: /page\/summary\/Ada_Lovelace/, body: fixture("wiki-summary.json") }];
  const r = asResult(await tool("wikipedia").run({ topic: "Ada Lovelace" }, ctx()));
  const card = r.visual as CardVisual;
  assert.equal(card.title, "Ada Lovelace");
  assert.match(card.image!.url, /^https:\/\/(upload|thumb)\.wikimedia\.org\//);
  assert.equal(card.links![0].label, "Wikipedia");
  routes = [
    { match: /page\/summary\/Mercury/, body: fixture("wiki-disambig.json") },
    { match: /w\/api\.php/, body: fixture("wiki-search.json") },
    { match: /page\/summary\/Ada_Lovelace/, body: fixture("wiki-summary.json") },
  ];
  const d = asResult(await tool("wikipedia").run({ topic: "Mercury" }, ctx()));
  assert.match(d.text, /Other matches: Ada Lovelace Day/);
  assert.equal(wikiCard({ title: "X", coordinates: { lat: 1, lon: 2 } }, "en").links!.length, 2);
});

test("show_map geocodes place markers; show_chart returns a short result", async () => {
  clearDataCache();
  routes = [{ match: /nominatim/, body: fixture("nominatim.json") }];
  const r = asResult(await tool("show_map").run({ markers: [{ place: "Eiffel Tower" }, { label: "Louvre", lat: 48.8606, lon: 2.3376 }, { label: "Nowhere" }] }, ctx()));
  const v = r.visual as MapVisual;
  assert.equal(v.markers!.length, 2);
  assert.match(r.text, /couldn't place: Nowhere/);
  const c = asResult(await tool("show_chart").run({ labels: ["Q1", "Q2"], series: [{ name: "Sales", values: [3, 5] }] }, ctx()));
  assert.equal((c.visual as ChartVisual).type, "bar");
  assert.ok(c.text.length < 200);
  await assert.rejects(tool("show_quiz").run({ question: "?", options: ["a"], answer: 0 }, ctx()), /Invalid visual/);
});

test("show_card: Wikimedia images pass through, other hosts are embedded, failures drop the image", async () => {
  routes = [];
  const wm = asResult(await tool("show_card").run({ title: "A", image_url: "https://upload.wikimedia.org/x.jpg" }, ctx()));
  assert.equal((wm.visual as CardVisual).image!.url, "https://upload.wikimedia.org/x.jpg");
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  // Card images go through the guarded fetch (guard.ts): stub its one-request transport.
  const prev = guardDeps.request;
  guardDeps.request = async () => ({ status: 200, contentType: "image/png", body: new Uint8Array(png), truncated: false });
  try {
    const ok = asResult(await tool("show_card").run({ title: "B", image_url: "https://example.com/b.png" }, ctx()));
    assert.equal((ok.visual as CardVisual).image!.url, `data:image/png;base64,${png.toString("base64")}`);
    guardDeps.request = async () => ({ status: 200, contentType: "text/html", body: new TextEncoder().encode("<html>"), truncated: false });
    const bad = asResult(await tool("show_card").run({ title: "C", image_url: "https://example.org/page" }, ctx()));
    assert.equal((bad.visual as CardVisual).image, undefined);
    // An image URL on this PC or the home network is never fetched.
    let asked = 0;
    guardDeps.request = async (...a) => (asked++, prev(...a));
    const local = asResult(await tool("show_card").run({ title: "D", image_url: "https://192.168.1.1/logo.png" }, ctx()));
    assert.equal((local.visual as CardVisual).image, undefined);
    assert.equal(asked, 1, "the guarded transport refused it before connecting");
  } finally {
    guardDeps.request = prev;
  }
});

test("nearby_places falls back to a bounded Nominatim search when Overpass is down", async () => {
  clearDataCache();
  routes = [
    { match: /overpass/, body: "at capacity", status: 502 },
    { match: /nominatim.*bounded=1/, body: fixture("nominatim.json") },
  ];
  const r = asResult(await tool("nearby_places").run({ category: "attraction", near: "48.8584,2.2945", radius_m: 500 }, ctx()));
  const v = r.visual as MapVisual;
  assert.equal(v.markers![1].label, "Eiffel Tower");
});

// ───────────────────────────── runner + persistence ─────────────────────────────

function turnState(calls: ToolCallView[], events: ToolCallView[]): TurnToolState {
  return {
    conversationId: "c",
    messageId: "m",
    tier: "frontier",
    voice: false,
    signal: new AbortController().signal,
    calls,
    emit: (c) => events.push(c),
    confirm: async () => true,
  };
}

test("runner copies ToolResult.visual onto the ToolCallView it streams", async () => {
  const reg = new ToolRegistry(() => [], async () => ({ ok: true, result: "" }));
  reg.register(visualTools);
  const runner = new ToolRunner({ registry: reg, log: createLogger("t"), dataDir: ".", settings: () => settings, isGranted: () => false, services: {} });
  const calls: ToolCallView[] = [];
  const events: ToolCallView[] = [];
  const out = await runner.exec(turnState(calls, events), "show_table", { columns: ["A"], rows: [["1"]] }, "tc1");
  assert.ok(out.ok);
  assert.equal(calls[0].visual?.kind, "table");
  assert.equal(events.at(-1)!.visual?.kind, "table");
  assert.ok(!JSON.stringify(out.result.text).includes("visual"), "the model only sees the short text");
});

test("a tool's picture becomes an image visual for the chat; the model still gets it as an image (1.15)", async () => {
  const jpeg = "/9j/" + "A".repeat(2000);
  const shot: ToolDef = {
    name: "chrome",
    description: "test",
    parameters: { type: "object", properties: {} },
    risk: "safe",
    label: () => "Looking at your Chrome",
    run: async () => ({ text: "Screenshot of t2 · Example Domain (example.com)\nmore text", images: [{ base64: jpeg, mime: "image/jpeg" }] }),
  };
  const huge: ToolDef = { ...shot, name: "huge", run: async () => ({ text: "Big", images: [{ base64: "A".repeat(MAX_SHOWN_IMAGE + 1), mime: "image/png" }] }) };
  const two: ToolDef = { ...shot, name: "two", run: async () => ({ text: "Two", images: [{ base64: jpeg, mime: "image/jpeg" }, { base64: jpeg, mime: "image/jpeg" }] }) };
  const reg = new ToolRegistry(() => [], async () => ({ ok: true, result: "" }));
  reg.register([shot, huge, two]);
  const runner = new ToolRunner({ registry: reg, log: createLogger("t"), dataDir: ".", settings: () => settings, isGranted: () => false, services: {} });
  const calls: ToolCallView[] = [];
  const out = await runner.exec(turnState(calls, []), "chrome", {}, "tc1");
  assert.ok(out.ok);
  assert.deepEqual(calls[0]!.visual, { kind: "image", base64: jpeg, mime: "image/jpeg", alt: "Screenshot of Example Domain (example.com)" });
  assert.equal(out.result.images?.length, 1, "the model still sees the picture");
  // Too big to store with the chat, or more than one: the model only.
  const c2: ToolCallView[] = [];
  await runner.exec(turnState(c2, []), "huge", {}, "tc2");
  await runner.exec(turnState(c2, []), "two", {}, "tc3");
  assert.ok(c2.every((c) => !c.visual), JSON.stringify(c2.map((c) => c.visual?.kind)));
  assert.equal(imageVisual({ text: "x", images: [{ base64: jpeg, mime: "image/gif" as never }] }), undefined);
  const screen = imageVisual({ text: "Screenshot of the screen: 1920×1080. The image is attached.", images: [{ base64: jpeg, mime: "image/png" }] });
  assert.equal(screen?.alt, "Screenshot of the screen: 1920×1080.");
});

function stub<T = never>(o: object): T {
  return new Proxy(o, { get: (t, k) => (k in t ? (t as Record<PropertyKey, unknown>)[k] : () => undefined) }) as T;
}

test("visuals survive the persistence round-trip (conversations.get after the turn)", async () => {
  const db = new Db(":memory:");
  const reg = new ToolRegistry(() => [], async () => ({ ok: true, result: "" }));
  reg.register(visualTools);
  const log = createLogger("t");
  const runner = new ToolRunner({ registry: reg, log, dataDir: ".", settings: () => settings, isGranted: () => false, services: {} });
  let done!: (m: ChatMessage) => void;
  const finished = new Promise<ChatMessage>((r) => (done = r));
  const provider = {
    id: "local",
    async runTurn(_i: unknown, h: { exec(n: string, a: unknown, id?: string): Promise<unknown>; onDelta(d: string): void }) {
      await h.exec("show_chart", { type: "line", labels: ["Mon", "Tue"], series: [{ name: "High", values: [12, 14] }], unit: "°C", title: "Week" }, "call_1");
      h.onDelta("Warmer by Tuesday.");
      return { text: "Warmer by Tuesday." };
    },
  };
  const chat = new ChatEngine(
    stub<ChatDeps>({
      db,
      log,
      hub: stub({ emit: (ev: string, data: ChatMessage) => ev === "message.done" && done(data) }),
      settings: stub({ get: () => ({ ...settings, provider: "local", autonomy: "full" }) }),
      providers: { local: provider } as never,
      registry: reg,
      runner,
      memory: stub({ pinned: () => [], search: async () => [] }),
      extractor: stub({ schedule: () => {} }),
      devices: () => [],
      defaultModel: () => "jarvis",
      voice: () => null,
      fastComplete: async () => "Weather Week",
    }),
  );
  const { conversationId } = chat.send({ text: "chart the week" }, null);
  const live = await finished;
  assert.equal(live.toolCalls?.[0].visual?.kind, "chart");
  const stored = chat.get(conversationId).messages.find((m) => m.role === "assistant")!;
  await new Promise((r) => setTimeout(r, 50)); // let the auto-title finish before closing the db
  assert.deepEqual(stored.toolCalls![0].visual, {
    kind: "chart",
    type: "line",
    labels: ["Mon", "Tue"],
    series: [{ name: "High", values: [12, 14] }],
    unit: "°C",
    title: "Week",
  });
  chat.cancelAll();
  db.close();
});
