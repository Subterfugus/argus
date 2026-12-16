/**
 * Dependency-free iCalendar (RFC 5545) reader for private calendar feeds (Canvas, Google Calendar's
 * "secret address", Outlook published calendars).
 *
 * Supports: line unfolding, text escapes, VEVENT (VALARM etc. ignored), DTSTART/DTEND/DURATION with
 * TZID (IANA, Windows names and "/mozilla.org/…/Area/City" prefixes), UTC ("…Z"), floating (local) and
 * VALUE=DATE (all-day); RRULE FREQ=DAILY/WEEKLY/MONTHLY/YEARLY with INTERVAL, COUNT, UNTIL, BYDAY
 * (incl. ordinals like 2MO / -1FR), BYMONTHDAY, BYMONTH, WKST; EXDATE; RECURRENCE-ID overrides;
 * STATUS:CANCELLED. Recurrences are expanded in the event's own wall-clock time zone (so a weekly
 * 09:00 class stays at 09:00 across DST) and only inside the requested window.
 */

export interface IcsDate {
  y: number;
  m: number; // 1..12
  d: number;
  hh: number;
  mm: number;
  ss: number;
  /** IANA zone, "UTC", or "floating" (this PC's local time). All-day dates are floating. */
  zone: string;
  allDay: boolean;
}

export interface IcsEvent {
  uid: string;
  summary: string;
  location?: string;
  description?: string;
  url?: string;
  start: IcsDate;
  end?: IcsDate;
  /** DURATION in ms (used when there's no DTEND). */
  durationMs?: number;
  rrule?: string;
  exdates: number[];
  /** Date-only EXDATEs of a timed series (VALUE=DATE): that day's run, whatever its time. */
  exdays?: IcsDate[];
  recurrenceId?: number;
  cancelled: boolean;
  /** VALARM triggers before (or at) the start, in minutes, soonest-to-start first ([10, 30]). */
  alarms?: number[];
}

export interface Occurrence {
  uid: string;
  title: string;
  start: number;
  end?: number;
  allDay: boolean;
  location?: string;
  due: boolean;
  /** The event's VALARM triggers, minutes before the start. */
  alarms?: number[];
}

// ───────────────────────────── lines ─────────────────────────────

export function unfold(text: string): string[] {
  return text
    .replace(/^﻿/, "")
    .replace(/\r\n|\r/g, "\n")
    .replace(/\n[ \t]/g, "")
    .split("\n")
    .filter((l) => l.trim().length > 0);
}

export interface IcsLine {
  name: string;
  params: Record<string, string>;
  value: string;
}

/** NAME;P1=a;P2="b:c":value — the first ':' outside quotes ends the parameters. */
export function parseLine(line: string): IcsLine | null {
  let i = 0;
  let q = false;
  for (; i < line.length; i++) {
    const c = line[i];
    if (c === '"') q = !q;
    else if (c === ":" && !q) break;
  }
  if (i >= line.length) return null;
  const head = line.slice(0, i);
  const value = line.slice(i + 1);
  const parts: string[] = [];
  let cur = "";
  q = false;
  for (const c of head) {
    if (c === '"') q = !q;
    if (c === ";" && !q) {
      parts.push(cur);
      cur = "";
    } else cur += c;
  }
  parts.push(cur);
  const name = parts[0].toUpperCase();
  const params: Record<string, string> = {};
  for (const p of parts.slice(1)) {
    const eq = p.indexOf("=");
    if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, "");
  }
  return { name, params, value };
}

export function unescapeText(v: string): string {
  return v.replace(/\\([\\;,nN])/g, (_m, c: string) => (c === "n" || c === "N" ? "\n" : c));
}

// ───────────────────────────── time zones ─────────────────────────────

/** Common Windows (Outlook/Exchange) zone names → IANA. */
const WINDOWS_ZONES: Record<string, string> = {
  "Dateline Standard Time": "Etc/GMT+12",
  "Hawaiian Standard Time": "Pacific/Honolulu",
  "Alaskan Standard Time": "America/Anchorage",
  "Pacific Standard Time": "America/Los_Angeles",
  "Mountain Standard Time": "America/Denver",
  "US Mountain Standard Time": "America/Phoenix",
  "Central Standard Time": "America/Chicago",
  "Canada Central Standard Time": "America/Regina",
  "Central America Standard Time": "America/Guatemala",
  "Eastern Standard Time": "America/New_York",
  "US Eastern Standard Time": "America/Indianapolis",
  "Atlantic Standard Time": "America/Halifax",
  "Newfoundland Standard Time": "America/St_Johns",
  "SA Pacific Standard Time": "America/Bogota",
  "E. South America Standard Time": "America/Sao_Paulo",
  "Argentina Standard Time": "America/Buenos_Aires",
  "UTC": "UTC",
  "Coordinated Universal Time": "UTC",
  "GMT Standard Time": "Europe/London",
  "Greenwich Standard Time": "Atlantic/Reykjavik",
  "W. Europe Standard Time": "Europe/Berlin",
  "Central Europe Standard Time": "Europe/Budapest",
  "Central European Standard Time": "Europe/Warsaw",
  "Romance Standard Time": "Europe/Paris",
  "E. Europe Standard Time": "Europe/Chisinau",
  "FLE Standard Time": "Europe/Kiev",
  "GTB Standard Time": "Europe/Bucharest",
  "Russian Standard Time": "Europe/Moscow",
  "Turkey Standard Time": "Europe/Istanbul",
  "Israel Standard Time": "Asia/Jerusalem",
  "South Africa Standard Time": "Africa/Johannesburg",
  "Arabian Standard Time": "Asia/Dubai",
  "Pakistan Standard Time": "Asia/Karachi",
  "India Standard Time": "Asia/Calcutta",
  "SE Asia Standard Time": "Asia/Bangkok",
  "China Standard Time": "Asia/Shanghai",
  "Singapore Standard Time": "Asia/Singapore",
  "Taipei Standard Time": "Asia/Taipei",
  "Tokyo Standard Time": "Asia/Tokyo",
  "Korea Standard Time": "Asia/Seoul",
  "AUS Eastern Standard Time": "Australia/Sydney",
  "E. Australia Standard Time": "Australia/Brisbane",
  "Cen. Australia Standard Time": "Australia/Adelaide",
  "W. Australia Standard Time": "Australia/Perth",
  "New Zealand Standard Time": "Pacific/Auckland",
};

const zoneOk = new Map<string, boolean>();
function validZone(z: string): boolean {
  let ok = zoneOk.get(z);
  if (ok === undefined) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: z });
      ok = true;
    } catch {
      ok = false;
    }
    zoneOk.set(z, ok);
  }
  return ok;
}

Object.assign(WINDOWS_ZONES, {
  "Aleutian Standard Time": "America/Adak",
  "Pacific Standard Time (Mexico)": "America/Tijuana",
  "Mountain Standard Time (Mexico)": "America/Mazatlan",
  "Central Standard Time (Mexico)": "America/Mexico_City",
  "Mexico Standard Time": "America/Mexico_City",
  "Cuba Standard Time": "America/Havana",
  "Venezuela Standard Time": "America/Caracas",
  "SA Western Standard Time": "America/La_Paz",
  "Pacific SA Standard Time": "America/Santiago",
  "SA Eastern Standard Time": "America/Cayenne",
  "Montevideo Standard Time": "America/Montevideo",
  "Morocco Standard Time": "Africa/Casablanca",
  "W. Central Africa Standard Time": "Africa/Lagos",
  "Egypt Standard Time": "Africa/Cairo",
  "Jordan Standard Time": "Asia/Amman",
  "Middle East Standard Time": "Asia/Beirut",
  "Arab Standard Time": "Asia/Riyadh",
  "Arabic Standard Time": "Asia/Baghdad",
  "E. Africa Standard Time": "Africa/Nairobi",
  "Iran Standard Time": "Asia/Tehran",
  "Afghanistan Standard Time": "Asia/Kabul",
  "West Asia Standard Time": "Asia/Tashkent",
  "Sri Lanka Standard Time": "Asia/Colombo",
  "Nepal Standard Time": "Asia/Kathmandu",
  "Bangladesh Standard Time": "Asia/Dhaka",
  "Myanmar Standard Time": "Asia/Yangon",
  "North Asia Standard Time": "Asia/Krasnoyarsk",
  "W. Australia Standard Time": "Australia/Perth",
  "AUS Central Standard Time": "Australia/Darwin",
  "Tasmania Standard Time": "Australia/Hobart",
  "West Pacific Standard Time": "Pacific/Port_Moresby",
  "Fiji Standard Time": "Pacific/Fiji",
  "Tonga Standard Time": "Pacific/Tongatapu",
  "UTC-11": "Etc/GMT+11",
  "UTC-02": "Etc/GMT+2",
  "UTC+12": "Etc/GMT-12",
});
const WINDOWS_LOWER = new Map(Object.entries(WINDOWS_ZONES).map(([k, v]) => [k.toLowerCase(), v]));

/**
 * Outlook's display names ("(UTC-05:00) Eastern Time (US & Canada)"), without the "(UTC…)" label, → IANA. Outlook
 * and Exchange write these as the TZID when a calendar is published.
 */
const OUTLOOK_ZONES: Record<string, string> = {
  "international date line west": "Etc/GMT+12",
  "coordinated universal time-11": "Etc/GMT+11",
  hawaii: "Pacific/Honolulu",
  alaska: "America/Anchorage",
  "baja california": "America/Tijuana",
  "pacific time (us & canada)": "America/Los_Angeles",
  arizona: "America/Phoenix",
  "chihuahua, la paz, mazatlan": "America/Mazatlan",
  "mountain time (us & canada)": "America/Denver",
  "central america": "America/Guatemala",
  "central time (us & canada)": "America/Chicago",
  "guadalajara, mexico city, monterrey": "America/Mexico_City",
  saskatchewan: "America/Regina",
  "bogota, lima, quito, rio branco": "America/Bogota",
  "eastern time (us & canada)": "America/New_York",
  "indiana (east)": "America/Indiana/Indianapolis",
  havana: "America/Havana",
  "atlantic time (canada)": "America/Halifax",
  caracas: "America/Caracas",
  "georgetown, la paz, manaus, san juan": "America/La_Paz",
  santiago: "America/Santiago",
  newfoundland: "America/St_Johns",
  brasilia: "America/Sao_Paulo",
  "city of buenos aires": "America/Argentina/Buenos_Aires",
  "buenos aires": "America/Argentina/Buenos_Aires",
  "cayenne, fortaleza": "America/Cayenne",
  montevideo: "America/Montevideo",
  "coordinated universal time": "UTC",
  "dublin, edinburgh, lisbon, london": "Europe/London",
  "monrovia, reykjavik": "Atlantic/Reykjavik",
  casablanca: "Africa/Casablanca",
  "amsterdam, berlin, bern, rome, stockholm, vienna": "Europe/Berlin",
  "belgrade, bratislava, budapest, ljubljana, prague": "Europe/Budapest",
  "brussels, copenhagen, madrid, paris": "Europe/Paris",
  "sarajevo, skopje, warsaw, zagreb": "Europe/Warsaw",
  "west central africa": "Africa/Lagos",
  "athens, bucharest": "Europe/Bucharest",
  beirut: "Asia/Beirut",
  cairo: "Africa/Cairo",
  "harare, pretoria": "Africa/Johannesburg",
  "helsinki, kyiv, riga, sofia, tallinn, vilnius": "Europe/Helsinki",
  jerusalem: "Asia/Jerusalem",
  amman: "Asia/Amman",
  baghdad: "Asia/Baghdad",
  istanbul: "Europe/Istanbul",
  "kuwait, riyadh": "Asia/Riyadh",
  minsk: "Europe/Minsk",
  "moscow, st. petersburg": "Europe/Moscow",
  "moscow, st. petersburg, volgograd": "Europe/Moscow",
  nairobi: "Africa/Nairobi",
  tehran: "Asia/Tehran",
  "abu dhabi, muscat": "Asia/Dubai",
  baku: "Asia/Baku",
  kabul: "Asia/Kabul",
  "ashgabat, tashkent": "Asia/Tashkent",
  "islamabad, karachi": "Asia/Karachi",
  "chennai, kolkata, mumbai, new delhi": "Asia/Kolkata",
  "sri jayawardenepura": "Asia/Colombo",
  kathmandu: "Asia/Kathmandu",
  astana: "Asia/Almaty",
  dhaka: "Asia/Dhaka",
  "yangon (rangoon)": "Asia/Yangon",
  "bangkok, hanoi, jakarta": "Asia/Bangkok",
  krasnoyarsk: "Asia/Krasnoyarsk",
  "beijing, chongqing, hong kong, urumqi": "Asia/Shanghai",
  "kuala lumpur, singapore": "Asia/Singapore",
  perth: "Australia/Perth",
  taipei: "Asia/Taipei",
  ulaanbaatar: "Asia/Ulaanbaatar",
  "osaka, sapporo, tokyo": "Asia/Tokyo",
  seoul: "Asia/Seoul",
  adelaide: "Australia/Adelaide",
  darwin: "Australia/Darwin",
  brisbane: "Australia/Brisbane",
  "canberra, melbourne, sydney": "Australia/Sydney",
  "guam, port moresby": "Pacific/Port_Moresby",
  hobart: "Australia/Hobart",
  vladivostok: "Asia/Vladivostok",
  "auckland, wellington": "Pacific/Auckland",
  fiji: "Pacific/Fiji",
  "nuku'alofa": "Pacific/Tongatapu",
};
/** "(UTC-05:00) ", "(GMT+01:00) ", "(UTC) " at the start of an Outlook label. */
const LABEL_RE = /^\(\s*(?:utc|gmt)\s*(?:([+-])\s*(\d{1,2})(?::?(\d{2}))?)?\s*\)\s*/i;

function outlookZone(t: string): string | null {
  const name = t.replace(LABEL_RE, "").toLowerCase().replace(/\s+/g, " ").trim();
  if (!name || name === t.toLowerCase().trim()) return OUTLOOK_ZONES[name] ?? null;
  const hit = OUTLOOK_ZONES[name];
  if (hit) return hit;
  // Labels change a little between Windows versions ("Kyiv"/"Kiev", "Moscow, St. Petersburg, Volgograd"): the
  // first place named is enough.
  for (const [k, v] of Object.entries(OUTLOOK_ZONES)) {
    const first = k.split(",")[0];
    if (first.length >= 5 && name.startsWith(first)) return v;
  }
  return null;
}

/** A fixed UTC offset (minutes east) → a zone: "Etc/GMT+5" for whole hours, else a custom fixed zone. */
function fixedZone(minutes: number): string {
  if (minutes === 0) return "UTC";
  if (minutes % 60 === 0 && Math.abs(minutes) <= 14 * 60) return `Etc/GMT${minutes > 0 ? "-" : "+"}${Math.abs(minutes / 60)}`;
  const id = `vtz:fixed:${minutes}`;
  if (!customZones.has(id)) customZones.set(id, { obs: [], fixed: minutes * 60_000, years: new Map() });
  return id;
}

/**
 * TZID → IANA zone, or "floating" when unknown (treated as this PC's local time). In order: UTC, Windows names,
 * IANA names (also at the end of "/mozilla.org/…/Europe/Berlin"), Outlook display names, the feed's own
 * VTIMEZONE (`feedZones`, from parseIcs), and last the "(UTC±hh:mm)" offset in an Outlook label.
 */
export function resolveZone(tzid: string | undefined, feedZones?: Map<string, string>): string {
  if (!tzid) return "floating";
  const t = tzid.trim().replace(/^"|"$/g, "");
  if (/^(utc|gmt|z|etc\/utc|etc\/gmt|utc\+00:?00|gmt\+00:?00)$/i.test(t)) return "UTC";
  const win = WINDOWS_ZONES[t] ?? WINDOWS_LOWER.get(t.toLowerCase());
  if (win) return win;
  if (validZone(t)) return t;
  const m = t.match(/([A-Za-z_]+\/[A-Za-z_]+(?:\/[A-Za-z_]+)?)$/); // "/mozilla.org/20070129_1/Europe/Berlin"
  if (m && validZone(m[1])) return m[1];
  const outlook = outlookZone(t);
  if (outlook) return outlook;
  const own = feedZones?.get(t);
  if (own) return own;
  // "Eastern Standard Time 1" and the like. Never the "UTC" key: every Outlook label contains "(UTC…".
  const lower = t.toLowerCase();
  for (const [k, v] of WINDOWS_LOWER) if (k.endsWith("standard time") && lower.includes(k)) return v;
  const label = LABEL_RE.exec(t);
  if (label) return label[1] ? fixedZone((label[1] === "-" ? -1 : 1) * (Number(label[2]) * 60 + Number(label[3] ?? 0))) : "UTC";
  return "floating";
}

// ───────────────────────────── a feed's own VTIMEZONE definitions ─────────────────────────────

/** One STANDARD or DAYLIGHT block: from its onset (wall time, in the offset before it) the offset is `to`. */
interface Observance {
  start: IcsDate;
  from: number;
  to: number;
  rrule?: string;
  rdates: IcsDate[];
}
interface CustomZone {
  obs: Observance[];
  /** A fixed offset (ms), for "(UTC+05:30) …" labels. */
  fixed?: number;
  /** Transitions (instant, offset) of the years around each year asked about. */
  years: Map<number, { at: number; off: number }[]>;
}
/** "vtz:<hash>" → the zone. Shared by every feed (the same definition gets the same id). */
const customZones = new Map<string, CustomZone>();

/** "+0530" / "-0400" → ms. */
function utcOffset(v: string): number | null {
  const m = /^([+-])(\d{2})(\d{2})(\d{2})?$/.exec(v.trim());
  if (!m) return null;
  return (m[1] === "-" ? -1 : 1) * ((+m[2] * 60 + +m[3]) * 60 + +(m[4] ?? 0)) * 1000;
}

function hash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

/** The VTIMEZONE blocks of a feed → TZID → custom zone id. Blocks Argus can't read are left out. */
function feedTimeZones(lines: string[]): Map<string, string> {
  const out = new Map<string, string>();
  let tzid: string | null = null;
  let body: string[] = [];
  let obs: Observance[] = [];
  let cur: { kind: string; start?: IcsDate; from?: number | null; to?: number | null; rrule?: string; rdates: IcsDate[] } | null = null;
  for (const raw of lines) {
    const l = parseLine(raw);
    if (!l) continue;
    const v = l.value.trim().toUpperCase();
    if (l.name === "BEGIN" && v === "VTIMEZONE") {
      tzid = "";
      body = [];
      obs = [];
      continue;
    }
    if (tzid === null) continue;
    body.push(raw);
    if (l.name === "END" && v === "VTIMEZONE") {
      if (tzid && obs.length) {
        const id = `vtz:${hash(body.join("\n"))}`;
        if (!customZones.has(id)) customZones.set(id, { obs, years: new Map() });
        out.set(tzid, id);
      }
      tzid = null;
      continue;
    }
    if (l.name === "TZID" && !cur) tzid = l.value.trim().replace(/^"|"$/g, "");
    else if (l.name === "BEGIN" && (v === "STANDARD" || v === "DAYLIGHT")) cur = { kind: v, rdates: [] };
    else if (cur && l.name === "END") {
      if (cur.start && cur.from != null && cur.to != null) obs.push({ start: { ...cur.start, zone: "UTC", allDay: false }, from: cur.from, to: cur.to, rrule: cur.rrule, rdates: cur.rdates });
      cur = null;
    } else if (cur) {
      if (l.name === "DTSTART") cur.start = parseIcsDate(l.value) ?? undefined;
      else if (l.name === "TZOFFSETFROM") cur.from = utcOffset(l.value);
      else if (l.name === "TZOFFSETTO") cur.to = utcOffset(l.value);
      else if (l.name === "RRULE") cur.rrule = l.value.trim();
      else if (l.name === "RDATE") for (const x of l.value.split(",")) {
        const d = parseIcsDate(x);
        if (d) cur.rdates.push({ ...d, zone: "UTC", allDay: false });
      }
    }
  }
  return out;
}

/** Onsets of a custom zone's observances in the years around `y`, as real instants, soonest first. */
function transitionsAround(z: CustomZone, y: number): { at: number; off: number }[] {
  let list = z.years.get(y);
  if (list) return list;
  const from = Date.UTC(y - 1, 0, 1);
  const to = Date.UTC(y + 1, 0, 1);
  list = [];
  for (const o of z.obs) {
    // Wall times of the onsets, read as if UTC; the real instant is that minus the offset before the change.
    const walls = [icsDateToEpoch(o.start), ...o.rdates.map(icsDateToEpoch)];
    if (o.rrule) walls.push(...expandRrule(o.start, o.rrule, from, to, 20_000));
    for (const w of walls) list.push({ at: w - o.from, off: o.to });
  }
  list.sort((a, b) => a.at - b.at);
  if (z.years.size > 50) z.years.clear();
  z.years.set(y, list);
  return list;
}

function customOffset(z: CustomZone, ms: number): number {
  if (z.fixed !== undefined) return z.fixed;
  const list = transitionsAround(z, new Date(ms).getUTCFullYear());
  let off: number | null = null;
  for (const t of list) {
    if (t.at > ms) break;
    off = t.off;
  }
  if (off !== null) return off;
  // Before every onset Argus knows of: the offset the earliest observance changes from.
  const first = [...z.obs].sort((a, b) => icsDateToEpoch(a.start) - icsDateToEpoch(b.start))[0];
  return first ? first.from : 0;
}

const dtfCache = new Map<string, Intl.DateTimeFormat>();
function dtf(zone: string): Intl.DateTimeFormat {
  let f = dtfCache.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
    dtfCache.set(zone, f);
  }
  return f;
}

/** Offset (ms) of `zone` from UTC at instant `ms`. */
export function zoneOffset(ms: number, zone: string): number {
  if (zone.startsWith("vtz:")) {
    const z = customZones.get(zone);
    return z ? customOffset(z, ms) : 0;
  }
  const parts: Record<string, number> = {};
  for (const p of dtf(zone).formatToParts(new Date(ms))) if (p.type !== "literal") parts[p.type] = Number(p.value);
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour === 24 ? 0 : parts.hour, parts.minute, parts.second);
  return asUtc - (ms - (ms % 1000));
}

/** Wall-clock time in `zone` → epoch ms. Non-existent times (spring forward) move forward by the gap. */
export function wallToEpoch(y: number, m: number, d: number, hh: number, mm: number, ss: number, zone: string): number {
  if (zone === "floating") return new Date(y, m - 1, d, hh, mm, ss).getTime();
  const guess = Date.UTC(y, m - 1, d, hh, mm, ss);
  if (zone === "UTC") return guess;
  const o1 = zoneOffset(guess, zone);
  let t = guess - o1;
  const o2 = zoneOffset(t, zone);
  if (o2 !== o1) {
    const t2 = guess - o2;
    // Spring-forward gap: neither candidate maps back to the wall time; take the later instant.
    t = zoneOffset(t2, zone) === o2 ? t2 : Math.max(t, t2);
  }
  return t;
}

export function icsDateToEpoch(d: IcsDate): number {
  return wallToEpoch(d.y, d.m, d.d, d.hh, d.mm, d.ss, d.allDay ? "floating" : d.zone);
}

/** "20261118", "20261118T090000", "20261118T090000Z" with optional TZID / VALUE=DATE. */
export function parseIcsDate(value: string, params: Record<string, string> = {}, feedZones?: Map<string, string>): IcsDate | null {
  const v = value.trim();
  const m = v.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/);
  if (!m) return null;
  const allDay = !m[4] || params.VALUE === "DATE";
  const zone = m[7] ? "UTC" : resolveZone(params.TZID, feedZones);
  return { y: +m[1], m: +m[2], d: +m[3], hh: allDay ? 0 : +m[4], mm: allDay ? 0 : +m[5], ss: allDay ? 0 : +(m[6] ?? 0), zone: allDay ? "floating" : zone, allDay };
}

/** "PT1H30M", "P1D", "-PT15M", "P2W" → ms. */
export function parseDurationIcs(v: string): number | null {
  const m = v.trim().match(/^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  if (!m) return null;
  const ms = (((+(m[2] ?? 0) * 7 + +(m[3] ?? 0)) * 24 + +(m[4] ?? 0)) * 60 + +(m[5] ?? 0)) * 60_000 + +(m[6] ?? 0) * 1000;
  return m[1] === "-" ? -ms : ms;
}

// ───────────────────────────── parsing ─────────────────────────────

export function parseIcs(text: string): IcsEvent[] {
  const out: IcsEvent[] = [];
  const lines = unfold(text);
  // The feed's own zones first: VTIMEZONE blocks may come after the events that use them.
  const tzs = feedTimeZones(lines);
  let ev: (Partial<IcsEvent> & { exdates: number[]; rawEx: IcsDate[]; alarms: number[] }) | null = null;
  let depth = 0; // nesting inside VEVENT (VALARM…)
  let inAlarm = false;
  for (const raw of lines) {
    const l = parseLine(raw);
    if (!l) continue;
    if (l.name === "BEGIN") {
      const what = l.value.trim().toUpperCase();
      if (what === "VEVENT" && !ev) {
        ev = { exdates: [], rawEx: [], alarms: [], cancelled: false };
        depth = 0;
      } else if (ev) {
        depth++;
        inAlarm = depth === 1 && what === "VALARM";
      }
      continue;
    }
    if (l.name === "END") {
      const what = l.value.trim().toUpperCase();
      if (ev && what === "VEVENT" && depth === 0) {
        if (ev.start) {
          const { rawEx, alarms, ...rest } = ev;
          const e = { uid: ev.uid ?? `noid-${out.length}`, summary: ev.summary ?? "(no title)", ...rest, exdates: [...ev.exdates], cancelled: !!ev.cancelled } as IcsEvent;
          for (const d of rawEx) {
            // A date-only EXDATE of a timed series names that day.
            if (d.allDay && !ev.start.allDay) (e.exdays ??= []).push(d);
            else e.exdates.push(icsDateToEpoch(d));
          }
          if (alarms.length) e.alarms = [...new Set(alarms)].sort((a, b) => a - b);
          out.push(e);
        }
        ev = null;
      } else if (ev && depth > 0) {
        depth--;
        inAlarm = false;
      }
      continue;
    }
    if (ev && inAlarm && l.name === "TRIGGER") {
      // Relative to the start only ("-PT15M", "-P0DT0H30M0S"); absolute and RELATED=END triggers are skipped.
      const ms = l.params.VALUE === "DATE-TIME" || /^end$/i.test(l.params.RELATED ?? "") ? null : parseDurationIcs(l.value);
      if (ms !== null && ms <= 0 && ms >= -28 * 86400_000) ev.alarms.push(Math.round(-ms / 60_000));
      continue;
    }
    if (!ev || depth > 0) continue;
    switch (l.name) {
      case "UID":
        ev.uid = l.value.trim();
        break;
      case "SUMMARY":
        ev.summary = unescapeText(l.value).trim();
        break;
      case "LOCATION":
        ev.location = unescapeText(l.value).trim() || undefined;
        break;
      case "DESCRIPTION":
        ev.description = unescapeText(l.value);
        break;
      case "URL":
        ev.url = l.value.trim();
        break;
      case "DTSTART":
        ev.start = parseIcsDate(l.value, l.params, tzs) ?? undefined;
        break;
      case "DTEND":
      case "DUE":
        ev.end = parseIcsDate(l.value, l.params, tzs) ?? undefined;
        break;
      case "DURATION":
        ev.durationMs = parseDurationIcs(l.value) ?? undefined;
        break;
      case "RRULE":
        ev.rrule = l.value.trim();
        break;
      case "EXDATE":
        for (const v of l.value.split(",")) {
          const d = parseIcsDate(v, l.params, tzs);
          if (d) ev.rawEx.push(d);
        }
        break;
      case "RECURRENCE-ID": {
        const d = parseIcsDate(l.value, l.params, tzs);
        if (d) ev.recurrenceId = icsDateToEpoch(d);
        break;
      }
      case "STATUS":
        ev.cancelled = /^cancel/i.test(l.value.trim());
        break;
    }
  }
  return out;
}

// ───────────────────────────── recurrence ─────────────────────────────

const WD: Record<string, number> = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

interface Rule {
  freq: "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";
  interval: number;
  count?: number;
  until?: number;
  byday: { n: number; wd: number }[];
  bymonthday: number[];
  bymonth: number[];
  /** BYSETPOS: which of each period's candidates (1 = first, -1 = last). */
  bysetpos: number[];
  wkst: number;
}

/** `zone`: the event's, for an UNTIL written without "Z" (RFC 5545 wants UTC; some feeds write local time). */
export function parseRrule(s: string, zone = "floating"): Rule | null {
  const kv: Record<string, string> = {};
  for (const p of s.split(";")) {
    const eq = p.indexOf("=");
    if (eq > 0) kv[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1);
  }
  const freq = kv.FREQ as Rule["freq"];
  if (!["DAILY", "WEEKLY", "MONTHLY", "YEARLY"].includes(freq)) return null;
  const r: Rule = { freq, interval: Math.max(1, Number(kv.INTERVAL) || 1), byday: [], bymonthday: [], bymonth: [], bysetpos: [], wkst: WD[kv.WKST?.toUpperCase()] ?? 1 };
  if (kv.COUNT) r.count = Math.max(0, Number(kv.COUNT) || 0);
  if (kv.UNTIL) {
    const u = parseIcsDate(kv.UNTIL);
    const z = u?.zone === "UTC" ? "UTC" : zone;
    if (u) r.until = u.allDay ? wallToEpoch(u.y, u.m, u.d, 23, 59, 59, zone) : wallToEpoch(u.y, u.m, u.d, u.hh, u.mm, u.ss, z);
  }
  for (const b of (kv.BYDAY ?? "").split(",").filter(Boolean)) {
    const m = b.trim().match(/^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/i);
    if (m) r.byday.push({ n: m[1] ? Number(m[1]) : 0, wd: WD[m[2].toUpperCase()] });
  }
  r.bymonthday = (kv.BYMONTHDAY ?? "").split(",").map(Number).filter((n) => Number.isInteger(n) && n !== 0 && Math.abs(n) <= 31);
  r.bymonth = (kv.BYMONTH ?? "").split(",").map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 12);
  r.bysetpos = (kv.BYSETPOS ?? "").split(",").map(Number).filter((n) => Number.isInteger(n) && n !== 0 && Math.abs(n) <= 366);
  return r;
}

/** BYSETPOS over one period's candidates (sorted): the ones at those positions, in order. */
function setPos<T>(cands: T[], pos: number[]): T[] {
  if (!pos.length) return cands;
  const idx = new Set<number>();
  for (const p of pos) {
    const i = p > 0 ? p - 1 : cands.length + p;
    if (i >= 0 && i < cands.length) idx.add(i);
  }
  return [...idx].sort((a, b) => a - b).map((i) => cands[i]);
}

const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m: 1..12
const weekday = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d)).getUTCDay();

/** Days of month (y, m) matching BYDAY entries (ordinals count within the month). */
function monthDaysByDay(y: number, m: number, byday: Rule["byday"]): number[] {
  const n = daysIn(y, m);
  const out = new Set<number>();
  for (const b of byday) {
    const all: number[] = [];
    for (let d = 1; d <= n; d++) if (weekday(y, m, d) === b.wd) all.push(d);
    if (b.n === 0) all.forEach((d) => out.add(d));
    else {
      const d = b.n > 0 ? all[b.n - 1] : all[all.length + b.n];
      if (d) out.add(d);
    }
  }
  return [...out];
}

function monthDays(y: number, m: number, r: Rule, startDay: number): number[] {
  const n = daysIn(y, m);
  let days: number[];
  if (r.bymonthday.length) {
    days = r.bymonthday.map((d) => (d > 0 ? d : n + d + 1)).filter((d) => d >= 1 && d <= n);
    if (r.byday.length) {
      const ok = new Set(monthDaysByDay(y, m, r.byday.map((b) => ({ n: 0, wd: b.wd }))));
      days = days.filter((d) => ok.has(d));
    }
  } else if (r.byday.length) days = monthDaysByDay(y, m, r.byday);
  else days = startDay <= n ? [startDay] : [];
  return [...new Set(days)].sort((a, b) => a - b);
}

/**
 * Instance start times (epoch ms) of a recurring event, ascending, from DTSTART up to `to` (exclusive).
 * Instances that start before `from` are still counted for COUNT but not returned. Bounded.
 */
export function expandRrule(start: IcsDate, rruleText: string, from: number, to: number, maxIter = 50_000): number[] {
  const zone = start.allDay ? "floating" : start.zone;
  const r = parseRrule(rruleText, zone);
  const first = icsDateToEpoch(start);
  if (!r) return first < to && first >= from ? [first] : [];
  const out: number[] = [];
  let produced = 0;
  let iter = 0;
  const emit = (y: number, m: number, d: number): boolean => {
    // returns false to stop
    const t = wallToEpoch(y, m, d, start.hh, start.mm, start.ss, zone);
    if (t < first) return true; // before DTSTART (first period)
    if (r.until !== undefined && t > r.until) return false;
    if (t >= to) return false;
    produced++;
    if (r.count !== undefined && produced > r.count) return false;
    if (t >= from) out.push(t);
    return true;
  };
  const S = { y: start.y, m: start.m, d: start.d };
  if (r.freq === "DAILY") {
    const wds = new Set(r.byday.map((b) => b.wd));
    for (let k = 0; iter++ < maxIter; k += r.interval) {
      const dt = new Date(Date.UTC(S.y, S.m - 1, S.d + k));
      const y = dt.getUTCFullYear();
      const m = dt.getUTCMonth() + 1;
      const d = dt.getUTCDate();
      if (r.bymonth.length && !r.bymonth.includes(m)) continue;
      if (wds.size && !wds.has(dt.getUTCDay())) continue;
      if (!emit(y, m, d)) break;
    }
  } else if (r.freq === "WEEKLY") {
    const wds = r.byday.length ? [...new Set(r.byday.map((b) => b.wd))] : [weekday(S.y, S.m, S.d)];
    // Week start (WKST) of DTSTART's week.
    const sw = weekday(S.y, S.m, S.d);
    const back = (sw - r.wkst + 7) % 7;
    const order = wds.map((wd) => (wd - r.wkst + 7) % 7).sort((a, b) => a - b);
    outer: for (let w = 0; iter++ < maxIter; w += r.interval) {
      const week = order.map((off) => new Date(Date.UTC(S.y, S.m - 1, S.d - back + w * 7 + off))).filter((dt) => !r.bymonth.length || r.bymonth.includes(dt.getUTCMonth() + 1));
      for (const dt of setPos(week, r.bysetpos)) if (!emit(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate())) break outer;
    }
  } else if (r.freq === "MONTHLY") {
    outer: for (let k = 0; iter++ < maxIter; k += r.interval) {
      const total = S.m - 1 + k;
      const y = S.y + Math.floor(total / 12);
      const m = (total % 12) + 1;
      if (r.bymonth.length && !r.bymonth.includes(m)) continue;
      for (const d of setPos(monthDays(y, m, r, S.d), r.bysetpos)) if (!emit(y, m, d)) break outer;
    }
  } else {
    const months = r.bymonth.length ? [...r.bymonth].sort((a, b) => a - b) : [S.m];
    outer: for (let k = 0; iter++ < maxIter; k += r.interval) {
      const y = S.y + k;
      const cands: [number, number][] = [];
      for (const m of months) {
        const days = r.byday.length || r.bymonthday.length ? monthDays(y, m, r, S.d) : S.d <= daysIn(y, m) ? [S.d] : [];
        for (const d of days) cands.push([m, d]);
      }
      for (const [m, d] of setPos(cands, r.bysetpos)) if (!emit(y, m, d)) break outer;
      if (y > 9999) break;
    }
  }
  return out;
}

// ───────────────────────────── occurrences in a window ─────────────────────────────

/** Canvas assignments: UIDs like "event-assignment-123" or links to /assignments/. */
export function isDue(e: Pick<IcsEvent, "uid" | "url" | "description">): boolean {
  return /^event-assignment-/i.test(e.uid) || /\/assignments\//i.test(e.url ?? "") || /^https?:\/\/\S+\/assignments\/\d+/im.test(e.description ?? "");
}

function eventDuration(e: IcsEvent, startMs: number): number {
  if (e.end) {
    const end = icsDateToEpoch(e.end);
    if (end > startMs) return end - startMs;
  }
  if (e.durationMs !== undefined && e.durationMs > 0) return e.durationMs;
  return e.start.allDay ? 86400_000 : 0;
}

/** "y-m-d" of instant `t` as a wall date in `zone`. */
function wallDayKey(t: number, zone: string): string {
  const d = zone === "floating" ? new Date(t) : new Date(t + zoneOffset(t, zone));
  return zone === "floating" ? `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}` : `${d.getUTCFullYear()}-${d.getUTCMonth() + 1}-${d.getUTCDate()}`;
}

/** Local midnight `n` days after the local midnight `t`. */
function addLocalDays(t: number, n: number): number {
  const d = new Date(t);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n).getTime();
}

/** All event instances overlapping [from, to), sorted by start. */
export function occurrences(events: IcsEvent[], from: number, to: number): Occurrence[] {
  const out: Occurrence[] = [];
  // RECURRENCE-ID overrides replace the master's instance at that time.
  const overridden = new Map<string, Set<number>>();
  for (const e of events) if (e.recurrenceId !== undefined) (overridden.get(e.uid) ?? overridden.set(e.uid, new Set()).get(e.uid)!).add(e.recurrenceId);
  for (const e of events) {
    const first = icsDateToEpoch(e.start);
    const dur = eventDuration(e, first);
    const allDay = e.start.allDay;
    let starts: number[];
    if (e.rrule && e.recurrenceId === undefined) {
      // Look back by the duration so a multi-day instance that started earlier still shows.
      starts = expandRrule(e.start, e.rrule, from - dur - 3600_000, to);
      const ex = new Set(e.exdates);
      const exDays = new Set((e.exdays ?? []).map((d) => `${d.y}-${d.m}-${d.d}`));
      const ov = overridden.get(e.uid);
      starts = starts.filter((t) => !ex.has(t) && !ov?.has(t) && !(exDays.size && exDays.has(wallDayKey(t, e.start.zone))));
    } else starts = [first];
    if (e.cancelled) continue;
    // All-day events last whole days: 23 or 25 hours on the days the clocks change.
    const days = allDay ? Math.max(1, Math.round(dur / 86400_000)) : 0;
    for (const s of starts) {
      const end = allDay ? addLocalDays(s, days) : s + dur;
      const inWindow = dur > 0 ? s < to && end > from : s >= from && s < to;
      if (!inWindow) continue;
      out.push({ uid: e.uid, title: e.summary, start: s, ...(dur > 0 ? { end } : {}), allDay, ...(e.location ? { location: e.location } : {}), due: isDue(e), ...(e.alarms ? { alarms: e.alarms } : {}) });
    }
  }
  return out.sort((a, b) => a.start - b.start || a.title.localeCompare(b.title));
}
