/**
 * People's dates: birthdays, anniversaries and other yearly days, kept as yearly all-day events on Argus's own
 * calendar titled "<Person>'s <label>" ("Alex's birthday", "Mom's birthday", "Anniversary" for the user's own).
 * The title is the link to the person: nothing else is stored, so calendar edits, deletes and undo all apply.
 * A birth or wedding year rides in the notes ("Born 1990.", "Since 2015.").
 *
 * Dates are read from the user's words in code (calendar/when.ts), never from the model. Saying a date again
 * moves the existing event instead of adding a second one.
 */
import type { PersonDate } from "@jarvis/protocol";
import type { UndoSpec } from "../tools/types.ts";
import type { Instance, JarvisCalendar } from "../calendar/store.ts";
import { parseWhen, today } from "../calendar/when.ts";
import { addDays, daysBetween, daysInMonth, toEpoch, wallOf, type Ymd } from "../calendar/zone.ts";
import { isSelf, personKey, relationOf } from "./names.ts";

const LABEL_RE = "(?:(?:wedding|work|dating|engagement)\\s+)?anniversary|birthday|bday|b-day|name\\s?day";
const LOOKAHEAD_DAYS = 400;

export interface ParsedPersonDate {
  /** As written, without "the user's" (empty = the user themself). */
  person: string;
  /** "birthday", "anniversary", "work anniversary", "name day". */
  label: string;
  month: number;
  day: number;
  year?: number;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function cleanLabel(l: string): string {
  const t = l.toLowerCase().replace(/\s+/g, " ").trim();
  if (t === "bday" || t === "b-day") return "birthday";
  if (t === "wedding anniversary") return "anniversary";
  if (t === "nameday") return "name day";
  return t;
}

function cleanPerson(p: string, userName?: string): string {
  let t = p.replace(/[’]/g, "'").replace(/\s+/g, " ").trim().replace(/^(remember( that)?|note( that)?)[:,]?\s+/i, "");
  t = t.replace(/^(the user's|user's|my|your)\s+/i, "");
  const me = userName?.trim();
  if (me && t.toLowerCase().startsWith(`${me.toLowerCase()}'s `)) t = t.slice(me.length + 3);
  if (isSelf(t, userName) || /^(the user|i|we) and (i|me|the user)$/i.test(t)) return "";
  // "sister is called Emma and she" (… was born on …) → Emma.
  t = t.replace(/\s+and\s+(she|he|they)$/i, "");
  const called = /^([a-z]+)\s+(?:is called|is named|is|,)\s+([A-Z][a-z]+)$/i.exec(t);
  if (called && relationOf(called[1])) return called[2];
  // "mother Linda" → the relation, as one person ("Mother's birthday"; Linda is linked to it through memory).
  const relName = /^([a-z]+)\s+[A-Z][a-z]+$/.exec(t);
  if (relName && relationOf(relName[1])) return cap(relName[1]);
  return cap(t);
}

/** The date out of "March 3", "3/3", "the 5th of May", "March 3, 1990" (a year only when written). */
function dateOf(text: string, now: number, zone: string): { month: number; day: number; year?: number } | null {
  const t = text
    .replace(/\((.*?)\)/g, " $1 ")
    .replace(/\b(every|each)\s+year\b|\byearly\b|\bannually\b/gi, " ")
    .replace(/[.!]+$/, "")
    .trim();
  if (!t) return null;
  // Feb 29 (when.ts skips it in non-leap years).
  const leap = /^(?:on\s+)?(?:feb(?:ruary)?\s+29(?:th)?|29(?:th)?\s+(?:of\s+)?feb(?:ruary)?)(?:,?\s+(\d{4}))?$/i.exec(t);
  if (leap) return { month: 2, day: 29, ...(leap[1] ? { year: Number(leap[1]) } : {}) };
  const p = parseWhen(t, now, zone, { datesOnly: true });
  if (!p.date || p.range || p.time) return null;
  const rest = p.rest.replace(/\b(on|the|is|was|of|in|actually|really|now|always)\b/gi, "").replace(/[^a-z]/gi, "");
  if (rest) return null;
  const y = /\b(1[89]\d\d|20\d\d)\b/.exec(t);
  return { month: p.date.m, day: p.date.d, ...(y ? { year: Number(y[1]) } : {}) };
}

/**
 * "Alex's birthday is March 3", "Our anniversary is June 12", "The user's mother's birthday is on 5 May",
 * "Alex was born on March 3, 1990" → the person, the label and the date. Null when it isn't one.
 */
export function parsePersonDate(text: string, now: number, zone: string, userName?: string): ParsedPersonDate | null {
  const t = String(text ?? "").replace(/[’]/g, "'").replace(/\s+/g, " ").trim().replace(/[.!]+$/, "");
  if (t.length > 160) return null;
  let person: string | undefined;
  let label: string | undefined;
  let when: string | undefined;
  let m = new RegExp(`^(.+?)(?:'s|s')\\s+(${LABEL_RE})\\s*(?:is|was|falls on|=|:|,|-)?\\s*(?:on\\s+)?(.+)$`, "i").exec(t);
  if (m) [person, label, when] = [m[1], m[2], m[3]];
  if (!m && (m = new RegExp(`^(my|our|your)\\s+(${LABEL_RE})\\s*(?:is|was|falls on|=|:|,|-)?\\s*(?:on\\s+)?(.+)$`, "i").exec(t))) [person, label, when] = [m[1], m[2], m[3]];
  if (!m && (m = /^(.+?)\s+(?:was|were) born\s+(?:on\s+)?(.+)$/i.exec(t))) [person, label, when] = [m[1], "birthday", m[2]];
  if (!m && (m = /^(.+?)\s+(?:got|were|was) married\s+(?:on\s+)?(.+)$/i.exec(t))) {
    const who = m[1];
    person = /\b(i|we|the user|user)\b/i.test(who) || (userName && new RegExp(`\\b${userName}\\b`, "i").test(who)) ? "" : who;
    label = "anniversary";
    when = m[2];
  }
  if (person === undefined || !label || !when) return null;
  if (/\b(next|this|last|coming)\b/i.test(when)) return null; // "Alex's birthday is next week" isn't a date
  const d = dateOf(when, now, zone);
  if (!d) return null;
  const p = cleanPerson(person, userName);
  if (p.length > 60 || /\b(is|was|and then|when)\b/i.test(p)) return null;
  return { person: p, label: cleanLabel(label), ...d };
}

/** "Alex's birthday" / "Anniversary" (the user's own). */
export function dateTitle(person: string, label: string): string {
  if (!person) return label === "birthday" ? "Your birthday" : cap(label);
  return `${person}${/s$/i.test(person) ? "'" : "'s"} ${label}`;
}

/** A person's date out of an event title, or null when the title isn't one. */
export function titleParts(title: string): { person: string; label: string } | null {
  const t = title.replace(/[’]/g, "'").trim();
  if (/^your birthday$/i.test(t)) return { person: "", label: "birthday" };
  let m = new RegExp(`^(${LABEL_RE})$`, "i").exec(t);
  if (m) return { person: "", label: cleanLabel(m[1]) };
  m = new RegExp(`^(.+?)(?:'s|s'|')\\s+(${LABEL_RE})$`, "i").exec(t);
  if (!m) return null;
  const person = m[1].trim();
  if (/^(our|my)$/i.test(person)) return { person: "", label: cleanLabel(m[2]) };
  return { person, label: cleanLabel(m[2]) };
}

const yearOf = (notes: string | undefined): number | undefined => {
  const m = /\b(?:born|since|married)\s+(?:in\s+)?(\d{4})\b/i.exec(notes ?? "");
  return m ? Number(m[1]) : undefined;
};
const yearNote = (label: string, year: number) => (label === "birthday" ? `Born ${year}.` : `Since ${year}.`);

export interface DateHit {
  date: PersonDate;
  key: string;
  /** This occurrence's day. */
  day: Ymd;
  daysAway: number;
}

export class PeopleDates {
  constructor(
    private cal: JarvisCalendar,
    private userName: () => string | undefined = () => undefined,
    private clock: () => number = Date.now,
  ) {}

  private zone(): string {
    return this.cal.zone();
  }

  keyOf(person: string, label: string): string {
    return `${person ? personKey(person, this.userName()) : "self"}|${label}`;
  }

  /** Is this one of the people's dates (an all-day yearly event titled for a person)? */
  private dateOf(i: Instance): PersonDate | null {
    if (!i.def.allDay || i.def.repeat?.freq !== "yearly") return null;
    const parts = titleParts(i.def.title);
    if (!parts) return null;
    const s = wallOf(i.start, i.def.tz);
    const year = yearOf(i.def.notes);
    return { eventId: i.eventId, person: parts.person, label: parts.label, title: i.def.title, month: i.def.start.m, day: i.def.start.d, ...(year ? { year } : {}), next: toEpoch(s, i.def.tz) };
  }

  /** Every person's date with its next occurrence (today counts), soonest first. */
  list(): DateHit[] {
    const zone = this.zone();
    const t = today(this.clock(), zone);
    const from = toEpoch(t, zone);
    const seen = new Set<string>();
    const out: DateHit[] = [];
    for (const i of this.cal.instances(from, toEpoch(addDays(t, LOOKAHEAD_DAYS), zone))) {
      if (seen.has(i.eventId)) continue;
      const d = this.dateOf(i);
      if (!d) continue;
      seen.add(i.eventId);
      const day = wallOf(i.start, i.def.tz);
      out.push({ date: d, key: this.keyOf(d.person, d.label), day: { y: day.y, m: day.m, d: day.d }, daysAway: daysBetween(t, day) });
    }
    return out.sort((a, b) => a.daysAway - b.daysAway);
  }

  /** The dates coming up in the next `days` days (today = 0). */
  upcoming(days: number): DateHit[] {
    return this.list().filter((h) => h.daysAway <= days);
  }

  find(person: string, label: string): DateHit | undefined {
    const k = this.keyOf(person, label);
    return this.list().find((h) => h.key === k);
  }

  /**
   * Add or move a person's date. Returns what happened ("added" / "moved" / "same") and the undo for it.
   */
  set(p: ParsedPersonDate): { hit: DateHit; what: "added" | "moved" | "same"; undo?: UndoSpec } {
    const zone = this.zone();
    const t = today(this.clock(), zone);
    const old = this.find(p.person, p.label);
    if (old) {
      const sameDay = old.date.month === p.month && old.date.day === p.day;
      const sameYear = !p.year || old.date.year === p.year;
      if (sameDay && sameYear) return { hit: old, what: "same" };
      return { ...this.edit(old.date.eventId, { month: p.month, day: p.day, ...(p.year ? { year: p.year } : {}) }), what: "moved" };
    }
    const start = this.startFor(p.month, p.day, t);
    const r = this.cal.create({
      title: dateTitle(p.person, p.label),
      start: { ...start, hh: 0, mm: 0 },
      end: { ...addDays(start, 1), hh: 0, mm: 0 },
      tz: zone,
      allDay: true,
      alerts: [],
      repeat: { freq: "yearly" },
      ...(p.year ? { notes: yearNote(p.label, p.year) } : {}),
    });
    const hit = this.list().find((h) => h.date.eventId === r.instance.eventId)!;
    return { hit, what: "added", undo: r.undo };
  }

  /** This year's day (Feb 29 starts at the next leap year). */
  private startFor(month: number, day: number, t: Ymd): Ymd {
    let y = t.y;
    if (month === 2 && day === 29) while (daysInMonth(y, 2) < 29) y++;
    return { y, m: month, d: Math.min(day, daysInMonth(y, month)) };
  }

  /** Change a date's day, year or person (desktop Memory page). */
  edit(eventId: string, ch: { month?: number; day?: number; year?: number | null; person?: string; label?: string }): { hit: DateHit; undo: UndoSpec } {
    const inst = this.cal.instance(eventId);
    const cur = inst && this.dateOf(inst);
    if (!inst || !cur) throw new Error("That date isn't on the calendar any more.");
    const month = ch.month ?? cur.month;
    const day = ch.day ?? cur.day;
    if (!(month >= 1 && month <= 12) || !(day >= 1 && day <= 31) || day > daysInMonth(2024, month)) throw new Error("That isn't a real date.");
    const y = inst.def.start.y;
    const start = month === 2 && day === 29 ? this.startFor(2, 29, { y, m: 1, d: 1 }) : { y, m: month, d: Math.min(day, daysInMonth(y, month)) };
    const person = ch.person !== undefined ? cleanPerson(ch.person, this.userName()) : cur.person;
    const label = ch.label?.trim() ? cleanLabel(ch.label) : cur.label;
    const year = ch.year === null ? undefined : (ch.year ?? cur.year);
    const changes = {
      start: { ...start, hh: 0, mm: 0 },
      end: { ...addDays(start, 1), hh: 0, mm: 0 },
      title: dateTitle(person, label),
      notes: year ? yearNote(label, year) : null,
    };
    // A move of the whole series: anchor on the series' first occurrence so the new day is exact.
    const first = this.cal.instances(toEpoch(inst.def.start, inst.def.tz), toEpoch(addDays(inst.def.start, 1), inst.def.tz)).find((i) => i.eventId === eventId);
    const r = this.cal.update(eventId, first?.occurrence, "all", changes);
    const hit = this.list().find((h) => h.date.eventId === eventId);
    if (!hit) throw new Error("Couldn't move that date.");
    return { hit, undo: r.undo };
  }

  remove(eventId: string): { title: string; undo: UndoSpec } {
    const inst = this.cal.instance(eventId);
    if (!inst || !this.dateOf(inst)) throw new Error("That date isn't on the calendar any more.");
    const r = this.cal.remove(eventId, undefined, "all");
    return { title: r.title, undo: r.undo };
  }
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export function ordinal(n: number): string {
  const s = n % 100 >= 11 && n % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
  return `${n}${s}`;
}

/** "Fri 3 Mar (in 3 days, turns 37)". */
export function hitWhen(h: DateHit): string {
  const wd = WEEKDAYS[new Date(Date.UTC(h.day.y, h.day.m - 1, h.day.d)).getUTCDay()].slice(0, 3);
  const when = h.daysAway === 0 ? "today" : h.daysAway === 1 ? "tomorrow" : `in ${h.daysAway} days`;
  const age = h.date.year && h.day.y > h.date.year ? (h.date.label === "birthday" ? `, turns ${h.day.y - h.date.year}` : `, ${h.day.y - h.date.year} years`) : "";
  return `${wd} ${h.day.d} ${MONTHS[h.day.m - 1]} (${when}${age})`;
}

/** "Alex's birthday: Fri 3 Mar (in 3 days, turns 37)". */
export const describeHit = (h: DateHit): string => `${h.date.title}: ${hitWhen(h)}`;

/** The weekday name of a hit's day ("Friday"). */
export const weekdayName = (d: Ymd): string => WEEKDAYS[new Date(Date.UTC(d.y, d.m - 1, d.d)).getUTCDay()];
