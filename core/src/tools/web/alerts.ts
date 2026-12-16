/**
 * Weather alerts from the US National Weather Service (api.weather.gov: keyless, US points only; elsewhere it
 * answers 400 "out of bounds"). Used by the weather tool's answer, the briefing (through the weather tool) and
 * the "severe weather near home" notice (SevereWeatherWatch). Requests carry the generic Argus User-Agent
 * (data/net.ts JARVIS_UA), never a name or an email.
 */
import type { LatLon } from "@jarvis/protocol";
import { fetchJson } from "../data/net.ts";
import { truncate } from "../../util/misc.ts";

export interface WeatherAlert {
  id: string;
  event: string;
  severity: "Extreme" | "Severe" | "Moderate" | "Minor" | "Unknown";
  urgency: "Immediate" | "Expected" | "Future" | "Past" | "Unknown";
  headline: string;
  area: string;
  /** ISO times with the area's own offset ("2026-11-24T18:00:00-09:00"). */
  onset?: string;
  ends?: string;
  instruction?: string;
}

interface NwsFeature {
  properties?: {
    id?: string;
    event?: string;
    severity?: string;
    urgency?: string;
    headline?: string | null;
    areaDesc?: string;
    onset?: string | null;
    ends?: string | null;
    expires?: string | null;
    status?: string;
    messageType?: string;
    instruction?: string | null;
  };
}

/** Roughly where NWS gives alerts (the states, Puerto Rico and the Virgin Islands, Guam): no request elsewhere. */
export function inNwsArea(lat: number, lon: number): boolean {
  const box = (la0: number, la1: number, lo0: number, lo1: number) => lat >= la0 && lat <= la1 && lon >= lo0 && lon <= lo1;
  return box(24, 49.5, -125, -66.5) || box(51, 71.5, -180, -129) || box(18.5, 22.5, -161, -154.5) || box(17.5, 18.6, -68, -64.5) || box(13.2, 13.7, 144.6, 145);
}

const SEVERITIES = new Set(["Extreme", "Severe", "Moderate", "Minor"]);
const URGENCIES = new Set(["Immediate", "Expected", "Future", "Past"]);

/** The alerts in an NWS GeoJSON answer, actual and current only, most severe first. */
export function parseNwsAlerts(json: unknown, now = Date.now()): WeatherAlert[] {
  const feats = (json as { features?: NwsFeature[] })?.features;
  if (!Array.isArray(feats)) return [];
  const out: WeatherAlert[] = [];
  const seen = new Set<string>();
  for (const f of feats) {
    const p = f?.properties;
    if (!p?.id || !p.event || (p.status && p.status !== "Actual") || p.messageType === "Cancel") continue;
    const end = p.ends ?? p.expires ?? undefined;
    if (end && Date.parse(end) < now) continue;
    // One line per kind of alert (an update re-issues the same event under a new id).
    const k = p.event.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({
      id: p.id,
      event: p.event,
      severity: (SEVERITIES.has(p.severity ?? "") ? p.severity : "Unknown") as WeatherAlert["severity"],
      urgency: (URGENCIES.has(p.urgency ?? "") ? p.urgency : "Unknown") as WeatherAlert["urgency"],
      headline: (p.headline ?? p.event).replace(/\s+/g, " ").trim(),
      area: (p.areaDesc ?? "").trim(),
      ...(p.onset ? { onset: p.onset } : {}),
      ...(end ? { ends: end } : {}),
      ...(p.instruction ? { instruction: p.instruction.replace(/\s+/g, " ").trim() } : {}),
    });
  }
  const rank = { Extreme: 0, Severe: 1, Moderate: 2, Minor: 3, Unknown: 4 } as const;
  return out.sort((a, b) => rank[a.severity] - rank[b.severity]);
}

/** "Wed 6pm" from an ISO time with an offset, in that offset's own wall time (the alert area's clock). */
export function alertTime(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso);
  if (!m) return iso;
  const wd = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], 12)).toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" });
  const h = Number(m[4]);
  return `${wd} ${h % 12 || 12}${m[5] !== "00" ? `:${m[5]}` : ""}${h < 12 ? "am" : "pm"}`;
}

export const isSevere = (a: WeatherAlert) => a.severity === "Extreme" || a.severity === "Severe";

/** One line for the weather answer ("Alerts (National Weather Service): Winter Storm Warning until Wed 6pm; ..."). */
export function alertsLine(alerts: WeatherAlert[]): string {
  if (!alerts.length) return "";
  const parts = alerts.slice(0, 3).map((a) => `${a.event}${a.ends ? ` until ${alertTime(a.ends)}` : ""}${isSevere(a) && a.instruction ? ` (${truncate(a.instruction.replace(/\.$/, ""), 160)})` : ""}`);
  return `Alerts (National Weather Service): ${parts.join("; ")}${alerts.length > 3 ? `; ${alerts.length - 3} more` : ""}.`;
}

/** Active NWS alerts for a point; [] when there are none, null when the point isn't covered or NWS didn't answer. */
export async function nwsAlerts(at: LatLon, signal?: AbortSignal, timeoutMs = 6000): Promise<WeatherAlert[] | null> {
  if (!inNwsArea(at.lat, at.lon)) return null;
  try {
    const r = await fetchJson<unknown>(`https://api.weather.gov/alerts/active?point=${at.lat.toFixed(4)},${at.lon.toFixed(4)}`, {
      service: "The National Weather Service",
      timeoutMs,
      ttlMs: 5 * 60_000,
      okStatuses: [400, 404],
      ...(signal ? { signal } : {}),
    });
    return r.status >= 400 ? null : parseNwsAlerts(r.data);
  } catch {
    return null;
  }
}

export interface SevereWeatherDeps {
  home(): LatLon | null;
  raise(n: { key: string; source: "weather"; title: string; body: string; speech: string; importance: number; urgency: number; urgent?: boolean; level: "warning"; expiresAt?: number }): void;
  store: { load(): string | null | undefined; save(json: string): void };
  fetch?: (at: LatLon, signal: AbortSignal) => Promise<WeatherAlert[] | null>;
  now?: () => number;
}

/** Alerts that break through a meeting or focus: a tornado, a flash-flood emergency, an extreme wind or tsunami warning. */
const BREAK_THROUGH = /tornado warning|flash flood (?:warning|emergency)|extreme wind warning|tsunami warning|hurricane warning|storm surge warning|dust storm warning|blizzard warning/i;

/**
 * "Severe weather near home": every 15 minutes, NWS alerts for the home location; a Severe or Extreme one is raised
 * once (by id, and once per kind of alert while it lasts: NWS re-issues updates under new ids).
 */
export class SevereWeatherWatch {
  private timer: ReturnType<typeof setInterval> | null = null;
  private first: ReturnType<typeof setTimeout> | null = null;
  private abort = new AbortController();
  private checking = false;
  constructor(private d: SevereWeatherDeps) {}

  start(everyMs = 15 * 60_000, firstMs = 2 * 60_000): void {
    if (this.timer) return;
    this.first = setTimeout(() => void this.check(), firstMs);
    this.timer = setInterval(() => void this.check(), everyMs);
    this.first.unref?.();
    this.timer.unref?.();
  }

  dispose(): void {
    if (this.first) clearTimeout(this.first);
    if (this.timer) clearInterval(this.timer);
    this.timer = this.first = null;
    this.abort.abort();
  }

  private told(): Record<string, number> {
    try {
      const j = JSON.parse(this.d.store.load() ?? "{}") as Record<string, number>;
      return j && typeof j === "object" ? j : {};
    } catch {
      return {};
    }
  }

  /** One look; returns the alerts it raised (tests). */
  async check(): Promise<WeatherAlert[]> {
    const home = this.d.home();
    if (!home || this.checking || !inNwsArea(home.lat, home.lon)) return [];
    this.checking = true;
    try {
      const now = (this.d.now ?? Date.now)();
      const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(15_000)]);
      const alerts = (await (this.d.fetch ?? ((at, s) => nwsAlerts(at, s, 12_000)))(home, signal)) ?? [];
      const told = this.told();
      for (const [k, until] of Object.entries(told)) if (until < now) delete told[k];
      const raised: WeatherAlert[] = [];
      for (const a of alerts.filter(isSevere)) {
        const until = a.ends ? Date.parse(a.ends) : now + 12 * 3600_000;
        const kind = `kind:${a.event.toLowerCase()}`;
        if (told[a.id] || told[kind]) continue;
        told[a.id] = told[kind] = Number.isFinite(until) ? until : now + 12 * 3600_000;
        const when = a.ends ? ` until ${alertTime(a.ends)}` : "";
        const body = truncate([`${a.event}${when}.`, a.instruction ?? a.headline].filter(Boolean).join(" "), 500);
        this.d.raise({
          key: `weather:${a.id}`,
          source: "weather",
          title: `Severe weather near home: ${a.event}`,
          body,
          speech: `Weather alert near home: ${a.event}${when ? when.replace(/(\d)(am|pm)/, "$1 $2") : ""}.`,
          importance: a.severity === "Extreme" ? 5 : 4,
          urgency: a.urgency === "Immediate" ? 5 : a.urgency === "Expected" ? 4 : 3,
          ...(BREAK_THROUGH.test(a.event) ? { urgent: true } : {}),
          level: "warning",
          ...(Number.isFinite(until) ? { expiresAt: until } : {}),
        });
        raised.push(a);
      }
      this.d.store.save(JSON.stringify(told));
      return raised;
    } catch {
      return [];
    } finally {
      this.checking = false;
    }
  }
}
