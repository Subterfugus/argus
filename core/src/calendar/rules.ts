/**
 * Repeats of Argus events: the protocol's CalendarRepeat ⇄ an RFC 5545 RRULE (stored, and expanded by ics.ts's
 * DST-aware expandRrule), validation, and a plain-English description.
 */
import type { CalendarRepeat } from "@jarvis/protocol";
import { parseRrule } from "./ics.ts";
import { fmtYmd, parseLocal, toEpoch, wallOf, type Ymd } from "./zone.ts";

const FREQS = ["daily", "weekly", "monthly", "yearly"] as const;
const WD = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const DAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** Normalise a repeat from a UI, phone or the parser; throws a readable Error when it can't be used. */
export function validateCalRepeat(input: unknown): CalendarRepeat {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("repeat must be an object.");
  const r = input as Record<string, unknown>;
  const freq = String(r.freq ?? "").toLowerCase() as CalendarRepeat["freq"];
  if (!FREQS.includes(freq)) throw new Error('repeat.freq must be "daily", "weekly", "monthly" or "yearly".');
  const out: CalendarRepeat = { freq };
  const iv = Math.round(Number(r.interval ?? 1));
  if (!Number.isFinite(iv) || iv < 1 || iv > 99) throw new Error("repeat.interval must be 1 to 99.");
  if (iv > 1) out.interval = iv;
  if (freq === "weekly" && Array.isArray(r.days)) {
    const days = [...new Set(r.days.map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort((a, b) => a - b);
    if (days.length) out.days = days;
  }
  if (freq === "monthly" && r.nth !== undefined && r.nth !== null) {
    const n = Math.round(Number(r.nth));
    if (![1, 2, 3, 4, -1].includes(n)) throw new Error("repeat.nth must be 1 to 4, or -1 for the last.");
    out.nth = n;
  }
  if (r.until !== undefined && r.until !== null && r.until !== "") {
    const u = parseLocal(String(r.until).slice(0, 10));
    if (!u) throw new Error('repeat.until must be a date like "2026-12-20".');
    out.until = fmtYmd(u);
  }
  if (r.count !== undefined && r.count !== null && !out.until) {
    const c = Math.round(Number(r.count));
    if (!Number.isFinite(c) || c < 1 || c > 1000) throw new Error("repeat.count must be 1 to 1000.");
    out.count = c;
  }
  return out;
}

/**
 * RRULE text for a repeat starting on `start` (wall date) in `zone`. UNTIL is the end of that day in the event's
 * zone, written in UTC.
 */
export function toRrule(r: CalendarRepeat, start: Ymd, zone: string): string {
  const parts = [`FREQ=${r.freq.toUpperCase()}`];
  if (r.interval && r.interval > 1) parts.push(`INTERVAL=${r.interval}`);
  const wd = new Date(Date.UTC(start.y, start.m - 1, start.d)).getUTCDay();
  if (r.freq === "weekly") parts.push(`BYDAY=${(r.days?.length ? r.days : [wd]).map((d) => WD[d]).join(",")}`);
  if (r.freq === "monthly" && r.nth) parts.push(`BYDAY=${r.nth}${WD[wd]}`);
  if (r.until) {
    const u = parseLocal(r.until)!;
    const ms = toEpoch({ ...u, hh: 23, mm: 59 }, zone) + 59_000;
    const d = new Date(ms);
    const p = (n: number) => String(n).padStart(2, "0");
    parts.push(`UNTIL=${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`);
  } else if (r.count) parts.push(`COUNT=${r.count}`);
  parts.push("WKST=MO");
  return parts.join(";");
}

/** RRULE text (as stored) → CalendarRepeat, in `zone`. Null for rules Argus didn't write and can't show. */
export function fromRrule(rrule: string, zone: string): CalendarRepeat | null {
  const r = parseRrule(rrule);
  if (!r) return null;
  const out: CalendarRepeat = { freq: r.freq.toLowerCase() as CalendarRepeat["freq"] };
  if (r.interval > 1) out.interval = r.interval;
  if (r.freq === "WEEKLY" && r.byday.length) out.days = [...new Set(r.byday.map((b) => b.wd))].sort((a, b) => a - b);
  if (r.freq === "MONTHLY" && r.byday.length && r.byday[0].n) out.nth = r.byday[0].n;
  if (r.until !== undefined) out.until = fmtYmd(wallOf(r.until, zone));
  else if (r.count !== undefined) out.count = r.count;
  return out;
}

const ORD = (n: number) => (n === -1 ? "last" : ["", "first", "second", "third", "fourth"][n] ?? `${n}th`);

/** "every other Friday", "every weekday", "monthly on the first Monday", "every 3 days until 20 Dec". */
export function describeCalRepeat(r: CalendarRepeat, start: Ymd): string {
  const wd = new Date(Date.UTC(start.y, start.m - 1, start.d)).getUTCDay();
  const iv = r.interval ?? 1;
  const every = (unit: string) => (iv === 1 ? `every ${unit}` : iv === 2 ? `every other ${unit}` : `every ${iv} ${unit}s`);
  let s: string;
  if (r.freq === "daily") s = iv === 1 ? "every day" : every("day");
  else if (r.freq === "weekly") {
    const days = r.days?.length ? r.days : [wd];
    const key = days.join(",");
    if (key === "1,2,3,4,5" && iv === 1) s = "every weekday";
    else if (key === "0,6" && iv === 1) s = "every weekend";
    else {
      const names = days.length === 1 ? DAY_NAMES[days[0]] : days.map((d) => DAY_SHORT[d]).join(", ");
      s = iv === 1 ? `every ${names}` : iv === 2 ? `every other ${names}` : `every ${iv} weeks on ${names}`;
    }
  } else if (r.freq === "monthly") s = `${iv === 1 ? "monthly" : every("month")} on the ${r.nth ? `${ORD(r.nth)} ${DAY_NAMES[wd]}` : ordinalDay(start.d)}`;
  else s = iv === 1 ? "every year" : every("year");
  if (r.until) {
    const u = parseLocal(r.until)!;
    s += ` until ${u.d} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][u.m - 1]}`;
  } else if (r.count) s += `, ${r.count} times`;
  return s;
}

function ordinalDay(d: number): string {
  const s = d % 100 >= 11 && d % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][d % 10] ?? "th");
  return `${d}${s}`;
}
