/**
 * Calendar feeds: private iCal/ICS links (Canvas, Google Calendar "secret address", Outlook published
 * calendars). The URL is a secret — it is stored only in this PC's database and never sent to a client
 * or written to a log (only its host is). Feeds are fetched once to validate them, cached (the raw ICS
 * is kept so a restart doesn't need the network) and refreshed every 30 minutes and on demand.
 *
 * CalendarService is also the one place the merged calendar comes from: feed events (read-only) plus Argus's own
 * events (store.ts, editable). Everything that reads the calendar (the `calendar` tool, briefing, UIs, proactive
 * notices) goes through events() / upcomingEvents().
 */
import type { CalendarEvent, CalendarFeed } from "@jarvis/protocol";
import crypto from "node:crypto";
import type { Db } from "../db.ts";
import type { Logger } from "../util/log.ts";
import { errMsg, shortId, truncate } from "../util/misc.ts";
import { occurrences, parseIcs, type IcsEvent } from "./ics.ts";
import { overlaps } from "./plan.ts";
import { type FeedAlertEvent, JARVIS_CALENDAR_NAME, JARVIS_FEED_ID, JarvisCalendar, type StoreOpts } from "./store.ts";

const REFRESH_MS = 30 * 60_000;
const MAX_BYTES = 15 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20_000;
const MAX_FEEDS = 20;
/** Linked-calendar occurrences one events() call returns, all feeds together. */
export const MAX_FEED_EVENTS = 2000;

interface FeedRow {
  id: string;
  name: string;
  url: string;
  created_at: number;
  last_fetched_at: number | null;
  last_error: string | null;
  event_count: number | null;
  ics: string | null;
}

/** ADDITIVE (mail): another read source merged into events() (Google / Outlook calendars, src/mail/calendars.ts). */
export interface CalendarSource {
  any(): boolean;
  events(from: number, to: number): Promise<CalendarEvent[]>;
  /** Its events in [from, to) that get an alert, from what's loaded (never fetches), with each event's own reminders. */
  alertEvents?(from: number, to: number): FeedAlertEvent[];
  /** Set by addSource: call it after the source's events changed (alerts re-arm, clients refetch). */
  onChange?: () => void;
}

/** A linked iCal feed whose events are the same as a connected account's (the same calendar added twice). */
export interface DuplicateFeed {
  feedId: string;
  feedName: string;
  /** The account calendar it matches ("Google (sam@example.com)"). */
  calendarName: string;
  matched: number;
  total: number;
}

/** Same title, start and end (and all-day or not): the same event from two places. */
export const sameEventKey = (e: { title: string; start: number; end?: number; allDay?: boolean }): string => `${e.title.trim().toLowerCase().replace(/\s+/g, " ")}|${e.start}|${e.end ?? e.start}|${e.allDay ? 1 : 0}`;

/** Drop linked-calendar events that another linked source also has (an account's copy wins over an iCal feed's;
 *  otherwise the first one stays). */
export function dedupeLinked<T extends { feedId: string; title: string; start: number; end?: number; allDay?: boolean }>(list: T[]): T[] {
  const best = new Map<string, T>();
  for (const e of list) {
    const k = sameEventKey(e);
    const cur = best.get(k);
    if (!cur || (!cur.feedId.startsWith("acct:") && e.feedId.startsWith("acct:"))) best.set(k, e);
  }
  return list.filter((e) => best.get(sameEventKey(e)) === e);
}

const DUP_META = "calendar.duplicateFeedsTold";

export type Fetcher = (url: string, signal: AbortSignal) => Promise<{ status: number; text: string }>;

/** webcal:// → https://; trims; throws a friendly Error for anything that isn't an http(s) link. */
export function normalizeFeedUrl(input: string): URL {
  let s = String(input ?? "").trim().replace(/^<|>$/g, "");
  if (!s) throw new Error("Paste the calendar's link (it usually ends in .ics).");
  s = s.replace(/^webcals?:\/\//i, "https://");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new Error("That doesn't look like a link. Copy the full calendar address (it usually ends in .ics).");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("Calendar links start with https:// or webcal://.");
  if (u.username || u.password) throw new Error("Use the calendar's share link, without a user name or password in it.");
  return u;
}

/** A friendly default name from the host. */
export function defaultFeedName(host: string): string {
  const h = host.toLowerCase();
  if (/instructure\.com$|canvas/.test(h)) return "School (Canvas)";
  if (/google\.com$/.test(h)) return "Google Calendar";
  if (/outlook\.(com|office365\.com|live\.com)$|office\.com$/.test(h)) return "Outlook";
  if (/icloud\.com$/.test(h)) return "iCloud";
  return h.replace(/^www\./, "");
}

const defaultFetcher: Fetcher = async (url, signal) => {
  const res = await fetch(url, { signal, redirect: "follow", headers: { accept: "text/calendar, text/plain;q=0.9, */*;q=0.5", "user-agent": "Argus-Calendar/1.3" } });
  const len = Number(res.headers.get("content-length") ?? 0);
  if (len > MAX_BYTES) throw new Error("too-big");
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_BYTES) throw new Error("too-big");
  return { status: res.status, text: buf.toString("utf8") };
};

function friendlyFetchError(e: unknown, status?: number): string {
  if (status === 401 || status === 403) return "The calendar refused the request. The link may have been reset; copy it again.";
  if (status === 404 || status === 410) return "That calendar link doesn't exist any more. Copy it again from the calendar's settings.";
  if (status && status >= 500) return "The calendar server had a problem. Try again in a few minutes.";
  if (status) return `The calendar server answered with an error (${status}).`;
  const m = errMsg(e);
  if (m === "too-big") return "That calendar is too large (over 15 MB).";
  if (/abort|timeout/i.test(m)) return "The calendar took too long to answer.";
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(m)) return "Couldn't find that server. Check the link and your internet connection.";
  if (/certificate|SSL|TLS/i.test(m)) return "The calendar server's security certificate wasn't accepted.";
  return "Couldn't reach the calendar. Check the link and your internet connection.";
}

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
};

function toFeed(r: FeedRow): CalendarFeed {
  const f: CalendarFeed = { id: r.id, name: r.name, host: hostOf(r.url), ok: !r.last_error && !!r.ics };
  if (r.last_error) f.lastError = r.last_error;
  if (r.last_fetched_at) f.lastFetchedAt = Number(r.last_fetched_at);
  if (r.event_count != null) f.eventCount = Number(r.event_count);
  return f;
}

export class CalendarService {
  private parsed = new Map<string, IcsEvent[]>();
  private refreshing = new Map<string, Promise<void>>();
  private timer: NodeJS.Timeout | null = null;
  onChange: () => void = () => {};
  /** Argus's own calendar (read and write). */
  readonly jarvis: JarvisCalendar;
  /** Now (epoch ms); tests pin it. */
  readonly clock: () => number;
  /** ADDITIVE (mail): more read sources merged into events() (Google / Outlook calendars, src/mail/calendars.ts). */
  private sources: CalendarSource[] = [];
  /** A linked iCal feed turned out to be a connected account's calendar again: offer to remove the link (once per feed). */
  onDuplicateFeed: (d: DuplicateFeed) => void = () => {};
  private dupTimer: NodeJS.Timeout | null = null;
  /** ADDITIVE (alarms): reminders, timers and phone alarms as read-only entries (events with `alarms: true`). */
  private alarmSource: { events(from: number, to: number): CalendarEvent[] } | null = null;

  constructor(
    private db: Db,
    private log: Logger,
    private fetcher: Fetcher = defaultFetcher,
    storeOpts: StoreOpts = {},
  ) {
    this.jarvis = new JarvisCalendar(db, storeOpts);
    this.clock = storeOpts.clock ?? Date.now;
    this.jarvis.feedAlertEvents = (from, to) => this.feedAlertEvents(from, to);
  }

  /**
   * Linked calendars' events in [from, to) that get an alert, from what's loaded (no fetching). Like Argus's own
   * events: a feed that carries alarms (VALARM: Google, Outlook) gets exactly those, so an event whose reminder was
   * turned off there gets none; a feed with no alarms at all (Canvas, many published calendars) gets the same
   * default as a new Argus event, 15 minutes before timed events. All-day events and assignments' due times
   * get none unless the feed sets one.
   */
  feedAlertEvents(from: number, to: number): FeedAlertEvent[] {
    let out: FeedAlertEvent[] = [];
    for (const r of this.db.all<Pick<FeedRow, "id" | "created_at">>("SELECT id, created_at FROM calendar_feeds ORDER BY created_at ASC")) {
      const events = this.parsed.get(r.id) ?? this.eventsOf(this.row(r.id)!);
      const feedHasAlarms = events.some((e) => e.alarms?.length);
      for (const o of occurrences(events, from, to)) {
        const alerts = o.alarms ?? (feedHasAlarms || o.allDay || o.due ? [] : [DEFAULT_FEED_ALERT]);
        if (!alerts.length) continue;
        out.push({ id: feedEventId(r.id, o.uid, o.start), feedId: r.id, title: o.title, start: o.start, ...(o.end !== undefined ? { end: o.end } : {}), allDay: o.allDay, ...(o.location ? { location: o.location } : {}), alerts, since: Number(r.created_at) });
      }
    }
    // ADDITIVE: Google / Outlook calendars, with each event's own reminders (mail/calendars.ts alertEvents).
    let fromSources = false;
    for (const s of this.sources) {
      if (!s.alertEvents || !s.any()) continue;
      try {
        out.push(...s.alertEvents(from, to));
        fromSources = true;
      } catch (e) {
        this.log.warn("account calendar alerts failed", { err: errMsg(e) });
      }
    }
    // The same calendar linked twice (an iCal link and the account) rings once: the account's copy.
    if (fromSources) out = dedupeLinked(out);
    return out;
  }

  /** The zone Argus's calendar reads and writes in (this PC's). */
  zone(): string {
    return this.jarvis.zone();
  }

  /** Something to show: a linked calendar, or any Argus event. */
  hasAny(): boolean {
    return this.feeds().length > 0 || this.jarvis.count() > 0 || this.sources.some((s) => s.any());
  }

  /** ADDITIVE (mail): merge another read source's events into events() (errors there are skipped). */
  addSource(s: CalendarSource): void {
    this.sources.push(s);
    s.onChange = () => {
      this.onChange();
      this.scheduleDuplicateCheck();
    };
  }

  /** After a source changed: look for iCal feeds that are a connected account's calendar again (a few seconds later,
   *  once, so a burst of changes is one look). */
  private scheduleDuplicateCheck(): void {
    if (this.dupTimer) return;
    this.dupTimer = setTimeout(() => {
      this.dupTimer = null;
      void this.checkDuplicateFeeds().catch((e) => this.log.warn("duplicate calendar check failed", { err: errMsg(e) }));
    }, 5000);
    this.dupTimer.unref?.();
  }

  /**
   * Linked iCal feeds whose events in the next 30 days are mostly a connected account's too (the same Google or
   * Outlook calendar added as a link before the account was connected): at least 3 shared events and 60% of the
   * feed's. events() already shows each such event once; this is for offering to remove the link.
   */
  async duplicateFeeds(): Promise<DuplicateFeed[]> {
    const live = this.sources.filter((s) => s.any());
    if (!live.length || !this.db.get("SELECT 1 AS x FROM calendar_feeds LIMIT 1")) return [];
    const from = this.clock();
    const to = from + 30 * 86400_000;
    const acct = (await Promise.all(live.map((s) => s.events(from, to).catch(() => [] as CalendarEvent[])))).flat();
    if (!acct.length) return [];
    const byKey = new Map(acct.map((e) => [sameEventKey(e), e]));
    const out: DuplicateFeed[] = [];
    for (const r of this.db.all<FeedRow>("SELECT * FROM calendar_feeds ORDER BY created_at ASC")) {
      const occ = occurrences(this.eventsOf(r), from, to);
      if (!occ.length) continue;
      const names = new Map<string, number>();
      let matched = 0;
      for (const o of occ) {
        const hit = byKey.get(sameEventKey({ title: o.title, start: o.start, end: o.end, allDay: o.allDay }));
        if (!hit) continue;
        matched++;
        names.set(hit.calendarName ?? "", (names.get(hit.calendarName ?? "") ?? 0) + 1);
      }
      if (matched >= 3 && matched / occ.length >= 0.6) {
        const calendarName = [...names.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || "a connected account";
        out.push({ feedId: r.id, feedName: r.name, calendarName, matched, total: occ.length });
      }
    }
    return out;
  }

  /** Tell onDuplicateFeed about each duplicate feed once (remembered in the database). */
  async checkDuplicateFeeds(): Promise<DuplicateFeed[]> {
    const dups = await this.duplicateFeeds();
    let told: string[] = [];
    try {
      told = JSON.parse(this.db.getMeta(DUP_META) ?? "[]") as string[];
    } catch {}
    const fresh = dups.filter((d) => !told.includes(d.feedId));
    if (!fresh.length) return [];
    this.db.setMeta(DUP_META, JSON.stringify([...told, ...fresh.map((d) => d.feedId)].slice(-40)));
    for (const d of fresh) this.onDuplicateFeed(d);
    return fresh;
  }

  /** ADDITIVE (alarms): what Argus set to go off (alarms/calendar.ts), merged in only when a reader asks for it. */
  setAlarmSource(s: { events(from: number, to: number): CalendarEvent[] } | null): void {
    this.alarmSource = s;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.refreshAll(false), REFRESH_MS);
    this.timer.unref?.();
    // First refresh a little after startup, off the critical path.
    setTimeout(() => void this.refreshAll(false), 30_000).unref?.();
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.dupTimer) clearTimeout(this.dupTimer);
    this.dupTimer = null;
  }

  feeds(): CalendarFeed[] {
    return this.db.all<FeedRow>("SELECT * FROM calendar_feeds ORDER BY created_at ASC").map(toFeed);
  }

  private row(id: string): FeedRow | undefined {
    return this.db.get<FeedRow>("SELECT * FROM calendar_feeds WHERE id = ?", id);
  }

  /** Fetch + parse a feed URL. Returns the ICS text and its events; throws a friendly Error. */
  private async load(url: string): Promise<{ ics: string; events: IcsEvent[] }> {
    let res: { status: number; text: string };
    try {
      res = await this.fetcher(url, AbortSignal.timeout(FETCH_TIMEOUT_MS));
    } catch (e) {
      throw new Error(friendlyFetchError(e));
    }
    if (res.status < 200 || res.status >= 300) throw new Error(friendlyFetchError(null, res.status));
    const text = res.text;
    if (!/BEGIN:VCALENDAR/i.test(text.slice(0, 4096))) {
      if (/<html|<!doctype/i.test(text.slice(0, 1024))) throw new Error("That link opens a web page, not a calendar feed. Use the iCal / ICS link (it usually ends in .ics).");
      throw new Error("That link isn't a calendar feed (iCal / ICS).");
    }
    let events: IcsEvent[];
    try {
      events = parseIcs(text);
    } catch {
      throw new Error("The calendar feed couldn't be read.");
    }
    return { ics: text, events };
  }

  async addFeed(url: string, name?: string): Promise<CalendarFeed> {
    const u = normalizeFeedUrl(url);
    const href = u.toString();
    if (this.db.all<FeedRow>("SELECT * FROM calendar_feeds").some((r) => r.url === href)) throw new Error("That calendar is already added.");
    if (this.feeds().length >= MAX_FEEDS) throw new Error(`You can add up to ${MAX_FEEDS} calendars.`);
    const { ics, events } = await this.load(href);
    const id = shortId("cal_");
    const now = this.clock();
    const nm = String(name ?? "").trim().slice(0, 60) || defaultFeedName(u.host);
    this.db.run(
      "INSERT INTO calendar_feeds(id, name, url, created_at, last_fetched_at, last_error, event_count, ics) VALUES(?, ?, ?, ?, ?, NULL, ?, ?)",
      id,
      nm,
      href,
      now,
      now,
      events.length,
      ics,
    );
    this.parsed.set(id, events);
    this.log.info("calendar feed added", { host: u.host, events: events.length });
    this.onChange();
    return toFeed(this.row(id)!);
  }

  removeFeed(id: string): boolean {
    this.parsed.delete(id);
    const ok = this.db.run("DELETE FROM calendar_feeds WHERE id = ?", id).changes > 0;
    if (ok) this.onChange();
    return ok;
  }

  /** Refresh one feed (deduplicated while in flight). Never throws; errors land in last_error. */
  refresh(id: string): Promise<void> {
    const cur = this.refreshing.get(id);
    if (cur) return cur;
    const p = (async () => {
      const r = this.row(id);
      if (!r) return;
      try {
        const { ics, events } = await this.load(r.url);
        this.db.run("UPDATE calendar_feeds SET ics = ?, last_fetched_at = ?, last_error = NULL, event_count = ? WHERE id = ?", ics, Date.now(), events.length, id);
        this.parsed.set(id, events);
      } catch (e) {
        // Keep the last good copy; remember why it failed.
        this.db.run("UPDATE calendar_feeds SET last_error = ?, last_fetched_at = ? WHERE id = ?", truncate(errMsg(e), 200), Date.now(), id);
        this.log.warn("calendar refresh failed", { host: hostOf(r.url), err: errMsg(e) });
      }
    })().finally(() => this.refreshing.delete(id));
    this.refreshing.set(id, p);
    return p;
  }

  async refreshAll(onlyStale: boolean): Promise<void> {
    const now = Date.now();
    const rows = this.db.all<FeedRow>("SELECT id, last_fetched_at FROM calendar_feeds");
    const due = rows.filter((r) => !onlyStale || !r.last_fetched_at || now - Number(r.last_fetched_at) > REFRESH_MS);
    if (!due.length) return;
    await Promise.all(due.map((r) => this.refresh(r.id)));
    this.onChange();
  }

  private eventsOf(r: FeedRow): IcsEvent[] {
    let ev = this.parsed.get(r.id);
    if (!ev) {
      ev = r.ics ? safeParse(r.ics) : [];
      this.parsed.set(r.id, ev);
    }
    return ev;
  }

  /**
   * Every event (Argus's and the linked calendars') overlapping [from, to), sorted by start. Stale feeds are
   * refreshed first (waiting at most ~8 s). `alarms`: also what Argus set to go off (reminders, timers, routines,
   * calls, phone alarms; CalendarEvent.alarm), for readers that show or list the calendar (calendar.events, the
   * calendar tool's find). Off by default, so free time, clashes, meetings, leave-time notices and the briefing's
   * calendar never count a reminder as an event.
   */
  /** `seenBy`: the device reading them (calendar.events), so a replayed edit of an occurrence it named before a move
   *  is found where it went (JarvisCalendar.resolve). */
  async events(from?: number, to?: number, opts: { alarms?: boolean; seenBy?: string } = {}): Promise<CalendarEvent[]> {
    const f = Number.isFinite(from) ? Number(from) : Date.now();
    let t = Number.isFinite(to) ? Number(to) : f + 7 * 86400_000;
    if (t <= f) throw new Error("The end must be after the start.");
    t = Math.min(t, f + 400 * 86400_000);
    const feeds = await this.feedEvents(f, t);
    const own = this.jarvis.events(f, t);
    if (opts.seenBy) this.jarvis.seenBy(opts.seenBy);
    const more = (await Promise.all(this.sources.filter((s) => s.any()).map((s) => s.events(f, t).catch(() => [] as CalendarEvent[])))).flat();
    let alarms: CalendarEvent[] = [];
    if (opts.alarms && this.alarmSource) {
      try {
        alarms = this.alarmSource.events(f, t);
      } catch (e) {
        this.log.warn("alarm entries failed", { err: errMsg(e) });
      }
    }
    // The same calendar from two places (an iCal link and the connected account): each event once, the account's
    // copy (editable through account_calendar), so clashes and free time don't count it twice.
    const linked = more.length ? dedupeLinked([...feeds, ...more]) : feeds;
    return [...own, ...linked, ...alarms].sort((a, b) => a.start - b.start || a.title.localeCompare(b.title));
  }

  /**
   * Stable interface for other features (proactive notices, briefing): merged events overlapping [from, to), epoch
   * ms, soonest first. Each carries `source` ("jarvis" | "feed"), `calendarName`, and for Argus events `eventId`.
   */
  upcomingEvents(from: number, to: number): Promise<CalendarEvent[]> {
    return this.events(from, to);
  }

  /**
   * Other events that an Argus event overlaps (its next occurrences within 60 days, or just `occurrence`).
   * All-day events never conflict.
   */
  async conflictsFor(eventId: string, occurrence?: number): Promise<CalendarEvent[]> {
    const now = this.clock();
    let inst = this.jarvis.instances(now - 86400_000, now + 60 * 86400_000).filter((i) => i.eventId === eventId && (occurrence === undefined || i.occurrence === occurrence)).slice(0, 12);
    if (!inst.length) {
      const one = this.jarvis.instance(eventId, occurrence);
      inst = one ? [one] : [];
    }
    if (!inst.length || inst[0].def.allDay) return [];
    const from = Math.min(...inst.map((i) => i.start));
    const to = Math.max(...inst.map((i) => i.end));
    const ev = await this.events(from, to);
    return overlaps(inst.map((i) => ({ start: i.start, end: i.end })), ev, (e) => e.eventId === eventId);
  }

  /** Events from the linked feeds only (read-only). */
  async feedEvents(f: number, t: number): Promise<CalendarEvent[]> {
    if (!this.db.get("SELECT 1 AS x FROM calendar_feeds LIMIT 1")) return [];
    await Promise.race([this.refreshAll(true), new Promise((r) => setTimeout(r, 8000).unref?.())]);
    const out: CalendarEvent[] = [];
    // The cap is for all feeds together (a bare `break` only left the inner loop, so 20 feeds could give 40,000).
    feeds: for (const r of this.db.all<FeedRow>("SELECT * FROM calendar_feeds ORDER BY created_at ASC")) {
      for (const o of occurrences(this.eventsOf(r), f, t)) {
        const id = feedEventId(r.id, o.uid, o.start);
        const e: CalendarEvent = { id, feedId: r.id, title: o.title, start: o.start, source: "feed", calendarName: r.name };
        if (o.end !== undefined) e.end = o.end;
        if (o.allDay) e.allDay = true;
        if (o.location) e.location = o.location;
        if (o.due) e.due = true;
        out.push(e);
        if (out.length >= MAX_FEED_EVENTS) break feeds;
      }
    }
    return out.sort((a, b) => a.start - b.start);
  }
}

/** Minutes before a linked calendar's timed event when the feed carries no alarms (a new Argus event's default). */
const DEFAULT_FEED_ALERT = 15;

/** A linked calendar occurrence's CalendarEvent id. */
const feedEventId = (feedId: string, uid: string, start: number) => crypto.createHash("sha1").update(`${feedId}|${uid}|${start}`).digest("hex").slice(0, 16);

function safeParse(ics: string): IcsEvent[] {
  try {
    return parseIcs(ics);
  } catch {
    return [];
  }
}

/** One line per event for the model / briefing. */
export function describeEvents(events: CalendarEvent[], feeds: CalendarFeed[], now = Date.now()): string {
  const names = new Map<string, string>([[JARVIS_FEED_ID, JARVIS_CALENDAR_NAME], ...feeds.map((f) => [f.id, f.name] as [string, string])]);
  const day = (ms: number) => new Date(ms).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
  const time = (ms: number) => new Date(ms).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  return events
    .map((e) => {
      const when = e.allDay ? `${day(e.start)} (all day)` : `${day(e.start)} ${time(e.start)}${e.end && !e.due ? `–${time(e.end)}` : ""}`;
      const tag = e.due ? "DUE " : "";
      const past = !e.allDay && e.start < now ? " (earlier)" : "";
      return `${when}${past} — ${tag}${e.title}${e.location ? ` @ ${e.location}` : ""} [${names.get(e.feedId) ?? "calendar"}]`;
    })
    .join("\n");
}
