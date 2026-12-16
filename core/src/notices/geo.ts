/**
 * Geocoding and drive times for leave-time, on the same backends as the find_place / directions tools
 * (Nominatim, OSRM; cached and throttled by data/net.ts). OSRM gives typical times without live traffic.
 */
import type { LatLon, Settings } from "@jarvis/protocol";
import { searchPlaces } from "../tools/geo.ts";
import { fetchJson } from "../tools/data/net.ts";
import { osrmUrl, parseOsrm } from "../tools/data/geo.ts";
import type { RouteResult } from "./engine.ts";

/** An event's location → a point. Tries the whole text, then without the first part ("Dentist, 12 Main St" → "12 Main St"). */
export async function geocodePlace(place: string, signal: AbortSignal, settings: () => Settings): Promise<LatLon | null> {
  const tries = [place.trim()];
  const parts = place.split(",").map((p) => p.trim()).filter(Boolean);
  if (parts.length > 2) tries.push(parts.slice(1).join(", "));
  for (const q of tries) {
    const hits = await searchPlaces(q.slice(0, 200), { signal, settings }, 1);
    if (hits.length) return { lat: hits[0].lat, lon: hits[0].lon };
  }
  return null;
}

export async function driveTime(from: LatLon, to: LatLon, signal: AbortSignal): Promise<RouteResult | null> {
  const { data } = await fetchJson<unknown>(osrmUrl("driving", from, to), { service: "The routing service", signal, timeoutMs: 20_000, ttlMs: 4 * 60_000, okStatuses: [400] });
  const r = parseOsrm(data, "metric", 0);
  return "error" in r ? null : { durationS: r.durationS };
}
