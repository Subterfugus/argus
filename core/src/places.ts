/**
 * Places for place reminders and "where did I park?". The model is involved once, when a reminder is set:
 * what the user said ("home", "here", "Costco", "12 Main St within 300 m") is turned into a point and a radius
 * here, in code, and handed to a phone. The phone watches it by itself (geofence, no AI, no network) and
 * reports when it went off (timers.placeFired).
 *
 * Saved home/work and the parking spot live in the meta table ("places", "parking").
 */
import type { LatLon, MapMarker, ParkingSpot, Settings } from "@jarvis/protocol";
import type { Db } from "./db.ts";
import { fetchJson } from "./tools/data/net.ts";
import { fmtDistance, haversine, markersMap, parseLatLon, parseNominatim, round5, shortAddress, type Place } from "./tools/data/geo.ts";
import { defineTool, ToolError, type ToolDef } from "./tools/types.ts";
import { DEFAULT_RADIUS_M, MAX_RADIUS_M, MIN_RADIUS_M } from "./timers.ts";
import { fmtDuration } from "./util/misc.ts";

export interface SavedPlace extends LatLon {
  name: string;
  address?: string;
}
type SavedKey = "home" | "work";

/** What the phone said about location (phone_core_place status). */
export interface PhoneGeo {
  deviceId: string;
  deviceName: string;
  /** Location is on and Argus may use it. */
  enabled: boolean;
  /** "Allow all the time": geofences can go off with the app closed. */
  background: boolean;
  /** false = approximate location only (blurred to 1-3 km: no use for a 150 m circle). */
  precise?: boolean;
  fix?: { lat: number; lon: number; accuracyM?: number; at: number };
  /** Street address of the fix, when the phone could look it up. */
  address?: string;
}

export interface PlaceEnv {
  db: Db;
  settings(): Settings;
  /** The phone that watches places, with a fresh fix. null = no phone with place reminders is connected. */
  phone(signal: AbortSignal): Promise<PhoneGeo | null>;
  /** The phone that watched places last time (it may be offline now). */
  lastPhone(): { deviceId: string; deviceName: string } | null;
  /** Things the user told Argus to remember (a home address may be among them). */
  memories(): string[];
  /** Map search near a point (bounded to about `radiusM` around it), or anywhere. Tests stub it. */
  search?(q: string, near: LatLon | null, radiusM: number, signal: AbortSignal): Promise<Place[]>;
}

const HOME = /^(?:my\s+)?(?:home|house|place|flat|apartment)$|^the house$|^back home$/i;
const WORK = /^(?:my\s+)?(?:work|office|job|workplace)$|^the office$/i;
const HERE = /^(?:right\s+)?here$|^this (?:place|spot)$|^where i am(?: now)?$|^my (?:current )?location$|^current location$/i;

/** "Costco within 500 m" → radius 500 and the rest. */
export function parseRadius(where: string): { rest: string; radiusM?: number } {
  const m = /[\s,]*(?:within|inside|in a radius of|radius)?\s*(\d+(?:\.\d+)?)\s*(m|metres?|meters?|km|kilometres?|kilometers?|mi|miles?|ft|feet|yards?|yds?)\b\.?$/i.exec(where);
  if (!m) return { rest: where.trim() };
  const n = Number(m[1]);
  const u = m[2].toLowerCase();
  const f = u.startsWith("k") ? 1000 : u.startsWith("mi") ? 1609.344 : u === "ft" || u === "feet" ? 0.3048 : u.startsWith("y") ? 0.9144 : 1;
  return { rest: where.slice(0, m.index).replace(/[\s,]+$/, "").trim(), radiusM: Math.round(n * f) };
}

export interface ParsedWhere {
  /** A saved place or the phone's position. */
  key?: SavedKey | "here";
  /** "home: 12 Main St" = save it as home too. */
  save?: SavedKey;
  /** A name or address to look up (also the address being saved). */
  query?: string;
  point?: LatLon;
  radiusM?: number;
}

export function parseWhere(where: string): ParsedWhere {
  const { rest, radiusM } = parseRadius(String(where ?? "").trim());
  const out: ParsedWhere = radiusM ? { radiusM } : {};
  const s = rest.replace(/^(?:at|to|from)\s+/i, "").replace(/[.!?]+$/, "").trim();
  const save = /^(home|work)\s*(?:[:=]|address\s*[:=]?|\bis\b)\s*(.+)$/i.exec(s);
  if (save) {
    out.save = save[1].toLowerCase() as SavedKey;
    const what = save[2].trim();
    if (HERE.test(what)) out.key = "here";
    else {
      const ll = parseLatLon(what);
      if (ll) out.point = ll;
      else out.query = what;
    }
    return out;
  }
  const ll = parseLatLon(s);
  if (ll) out.point = ll;
  else if (HOME.test(s)) out.key = "home";
  else if (WORK.test(s)) out.key = "work";
  else if (HERE.test(s)) out.key = "here";
  else out.query = s;
  return out;
}

/**
 * A place said in `when` instead of `where` ("when I get home", "next time I'm at Costco", "when I leave work"),
 * so a small model's slip still makes the reminder. null = not a place.
 */
export function placeFromWhen(when: string): { where: string; on: "arrive" | "leave" } | null {
  const t = String(when ?? "").trim().replace(/[.!?]+$/, "");
  const m = /^(?:when|once|as soon as|next time|the next time|every time|whenever)?\s*(?:i|i'm|i am)?\s*(get(?:s)? (?:back )?(?:to )?|arrive (?:at |in )?|reach |am at |'m at |at |leave |get out of |head out of )(.+)$/i.exec(t);
  if (!m) return null;
  const verb = m[1].toLowerCase();
  const where = m[2].trim();
  if (!where || /^\d/.test(where) || /\b(am|pm|o'?clock|minutes?|hours?|tomorrow|tonight)\b/i.test(where)) return null;
  return { where, on: /^(leave|get out|head out)/.test(verb) ? "leave" : "arrive" };
}

/**
 * The place phrase in the user's own message ("remind me to call the vet when I leave work, thanks"): for a model
 * that put the verb in `where` ("leave") and the place nowhere. null = none found.
 */
export function placeInText(text: string): { where: string; on: "arrive" | "leave" } | null {
  for (const m of String(text ?? "").matchAll(/\b(?:when|once|as soon as|next time|the next time|every time|whenever)\b[^,;.!?]*/gi)) {
    const phrase = m[0].split(/\s+(?:remind|tell|ping|nudge|please)\b/i)[0]!;
    const hit = placeFromWhen(phrase);
    if (hit) return hit;
  }
  return null;
}

/** "… within 500 metres" anywhere in the user's message, as a suffix parseRadius reads (" within 500 metres"). */
export function radiusInText(text: string): string | null {
  const m = /\bwithin\s+(\d+(?:\.\d+)?)\s*(m|metres?|meters?|km|kilometres?|kilometers?|mi|miles?|ft|feet|yards?|yds?)\b/i.exec(String(text ?? ""));
  return m ? ` within ${m[1]} ${m[2]}` : null;
}

// ───────────── saved places ─────────────

export function loadPlaces(db: Db): Partial<Record<SavedKey, SavedPlace>> {
  try {
    return JSON.parse(db.getMeta("places") ?? "{}") as Partial<Record<SavedKey, SavedPlace>>;
  } catch {
    return {};
  }
}

export function savePlace(db: Db, key: SavedKey, p: SavedPlace): void {
  db.setMeta("places", JSON.stringify({ ...loadPlaces(db), [key]: p }));
}

/** "Home address: 12 Main St" / "lives at 12 Main St, Leeds" from memory; only text that looks like an address. */
export function addressFromMemory(key: SavedKey, memories: string[]): string | null {
  const re =
    key === "home"
      ? /\b(?:home address(?: is)?|lives? at|live in|home is(?: at)?)\s*[:\-]?\s*(.+)$/i
      : /\b(?:work address(?: is)?|office address(?: is)?|office is(?: at)?|works? at|work is(?: at)?)\s*[:\-]?\s*(.+)$/i;
  for (const m of memories) {
    const hit = re.exec(m.trim());
    const addr = hit?.[1].replace(/[.;]+$/, "").trim();
    // A street number or a postcode, not just "Google" or "London".
    if (addr && /\d/.test(addr) && addr.length <= 160) return addr;
  }
  return null;
}

// ───────────── resolving ─────────────

export interface ResolvedPlace {
  name: string;
  lat: number;
  lon: number;
  radiusM: number;
  deviceId: string;
  deviceName: string;
  /** The phone was inside the circle just now (null = unknown). */
  insideNow: boolean | null;
  /** The phone isn't connected: it gets the reminder when it is. */
  offline: boolean;
  /** Extra lines for the model (where a saved place came from, another branch nearby). */
  notes: string[];
}

const DAY = 24 * 3600_000;

async function nominatim(q: string, near: LatLon | null, radiusM: number, signal: AbortSignal): Promise<Place[]> {
  const p = new URLSearchParams({ q, format: "jsonv2", limit: "10", "accept-language": "en" });
  if (near) {
    const dLat = radiusM / 111_320;
    const dLon = radiusM / (111_320 * Math.max(0.1, Math.cos((near.lat * Math.PI) / 180)));
    p.set("viewbox", `${near.lon - dLon},${near.lat + dLat},${near.lon + dLon},${near.lat - dLat}`);
    p.set("bounded", "1");
  }
  const { data } = await fetchJson<unknown>(`https://nominatim.openstreetmap.org/search?${p}`, { service: "OpenStreetMap search", signal, timeoutMs: 12_000, ttlMs: DAY });
  return parseNominatim(data);
}

/** A radius that covers a big venue (a warehouse store, a campus), from the size of its outline. */
export function venueRadius(sizeM: number | undefined): number {
  if (!sizeM || !Number.isFinite(sizeM)) return DEFAULT_RADIUS_M;
  return Math.round(Math.max(DEFAULT_RADIUS_M, Math.min(1000, sizeM + 60)) / 10) * 10;
}

const looksLikeAddress = (q: string) => /\d/.test(q) || q.includes(",");

/**
 * The nearest match for a name ("Costco"), or the top match for an address. Different places with the same
 * kind of name close together ("the park") are ambiguous: the error lists them so the model can ask.
 */
export function pickPlace(q: string, hits: Place[], ref: LatLon | null, units: "metric" | "imperial"): { place: Place; notes: string[] } {
  // Skip the petrol station next to the store unless fuel was asked for.
  const pool = /\b(gas|petrol|fuel)\b/i.test(q) ? hits : hits.filter((h) => h.type !== "fuel");
  const list = pool.length ? pool : hits;
  if (looksLikeAddress(q) || !ref) {
    if (!ref && list.length > 1) {
      const far = list.filter((h) => haversine(h, list[0]) > 5000);
      if (far.length && !looksLikeAddress(q))
        throw new ToolError(`"${q}" matches places in different areas (${list.slice(0, 3).map((h) => shortAddress(h) || h.name).join("; ")}). Ask which one, or for the town.`);
    }
    return { place: list[0], notes: [] };
  }
  const byDist = [...list].sort((a, b) => haversine(ref, a) - haversine(ref, b));
  const [a, b] = byDist;
  const notes: string[] = [];
  if (b) {
    const da = haversine(ref, a);
    const db = haversine(ref, b);
    const apart = haversine(a, b);
    const sameName = a.name.toLowerCase() === b.name.toLowerCase();
    if (apart > 300 && db < da * 1.3 + 300) {
      if (!sameName)
        throw new ToolError(
          `"${q}" could be ${byDist
            .slice(0, 3)
            .map((h) => `${h.name} (${shortAddress(h) || "no address"}, ${fmtDistance(haversine(ref, h), units)})`)
            .join(" or ")}. Ask which one.`,
        );
      notes.push(`Another ${b.name} is about as close (${shortAddress(b) || "no address"}, ${fmtDistance(db, units)}); say so if they meant that one.`);
    }
  }
  return { place: a, notes };
}

export async function resolvePlace(where: string, env: PlaceEnv, signal: AbortSignal): Promise<ResolvedPlace> {
  const w = parseWhere(where);
  const units = env.settings().units === "imperial" ? "imperial" : "metric";
  const search = env.search ?? nominatim;
  const phone = await env.phone(signal).catch(() => null);
  const last = phone ?? env.lastPhone();
  if (!last) throw new ToolError("Place reminders need the Argus app on the phone, connected to this PC. None is connected now.");
  if (phone && !phone.enabled) throw new ToolError(`Location is off on ${phone.deviceName} (or Argus isn't allowed to use it). Ask the user to turn it on, then try again.`);
  if (phone && phone.precise === false)
    throw new ToolError(`${phone.deviceName} only gives Argus approximate location (1-3 km), too vague for a place reminder. Tell the user to turn on "Use precise location" for Argus (Android Settings → Apps → Argus → Permissions → Location), then try again.`);
  if (phone && !phone.background)
    throw new ToolError(
      `${phone.deviceName} only lets Argus use location while the app is open, so a place reminder could never go off. ` +
        `Tell the user to set Argus's location permission to "Allow all the time" (Argus on the phone → Settings, or Android Settings → Apps → Argus → Permissions → Location), then try again.`,
    );
  const fix = phone?.fix && Date.now() - phone.fix.at < 10 * 60_000 ? phone.fix : null;
  const notes: string[] = [];
  let name = "";
  let pt: LatLon | null = null;
  let radiusM = w.radiusM;

  if (w.key === "here") {
    if (!fix) throw new ToolError(phone ? `${phone.deviceName} couldn't get a location fix just now.` : `"Here" needs the phone's location, and ${last.deviceName} isn't connected.`);
    if (fix.accuracyM && fix.accuracyM > 300) throw new ToolError(`The phone's location is only accurate to about ${fmtDistance(fix.accuracyM, units)} right now: ask for an address instead.`);
    pt = fix;
    name = w.save ? (w.save === "home" ? "Home" : "Work") : (phone?.address?.split(",")[0].trim() || "where you set it");
  } else if (w.key === "home" || w.key === "work") {
    const saved = loadPlaces(env.db)[w.key];
    const label = w.key === "home" ? "Home" : "Work";
    if (saved) {
      pt = saved;
      name = label;
    } else {
      const addr = addressFromMemory(w.key, env.memories());
      const hits = addr ? await search(addr, null, 0, signal).catch(() => []) : [];
      if (!hits.length)
        throw new ToolError(
          `${label} isn't saved yet. Ask the user for their ${w.key} address, then call again with where "${w.key}: <address>" (or "${w.key}: here" if they're there now).`,
        );
      pt = hits[0];
      name = label;
      savePlace(env.db, w.key, { name: label, lat: pt.lat, lon: pt.lon, address: addr! });
      notes.push(`${label} address taken from memory (${addr}) and saved.`);
    }
  } else if (w.point) {
    pt = w.point;
    name = w.save ? (w.save === "home" ? "Home" : "Work") : `${round5(pt.lat)}, ${round5(pt.lon)}`;
  } else {
    const q = (w.query ?? "").trim();
    if (!q) throw new ToolError("Say where: home, work, here, a place or an address.");
    const loc = env.settings().location;
    const ref = fix ?? (loc ? { lat: loc.lat, lon: loc.lon } : null);
    let hits = ref ? await search(q, ref, 40_000, signal) : [];
    if (!hits.length) hits = await search(q, null, 0, signal);
    if (!hits.length) throw new ToolError(`I couldn't find "${q}" on the map. Ask for the address.`);
    const picked = pickPlace(q, hits, ref, units);
    pt = picked.place;
    notes.push(...picked.notes);
    name = w.save ? (w.save === "home" ? "Home" : "Work") : [picked.place.name, shortAddress(picked.place).split(",")[0]].filter((x, i, a) => x && a.indexOf(x) === i).join(", ").slice(0, 80);
    if (!radiusM && !w.save && !looksLikeAddress(q)) radiusM = venueRadius(picked.place.sizeM);
    if (ref && fix && haversine(ref, pt) > 100_000) notes.push(`That's ${fmtDistance(haversine(ref, pt), units)} away; check it's the right one.`);
  }
  if (w.save && pt) {
    savePlace(env.db, w.save, { name: w.save === "home" ? "Home" : "Work", lat: pt.lat, lon: pt.lon, ...(w.query ? { address: w.query } : {}) });
    notes.push(`Saved as ${w.save} for next time.`);
  }
  const r = Math.round(Math.max(MIN_RADIUS_M, Math.min(MAX_RADIUS_M, radiusM ?? DEFAULT_RADIUS_M)));
  if (w.radiusM && w.radiusM < MIN_RADIUS_M) notes.push(`Radius raised to ${MIN_RADIUS_M} m: phone locations wander more than that.`);
  return {
    name,
    lat: pt!.lat,
    lon: pt!.lon,
    radiusM: r,
    deviceId: last.deviceId,
    deviceName: last.deviceName,
    insideNow: fix ? haversine(fix, pt!) <= r : null,
    offline: !phone,
    notes,
  };
}

/** phone_core_place status JSON → PhoneGeo (null when it isn't that). */
export function parsePhoneGeo(text: string, deviceId: string, deviceName: string): PhoneGeo | null {
  try {
    const j = JSON.parse(text) as { enabled?: unknown; background?: unknown; precise?: unknown; address?: unknown; fix?: { lat?: unknown; lon?: unknown; accuracyM?: unknown; at?: unknown } };
    const out: PhoneGeo = { deviceId, deviceName, enabled: j.enabled === true, background: j.background === true };
    if (typeof j.address === "string" && j.address.trim()) out.address = j.address.trim().slice(0, 160);
    if (j.precise === false) out.precise = false;
    const f = j.fix;
    if (f && Number.isFinite(Number(f.lat)) && Number.isFinite(Number(f.lon))) {
      out.fix = { lat: Number(f.lat), lon: Number(f.lon), at: Number(f.at) || Date.now() };
      if (Number.isFinite(Number(f.accuracyM))) out.fix.accuracyM = Number(f.accuracyM);
    }
    return out;
  } catch {
    return null;
  }
}

// ───────────── parking ─────────────

export function cleanSpot(raw: unknown): ParkingSpot | null {
  const s = raw as Partial<ParkingSpot> | null;
  if (!s || typeof s !== "object") return null;
  const lat = Number(s.lat);
  const lon = Number(s.lon);
  const at = Number(s.at);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180 || !Number.isFinite(at) || at <= 0) return null;
  const out: ParkingSpot = { lat, lon, at: Math.round(at) };
  if (Number.isFinite(Number(s.accuracyM))) out.accuracyM = Math.round(Number(s.accuracyM));
  if (typeof s.note === "string" && s.note.trim()) out.note = s.note.trim().slice(0, 120);
  if (typeof s.address === "string" && s.address.trim()) out.address = s.address.trim().slice(0, 160);
  if (s.cleared === true) out.cleared = true;
  return out;
}

/** The latest parking spot (meta "parking"). A save or clear older than the one held is ignored. */
export class ParkingStore {
  onChange: (spot: ParkingSpot | null) => void = () => {};
  constructor(private db: Db) {}

  /** The raw record, cleared ones too. */
  private raw(): ParkingSpot | null {
    try {
      return cleanSpot(JSON.parse(this.db.getMeta("parking") ?? "null"));
    } catch {
      return null;
    }
  }

  get(): ParkingSpot | null {
    const s = this.raw();
    return s && !s.cleared ? s : null;
  }

  /** Newest wins (the same time = the same spot with a new note); returns what's held afterwards (null = none). */
  set(spot: ParkingSpot): ParkingSpot | null {
    const cur = this.raw();
    if (cur && (cur.at > spot.at || JSON.stringify(cur) === JSON.stringify(spot))) return this.get();
    this.db.setMeta("parking", JSON.stringify(spot));
    const now = this.get();
    this.onChange(now);
    return now;
  }

  clear(at = Date.now()): boolean {
    const cur = this.get();
    if (!cur) return false;
    this.set({ ...cur, at: Math.max(at, cur.at + 1), cleared: true });
    return true;
  }
}

export interface ParkingEnv {
  store: ParkingStore;
  settings(): Settings;
  /** The phone's fix (fresh when possible); null = no phone or no fix. */
  phone(signal: AbortSignal): Promise<PhoneGeo | null>;
  /** Ask the phone to save the spot (it waits briefly for a good fix). Throws with a readable message. */
  park(note: string | undefined, signal: AbortSignal): Promise<ParkingSpot>;
}

/** "just now", "25 minutes ago", "3 hours 10 minutes ago", "2 days 4 hours ago". */
export function ago(ms: number): string {
  if (ms < 90_000) return "just now";
  const step = ms < 86_400_000 ? 60 : 3600;
  return `${fmtDuration(Math.round(ms / 1000 / step) * step)} ago`;
}

export function parkingTool(env: ParkingEnv): ToolDef {
  return defineTool<{ action: "save" | "find" | "clear"; note?: string }>({
    name: "parking",
    description: "Where the user parked: save (the phone's location now), find (where, how long ago, how far) or clear (car picked up).",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["save", "find", "clear"] },
        note: { type: "string", description: "e.g. 'level 3, row F'" },
      },
      required: ["action"],
    },
    risk: "safe",
    timeoutMs: 45_000,
    label: (a) => (a.action === "save" ? "Saving where you parked" : a.action === "clear" ? "Clearing the parking spot" : "Finding your car"),
    async run(a, ctx) {
      const units = env.settings().units === "imperial" ? "imperial" : "metric";
      if (a.action === "clear") {
        const ok = env.store.clear();
        return { text: ok ? "Parking spot cleared." : "No parking spot was saved.", summary: "Cleared the parking spot" };
      }
      if (a.action === "save") {
        const spot = env.store.set(await env.park(a.note?.trim() || undefined, ctx.signal));
        if (!spot) throw new ToolError("A newer parking spot was saved meanwhile.");
        const where = spot.address ?? `${round5(spot.lat)}, ${round5(spot.lon)}`;
        const acc = spot.accuracyM && spot.accuracyM > 30 ? ` The fix is only accurate to about ${fmtDistance(spot.accuracyM, units)}.` : "";
        return {
          text: `Saved where you parked: ${where}${spot.note ? ` (${spot.note})` : ""}.${acc}`,
          summary: "Saved where you parked",
          visual: markersMap("Where you parked", [{ lat: spot.lat, lon: spot.lon, label: "Your car", detail: spot.note ?? spot.address, role: "destination" }]),
        };
      }
      const spot = env.store.get();
      if (!spot) return { text: "No parking spot is saved.", noActivity: true };
      const phone = await env.phone(ctx.signal).catch(() => null);
      const fix = phone?.fix && Date.now() - phone.fix.at < 10 * 60_000 ? phone.fix : null;
      const dist = fix ? haversine(fix, spot) : null;
      const where = spot.address ?? `${round5(spot.lat)}, ${round5(spot.lon)}`;
      const parts = [`You parked ${ago(Date.now() - spot.at)} at ${where}${spot.note ? ` (${spot.note})` : ""}.`];
      if (dist !== null) parts.push(dist < 40 ? "You're right by it." : `It's ${fmtDistance(dist, units)} from you.`);
      const markers: MapMarker[] = [{ lat: spot.lat, lon: spot.lon, label: "Your car", detail: spot.note ?? spot.address, role: "destination" }];
      if (fix && dist !== null && dist >= 40) markers.unshift({ lat: fix.lat, lon: fix.lon, label: "You", role: "you" });
      const visual = markersMap("Your car", markers);
      return { text: parts.join(" "), visual, noActivity: true };
    },
  }) as ToolDef;
}
