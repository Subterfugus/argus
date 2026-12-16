/**
 * Wall-clock helpers for Argus's own calendar. Every event keeps its wall-clock time and IANA zone, so a weekly
 * 09:00 stays 09:00 across DST and an event made in New York still says 15:00 New York time when read anywhere.
 */
import { wallToEpoch, zoneOffset } from "./ics.ts";

export interface Ymd {
  y: number;
  m: number; // 1..12
  d: number;
}
export interface Hm {
  hh: number;
  mm: number;
}
export interface Wall extends Ymd, Hm {}

/** This PC's IANA zone ("America/New_York"); "UTC" when the runtime can't tell. */
export function systemZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function validZone(z: unknown): z is string {
  if (typeof z !== "string" || !z || z.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: z });
    return true;
  } catch {
    return false;
  }
}

/** Epoch ms → wall clock in `zone` (weekday 0 = Sunday). */
export function wallOf(ms: number, zone: string): Wall & { wd: number } {
  const local = ms + zoneOffset(ms, zone);
  const d = new Date(local);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), hh: d.getUTCHours(), mm: d.getUTCMinutes(), wd: d.getUTCDay() };
}

export const toEpoch = (w: Ymd & Partial<Hm>, zone: string): number => wallToEpoch(w.y, w.m, w.d, w.hh ?? 0, w.mm ?? 0, 0, zone);

/** Calendar arithmetic on dates (no zone involved). */
export function addDays(d: Ymd, n: number): Ymd {
  const t = new Date(Date.UTC(d.y, d.m - 1, d.d + n));
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}
export const weekdayOf = (d: Ymd): number => new Date(Date.UTC(d.y, d.m - 1, d.d)).getUTCDay();
export const dayNumber = (d: Ymd): number => Math.round(Date.UTC(d.y, d.m - 1, d.d) / 86400_000);
export const daysBetween = (a: Ymd, b: Ymd): number => dayNumber(b) - dayNumber(a);
export const daysInMonth = (y: number, m: number): number => new Date(Date.UTC(y, m, 0)).getUTCDate();

const p2 = (n: number) => String(n).padStart(2, "0");
export const fmtYmd = (d: Ymd): string => `${d.y}-${p2(d.m)}-${p2(d.d)}`;
export const fmtWall = (w: Wall): string => `${fmtYmd(w)}T${p2(w.hh)}:${p2(w.mm)}`;

/** "2026-11-24" or "2026-11-24T15:00" → parts (null when malformed). */
export function parseLocal(s: string): (Ymd & { hh?: number; mm?: number }) | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/.exec(String(s ?? "").trim());
  if (!m) return null;
  const out: Ymd & { hh?: number; mm?: number } = { y: +m[1], m: +m[2], d: +m[3] };
  if (out.m < 1 || out.m > 12 || out.d < 1 || out.d > daysInMonth(out.y, out.m)) return null;
  if (m[4] !== undefined) {
    out.hh = +m[4];
    out.mm = +m[5];
    if (out.hh > 23 || out.mm > 59) return null;
  }
  return out;
}

/** Midnight at the start of the day containing `ms`, in `zone`. */
export function startOfDay(ms: number, zone: string): number {
  const w = wallOf(ms, zone);
  return toEpoch({ y: w.y, m: w.m, d: w.d }, zone);
}

const DAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "Tue 24 Nov" (the year only when it isn't `nowYear`). */
export function fmtDay(d: Ymd, nowYear?: number): string {
  return `${DAY[weekdayOf(d)]} ${d.d} ${MON[d.m - 1]}${nowYear !== undefined && d.y !== nowYear ? ` ${d.y}` : ""}`;
}
export const fmtHm = (w: Hm): string => `${p2(w.hh)}:${p2(w.mm)}`;
