/**
 * Open-Meteo helpers: WMO weather codes, geocoding, forecast formatting.
 */
import type { ChartVisual, WeatherVisual } from "@jarvis/protocol";
import { alertTime, isSevere, type WeatherAlert } from "./alerts.ts";

const WMO: Record<number, string> = {
  0: "clear sky",
  1: "mainly clear",
  2: "partly cloudy",
  3: "overcast",
  45: "fog",
  48: "freezing fog",
  51: "light drizzle",
  53: "drizzle",
  55: "heavy drizzle",
  56: "light freezing drizzle",
  57: "freezing drizzle",
  61: "light rain",
  63: "rain",
  65: "heavy rain",
  66: "light freezing rain",
  67: "freezing rain",
  71: "light snow",
  73: "snow",
  75: "heavy snow",
  77: "snow grains",
  80: "light showers",
  81: "showers",
  82: "violent showers",
  85: "light snow showers",
  86: "heavy snow showers",
  95: "thunderstorms",
  96: "thunderstorms with hail",
  99: "severe thunderstorms with hail",
};

export function wmoDescription(code: number | null | undefined, isDay = true): string {
  if (code == null || Number.isNaN(code)) return "unknown conditions";
  if (code === 0 && !isDay) return "clear";
  if (code === 1 && !isDay) return "mostly clear";
  return WMO[code] ?? "unknown conditions";
}

export interface GeoPlace {
  name: string;
  lat: number;
  lon: number;
  admin1?: string;
  country?: string;
  countryCode?: string;
  timezone?: string;
}

interface GeoApiResult {
  name: string;
  latitude: number;
  longitude: number;
  admin1?: string;
  country?: string;
  country_code?: string;
  timezone?: string;
  population?: number;
}

const US_STATES: Record<string, string> = {
  al: "alabama", ak: "alaska", az: "arizona", ar: "arkansas", ca: "california", co: "colorado", ct: "connecticut", de: "delaware", fl: "florida",
  ga: "georgia", hi: "hawaii", id: "idaho", il: "illinois", in: "indiana", ia: "iowa", ks: "kansas", ky: "kentucky", la: "louisiana", me: "maine",
  md: "maryland", ma: "massachusetts", mi: "michigan", mn: "minnesota", ms: "mississippi", mo: "missouri", mt: "montana", ne: "nebraska", nv: "nevada",
  nh: "new hampshire", nj: "new jersey", nm: "new mexico", ny: "new york", nc: "north carolina", nd: "north dakota", oh: "ohio", ok: "oklahoma",
  or: "oregon", pa: "pennsylvania", ri: "rhode island", sc: "south carolina", sd: "south dakota", tn: "tennessee", tx: "texas", ut: "utah", vt: "vermont",
  va: "virginia", wa: "washington", wv: "west virginia", wi: "wisconsin", wy: "wyoming", dc: "district of columbia",
};

/** Pick the best geocoding result for "City, Region/Country" style input. */
export function pickPlace(query: string, results: GeoApiResult[]): GeoPlace | null {
  if (!results.length) return null;
  const qualifiers = query
    .split(",")
    .slice(1)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .map((q) => US_STATES[q] ?? (q === "usa" || q === "us" || q === "america" ? "united states" : q === "uk" ? "united kingdom" : q));
  let best = results[0];
  if (qualifiers.length) {
    const scored = results.map((r) => {
      const hay = [r.admin1, r.country, r.country_code].filter(Boolean).map((s) => s!.toLowerCase());
      const hits = qualifiers.filter((q) => hay.some((h) => h === q || h.startsWith(q))).length;
      return { r, hits };
    });
    scored.sort((a, b) => b.hits - a.hits || (b.r.population ?? 0) - (a.r.population ?? 0));
    best = scored[0].r;
  }
  return {
    name: best.name,
    lat: best.latitude,
    lon: best.longitude,
    admin1: best.admin1,
    country: best.country,
    countryCode: best.country_code,
    timezone: best.timezone,
  };
}

export function placeLabel(p: GeoPlace): string {
  const parts = [p.name];
  if (p.admin1 && p.admin1 !== p.name) parts.push(p.admin1);
  if (p.country && p.countryCode !== "US") parts.push(p.country);
  return parts.join(", ");
}

export interface Forecast {
  current?: {
    time: string;
    temperature_2m: number;
    apparent_temperature: number;
    relative_humidity_2m: number;
    weather_code: number;
    wind_speed_10m: number;
    wind_gusts_10m?: number;
    precipitation?: number;
    is_day?: number;
  };
  hourly?: { time: string[]; temperature_2m?: (number | null)[]; precipitation_probability?: (number | null)[]; precipitation?: (number | null)[]; weather_code?: (number | null)[] };
  daily?: {
    time: string[];
    weather_code: (number | null)[];
    temperature_2m_max: (number | null)[];
    temperature_2m_min: (number | null)[];
    precipitation_probability_max?: (number | null)[];
    precipitation_sum?: (number | null)[];
    sunrise?: string[];
    sunset?: string[];
  };
}

/** Open-Meteo's longest forecast (days, today included). */
export const MAX_FORECAST_DAYS = 16;

export function forecastUrl(lat: number, lon: number, units: "metric" | "imperial", days = 4): string {
  const p = new URLSearchParams({
    latitude: lat.toFixed(4),
    longitude: lon.toFixed(4),
    current: "temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,wind_gusts_10m,precipitation,is_day",
    hourly: "temperature_2m,precipitation_probability,precipitation,weather_code",
    daily: "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,precipitation_sum,sunrise,sunset",
    timezone: "auto",
    forecast_days: String(Math.max(1, Math.min(MAX_FORECAST_DAYS, Math.round(days)))),
  });
  if (units === "imperial") {
    p.set("temperature_unit", "fahrenheit");
    p.set("wind_speed_unit", "mph");
    p.set("precipitation_unit", "inch");
  }
  return `https://api.open-meteo.com/v1/forecast?${p}`;
}

const r0 = (n: number | null | undefined) => (n == null ? "?" : String(Math.round(n)));
const hh = (iso: string, withMinutes = false) => {
  const m = /T(\d{2}):(\d{2})/.exec(iso);
  if (!m) return iso;
  const h = Number(m[1]);
  return `${h % 12 || 12}${withMinutes ? `:${m[2]}` : ""}${h < 12 ? "am" : "pm"}`;
};
const weekday = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" });

/** Summarize hours (from now to end of today) where rain chance ≥ threshold into windows like "3pm–7pm (max 80%)". */
export function rainWindows(f: Forecast, threshold = 40): string[] {
  const h = f.hourly;
  const now = f.current?.time;
  if (!h?.time?.length || !h.precipitation_probability || !now) return [];
  const today = now.slice(0, 10);
  const nowHour = now.slice(0, 13);
  const wins: { start: string; end: string; max: number }[] = [];
  let cur: { start: string; end: string; max: number } | null = null;
  for (let i = 0; i < h.time.length; i++) {
    const t = h.time[i];
    if (t.slice(0, 10) !== today || t.slice(0, 13) < nowHour) continue;
    const p = h.precipitation_probability[i] ?? 0;
    if (p >= threshold) {
      if (!cur) cur = { start: t, end: t, max: p };
      cur.end = t;
      cur.max = Math.max(cur.max, p);
    } else if (cur) {
      wins.push(cur);
      cur = null;
    }
  }
  if (cur) wins.push(cur);
  return wins.map((w) => (w.start === w.end ? `around ${hh(w.start)} (${w.max}%)` : `${hh(w.start)}–${hh(w.end)} (up to ${w.max}%)`));
}

export function formatForecast(place: string, f: Forecast, units: "metric" | "imperial"): string {
  const T = units === "imperial" ? "°F" : "°C";
  const W = units === "imperial" ? "mph" : "km/h";
  const P = units === "imperial" ? "in" : "mm";
  const lines: string[] = [];
  const c = f.current;
  if (c) {
    const gust = c.wind_gusts_10m != null && c.wind_gusts_10m > c.wind_speed_10m + 8 ? `, gusts ${r0(c.wind_gusts_10m)}` : "";
    lines.push(
      `${place} now (${hh(c.time)} local): ${r0(c.temperature_2m)}${T}, ${wmoDescription(c.weather_code, c.is_day !== 0)}, feels like ${r0(c.apparent_temperature)}${T}, ` +
        `humidity ${r0(c.relative_humidity_2m)}%, wind ${r0(c.wind_speed_10m)} ${W}${gust}.`,
    );
  }
  const d = f.daily;
  if (d?.time?.length) {
    const rain = rainWindows(f);
    const pmax = d.precipitation_probability_max?.[0];
    const psum = d.precipitation_sum?.[0];
    let today = `Today: ${wmoDescription(d.weather_code[0])}, high ${r0(d.temperature_2m_max[0])}${T}, low ${r0(d.temperature_2m_min[0])}${T}`;
    if (rain.length) today += `; rain likely ${rain.join(", ")}`;
    else if (pmax != null) today += `; ${pmax < 20 ? "little chance of rain" : `rain chance up to ${pmax}%`}`;
    if (psum != null && psum > 0) today += ` (${psum.toFixed(units === "imperial" ? 2 : 1)} ${P} total)`;
    if (d.sunset?.[0]) today += `; sunset ${hh(d.sunset[0], true)}`;
    lines.push(today + ".");
    const next: string[] = [];
    for (let i = 1; i < Math.min(4, d.time.length); i++) {
      const pp = d.precipitation_probability_max?.[i];
      next.push(
        `${weekday(d.time[i])} ${wmoDescription(d.weather_code[i])}, ${r0(d.temperature_2m_max[i])}/${r0(d.temperature_2m_min[i])}${T}${pp != null && pp >= 20 ? `, ${pp}% rain` : ""}`,
      );
    }
    if (next.length) lines.push(`Next days: ${next.join("; ")}.`);
  }
  return lines.join("\n");
}

const monthDay = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });

/**
 * The forecast for asked-for days ("2026-12-03"), one line each: "Thu, Dec 3: light rain, high 9, low 2°C, 70% rain
 * (4.1 mm)". Days more than a week out say they're a rough guide. Days the forecast doesn't reach are left out.
 */
export function formatDays(place: string, f: Forecast, units: "metric" | "imperial", dates: string[]): string {
  const T = units === "imperial" ? "°F" : "°C";
  const P = units === "imperial" ? "in" : "mm";
  const d = f.daily;
  if (!d?.time?.length) return "";
  const lines: string[] = [];
  for (const date of dates) {
    const i = d.time.indexOf(date);
    if (i < 0) continue;
    const pp = d.precipitation_probability_max?.[i];
    const ps = d.precipitation_sum?.[i];
    let line = `${monthDay(date)}: ${wmoDescription(d.weather_code[i])}, high ${r0(d.temperature_2m_max[i])}, low ${r0(d.temperature_2m_min[i])}${T}`;
    if (pp != null) line += `, ${pp < 20 ? "little chance of rain" : `${pp}% chance of rain`}`;
    if (ps != null && ps > 0) line += ` (${ps.toFixed(units === "imperial" ? 2 : 1)} ${P})`;
    if (i > 7) line += " (a rough guide this far ahead)";
    lines.push(line + ".");
  }
  return lines.length ? `${place}, forecast:\n${lines.join("\n")}` : "";
}

/** Next-24-hours temperature chart for the in-chat visual (null when the hourly data is missing). */
export function weatherChart(place: string, f: Forecast, units: "metric" | "imperial"): ChartVisual | null {
  const h = f.hourly;
  const now = f.current?.time;
  if (!h?.time?.length || !h.temperature_2m || !now) return null;
  const start = h.time.findIndex((t) => t.slice(0, 13) >= now.slice(0, 13));
  if (start < 0) return null;
  const idx = Array.from({ length: 25 }, (_, k) => start + k).filter((i) => i < h.time.length);
  if (idx.length < 4) return null;
  const T = units === "imperial" ? "°F" : "°C";
  const c = f.current!;
  const rain = idx.map((i) => h.precipitation_probability?.[i] ?? 0);
  const maxRain = Math.max(...rain);
  return {
    kind: "chart",
    type: "area",
    title: `${place} · ${r0(c.temperature_2m)}${T}, ${wmoDescription(c.weather_code, c.is_day !== 0)}`,
    labels: idx.map((i) => hh(h.time[i])),
    series: [{ name: "Temperature", values: idx.map((i) => (h.temperature_2m![i] == null ? null : Math.round(h.temperature_2m![i]! * 10) / 10)) }],
    unit: T,
    zero: false,
    caption: `Next 24 hours${maxRain >= 30 ? ` · rain chance up to ${maxRain}%` : ""} · Open-Meteo`,
  };
}

const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

/**
 * The weather widget: now, today, the next 12 hours and the next 3 days (null without current data). `dates`: the
 * days asked about instead of the next 3 (up to 7); `alerts`: NWS alerts to show under it.
 */
export function weatherWidget(place: string, f: Forecast, units: "metric" | "imperial", opts: { dates?: string[]; alerts?: WeatherAlert[] } = {}): WeatherVisual | null {
  const c = f.current;
  if (!c) return null;
  const T = units === "imperial" ? "°F" : "°C";
  const W = units === "imperial" ? "mph" : "km/h";
  const isDay = c.is_day !== 0;
  const v: WeatherVisual = {
    kind: "weather",
    place,
    unit: T,
    now: {
      temp: Math.round(c.temperature_2m),
      feels: Math.round(c.apparent_temperature),
      code: c.weather_code,
      isDay,
      condition: cap(wmoDescription(c.weather_code, isDay)),
      humidity: Math.round(c.relative_humidity_2m),
      wind: `${Math.round(c.wind_speed_10m)} ${W}`,
    },
    caption: "Open-Meteo",
  };
  const d = f.daily;
  if (d?.time?.length && d.temperature_2m_max[0] != null && d.temperature_2m_min[0] != null) {
    const rain = rainWindows(f);
    v.today = {
      high: Math.round(d.temperature_2m_max[0]!),
      low: Math.round(d.temperature_2m_min[0]!),
      ...(d.precipitation_probability_max?.[0] != null ? { precipChance: d.precipitation_probability_max[0]! } : {}),
      ...(d.sunrise?.[0] ? { sunrise: hh(d.sunrise[0], true) } : {}),
      ...(d.sunset?.[0] ? { sunset: hh(d.sunset[0], true) } : {}),
      ...(rain.length ? { rain: `Rain likely ${rain.join(", ")}` } : {}),
    };
    const days: NonNullable<WeatherVisual["days"]> = [];
    const asked = (opts.dates ?? []).map((x) => d.time.indexOf(x)).filter((i) => i > 0);
    const idx = asked.length ? asked.slice(0, 7) : Array.from({ length: Math.min(4, d.time.length) - 1 }, (_, k) => k + 1);
    for (const i of idx) {
      const hi = d.temperature_2m_max[i];
      const lo = d.temperature_2m_min[i];
      if (hi == null || lo == null) continue;
      const pp = d.precipitation_probability_max?.[i];
      // A day more than a week out is named with its date ("Thu 3"): "Thu" alone would read as this week's.
      const day = i > 6 ? `${weekday(d.time[i])} ${Number(d.time[i].slice(8, 10))}` : weekday(d.time[i]);
      days.push({ day, high: Math.round(hi), low: Math.round(lo), code: d.weather_code[i] ?? 3, ...(pp != null ? { precipChance: pp } : {}) });
    }
    if (days.length) v.days = days;
  }
  const h = f.hourly;
  if (h?.time?.length && h.temperature_2m) {
    const start = h.time.findIndex((t) => t.slice(0, 13) >= c.time.slice(0, 13));
    if (start >= 0) {
      // Sunrise/sunset per date, to draw night hours with a moon.
      const night = (iso: string) => {
        const k = d?.time?.indexOf(iso.slice(0, 10)) ?? -1;
        const rise = k >= 0 ? d?.sunrise?.[k] : undefined;
        const set = k >= 0 ? d?.sunset?.[k] : undefined;
        return !!rise && !!set && (iso < rise || iso >= set);
      };
      const hours: NonNullable<WeatherVisual["hours"]> = [];
      for (let i = start; i < Math.min(h.time.length, start + 12); i++) {
        const t = h.temperature_2m[i];
        if (t == null) continue;
        const p = h.precipitation_probability?.[i];
        hours.push({ time: i === start ? "Now" : hh(h.time[i]), temp: Math.round(t), code: h.weather_code?.[i] ?? c.weather_code, isDay: !night(h.time[i]), ...(p != null ? { precip: p } : {}) });
      }
      if (hours.length >= 3) v.hours = hours;
    }
  }
  if (opts.alerts?.length) {
    v.alerts = opts.alerts.slice(0, 3).map((a) => ({ event: a.event, ...(a.ends ? { until: alertTime(a.ends) } : {}), ...(isSevere(a) ? { severe: true } : {}) }));
    v.caption = `${v.caption} · alerts: National Weather Service`;
  }
  return v;
}
