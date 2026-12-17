/**
 * Repeating reminders and routines (protocol `Repeat`): validation, parsing from plain English
 * ("every weekday at 8", "every Sunday evening", "every 2 weeks", "on the 1st of every month",
 * "last Friday of the month", "every year on 14 March", "every 2 hours") and the next occurrence.
 *
 * Times are LOCAL wall-clock "HH:MM". Occurrences are built with `new Date(y, m, d, h, min)`, so a
 * daily 08:00 stays 08:00 across DST changes (the epoch gap between two occurrences is then 23 or
 * 25 hours). A time that doesn't exist on a spring-forward day (02:30) lands on the first valid
 * instant after it, which is what JS Date does. A monthly or yearly date a month doesn't have ("the 31st",
 * 29 February) falls on that month's last day.
 *
 * "Every N days/weeks/months" (`interval`) counts from the previous run (`anchor`), so callers pass the run
 * that just went by; without one (a new series) the first matching day is the first run.
 */
import type { Repeat } from "@jarvis/protocol";
import { normalizeTimeWords } from "./calendar/when.ts";

export const MIN_INTERVAL = 15;
export const MAX_INTERVAL = 1440;
/** Largest "every N days/weeks/months". */
const MAX_EVERY = 99;
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const FREQS = ["daily", "weekdays", "weekly", "interval", "monthly", "yearly"] as const;

const daysIn = (y: number, m: number) => new Date(y, m, 0).getDate(); // m: 1..12

/** Normalize a client/model-supplied Repeat; throws a readable Error when it isn't valid. */
export function validateRepeat(input: unknown): Repeat {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("repeat must be an object.");
  const r = input as Record<string, unknown>;
  const freq = r.freq as Repeat["freq"];
  if (freq === "interval") {
    const m = Number(r.everyMinutes);
    if (!Number.isFinite(m) || Math.round(m) < MIN_INTERVAL || Math.round(m) > MAX_INTERVAL) throw new Error(`An interval repeat needs everyMinutes between ${MIN_INTERVAL} and ${MAX_INTERVAL}.`);
    return { freq, everyMinutes: Math.round(m) };
  }
  if (!FREQS.includes(freq)) throw new Error('repeat.freq must be "daily", "weekdays", "weekly", "monthly", "yearly" or "interval".');
  const time = typeof r.time === "string" ? normClock(r.time) : null;
  if (!time) throw new Error('A daily, weekday, weekly, monthly or yearly repeat needs a time like "08:00".');
  const every = r.interval === undefined || r.interval === null ? 1 : Math.round(Number(r.interval));
  if (!Number.isFinite(every) || every < 1 || every > MAX_EVERY) throw new Error(`repeat.interval must be 1 to ${MAX_EVERY}.`);
  const iv = every > 1 && freq !== "weekdays" && freq !== "yearly" ? { interval: every } : {};
  if (freq === "daily" || freq === "weekdays") return { freq, time, ...iv };
  const days = Array.isArray(r.days) ? [...new Set(r.days.map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort((a, b) => a - b) : [];
  if (freq === "weekly") {
    if (!days.length) throw new Error("A weekly repeat needs days (0 = Sunday … 6 = Saturday).");
    return { freq, days, time, ...iv };
  }
  const md = r.monthDay === undefined || r.monthDay === null ? null : Math.round(Number(r.monthDay));
  if (md !== null && !(md === -1 || (md >= 1 && md <= 31))) throw new Error("repeat.monthDay must be 1 to 31, or -1 for the last day.");
  if (freq === "monthly") {
    if (r.nth !== undefined && r.nth !== null) {
      const n = Math.round(Number(r.nth));
      if (![1, 2, 3, 4, -1].includes(n)) throw new Error("repeat.nth must be 1 to 4, or -1 for the last.");
      if (days.length !== 1) throw new Error("A monthly repeat on the nth weekday needs one day (0 = Sunday … 6 = Saturday).");
      return { freq, nth: n, days, time, ...iv };
    }
    if (md === null) throw new Error("A monthly repeat needs monthDay (1 to 31, -1 = the last day) or nth and a day.");
    return { freq, monthDay: md, time, ...iv };
  }
  const month = Math.round(Number(r.month));
  if (!Number.isInteger(month) || month < 1 || month > 12) throw new Error("A yearly repeat needs month (1 to 12).");
  if (md === null || (md !== -1 && md > daysIn(2028, month))) throw new Error("A yearly repeat needs monthDay, a day that month has.");
  return { freq, month, monthDay: md, time };
}

/** "8" → "08:00", "7:30" → "07:30", "17:05" → "17:05"; null when not a valid 24 h clock. */
function normClock(t: string): string | null {
  const m = t.trim().match(/^(\d{1,2})(?::(\d{2}))?$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2] ?? 0);
  if (h > 23 || min > 59) return null;
  const s = `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
  return HHMM.test(s) ? s : null;
}

/** Days a weekly-style repeat may fire on (0 = Sunday). */
function allowedDays(r: Repeat): Set<number> {
  if (r.freq === "weekdays") return new Set([1, 2, 3, 4, 5]);
  if (r.freq === "weekly") return new Set(r.days ?? []);
  return new Set([0, 1, 2, 3, 4, 5, 6]);
}

/** The day of month (y, m) a monthly/yearly repeat falls on; the month's last day when it's shorter. */
function dayInMonth(r: Repeat, y: number, m: number): number {
  const n = daysIn(y, m);
  if (r.freq === "monthly" && r.nth) {
    const wd = r.days?.[0] ?? 1;
    const first = 1 + ((wd - new Date(y, m - 1, 1).getDay() + 7) % 7);
    if (r.nth > 0) return Math.min(first + (r.nth - 1) * 7, n);
    let d = first;
    while (d + 7 <= n) d += 7;
    return d;
  }
  const md = r.monthDay ?? 1;
  return md === -1 ? n : Math.min(md, n);
}

/** Whether a repeat has a run on local date (y, m 1..12, d), ignoring `interval`. */
export function occursOn(r: Repeat, y: number, m: number, d: number): boolean {
  if (r.freq === "interval") return true;
  if (r.freq === "monthly") return dayInMonth(r, y, m) === d;
  if (r.freq === "yearly") return (r.month ?? 1) === m && dayInMonth(r, y, m) === d;
  return allowedDays(r).has(new Date(y, m - 1, d).getDay());
}

const dayNo = (d: Date) => Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400_000);
/** Monday-based week number. */
const weekNo = (d: Date) => Math.floor((dayNo(d) + 3) / 7);
const monthNo = (d: Date) => d.getFullYear() * 12 + d.getMonth();
const mod = (x: number, n: number) => ((x % n) + n) % n;

/**
 * The first occurrence strictly after `after` (epoch ms). For "interval", `anchor` (the previous
 * scheduled time) keeps runs on their grid instead of drifting with late fires; for every N days/weeks/months
 * it is the run they're counted from.
 */
export function nextOccurrence(r: Repeat, after: number, anchor?: number): number {
  if (r.freq === "interval") {
    const step = Math.max(MIN_INTERVAL, Math.min(MAX_INTERVAL, r.everyMinutes ?? 60)) * 60_000;
    if (anchor === undefined || !Number.isFinite(anchor) || anchor > after) return after + step;
    return anchor + (Math.floor((after - anchor) / step) + 1) * step;
  }
  const [h, min] = (r.time ?? "09:00").split(":").map(Number);
  const every = Math.max(1, Math.min(MAX_EVERY, r.interval ?? 1));
  const a = every > 1 && anchor !== undefined && Number.isFinite(anchor) ? new Date(anchor) : null;
  const base = new Date(after);
  if (r.freq === "monthly" || r.freq === "yearly") {
    const months = r.freq === "yearly" ? 12 * 9 : 12 * every + 2;
    for (let k = 0; k <= months; k++) {
      const y = base.getFullYear() + Math.floor((base.getMonth() + k) / 12);
      const m = ((base.getMonth() + k) % 12) + 1;
      if (r.freq === "yearly" && m !== r.month) continue;
      const d = new Date(y, m - 1, dayInMonth(r, y, m), h, min, 0, 0);
      if (d.getTime() <= after) continue;
      if (a && mod(monthNo(d) - monthNo(a), every) !== 0) continue;
      return d.getTime();
    }
    throw new Error("No next occurrence.");
  }
  const days = allowedDays(r);
  if (!days.size) throw new Error("This repeat has no days.");
  const span = 7 * every + 8;
  for (let i = 0; i <= span; i++) {
    const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + i, h, min, 0, 0);
    if (d.getTime() <= after || !days.has(d.getDay())) continue;
    if (a && r.freq === "daily" && mod(dayNo(d) - dayNo(a), every) !== 0) continue;
    if (a && r.freq === "weekly" && mod(weekNo(d) - weekNo(a), every) !== 0) continue;
    return d.getTime();
  }
  throw new Error("No next occurrence."); // unreachable for a non-empty day set
}

const DAY_NAMES: [RegExp, number][] = [
  [/\bsun(day)?s?\b/, 0],
  [/\bmon(day)?s?\b/, 1],
  [/\btue(s|sday)?s?\b/, 2],
  [/\bwed(nesday)?s?\b/, 3],
  [/\bthu(r|rs|rsday)?s?\b/, 4],
  [/\bfri(day)?s?\b/, 5],
  [/\bsat(urday)?s?\b/, 6],
];

const PARTS_OF_DAY: [RegExp, string][] = [
  [/\bmornings?\b/, "08:00"],
  [/\b(noon|midday|lunchtime)\b/, "12:00"],
  [/\bafternoons?\b/, "15:00"],
  [/\bevenings?\b/, "18:00"],
  [/\b(nights?|tonight)\b/, "21:00"],
  [/\bmidnight\b/, "00:00"],
];

/** Pull a clock time out of free text: "at 7:30", "8am", "6 pm", "17:00", "at 8", "at 9.30", "9.30pm", "at 0930". */
export function parseClockIn(text: string): string | null {
  const t = text.toLowerCase();
  // "9.30" is a time only after "at" or before am/pm ("pay 12.50" isn't one). Without that rule "at 9.30" was 09:00.
  // "At 0930" / "at 1730" (24-hour, no colon) was 09:00 for both.
  const m =
    t.match(/\b(\d{1,2})(?:[:.](\d{2}))?\s*(a\.?m\.?|p\.?m\.?)(?=\W|$)/) ??
    t.match(/\b(?:at\s+)?(\d{1,2}):(\d{2})\b/) ??
    t.match(/\bat\s+(\d{1,2})\.(\d{2})\b/) ??
    t.match(/\bat\s+([01]\d|2[0-3])([0-5]\d)\b(?![.:]\d)/) ??
    t.match(/\bat\s+(\d{1,2})\b(?![.:]\d)(?!\s*(?:min|hour|h\b))/);
  if (m) {
    let h = Number(m[1]);
    const min = Number(m[2] ?? 0);
    const ap = m[3]?.replace(/\./g, "");
    if (h > 23 || min > 59 || (ap && (h < 1 || h > 12))) return null;
    if (ap === "pm" && h < 12) h += 12;
    if (ap === "am" && h === 12) h = 0;
    return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
  }
  for (const [re, v] of PARTS_OF_DAY) if (re.test(t)) return v;
  return null;
}

const WD_WORD = "(sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)(?:day|nesday|sday|rsday|urday)?";
const WD_AT: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const ORD: Record<string, number> = { first: 1, "1st": 1, second: 2, "2nd": 2, third: 3, "3rd": 3, fourth: 4, "4th": 4, last: -1, final: -1 };
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MON_WORD = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const COUNT: Record<string, number> = { other: 2, two: 2, three: 3, four: 4, five: 5, six: 6, second: 2, third: 3, fourth: 4, "2nd": 2, "3rd": 3, "4th": 4 };
const countOf = (s: string | undefined) => (!s ? 1 : (COUNT[s] ?? Number(s)));
/** Within a month's word: "month", "monthly". */
const MONTH_WORD = /\b(months?|monthly)\b/;

/**
 * Plain-English repeat → Repeat. Accepts e.g. "every day at 8", "daily 07:30", "every weekday at 8am",
 * "weekdays", "every Monday and Thursday at 6pm", "every Sunday evening", "weekends at 10",
 * "every 2 weeks", "every other Friday", "every 3 days", "on the 1st of every month", "monthly on the 15th",
 * "last Friday of the month", "last day of the month", "every year on 14 March", "annually",
 * "every 30 minutes", "every 2 hours", "hourly". A JSON Repeat object (or its JSON text) works too.
 * `defaultTime` fills in a missing time and `defaultAt` (epoch ms, e.g. a separate `when`) a missing day: the
 * weekday of "every 2 weeks", the date of "monthly" or "every year". Returns null when unparseable.
 */
export function parseRepeat(input: unknown, defaultTime?: string, defaultAt: number = Date.now()): Repeat | null {
  if (input && typeof input === "object") {
    try {
      return validateRepeat(input);
    } catch {
      return null;
    }
  }
  const raw = String(input ?? "").trim();
  if (!raw) return null;
  if (raw.startsWith("{")) {
    try {
      return validateRepeat(JSON.parse(raw));
    } catch {
      return null;
    }
  }
  const r = readRepeat(raw, defaultTime, defaultAt);
  return typeof r === "string" ? null : r;
}

/**
 * Why a plain-English repeat wasn't taken, in words the model can act on ("“25:30” isn't a time of day…"), or null
 * when it was taken or there's nothing more to say than the examples.
 */
export function repeatTrouble(input: unknown): string | null {
  if (typeof input !== "string" || !input.trim() || input.trim().startsWith("{")) return null;
  const r = readRepeat(input.trim());
  return typeof r === "string" && r ? r : null;
}

/** "every N …": a number, "other", a count word or an ordinal ("every second week" = every 2 weeks). */
const NUM = "(\\d+|other|two|three|four|five|six|second|third|fourth|2nd|3rd|4th)";
/** An exception, a window or an end ("every Friday through December"): none of these can be kept, so none is read. */
const WINDOW_WORDS = /\b(?:except|excluding|but not|apart from|other than|not on|unless|until|till|through|thru|skip(?:ping)?|between)\b|\bfor (?:a|an|one|two|three|four|five|six|\d+|the (?:next|rest of)(?: \w+)?) (?:days?|weeks?|fortnights?|months?|years?)\b/;
/** "Until further notice" / "until I cancel it": how every repeat works anyway, so not an end date. */
const FOREVER = /\b(?:until|till) (?:further notice|i (?:cancel|stop|say)\b.*|(?:it'?s |it is )?cancell?ed)/;

/**
 * parseRepeat's reading: a Repeat, or why not ("" when it simply isn't one). Review 1.19 #9: whatever it can't read
 * whole it refuses, rather than settling on the part it could ("every other hour" was every other week, "every
 * Monday through Thursday" Monday and Thursday, "every weekday at 25:30" 09:00, "every day except weekends"
 * weekends, "every hour on weekdays" all day every day, "every second Tuesday" every Tuesday).
 */
function readRepeat(raw: string, defaultTime?: string, defaultAt: number = Date.now()): Repeat | string {
  const t = raw.toLowerCase().replace(/\s+/g, " ").trim();
  // Intervals: before anything with day words ("every other hour" isn't fortnightly).
  const iv = new RegExp(String.raw`\bevery (\d+(?:\.\d+)?|${NUM.slice(1, -1)}|half(?: an?)?|an?) ?(hours?|hrs?|h|minutes?|mins?|m)\b`).exec(t);
  if (/^(?:every )?hour(?:ly)?$|^every hour\b|\bhourly\b/.test(t) || iv) {
    const n = !iv ? 1 : iv[1].startsWith("half") ? 0.5 : /^an?$/.test(iv[1]) ? 1 : countOf(iv[1]);
    const mins = Math.round(!iv || /^h/.test(iv[2]) ? n * 60 : n);
    if (!Number.isFinite(mins) || mins < MIN_INTERVAL || mins > MAX_INTERVAL)
      return `An interval repeat runs every ${MIN_INTERVAL} minutes at the most and every 24 hours at the least ("every 2 days at 9" for longer).`;
    // It runs round the clock: "every 2 hours on weekdays" or "between 9 and 5" became every 2 hours, all day, every day.
    if (new RegExp(String.raw`\b(?:${WD_WORD}s?|weekdays?|weekends?|work ?days?)\b|\bfrom\b.*\b(?:to|until|till)\b`).test(t) || WINDOW_WORDS.test(t.replace(FOREVER, " ")))
      return `"Every N minutes/hours" runs all day, every day: it can't be kept to some days or hours. Set a repeat for each time wanted instead ("every weekday at 9", "every weekday at 11", …).`;
    return { freq: "interval", everyMinutes: mins };
  }
  // Weekday ranges ("Monday through Thursday", "Fri-Mon", "Mon till Wed"), with the days between, also round the
  // weekend; taken out of the text first so their "till" isn't read as an end date.
  const rangeRe = new RegExp(String.raw`\b${WD_WORD}s?\s*(?:to|through|thru|till|until|[-\u2013])\s*${WD_WORD}s?\b`, "g");
  const ranged: number[] = [];
  for (const m of t.matchAll(rangeRe)) {
    const start = WD_AT[m[1].slice(0, 3)];
    const end = WD_AT[m[2].slice(0, 3)];
    for (let d = start; d !== end; d = (d + 1) % 7) ranged.push(d);
    ranged.push(end);
  }
  const rest = t.replace(rangeRe, " ").replace(FOREVER, " ");
  if (WINDOW_WORDS.test(rest))
    return `A repeat can't have exceptions, a window or an end date ("except", "until", "between", "for 2 weeks"): name the days it runs on instead ("every Mon, Tue and Thu at 9"), and cancel it when it should stop.`;
  // An iCalendar rule ("FREQ=WEEKLY;BYDAY=MO") was read as "weekly" on the default day.
  if (/\b(?:freq|byday|bymonthday|rrule)\b\s*[=:]/.test(t)) return `Write the repeat in plain English, not as an iCalendar rule.`;
  // Spoken times as written ones: "half past 8" and "seven thirty" were 09:00 (not read), "around 7" too. A date's day
  // is marked first, or "March 3 in the morning" would be read as 3 am.
  const tn = normalizeTimeWords(t.replace(new RegExp(String.raw`\b${MON_WORD} (\d{1,2})\b(?![:.]\d)`, "g"), "$1 $2th"));
  // Clock times. One repeat runs at one time; "at 9 and 5" or "9am and 5pm" kept only the first.
  const times = new Set<string>();
  for (const m of tn.matchAll(/(?:(\bat|\band|&)\s+)?\b(\d{1,2})(?:([:.])(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?(?=[^\w:.]|[.:]\D|[.:]?$)/g)) {
    const [, lead, h, sep, mm, ap] = m;
    if (!ap && sep !== ":" && !lead) continue; // "every 2 weeks", "14 March", "pay 12.50": not a time
    const c = parseClockIn(ap ? `${h}:${mm ?? "00"}${ap}` : `at ${h}${mm ? `:${mm}` : ""}`);
    if (!c) return `"${m[0].replace(/^(?:at|and|&)\s+/, "")}" isn't a time of day: say a time from 00:00 to 23:59, or 1 to 12 with am or pm.`;
    times.add(c);
  }
  if (times.size > 1) return `That has ${times.size} times (${[...times].join(", ")}), and a repeat runs at one time a day. Set one repeat for each time.`;
  let clock = parseClockIn(tn);
  if (!clock && /\bat\s+\d|\d+:\d+|\d\s*[ap]\.?m\b/.test(tn)) return "";
  // "every evening at 7" is 19:00, not 07:00 ("afternoon at 3" = 15:00, "night at 10" = 22:00; "night at 1" stays 01:00).
  if (clock && times.size === 1 && !/\d\s*[ap]\.?m\b/.test(tn)) {
    const [h, mm] = clock.split(":").map(Number);
    const night = /\b(?:nights?|tonight)\b/.test(t);
    if ((/\bafternoons?\b/.test(t) && h >= 1 && h <= 6) || (/\bevenings?\b/.test(t) && h >= 1 && h <= 11) || (night && h >= 6 && h <= 11))
      clock = `${h + 12}:${String(mm).padStart(2, "0")}`;
    else if (night && h === 12) clock = `00:${String(mm).padStart(2, "0")}`;
  }
  const time = clock ?? (defaultTime ? normClock(defaultTime) : null) ?? "09:00";
  const def = new Date(defaultAt);
  // "Every 0 days" was every day and "every 150 weeks" every 99: refused instead.
  let outside: number | null = null;
  const every = (n: number) => {
    if (!(Number.isInteger(n) && n >= 1 && n <= MAX_EVERY)) outside = n;
    return n > 1 ? { interval: n } : {};
  };
  const checked = (r: Repeat): Repeat | string => (outside !== null ? `"Every ${outside}" can only be 1 to ${MAX_EVERY}.` : r);

  // Monthly on a weekday: "last Friday of the month", "first Monday of every month", "monthly on the 2nd Tuesday".
  const nthWd = new RegExp(`\\b(first|1st|second|2nd|third|3rd|fourth|4th|last|final) ${WD_WORD}\\b`).exec(t);
  // "Every second Tuesday": every other one, or the 2nd of the month? Read as every Tuesday before.
  const ordWd = new RegExp(String.raw`\bevery (second|third|fourth|2nd|3rd|4th) ${WD_WORD}s?\b`).exec(t);
  // With no month named, "every first Monday" / "the last Friday" can only be of the month (it was every Monday).
  if (nthWd && (MONTH_WORD.test(t) || !ordWd)) {
    const n = new RegExp(String.raw`\bevery ${NUM} months?\b`).exec(t);
    return checked({ freq: "monthly", nth: ORD[nthWd[1]], days: [WD_AT[nthWd[2].slice(0, 3)]], time, ...every(countOf(n?.[1])) });
  }
  if (ordWd) {
    const wd = ordWd[0].split(" ")[2].replace(/^./, (c) => c.toUpperCase());
    return `"Every ${ordWd[1]} ${wd}" could mean every ${countOf(ordWd[1])} weeks or the ${ordWd[1]} ${wd} of each month: say "every ${countOf(ordWd[1]) === 2 ? "other" : countOf(ordWd[1])} ${countOf(ordWd[1]) === 2 ? wd : `weeks on ${wd}`}" or "the ${ordWd[1]} ${wd} of every month".`;
  }
  // Yearly: "every year on 14 March", "every March 14th", "yearly", "annually", "on my birthday every year".
  const yearly = /\b(every year|each year|yearly|annually|annual|every \d+(?:st|nd|rd|th)? (?:of )?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)|every (?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]* \d)/.test(t);
  if (yearly) {
    const dm = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)? (?:of )?${MON_WORD}\\b`).exec(t);
    const md = new RegExp(`\\b${MON_WORD} (\\d{1,2})(?:st|nd|rd|th)?\\b`).exec(t);
    const month = dm ? MONTHS.indexOf(dm[2].slice(0, 3)) + 1 : md ? MONTHS.indexOf(md[1].slice(0, 3)) + 1 : def.getMonth() + 1;
    const day = dm ? Number(dm[1]) : md ? Number(md[2]) : def.getDate();
    if (day < 1 || day > daysIn(2028, month)) return `${MON_SHORT[month - 1]} has no day ${day}.`;
    return { freq: "yearly", month, monthDay: day, time };
  }
  // Monthly on a date: "on the 1st of every month", "monthly on the 15th", "the last day of the month", "every 3 months".
  const monthly = MONTH_WORD.test(t) || /\bon the (\d{1,2})(st|nd|rd|th)\b/.test(t);
  if (monthly) {
    const n = new RegExp(String.raw`\bevery ${NUM} months?\b`).exec(t);
    // "the 1st and 15th of every month" was the 1st only.
    const dates = new Set([...rest.matchAll(/\b(\d{1,2})(?:st|nd|rd|th)\b/g)].map((m) => m[1]));
    if (n && /^(?:2nd|3rd|4th)$/.test(n[1])) dates.delete(n[1].slice(0, 1));
    if (dates.size > 1) return "A monthly repeat runs on one day of the month: set one repeat for each day.";
    let day: number;
    if (/\b(last|final) day\b|\bend of (the |every |each )?month\b/.test(t)) day = -1;
    else {
      const d = /\b(\d{1,2})(?:st|nd|rd|th)\b(?! months?\b)/.exec(t) ?? /\bthe (\d{1,2})\b(?!:)/.exec(t);
      day = d ? Number(d[1]) : def.getDate();
    }
    if (day !== -1 && (day < 1 || day > 31)) return `A month has no day ${day}.`;
    return checked({ freq: "monthly", monthDay: day, time, ...every(countOf(n?.[1])) });
  }
  // Every N days / weeks: "every 3 days", "every other day", "every second day", "every 2 weeks", "every other
  // Friday", "fortnightly".
  const nDays = new RegExp(String.raw`\bevery ${NUM} days?\b`).exec(t);
  if (nDays) {
    return checked({ freq: "daily", time, ...every(countOf(nDays[1])) });
  }
  const nWeeks = new RegExp(String.raw`\bevery ${NUM} weeks?\b|\b(fortnightly|bi-?weekly)\b`).exec(t) ?? new RegExp(String.raw`\bevery other (?=${WD_WORD}s?\b)`).exec(t);
  if (!nWeeks && /\bevery other\b/.test(t)) return `"Every other" works with hours, days, weeks, months and named days ("every other Friday").`;
  // The days: named ones, ranges, "weekdays" (Mon–Fri) and "weekends" together ("weekdays and Saturday" was weekdays).
  const days = new Set([...DAY_NAMES.filter(([re]) => re.test(t)).map(([, d]) => d), ...ranged]);
  if (/\b(weekdays?|work ?days?|week ?days?)\b/.test(rest)) for (const d of [1, 2, 3, 4, 5]) days.add(d);
  if (/\bweekends?\b/.test(rest)) for (const d of [0, 6]) days.add(d);
  const sorted = [...days].sort((a, b) => a - b);
  if (nWeeks) {
    const n = nWeeks[2] || nWeeks[0].startsWith("every other ") ? 2 : countOf(nWeeks[1]);
    return checked({ freq: "weekly", days: sorted.length ? sorted : [def.getDay()], time, ...every(n) });
  }
  if (sorted.join() === "1,2,3,4,5") return { freq: "weekdays", time };
  if (sorted.length === 7) return { freq: "daily", time };
  if (sorted.length) return { freq: "weekly", days: sorted, time };
  if (/\b(daily|every ?day|each day|every (morning|evening|afternoon|night)|nightly)\b/.test(t)) return { freq: "daily", time };
  if (/\b(weekly|every week|each week)\b/.test(t)) return { freq: "weekly", days: [def.getDay()], time };
  return "";
}

const DAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MON_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const ORD_NAME: Record<number, string> = { 1: "1st", 2: "2nd", 3: "3rd", 4: "4th", [-1]: "last" };

function ordinal(d: number): string {
  const s = d % 100 >= 11 && d % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][d % 10] ?? "th");
  return `${d}${s}`;
}

/** "every weekday at 08:00", "every Mon, Thu at 18:00", "every 2 weeks on Fri at 09:00",
 *  "on the 1st of every month at 09:00", "every year on 14 Mar at 09:00", "every 2 hours". */
export function describeRepeat(r: Repeat): string {
  if (r.freq === "interval") {
    const m = r.everyMinutes ?? 60;
    return m % 60 === 0 ? `every ${m === 60 ? "hour" : `${m / 60} hours`}` : `every ${m} minutes`;
  }
  const n = r.interval ?? 1;
  if (r.freq === "daily") return n > 1 ? `every ${n} days at ${r.time}` : `every day at ${r.time}`;
  if (r.freq === "weekdays") return `every weekday at ${r.time}`;
  if (r.freq === "monthly") {
    const months = n > 1 ? `every ${n} months` : "every month";
    const day = r.nth ? `${ORD_NAME[r.nth] ?? ordinal(r.nth)} ${DAY_SHORT[r.days?.[0] ?? 1]}` : r.monthDay === -1 ? "last day" : ordinal(r.monthDay ?? 1);
    return `on the ${day} of ${months} at ${r.time}`;
  }
  if (r.freq === "yearly") return `every year on ${r.monthDay === -1 ? "the last day of" : r.monthDay} ${MON_SHORT[(r.month ?? 1) - 1]} at ${r.time}`;
  const days = r.days ?? [];
  if (n > 1) return `every ${n} weeks on ${days.map((d) => DAY_SHORT[d]).join(", ")} at ${r.time}`;
  if (days.length === 2 && days[0] === 0 && days[1] === 6) return `every weekend day at ${r.time}`;
  return `every ${days.map((d) => DAY_SHORT[d]).join(", ")} at ${r.time}`;
}
