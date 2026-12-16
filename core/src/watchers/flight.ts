/**
 * Flight watcher: "BA 117" / "UA2402", with a notice when it takes off and when it (probably) lands.
 *
 * Best effort, keyless, from public ADS-B data: adsbdb gives the route for a callsign (it accepts IATA flight
 * numbers too and says the ICAO callsign), adsb.lol says whether that callsign is in the air right now. There are
 * no schedules, gates or delays in that, and no coverage over oceans, so a plane at cruise that drops out of sight
 * is still "in the air"; it counts as landed when it is seen on the ground, or disappears low down.
 */
import { ToolError } from "../tools/types.ts";
import type { CheckCtx, CheckOutcome, WatchEvent, WatcherKindImpl } from "./types.ts";
import { clean, getJson, HOUR, localDay, localMidnight, MINUTE } from "./util.ts";

/** IATA → ICAO airline codes for the big ones (callsigns use ICAO). Others go to adsbdb as IATA. */
export const AIRLINES: Record<string, string> = {
  AA: "AAL", UA: "UAL", DL: "DAL", WN: "SWA", B6: "JBU", AS: "ASA", NK: "NKS", F9: "FFT", HA: "HAL", G4: "AAY", SY: "SCX",
  AC: "ACA", WS: "WJA", AM: "AMX", BA: "BAW", VS: "VIR", LH: "DLH", AF: "AFR", KL: "KLM", IB: "IBE", EI: "EIN", U2: "EZY",
  FR: "RYR", W6: "WZZ", VY: "VLG", LX: "SWR", OS: "AUA", SK: "SAS", AY: "FIN", TP: "TAP", LO: "LOT", TK: "THY", EK: "UAE",
  QR: "QTR", EY: "ETD", SQ: "SIA", CX: "CPA", QF: "QFA", NZ: "ANZ", JL: "JAL", NH: "ANA", KE: "KAL", AI: "AIC", CA: "CCA",
  LA: "LAN", AV: "AVA", CM: "CMP", ET: "ETH", DY: "NOZ", LS: "EXS", EW: "EWG",
};

export interface FlightSpec {
  /** As the user wrote it, tidied: "BA 117". */
  flight: string;
  iata?: string;
  icao?: string;
  /** YYYY-MM-DD (local). */
  date: string;
}

export interface Route {
  callsign?: string;
  airline?: string;
  from?: string;
  to?: string;
}

export interface FlightState {
  phase: "waiting" | "air" | "landed";
  route?: Route;
  routeTried?: boolean;
  airborneAt?: number;
  landedAt?: number;
  lastSeenAt?: number;
  lastAlt?: number;
  onGroundSeen?: boolean;
}

/** "BA 117", "ba0117", "UAL2402" → codes and number. */
export function parseFlight(raw: string): { flight: string; iata?: string; icao?: string } {
  const t = raw.toUpperCase().replace(/[\s-]+/g, "");
  // ICAO callsigns often end in letters (EZY92AL); those aren't the flight number, so no IATA form is made up.
  const icao = /^([A-Z]{3})(\d{1,4}[A-Z]{0,2})$/.exec(t);
  if (icao) {
    const num = icao[2].replace(/^0+(?=\d)/, "");
    if (/[A-Z]$/.test(num)) return { flight: icao[1] + num, icao: icao[1] + num };
    const iataCode = Object.entries(AIRLINES).find(([, v]) => v === icao[1])?.[0];
    return { flight: `${iataCode ?? icao[1]} ${num}`, icao: icao[1] + num, ...(iataCode ? { iata: iataCode + num } : {}) };
  }
  const iata = /^([A-Z\d]{2})(\d{1,4}[A-Z]?)$/.exec(t);
  if (iata && !/^\d\d$/.test(iata[1])) {
    const num = iata[2].replace(/^0+(?=\d)/, "");
    const code = AIRLINES[iata[1]];
    return { flight: `${iata[1]} ${num}`, iata: iata[1] + num, ...(code ? { icao: code + num } : {}) };
  }
  throw new ToolError(`"${raw}" doesn't look like a flight number (like BA 117 or UA2402).`);
}

/** "today", "tomorrow", "2026-11-24", "Nov 24" → YYYY-MM-DD. */
export function parseFlightDate(raw: string | undefined, now: number): string {
  const s = raw?.trim().toLowerCase();
  if (!s || s === "today") return localDay(now);
  if (s === "tomorrow") return localDay(now + 86400_000);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const year = new Date(now).getFullYear();
  // V8 reads a bare "dec 1" as 2001, so a date without a year gets this one.
  for (const cand of /\b\d{4}\b/.test(s) ? [s] : [`${s} ${year}`]) {
    const t = Date.parse(cand);
    if (!Number.isNaN(t)) {
      let day = localDay(t);
      // "Jan 3" said in December means next year.
      if (localMidnight(day) < now - 2 * 86400_000 && cand !== s) day = localDay(Date.parse(`${s} ${year + 1}`));
      return day;
    }
  }
  throw new ToolError(`Couldn't read "${raw}" as a date (try 2026-11-24, today or tomorrow).`);
}

type AdsbdbRoute = {
  response?: { flightroute?: { callsign_icao?: string; airline?: { name?: string }; origin?: Airport; destination?: Airport } } | string;
};
type Airport = { iata_code?: string; name?: string; municipality?: string };

const airportName = (a: Airport | undefined): string | undefined => {
  if (!a) return undefined;
  const name = clean(a.name, 50).replace(/ International Airport$| Airport$/, "");
  return name ? `${name}${a.iata_code ? ` (${clean(a.iata_code, 4)})` : ""}` : undefined;
};

export function parseAdsbdb(j: AdsbdbRoute): Route | undefined {
  const r = typeof j.response === "object" ? j.response?.flightroute : undefined;
  if (!r) return undefined;
  return { callsign: clean(r.callsign_icao, 10) || undefined, airline: clean(r.airline?.name, 40) || undefined, from: airportName(r.origin), to: airportName(r.destination) };
}

type AdsbAc = { flight?: string; alt_baro?: number | "ground"; alt_geom?: number; gs?: number; seen?: number };

/** The callsign's live state: "air" with altitude, "ground", or "none" (not seen). */
export function parseLive(j: { ac?: AdsbAc[] }): { state: "air" | "ground" | "none"; alt?: number } {
  const ac = (j.ac ?? []).filter((a) => (a.seen ?? 0) < 120);
  const air = ac.find((a) => (typeof a.alt_baro === "number" && a.alt_baro > 0) || (typeof a.alt_geom === "number" && a.alt_geom > 300 && (a.gs ?? 0) > 60));
  if (air) return { state: "air", alt: typeof air.alt_baro === "number" ? air.alt_baro : air.alt_geom };
  if (ac.some((a) => a.alt_baro === "ground" || (a.gs ?? 99) < 40)) return { state: "ground" };
  return { state: "none" };
}

const LOW_ALT_FT = 12_000;
/** Out of sight this long at cruise: assume it landed somewhere without coverage. */
const LOST_MS = 16 * HOUR;
const DONE_AFTER_LANDING_MS = 12 * HOUR;
const WINDOW_MS = 36 * HOUR;

const routeText = (r: Route | undefined) => (r?.from && r?.to ? ` (${r.from} → ${r.to})` : "");

export const flightKind: WatcherKindImpl<FlightSpec, FlightState> = {
  kind: "flight",
  defaultIntervalMs: HOUR,
  create(target, opts, now) {
    const f = parseFlight(target);
    const date = parseFlightDate(opts.date, now);
    if (localMidnight(date) + WINDOW_MS < now) throw new ToolError(`${f.flight} on ${date} is in the past.`);
    return {
      spec: { ...f, date },
      state: { phase: "waiting" },
      label: opts.label?.trim() || f.flight,
      intervalMs: opts.intervalMs ?? HOUR,
      target: `${f.icao ?? f.iata}@${date}`,
      note: "Best effort from public flight tracking (ADS-B): it can tell when the plane is in the air and when it lands, but has no schedules, gates or delays.",
    };
  },
  url: (s) => `https://globe.adsb.lol/?callsign=${encodeURIComponent(s.icao ?? s.iata ?? "")}`,
  briefStatus(label, spec, st, now) {
    if (st.phase === "air") return `${label}${routeText(st.route)} is in the air.`;
    if (st.phase === "waiting" && spec.date === localDay(now)) return `${label}${routeText(st.route)} flies today.`;
    return undefined;
  },
  async check(ctx: CheckCtx, spec, state): Promise<CheckOutcome<FlightState>> {
    const st: FlightState = { ...state };
    const start = localMidnight(spec.date);
    const end = start + WINDOW_MS;
    if (st.phase === "landed") {
      if (ctx.now - (st.landedAt ?? ctx.now) >= DONE_AFTER_LANDING_MS) return { state: st, value: "landed", events: [], done: true };
    } else if (st.phase === "waiting" && ctx.now > end) {
      return { state: st, value: "not seen flying", events: [], done: true, note: `Never saw ${spec.flight} in the air on ${spec.date}.` };
    }
    if (!st.routeTried) {
      st.routeTried = true;
      for (const cs of [spec.icao, spec.iata].filter((x): x is string => !!x)) {
        try {
          const r = parseAdsbdb(await getJson<AdsbdbRoute>(ctx, `https://api.adsbdb.com/v0/callsign/${encodeURIComponent(cs)}`));
          if (r) {
            st.route = r;
            break;
          }
        } catch {}
      }
    }
    const callsign = st.route?.callsign ?? spec.icao ?? spec.iata!;
    const live = parseLive(await getJson<{ ac?: AdsbAc[] }>(ctx, `https://api.adsb.lol/v2/callsign/${encodeURIComponent(callsign)}`));
    const events: WatchEvent[] = [];
    const url = flightKind.url!(spec);
    const inWindow = ctx.now >= start - 2 * HOUR && ctx.now <= end;
    if (live.state === "air") {
      st.lastSeenAt = ctx.now;
      st.lastAlt = live.alt;
      if (st.phase === "waiting" && inWindow) {
        st.phase = "air";
        st.airborneAt = ctx.now;
        events.push({
          event: `departed:${spec.date}`,
          title: `${spec.flight} is in the air`,
          body: `${spec.flight}${routeText(st.route)} has taken off${live.alt ? ` and is at ${live.alt.toLocaleString("en-US")} ft` : ""}.`,
          speech: `${ctx.label} has taken off.`,
          urgent: false,
          url,
        });
      }
    } else if (st.phase === "air") {
      const low = live.state === "ground" || (st.lastAlt ?? 0) < LOW_ALT_FT;
      if (low || ctx.now - (st.lastSeenAt ?? ctx.now) > LOST_MS) {
        st.phase = "landed";
        st.landedAt = ctx.now;
        const at = st.route?.to ? ` at ${st.route.to}` : "";
        events.push({
          event: `landed:${spec.date}`,
          title: `${spec.flight} has ${live.state === "ground" ? "" : "probably "}landed`,
          body: `${spec.flight} has ${live.state === "ground" ? "" : "probably "}landed${at}.`,
          speech: `${ctx.label} has ${live.state === "ground" ? "" : "probably "}landed${at}.`,
          urgent: false,
          url,
        });
      }
    }
    const value =
      st.phase === "air"
        ? live.state === "air"
          ? `in the air${st.lastAlt ? ` at ${st.lastAlt.toLocaleString("en-US")} ft` : ""}`
          : "in the air (out of tracking range)"
        : st.phase === "landed"
          ? "landed (probably)"
          : live.state === "ground" && inWindow
            ? "on the ground, not airborne yet"
            : "not airborne yet";
    const busy = st.phase === "air" || inWindow;
    return { state: st, value, events, nextInMs: busy ? 10 * MINUTE : HOUR };
  },
};
