/**
 * OpenStreetMap opening_hours, evaluated in code: open now, closes soon, or closed and when it opens next. Covers
 * what most shops and restaurants are tagged with: "24/7"; rules split by ";" (a later one overrides the days it
 * names) and "," (adds to them); weekdays and ranges (Mo-Fr, Fr-Mo, Sa,Su); months and dates (Jan-Mar, Dec 24,
 * Dec 24-26); times, several per day and past midnight (17:00-02:00, 24:00, "18:00+"); off/closed; PH (US federal
 * holidays) and comments. Anything else (sunrise, week numbers, Su[1], easter) makes the whole value "unknown":
 * the raw text is then shown as before rather than a guess.
 */
import { isUsPublicHoliday } from "../../calendar/when.ts";
import { addDays, weekdayOf, type Ymd } from "../../calendar/zone.ts";

const WD = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "Closes soon" within this many minutes. */
export const SOON_MIN = 60;

interface Rule {
  /** Weekday numbers (0 = Sunday) it applies to; null = every day. */
  days: Set<number> | null;
  /** Applies on public holidays (PH named). */
  ph: boolean;
  /** Only on public holidays (PH named and no weekday). */
  phOnly: boolean;
  /** Month/day filter: [from, to] as month*100+day, inclusive, may wrap the year; null = all year. */
  dates: [number, number][] | null;
  /** Minute spans [start, end) from that day's midnight; end may pass 1440. Empty with !off = all day. */
  spans: [number, number][];
  off: boolean;
  /** Added to the rules before it ("," between rules) instead of replacing them. */
  additive: boolean;
}

const MONTH_RE = String.raw`(?:${MONTHS.join("|")})`;
const SEL_START = new RegExp(String.raw`^(?:${WD.join("|")}|PH|SH|${MONTH_RE})\b`);

function parseDays(tok: string, r: Rule): boolean {
  for (const part of tok.split(",")) {
    if (part === "PH") {
      r.ph = true;
      continue;
    }
    const m = /^(Su|Mo|Tu|We|Th|Fr|Sa)(?:-(Su|Mo|Tu|We|Th|Fr|Sa))?$/.exec(part);
    if (!m) return false;
    r.days ??= new Set();
    const a = WD.indexOf(m[1]!);
    const b = m[2] ? WD.indexOf(m[2]) : a;
    for (let i = a; ; i = (i + 1) % 7) {
      r.days.add(i);
      if (i === b) break;
    }
  }
  return true;
}

function parseDates(tok: string, r: Rule): boolean {
  r.dates = [];
  for (const part of tok.split(",")) {
    // "Jan-Mar", "Dec", "Dec 24", "Dec 24-26", "Dec 24-Jan 02"
    const m = new RegExp(String.raw`^(${MONTH_RE})(?: (\d{1,2}))?(?:-(?:(${MONTH_RE})(?: (\d{1,2}))?|(\d{1,2})))?$`).exec(part);
    if (!m) return false;
    const m1 = MONTHS.indexOf(m[1]!) + 1;
    const d1 = m[2] ? Number(m[2]) : 1;
    let m2 = m[3] ? MONTHS.indexOf(m[3]) + 1 : m1;
    let d2 = m[4] ? Number(m[4]) : m[5] ? Number(m[5]) : m[2] && !m[3] ? d1 : 31;
    if (m[3] && !m[4]) d2 = 31;
    if (!m[3] && !m[5] && !m[2]) m2 = m1;
    r.dates.push([m1 * 100 + d1, m2 * 100 + d2]);
  }
  return true;
}

function parseSpans(tok: string, r: Rule): boolean {
  for (const part of tok.split(",")) {
    const m = /^(\d{1,2}):(\d{2})(?:-(\d{1,2}):(\d{2})|(\+))$/.exec(part);
    if (!m) return false;
    const a = Number(m[1]) * 60 + Number(m[2]);
    let b = m[5] ? 24 * 60 : Number(m[3]) * 60 + Number(m[4]);
    if (a > 24 * 60 || b > 48 * 60) return false;
    if (b <= a) b += 24 * 60; // past midnight
    r.spans.push([a, b]);
  }
  return true;
}

function parseRule(text: string, additive: boolean): Rule | null {
  const r: Rule = { days: null, ph: false, phOnly: false, dates: null, spans: [], off: false, additive };
  let s = text.replace(/"[^"]*"/g, " ").trim();
  if (!s) return null;
  if (s === "24/7") return { ...r, spans: [[0, 1440]] };
  // Normalise "Mo - Fr", "08:00 - 12:00", "Mo, We" so tokens have no inner spaces.
  s = s.replace(/\s*-\s*/g, "-").replace(/\s*,\s*/g, ",").replace(/(\d)\.(\d{2})/g, "$1:$2");
  // Month-day pairs keep their space ("Dec 24") until the date token is read.
  const md = new RegExp(String.raw`^((?:${MONTH_RE})(?: \d{1,2})?(?:-(?:(?:${MONTH_RE})(?: \d{1,2})?|\d{1,2}))?(?:,(?:${MONTH_RE})(?: \d{1,2})?(?:-(?:(?:${MONTH_RE})(?: \d{1,2})?|\d{1,2}))?)*)(?:\s+|:\s*|$)`).exec(s);
  if (md) {
    if (!parseDates(md[1]!, r)) return null;
    s = s.slice(md[0].length).trim();
  }
  const toks = s.split(/\s+/).filter(Boolean);
  let i = 0;
  if (toks[i] && /^(?:Su|Mo|Tu|We|Th|Fr|Sa|PH)(?:[-,]|$)/.test(toks[i]!)) {
    if (!parseDays(toks[i]!.replace(/:$/, ""), r)) return null;
    i++;
  }
  if (r.ph && !r.days) r.phOnly = true;
  for (; i < toks.length; i++) {
    const t = toks[i]!.toLowerCase();
    if (t === "off" || t === "closed") r.off = true;
    else if (t === "open") continue;
    else if (/^\d/.test(t)) {
      if (!parseSpans(toks[i]!, r)) return null;
    } else return null; // sunrise, week, unknown, Su[1]…
  }
  if (!r.off && !r.spans.length) r.spans.push([0, 1440]);
  return r;
}

/** The rules of an opening_hours value, or null when any part isn't understood. */
export function parseOpeningHours(value: string): Rule[] | null {
  const out: Rule[] = [];
  for (const group of value.split(/;|\|\|/)) {
    const g = group.trim();
    if (!g) continue;
    // "," between rules (the next part starts with a weekday, month or PH) adds; within times it lists spans.
    const parts = g.split(/,\s*(?=(?:Su|Mo|Tu|We|Th|Fr|Sa|PH|SH|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b(?![-,]?\d{1,2}:))/);
    // A comma inside a weekday list ("Sa,Su 10:00-16:00") isn't a new rule: glue weekday-only parts back on.
    const merged: string[] = [];
    for (const p of parts) {
      const prev = merged[merged.length - 1];
      if (prev !== undefined && /(?:^|\s)(?:(?:Su|Mo|Tu|We|Th|Fr|Sa)(?:-(?:Su|Mo|Tu|We|Th|Fr|Sa))?|PH)(?:,(?:(?:Su|Mo|Tu|We|Th|Fr|Sa)(?:-(?:Su|Mo|Tu|We|Th|Fr|Sa))?|PH))*$/.test(prev.trim())) merged[merged.length - 1] = `${prev.trim()},${p.trim()}`;
      else merged.push(p);
    }
    for (let k = 0; k < merged.length; k++) {
      if (SEL_START.test(merged[k]!.trim()) && /^SH\b/.test(merged[k]!.trim())) return null;
      const r = parseRule(merged[k]!, k > 0);
      if (!r) return null;
      out.push(r);
    }
  }
  return out.length ? out : null;
}

const md = (d: Ymd) => d.m * 100 + d.d;
const inDates = (r: Rule, d: Ymd) => !r.dates || r.dates.some(([a, b]) => (a <= b ? md(d) >= a && md(d) <= b : md(d) >= a || md(d) <= b));

function applies(r: Rule, d: Ymd, holiday: boolean): boolean {
  if (!inDates(r, d)) return false;
  if (r.phOnly) return holiday;
  if (r.ph && holiday) return true;
  return !r.days || r.days.has(weekdayOf(d));
}

/** The day's open spans (minutes from its midnight, end may pass 1440). */
function daySpans(rules: Rule[], d: Ymd, holiday: (d: Ymd) => boolean): [number, number][] {
  let spans: [number, number][] = [];
  const h = holiday(d);
  for (const r of rules) {
    if (!applies(r, d, h)) continue;
    if (r.off) {
      if (!r.spans.length || !r.additive) spans = [];
      if (r.spans.length) spans = spans.filter(([a, b]) => !r.spans.some(([x, y]) => a < y && x < b));
      continue;
    }
    spans = r.additive ? [...spans, ...r.spans] : [...r.spans];
  }
  return spans;
}

export interface OpenStatus {
  open: boolean;
  /** Minutes until it closes (open) or opens (closed); undefined = not within the week / open all week. */
  inMin?: number;
  /** "closes 9pm", "closes soon (8:30pm)", "opens 7am tomorrow", "opens Mon 9am", "open 24 hours". */
  text: string;
  closesSoon: boolean;
}

const clock = (min: number) => {
  const h = Math.floor(min / 60) % 24;
  const m = min % 60;
  return `${h % 12 || 12}${m ? `:${String(m).padStart(2, "0")}` : ""}${h < 12 ? "am" : "pm"}`;
};

/**
 * Open or closed at `day` + `minute` (local wall time where the place is), and when that changes. `holiday` says
 * whether a day is a public holiday (default: US federal holidays). Null when the value isn't understood.
 */
export function openStatus(value: string, day: Ymd, minute: number, holiday: (d: Ymd) => boolean = isUsPublicHoliday): OpenStatus | null {
  const rules = parseOpeningHours(value);
  if (!rules) return null;
  // Spans on a timeline of minutes from today's midnight: yesterday's spill and the next 7 days.
  const line: [number, number][] = [];
  for (let k = -1; k <= 7; k++) for (const [a, b] of daySpans(rules, addDays(day, k), holiday)) line.push([a + k * 1440, b + k * 1440]);
  line.sort((x, y) => x[0] - y[0]);
  const merged: [number, number][] = [];
  for (const s of line) {
    const last = merged[merged.length - 1];
    if (last && s[0] <= last[1]) last[1] = Math.max(last[1], s[1]);
    else merged.push([...s]);
  }
  const now = minute;
  const cur = merged.find(([a, b]) => a <= now && now < b);
  if (cur) {
    if (cur[1] >= 8 * 1440 - 1) return { open: true, text: "open 24 hours", closesSoon: false };
    const inMin = cur[1] - now;
    const at = clock(cur[1] % 1440) + (cur[1] >= 2 * 1440 ? ` ${dayWord(day, Math.floor(cur[1] / 1440))}` : "");
    const soon = inMin <= SOON_MIN;
    return { open: true, inMin, text: soon ? `closes soon (${at})` : `closes ${at}`, closesSoon: soon };
  }
  const next = merged.find(([a]) => a > now);
  if (!next) return { open: false, text: "closed", closesSoon: false };
  const k = Math.floor(next[0] / 1440);
  return { open: false, inMin: next[0] - now, text: `opens ${k === 0 ? clock(next[0] % 1440) : `${dayWord(day, k)} ${clock(next[0] % 1440)}`}`.replace(/ (tomorrow) (\S+)$/, " $2 $1"), closesSoon: false };
}

function dayWord(day: Ymd, k: number): string {
  if (k === 1) return "tomorrow";
  return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][weekdayOf(addDays(day, k))]!;
}
