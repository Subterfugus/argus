/**
 * Where "here" is for the weather: the phone's position when the user is away from home. Asked of the newest
 * connected phone (Core.phonePosition → phone_location) on a phone or paired-PC turn and for the briefing, at
 * most every 5 minutes, with a short timeout; used only when it is fresh and more than FAR_M from home (or there
 * is no home). Near home the answer stays "home", labelled with the home's name.
 */
import type { LatLon } from "@jarvis/protocol";
import { fetchJson } from "../data/net.ts";
import { haversine } from "../data/geo.ts";

/** Further than this from home, "here" is the phone's place. */
export const FAR_M = 30_000;
/** A phone fix older than this isn't "here" any more. */
const FRESH_MS = 30 * 60_000;
const ASK_EVERY_MS = 5 * 60_000;

export interface PhonePositionSource {
  phonePosition?(signal: AbortSignal): Promise<{ lat: number; lon: number; at: number } | null>;
}

const asked = new WeakMap<object, { askedAt: number; fix: { lat: number; lon: number; at: number } | null }>();

/** The phone's fresh position, asked at most every 5 minutes per core (null without a phone or a fresh fix). */
export async function phoneFixFor(services: unknown, signal: AbortSignal, timeoutMs = 6000, now = Date.now()): Promise<LatLon | null> {
  const src = services as PhonePositionSource | null;
  if (!src || typeof src !== "object" || typeof src.phonePosition !== "function") return null;
  const last = asked.get(src);
  let fix = last && now - last.askedAt < ASK_EVERY_MS ? last.fix : undefined;
  if (fix === undefined) {
    fix = await src.phonePosition(AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])).catch(() => null);
    asked.set(src, { askedAt: now, fix });
  }
  return fix && now - fix.at < FRESH_MS ? { lat: fix.lat, lon: fix.lon } : null;
}

/** Test hook. */
export function forgetPhoneFixes(services: object): void {
  asked.delete(services);
}

interface NominatimReverse {
  address?: Record<string, string>;
  name?: string;
}

/** "Asheville, North Carolina" for a point (Nominatim reverse, cached an hour); null when it can't say. */
export async function placeName(at: LatLon, signal?: AbortSignal): Promise<string | null> {
  try {
    const p = new URLSearchParams({ format: "jsonv2", lat: at.lat.toFixed(4), lon: at.lon.toFixed(4), zoom: "10", "accept-language": "en" });
    const r = await fetchJson<NominatimReverse>(`https://nominatim.openstreetmap.org/reverse?${p}`, { service: "OpenStreetMap", timeoutMs: 3000, ttlMs: 3600_000, ...(signal ? { signal } : {}) });
    const a = r.data.address ?? {};
    const town = a.city ?? a.town ?? a.village ?? a.municipality ?? a.hamlet ?? a.county ?? r.data.name;
    if (!town) return null;
    const region = a.country_code === "us" ? a.state : a.country;
    return region && region !== town ? `${town}, ${region}` : town;
  } catch {
    return null;
  }
}

/**
 * The phone's place when it is far from home (or there's no home), else null (= use home). `name` is for the widget,
 * `label` for the text (it says the place is the phone's, and gives the position when Nominatim can't name it).
 */
export async function awayPlace(services: unknown, home: LatLon | null | undefined, signal: AbortSignal, timeoutMs = 6000): Promise<{ lat: number; lon: number; name: string; label: string } | null> {
  const fix = await phoneFixFor(services, signal, timeoutMs);
  if (!fix) return null;
  if (home && haversine(home, fix) <= FAR_M) return null;
  const name = await placeName(fix, signal);
  return { ...fix, name: name ?? "Your phone's location", label: name ? `${name} (where your phone is)` : `where your phone is (${fix.lat.toFixed(2)}, ${fix.lon.toFixed(2)})` };
}
