/**
 * Pure helpers for the map tools: coordinate parsing, Nominatim / Overpass / OSRM response parsing,
 * route simplification, distance & duration formatting. No network here (see ../geo.ts), so these
 * are unit-tested against recorded responses.
 */
import type { LatLon, MapMarker, MapVisual } from "@jarvis/protocol";

// ───────────────────────────── coordinates ─────────────────────────────

/** "48.85, 2.35" / "48.85 2.35" → {lat, lon}; null when it isn't a coordinate pair. */
export function parseLatLon(s: string): LatLon | null {
  const m = /^\s*\(?\s*(-?\d{1,3}(?:\.\d+)?)\s*[,;\s]\s*(-?\d{1,3}(?:\.\d+)?)\s*\)?\s*$/.exec(s);
  if (!m) return null;
  const lat = Number(m[1]);
  const lon = Number(m[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { lat, lon };
}

export const isHereWord = (s: string) => /^(here|home|me|my location|current location|my position|where i am|nearby|local)$/i.test(s.trim());

const R = 6371_008.8;
const rad = (d: number) => (d * Math.PI) / 180;

/** Great-circle distance in metres. */
export function haversine(a: LatLon, b: LatLon): number {
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export const round5 = (n: number) => Math.round(n * 1e5) / 1e5;

// ───────────────────────────── formatting ─────────────────────────────

export function fmtDistance(m: number, units: "metric" | "imperial"): string {
  if (units === "imperial") {
    const mi = m / 1609.344;
    if (mi < 0.2) return `${Math.round(m * 3.28084 / 10) * 10} ft`;
    return `${mi < 9.95 ? mi.toFixed(1) : Math.round(mi)} mi`;
  }
  if (m < 1000) return `${Math.max(10, Math.round(m / 10) * 10)} m`;
  const km = m / 1000;
  return `${km < 9.95 ? km.toFixed(1) : Math.round(km)} km`;
}

export function fmtTravelTime(s: number): string {
  const min = Math.max(1, Math.round(s / 60));
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const r = min % 60;
  return r ? `${h} h ${r} min` : `${h} h`;
}

export function googleMapsUrl(p: LatLon): string {
  return `https://www.google.com/maps/search/?api=1&query=${round5(p.lat)},${round5(p.lon)}`;
}

/**
 * What to search for when a street address isn't found as written, most exact first. OpenStreetMap often lacks the
 * house numbers of small-town streets: a real "123 X Dr, Town OH 43000" wasn't found, nor was the street retried, so
 * directions failed four times in a row and the Google link pointed at the town (2026-11-19). Not an address
 * (no house number first): just the text.
 */
export function addressFallbacks(text: string): { q: string; level: "exact" | "street" | "town" }[] {
  const s = text.trim().replace(/\s+/g, " ");
  const out: { q: string; level: "exact" | "street" | "town" }[] = [{ q: s, level: "exact" }];
  if (!/^\d+[A-Za-z]?\s+\S/.test(s)) return out;
  const noZip = s.replace(/[,\s]*\b\d{5}(?:-\d{4})?\s*$/, "").trim();
  const street = noZip.replace(/^\d+[A-Za-z]?\s+/, "");
  const town = street.includes(",") ? street.slice(street.indexOf(",") + 1).trim() : "";
  const add = (q: string, level: "exact" | "street" | "town") => {
    if (q && !out.some((o) => o.q.toLowerCase() === q.toLowerCase())) out.push({ q, level });
  };
  add(noZip, "exact");
  add(street, "street");
  if (town) add(town, "town");
  return out;
}

/** An end of a route: coordinates, or the address as typed (Google Maps finds addresses OpenStreetMap lacks). */
export type RouteEnd = LatLon & { address?: string };

export function googleDirectionsUrl(from: RouteEnd, to: RouteEnd, mode: "driving" | "walking" | "cycling"): string {
  const end = (e: RouteEnd) => e.address ?? `${round5(e.lat)},${round5(e.lon)}`;
  const p = new URLSearchParams({
    api: "1",
    origin: end(from),
    destination: end(to),
    travelmode: mode === "cycling" ? "bicycling" : mode,
  });
  return `https://www.google.com/maps/dir/?${p}`;
}

// ───────────────────────────── Nominatim ─────────────────────────────

export interface NominatimResult {
  lat: string;
  lon: string;
  display_name: string;
  name?: string;
  category?: string;
  type?: string;
  addresstype?: string;
  importance?: number;
  boundingbox?: [string, string, string, string];
}

export interface Place extends LatLon {
  name: string;
  /** Full address / display name. */
  address: string;
  /** "cafe", "city", "museum"… */
  type?: string;
  /** Half the diagonal of its bounding box, metres (how big the place is). */
  sizeM?: number;
}

export function parseNominatim(results: unknown): Place[] {
  if (!Array.isArray(results)) return [];
  const out: Place[] = [];
  for (const r of results as NominatimResult[]) {
    const lat = Number(r?.lat);
    const lon = Number(r?.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const display = String(r.display_name ?? "").trim();
    const name = (r.name && String(r.name).trim()) || display.split(",")[0]?.trim() || "Unnamed place";
    const type = r.type && r.type !== "yes" ? String(r.type).replace(/_/g, " ") : r.addresstype;
    const p: Place = { lat, lon, name, address: display, type };
    const bb = r.boundingbox?.map(Number);
    if (bb?.length === 4 && bb.every(Number.isFinite)) p.sizeM = Math.round(haversine({ lat: bb[0], lon: bb[2] }, { lat: bb[1], lon: bb[3] }) / 2);
    out.push(p);
  }
  return out;
}

/** Shorter address for chat: drop the name itself and the country tail when long. */
export function shortAddress(p: Place): string {
  const parts = p.address.split(",").map((s) => s.trim()).filter(Boolean);
  if (parts[0] === p.name) parts.shift();
  return parts.slice(0, 4).join(", ");
}

// ───────────────────────────── Overpass ─────────────────────────────

/** Category → Overpass tag filter(s). Values are anchored regexes or exact matches. */
export const NEARBY_CATEGORIES: Record<string, string[]> = {
  restaurant: ['["amenity"="restaurant"]'],
  cafe: ['["amenity"="cafe"]'],
  coffee: ['["amenity"="cafe"]'],
  bar: ['["amenity"~"^(bar|pub|biergarten)$"]'],
  pub: ['["amenity"="pub"]'],
  fast_food: ['["amenity"="fast_food"]'],
  ice_cream: ['["amenity"="ice_cream"]'],
  bakery: ['["shop"="bakery"]'],
  supermarket: ['["shop"="supermarket"]'],
  grocery: ['["shop"~"^(supermarket|convenience|greengrocer)$"]'],
  convenience: ['["shop"="convenience"]'],
  pharmacy: ['["amenity"="pharmacy"]'],
  hospital: ['["amenity"="hospital"]'],
  clinic: ['["amenity"~"^(clinic|doctors)$"]'],
  dentist: ['["amenity"="dentist"]'],
  vet: ['["amenity"="veterinary"]'],
  fuel: ['["amenity"="fuel"]'],
  ev_charging: ['["amenity"="charging_station"]'],
  parking: ['["amenity"="parking"]'],
  car_repair: ['["shop"="car_repair"]'],
  car_wash: ['["amenity"="car_wash"]'],
  atm: ['["amenity"="atm"]'],
  bank: ['["amenity"="bank"]'],
  post_office: ['["amenity"="post_office"]'],
  hotel: ['["tourism"~"^(hotel|motel|guest_house|hostel)$"]'],
  park: ['["leisure"="park"]'],
  playground: ['["leisure"="playground"]'],
  gym: ['["leisure"="fitness_centre"]'],
  museum: ['["tourism"="museum"]'],
  attraction: ['["tourism"~"^(attraction|viewpoint|zoo|theme_park|aquarium)$"]'],
  cinema: ['["amenity"="cinema"]'],
  library: ['["amenity"="library"]'],
  police: ['["amenity"="police"]'],
  toilets: ['["amenity"="toilets"]'],
  school: ['["amenity"~"^(school|college|university)$"]'],
  train_station: ['["railway"="station"]'],
  bus_stop: ['["highway"="bus_stop"]'],
  hardware: ['["shop"~"^(hardware|doityourself)$"]'],
  clothes: ['["shop"="clothes"]'],
  electronics: ['["shop"~"^(electronics|computer|mobile_phone)$"]'],
  bookshop: ['["shop"="books"]'],
};

/** Escape user text for use inside an Overpass regex string literal. */
export function overpassRegexLiteral(s: string): string {
  return s
    .replace(/[\\.*+?^${}()|[\]]/g, "\\$&")
    .replace(/"/g, '\\"')
    .slice(0, 60);
}

export function overpassQuery(o: { category?: string; name?: string; at: LatLon; radiusM: number; limit: number }): string {
  const around = `(around:${Math.round(o.radiusM)},${o.at.lat.toFixed(6)},${o.at.lon.toFixed(6)})`;
  const nameF = o.name ? `["name"~"${overpassRegexLiteral(o.name)}",i]` : "";
  const filters = o.category ? (NEARBY_CATEGORIES[o.category] ?? []) : [""];
  const sel = filters.map((f) => `nwr${f}${nameF}${around};`).join("");
  // `out center` gives ways/relations a centre point; fetch extra so distance sorting has room.
  return `[out:json][timeout:20];(${sel});out center tags ${Math.min(200, o.limit * 4)};`;
}

export interface OverpassElement {
  type: string;
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags?: Record<string, string>;
}

export interface NearbyPlace extends LatLon {
  name: string;
  distanceM: number;
  kind?: string;
  address?: string;
  hours?: string;
  cuisine?: string;
  website?: string;
  phone?: string;
}

export function parseOverpass(json: unknown, origin: LatLon, limit: number): NearbyPlace[] {
  const els = (json as { elements?: OverpassElement[] })?.elements;
  if (!Array.isArray(els)) return [];
  const seen = new Set<string>();
  const out: NearbyPlace[] = [];
  for (const e of els) {
    const lat = e.lat ?? e.center?.lat;
    const lon = e.lon ?? e.center?.lon;
    const t = e.tags ?? {};
    if (lat == null || lon == null) continue;
    const kindRaw = t.amenity ?? t.shop ?? t.tourism ?? t.leisure ?? t.railway ?? t.highway;
    const kind = kindRaw ? kindRaw.replace(/_/g, " ") : undefined;
    const name = t.name ?? t.brand ?? t.operator ?? (kind ? kind[0].toUpperCase() + kind.slice(1) : "Unnamed");
    const key = `${name.toLowerCase()}@${lat.toFixed(4)},${lon.toFixed(4)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const street = [t["addr:housenumber"], t["addr:street"]].filter(Boolean).join(" ");
    const address = [street, t["addr:city"]].filter(Boolean).join(", ") || undefined;
    out.push({
      lat,
      lon,
      name,
      kind,
      distanceM: haversine(origin, { lat, lon }),
      address,
      hours: t.opening_hours,
      cuisine: t.cuisine?.replace(/_/g, " ").replace(/;/g, ", "),
      website: t.website ?? t["contact:website"],
      phone: t.phone ?? t["contact:phone"],
    });
  }
  // Named places first at equal-ish distance: unnamed ones are rarely what people want.
  out.sort((a, b) => a.distanceM - b.distanceM);
  return out.slice(0, limit);
}

// ───────────────────────────── OSRM ─────────────────────────────

export type TravelMode = "driving" | "walking" | "cycling";

/**
 * Routing servers (keyless, public, best-effort):
 *  - driving: OSRM's demo server router.project-osrm.org — car profile only; usage policy: max 1 req/s,
 *    no heavy/bulk use, no SLA (it can be slow or down).
 *  - walking / cycling: FOSSGIS servers at routing.openstreetmap.de (the ones openstreetmap.org uses);
 *    the profile is chosen by the path prefix and the URL keeps "driving" by design. Same 1 req/s policy.
 */
export function osrmUrl(mode: TravelMode, from: LatLon, to: LatLon): string {
  const coords = `${from.lon.toFixed(6)},${from.lat.toFixed(6)};${to.lon.toFixed(6)},${to.lat.toFixed(6)}`;
  const q = "overview=full&geometries=geojson&steps=true&alternatives=false";
  if (mode === "driving") return `https://router.project-osrm.org/route/v1/driving/${coords}?${q}`;
  const prefix = mode === "walking" ? "routed-foot" : "routed-bike";
  return `https://routing.openstreetmap.de/${prefix}/route/v1/driving/${coords}?${q}`;
}

interface OsrmStep {
  distance: number;
  duration: number;
  name?: string;
  ref?: string;
  destinations?: string;
  maneuver: { type: string; modifier?: string; exit?: number };
}
interface OsrmRoute {
  distance: number;
  duration: number;
  geometry: { coordinates: [number, number][] };
  legs: { steps?: OsrmStep[]; summary?: string }[];
}

export interface RouteResult {
  distanceM: number;
  durationS: number;
  /** [lat, lon] pairs, simplified. */
  points: [number, number][];
  steps: string[];
  summary?: string;
}

function stepText(s: OsrmStep, units: "metric" | "imperial"): string | null {
  const road = s.name || s.ref || "";
  const onto = road ? ` onto ${road}` : "";
  const mod = s.maneuver.modifier ?? "";
  const dir = mod.replace("slight ", "slightly ").replace("sharp ", "sharp ");
  const dist = s.distance >= 20 ? ` (${fmtDistance(s.distance, units)})` : "";
  switch (s.maneuver.type) {
    case "depart":
      return `Start${road ? ` on ${road}` : ""}${dist}`;
    case "arrive":
      return `Arrive at the destination${mod === "left" || mod === "right" ? ` (on the ${mod})` : ""}`;
    case "turn":
    case "end of road":
      if (!mod || mod === "straight") return `Continue straight${onto}${dist}`;
      if (mod === "uturn") return `Make a U-turn${onto}${dist}`;
      return `Turn ${dir}${onto}${dist}`;
    case "fork":
      return `Keep ${dir || "ahead"} at the fork${onto}${dist}`;
    case "merge":
      return `Merge ${dir}${onto}${dist}`.replace("  ", " ");
    case "on ramp":
      return `Take the ramp${road ? ` to ${road}` : ""}${dist}`;
    case "off ramp":
      return `Take the exit${s.destinations ? ` towards ${s.destinations.split(",")[0]}` : onto}${dist}`;
    case "roundabout":
    case "rotary":
    case "roundabout turn":
      return `At the roundabout take the ${s.maneuver.exit ? ordinal(s.maneuver.exit) + " " : ""}exit${onto}${dist}`;
    case "new name":
    case "continue":
      return road && s.distance >= 200 ? `Continue on ${road}${dist}` : null;
    default:
      return null;
  }
}

function ordinal(n: number): string {
  const sfx = ["th", "st", "nd", "rd"];
  const v = n % 100;
  return n + (sfx[(v - 20) % 10] ?? sfx[v] ?? sfx[0]);
}

export function parseOsrm(json: unknown, units: "metric" | "imperial", maxSteps = 12): RouteResult | { error: string } {
  const j = json as { code?: string; message?: string; routes?: OsrmRoute[] };
  if (!j || j.code !== "Ok" || !j.routes?.length) {
    if (j?.code === "NoRoute") return { error: "No route found between those places (they may not be connected by road/path)." };
    if (j?.code === "NoSegment") return { error: "One of the places is too far from any road or path." };
    return { error: j?.message || `The routing service answered "${j?.code ?? "unknown"}".` };
  }
  const r = j.routes[0];
  const latlon: [number, number][] = (r.geometry?.coordinates ?? []).map(([lon, lat]) => [round5(lat), round5(lon)]);
  const steps: string[] = [];
  for (const leg of r.legs ?? []) for (const s of leg.steps ?? []) {
    const t = stepText(s, units);
    if (t) steps.push(t);
  }
  // Keep depart + the biggest manoeuvres + arrive when the list is long.
  let shown = steps;
  if (steps.length > maxSteps) shown = [...steps.slice(0, maxSteps - 2), `… ${steps.length - maxSteps + 1} more steps …`, steps[steps.length - 1]];
  return {
    distanceM: r.distance,
    durationS: r.duration,
    points: simplifyLine(latlon, 500),
    steps: shown,
    summary: r.legs?.map((l) => l.summary).filter(Boolean).join(", ") || undefined,
  };
}

// ───────────────────────────── simplification ─────────────────────────────

function perpDist(p: [number, number], a: [number, number], b: [number, number]): number {
  const [x, y] = p;
  const [x1, y1] = a;
  const [x2, y2] = b;
  const dx = x2 - x1;
  const dy = y2 - y1;
  if (dx === 0 && dy === 0) return Math.hypot(x - x1, y - y1);
  const t = Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(x - (x1 + t * dx), y - (y1 + t * dy));
}

function douglasPeucker(pts: [number, number][], eps: number): [number, number][] {
  if (pts.length < 3) return pts.slice();
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack: [number, number][] = [[0, pts.length - 1]];
  while (stack.length) {
    const [s, e] = stack.pop()!;
    let maxD = 0;
    let idx = -1;
    for (let i = s + 1; i < e; i++) {
      const d = perpDist(pts[i], pts[s], pts[e]);
      if (d > maxD) {
        maxD = d;
        idx = i;
      }
    }
    if (idx >= 0 && maxD > eps) {
      keep[idx] = 1;
      stack.push([s, idx], [idx, e]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

/** Douglas–Peucker with a growing tolerance until the line has ≤ maxPoints points. */
export function simplifyLine(pts: [number, number][], maxPoints: number): [number, number][] {
  if (pts.length <= maxPoints) return pts;
  let eps = 0.00002; // ~2 m
  let out = douglasPeucker(pts, eps);
  while (out.length > maxPoints) {
    eps *= 2;
    out = douglasPeucker(pts, eps);
  }
  return out;
}

// ───────────────────────────── visuals ─────────────────────────────

export function markersMap(title: string | undefined, markers: MapMarker[], caption?: string): MapVisual {
  const v: MapVisual = { kind: "map", markers, fit: markers.length > 1 };
  if (title) v.title = title;
  if (caption) v.caption = caption;
  if (markers.length === 1) {
    v.center = { lat: markers[0].lat, lon: markers[0].lon };
    v.zoom = 15;
  }
  return v;
}
