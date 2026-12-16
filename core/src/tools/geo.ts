/**
 * Map tools: find_place (Nominatim), nearby_places (Overpass), directions (OSRM).
 * Keyless public OpenStreetMap services — see data/net.ts for the politeness rules (UA, 1 req/s, cache).
 * Each attaches a map visual to the reply; the text result stays short for the model.
 */
import type { LatLon, MapMarker, MapVisual, Settings } from "@jarvis/protocol";
import { defineTool, ToolError, type ToolContext, type ToolDef } from "./types.ts";
import { truncate } from "../util/misc.ts";
import { fetchJson } from "./data/net.ts";
import { openStatus } from "./data/hours.ts";
import { systemZone, wallOf, type Ymd } from "../calendar/zone.ts";
import {
  fmtDistance,
  fmtTravelTime,
  addressFallbacks,
  googleDirectionsUrl,
  googleMapsUrl,
  isHereWord,
  markersMap,
  NEARBY_CATEGORIES,
  osrmUrl,
  overpassQuery,
  parseLatLon,
  parseNominatim,
  parseOsrm,
  parseOverpass,
  round5,
  shortAddress,
  haversine,
  type NearbyPlace,
  type Place,
  type TravelMode,
} from "./data/geo.ts";

const DAY = 24 * 3600_000;

/** Nominatim forward search, biased (not restricted) towards the user's home location. */
export async function searchPlaces(q: string, ctx: Pick<ToolContext, "signal" | "settings">, limit = 5): Promise<Place[]> {
  const p = new URLSearchParams({ q, format: "jsonv2", limit: String(limit), "accept-language": "en" });
  const home = ctx.settings().location;
  if (home) {
    // viewbox without bounded=1 only biases ranking, so "Paris" still finds Paris, France.
    p.set("viewbox", `${home.lon - 0.6},${home.lat + 0.6},${home.lon + 0.6},${home.lat - 0.6}`);
  }
  const { data } = await fetchJson<unknown>(`https://nominatim.openstreetmap.org/search?${p}`, {
    service: "OpenStreetMap search",
    signal: ctx.signal,
    timeoutMs: 12_000,
    ttlMs: DAY,
  });
  return parseNominatim(data);
}

export interface ResolvedPoint extends LatLon {
  label: string;
  /** The house (or street) wasn't on the map, so the point is the street's or the town's: the address as typed. */
  address?: string;
  approx?: "street" | "town";
  /** The map's own address for the point used instead (which street, which town). */
  found?: string;
}

/** "lat,lon" | "home"/"here"/omitted (→ settings.location) | a place name (→ Nominatim). */
export async function resolvePoint(input: string | undefined, ctx: Pick<ToolContext, "signal" | "settings">, what: string): Promise<ResolvedPoint> {
  const s = (input ?? "").trim();
  const ll = s ? parseLatLon(s) : null;
  if (ll) return { ...ll, label: `${round5(ll.lat)}, ${round5(ll.lon)}` };
  if (!s || isHereWord(s)) {
    const home = ctx.settings().location;
    if (!home)
      throw new ToolError(
        `No ${what} given and no home location is set. Ask the user, or get the phone's position with phone_location (if a phone is connected) and pass it as "lat,lon".`,
      );
    return { lat: home.lat, lon: home.lon, label: home.name };
  }
  const tries = addressFallbacks(s);
  // The town as typed ("Sometown" of "…, Sometown OH 43000"): a street or town hit elsewhere is the wrong place.
  const town = (tries.find((t) => t.level === "town")?.q.split(",")[0] ?? "").replace(/\s+[A-Za-z]{2}$/, "").trim().toLowerCase();
  for (const { q, level } of tries) {
    const hits = await searchPlaces(q, ctx, 1);
    if (!hits.length) continue;
    if (level === "exact") return { lat: hits[0].lat, lon: hits[0].lon, label: hits[0].name };
    if (town && !hits[0].address.toLowerCase().split(",").some((part) => part.trim() === town)) continue;
    return { lat: hits[0].lat, lon: hits[0].lon, label: hits[0].name, address: s, approx: level, found: hits[0].address };
  }
  throw new ToolError(`I couldn't find "${s}" on the map.`);
}

/** The line a route result adds when an end is only the street's or the town's point. */
export function approxNote(p: ResolvedPoint, what: string): string {
  if (!p.approx) return "";
  const where = p.found ? ` (${p.found.split(",").map((x) => x.trim()).filter(Boolean).slice(0, 4).join(", ")})` : "";
  return `\n(The map hasn't got "${p.address}" itself, so the ${what} on this map is ${p.approx === "street" ? "that street" : "the town"}${where}: distance and time are close, not exact. The Google Maps link uses the full address.)`;
}

const unitsOf = (s: Settings) => (s.units === "imperial" ? "imperial" : "metric");

// ───────────────────────────── find_place ─────────────────────────────

const findPlace = defineTool<{ query: string; limit?: number; show_map?: boolean }>({
  name: "find_place",
  description:
    "Look up a place or address on OpenStreetMap: name, address and coordinates, shown on a map in the chat (show_map=false for coordinates only). For categories near a point (\"coffee near me\") use nearby_places.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "e.g. \"Eiffel Tower\"" },
      limit: { type: "integer", description: "Default 3, max 8." },
      show_map: { type: "boolean", description: "Default true." },
    },
    required: ["query"],
  },
  risk: "safe",
  label: (a) => `Finding ${truncate(String(a.query ?? "a place"), 40)}`,
  timeoutMs: 20_000,
  async run(a, ctx) {
    const q = String(a.query ?? "").trim();
    if (!q) throw new ToolError("Empty place query.");
    const n = Math.max(1, Math.min(8, Math.round(a.limit ?? 3)));
    const places = await searchPlaces(q, ctx, n);
    if (!places.length) return `No places found for "${q}".`;
    const text =
      `Places matching "${q}":\n` +
      places.map((p, i) => `${i + 1}. ${p.name}${p.type ? ` (${p.type})` : ""} — ${shortAddress(p) || p.address} [${round5(p.lat)}, ${round5(p.lon)}]`).join("\n");
    if (a.show_map === false) return text;
    const markers: MapMarker[] = places.map((p) => ({ lat: p.lat, lon: p.lon, label: p.name, detail: shortAddress(p) || undefined, role: "place" }));
    const visual = markersMap(places.length === 1 ? places[0].name : `“${q}”`, markers);
    return { text: `${text}\n(Shown on a map in the chat.)`, visual };
  },
});

// ───────────────────────────── nearby_places ─────────────────────────────

/**
 * Overpass first (rich data: hours, cuisine…). The public instance is often "at capacity" (502), so on a
 * busy/timeout answer we try one community mirror, then fall back to a Nominatim search bounded to the
 * radius (it understands category words like "cafe"/"pharmacy", but has no opening hours).
 */
const OVERPASS: [string, number][] = [
  ["https://overpass-api.de/api/interpreter", 22_000],
  ["https://overpass.private.coffee/api/interpreter", 10_000],
];
const busy = (e: unknown) => e instanceof ToolError && /busy|rate-limit|didn't respond|HTTP 5\d\d/i.test(e.message);

async function overpass(query: string, signal: AbortSignal): Promise<unknown | null> {
  for (const [url, timeoutMs] of OVERPASS) {
    try {
      const { data } = await fetchJson<unknown>(url, {
        method: "POST",
        body: new URLSearchParams({ data: query }),
        service: "OpenStreetMap (Overpass)",
        signal,
        timeoutMs,
        ttlMs: 10 * 60_000,
      });
      return data;
    } catch (e) {
      if (signal.aborted || !busy(e)) throw e;
    }
  }
  return null;
}

/** Bounded Nominatim search as NearbyPlace[] (fallback when Overpass is unavailable). */
async function nominatimNearby(phrase: string, at: LatLon, radiusM: number, limit: number, signal: AbortSignal): Promise<NearbyPlace[]> {
  const dLat = radiusM / 111_320;
  const dLon = radiusM / (111_320 * Math.max(0.1, Math.cos((at.lat * Math.PI) / 180)));
  const p = new URLSearchParams({
    q: phrase,
    format: "jsonv2",
    limit: "40",
    bounded: "1",
    viewbox: `${at.lon - dLon},${at.lat + dLat},${at.lon + dLon},${at.lat - dLat}`,
    "accept-language": "en",
  });
  const { data } = await fetchJson<unknown>(`https://nominatim.openstreetmap.org/search?${p}`, { service: "OpenStreetMap search", signal, timeoutMs: 12_000, ttlMs: 10 * 60_000 });
  return parseNominatim(data)
    .map((pl) => ({ lat: pl.lat, lon: pl.lon, name: pl.name, kind: pl.type, address: shortAddress(pl) || undefined, distanceM: haversine(at, pl) }))
    .filter((pl) => pl.distanceM <= radiusM * 1.05)
    .sort((x, y) => x.distanceM - y.distanceM)
    .slice(0, limit);
}

/** "open, closes 9pm", "closed, opens 8am tomorrow", "open 24 hours" (hours.ts), or the raw tag when it can't be read. */
function hoursWords(raw: string | undefined, now: { day: Ymd; minute: number }): { words?: string; open?: boolean } {
  if (!raw) return {};
  const s = openStatus(raw, now.day, now.minute);
  if (!s) return { words: `hours: ${truncate(raw, 60)}` };
  const words = s.open ? (s.text === "open 24 hours" ? s.text : `open, ${s.text}`) : s.text === "closed" ? "closed" : `closed, ${s.text}`;
  return { words, open: s.open };
}

const nearbyPlaces = defineTool<{ category?: string; name?: string; near?: string; radius_m?: number; limit?: number; open_now?: boolean }>({
  name: "nearby_places",
  description:
    "Places of a category (or with a name, e.g. a chain) near a point, nearest first, on a map in the chat, with distance, address and whether open. For \"near me\" with a phone connected, pass phone_location's coordinates as near.",
  parameters: {
    type: "object",
    properties: {
      category: { type: "string", enum: Object.keys(NEARBY_CATEGORIES) },
      name: { type: "string", description: "Optional, e.g. \"Starbucks\"; works without a category." },
      near: { type: "string", description: "\"lat,lon\" or a place name. Omit for home." },
      radius_m: { type: "integer", description: "Metres, default 1500, max 10000." },
      limit: { type: "integer", description: "Default 8, max 20." },
      open_now: { type: "boolean" },
    },
  },
  risk: "safe",
  timeoutMs: 50_000,
  label: (a) => `Looking for ${a.name ? truncate(String(a.name), 24) : a.category ? String(a.category).replace(/_/g, " ") : "places"} nearby`,
  async run(a, ctx) {
    if (!a.category && !a.name?.trim()) throw new ToolError("Give a category or a name to search for.");
    const at = await resolvePoint(a.near, ctx, "location");
    const radiusM = Math.max(100, Math.min(10_000, Math.round(a.radius_m ?? 1500)));
    const limit = Math.max(1, Math.min(20, Math.round(a.limit ?? 8)));
    // open_now: look at more places, keep the ones whose hours say open (the place's own clock: assumed this PC's zone).
    const fetchN = a.open_now ? Math.min(40, limit * 3) : limit;
    const query = overpassQuery({ category: a.category, name: a.name?.trim() || undefined, at, radiusM, limit: fetchN });
    const data = await overpass(query, ctx.signal);
    const units = unitsOf(ctx.settings());
    const found = data != null ? parseOverpass(data, at, fetchN) : await nominatimNearby(a.name?.trim() || a.category!.replace(/_/g, " "), at, radiusM, fetchN, ctx.signal);
    const w = wallOf(Date.now(), systemZone());
    const now = { day: { y: w.y, m: w.m, d: w.d }, minute: w.hh * 60 + w.mm };
    const rated = found.map((p) => ({ p, h: hoursWords(p.hours, now) }));
    const places = (a.open_now ? rated.filter((x) => x.h.open === true) : rated).slice(0, limit);
    const unknown = a.open_now ? rated.filter((x) => x.h.open === undefined).length : 0;
    const what = a.name?.trim() || (a.category ?? "places").replace(/_/g, " ");
    const unknownNote = unknown ? `\n${unknown} more nearby have no opening hours Argus can read.` : "";
    if (!places.length)
      return a.open_now && found.length
        ? `None of the ${what} found within ${fmtDistance(radiusM, units)} of ${at.label} is known to be open now.${unknownNote}`
        : `No ${what} found within ${fmtDistance(radiusM, units)} of ${at.label}. Try a larger radius_m.`;
    const lines = places.map(({ p, h }, i) => {
      const extra = [p.kind && a.name ? p.kind : "", p.cuisine, p.address, h.words ?? ""].filter(Boolean).join("; ");
      return `${i + 1}. ${p.name} — ${fmtDistance(p.distanceM, units)}${extra ? ` (${extra})` : ""} [${round5(p.lat)}, ${round5(p.lon)}]`;
    });
    const markers: MapMarker[] = [
      { lat: at.lat, lon: at.lon, label: at.label, role: "you" },
      ...places.map(({ p, h }): MapMarker => ({ lat: p.lat, lon: p.lon, label: p.name, detail: [fmtDistance(p.distanceM, units), p.cuisine ?? p.kind, h.open !== undefined ? h.words : p.hours].filter(Boolean).join(" · "), role: "place" })),
    ];
    const visual: MapVisual = { ...markersMap(`${what[0].toUpperCase()}${what.slice(1)} ${a.open_now ? "open now " : ""}near ${at.label}`, markers), fit: true };
    delete visual.center;
    delete visual.zoom;
    return { text: `${what}${a.open_now ? " open now" : ""} near ${at.label} (nearest first):\n${lines.join("\n")}${unknownNote}\n(Shown on a map in the chat.)`, visual };
  },
});

// ───────────────────────────── directions ─────────────────────────────

const directions = defineTool<{ to: string; from?: string; mode?: TravelMode }>({
  name: "directions",
  description:
    "Route by car, on foot or by bike: distance, time, key turns and a map in the chat. Places can be names, addresses or \"lat,lon\". Times are typical, without live traffic.",
  parameters: {
    type: "object",
    properties: {
      to: { type: "string" },
      from: { type: "string", description: "Omit for home (or pass phone_location's coordinates)." },
      mode: { type: "string", enum: ["driving", "walking", "cycling"], description: "Default driving." },
    },
    required: ["to"],
  },
  risk: "safe",
  label: (a) => `Getting directions to ${truncate(String(a.to ?? ""), 36)}`,
  timeoutMs: 40_000,
  async run(a, ctx) {
    const mode: TravelMode = a.mode ?? "driving";
    const from = await resolvePoint(a.from, ctx, "starting point");
    const to = await resolvePoint(a.to, ctx, "destination");
    const units = unitsOf(ctx.settings());
    const { data } = await fetchJson<unknown>(osrmUrl(mode, from, to), {
      service: "The routing service",
      signal: ctx.signal,
      timeoutMs: 20_000,
      ttlMs: 10 * 60_000,
      okStatuses: [400], // OSRM answers NoRoute/InvalidQuery with 400 + a JSON body
    });
    const r = parseOsrm(data, units);
    if ("error" in r) throw new ToolError(r.error);
    const verb = mode === "walking" ? "walk" : mode === "cycling" ? "ride" : "drive";
    const head = `${from.label} → ${to.label}: ${fmtDistance(r.distanceM, units)}, about ${fmtTravelTime(r.durationS)} ${verb}${r.summary ? ` via ${r.summary}` : ""}.`;
    const visual: MapVisual = {
      kind: "map",
      title: `${truncate(from.label, 40)} → ${truncate(to.label, 40)}`,
      markers: [
        { lat: from.lat, lon: from.lon, label: from.label, role: "origin" },
        { lat: to.lat, lon: to.lon, label: to.label, role: "destination" },
      ],
      route: { points: r.points, distanceM: Math.round(r.distanceM), durationS: Math.round(r.durationS), mode, steps: r.steps },
      fit: true,
      caption: `Typical ${mode} time, no live traffic · routing by OSRM`,
    };
    return {
      text: `${head}\nSteps:\n${r.steps.map((s) => `- ${s}`).join("\n")}\nGoogle Maps: ${googleDirectionsUrl(from, to, mode)}\n(Route shown on a map in the chat.)${approxNote(from, "start")}${approxNote(to, "destination")}`,
      visual,
    };
  },
});

export const geoTools: ToolDef[] = [findPlace, nearbyPlaces, directions] as ToolDef[];
export { googleMapsUrl };
