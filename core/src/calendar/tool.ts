/**
 * The one model-facing calendar tool. Times come in as the user's words ("next Tuesday at 3", "every other Friday")
 * and are resolved here (when.ts), never trusted to the model; results always state the resolved date so a wrong
 * reading shows. Linked calendars are read-only: changing one of their events is refused plainly, with the offer
 * of an Argus copy.
 */
import type { CalendarEvent, CalendarRepeat, TimelineVisual } from "@jarvis/protocol";
import { defineTool, ToolError, type ToolDef, type ToolResult } from "../tools/types.ts";
import type { CalendarService } from "./feeds.ts";
import { describeSlots, eventBrief, freeSlots } from "./plan.ts";
import { describeCalRepeat } from "./rules.ts";
import { CalendarError, type EventChanges, type EventDef, type Instance, type Scope } from "./store.ts";
import { hasWhen, PART_SPAN, parseWhen, today, unreadWhen, type WhenParts } from "./when.ts";
import { addDays, daysBetween, fmtDay, fmtHm, toEpoch, wallOf, type Wall, type Ymd } from "./zone.ts";

const ACTIONS = ["find", "add", "update", "delete", "free"] as const;
type Action = (typeof ACTIONS)[number];
const DEFAULT_ALERT = 15;
const SEARCH_DAYS = 120;
const DAY = 86400_000;

interface Args {
  action: Action;
  query?: string;
  title?: string;
  when?: string;
  duration?: string;
  repeat?: string;
  location?: string;
  notes?: string;
  alert?: number;
  scope?: Scope;
}

const words = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 1 && !STOP.has(w));
const STOP = new Set(["my", "the", "a", "an", "on", "at", "in", "with", "event", "events", "appointment", "appt", "meeting", "calendar", "one", "it", "that", "this", "s", "to", "and", "for", "of"]);
const sing = (w: string) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);

const TIME_WORDS = /^(the|this|next|coming|weekend|morning|afternoon|evening|night|tonight|anything|everything|something|any|all|events?|plans?|schedule|scheduled|calendar|stuff|on|for|my|i|me|free|busy|time|happening|planned|booked|is|there|what|whats|do|have)$/;
/** Only time words and filler ("weekend", "anything on thursday afternoon"). */
const onlyTimeWords = (q: string) => q.toLowerCase().replace(/[^a-z\s]/g, "").split(/\s+/).filter(Boolean).every((w) => TIME_WORDS.test(w));
/** find: a bare "weekend" means this weekend (only here: elsewhere it may be part of a name, "Weekend away"). */
const findWhen = (t: string) => t.replace(/\b(?:(the)\s+)?weekend\b/gi, (m, the, i: number, s: string) => (/\b(this|next|coming|every|each)\s+$/i.test(s.slice(0, i)) ? m : "this weekend"));

/** Events whose title/location contain every word of `q` (singular/plural folded). */
export function matchEvents(events: CalendarEvent[], q: string): CalendarEvent[] {
  const qw = words(q).map(sing);
  if (!qw.length) return events;
  return events.filter((e) => {
    const hay = words(`${e.title} ${e.location ?? ""} ${e.notes ?? ""}`).map(sing);
    return qw.every((w) => hay.some((h) => h === w || (w.length >= 4 && h.startsWith(w))));
  });
}

/** Parse a repeat phrase on its own ("weekly", "every other Friday", "none"); null = stop repeating. */
export function repeatFrom(text: string | undefined, now: number, zone: string): CalendarRepeat | null | undefined {
  const t = text?.trim();
  if (!t) return undefined;
  if (/^(none|no|never|stop|off|doesn'?t repeat|not repeating|once|one-?off|no repeat)$/i.test(t)) return null;
  const p = parseWhen(/^(every|each|daily|weekly|monthly|yearly|annually|weekdays|weekends|bi-?weekly|fortnightly|nightly)\b/i.test(t) ? t : `every ${t}`, now, zone);
  if (!p.repeat) throw new ToolError(`Couldn't read the repeat "${t}". Try "weekly", "every other Friday", "first Monday of the month" or "none".`);
  return p.repeat;
}

/** "Tue 24 Nov 15:00–16:00", "Sat 28 Nov (all day)". */
function span(start: number, end: number, allDay: boolean, zone: string, year: number): string {
  const s = wallOf(start, zone);
  if (allDay) {
    const last = wallOf(end - 1, zone);
    const days = daysBetween(s, wallOf(end, zone));
    return days > 1 ? `${fmtDay(s, year)} – ${fmtDay(last, year)} (all day)` : `${fmtDay(s, year)} (all day)`;
  }
  const e = wallOf(end, zone);
  const sameDay = s.y === e.y && s.m === e.m && s.d === e.d;
  return `${fmtDay(s, year)} ${fmtHm(s)}–${sameDay ? "" : `${fmtDay(e, year)} `}${fmtHm(e)}`;
}

/** An entry Argus set to go off (a reminder, timer, phone alarm …): "Tue 24 Nov 07:00 — Phone alarm: Gym (went off) [S21 FE, id pa_1]". */
function describeAlarm(e: CalendarEvent, zone: string, year: number): string {
  const a = e.alarm!;
  const s = wallOf(e.start, zone);
  const state = a.state === "fired" ? (a.kind === "phone-alarm" || a.kind === "phone-timer" ? " (rang)" : " (went off)") : a.state === "paused" ? " (paused)" : "";
  const extra = [a.trigger, a.repeat ? `repeats ${a.repeat}` : "", a.device].filter(Boolean).join(", ");
  return `${fmtDay(s, year)} ${fmtHm(s)} — ${e.title}${state} [${extra ? `${extra}, ` : ""}id ${a.id}]`;
}

function describe(e: CalendarEvent, zone: string, year: number, now: number): string {
  if (e.alarm) return describeAlarm(e, zone, year);
  const when = e.due ? `${fmtDay(wallOf(e.start, zone), year)} ${fmtHm(wallOf(e.start, zone))}` : span(e.start, e.end ?? e.start, !!e.allDay, zone, year);
  const bits = [`${when} — ${e.due ? "DUE " : ""}${e.title}`];
  if (e.location) bits.push(`@ ${e.location}`);
  if (e.repeat) bits.push(`(${describeCalRepeat(e.repeat, wallOf(e.start, e.tz ?? zone))})`);
  if (!e.allDay && (e.end ?? e.start) < now) bits.push("(earlier)");
  bits.push(`[${e.calendarName ?? (e.source === "jarvis" ? "Argus" : "calendar")}]`);
  return bits.join(" ");
}

function visualOf(events: CalendarEvent[], title: string, zone: string, year: number): TimelineVisual {
  return {
    kind: "timeline",
    title,
    items: events.slice(0, 20).map((e) => {
      const s = wallOf(e.start, zone);
      const date = e.allDay ? `${fmtDay(s, year)} · all day` : `${fmtDay(s, year)} · ${fmtHm(s)}`;
      const detail = [e.location, e.source === "feed" ? e.calendarName : undefined].filter(Boolean).join(" · ");
      return { date, title: e.due ? `Due: ${e.title}` : e.title, ...(detail ? { detail } : {}) };
    }),
  };
}

/** The span a `when` names for find/free: a range, a day (or day part), else `fallbackDays` from today. */
function rangeOf(p: WhenParts, now: number, zone: string, fallbackDays: number): { from: number; to: number; label: string; part?: [Wall, Wall] } {
  const t = today(now, zone);
  const year = t.y;
  if (p.range) {
    const from = toEpoch(p.range.from, zone);
    return { from, to: toEpoch(addDays(p.range.from, p.range.days), zone), label: p.range.days === 1 ? fmtDay(p.range.from, year) : `${fmtDay(p.range.from, year)} – ${fmtDay(addDays(p.range.from, p.range.days - 1), year)}` };
  }
  if (p.date) {
    const last = p.endDate && daysBetween(p.date, p.endDate) > 0 ? p.endDate : p.date;
    const r = { from: toEpoch(p.date, zone), to: toEpoch(addDays(last, 1), zone), label: last === p.date ? fmtDay(p.date, year) : `${fmtDay(p.date, year)} – ${fmtDay(last, year)}` };
    if (p.part && !p.endDate) {
      const [a, b] = PART_SPAN[p.part];
      return { ...r, from: toEpoch({ ...p.date, ...a }, zone), to: toEpoch({ ...p.date, ...b }, zone), label: `${fmtDay(p.date, year)} ${p.part}`, part: [{ ...p.date, ...a }, { ...p.date, ...b }] };
    }
    return r;
  }
  if (p.part) {
    const [a, b] = PART_SPAN[p.part];
    return { from: toEpoch({ ...t, ...a }, zone), to: toEpoch({ ...t, ...b }, zone), label: `this ${p.part}` };
  }
  return { from: toEpoch(t, zone), to: toEpoch(addDays(t, fallbackDays), zone), label: `the next ${fallbackDays} days` };
}

/** Minutes from a duration phrase ("1h", "90 min", "an hour and a half"). */
function durationOf(text: string | undefined, now: number, zone: string): number | undefined {
  const t = text?.trim();
  if (!t) return undefined;
  if (/^\d+$/.test(t)) return Number(t);
  const p = parseWhen(/^(for|\d|an?\b|half)/i.test(t) ? t : `for ${t}`, now, zone);
  if (!p.durationMin) throw new ToolError(`Couldn't read the length "${t}". Try "1h" or "30 min".`);
  return p.durationMin;
}

/** A new event's times from its `when` (and duration). Throws a ToolError asking for what's missing. */
export function timesForNew(p: WhenParts, durationMin: number | undefined, now: number, zone: string): { start: Wall; end: Wall; allDay: boolean } {
  const t = today(now, zone);
  if (p.allDay || (p.date && !p.time && p.endDate)) {
    const d = p.date ?? t;
    const last = p.endDate && daysBetween(d, p.endDate) >= 0 ? p.endDate : durationMin && durationMin >= 1440 ? addDays(d, Math.ceil(durationMin / 1440) - 1) : d;
    return { start: { ...d, hh: 0, mm: 0 }, end: { ...addDays(last, 1), hh: 0, mm: 0 }, allDay: true };
  }
  if (!p.time) {
    if (p.date) throw new ToolError(`What time on ${fmtDay(p.date, t.y)}? (Or say all day.)`);
    throw new ToolError("Say when: a day and a time.");
  }
  // "next week at 3", "this weekend at 10": a span, not a day. One day is that day; more is a question, never today.
  if (!p.date && p.range) {
    if (p.range.days !== 1) throw new ToolError(`Which day? That's a span of ${p.range.days} days: ask the user which one, then pass the day.`);
  }
  let date: Ymd = p.date ?? p.range?.from ?? t;
  if (!p.date && !p.range && toEpoch({ ...date, ...p.time }, zone) <= now) date = addDays(date, 1);
  const start: Wall = { ...date, ...p.time };
  let end: Wall;
  if (p.endTime) {
    const endDate = p.endDate ?? (p.endTime.hh * 60 + p.endTime.mm <= p.time.hh * 60 + p.time.mm ? addDays(date, 1) : date);
    end = { ...endDate, ...p.endTime };
  } else end = wallOf(toEpoch(start, zone) + (durationMin ?? p.durationMin ?? 60) * 60_000, zone);
  return { start, end, allDay: false };
}

/** New times for an existing instance: a date alone keeps the time, a time alone keeps the date, length kept. */
export function timesForMove(p: WhenParts, durationMin: number | undefined, cur: { start: number; end: number; allDay: boolean }, zone: string, now: number): { start?: Wall; end?: Wall; allDay?: boolean } {
  const s = wallOf(cur.start, zone);
  const lenMin = Math.round((cur.end - cur.start) / 60_000);
  if (p.allDay) {
    const d = p.date ?? s;
    return { start: { ...d, hh: 0, mm: 0 }, end: { ...addDays(p.endDate ?? d, 1), hh: 0, mm: 0 }, allDay: true };
  }
  const relDays = p.range ? daysBetween(today(now, zone), p.range.from) : 0;
  const date: Ymd = p.date ?? (p.range && relDays >= 0 ? p.range.from : s);
  if (!p.time && !p.date && !p.range && !durationMin && !p.durationMin && !p.endTime) return {};
  if (cur.allDay && !p.time) {
    const days = Math.max(1, Math.round(lenMin / 1440));
    return { start: { ...date, hh: 0, mm: 0 }, end: { ...addDays(date, days), hh: 0, mm: 0 } };
  }
  const time = p.time ?? (cur.allDay ? { hh: 9, mm: 0 } : { hh: s.hh, mm: s.mm });
  const start: Wall = { ...date, ...time };
  let end: Wall;
  if (p.endTime) end = { ...(p.endTime.hh * 60 + p.endTime.mm <= time.hh * 60 + time.mm ? addDays(date, 1) : date), ...p.endTime };
  else end = wallOf(toEpoch(start, zone) + (durationMin ?? p.durationMin ?? (cur.allDay ? 60 : lenMin)) * 60_000, zone);
  return { start, end, ...(cur.allDay ? { allDay: false } : {}) };
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const alertText = (a: number[]) => (a.length ? `alert ${a.map((m) => (m === 0 ? "at the start" : m % 60 === 0 && m >= 60 ? `${m / 60} h before` : `${m} min before`)).join(", ")}` : "no alert");

/** People's dates (people/dates.ts): an all-day "Alex's birthday" becomes (or moves) the person's yearly date. */
export interface PeopleHook {
  addDate(title: string, day: Ymd): ToolResult | null;
}

export function calendarTool(svc: CalendarService, people?: PeopleHook): ToolDef {
  return defineTool<Args & Record<string, unknown>>({
    name: "calendar",
    description: "User's calendar: Argus's own events plus read-only linked calendars. Give times in plain words ('next Tue 3-4pm', 'every other Fri'). update/delete: query names the event (+ its day).",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...ACTIONS] },
        query: { type: "string", description: "Event to find/change" },
        title: { type: "string" },
        when: { type: "string", description: "Day/time/range; update: new time" },
        duration: { type: "string", description: "e.g. 1h" },
        repeat: { type: "string", description: "e.g. weekly; none stops" },
        location: { type: "string" },
        alert: { type: "integer", description: "Minutes before" },
        scope: { type: "string", enum: ["one", "following", "all"] },
      },
      required: ["action"],
    },
    risk: "safe",
    timeoutMs: 30_000,
    label: (a) => {
      const what = a.title?.trim() || a.query?.trim() || "";
      switch (a.action) {
        case "add":
          return what ? `Adding ${what} to your calendar` : "Adding to your calendar";
        case "update":
          return what ? `Changing ${what}` : "Changing an event";
        case "delete":
          return what ? `Deleting ${what}` : "Deleting an event";
        case "free":
          return "Finding free time";
        default:
          return "Checking your calendar";
      }
    },
    async run(a): Promise<ToolResult> {
      const zone = svc.zone();
      const now = svc.clock();
      const year = today(now, zone).y;
      const action: Action = ACTIONS.includes(a.action) ? a.action : "find";
      const fail = (m: string): never => {
        throw new ToolError(m);
      };
      const guard = <T>(f: () => T): T => {
        try {
          return f();
        } catch (e) {
          if (e instanceof CalendarError) fail(e.message);
          throw e;
        }
      };

      if (action === "find") {
        let p = a.when ? parseWhen(findWhen(a.when), now, zone) : parseWhen(a.query ?? "", now, zone, { datesOnly: true });
        let q = (a.query ? parseWhen(a.query, now, zone, { datesOnly: true }).rest : "").trim();
        // What's left is only time words or filler ("weekend", "afternoon", "anything"): that's the window, not a name.
        if (q && onlyTimeWords(q)) {
          const w = parseWhen(findWhen(a.when ? q : (a.query ?? "")), now, zone);
          p = a.when ? { ...p, part: p.part ?? w.part, range: p.range ?? (p.date ? undefined : w.range) } : w;
          q = "";
        }
        const r = rangeOf(p, now, zone, q && !hasWhen(p) ? SEARCH_DAYS : 7);
        let ev = await svc.events(r.from, r.to, { alarms: true });
        if (q) ev = matchEvents(ev, q);
        const broken = svc.feeds().filter((f) => !f.ok).map((f) => `${f.name}: ${f.lastError ?? "not loaded"}`);
        const note = broken.length ? `\n(Couldn't update: ${broken.join("; ")})` : "";
        // One day (or part of one) without a name filter: also say when it's free ("am I free Thursday afternoon?").
        let free = "";
        if (!q && r.to - r.from <= DAY + 3_600_000 && r.to > now) {
          const dayStart = r.part ? { hh: r.part[0].hh, mm: r.part[0].mm } : { hh: 9, mm: 0 };
          const dayEnd = r.part ? { hh: r.part[1].hh, mm: r.part[1].mm } : { hh: 18, mm: 0 };
          const around = await svc.events(r.from - DAY, r.to + DAY);
          const slots = freeSlots(around, r.from, r.to, zone, { minutes: 30, dayStart, dayEnd, notBefore: now });
          free = slots.length ? `\nFree (${fmtHm(dayStart)}–${fmtHm(dayEnd)}): ${describeSlots(slots, zone, year).replace(/\n/g, "; ")}` : `\nNo free half hour between ${fmtHm(dayStart)} and ${fmtHm(dayEnd)}.`;
        }
        if (!ev.length) return { text: `Nothing on the calendar ${r.label === `the next ${SEARCH_DAYS} days` || r.label.startsWith("the next") ? `in ${r.label}` : `for ${r.label}`}${q ? ` matching "${q}"` : ""}.${free}${note}`, noActivity: true };
        const shown = ev.slice(0, 60);
        const more = ev.length > shown.length ? `\n…and ${ev.length - shown.length} more` : "";
        return {
          text: `${r.label}:\n${shown.map((e) => describe(e, zone, year, now)).join("\n")}${more}${free}${note}`,
          visual: visualOf(shown, q ? `"${q}"` : r.label.charAt(0).toUpperCase() + r.label.slice(1), zone, year),
          noActivity: true,
        };
      }

      if (action === "free") {
        // Models often put the day in query ("Thursday afternoon"): it's the window either way.
        const p = parseWhen(findWhen(a.when || a.query || ""), now, zone);
        const r = rangeOf(p, now, zone, 3);
        const minutes = durationOf(a.duration, now, zone) ?? p.durationMin ?? 30;
        const ev = await svc.events(r.from - DAY, r.to + DAY);
        const dayStart = r.part ? { hh: r.part[0].hh, mm: r.part[0].mm } : { hh: 9, mm: 0 };
        const dayEnd = r.part ? { hh: r.part[1].hh, mm: r.part[1].mm } : { hh: 18, mm: 0 };
        const slots = freeSlots(ev, r.from, r.to, zone, { minutes, dayStart, dayEnd, notBefore: now });
        if (!slots.length) return { text: `No free ${plural(minutes, "minute")} in ${r.label} (between ${fmtHm(dayStart)} and ${fmtHm(dayEnd)}).`, noActivity: true };
        return { text: `Free for ${minutes >= 60 && minutes % 60 === 0 ? plural(minutes / 60, "hour") : plural(minutes, "minute")}+ in ${r.label} (${fmtHm(dayStart)}–${fmtHm(dayEnd)}):\n${describeSlots(slots, zone, year)}`, noActivity: true };
      }

      if (action === "add") {
        const title = (a.title?.trim() || (a.query ? parseWhen(a.query, now, zone).rest : "")).trim();
        if (!title) fail("What's the event called?");
        const p = parseWhen(a.when ?? "", now, zone);
        // Never book on a guess: a leftover that looks like a time or date means part of `when` wasn't read.
        const unread = unreadWhen(p.rest);
        if (unread) fail(`Couldn't read all of "${a.when}" ("${unread}" was left over). Ask the user for the day and time in other words (e.g. "Friday at 7pm"), or pass when as "YYYY-MM-DD HH:MM".`);
        // "Alex's birthday" on a day (no time): the person's yearly date, added once.
        if (people && p.date && !p.time && !p.endDate && (!p.repeat || p.repeat.freq === "yearly") && (!a.repeat || /year|annual/i.test(a.repeat))) {
          const r = people.addDate(title, p.date);
          if (r) return r;
        }
        const dur = durationOf(a.duration, now, zone);
        const times = timesForNew(p, dur, now, zone);
        let repeat = repeatFrom(a.repeat, now, zone);
        if (repeat === undefined) repeat = p.repeat ?? null;
        const alerts = a.alert !== undefined && a.alert !== null ? (Number(a.alert) < 0 ? [] : [Math.round(Number(a.alert))]) : times.allDay ? [] : [DEFAULT_ALERT];
        const def: EventDef = { title, start: times.start, end: times.end, allDay: times.allDay, tz: zone, alerts, ...(a.location?.trim() ? { location: a.location.trim() } : {}), ...(a.notes?.trim() ? { notes: a.notes.trim() } : {}), ...(repeat ? { repeat } : {}) };
        const r = guard(() => svc.jarvis.create(def));
        const i = r.instance;
        const conflicts = await svc.conflictsFor(i.eventId);
        return { ...addedText(i, conflicts, zone, year), undo: r.undo };
      }

      // update / delete: find the event.
      const qp = parseWhen(a.query ?? "", now, zone, { datesOnly: true });
      const q = qp.rest || (action === "update" ? "" : a.title?.trim() ?? "");
      if (!q && !hasWhen(qp)) fail("Say which event (its name, and the day if it repeats).");
      const r = hasWhen(qp) ? rangeOf(qp, now, zone, 1) : { from: now - DAY, to: now + SEARCH_DAYS * DAY, label: `the next ${SEARCH_DAYS} days` };
      const all = await svc.events(r.from, r.to, { alarms: true });
      const hits = q ? matchEvents(all, q) : all;
      const mine = hits.filter((e) => e.source === "jarvis");
      if (!mine.length) {
        // ADDITIVE (alarms): reminders, timers and phone alarms are changed where they live.
        const set = hits.filter((e) => e.alarm && e.alarm.state !== "cancelled" && (e.alarm.state !== "fired" || action === "update"));
        const al = set.find((e) => e.alarm!.state === "pending" || e.alarm!.state === "paused") ?? set[0];
        if (al) {
          const what = al.alarm!.kind === "phone-alarm" ? "a phone alarm" : al.alarm!.kind === "phone-timer" ? "a phone timer" : `a ${al.alarm!.kind} Argus set`;
          fail(`"${al.title}" is ${what}, not an event: use ${action === "delete" ? "cancel_timer" : "update_timer"} with target "${al.alarm!.id}".`);
        }
        const feed = hits.find((e) => e.source !== "jarvis");
        // ADDITIVE (mail): Google / Outlook events are changed with account_calendar.
        if (feed?.feedId.startsWith("acct:")) fail(`"${feed.title}" is on ${feed.calendarName ?? "a Google or Outlook calendar"}: use account_calendar (move / cancel / respond) for it.`);
        if (feed)
          fail(
            `"${feed.title}" (${feed.due ? fmtDay(wallOf(feed.start, zone), year) : span(feed.start, feed.end ?? feed.start, !!feed.allDay, zone, year)}) is on ${feed.calendarName ?? "a linked calendar"}, which Argus can only read, so it can't be ${action === "delete" ? "deleted" : "changed"} here. Offer to add an Argus copy instead (action add), and say the original stays on ${feed.calendarName ?? "that calendar"}.`,
          );
        fail(`Nothing on Argus's calendar matches "${a.query ?? ""}" in ${r.label}.`);
      }
      const series = [...new Set(mine.map((e) => e.eventId!))];
      if (series.length > 1) {
        const names = [...new Map(mine.map((e) => [e.eventId, e])).values()].slice(0, 5).map((e) => eventBrief(e, zone, year));
        fail(`More than one event matches: ${names.join("; ")}. Ask which one (add its day to query).`);
      }
      // The occurrence: the named day's, else the next one still to come.
      const target = mine.find((e) => (e.end ?? e.start) > now) ?? mine[0];
      const recurring = target.occurrence !== undefined;
      let scope: Scope | undefined = a.scope && ["one", "following", "all"].includes(a.scope) ? a.scope : undefined;
      if (recurring && !scope && hasWhen(qp)) scope = "one";
      const seriesDesc = target.repeat ? describeCalRepeat(target.repeat, wallOf(target.start, target.tz ?? zone)) : "";
      if (recurring && !scope) fail(`${target.title} repeats (${seriesDesc}). Ask: just the one on ${fmtDay(wallOf(target.start, zone), year)}, that one and the following ones, or all of them? Then call again with scope.`);

      if (action === "delete") {
        const res = guard(() => svc.jarvis.remove(target.eventId!, target.occurrence, scope));
        const what = res.what === "one" ? ` (just the one on ${fmtDay(wallOf(target.start, zone), year)})` : res.what === "following" ? ` (from ${fmtDay(wallOf(target.start, zone), year)} on)` : res.what === "all" ? " (every occurrence)" : ` (${span(target.start, target.end ?? target.start, !!target.allDay, zone, year)})`;
        return { text: `Deleted ${res.title}${what} from Argus's calendar.`, summary: `Deleted ${res.title}${what}`, undo: res.undo };
      }

      // update
      const mp = parseWhen(a.when ?? "", now, zone);
      const unreadMove = unreadWhen(mp.rest);
      if (unreadMove) fail(`Couldn't read all of the new time "${a.when}" ("${unreadMove}" was left over). Ask the user for it in other words (e.g. "Friday at 7pm").`);
      const dur = durationOf(a.duration, now, zone);
      const moved = timesForMove(mp, dur, { start: target.start, end: target.end ?? target.start + 3600_000, allDay: !!target.allDay }, target.tz ?? zone, now);
      const ch: EventChanges = { ...moved };
      if (a.title?.trim()) ch.title = a.title.trim();
      if (a.location !== undefined) ch.location = a.location.trim() || null;
      if (a.notes !== undefined) ch.notes = a.notes.trim() || null;
      if (a.alert !== undefined && a.alert !== null) ch.alerts = Number(a.alert) < 0 ? [] : [Math.round(Number(a.alert))];
      const rep = repeatFrom(a.repeat, now, zone) ?? (mp.repeat ? mp.repeat : undefined);
      if (rep !== undefined) ch.repeat = rep;
      else if (a.repeat && /^(none|no|never|stop|off)/i.test(a.repeat.trim())) ch.repeat = null;
      if (!Object.keys(ch).length) fail("Say what to change (a new time, title, place, alert or repeat).");
      const res = guard(() => svc.jarvis.update(target.eventId!, target.occurrence, scope, ch));
      const i = res.instance;
      if (!i) return { text: `Changed ${target.title}.`, undo: res.undo };
      const conflicts = await svc.conflictsFor(i.eventId, scope === "one" ? i.occurrence : undefined);
      const t = updatedText(target, i, scope, conflicts, zone, year);
      return { ...t, undo: res.undo };
    },
  }) as ToolDef;
}

function conflictText(conflicts: CalendarEvent[], zone: string, year: number): string {
  return conflicts.length ? ` It overlaps ${conflicts.slice(0, 3).map((c) => eventBrief(c, zone, year)).join(", ")}; mention it.` : "";
}

function addedText(i: Instance, conflicts: CalendarEvent[], zone: string, year: number): { text: string; summary: string } {
  const when = span(i.start, i.end, i.def.allDay, zone, year);
  const rep = i.def.repeat ? `, repeating ${describeCalRepeat(i.def.repeat, wallOf(i.start, i.def.tz))}` : "";
  const where = i.def.location ? ` at ${i.def.location}` : "";
  return {
    text: `Added "${i.def.title}" to Argus's calendar: ${when}${where}${rep}; ${alertText(i.def.alerts)}.${conflictText(conflicts, zone, year)}`,
    summary: `Added ${i.def.title} (${when})`,
  };
}

function updatedText(before: CalendarEvent, i: Instance, scope: Scope | undefined, conflicts: CalendarEvent[], zone: string, year: number): { text: string; summary: string } {
  const when = span(i.start, i.end, i.def.allDay, zone, year);
  const which = scope === "one" ? " (just this one)" : scope === "following" ? " (this and the following ones)" : scope === "all" ? " (all of them)" : "";
  const rep = i.def.repeat ? `, repeating ${describeCalRepeat(i.def.repeat, wallOf(i.start, i.def.tz))}` : "";
  const moved = before.start !== i.start || before.end !== i.end;
  const head = moved ? `Moved "${i.def.title}" to ${when}` : `Updated "${i.def.title}" (${when})`;
  return {
    text: `${head}${which}${i.def.location ? ` at ${i.def.location}` : ""}${rep}; ${alertText(i.def.alerts)}.${conflictText(conflicts, zone, year)}`,
    summary: `${moved ? "Moved" : "Updated"} ${i.def.title}${which}`,
  };
}

