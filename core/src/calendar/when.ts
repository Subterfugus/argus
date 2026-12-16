/**
 * Plain-English dates, times and repeats for the calendar, resolved in code (never trusted to the model):
 * "next Tuesday at 3", "tomorrow 3-4pm", "Nov 24 at 15:30", "the 3rd", "in 2 hours", "Friday morning",
 * "all day Saturday", "every other Friday", "first Monday of the month", "weekdays until Dec 20", "this week".
 *
 * parseWhen pulls every piece it recognises out of the text and returns the rest (so "standup on Friday" gives
 * date = Friday and rest = "standup"). Bare hours follow calendar habits: 1–6 = pm, 7–11 = am, 12 = noon.
 * "next Tuesday" = the Tuesday of next week when this week's is still to come, else the coming one.
 */
import type { CalendarRepeat } from "@jarvis/protocol";
import { addDays, dayNumber, daysInMonth, type Hm, toEpoch, wallOf, weekdayOf, type Ymd } from "./zone.ts";

export type DayPart = "morning" | "afternoon" | "evening" | "night";

export interface WhenParts {
  date?: Ymd;
  time?: Hm;
  endTime?: Hm;
  endDate?: Ymd;
  allDay?: boolean;
  durationMin?: number;
  repeat?: CalendarRepeat;
  /** A span to look in ("this week", "next 3 days"): from + days. */
  range?: { from: Ymd; days: number };
  part?: DayPart;
  /** What's left once the recognised pieces are taken out. */
  rest: string;
}

const WD_RE = "(sun|mon|tue|tues|wed|weds|thu|thur|thurs|fri|sat)(?:day|nesday|sday|rsday|urday)?s?";
const WD_INDEX: Record<string, number> = { sun: 0, mon: 1, tue: 2, tues: 2, wed: 3, weds: 3, thu: 4, thur: 4, thurs: 4, fri: 5, sat: 6 };
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MON_RE = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const ORD_WORDS: Record<string, number> = { first: 1, "1st": 1, second: 2, "2nd": 2, third: 3, "3rd": 3, fourth: 4, "4th": 4, last: -1, final: -1 };
const NUM_WORDS: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
const PART_DEFAULT: Record<DayPart, Hm> = { morning: { hh: 9, mm: 0 }, afternoon: { hh: 14, mm: 0 }, evening: { hh: 18, mm: 0 }, night: { hh: 20, mm: 0 } };
/** A day part as a span to search ("free tomorrow afternoon"). */
export const PART_SPAN: Record<DayPart, [Hm, Hm]> = {
  morning: [{ hh: 8, mm: 0 }, { hh: 12, mm: 0 }],
  afternoon: [{ hh: 12, mm: 0 }, { hh: 17, mm: 0 }],
  evening: [{ hh: 17, mm: 0 }, { hh: 22, mm: 0 }],
  night: [{ hh: 19, mm: 0 }, { hh: 23, mm: 59 }],
};

const wdIndex = (s: string): number => WD_INDEX[s.toLowerCase().slice(0, 3)];
const monIndex = (s: string): number => MONTHS.indexOf(s.toLowerCase().slice(0, 3)) + 1;
const numWord = (s: string): number => (/^\d+$/.test(s) ? Number(s) : (NUM_WORDS[s] ?? NaN));

/** Hour without am/pm, calendar style; `ap` wins; a day part decides when given. */
function hour(h: number, ap: string | undefined, part?: DayPart, twentyFour = false): number {
  const a = ap?.replace(/\./g, "").toLowerCase();
  if (a === "am" || a === "a") return h === 12 ? 0 : h;
  if (a === "pm" || a === "p") return h < 12 ? h + 12 : h;
  if (twentyFour || h >= 13 || h === 0) return h;
  if (part === "morning") return h === 12 ? 12 : h;
  // "12 tonight" is midnight, not noon (parseWhen moves it to the night's end, the next day).
  if (part === "night" && h === 12) return 0;
  if (part === "afternoon" || part === "evening" || part === "night") return h < 12 ? h + 12 : h;
  if (h === 12) return 12;
  return h <= 6 ? h + 12 : h;
}

const TIME_WORD = "noon|midday|midnight";

const HOUR_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
const HW = Object.keys(HOUR_WORDS).join("|");
const MIN_WORDS: Record<string, number> = { five: 5, ten: 10, twenty: 20, "twenty-five": 25, "twenty five": 25, quarter: 15, "a quarter": 15, half: 30 };
const MW = "twenty[- ]five|five|ten|twenty|a\\s+quarter|quarter|half";
const p2 = (n: number) => String(n).padStart(2, "0");
/** A clock time as text the parser reads ("18:45"); noon/midnight count as 12 and 0. */
const hourOf = (w: string): number => (w === "noon" || w === "midday" ? 12 : w === "midnight" ? 0 : /^\d+$/.test(w) ? Number(w) : (HOUR_WORDS[w] ?? NaN));
/** Units after a number that make it a count, not a time ("about 5 people", "around 3 hours"). */
const NOT_A_TIME = String.raw`(?!\s*(?:people|persons|guests|minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?|times|percent|%|dollars|bucks|miles|km|kg|lbs?|pounds|items?|of\b|st\b|nd\b|rd\b|th\b))`;
/** After a bare number, words that make it a clock time ("around 7 tonight", "about 3 on Friday", "around 5."). */
const TIME_NEXT = String.raw`(?=\s*(?:$|[,.;:!?)\-]|a\.?m\b|p\.?m\b|o'?\s*clock|tonight|today|tomorrow|this\b|in\s+the\b|on\b|at\b|for\b|with\b|and\b|or\b|then\b|to\b|till\b|until\b|next\b|every\b|[a-z]+day\b))`;
const PART_AFTER = String.raw`(?:tonight|this\s+(?:morning|afternoon|evening)|in\s+the\s+(?:morning|afternoon|evening)|at\s+night|tomorrow\s+(?:morning|afternoon|evening|night)|(?:today|tomorrow)\s+at\s+night)`;

/**
 * Spoken clock times rewritten as ones the parser reads: "half past six" → "6:30", "quarter to nine" → "8:45",
 * "ten past 4" → "4:10", "seven thirty" → "7:30", "six o'clock" → "6 o'clock", "6:30ish" / "around 7" → "at 6:30" /
 * "at 7", "7 tonight" / "8 in the morning" → "at 7 tonight" / "at 8 in the morning". Idempotent (one pass's output can
 * feed an earlier rule, "3 ish o'clock" → "3 o'clock", so the rules run until nothing changes). Also used by the
 * reminder parser (timers.ts) before it reads a bare time.
 */
export function normalizeTimeWords(text: string): string {
  let s = text;
  for (let i = 0; i < 6; i++) {
    const next = normalizeOnce(s);
    if (next === s) break;
    s = next;
  }
  return s;
}

function normalizeOnce(text: string): string {
  let s = text.replace(/[’‘]/g, "'");
  // "half past six", "quarter to nine", "ten past 4", "twenty-five to 7", "20 minutes past 3" (digits need "minutes":
  // "10 to 4" is a range).
  s = s.replace(new RegExp(String.raw`(\bfrom\s+|\bbetween\s+)?\b(${MW}|(\d{1,2})\s+minutes?)\s+(past|after|to|till|before)\s+(\d{1,2}|${HW}|noon|midday|midnight)\b`, "g"), (m, lead: string | undefined, a: string, dig: string | undefined, rel: string, h: string) => {
    // "from ten to four": a range (written as digits so the range rule reads it).
    if (lead && /^(to|till|before)$/.test(rel)) return HOUR_WORDS[a] !== undefined && Number.isFinite(hourOf(h)) ? `${lead}${HOUR_WORDS[a]} ${rel} ${hourOf(h)}` : m;
    const mins = dig ? Number(dig) : MIN_WORDS[a.replace(/\s+/g, " ")];
    const hr = hourOf(h);
    if (!mins || mins >= 60 || !Number.isFinite(hr) || hr > 23) return m;
    const before = /^(to|till|before)$/.test(rel);
    let H = before ? hr - 1 : hr;
    if (H < 0) H = 23;
    if (before && hr === 1) H = 12;
    // Around midnight the 24-hour form keeps it at night ("quarter to midnight" = 23:45).
    if (h === "midnight") H = before ? 23 : 0;
    return `${lead ?? ""}${H}:${p2(before ? 60 - mins : mins)}`;
  });
  // British "half six" (= 6:30), after "at" or at the start.
  s = s.replace(new RegExp(String.raw`(^\s*|\bat\s+)half\s+(\d{1,2}|${HW})\b(?!\s*(?:an?\b|hours?|hrs?|days?|weeks?|months?|years?|dozen|price|off|time|way|past))`, "g"), (m, lead: string, h: string) => {
    const hr = hourOf(h);
    return hr >= 1 && hr <= 12 ? `${lead}${hr}:30` : m;
  });
  // "seven thirty", "ten fifteen", "six forty-five".
  s = s.replace(new RegExp(String.raw`\b(${HW}|\d{1,2})\s+(o'?\s*(?:one|two|three|four|five|six|seven|eight|nine)|fifteen|thirty|forty[- ]five|fifty|forty|twenty|ten)\b(?!\s*(?:people|minutes?|mins?|hours?|days?|weeks?|times|percent|%|dollars))`, "g"), (m, h: string, mm: string) => {
    const hr = hourOf(h);
    const ones: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 };
    const o = /^o'?\s*(\w+)$/.exec(mm);
    const min = o ? ones[o[1]] : ({ fifteen: 15, thirty: 30, "forty-five": 45, "forty five": 45, fifty: 50, forty: 40, twenty: 20, ten: 10 } as Record<string, number>)[mm.replace(/\s+/g, " ")];
    return hr >= 1 && hr <= 12 && min !== undefined ? `${hr}:${p2(min)}` : m;
  });
  // Hour words as digits where they are clearly a time: "at seven", "seven pm", "six o'clock", "seven tonight".
  s = s.replace(new RegExp(String.raw`\b(at|around|about|by|until|till|from|between)\s+(${HW})\b(?!\s*(?:people|persons|guests|minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?|times|of\b))`, "g"), (_m, a: string, w: string) => `${a} ${HOUR_WORDS[w]}`);
  s = s.replace(new RegExp(String.raw`\b(${HW})(?=\s*(?:o'?clock|a\.?m\.?(?![a-z])|p\.?m\.?(?![a-z])|${PART_AFTER}))`, "g"), (_m, w: string) => String(HOUR_WORDS[w]));
  // "6 o'clock" / "at 6 o'clock" → "at 6".
  s = s.replace(/(\b(?:at|@)\s*)?\b(\d{1,2})\s*o'?\s*clock\b/g, (_m, _at: string | undefined, h: string) => `at ${h}`);
  // "6:30ish", "7-ish", "around 7", "about 6:30".
  s = s.replace(/(\d)\s*-?\s*ish\b/g, "$1");
  // A bare number only when what follows reads like a time's context: "about 2 things at 5" is a count, not 2:00.
  s = s.replace(new RegExp(String.raw`\b(?:at\s+)?(?:around|about|approximately|roughly|circa)\s+(?=(?:(?:\d{1,2}:\d{2}|noon|midnight)\b|\d{1,2}\b${TIME_NEXT})${NOT_A_TIME})`, "g"), "at ");
  // "7 tonight", "8 in the morning", "6:30 this evening": the number is the time.
  s = s.replace(new RegExp(String.raw`(^|[^\d:@/.\-\w])(\d{1,2}(?::\d{2})?)(?=\s+${PART_AFTER}\b)`, "g"), (m, lead: string, t: string, off: number, all: string) => (/\b(?:at|@)\s*$/.test(all.slice(0, off + lead.length)) ? m : `${lead}at ${t}`));
  return s;
}

function timeOf(hs: string, ms: string | undefined, ap: string | undefined, part?: DayPart): Hm | null {
  if (hs === "noon" || hs === "midday") return { hh: 12, mm: 0 };
  if (hs === "midnight") return { hh: 0, mm: 0 };
  const h = Number(hs);
  const m = Number(ms ?? 0);
  if (!Number.isFinite(h) || h > 23 || m > 59) return null;
  if (ap && (h < 1 || h > 12)) return null;
  return { hh: hour(h, ap, part, hs.length === 2 && hs.startsWith("0")), mm: m };
}

/** The Ymd of today in `zone`. */
export function today(now: number, zone: string): Ymd {
  const w = wallOf(now, zone);
  return { y: w.y, m: w.m, d: w.d };
}

/** Next date with weekday `wd` on or after `from` (+7 when `strict` and it's `from` itself). */
function nextWeekday(from: Ymd, wd: number, strict = false): Ymd {
  let n = (wd - weekdayOf(from) + 7) % 7;
  if (n === 0 && strict) n = 7;
  return addDays(from, n);
}

/** Monday of the week containing `d`. */
const weekStart = (d: Ymd): Ymd => addDays(d, -((weekdayOf(d) + 6) % 7));

/** A date with no year: this year, or next year when it's already well past. */
function yearFor(m: number, d: number, t: Ymd): Ymd | null {
  let y = t.y;
  if (m < t.m || (m === t.m && d < t.d)) y++;
  if (d > daysInMonth(y, m)) return null;
  return { y, m, d };
}

interface Cut {
  re: RegExp;
  on(m: RegExpExecArray, out: WhenParts, t: Ymd, now: number): boolean | void;
  /** A weekday name: tried only after the written dates. */
  weekday?: boolean;
}

/** Date phrases (also used for "until …"). Returns the date and the matched span, or null. */
function dateIn(text: string, t: Ymd, now: number): { date: Ymd; index: number; length: number } | null {
  // A written date beats a weekday name next to it ("Saturday, 3 December": the 3rd, even if it's a Thursday).
  for (const pass of [false, true])
    for (const c of DATE_CUTS) {
      if (!!c.weekday !== pass) continue;
      c.re.lastIndex = 0;
      const m = c.re.exec(text);
      if (!m) continue;
      const box: WhenParts = { rest: "" };
      if (c.on(m, box, t, now) === false || !box.date) continue;
      let index = m.index;
      let end = m.index + m[0].length;
      if (!pass) {
        const before = WD_BEFORE.exec(text.slice(0, index));
        if (before) index = before.index;
        const after = WD_AFTER.exec(text.slice(end));
        if (after) end += after[0].length;
      }
      return { date: box.date, index, length: end - index };
    }
  return null;
}
const WD_BEFORE = new RegExp(String.raw`(?:\bon\s+)?\b${WD_RE}\.?[,\s]*$`);
const WD_AFTER = new RegExp(String.raw`^[,\s]*\(?${WD_RE}\)?\b`);

/** The n-th weekday `wd` of a month (n = -1: the last). */
function nthWeekdayOf(y: number, m: number, wd: number, n: number): Ymd {
  if (n < 0) {
    const last: Ymd = { y, m, d: daysInMonth(y, m) };
    return addDays(last, -((weekdayOf(last) - wd + 7) % 7));
  }
  const first: Ymd = { y, m, d: 1 };
  return addDays(first, ((wd - weekdayOf(first) + 7) % 7) + (n - 1) * 7);
}

/** Easter Sunday (Gregorian; the anonymous algorithm). */
function easterOf(y: number): Ymd {
  const a = y % 19;
  const b = Math.floor(y / 100);
  const c = y % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  return { y, m: month, d: ((h + l - 7 * m + 114) % 31) + 1 };
}

/** US holidays and a few widely kept days, by name (with the floating ones: Thanksgiving, Memorial Day…). */
const HOLIDAYS: [RegExp, (y: number) => Ymd][] = [
  [/^thanksgiving(?: day)?$/, (y) => nthWeekdayOf(y, 11, 4, 4)],
  [/^black friday$/, (y) => addDays(nthWeekdayOf(y, 11, 4, 4), 1)],
  [/^(?:christmas|xmas) eve$/, (y) => ({ y, m: 12, d: 24 })],
  [/^(?:christmas|xmas)(?: day)?$/, (y) => ({ y, m: 12, d: 25 })],
  [/^boxing day$/, (y) => ({ y, m: 12, d: 26 })],
  [/^new year'?s eve$/, (y) => ({ y, m: 12, d: 31 })],
  [/^new year'?s(?: day)?$/, (y) => ({ y, m: 1, d: 1 })],
  [/^(?:mlk|martin luther king(?: jr\.?)?'?s?) day$/, (y) => nthWeekdayOf(y, 1, 1, 3)],
  [/^(?:presidents'? day|president'?s day|washington'?s birthday)$/, (y) => nthWeekdayOf(y, 2, 1, 3)],
  [/^valentine'?s(?: day)?$/, (y) => ({ y, m: 2, d: 14 })],
  [/^(?:st\.?|saint) patrick'?s day$/, (y) => ({ y, m: 3, d: 17 })],
  [/^good friday$/, (y) => addDays(easterOf(y), -2)],
  [/^easter(?: sunday)?$/, (y) => easterOf(y)],
  [/^cinco de mayo$/, (y) => ({ y, m: 5, d: 5 })],
  [/^mother'?s day$/, (y) => nthWeekdayOf(y, 5, 0, 2)],
  [/^memorial day$/, (y) => nthWeekdayOf(y, 5, 1, -1)],
  [/^father'?s day$/, (y) => nthWeekdayOf(y, 6, 0, 3)],
  [/^juneteenth$/, (y) => ({ y, m: 6, d: 19 })],
  [/^(?:independence day|(?:the )?fourth of july)$/, (y) => ({ y, m: 7, d: 4 })],
  [/^labou?r day$/, (y) => nthWeekdayOf(y, 9, 1, 1)],
  [/^(?:columbus day|indigenous peoples'? day)$/, (y) => nthWeekdayOf(y, 10, 1, 2)],
  [/^halloween$/, (y) => ({ y, m: 10, d: 31 })],
  // The Tuesday after the first Monday of November.
  [/^election day$/, (y) => addDays(nthWeekdayOf(y, 11, 1, 1), 1)],
  [/^veterans'? day$/, (y) => ({ y, m: 11, d: 11 })],
];
const HOLIDAY_RE = String.raw`thanksgiving(?:\s+day)?|black\s+friday|(?:christmas|xmas)\s+eve|(?:christmas|xmas)(?:\s+day)?|boxing\s+day|new\s+year'?s\s+eve|new\s+year'?s(?:\s+day)?|mlk\s+day|martin\s+luther\s+king(?:\s+jr\.?)?'?s?\s+day|presidents'?\s+day|president'?s\s+day|washington'?s\s+birthday|valentine'?s(?:\s+day)?|(?:st\.?|saint)\s+patrick'?s\s+day|good\s+friday|easter(?:\s+sunday)?|cinco\s+de\s+mayo|mother'?s\s+day|memorial\s+day|father'?s\s+day|juneteenth|independence\s+day|(?:the\s+)?fourth\s+of\s+july|labou?r\s+day|columbus\s+day|indigenous\s+peoples'?\s+day|halloween|election\s+day|veterans'?\s+day`;
/** A holiday's name followed by one of these is an event's name ("Christmas party"), not its date. */
const HOLIDAY_NOT_DATE = String.raw`(?!\s+(?:party|parties|dinner|lunch|brunch|breakfast|shopping|sale|sales|gifts?|presents?|cards?|tree|lights|decorations?|market|concert|show|service|mass|movie|break|bonus|list|menu|pageant|play|parade|weekend|week|vacation|holiday|trip|fair|feast|meal|potluck|eve\b))`;

/** A holiday by name: this year's, or next year's when it's already past (or the year given). */
export function holidayDate(name: string, t: Ymd, year?: number): Ymd | null {
  const n = name.toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, " ").trim();
  const hit = HOLIDAYS.find(([re]) => re.test(n));
  if (!hit) return null;
  if (year) return hit[1](year);
  const d = hit[1](t.y);
  return dayNumber(d) < dayNumber(t) ? hit[1](t.y + 1) : d;
}

const US_PUBLIC = ["new year's day", "mlk day", "presidents day", "memorial day", "juneteenth", "independence day", "labor day", "columbus day", "veterans day", "thanksgiving", "christmas"];
/** A US federal holiday (the day itself, not the observed weekday): OSM opening hours' "PH". */
export function isUsPublicHoliday(d: Ymd): boolean {
  return US_PUBLIC.some((n) => {
    const h = holidayDate(n, d, d.y);
    return !!h && h.m === d.m && h.d === d.d;
  });
}

const HOLIDAY_CUT: Cut = {
  re: new RegExp(String.raw`\b(?:on\s+)?(${HOLIDAY_RE})(?:,?\s+(\d{4}))?\b${HOLIDAY_NOT_DATE}`),
  on: (m, o, t) => {
    const d = holidayDate(m[1], t, m[2] ? Number(m[2]) : undefined);
    if (!d) return false;
    o.date = d;
  },
};

/** "a week from Tuesday", "two weeks from next Friday", "a week from today", "3 days from now", "a week tomorrow". */
const FROM_CUT: Cut = {
  re: new RegExp(String.raw`\b(a|an|one|two|three|four|five|six|seven|eight|nine|ten|\d{1,2})\s+(days?|weeks?)\s+(?:from|after|on)\s+(today|now|tomorrow|(?:(next|this|coming)\s+)?${WD_RE})\b|\b(a|one|two)\s+weeks?\s+(today|tomorrow|on\s+${WD_RE})\b|\b${WD_RE}\s+(fortnight)\b`),
  on: (m, o, t) => {
    if (m[10]) {
      // "Tuesday fortnight": two weeks after the coming Tuesday.
      const wd = wdIndex(m[9]);
      o.date = addDays(nextWeekday(t, wd), 14);
      return;
    }
    const n = numWord(m[1] ?? m[6]);
    const unit = m[2] ?? "weeks";
    if (!Number.isFinite(n) || n < 1) return false;
    const days = /^w/.test(unit) ? n * 7 : n;
    const base = (m[3] ?? m[7] ?? "").replace(/^on\s+/, "");
    let from: Ymd;
    if (base === "today" || base === "now" || base === "") from = t;
    else if (base === "tomorrow") from = addDays(t, 1);
    else {
      const wdName = m[5] ?? /([a-z]+)$/.exec(base)?.[1] ?? "";
      const wd = wdIndex(wdName);
      if (wd === undefined) return false;
      from = nextWeekday(t, wd);
      if (m[4] === "next" && (dayNumber(from) === dayNumber(t) || dayNumber(from) <= dayNumber(addDays(weekStart(t), 6)))) from = addDays(from, 7);
    }
    o.date = addDays(from, days);
  },
};

/** "end of the month", "the end of next week", "start of next month", "mid next month", "end of the year". */
const SPAN_EDGE_CUT: Cut = {
  re: /\b(?:by\s+)?(?:the\s+)?(end|start|beginning|middle|mid)(?:\s+of|-)?\s+(?:the\s+)?(this\s+|next\s+|coming\s+)?(month|week|year)\b/,
  on: (m, o, t) => {
    const edge = m[1] === "beginning" ? "start" : m[1] === "mid" ? "middle" : m[1];
    const next = /next|coming/.test(m[2] ?? "");
    const unit = m[3];
    if (unit === "month") {
      let y = t.y;
      let mo = t.m;
      const shift = () => {
        mo++;
        if (mo > 12) {
          mo = 1;
          y++;
        }
      };
      if (next) shift();
      if (edge === "end") o.date = { y, m: mo, d: daysInMonth(y, mo) };
      else if (edge === "middle") {
        if (!next && t.d > 15) shift();
        o.date = { y, m: mo, d: 15 };
      } else {
        // "start of the month" once it has begun: next month's first.
        if (!next && t.d > 1) shift();
        o.date = { y, m: mo, d: 1 };
      }
    } else if (unit === "week") {
      const mon = addDays(weekStart(t), next ? 7 : 0);
      if (edge === "end") {
        // Friday; this week's once it's past (Sat, Sun) is the weekend's end, Sunday.
        const fri = addDays(mon, 4);
        o.date = !next && dayNumber(fri) < dayNumber(t) ? addDays(mon, 6) : fri;
      } else if (edge === "middle") {
        // Wednesday; this week's once it's past is next week's (as the month's middle does).
        const wed = addDays(mon, 2);
        o.date = !next && dayNumber(wed) < dayNumber(t) ? addDays(wed, 7) : wed;
      } else o.date = !next && dayNumber(mon) < dayNumber(t) ? addDays(mon, 7) : mon;
    } else {
      const y = next ? t.y + 1 : t.y;
      if (edge === "end") o.date = { y, m: 12, d: 31 };
      else if (edge === "middle") o.date = { y: !next && t.m > 6 ? y + 1 : y, m: 7, d: 1 };
      else o.date = { y: next || t.m > 1 || t.d > 1 ? (next ? y : y + 1) : y, m: 1, d: 1 };
    }
  },
};

const DATE_CUTS: Cut[] = [
  HOLIDAY_CUT,
  FROM_CUT,
  SPAN_EDGE_CUT,
  {
    re: /\b(\d{4})-(\d{1,2})-(\d{1,2})\b/,
    on: (m, o) => {
      const y = +m[1];
      const mo = +m[2];
      const d = +m[3];
      if (mo < 1 || mo > 12 || d < 1 || d > daysInMonth(y, mo)) return false;
      o.date = { y, m: mo, d };
    },
  },
  { re: /\b(?:the\s+)?day\s+after\s+tomorrow\b/, on: (_m, o, t) => void (o.date = addDays(t, 2)) },
  { re: /\btomorrow\b|\btmrw?\b/, on: (_m, o, t) => void (o.date = addDays(t, 1)) },
  { re: /\byesterday\b/, on: (_m, o, t) => void (o.date = addDays(t, -1)) },
  { re: /\btoday\b/, on: (_m, o, t) => void (o.date = t) },
  {
    re: /\btonight\b/,
    on: (_m, o, t) => {
      o.date = t;
      o.part = "night";
    },
  },
  {
    re: /\bin\s+(\d+|an?|one|two|three|four|five|six|seven|eight|nine|ten)\s+(days?|weeks?)\b/,
    on: (m, o, t) => {
      const n = numWord(m[1]);
      if (!Number.isFinite(n)) return false;
      o.date = addDays(t, /^w/.test(m[2]) ? n * 7 : n);
    },
  },
  {
    // "next Tuesday", "this Friday", "on Mon", "Tuesday week".
    weekday: true,
    re: new RegExp(`\\b(?:(next|this|coming|on)\\s+)?${WD_RE}(\\s+week)?\\b`),
    on: (m, o, t) => {
      const wd = wdIndex(m[2]);
      if (wd === undefined) return false;
      let d = nextWeekday(t, wd);
      // "next Tuesday": still to come this week (Mon–Sun) → the one in next week.
      if (m[1] === "next" && (dayNumber(d) === dayNumber(t) || dayNumber(d) <= dayNumber(addDays(weekStart(t), 6)))) d = addDays(d, 7);
      if (m[3]) d = addDays(d, 7);
      o.date = d;
    },
  },
  {
    // "Nov 24", "November 24th 2026", "Nov. 24".
    re: new RegExp(`\\b${MON_RE}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?\\b`),
    on: (m, o, t) => {
      const mo = monIndex(m[1]);
      const d = +m[2];
      const y = m[3] ? +m[3] : undefined;
      const date = y ? (d <= daysInMonth(y, mo) ? { y, m: mo, d } : null) : yearFor(mo, d, t);
      if (!date || d < 1) return false;
      o.date = date;
    },
  },
  {
    // "24 Nov", "24th of November 2026".
    re: new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MON_RE}\\.?(?:,?\\s+(\\d{4}))?\\b`),
    on: (m, o, t) => {
      const mo = monIndex(m[2]);
      const d = +m[1];
      const y = m[3] ? +m[3] : undefined;
      const date = y ? (d <= daysInMonth(y, mo) ? { y, m: mo, d } : null) : yearFor(mo, d, t);
      if (!date || d < 1) return false;
      o.date = date;
    },
  },
  {
    // US numeric "11/24", "11/24/2026".
    re: /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/,
    on: (m, o, t) => {
      let mo = +m[1];
      let d = +m[2];
      if (mo > 12 && d <= 12) [mo, d] = [d, mo];
      if (mo < 1 || mo > 12 || d < 1) return false;
      const y = m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : undefined;
      const date = y ? (d <= daysInMonth(y, mo) ? { y, m: mo, d } : null) : yearFor(mo, d, t);
      if (!date) return false;
      o.date = date;
    },
  },
  {
    // "the 24th", "on the 3rd".
    re: /\b(?:on\s+)?the\s+(\d{1,2})(?:st|nd|rd|th)\b/,
    on: (m, o, t) => {
      const d = +m[1];
      let y = t.y;
      let mo = t.m;
      if (d < t.d) {
        mo++;
        if (mo > 12) {
          mo = 1;
          y++;
        }
      }
      if (d < 1 || d > daysInMonth(y, mo)) return false;
      o.date = { y, m: mo, d };
    },
  },
];

const ORD_RE = "(first|1st|second|2nd|third|3rd|fourth|4th|last|final)";

/** Repeat phrases. Return a repeat and the matched span; `start` is the series start when known (for defaults). */
function repeatIn(text: string): { repeat: CalendarRepeat; index: number; length: number; weekday?: number } | null {
  const tries: [RegExp, (m: RegExpExecArray) => (CalendarRepeat & { _wd?: number }) | null][] = [
    // "first Monday of every month", "last Friday of the month", "every second Tuesday of the month".
    [
      new RegExp(`\\b(?:(?:every|each|on\\s+the|the)\\s+)?${ORD_RE}\\s+${WD_RE}\\s+(?:of\\s+)?(?:(?:every|each|the|a)\\s+)?month\\b|\\bmonthly\\s+on\\s+the\\s+${ORD_RE}\\s+${WD_RE}\\b`),
      (m) => {
        const ord = ORD_WORDS[m[1] ?? m[3]];
        const wd = wdIndex(m[2] ?? m[4]);
        return { freq: "monthly", nth: ord, _wd: wd };
      },
    ],
    // "every other Friday", "every Monday and Wednesday", "every 2nd Tuesday", "every 3 weeks on Mon".
    [
      new RegExp(`\\b(?:every|each|on)\\s+(?:(other|second|2nd|third|3rd|(\\d+)(?:st|nd|rd|th)?)\\s+)?(${WD_RE}(?:\\s*(?:,|and|&|\\+)\\s*${WD_RE.replace(/\((?!\?)/g, "(?:")})*)`),
      (m) => {
        const days = [...m[3].matchAll(new RegExp(WD_RE, "g"))].map((x) => wdIndex(x[1])).filter((x) => x !== undefined);
        if (!days.length) return null;
        // "on Mondays" alone isn't a repeat; "every"/"each" is.
        if (/^on\b/.test(m[0]) && !/s\b/.test(m[3])) return null;
        const iv = m[1] === "other" || m[1] === "second" || m[1] === "2nd" ? 2 : m[1] === "third" || m[1] === "3rd" ? 3 : m[2] ? Number(m[2]) : 1;
        return { freq: "weekly", interval: iv, days: [...new Set(days)].sort((a, b) => a - b) };
      },
    ],
    [/\b(?:every|each)\s+(?:week\s?day|weekday|work\s?day)s?\b|\bweekdays\b|\bmon(?:day)?\s*(?:-|–|to|through|thru)\s*fri(?:day)?\b/, () => ({ freq: "weekly", days: [1, 2, 3, 4, 5] })],
    [/\b(?:every|each)\s+weekend\b|\bweekends\b/, () => ({ freq: "weekly", days: [0, 6] })],
    [
      /\b(?:every|each)\s+(?:(other|\d+|two|three|four|five|six)\s+)?(day|week|month|year)s?\b/,
      (m) => {
        const iv = !m[1] ? 1 : m[1] === "other" ? 2 : numWord(m[1]);
        if (!Number.isFinite(iv) || iv < 1) return null;
        const f = ({ day: "daily", week: "weekly", month: "monthly", year: "yearly" } as const)[m[2] as "day"];
        return { freq: f, interval: iv };
      },
    ],
    [/\b(?:bi-?weekly|fortnightly)\b/, () => ({ freq: "weekly", interval: 2 })],
    [/\b(daily|nightly|weekly|monthly|yearly|annually)\b/, (m) => ({ freq: m[1] === "nightly" ? "daily" : m[1] === "annually" ? "yearly" : (m[1] as CalendarRepeat["freq"]) })],
  ];
  for (const [re, f] of tries) {
    const m = re.exec(text);
    if (!m) continue;
    const r = f(m);
    if (!r) continue;
    const { _wd, ...repeat } = r;
    if (repeat.interval === 1) delete repeat.interval;
    return { repeat, index: m.index, length: m[0].length, ...(_wd !== undefined ? { weekday: _wd } : {}) };
  }
  return null;
}

const cutOut = (s: string, index: number, length: number) => `${s.slice(0, index)} ${s.slice(index + length)}`;

/** Leftover words once the recognised pieces are out (fillers dropped). */
const cleanRest = (s: string) =>
  s
    .replace(/\b(on|at|from|for|the|this|next|in|of|between|starting|start|starts|by|around|about|ish)\b/g, " ")
    .replace(/[,.;!?]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/**
 * Everything recognisable in `text`. `now`/`zone` anchor relative words. Never throws; unknown text stays in rest.
 * `datesOnly`: only dates, ranges and repeats are taken out (for an event's name plus its day: "lunch with Ana
 * friday" keeps "lunch").
 */
export function parseWhen(text: string, now: number, zone: string, opts: { datesOnly?: boolean } = {}): WhenParts {
  const out: WhenParts = { rest: "" };
  const t = today(now, zone);
  let s = ` ${String(text ?? "").toLowerCase().replace(/[‐-―]/g, "-").replace(/[’‘]/g, "'").replace(/\s+/g, " ")} `;
  // Spoken times ("half past six", "7 tonight", "6:30ish") as written ones; titles (datesOnly) keep their words.
  if (!opts.datesOnly) s = normalizeTimeWords(s);

  // ISO date-time first ("2026-11-24T15:30", "2026-11-24 15:30").
  const iso = /\b(\d{4})-(\d{2})-(\d{2})[t ](\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(z|[+-]\d{2}:?\d{2})?\b/.exec(s);
  if (iso) {
    if (iso[6]) {
      const ms = Date.parse(iso[0].trim().toUpperCase().replace(" ", "T"));
      if (Number.isFinite(ms)) {
        const w = wallOf(ms, zone);
        out.date = { y: w.y, m: w.m, d: w.d };
        out.time = { hh: w.hh, mm: w.mm };
      }
    } else {
      out.date = { y: +iso[1], m: +iso[2], d: +iso[3] };
      out.time = { hh: Math.min(23, +iso[4]), mm: Math.min(59, +iso[5]) };
    }
    s = cutOut(s, iso.index, iso[0].length);
  }

  if (/\ball[- ]day\b/.test(s)) {
    out.allDay = true;
    s = s.replace(/\ball[- ]day\b/, " ");
  }

  // "until Dec 20", "through Friday", "ending the 30th" (a repeat's end).
  const until = /\b(?:until|till|til|through|thru|ending(?:\s+on)?|up\s+to)\s+/.exec(s);
  let untilDate: Ymd | undefined;
  if (until) {
    const tail = s.slice(until.index + until[0].length);
    const d = dateIn(tail, t, now);
    if (d && d.index <= 4) {
      untilDate = d.date;
      s = s.slice(0, until.index) + " " + tail.slice(0, d.index) + " " + tail.slice(d.index + d.length);
    }
  }
  // "for 10 weeks" / "6 times" (a repeat's length) — only taken when there's a repeat.
  const FOR_N = /\bfor\s+(\d+|two|three|four|five|six|seven|eight|nine|ten|twelve)\s+(weeks|months|days|times|occurrences|sessions)\b|\b(\d+|two|three|four|five|six|seven|eight|nine|ten|twelve)\s+times\b/;

  const rep = repeatIn(s);
  if (rep) {
    out.repeat = rep.repeat;
    s = cutOut(s, rep.index, rep.length);
    const forN = FOR_N.exec(s);
    if (rep.weekday !== undefined && !out.date) out.date = nextWeekday(t, rep.weekday);
    if (rep.repeat.freq === "weekly" && rep.repeat.days?.length && !out.date) {
      // Starts on the first listed day still to come.
      const cands = rep.repeat.days.map((wd) => nextWeekday(t, wd));
      out.date = cands.sort((a, b) => Date.UTC(a.y, a.m - 1, a.d) - Date.UTC(b.y, b.m - 1, b.d))[0];
    }
    if (untilDate) out.repeat.until = `${untilDate.y}-${String(untilDate.m).padStart(2, "0")}-${String(untilDate.d).padStart(2, "0")}`;
    if (forN) {
      const n = numWord(forN[1] ?? forN[3]);
      const unit = forN[2] ?? "times";
      if (Number.isFinite(n) && n > 0) {
        if (unit === "times" || unit === "occurrences" || unit === "sessions") out.repeat.count = n;
        else {
          const per = unit === "weeks" ? 7 : unit === "months" ? 30 : 1;
          const start = out.date ?? t;
          const end = unit === "months" ? addDays({ ...start, d: 1 }, 0) : addDays(start, n * per - 1);
          if (unit === "months") {
            const mm = start.m - 1 + n;
            const y = start.y + Math.floor(mm / 12);
            const m = (mm % 12) + 1;
            const lastDay = Math.min(start.d, daysInMonth(y, m));
            const e = addDays({ y, m, d: lastDay }, -1);
            out.repeat.until = `${e.y}-${String(e.m).padStart(2, "0")}-${String(e.d).padStart(2, "0")}`;
          } else out.repeat.until = `${end.y}-${String(end.m).padStart(2, "0")}-${String(end.d).padStart(2, "0")}`;
        }
        s = cutOut(s, forN.index, forN[0].length);
      }
    }
  } else if (untilDate) {
    // "until 5 Dec" with no repeat: an end date (a multi-day event).
    out.endDate = untilDate;
  }

  // Ranges to look in ("this week", "next 3 days", "this weekend").
  // Not "the end of next month" / "a week from next Friday" (dates, read below).
  const range = /(?<!\b(?:of|from|after|mid)\s+)\b(this|next|the\s+next|coming)\s+(?:(\d+|two|three|four|five|six|seven|ten|fourteen)\s+)?(week|weekend|month|days?|weeks)\b/.exec(s);
  if (range && !out.repeat) {
    const which = range[1].replace(/\s+/g, " ");
    const n = range[2] ? numWord(range[2]) : NaN;
    const unit = range[3];
    if (unit.startsWith("day") && Number.isFinite(n)) out.range = { from: t, days: n };
    else if (unit === "weeks" && Number.isFinite(n)) out.range = { from: t, days: n * 7 };
    else if (unit === "week") out.range = which === "this" ? { from: t, days: 7 - ((weekdayOf(t) + 6) % 7) } : { from: addDays(weekStart(t), 7), days: 7 };
    else if (unit === "weekend") {
      const sat = nextWeekday(t, 6);
      const start = weekdayOf(t) === 0 && which === "this" ? t : which === "this" ? sat : weekdayOf(t) === 6 || weekdayOf(t) === 0 ? addDays(nextWeekday(t, 6, true), 0) : addDays(sat, 7);
      out.range = { from: start, days: weekdayOf(start) === 0 ? 1 : 2 };
    } else if (unit === "month") {
      if (which === "this") out.range = { from: t, days: daysInMonth(t.y, t.m) - t.d + 1 };
      else {
        const y = t.m === 12 ? t.y + 1 : t.y;
        const m = t.m === 12 ? 1 : t.m + 1;
        out.range = { from: { y, m, d: 1 }, days: daysInMonth(y, m) };
      }
    }
    if (out.range) s = cutOut(s, range.index, range[0].length);
  }

  // Relative start: "in 2 hours", "in 30 minutes".
  const rel = /\bin\s+(\d+(?:\.\d+)?|an?|half\s+an?|one|two|three|four|five|ten|fifteen|twenty|thirty|forty-?five)\s*(hours?|hrs?|h|minutes?|mins?|m)\b/.exec(s);
  if (rel && !out.time && !opts.datesOnly) {
    const n = /^half/.test(rel[1]) ? 0.5 : rel[1] === "fifteen" ? 15 : rel[1] === "twenty" ? 20 : rel[1] === "thirty" ? 30 : /^forty/.test(rel[1]) ? 45 : numWord(rel[1]) || Number(rel[1]);
    const mins = /^h/.test(rel[2]) ? n * 60 : n;
    if (Number.isFinite(mins) && mins > 0) {
      const w = wallOf(now + Math.round(mins) * 60_000, zone);
      out.date = { y: w.y, m: w.m, d: w.d };
      out.time = { hh: w.hh, mm: w.mm };
      s = cutOut(s, rel.index, rel[0].length);
    }
  }

  // The date.
  let tomorrowSaid = false;
  let dayCut = false;
  if (!out.date) {
    const d = dateIn(s, t, now);
    if (d) {
      out.date = d.date;
      dayCut = true;
      const said = s.slice(d.index, d.index + d.length);
      if (/tonight/.test(said)) out.part = "night";
      tomorrowSaid = /\b(?:tomorrow|tmrw?)\b/.test(said);
      s = cutOut(s, d.index, d.length);
    }
  }
  // "Tomorrow" said between midnight and 04:00 is the day that's starting (they haven't slept yet), while the
  // time asked for is still ahead today. Callers show the weekday, so a wrong guess is visible.
  const lateNight = () => {
    if (!tomorrowSaid || !out.date || wallOf(now, zone).hh >= 4) return;
    const d = addDays(out.date, -1);
    if (!out.time || toEpoch({ ...d, ...out.time }, zone) > now) out.date = d;
  };

  if (opts.datesOnly) {
    lateNight();
    out.rest = cleanRest(s);
    return out;
  }

  // Day parts ("morning", "after lunch"). "Lunch" gives 12:00 only when no time is said ("lunch at 12:30"), and
  // stays in the name ("Lunch with Ana").
  const part = /\b(?:in\s+the\s+|this\s+|tomorrow\s+)?(morning|afternoon|evening|night|after\s+lunch)\b/.exec(s);
  if (part) {
    out.part = part[1].startsWith("after") ? "afternoon" : (part[1] as DayPart);
    s = cutOut(s, part.index, part[0].length);
  }
  const lunch = !part && /\blunch(?:time)?\b/.test(s);
  if (lunch) s = s.replace(/\b(?:at\s+)?lunchtime\b/, " ");

  // Time ranges: "3-4pm", "from 3 to 4:30", "15:00–16:30", "10am until noon", "between 2 and 4".
  if (!out.time) {
    const T1 = String.raw`(${TIME_WORD}|\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?|am|pm)?`;
    const r = new RegExp(String.raw`\b(from\s+|between\s+)?${T1}\s*(-|to|until|till|and)\s*${T1}(?![\d/:])(?!\s*(?:hours?|hrs?|h\b|min|minutes?|days?|weeks?|people|persons|times|of\b))`).exec(s);
    if (r && (r[5] !== "and" || /between/.test(r[1] ?? ""))) {
      const endAp = r[8];
      const n1 = Number(r[2]);
      const n4 = Number(r[6]);
      let a = timeOf(r[2], r[3], r[4] ?? (endAp && !isNaN(n1) && !isNaN(n4) && n1 <= n4 && n4 !== 12 ? endAp : undefined), out.part);
      const b = timeOf(r[6], r[7], endAp, out.part);
      if (a && b) {
        // "11-1pm": 11 is am. "10am-2": 2 is pm.
        if (!r[4] && endAp && a.hh * 60 + a.mm >= b.hh * 60 + b.mm) a = timeOf(r[2], r[3], a.hh >= 12 ? "am" : "pm", out.part) ?? a;
        let end = b;
        if (end.hh * 60 + end.mm <= a.hh * 60 + a.mm && !endAp && end.hh < 12) end = { hh: end.hh + 12, mm: end.mm };
        out.time = a;
        out.endTime = end;
        s = cutOut(s, r.index, r[0].length);
      }
    }
  }
  // A single time: "at 3", "3pm", "15:30", "noon".
  if (!out.time) {
    const r = new RegExp(`\\b(?:at\\s+|@\\s*)?(${TIME_WORD})\\b|\\b(?:at\\s+|@\\s*)(\\d{1,2})(?::(\\d{2}))?\\s*(a\\.?m\\.?|p\\.?m\\.?|am|pm)?(?![\\d/])|\\b(\\d{1,2})(?::(\\d{2}))?\\s*(a\\.?m\\.?|p\\.?m\\.?|am|pm)(?![a-z])|\\b(\\d{1,2}):(\\d{2})\\b`).exec(s);
    if (r) {
      const tm = r[1] ? timeOf(r[1], undefined, undefined) : r[2] ? timeOf(r[2], r[3], r[4], out.part) : r[5] ? timeOf(r[5], r[6], r[7], out.part) : timeOf(r[8], r[9], undefined, out.part);
      if (tm) {
        out.time = tm;
        s = cutOut(s, r.index, r[0].length);
      }
    }
  }
  if (!out.time && out.part && !out.allDay) out.time = PART_DEFAULT[out.part];
  if (!out.time && lunch && !out.allDay) out.time = { hh: 12, mm: 0 };

  // "until 5", "till 4pm" (an end time).
  if (out.time && !out.endTime) {
    const u = new RegExp(`\\b(?:until|till|til|to|-)\\s*(${TIME_WORD}|\\d{1,2})(?::(\\d{2}))?\\s*(a\\.?m\\.?|p\\.?m\\.?|am|pm)?\\b`).exec(s);
    if (u) {
      const e = timeOf(u[1], u[2], u[3], out.part);
      if (e) {
        out.endTime = e.hh * 60 + e.mm <= out.time.hh * 60 + out.time.mm && !u[3] && e.hh < 12 ? { hh: e.hh + 12, mm: e.mm } : e;
        s = cutOut(s, u.index, u[0].length);
      }
    }
  }

  // Durations: "for an hour", "1h30", "90 minutes", "for 2 hours".
  const dur = /\b(?:for\s+)?(\d+(?:\.\d+)?|an?|half\s+an?|one|two|three|four)\s*(?:-|\s)?(hours?|hrs?|h)(?:\s*(?:and\s+)?(\d{1,2})\s*(?:minutes?|mins?|m)?)?\b|\b(?:for\s+)?(\d{1,3})\s*(?:minutes?|mins?|m)\b|\b(?:for\s+)?an?\s+hour\s+and\s+a\s+half\b/.exec(s);
  if (dur) {
    let mins: number;
    if (/hour and a half/.test(dur[0])) mins = 90;
    else if (dur[4]) mins = Number(dur[4]);
    else {
      const n = /^half/.test(dur[1]) ? 0.5 : numWord(dur[1]) || Number(dur[1]);
      mins = n * 60 + Number(dur[3] ?? 0);
    }
    if (Number.isFinite(mins) && mins > 0 && mins <= 14 * 24 * 60) {
      out.durationMin = Math.round(mins);
      s = cutOut(s, dur.index, dur[0].length);
    }
  }

  // Midnight "tonight" (or "Friday night at 12") ends that night: the next day's 00:xx, not this morning's.
  if (dayCut && out.part === "night" && out.date && out.time && out.time.hh === 0) out.date = addDays(out.date, 1);

  lateNight();
  out.rest = cleanRest(s);
  return out;
}

const WHEN_WORD =
  /\d|\b(am|pm|a\.m|p\.m|noon|midday|midnight|morning|afternoon|evening|night|tonight|today|tomorrow|tmrw?|yesterday|week|weeks|weekend|fortnight|month|months|year|years|day|days|hour|hours|hrs?|minutes?|mins?|o'?clock|half|quarter|past|ish|early|late|later|sooner?|asap|before|after|ago|eve|holiday|christmas|xmas|thanksgiving|easter|end|beginning|mid|first|second|third|fourth|fifth|last|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|(?:sun|mon|tue|tues|wed|weds|thu|thur|thurs|fri|sat)(?:day|nesday|sday|rsday|urday)?s?|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/;

/**
 * What's left of a `when` that still looks like a time or a date (a digit, a weekday, "evening", "half"): part of
 * it wasn't understood, so booking from the rest could pick the wrong time ("7 tonight" read as 20:00 once). null
 * when the rest is only other words ("at the office").
 */
export function unreadWhen(rest: string): string | null {
  const r = rest.trim();
  return r && WHEN_WORD.test(r.toLowerCase()) ? r : null;
}

/** True when the text says when (a date, time, range or repeat), so it isn't only a name. */
export const hasWhen = (p: WhenParts): boolean => !!(p.date || p.time || p.range || p.repeat || p.allDay || p.durationMin);
