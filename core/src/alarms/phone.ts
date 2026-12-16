/**
 * Alarms and timers Argus set in a phone's clock app (phone_set_alarm, phone_set_timer), recorded so Argus knows
 * them later: list_timers lists them, cancel_timer / update_timer change them, and the calendar shows them (with
 * their history) through alarms/calendar.ts.
 *
 * They ring ONLY on the phone. Nothing here arms a timer, raises a notice or gives a calendar alert: the record is
 * a memory of what the clock app holds, not a second alarm.
 *
 * Where a record comes from:
 *  - core ran phone_set_alarm / phone_set_timer on a phone (wrapInvoke watches every phone tool call, whoever made
 *    it: a chat turn, more_tools, a macro, a routine);
 *  - the phone set one by itself while the PC was out of reach (its offline assistant) and reported it later
 *    (alarms.report, by key, once).
 *
 * Android has no API to list or delete another app's alarms, so the record can drift from the clock app (the user
 * deleted one by hand). A one-off alarm's time passes within a day anyway; the duplicate check below gives way when
 * asked twice.
 */
import type { CalendarAlarmInfo, PhoneAlarmReport } from "@jarvis/protocol";
import type { Db } from "../db.ts";
import type { PhoneInvoker } from "../tools/runner.ts";
import type { Logger } from "../util/log.ts";
import { fmtDuration, shortId } from "../util/misc.ts";

/** The hidden phone tool that cancels in the clock app (phone_core_* is never shown to the model). */
export const PHONE_ALARM_TOOL = "phone_core_alarm";
/** A refused duplicate asked for again within this long is set anyway (the old one may be gone from the clock app). */
const DUPLICATE_AGAIN_MS = 15 * 60_000;
/** How far back list_timers' "recently" goes. */
export const RECENT_MS = 48 * 3600_000;
/** Report keys are remembered this long (a phone drops its queue after 14 days). */
const KEEP_KEYS_MS = 30 * 86400_000;
const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/**
 * The phone's reply to phone_core_alarm says it only opened something for the user to finish: its alarm list
 * (Samsung's clock answers a dismiss that way, and a repeating alarm always), its timers (a running timer can't be
 * stopped by another app), or a notification to tap (the app was in the background). Then nothing is off yet.
 */
export function onlyOpened(reply: string): boolean {
  return /^Opened your alarms\b|opened your timers|tap the notification|tap it to finish/i.test(reply.trim());
}

export interface PhoneAlarm {
  id: string;
  deviceId: string;
  deviceName: string;
  kind: "alarm" | "timer";
  label: string;
  /** alarm: the clock time it rings at (the phone's clock, 24-hour). */
  hour?: number;
  minute?: number;
  /** alarm: weekdays it repeats on (0 = Sunday); absent = once. */
  days?: number[];
  /** timer: its length. */
  seconds?: number;
  /** alarm: its first ring; timer: when it ends (epoch ms). */
  dueAt: number;
  createdAt: number;
  cancelledAt?: number;
  /** pc = core set it; phone = the phone set it by itself and reported it. */
  origin: "pc" | "phone";
}

interface Row {
  id: string;
  device_id: string;
  device_name: string;
  kind: string;
  label: string;
  hour: number | null;
  minute: number | null;
  days_json: string | null;
  seconds: number | null;
  due_at: number;
  created_at: number;
  cancelled_at: number | null;
  origin: string;
}

function fromRow(r: Row): PhoneAlarm {
  const a: PhoneAlarm = { id: r.id, deviceId: r.device_id, deviceName: r.device_name, kind: r.kind === "timer" ? "timer" : "alarm", label: r.label, dueAt: Number(r.due_at), createdAt: Number(r.created_at), origin: r.origin === "phone" ? "phone" : "pc" };
  if (r.hour !== null) a.hour = Number(r.hour);
  if (r.minute !== null) a.minute = Number(r.minute);
  if (r.seconds !== null) a.seconds = Number(r.seconds);
  if (r.cancelled_at !== null) a.cancelledAt = Number(r.cancelled_at);
  if (r.days_json) {
    try {
      const d = cleanDays(JSON.parse(r.days_json));
      if (d) a.days = d;
    } catch {}
  }
  return a;
}

/** Weekdays 0..6, sorted, unique; null when none. */
function cleanDays(v: unknown): number[] | null {
  if (!Array.isArray(v)) return null;
  const d = [...new Set(v.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6))].sort();
  return d.length ? d : null;
}

/** The first time hh:mm comes after `after` (local time; the phone and this PC share a zone). */
export function nextClock(hour: number, minute: number, after: number, days?: number[]): number {
  const d = new Date(after);
  for (let i = 0; i <= 8; i++) {
    const c = new Date(d.getFullYear(), d.getMonth(), d.getDate() + i, hour, minute, 0, 0);
    if (c.getTime() > after && (!days?.length || days.includes(c.getDay()))) return c.getTime();
  }
  return after + 86400_000;
}

/**
 * Notes for the model that aren't for the user. Real replies read them out ("It rings only on the phone, so keep it
 * nearby", "If you want it on the other phone, say so"), which made a one-line alarm a paragraph (2026-12-03 review).
 */
const NOT_ALOUD = "(For you, not to say unless asked";

/** "today" / "tomorrow, Thursday" / "on Friday": the day an alarm rings, so the reply says the day it really rings. */
export function ringDay(at: number, now: number): string {
  const day = (t: number) => new Date(new Date(t).getFullYear(), new Date(t).getMonth(), new Date(t).getDate()).getTime();
  const days = Math.round((day(at) - day(now)) / 86_400_000);
  const weekday = new Date(at).toLocaleDateString("en-US", { weekday: "long" });
  return days <= 0 ? "today" : days === 1 ? `tomorrow, ${weekday}` : `on ${weekday}`;
}

/**
 * The words of a label worth keeping, else "". Models label alarms with the request's own time words ("Alarm for
 * tomorrow", "6:45 am alarm", "Morning alarm"), which then sit in the clock app and the reply (seen 2026-12-02).
 */
export function alarmLabel(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const label = raw.trim().slice(0, 120);
  const rest = label
    .toLowerCase()
    .replace(/\b\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)?|\b(?:a\.?m\.?|p\.?m\.?)(?=\W|$)/g, " ")
    .replace(/\b(?:my|an?|the|new|set|for|at|on|in|of|alarms?|timers?|minutes?|mins?|hours?|seconds?|today|tonight|tomorrow|morning|evening|afternoon|night|o'?clock|(?:mon|tues|wednes|thurs|fri|satur|sun)day)\b/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, "");
  return rest ? label : "";
}

const hhmm = (h: number, m: number) => `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;

/** "07:00", "07:00 on Mon, Wed" — when an alarm rings. */
export function alarmClock(a: Pick<PhoneAlarm, "hour" | "minute" | "days">): string {
  const t = hhmm(a.hour ?? 0, a.minute ?? 0);
  if (!a.days?.length) return t;
  if (a.days.length === 7) return `${t} every day`;
  if (a.days.join() === "1,2,3,4,5") return `${t} every weekday`;
  return `${t} every ${a.days.map((d) => DAY_NAMES[d]).join(", ")}`;
}

/** Every ring of an alarm (or a timer's end) in [from, to), with its state at `now`. At most `max`. */
export function occurrencesOf(a: PhoneAlarm, from: number, to: number, now: number, max = 400): { at: number; state: CalendarAlarmInfo["state"] }[] {
  const end = a.cancelledAt ?? Infinity;
  const stateAt = (at: number): CalendarAlarmInfo["state"] => (at <= now ? (at <= end ? "fired" : "cancelled") : a.cancelledAt !== undefined ? "cancelled" : "pending");
  if (a.kind === "timer" || !a.days?.length) {
    if (a.dueAt < from || a.dueAt >= to) return [];
    // A one-off cancelled before it rang shows where it would have.
    return [{ at: a.dueAt, state: a.cancelledAt !== undefined && a.cancelledAt < a.dueAt ? "cancelled" : stateAt(a.dueAt) }];
  }
  const out: { at: number; state: CalendarAlarmInfo["state"] }[] = [];
  // A repeating one: every ring from its first, until it was cancelled.
  let at = a.dueAt >= from ? a.dueAt : nextClock(a.hour ?? 0, a.minute ?? 0, from - 1, a.days);
  for (let i = 0; i < 2000 && at < to && out.length < max; i++) {
    if (at > end) break;
    if (at >= from) out.push({ at, state: stateAt(at) });
    at = nextClock(a.hour ?? 0, a.minute ?? 0, at, a.days);
  }
  return out;
}

/** Still to ring (or count down) at `now`. */
export const isPending = (a: PhoneAlarm, now: number): boolean => a.cancelledAt === undefined && (a.dueAt > now || (a.kind === "alarm" && !!a.days?.length));

/** The next ring at or after `now` (a repeating alarm's next), or its only one. */
export function nextRing(a: PhoneAlarm, now: number): number {
  if (a.kind === "timer" || !a.days?.length || a.dueAt > now) return a.dueAt;
  return nextClock(a.hour ?? 0, a.minute ?? 0, now, a.days);
}

/** "Phone alarm "Gym" — 07:00 tomorrow" style name. */
export const kindWord = (a: Pick<PhoneAlarm, "kind">) => (a.kind === "timer" ? "Phone timer" : "Phone alarm");

export interface PhoneAlarmsDeps {
  db: Db;
  log: Logger;
  clock?: () => number;
  /** Connected phones and their advertised tools (hub.phoneToolSources). */
  phones: () => { deviceId: string; deviceName: string; kind?: string; tools: { name: string }[] }[];
  /** Run a phone tool (hub.invokeTool, never the wrapped invoker: a cancel isn't a new alarm). */
  invoke: PhoneInvoker;
}

export class PhoneAlarms {
  /** After every change (calendar.updated). */
  onChange: () => void = () => {};
  /** "<device>|hh:mm" → when a duplicate was refused. */
  private refused = new Map<string, number>();
  private readonly clock: () => number;

  constructor(private d: PhoneAlarmsDeps) {
    this.clock = d.clock ?? Date.now;
    // Its own tables (CREATE IF NOT EXISTS, like money and study): nothing else reads them.
    d.db.run(`CREATE TABLE IF NOT EXISTS phone_alarms (
      id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL,
      device_name TEXT NOT NULL,
      kind TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      hour INTEGER,
      minute INTEGER,
      days_json TEXT,
      seconds INTEGER,
      due_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      cancelled_at INTEGER,
      origin TEXT NOT NULL DEFAULT 'pc'
    )`);
    d.db.run("CREATE INDEX IF NOT EXISTS phone_alarms_due ON phone_alarms(due_at)");
    d.db.run("CREATE TABLE IF NOT EXISTS phone_alarm_reports (key TEXT PRIMARY KEY, at INTEGER NOT NULL)");
    try {
      d.db.run("DELETE FROM phone_alarm_reports WHERE at < ?", this.clock() - KEEP_KEYS_MS);
    } catch {}
  }

  get(id: string): PhoneAlarm | undefined {
    const r = this.d.db.get<Row>("SELECT * FROM phone_alarms WHERE id = ?", id);
    return r ? fromRow(r) : undefined;
  }

  /** Still to ring, soonest first. */
  pending(): PhoneAlarm[] {
    const now = this.clock();
    return this.d.db
      .all<Row>("SELECT * FROM phone_alarms WHERE cancelled_at IS NULL AND (due_at > ? OR days_json IS NOT NULL) ORDER BY due_at ASC", now)
      .map(fromRow)
      .filter((a) => isPending(a, now))
      .sort((a, b) => nextRing(a, now) - nextRing(b, now));
  }

  /** Every record that may have a ring in [from, to) (repeating ones always), for the calendar. */
  overlapping(from: number, to: number): PhoneAlarm[] {
    return this.d.db.all<Row>("SELECT * FROM phone_alarms WHERE (due_at >= ? AND due_at < ?) OR (days_json IS NOT NULL AND due_at < ?) ORDER BY due_at ASC", from, to, to).map(fromRow);
  }

  /** Rang, or cancelled, in the last `ms` (newest first). */
  recent(ms = RECENT_MS): { alarm: PhoneAlarm; at: number; state: "fired" | "cancelled" }[] {
    const now = this.clock();
    const out: { alarm: PhoneAlarm; at: number; state: "fired" | "cancelled" }[] = [];
    for (const a of this.overlapping(now - ms, now + 1)) {
      if (a.cancelledAt !== undefined && a.cancelledAt >= now - ms) out.push({ alarm: a, at: a.cancelledAt, state: "cancelled" });
      for (const o of occurrencesOf(a, now - ms, now + 1, now)) if (o.state === "fired") out.push({ alarm: a, at: o.at, state: "fired" });
    }
    return out.sort((x, y) => y.at - x.at);
  }

  private nameOf(deviceId: string): string {
    return this.d.phones().find((p) => p.deviceId === deviceId)?.deviceName ?? "the phone";
  }

  /** Store a new record. */
  add(r: Omit<PhoneAlarm, "id" | "createdAt" | "dueAt" | "origin"> & { dueAt?: number; createdAt?: number; origin?: "pc" | "phone" }): PhoneAlarm {
    const created = r.createdAt ?? this.clock();
    const days = r.kind === "alarm" ? (cleanDays(r.days) ?? undefined) : undefined;
    const dueAt = r.dueAt ?? (r.kind === "timer" ? created + Math.max(1, r.seconds ?? 60) * 1000 : nextClock(r.hour ?? 0, r.minute ?? 0, created, days));
    const a: PhoneAlarm = { id: shortId("pa_"), deviceId: r.deviceId, deviceName: r.deviceName, kind: r.kind, label: r.label.trim().slice(0, 120), dueAt, createdAt: created, origin: r.origin ?? "pc" };
    if (r.kind === "alarm") {
      a.hour = r.hour;
      a.minute = r.minute;
      if (days) a.days = days;
    } else a.seconds = r.seconds;
    this.d.db.run(
      "INSERT INTO phone_alarms(id, device_id, device_name, kind, label, hour, minute, days_json, seconds, due_at, created_at, cancelled_at, origin) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)",
      a.id,
      a.deviceId,
      a.deviceName.slice(0, 80),
      a.kind,
      a.label,
      a.hour ?? null,
      a.minute ?? null,
      a.days ? JSON.stringify(a.days) : null,
      a.seconds ?? null,
      a.dueAt,
      a.createdAt,
      a.origin,
    );
    this.d.log.info("phone alarm recorded", { id: a.id, kind: a.kind, origin: a.origin, at: new Date(a.dueAt).toISOString(), repeats: !!a.days });
    this.changed();
    return a;
  }

  /** Mark cancelled (the clock app was asked, or the phone did it itself). */
  markCancelled(id: string, at = this.clock()): boolean {
    const ok = this.d.db.run("UPDATE phone_alarms SET cancelled_at = ? WHERE id = ? AND cancelled_at IS NULL", Math.round(at), id).changes > 0;
    if (ok) this.changed();
    return ok;
  }

  /** A pending alarm on that phone ringing at hh:mm (the one a new one would duplicate). */
  sameTime(deviceId: string, hour: number, minute: number): PhoneAlarm | undefined {
    return this.pending().find((a) => a.kind === "alarm" && a.deviceId === deviceId && a.hour === hour && a.minute === minute);
  }

  /**
   * The phone invoker with the bookkeeping around it: a phone_set_alarm / phone_set_timer that the phone did is
   * recorded; an alarm at a time that phone already has one for isn't set twice (asked again within 15 min, it is).
   * Every other tool passes straight through.
   */
  wrapInvoke(invoke: PhoneInvoker): PhoneInvoker {
    return async (deviceId, name, args, signal, timeoutMs) => {
      const base = name.replace(/^phone_/, "");
      if (base !== "set_alarm" && base !== "set_timer") return invoke(deviceId, name, args, signal, timeoutMs);
      const label = alarmLabel(args.label);
      // A label that only restates the time ("Alarm for tomorrow") isn't sent: it would show in the clock app.
      if (typeof args.label === "string" && !label) {
        args = { ...args };
        delete args.label;
      }
      if (base === "set_alarm") {
        const hour = Number(args.hour);
        const minute = args.minute === undefined || args.minute === null ? 0 : Number(args.minute);
        if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) return invoke(deviceId, name, args, signal, timeoutMs);
        const now = this.clock();
        const same = this.sameTime(deviceId, hour, minute);
        const k = `${deviceId}|${hhmm(hour, minute)}`;
        for (const [key, at] of this.refused) if (now - at > DUPLICATE_AGAIN_MS) this.refused.delete(key);
        if (same && !this.refused.has(k)) {
          this.refused.set(k, now);
          return {
            ok: true,
            result: `Not set again: ${same.deviceName} already has a ${hhmm(hour, minute)} alarm from Argus${same.label ? ` (${same.label})` : ""}, id ${same.id}. If the user says it's gone from the clock app or wants a second one, call phone_set_alarm again and it will be set.`,
          };
        }
        const r = await invoke(deviceId, name, args, signal, timeoutMs);
        if (!r.ok) return r;
        this.refused.delete(k);
        // Asked again on purpose: the new one replaces the record of the old (the clock app may no longer have it).
        if (same) this.markCancelled(same.id);
        const a = this.add({ deviceId, deviceName: this.nameOf(deviceId), kind: "alarm", label, hour, minute });
        return { ok: true, result: `${r.result} It rings ${ringDay(a.dueAt, now)}. ${NOT_ALOUD}: it's on the calendar and rings only on the phone; cancel_timer cancels it, id ${a.id}.)` };
      }
      const secs = Math.round((Number(args.hours) || 0) * 3600 + (Number(args.minutes) || 0) * 60 + (Number(args.seconds) || 0));
      const r = await invoke(deviceId, name, args, signal, timeoutMs);
      if (!r.ok || secs <= 0) return r;
      const a = this.add({ deviceId, deviceName: this.nameOf(deviceId), kind: "timer", label, seconds: Math.min(secs, 86_400) });
      return { ok: true, result: `${r.result} ${NOT_ALOUD}: it rings only on the phone; id ${a.id}.)` };
    };
  }

  /**
   * alarms.report: alarms and timers a phone set or cancelled by itself while the PC was out of reach. Each key is
   * taken once. A cancel without a time is "the next alarm"; one with a time cancels that phone's alarm at that time.
   * Returns the keys taken (known ones too).
   */
  report(deviceId: string, deviceName: string, items: unknown): string[] {
    const used: string[] = [];
    if (!Array.isArray(items)) return used;
    const now = this.clock();
    for (const raw of items.slice(0, 100)) {
      const it = cleanReport(raw, now);
      if (!it) continue;
      if (this.d.db.get("SELECT 1 AS x FROM phone_alarm_reports WHERE key = ?", it.key)) {
        used.push(it.key);
        continue;
      }
      try {
        this.apply(deviceId, deviceName, it);
      } catch (e) {
        this.d.log.warn("phone alarm report skipped", { err: String(e) });
      }
      this.d.db.run("INSERT OR IGNORE INTO phone_alarm_reports(key, at) VALUES(?, ?)", it.key, now);
      used.push(it.key);
    }
    return used;
  }

  private apply(deviceId: string, deviceName: string, it: PhoneAlarmReport): void {
    if (it.action === "set") {
      if (it.kind === "timer") this.add({ deviceId, deviceName, kind: "timer", label: it.label ?? "", seconds: it.seconds, createdAt: it.at, origin: "phone" });
      else {
        // The phone set it again offline: one record, not two.
        const same = this.d.db
          .all<Row>("SELECT * FROM phone_alarms WHERE device_id = ? AND kind = 'alarm' AND hour = ? AND minute = ? AND cancelled_at IS NULL", deviceId, it.hour!, it.minute!)
          .map(fromRow)
          .find((a) => isPending(a, it.at));
        if (same && !it.days && !same.days) return;
        this.add({ deviceId, deviceName, kind: "alarm", label: it.label ?? "", hour: it.hour, minute: it.minute, days: it.days, createdAt: it.at, origin: "phone" });
      }
      return;
    }
    // A cancel: the alarm at that time, else the one with that label (ALARM_SEARCH_MODE_LABEL), else the soonest one
    // pending then (ALARM_SEARCH_MODE_NEXT); a timer cancel stops the phone's running timers.
    const mine = this.d.db.all<Row>("SELECT * FROM phone_alarms WHERE device_id = ? AND kind = ? AND cancelled_at IS NULL", deviceId, it.kind).map(fromRow).filter((a) => isPending(a, it.at));
    let hits: PhoneAlarm[];
    if (it.kind === "timer") hits = mine;
    else if (it.hour !== undefined) hits = mine.filter((a) => a.hour === it.hour && a.minute === (it.minute ?? 0));
    else if (it.label) {
      // "Cancel the alarm called gym": that one only (the soonest if two share the name), never just the next alarm.
      const label = it.label.toLowerCase();
      hits = mine.filter((a) => a.label.trim().toLowerCase() === label).sort((a, b) => nextRing(a, it.at) - nextRing(b, it.at)).slice(0, 1);
    } else hits = mine.sort((a, b) => nextRing(a, it.at) - nextRing(b, it.at)).slice(0, 1);
    for (const a of hits) this.markCancelled(a.id, Math.min(it.at, this.clock()));
  }

  /**
   * Cancel in the clock app (cancel_timer, update_timer, alarms.cancel) and mark it cancelled, unless the phone only
   * opened its list for the user to do it ([onlyOpened]): then it stays as set. Throws an Error with a sentence for the
   * user when the phone isn't connected or its app can't. Returns what the phone said.
   */
  async cancel(id: string, signal: AbortSignal = AbortSignal.timeout(30_000)): Promise<string> {
    return (await this.cancelOutcome(id, signal)).text;
  }

  /** As [cancel], and whether it's really off: false when the phone only opened its list for the user ([onlyOpened]). */
  async cancelOutcome(id: string, signal: AbortSignal = AbortSignal.timeout(30_000)): Promise<{ done: boolean; text: string }> {
    const a = this.get(id);
    if (!a) throw new Error("There's no phone alarm or timer with that id.");
    if (!isPending(a, this.clock())) throw new Error(a.cancelledAt !== undefined ? `That ${kindWord(a).toLowerCase()} is already cancelled.` : `That ${kindWord(a).toLowerCase()} already went off.`);
    const phone = this.d.phones().find((p) => p.deviceId === a.deviceId);
    if (!phone) throw new Error(`${a.deviceName} isn't connected, so I can't reach its clock app. It's still set; try again when the phone is online, or switch it off in the clock app.`);
    const tool = phone.tools.find((t) => t.name === PHONE_ALARM_TOOL || t.name === PHONE_ALARM_TOOL.replace(/^phone_/, ""));
    if (!tool) throw new Error(`The Argus app on ${a.deviceName} is too old to cancel ${a.kind === "timer" ? "timers" : "alarms"}: switch it off in the clock app (updating the phone app lets me do it).`);
    const args: Record<string, unknown> =
      a.kind === "timer" ? { action: "cancel_timer" } : { action: "cancel", hour: a.hour ?? 0, minute: a.minute ?? 0, ...(a.label ? { label: a.label } : {}), ...(a.days?.length ? { repeating: true } : {}) };
    const r = await this.d.invoke(a.deviceId, tool.name, args, signal, 25_000);
    if (!r.ok) throw new Error(r.result || `${a.deviceName} couldn't do that.`);
    const text = r.result || "Done.";
    if (onlyOpened(text)) {
      // Still on in the clock app: kept as set, so the calendar and list_timers don't claim it's off.
      this.d.log.info("phone alarm cancel left to the user", { id: a.id, kind: a.kind });
      return { done: false, text: `${text} ${NOT_ALOUD}: it isn't off yet, so it stays on the calendar as set; don't say it's cancelled.)` };
    }
    this.markCancelled(a.id);
    return { done: true, text };
  }

  /**
   * Move an alarm to another time (or label): Android can't edit another app's alarm, so the old one is cancelled in
   * the clock app and a new one set. Throws a sentence for the user when the phone can't.
   */
  async move(id: string, hour: number, minute: number, label: string, signal: AbortSignal = AbortSignal.timeout(45_000)): Promise<{ alarm: PhoneAlarm; text: string }> {
    const a = this.get(id);
    if (!a || a.kind !== "alarm") throw new Error("There's no phone alarm with that id.");
    if (a.days?.length) throw new Error(`That alarm repeats (${alarmClock(a)}), and a repeating alarm can only be changed in ${a.deviceName}'s clock app.`);
    const phone = this.d.phones().find((p) => p.deviceId === a.deviceId);
    const set = phone?.tools.find((t) => t.name === "phone_set_alarm" || t.name === "set_alarm");
    if (phone && !set) throw new Error(`${a.deviceName} doesn't offer alarms.`);
    const cancelled = await this.cancel(id, signal);
    const r = await this.d.invoke(a.deviceId, set!.name, { hour, minute, ...(label ? { label } : {}) }, signal, 25_000);
    if (!r.ok) throw new Error(`${cancelled} But setting the new ${hhmm(hour, minute)} alarm failed: ${r.result || "the phone didn't say why"}.`);
    const n = this.add({ deviceId: a.deviceId, deviceName: a.deviceName, kind: "alarm", label, hour, minute });
    return { alarm: n, text: `${cancelled} ${r.result} (id ${n.id})` };
  }

  private changed(): void {
    try {
      this.onChange();
    } catch {}
  }
}

/** One alarms.report item, checked; null when it isn't one. */
export function cleanReport(v: unknown, nowMs: number): PhoneAlarmReport | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const key = typeof o.key === "string" ? o.key.trim().slice(0, 100) : "";
  if (!key) return null;
  const action = o.action === "cancel" ? "cancel" : o.action === "set" ? "set" : null;
  const kind = o.kind === "timer" ? "timer" : o.kind === "alarm" ? "alarm" : null;
  if (!action || !kind) return null;
  const at = typeof o.at === "number" && Number.isFinite(o.at) ? Math.min(Math.round(o.at), nowMs) : nowMs;
  // Older than the phone keeps its queue: nothing useful left to record.
  if (nowMs - at > 30 * 86400_000) return null;
  const out: PhoneAlarmReport = { key, action, kind, at };
  const int = (x: unknown, lo: number, hi: number) => (typeof x === "number" && Number.isInteger(x) && x >= lo && x <= hi ? x : undefined);
  const hour = int(o.hour, 0, 23);
  const minute = int(o.minute, 0, 59);
  if (kind === "alarm") {
    if (hour !== undefined) {
      out.hour = hour;
      out.minute = minute ?? 0;
    } else if (action === "set") return null;
    const days = cleanDays(o.days);
    if (days && action === "set") out.days = days;
  } else {
    const secs = typeof o.seconds === "number" && Number.isFinite(o.seconds) ? Math.round(o.seconds) : 0;
    if (action === "set") {
      if (secs < 1 || secs > 86_400) return null;
      out.seconds = secs;
    }
  }
  if (typeof o.label === "string" && o.label.trim()) out.label = o.label.trim().slice(0, 120);
  return out;
}

/** One line for list_timers: `Phone alarm "Gym" — 07:00 tomorrow on S21 FE, id pa_x`. */
export function describePhoneAlarm(a: PhoneAlarm, nowMs: number, fmtClock: (ms: number, now: number) => string): string {
  const name = a.label ? ` "${a.label}"` : "";
  const when = a.kind === "timer" ? `ends ${fmtClock(a.dueAt, nowMs)} (in ${fmtDuration((a.dueAt - nowMs) / 1000)})` : a.days?.length ? `${alarmClock(a)}, next ${fmtClock(nextRing(a, nowMs), nowMs)}` : `${fmtClock(a.dueAt, nowMs)}`;
  return `${kindWord(a)}${name} — ${when} on ${a.deviceName}, id ${a.id}`;
}
