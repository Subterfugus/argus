/**
 * Argus's calendar as an iCalendar (RFC 5545) file, for importing into Proton, Google or Outlook. Times keep their
 * IANA zone (TZID) with a VTIMEZONE built from the zone's real DST rules, so repeats stay put across DST in other
 * apps too; overrides are RECURRENCE-ID events, deleted occurrences EXDATEs, alerts VALARMs.
 */
import { zoneOffset } from "./ics.ts";
import { defOf, type EventRow } from "./store.ts";
import { daysInMonth, wallOf, type Wall } from "./zone.ts";

const p2 = (n: number) => String(n).padStart(2, "0");
const icsLocal = (w: Wall) => `${w.y}${p2(w.m)}${p2(w.d)}T${p2(w.hh)}${p2(w.mm)}00`;
const icsDate = (w: { y: number; m: number; d: number }) => `${w.y}${p2(w.m)}${p2(w.d)}`;
const icsUtc = (ms: number) => {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}T${p2(d.getUTCHours())}${p2(d.getUTCMinutes())}${p2(d.getUTCSeconds())}Z`;
};

export function escapeText(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
}

/** Fold to 75 octets per line (continuations start with a space), never splitting a UTF-8 character. */
export function fold(line: string): string {
  const out: string[] = [];
  let cur = "";
  let bytes = 0;
  for (const ch of line) {
    const b = Buffer.byteLength(ch);
    if (bytes + b > (out.length ? 74 : 75)) {
      out.push(cur);
      cur = "";
      bytes = 0;
    }
    cur += ch;
    bytes += b;
  }
  out.push(cur);
  return out.join("\r\n ");
}

const fmtOffset = (ms: number) => {
  const m = Math.round(ms / 60_000);
  const s = m < 0 ? "-" : "+";
  const a = Math.abs(m);
  return `${s}${p2(Math.floor(a / 60))}${p2(a % 60)}`;
};
const WD = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

/** VTIMEZONE for `zone` from its transitions in `year` (yearly rules), or a fixed offset when it has no DST. */
export function vtimezone(zone: string, year: number): string[] {
  if (zone === "UTC") return ["BEGIN:VTIMEZONE", "TZID:UTC", "BEGIN:STANDARD", "DTSTART:19700101T000000", "TZOFFSETFROM:+0000", "TZOFFSETTO:+0000", "END:STANDARD", "END:VTIMEZONE"];
  const start = Date.UTC(year, 0, 1);
  const end = Date.UTC(year + 1, 0, 1);
  const trans: { at: number; from: number; to: number }[] = [];
  let prev = zoneOffset(start, zone);
  for (let t = start + 6 * 3600_000; t <= end; t += 6 * 3600_000) {
    const o = zoneOffset(t, zone);
    if (o !== prev) {
      // Narrow to the minute.
      let lo = t - 6 * 3600_000;
      let hi = t;
      while (hi - lo > 60_000) {
        const mid = Math.floor((lo + hi) / 2 / 60_000) * 60_000;
        if (zoneOffset(mid, zone) === prev) lo = mid;
        else hi = mid;
      }
      trans.push({ at: hi, from: prev, to: o });
      prev = o;
    }
  }
  const lines = ["BEGIN:VTIMEZONE", `TZID:${zone}`];
  if (!trans.length) {
    const o = fmtOffset(prev);
    lines.push("BEGIN:STANDARD", "DTSTART:19700101T000000", `TZOFFSETFROM:${o}`, `TZOFFSETTO:${o}`, "END:STANDARD");
  } else {
    for (const tr of trans) {
      // DTSTART = the wall time of the change in the offset before it (02:00 for US spring-forward).
      const wl = new Date(tr.at + tr.from);
      const lw: Wall = { y: wl.getUTCFullYear(), m: wl.getUTCMonth() + 1, d: wl.getUTCDate(), hh: wl.getUTCHours(), mm: wl.getUTCMinutes() };
      const wd = new Date(Date.UTC(lw.y, lw.m - 1, lw.d)).getUTCDay();
      const nth = lw.d + 7 > daysInMonth(lw.y, lw.m) ? -1 : Math.ceil(lw.d / 7);
      const kind = tr.to > tr.from ? "DAYLIGHT" : "STANDARD";
      lines.push(`BEGIN:${kind}`, `DTSTART:${icsLocal({ ...lw, y: 1970 })}`, `TZOFFSETFROM:${fmtOffset(tr.from)}`, `TZOFFSETTO:${fmtOffset(tr.to)}`, `RRULE:FREQ=YEARLY;BYMONTH=${lw.m};BYDAY=${nth}${WD[wd]}`, `END:${kind}`);
    }
  }
  lines.push("END:VTIMEZONE");
  return lines;
}

function dt(name: string, w: Wall, allDay: boolean, tz: string): string {
  if (allDay) return `${name};VALUE=DATE:${icsDate(w)}`;
  if (tz === "UTC") return `${name}:${icsLocal(w)}Z`;
  return `${name};TZID=${tz}:${icsLocal(w)}`;
}

function vevent(r: EventRow, now: number, master?: EventRow): string[] {
  const d = defOf(r);
  const uid = `${master?.id ?? r.id}@jarvis`;
  const lines = ["BEGIN:VEVENT", `UID:${uid}`, `DTSTAMP:${icsUtc(now)}`, `CREATED:${icsUtc(Number(r.created_at))}`, `LAST-MODIFIED:${icsUtc(Number(r.updated_at))}`, dt("DTSTART", d.start, d.allDay, d.tz), dt("DTEND", d.end, d.allDay, d.tz), `SUMMARY:${escapeText(d.title)}`];
  if (d.location) lines.push(`LOCATION:${escapeText(d.location)}`);
  if (d.notes) lines.push(`DESCRIPTION:${escapeText(d.notes)}`);
  if (master && r.recurrence_id !== null) {
    const md = defOf(master);
    lines.push(dt("RECURRENCE-ID", wallOf(Number(r.recurrence_id), md.tz), md.allDay, md.tz));
  }
  if (!master && r.rrule) {
    lines.push(`RRULE:${r.rrule}`);
    let ex: number[] = [];
    try {
      ex = JSON.parse(r.exdates_json ?? "[]");
    } catch {}
    if (ex.length) lines.push(`${d.allDay ? "EXDATE;VALUE=DATE" : d.tz === "UTC" ? "EXDATE" : `EXDATE;TZID=${d.tz}`}:${ex.map((x) => (d.allDay ? icsDate(wallOf(x, d.tz)) : icsLocal(wallOf(x, d.tz)) + (d.tz === "UTC" ? "Z" : ""))).join(",")}`);
  }
  for (const a of d.alerts) lines.push("BEGIN:VALARM", "ACTION:DISPLAY", `DESCRIPTION:${escapeText(d.title)}`, `TRIGGER:-PT${a}M`, "END:VALARM");
  lines.push("END:VEVENT");
  return lines;
}

/** The whole calendar as .ics text (CRLF line ends, folded). */
export function exportIcs(rows: EventRow[], now = Date.now()): string {
  const masters = new Map(rows.filter((r) => !r.series_id).map((r) => [r.id, r]));
  const zones = new Set<string>();
  for (const r of rows) if (!r.all_day) zones.add(r.tz);
  const year = new Date(now).getUTCFullYear();
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", `PRODID:-//Argus//Calendar//EN`, "CALSCALE:GREGORIAN", "METHOD:PUBLISH", "X-WR-CALNAME:Argus"];
  for (const z of [...zones].sort()) lines.push(...vtimezone(z, year));
  for (const r of rows) {
    if (r.series_id) {
      const m = masters.get(r.series_id);
      if (m) lines.push(...vevent(r, now, m));
    } else lines.push(...vevent(r, now));
  }
  lines.push("END:VCALENDAR");
  return lines.map(fold).join("\r\n") + "\r\n";
}
