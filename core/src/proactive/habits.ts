/**
 * Habits: patterns learned from use, never from being told twice.
 *  - When the day usually starts: the first time the PC is used each morning (presence.active), median of the last
 *    3 weeks, weekdays and weekends apart. Morning nudges go out half an hour after it (deadlines.ts).
 *  - Requests repeated at similar times ("every weekday ~8 you ask for the weather"): one of a few read-only kinds
 *    of request, seen on 5+ weekdays (or 3+ weekend days) within ±45 min over 2+ weeks. Argus offers ONCE, in that
 *    chat right after such a request, to make it a routine; a routine is only made if the user says yes (the model
 *    then calls set_routine). Never silently.
 * Preferences stated once are saved by the memory extraction pass (deduplicated there).
 * One table of its own; pattern math is pure.
 */
import type { Db } from "../db.ts";
import { truncate } from "../util/misc.ts";

/** Read-only requests worth making a routine of: tool → what it's called. */
export const HABIT_KINDS: Record<string, string> = {
  weather: "the weather",
  news: "the news",
  calendar: "your calendar",
  system_status: "how the PC is doing",
  t3_list_threads: "your coding threads",
  t3_thread_status: "your coding threads",
  commitments: "your commitments",
  goals: "your goals",
  briefing: "your briefing",
  email: "your email",
  stock_analysis: "your stocks",
  phone_battery: "the phone's battery",
};

/** Tools that also change things (commitments add/done, goals log, email send): only a question counts as a habit. */
const ASK_ONLY = new Set(["commitments", "goals", "email"]);
const QUESTION = /\b(what'?s|whats|what|which|any|anything|how|list|show|tell me|check|do i have|status|new|unread)\b/i;
const CHANGE = /\b(add|drop|remove|delete|done|finished|completed|log|logged|send|reply|archive|mark|forward|draft)\b/i;

/** Words that make a calendar call a question (not adding an event). */
const CALENDAR_QUESTION = /\b(what'?s|whats|what is|anything|do i have|am i|agenda|schedule|plans?|on (?:my|the) calendar|today|tomorrow)\b/i;

export interface UsageEntry {
  at: number;
  kind: "day" | "ask";
  key: string;
  text?: string;
}

export interface Pattern {
  key: string;
  /** What it's called ("the weather"). */
  what: string;
  days: "weekday" | "weekend" | "daily";
  /** Minutes after midnight, rounded to 15. */
  minutes: number;
  count: number;
  /** The user's own words the last time (the routine's prompt). */
  prompt: string;
}

const DAY = 86400_000;
const LOOKBACK_MS = 28 * DAY;
const WINDOW_MIN = 45;

const minutesOf = (t: number) => {
  const d = new Date(t);
  return d.getHours() * 60 + d.getMinutes();
};
const isWeekend = (t: number) => {
  const g = new Date(t).getDay();
  return g === 0 || g === 6;
};
const dayKey = (t: number) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
};

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** The earliest entry of each day (minutes after midnight), for the days matching `weekend`. */
function firstPerDay(entries: UsageEntry[], weekend: boolean): { day: string; at: number; min: number }[] {
  const by = new Map<string, UsageEntry>();
  for (const e of entries) {
    if (isWeekend(e.at) !== weekend) continue;
    const k = dayKey(e.at);
    const cur = by.get(k);
    if (!cur || e.at < cur.at) by.set(k, e);
  }
  return [...by.entries()].map(([day, e]) => ({ day, at: e.at, min: minutesOf(e.at) }));
}

/** When the day usually starts (minutes after midnight), from the day-start entries; null under 3 days known. */
export function usualStart(entries: UsageEntry[], weekend: boolean, now: number): number | null {
  const days = firstPerDay(
    entries.filter((e) => e.kind === "day" && now - e.at < 21 * DAY),
    weekend,
  );
  if (days.length < 3) return null;
  return Math.round(median(days.map((d) => d.min)));
}

/** Repeated requests at similar times (see the file comment). */
export function findPatterns(entries: UsageEntry[], now: number): Pattern[] {
  const out: Pattern[] = [];
  const keys = new Set(entries.filter((e) => e.kind === "ask").map((e) => e.key));
  for (const key of keys) {
    const mine = entries.filter((e) => e.kind === "ask" && e.key === key && now - e.at < LOOKBACK_MS);
    const found: Pattern[] = [];
    for (const weekend of [false, true]) {
      const days = firstPerDay(mine, weekend);
      if (days.length < (weekend ? 3 : 5)) continue;
      const m = median(days.map((d) => d.min));
      const near = days.filter((d) => Math.abs(d.min - m) <= WINDOW_MIN);
      if (near.length < (weekend ? 3 : 5)) continue;
      const span = Math.max(...near.map((d) => d.at)) - Math.min(...near.map((d) => d.at));
      if (span < (weekend ? 13 : 10) * DAY) continue;
      const last = mine.filter((e) => e.text).sort((a, b) => b.at - a.at)[0];
      found.push({ key, what: HABIT_KINDS[key] ?? key, days: weekend ? "weekend" : "weekday", minutes: Math.round(median(near.map((d) => d.min)) / 15) * 15, count: near.length, prompt: truncate(last?.text ?? `Tell me ${HABIT_KINDS[key] ?? key}`, 160) });
    }
    if (found.length === 2 && Math.abs(found[0].minutes - found[1].minutes) <= 30) out.push({ ...found[0], days: "daily", count: found[0].count + found[1].count });
    else out.push(...found);
  }
  return out.sort((a, b) => b.count - a.count);
}

export const hhmm = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/** "every weekday at 08:00". */
export function patternRepeat(p: Pattern): string {
  return `${p.days === "weekday" ? "every weekday" : p.days === "weekend" ? "every Saturday and Sunday" : "every day"} at ${hhmm(p.minutes)}`;
}

/** The kind of request a finished turn was, from the tools it used (null = not one worth learning). */
export function askKind(tools: string[], userText: string): string | null {
  for (const t of tools) {
    const name = t.replace(/^mcp__[^_]+__/, "");
    if (!(name in HABIT_KINDS)) continue;
    if (name === "calendar" && !CALENDAR_QUESTION.test(userText)) continue;
    if (ASK_ONLY.has(name) && (!QUESTION.test(userText) || CHANGE.test(userText))) continue;
    return name.startsWith("t3_") ? "t3_list_threads" : name;
  }
  return null;
}

export class HabitLog {
  constructor(
    private readonly db: Db,
    private readonly clock: () => number = Date.now,
  ) {
    db.run("CREATE TABLE IF NOT EXISTS usage_log (at INTEGER NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, text TEXT)");
    db.run("CREATE INDEX IF NOT EXISTS usage_log_at ON usage_log(at)");
  }

  private entries(): UsageEntry[] {
    return this.db.all<{ at: number; kind: string; key: string; text: string | null }>("SELECT * FROM usage_log WHERE at > ? ORDER BY at ASC", this.clock() - LOOKBACK_MS).map((r) => ({
      at: Number(r.at),
      kind: r.kind === "day" ? "day" : "ask",
      key: r.key,
      ...(r.text ? { text: r.text } : {}),
    }));
  }

  /** The first use of the PC today (from 04:00): the day's start. Later ones the same day are ignored. */
  dayStarted(at = this.clock()): boolean {
    const d = new Date(at);
    if (d.getHours() < 4) return false;
    const start = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 4).getTime();
    if (this.db.get("SELECT 1 FROM usage_log WHERE kind = 'day' AND at >= ? AND at < ?", start, start + DAY - 4 * 3600_000)) return false;
    this.db.run("INSERT INTO usage_log(at, kind, key) VALUES(?, 'day', 'start')", at);
    return true;
  }

  /** A finished user turn of a learnable kind. */
  asked(key: string, text: string, at = this.clock()): void {
    this.db.run("INSERT INTO usage_log(at, kind, key, text) VALUES(?, 'ask', ?, ?)", at, key, truncate(text.replace(/\s+/g, " ").trim(), 200));
    this.db.run("DELETE FROM usage_log WHERE at < ?", at - 2 * LOOKBACK_MS);
  }

  /** The usual start of the day (minutes after midnight) for the day containing `dayMs`, or null. */
  usualStart(dayMs: number): number | null {
    return usualStart(this.entries(), isWeekend(dayMs), this.clock());
  }

  patterns(): Pattern[] {
    return findPatterns(this.entries(), this.clock());
  }

  /** Has this pattern been offered already (ever)? */
  offered(p: Pick<Pattern, "key" | "days">): boolean {
    return this.offeredKeys().includes(`${p.key}|${p.days}`);
  }

  markOffered(p: Pick<Pattern, "key" | "days">): void {
    const all = this.offeredKeys();
    all.push(`${p.key}|${p.days}`);
    this.db.setMeta("habits.offered", JSON.stringify(all.slice(-100)));
  }

  private offeredKeys(): string[] {
    try {
      const v = JSON.parse(this.db.getMeta("habits.offered") ?? "[]") as unknown;
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
    } catch {
      return [];
    }
  }
}
