import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AlarmClock, Bell, ChevronLeft, ChevronRight, Copy, Download, Lock, MapPin, Plus, Repeat2, Smartphone, Timer, Trash2 } from "lucide-react";
import type { CalendarAlarmInfo, CalendarEvent, CalendarEventInput, CalendarRepeat } from "@jarvis/protocol";
import { Button, IconButton, Modal, Segmented, Select, Switch, TextArea, TextInput, cx } from "@/components/ui";
import { rpc, rpcSafe, toast, useJarvis } from "@/lib/store";
import { useNav } from "./Dashboard";

// ───────────────────────── Dates (the PC's local time) ─────────────────────────

const DAY = 86_400_000;
const sod = (d: Date | number) => {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
};
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const addMonths = (d: Date, n: number) => {
  const first = new Date(d.getFullYear(), d.getMonth() + n, 1);
  const last = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  return new Date(first.getFullYear(), first.getMonth(), Math.min(d.getDate(), last));
};
/** Weeks start on Monday, like the calendar Argus writes (WKST=MO). */
const weekStart = (d: Date) => addDays(sod(d), -((d.getDay() + 6) % 7));
const sameDay = (a: Date | number, b: Date | number) => sod(a).getTime() === sod(b).getTime();
const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const hm = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const fromInputs = (date: string, time: string): Date | null => {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const tm = /^(\d{1,2}):(\d{2})/.exec(time || "00:00");
  if (!dm || !tm) return null;
  return new Date(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]), Number(tm[1]), Number(tm[2]));
};
const timeText = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
/** The month grid's short time ("10am", "11:59pm"; a 24-hour clock stays "10:00"), so a title has room beside it. */
function chipTime(ms: number): string {
  const parts = new Intl.DateTimeFormat([], { hour: "numeric", minute: "2-digit" }).formatToParts(new Date(ms));
  const period = parts.find((p) => p.type === "dayPeriod")?.value.toLowerCase().replace(/[^a-z]/g, "");
  const hour = parts.find((p) => p.type === "hour")?.value;
  const minute = parts.find((p) => p.type === "minute")?.value;
  if (!period || !hour || !minute) return timeText(ms);
  return `${hour}${minute === "00" ? "" : `:${minute}`}${period}`;
}
const dayText = (d: Date, opts: Intl.DateTimeFormatOptions = { weekday: "short", day: "numeric", month: "short" }) => d.toLocaleDateString([], opts);
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MON_FIRST = [1, 2, 3, 4, 5, 6, 0];
const ORD = ["", "first", "second", "third", "fourth"];
const nthOf = (d: Date) => {
  const n = Math.ceil(d.getDate() / 7);
  return n >= 5 ? -1 : n;
};
const localZone = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return "";
  }
})();

/** End of an event for layout: all-day ends are the midnight after; a timed event without an end takes no time. */
const endOf = (e: CalendarEvent) => e.end ?? (e.allDay ? e.start + DAY : e.start);
const isJarvis = (e: CalendarEvent) => e.source === "jarvis" || e.feedId === "jarvis";

// ───────────────────────── Reminders and alarms Argus set (CalendarEvent.alarm) ─────────────────────────

const ALARM_KIND: Record<CalendarAlarmInfo["kind"], string> = {
  reminder: "Reminder",
  timer: "Timer",
  routine: "Routine",
  call: "Call",
  "phone-alarm": "Phone alarm",
  "phone-timer": "Phone timer",
};
const ALARM_STATE: Record<CalendarAlarmInfo["state"], string> = { pending: "", fired: "Went off", missed: "Missed", cancelled: "Cancelled", paused: "Paused" };
const isPhoneAlarm = (a: CalendarAlarmInfo) => a.kind === "phone-alarm" || a.kind === "phone-timer";
/** Its own name without the kind word ("Gym"), or the kind word when it has none ("Timer"). */
const alarmLabel = (a: CalendarAlarmInfo) => {
  const label = a.label.trim();
  return label && label.toLowerCase() !== ALARM_KIND[a.kind].toLowerCase() && !(a.kind === "timer" && /^timer$/i.test(label)) ? label : "";
};
/** "Phone alarm · Gym", "Timer". */
const alarmName = (a: CalendarAlarmInfo) => (alarmLabel(a) ? `${ALARM_KIND[a.kind]} · ${alarmLabel(a)}` : ALARM_KIND[a.kind]);
/** "Rang", "Went off", "Cancelled": nothing while it's still to come. */
const alarmState = (a: CalendarAlarmInfo) => (a.state === "fired" && isPhoneAlarm(a) ? "Rang" : ALARM_STATE[a.state]);
function AlarmIcon({ a, size }: { a: CalendarAlarmInfo; size: number }) {
  if (a.kind === "timer" || a.kind === "phone-timer") return <Timer size={size} aria-hidden="true" />;
  if (a.kind === "phone-alarm") return <AlarmClock size={size} aria-hidden="true" />;
  return <Bell size={size} aria-hidden="true" />;
}

function eventsOn(events: CalendarEvent[], day: Date): CalendarEvent[] {
  const a = day.getTime();
  const b = addDays(day, 1).getTime();
  return events
    .filter((e) => {
      const end = endOf(e);
      return end > e.start ? e.start < b && end > a : e.start >= a && e.start < b;
    })
    .sort((x, y) => Number(!!y.allDay) - Number(!!x.allDay) || x.start - y.start || x.title.localeCompare(y.title));
}

function spanText(e: CalendarEvent): string {
  if (e.allDay) {
    const last = addDays(sod(endOf(e)), -1);
    return sameDay(e.start, last) || last < new Date(e.start) ? `${dayText(new Date(e.start))}, all day` : `${dayText(new Date(e.start))} – ${dayText(last)}`;
  }
  if (e.due) return `Due ${dayText(new Date(e.start))}, ${timeText(e.start)}`;
  const s = `${dayText(new Date(e.start))}, ${timeText(e.start)}`;
  if (!e.end || e.end <= e.start) return s;
  return sameDay(e.start, e.end) ? `${s} – ${timeText(e.end)}` : `${s} – ${dayText(new Date(e.end))}, ${timeText(e.end)}`;
}

/** The time column in agenda rows, for the day being shown. */
function rowTime(e: CalendarEvent, day: Date): string {
  if (e.allDay) return "All day";
  if (e.due) return `Due ${timeText(e.start)}`;
  const startsToday = sameDay(e.start, day);
  const endsToday = !!e.end && e.end > e.start && sameDay(e.end, day);
  if (!startsToday) return endsToday ? `Until ${timeText(e.end!)}` : "All day";
  return e.end && e.end > e.start && endsToday ? `${timeText(e.start)} – ${timeText(e.end)}` : timeText(e.start);
}

export function describeRepeat(r: CalendarRepeat | undefined, start: Date): string {
  if (!r) return "";
  const every = (unit: string) => (r.interval && r.interval > 1 ? (r.interval === 2 ? `Every other ${unit}` : `Every ${r.interval} ${unit}s`) : "");
  let s: string;
  if (r.freq === "daily") s = every("day") || "Daily";
  else if (r.freq === "weekly") {
    const days = r.days?.length ? r.days : [start.getDay()];
    const names = MON_FIRST.filter((d) => days.includes(d)).map((d) => WEEKDAYS[d]);
    if (days.length === 5 && [1, 2, 3, 4, 5].every((d) => days.includes(d)) && !(r.interval && r.interval > 1)) s = "Every weekday";
    else s = `${every("week") || "Weekly"} on ${names.join(", ")}`;
  } else if (r.freq === "monthly") {
    const base = every("month") || "Monthly";
    s = r.nth ? `${base} on the ${r.nth === -1 ? "last" : ORD[r.nth]} ${WEEKDAYS[start.getDay()]}` : `${base} on day ${start.getDate()}`;
  } else s = every("year") || "Yearly";
  if (r.until) s += `, until ${dayText(fromInputs(r.until, "00:00") ?? start, { day: "numeric", month: "short", year: "numeric" })}`;
  else if (r.count) s += `, ${r.count} times`;
  return s;
}

const undoAction = (activityId?: string) =>
  activityId ? { action: { label: "Undo", run: () => void rpcSafe("activity.undo", { id: activityId }, "Couldn't undo that") } } : {};

function conflictBody(c: CalendarEvent[]): string | undefined {
  if (!c.length) return undefined;
  const list = c.slice(0, 3).map((e) => `${e.title} (${e.allDay ? "all day" : timeText(e.start)})`);
  return `Overlaps ${list.join(", ")}${c.length > 3 ? ` and ${c.length - 3} more` : ""}.`;
}

function download(filename: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/calendar;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

// ───────────────────────── Page ─────────────────────────

type CalView = "month" | "week" | "day";
const VIEW_KEY = "jarvis.calendar.view";
const readView = (): CalView => {
  try {
    const v = localStorage.getItem(VIEW_KEY);
    return v === "week" || v === "day" ? v : "month";
  } catch {
    return "month";
  }
};

type Dialog = { kind: "new"; start: Date; allDay?: boolean; copy?: CalendarEvent } | { kind: "edit"; event: CalendarEvent } | { kind: "feed"; event: CalendarEvent } | { kind: "alarm"; event: CalendarEvent };

function useNow(ms: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

export function CalendarView() {
  const conn = useJarvis((s) => s.conn);
  const rev = useJarvis((s) => s.calendarRev);
  const [view, setViewState] = useState<CalView>(readView);
  const [cursor, setCursor] = useState(() => sod(Date.now()));
  const [events, setEvents] = useState<CalendarEvent[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [exporting, setExporting] = useState(false);
  const now = useNow(30_000);
  const today = sod(now);
  const rootRef = useRef<HTMLDivElement>(null);

  const setView = (v: CalView) => {
    setViewState(v);
    try {
      localStorage.setItem(VIEW_KEY, v);
    } catch {
      /* ignore */
    }
  };

  const range = useMemo(() => {
    if (view === "month") {
      const from = weekStart(new Date(cursor.getFullYear(), cursor.getMonth(), 1));
      return { from, days: 42 };
    }
    if (view === "week") return { from: weekStart(cursor), days: 7 };
    return { from: sod(cursor), days: 1 };
  }, [view, cursor]);
  const fromMs = range.from.getTime();
  const toMs = addDays(range.from, range.days).getTime();

  // Only the newest request's reply is shown: paging quickly must not leave an older range's events up.
  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      // A day either side catches events that cross midnight into the range.
      const events = await rpc("calendar.events", { from: fromMs - DAY, to: toMs + DAY });
      if (seq !== loadSeq.current) return;
      setEvents(events);
      setError(null);
    } catch (e) {
      if (seq !== loadSeq.current) return;
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [fromMs, toMs]);

  useEffect(() => {
    if (conn !== "connected") return;
    void load();
  }, [conn, load, rev]);

  // Whether any calendar is linked, for the header's "Linked calendars" / "Link a calendar" (on a PC connected to a
  // main PC, the main PC's list, relayed).
  const go = useNav((s) => s.go);
  const [hasFeeds, setHasFeeds] = useState<boolean | null>(null);
  useEffect(() => {
    if (conn !== "connected") return;
    let stale = false;
    void rpc("calendar.feeds", {})
      .then((f) => !stale && setHasFeeds(f.length > 0))
      .catch(() => !stale && setHasFeeds(null));
    return () => {
      stale = true;
    };
  }, [conn, rev]);

  const step = (dir: 1 | -1) => setCursor((c) => (view === "month" ? addMonths(c, dir) : addDays(c, dir * (view === "week" ? 7 : 1))));
  const canEdit = conn === "connected";
  const newAt = (day: Date) => {
    if (!canEdit) return;
    const d = new Date(day);
    if (sameDay(d, now)) {
      // The next whole hour, today.
      const t = new Date(now);
      t.setMinutes(0, 0, 0);
      t.setHours(t.getHours() + 1);
      d.setHours(Math.min(t.getHours(), 23), 0, 0, 0);
    } else d.setHours(9, 0, 0, 0);
    setDialog({ kind: "new", start: d });
  };
  const open = (e: CalendarEvent) => setDialog(e.alarm ? { kind: "alarm", event: e } : isJarvis(e) && e.eventId ? { kind: "edit", event: e } : { kind: "feed", event: e });

  // Keyboard: arrows move the day, PageUp/PageDown the period, T today, M/W/D views, N new event, Enter opens the day.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
      if (dialog || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.closest("input, textarea, select, [contenteditable='true']") || t.closest('[role="radiogroup"]'))) return;
      if (!rootRef.current?.isConnected) return;
      const k = e.key;
      const move = (n: number) => {
        e.preventDefault();
        setCursor((c) => addDays(c, n));
      };
      if (k === "ArrowLeft") move(-1);
      else if (k === "ArrowRight") move(1);
      else if (k === "ArrowUp" && view !== "day") move(-7);
      else if (k === "ArrowDown" && view !== "day") move(7);
      else if (k === "PageUp") {
        e.preventDefault();
        step(-1);
      } else if (k === "PageDown") {
        e.preventDefault();
        step(1);
      } else if (k === "t" || k === "T") setCursor(sod(Date.now()));
      else if (k === "m" || k === "M") setView("month");
      else if (k === "w" || k === "W") setView("week");
      else if (k === "d" || k === "D") setView("day");
      else if (k === "n" || k === "N") {
        e.preventDefault();
        newAt(cursor);
      } else if (k === "Enter" && view !== "day" && !(t && t.closest("button, a"))) {
        e.preventDefault();
        setView("day");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // Keep the selected day cell focused as it moves, so the focus ring follows the arrows.
  useEffect(() => {
    const cell = rootRef.current?.querySelector<HTMLElement>(`[data-day="${ymd(cursor)}"]`);
    if (cell && rootRef.current?.contains(document.activeElement) && document.activeElement?.hasAttribute("data-day")) cell.focus();
  }, [cursor, view]);

  const exportIcs = async () => {
    setExporting(true);
    try {
      const r = await rpc("calendar.export", {});
      download(r.filename, r.ics);
    } catch (e) {
      toast({ title: "Couldn't export the calendar", body: e instanceof Error ? e.message : String(e), level: "error" });
    } finally {
      setExporting(false);
    }
  };

  const title =
    view === "month"
      ? cursor.toLocaleDateString([], { month: "long", year: "numeric" })
      : view === "week"
        ? (() => {
            const a = weekStart(cursor);
            const b = addDays(a, 6);
            return a.getMonth() === b.getMonth()
              ? `${a.getDate()} – ${b.toLocaleDateString([], { day: "numeric", month: "long", year: "numeric" })}`
              : `${dayText(a, { day: "numeric", month: "short" })} – ${dayText(b, { day: "numeric", month: "short", year: "numeric" })}`;
          })()
        : cursor.toLocaleDateString([], { weekday: "long", day: "numeric", month: "long", year: "numeric" });

  const list = events ?? [];
  return (
    <div className="page page--wide calendar" ref={rootRef}>
      <header className="page__head">
        <div>
          <h1 className="view-title">Calendar</h1>
          <p className="page__sub">Your events, your linked calendars (read-only), and the reminders and alarms Argus set.</p>
        </div>
        <div className="page__actions">
          {hasFeeds !== null && (
            <Button size="sm" variant="secondary" onClick={() => go("settings", "calendar")} title={hasFeeds ? "Settings → Linked calendars" : "Link a school or work calendar (.ics) so its events show up here and in your briefing"}>
              {hasFeeds ? "Linked calendars" : "Link a calendar"}
            </Button>
          )}
          <Button size="sm" variant="secondary" icon={<Download size={14} />} loading={exporting} disabled={!canEdit} onClick={() => void exportIcs()} title="Download Argus's calendar as an .ics file">
            Download .ics
          </Button>
          <Button size="sm" variant="primary" icon={<Plus size={14} />} disabled={!canEdit} onClick={() => newAt(cursor)} title="New event (N)">
            New event
          </Button>
        </div>
      </header>

      <div className="calendar__bar">
        <div className="calendar__nav">
          <IconButton size="sm" label={`Previous ${view} (PageUp)`} icon={<ChevronLeft size={16} />} onClick={() => step(-1)} />
          <Button size="sm" variant="secondary" onClick={() => setCursor(sod(Date.now()))} title="Today (T)">
            Today
          </Button>
          <IconButton size="sm" label={`Next ${view} (PageDown)`} icon={<ChevronRight size={16} />} onClick={() => step(1)} />
          <h2 className="calendar__title" aria-live="polite">
            {title}
          </h2>
        </div>
        <Segmented<CalView>
          size="sm"
          label="Calendar view"
          value={view}
          onChange={setView}
          options={[
            { value: "month", label: "Month", hint: "M" },
            { value: "week", label: "Week", hint: "W" },
            { value: "day", label: "Day", hint: "D" },
          ]}
        />
      </div>

      {error && events == null ? (
        <div className="calendar__error" role="alert">
          <span>Couldn't load the calendar: {error}</span>
          <Button size="sm" variant="secondary" onClick={() => void load()}>
            Try again
          </Button>
        </div>
      ) : view === "month" ? (
        <MonthGrid from={range.from} month={cursor.getMonth()} cursor={cursor} today={today} events={list} loading={events == null} onPick={setCursor} onOpenDay={(d) => (setCursor(d), setView("day"))} onNew={newAt} onOpen={open} />
      ) : (
        <Agenda
          days={Array.from({ length: range.days }, (_, i) => addDays(range.from, i))}
          single={view === "day"}
          cursor={cursor}
          now={now}
          events={list}
          loading={events == null}
          onPick={setCursor}
          onOpenDay={(d) => (setCursor(d), setView("day"))}
          onNew={newAt}
          onOpen={open}
        />
      )}


      {dialog && (
        <EventDialog
          key={dialog.kind === "new" ? `new-${dialog.start.getTime()}-${dialog.copy?.id ?? ""}` : dialog.event.id}
          dialog={dialog}
          onClose={() => setDialog(null)}
          onCopy={(e) => setDialog({ kind: "new", start: new Date(e.start), allDay: e.allDay, copy: e })}
          onSaved={() => void load()}
        />
      )}
    </div>
  );
}

// ───────────────────────── Month ─────────────────────────

function EventChip({ e, onOpen, compact }: { e: CalendarEvent; onOpen: (e: CalendarEvent) => void; compact?: boolean }) {
  if (e.alarm) return <AlarmChip e={e} a={e.alarm} onOpen={onOpen} compact={compact} />;
  const feed = !isJarvis(e);
  return (
    <button
      type="button"
      className={cx("cal-chip", feed ? "is-feed" : "is-jarvis", e.allDay && "is-allday", e.due && "is-due")}
      title={`${e.title} · ${spanText(e)}${feed ? ` · ${e.calendarName ?? "Linked calendar"} (read-only)` : ""}`}
      onClick={(ev) => {
        ev.stopPropagation();
        onOpen(e);
      }}
      onDoubleClick={(ev) => ev.stopPropagation()}
    >
      {!e.allDay && !compact && <span className="cal-chip__time num">{chipTime(e.start)}</span>}
      <span className="cal-chip__title">{e.title}</span>
      {feed && <Lock size={10} className="cal-chip__lock" aria-label="Read-only" />}
    </button>
  );
}

/** A reminder or alarm in the month grid: its icon where an event has its dot, quieter text, no lock. */
function AlarmChip({ e, a, onOpen, compact }: { e: CalendarEvent; a: CalendarAlarmInfo; onOpen: (e: CalendarEvent) => void; compact?: boolean }) {
  return (
    <button
      type="button"
      className={cx("cal-chip", "is-alarm", `is-${a.state}`)}
      title={[alarmName(a), timeText(e.start), a.device, alarmState(a)].filter(Boolean).join(" · ")}
      onClick={(ev) => {
        ev.stopPropagation();
        onOpen(e);
      }}
      onDoubleClick={(ev) => ev.stopPropagation()}
    >
      <span className="cal-chip__icon">
        <AlarmIcon a={a} size={10} />
      </span>
      {!compact && <span className="cal-chip__time num">{chipTime(e.start)}</span>}
      <span className="cal-chip__title">{alarmLabel(a) || ALARM_KIND[a.kind]}</span>
    </button>
  );
}

function MonthGrid(p: {
  from: Date;
  month: number;
  cursor: Date;
  today: Date;
  events: CalendarEvent[];
  loading: boolean;
  onPick: (d: Date) => void;
  onOpenDay: (d: Date) => void;
  onNew: (d: Date) => void;
  onOpen: (e: CalendarEvent) => void;
}) {
  const weeks = Array.from({ length: 6 }, (_, w) => Array.from({ length: 7 }, (_, i) => addDays(p.from, w * 7 + i)));
  const MAX = 3;
  return (
    <div className={cx("cal-month", p.loading && "is-loading")} role="grid" aria-label="Month">
      <div className="cal-month__head" role="row">
        {MON_FIRST.map((d) => (
          <div key={d} role="columnheader" className="cal-month__wd">
            {WEEKDAYS[d]}
          </div>
        ))}
      </div>
      {weeks.map((w) => (
        <div key={ymd(w[0]!)} className="cal-month__week" role="row">
          {w.map((d) => {
            // Real events take the few lines a day has; reminders and alarms Argus set come after them.
            const list = eventsOn(p.events, d).sort((x, y) => Number(!!x.alarm) - Number(!!y.alarm));
            const selected = sameDay(d, p.cursor);
            const isToday = sameDay(d, p.today);
            return (
              <div
                key={ymd(d)}
                role="gridcell"
                data-day={ymd(d)}
                tabIndex={selected ? 0 : -1}
                aria-selected={selected}
                aria-current={isToday ? "date" : undefined}
                aria-label={`${d.toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" })}${list.length ? `, ${list.length} event${list.length > 1 ? "s" : ""}` : ""}`}
                className={cx("cal-day", d.getMonth() !== p.month && "is-other", selected && "is-selected", isToday && "is-today", (d.getDay() === 0 || d.getDay() === 6) && "is-weekend")}
                onClick={() => p.onPick(d)}
                onDoubleClick={() => p.onNew(d)}
              >
                <button type="button" className="cal-day__num num" tabIndex={-1} onClick={(e) => (e.stopPropagation(), p.onOpenDay(d))} title="Open this day">
                  {d.getDate()}
                </button>
                <div className="cal-day__events">
                  {list.slice(0, list.length > MAX ? MAX - 1 : MAX).map((e) => (
                    <EventChip key={e.id} e={e} onOpen={p.onOpen} />
                  ))}
                  {list.length > MAX && (
                    <button type="button" className="cal-day__more" onClick={(e) => (e.stopPropagation(), p.onOpenDay(d))}>
                      +{list.length - MAX + 1} more
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

// ───────────────────────── Week / day agenda ─────────────────────────

function Agenda(p: {
  days: Date[];
  single: boolean;
  cursor: Date;
  now: number;
  events: CalendarEvent[];
  loading: boolean;
  onPick: (d: Date) => void;
  onOpenDay: (d: Date) => void;
  onNew: (d: Date) => void;
  onOpen: (e: CalendarEvent) => void;
}) {
  return (
    <div className={cx("cal-agenda", p.single && "is-single", p.loading && "is-loading")}>
      {p.days.map((d) => {
        const list = eventsOn(p.events, d);
        const isToday = sameDay(d, p.now);
        const selected = sameDay(d, p.cursor);
        // The now line goes before the first timed event that hasn't started yet.
        const nowAt = isToday ? list.findIndex((e) => !e.allDay && e.start > p.now) : -2;
        const nowIndex = nowAt === -1 ? list.length : nowAt;
        return (
          <section
            key={ymd(d)}
            data-day={ymd(d)}
            tabIndex={selected ? 0 : -1}
            className={cx("cal-aday", isToday && "is-today", selected && !p.single && "is-selected")}
            aria-current={isToday ? "date" : undefined}
            aria-label={d.toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" })}
            onClick={() => p.onPick(d)}
          >
            <header className="cal-aday__head">
              {p.single ? (
                <span className="cal-aday__label">{isToday ? "Today" : d.toLocaleDateString([], { weekday: "long" })}</span>
              ) : (
                <button type="button" className="cal-aday__label" onClick={(e) => (e.stopPropagation(), p.onOpenDay(d))}>
                  <span className="cal-aday__wd">{WEEKDAYS[d.getDay()]}</span>
                  <span className="cal-aday__date num">{d.getDate()}</span>
                  {isToday && <span className="cal-aday__today">Today</span>}
                </button>
              )}
              <IconButton size="sm" label={`New event on ${dayText(d)}`} icon={<Plus size={14} />} onClick={(e) => (e.stopPropagation(), p.onNew(d))} />
            </header>
            {list.length === 0 ? (
              <>
                {isToday && <NowLine now={p.now} />}
                <p className="cal-aday__empty">{p.loading ? "" : "Nothing planned"}</p>
              </>
            ) : (
              <ul className="cal-aday__list" role="list">
                {list.map((e, i) => (
                  <AgendaRow key={e.id} e={e} day={d} now={p.now} before={isToday && i === nowIndex ? <NowLine now={p.now} /> : null} onOpen={p.onOpen} />
                ))}
                {isToday && nowIndex === list.length && (
                  <li className="cal-now-li">
                    <NowLine now={p.now} />
                  </li>
                )}
              </ul>
            )}
          </section>
        );
      })}
    </div>
  );
}

function NowLine({ now }: { now: number }) {
  return (
    <div className="cal-now" role="presentation">
      <span className="cal-now__time num">{timeText(now)}</span>
    </div>
  );
}

function AgendaRow({ e, day, now, before, onOpen }: { e: CalendarEvent; day: Date; now: number; before: ReactNode; onOpen: (e: CalendarEvent) => void }) {
  if (e.alarm) return <AlarmRow e={e} a={e.alarm} day={day} before={before} onOpen={onOpen} />;
  const feed = !isJarvis(e);
  const past = !e.allDay && Math.max(e.end ?? e.start, e.start) < now;
  return (
    <>
      {before && <li className="cal-now-li">{before}</li>}
      <li>
        <button type="button" className={cx("cal-row", feed ? "is-feed" : "is-jarvis", e.due && "is-due", past && "is-past")} onClick={(ev) => (ev.stopPropagation(), onOpen(e))}>
          <span className="cal-row__time num">{rowTime(e, day)}</span>
          <span className="cal-row__main">
            <span className="cal-row__title">{e.title}</span>
            <span className="cal-row__meta">
              {e.location && (
                <span>
                  <MapPin size={11} /> {e.location}
                </span>
              )}
              {e.repeat && (
                <span>
                  <Repeat2 size={11} /> {describeRepeat(e.repeat, new Date(e.start))}
                </span>
              )}
              {feed && (
                <span>
                  <Lock size={11} /> {e.calendarName ?? "Linked calendar"}
                </span>
              )}
            </span>
          </span>
        </button>
      </li>
    </>
  );
}

/** A reminder or alarm in the agenda: the same row without an event's bar and tint, dimmer once it's gone by. */
function AlarmRow({ e, a, day, before, onOpen }: { e: CalendarEvent; a: CalendarAlarmInfo; day: Date; before: ReactNode; onOpen: (e: CalendarEvent) => void }) {
  const state = alarmState(a);
  return (
    <>
      {before && <li className="cal-now-li">{before}</li>}
      <li>
        <button type="button" className={cx("cal-row", "is-alarm", `is-${a.state}`)} onClick={(ev) => (ev.stopPropagation(), onOpen(e))}>
          <span className="cal-row__time num">{rowTime(e, day)}</span>
          <span className="cal-row__main">
            <span className="cal-row__title">
              <AlarmIcon a={a} size={12} /> {alarmName(a)}
            </span>
            <span className="cal-row__meta">
              {a.device && (
                <span>
                  <Smartphone size={11} /> {a.device}
                </span>
              )}
              {a.trigger && <span>{a.trigger.charAt(0).toUpperCase() + a.trigger.slice(1)}</span>}
              {a.repeat && (
                <span>
                  <Repeat2 size={11} /> {a.repeat.charAt(0).toUpperCase() + a.repeat.slice(1)}
                </span>
              )}
              {state && <span>{state}</span>}
            </span>
          </span>
        </button>
      </li>
    </>
  );
}

// ───────────────────────── Create / edit ─────────────────────────

type RepeatKind = "none" | "daily" | "weekdays" | "weekly" | "biweekly" | "monthly" | "monthlyNth" | "yearly" | "custom";
type Scope = "one" | "following" | "all";

interface Draft {
  title: string;
  allDay: boolean;
  startDate: string;
  startTime: string;
  endDate: string;
  endTime: string;
  repeat: RepeatKind;
  days: number[];
  ends: "never" | "until" | "count";
  until: string;
  count: string;
  location: string;
  alert: string;
  notes: string;
}

const ALERTS: { value: string; label: string }[] = [
  { value: "none", label: "No alert" },
  { value: "0", label: "At the start" },
  { value: "5", label: "5 minutes before" },
  { value: "10", label: "10 minutes before" },
  { value: "15", label: "15 minutes before" },
  { value: "30", label: "30 minutes before" },
  { value: "60", label: "1 hour before" },
  { value: "120", label: "2 hours before" },
  { value: "1440", label: "1 day before" },
];

function repeatKindOf(r: CalendarRepeat | undefined): RepeatKind {
  if (!r) return "none";
  const iv = r.interval ?? 1;
  if (r.freq === "daily") return iv === 1 ? "daily" : "custom";
  if (r.freq === "weekly") {
    const days = r.days ?? [];
    if (iv === 1 && days.length === 5 && [1, 2, 3, 4, 5].every((d) => days.includes(d))) return "weekdays";
    return iv === 1 ? "weekly" : iv === 2 ? "biweekly" : "custom";
  }
  if (r.freq === "monthly") return iv === 1 ? (r.nth ? "monthlyNth" : "monthly") : "custom";
  return iv === 1 ? "yearly" : "custom";
}

function draftFrom(e: CalendarEvent | undefined, start: Date, allDay: boolean): Draft {
  const s = new Date(e?.start ?? start.getTime());
  const isAllDay = e ? !!e.allDay : allDay;
  const endMs = e ? (e.end && e.end > e.start ? e.end : isAllDay ? addDays(sod(s), 1).getTime() : e.start + 3600_000) : isAllDay ? addDays(sod(s), 1).getTime() : s.getTime() + 3600_000;
  const end = new Date(endMs);
  // All-day ends are exclusive in storage; the form shows the last day.
  const endDay = isAllDay ? addDays(sod(end), -1) : end;
  const r = e?.repeat;
  const alerts = e?.alerts;
  return {
    title: e?.title ?? "",
    allDay: isAllDay,
    startDate: ymd(s),
    startTime: isAllDay ? "09:00" : hm(s),
    endDate: ymd(endDay < sod(s) ? sod(s) : endDay),
    endTime: isAllDay ? "10:00" : hm(end),
    repeat: repeatKindOf(r),
    days: r?.freq === "weekly" && r.days?.length ? r.days : [s.getDay()],
    ends: r?.until ? "until" : r?.count ? "count" : "never",
    until: r?.until ?? ymd(addMonths(s, 3)),
    count: String(r?.count ?? 10),
    location: e?.location ?? "",
    // A copy of a linked event, or a new timed one, gets the usual 15 minutes.
    alert: alerts ? (alerts.length ? String(alerts[0]) : "none") : isAllDay ? "none" : "15",
    notes: e?.notes ?? "",
  };
}

function buildRepeat(d: Draft, start: Date, original: CalendarRepeat | undefined): CalendarRepeat | null {
  let r: CalendarRepeat;
  switch (d.repeat) {
    case "none":
      return null;
    case "daily":
      r = { freq: "daily" };
      break;
    case "weekdays":
      r = { freq: "weekly", days: [1, 2, 3, 4, 5] };
      break;
    case "weekly":
    case "biweekly":
      r = { freq: "weekly", days: d.days.length ? [...d.days].sort() : [start.getDay()], ...(d.repeat === "biweekly" ? { interval: 2 } : {}) };
      break;
    case "monthly":
      r = { freq: "monthly" };
      break;
    case "monthlyNth":
      r = { freq: "monthly", nth: nthOf(start) };
      break;
    case "yearly":
      r = { freq: "yearly" };
      break;
    case "custom": {
      const { until: _u, count: _c, ...rest } = original ?? { freq: "daily" };
      r = { ...rest };
      break;
    }
  }
  if (d.ends === "until" && /^\d{4}-\d{2}-\d{2}$/.test(d.until)) r.until = d.until;
  else if (d.ends === "count" && Number(d.count) >= 1) r.count = Math.min(999, Math.floor(Number(d.count)));
  return r;
}

const sameRepeat = (a: CalendarRepeat | null | undefined, b: CalendarRepeat | null | undefined) => {
  const norm = (r: CalendarRepeat | null | undefined) =>
    r ? JSON.stringify({ f: r.freq, i: r.interval ?? 1, d: r.freq === "weekly" ? [...(r.days ?? [])].sort() : [], n: r.nth ?? 0, u: r.until ?? "", c: r.count ?? 0 }) : "";
  return norm(a) === norm(b);
};

function times(d: Draft): { start: Date; end: Date } | null {
  if (d.allDay) {
    const s = fromInputs(d.startDate, "00:00");
    const last = fromInputs(d.endDate, "00:00");
    if (!s || !last) return null;
    return { start: s, end: addDays(last < s ? s : last, 1) };
  }
  const s = fromInputs(d.startDate, d.startTime);
  const e = fromInputs(d.endDate, d.endTime);
  return s && e ? { start: s, end: e } : null;
}

function EventDialog({ dialog, onClose, onCopy, onSaved }: { dialog: Dialog; onClose: () => void; onCopy: (e: CalendarEvent) => void; onSaved: () => void }) {
  if (dialog.kind === "feed") return <FeedDetails e={dialog.event} onClose={onClose} onCopy={() => onCopy(dialog.event)} />;
  if (dialog.kind === "alarm") return <AlarmDetails e={dialog.event} onClose={onClose} onChanged={onSaved} />;
  return <EventEditor dialog={dialog} onClose={onClose} onSaved={onSaved} />;
}

function FeedDetails({ e, onClose, onCopy }: { e: CalendarEvent; onClose: () => void; onCopy: () => void }) {
  return (
    <Modal
      open
      onClose={onClose}
      title={e.title}
      width={460}
      footer={
        <>
          <Button onClick={onClose}>
            Close
          </Button>
          <Button variant="primary" icon={<Copy size={14} />} onClick={onCopy} data-autofocus>
            Add an Argus copy
          </Button>
        </>
      }
    >
      <dl className="cal-details">
        <dt>When</dt>
        <dd>{spanText(e)}</dd>
        {e.location && (
          <>
            <dt>Where</dt>
            <dd>{e.location}</dd>
          </>
        )}
        <dt>Calendar</dt>
        <dd>
          <Lock size={12} /> {e.calendarName ?? "Linked calendar"}, read-only
        </dd>
        {e.notes && (
          <>
            <dt>Notes</dt>
            <dd className="cal-details__notes">{e.notes}</dd>
          </>
        )}
      </dl>
      <p className="cal-details__hint">Linked calendars can be read but not changed here. An Argus copy can be edited, and gets alerts.</p>
    </Modal>
  );
}

/** What a reminder or alarm is and, while it's still to come, a way to cancel it where it lives. */
function AlarmDetails({ e, onClose, onChanged }: { e: CalendarEvent; onClose: () => void; onChanged: () => void }) {
  const a = e.alarm!;
  const [busy, setBusy] = useState(false);
  const canCancel = a.state === "pending" || a.state === "paused";
  const phone = isPhoneAlarm(a);
  const noun = ALARM_KIND[a.kind].toLowerCase();
  const cancel = async () => {
    setBusy(true);
    try {
      if (phone) {
        const r = await rpc("alarms.cancel", { id: a.id });
        toast({ title: `Cancelled the ${noun}`, body: r.text, level: "info" });
      } else {
        const r = await rpc("timers.cancel", { id: a.id });
        toast({ title: alarmLabel(a) ? `Cancelled “${alarmLabel(a)}”` : `Cancelled the ${noun}`, level: "info", ...undoAction(r.activityId) }, 6000);
      }
      onChanged();
      onClose();
    } catch (err) {
      toast({ title: `Couldn't cancel the ${noun}`, body: err instanceof Error ? err.message : String(err), level: "error" });
    } finally {
      setBusy(false);
    }
  };
  const state = alarmState(a);
  return (
    <Modal
      open
      onClose={onClose}
      title={alarmName(a)}
      width={460}
      footer={
        <>
          {canCancel && (
            <Button className="cal-editor__delete" icon={<Trash2 size={14} />} loading={busy} onClick={() => void cancel()}>
              Cancel {noun}
            </Button>
          )}
          <Button variant="primary" onClick={onClose} data-autofocus>
            Close
          </Button>
        </>
      }
    >
      <dl className="cal-details">
        <dt>When</dt>
        <dd>{a.trigger ? `${spanText(e)}, ${a.trigger}` : spanText(e)}</dd>
        {a.repeat && (
          <>
            <dt>Repeats</dt>
            <dd>{a.repeat.charAt(0).toUpperCase() + a.repeat.slice(1)}</dd>
          </>
        )}
        {a.device && (
          <>
            <dt>Phone</dt>
            <dd>{a.device}</dd>
          </>
        )}
        {state && (
          <>
            <dt>Status</dt>
            <dd>{state}</dd>
          </>
        )}
        {e.notes && (
          <>
            <dt>Notes</dt>
            <dd className="cal-details__notes">{e.notes}</dd>
          </>
        )}
      </dl>
      {/* A phone alarm's notes (from core) already say it rings only on the phone: don't say it twice. */}
      {!(phone && e.notes) && (
        <p className="cal-details__hint">
          {phone ? "In the phone's clock app: it rings there only, never on this PC." : "Set by Argus. It goes off once, as itself: the calendar never alerts for it again."}
        </p>
      )}
    </Modal>
  );
}

function EventEditor({ dialog, onClose, onSaved }: { dialog: Exclude<Dialog, { kind: "feed" | "alarm" }>; onClose: () => void; onSaved: () => void }) {
  const editing = dialog.kind === "edit" ? dialog.event : undefined;
  const source = editing ?? (dialog.kind === "new" ? dialog.copy : undefined);
  const initial = useMemo(
    () => draftFrom(source && dialog.kind === "new" ? { ...source, alerts: undefined, repeat: undefined } : source, dialog.kind === "new" ? dialog.start : new Date(), dialog.kind === "new" ? !!dialog.allDay : false),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const [d, setD] = useState<Draft>(initial);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState<null | "save" | "delete">(null);
  const [err, setErr] = useState<string | null>(null);
  const set = (patch: Partial<Draft>) => {
    setErr(null);
    setD((cur) => ({ ...cur, ...patch }));
  };

  const t = times(d);
  const startDate = t?.start ?? new Date();
  const repeat = buildRepeat(d, startDate, editing?.repeat);
  const repeatChanged = !!editing && !sameRepeat(repeat, editing.repeat);
  const recurring = !!editing?.repeat;
  const invalid = !d.title.trim() ? "Give it a title." : !t ? "Check the date and time." : t.end <= t.start ? "The end is before the start." : null;

  // Moving the start keeps the length.
  const moveStart = (patch: Partial<Pick<Draft, "startDate" | "startTime">>) => {
    const before = times(d);
    const next = { ...d, ...patch };
    const after = times(next);
    if (before && after && before.end > before.start) {
      const len = before.end.getTime() - before.start.getTime();
      if (next.allDay) {
        const lastDay = addDays(new Date(after.start.getTime() + len), -1);
        next.endDate = ymd(lastDay);
      } else {
        const e = new Date(after.start.getTime() + len);
        next.endDate = ymd(e);
        next.endTime = hm(e);
      }
    }
    if (patch.startDate && (next.repeat === "weekly" || next.repeat === "biweekly") && next.days.length === 1) {
      const s = fromInputs(next.startDate, "00:00");
      if (s) next.days = [s.getDay()];
    }
    setErr(null);
    setD(next);
  };

  const input = (): CalendarEventInput | null => {
    if (!t) return null;
    const alerts = d.alert === "none" ? [] : [Number(d.alert)];
    return {
      title: d.title.trim(),
      start: t.start.getTime(),
      end: t.end.getTime(),
      allDay: d.allDay,
      location: d.location.trim(),
      notes: d.notes.trim(),
      alerts,
      repeat,
    };
  };

  /** Only what changed, so "all occurrences" doesn't overwrite fields that differ on moved ones. */
  const changes = (): CalendarEventInput | null => {
    const full = input();
    if (!full || !editing) return full;
    const ch: CalendarEventInput = {};
    if (full.title !== editing.title) ch.title = full.title;
    if (!!full.allDay !== !!editing.allDay) ch.allDay = full.allDay;
    if (full.start !== editing.start || ch.allDay !== undefined) ch.start = full.start;
    const curEnd = editing.end ?? (editing.allDay ? addDays(sod(editing.start), 1).getTime() : editing.start + 3600_000);
    if (full.end !== curEnd || ch.allDay !== undefined || ch.start !== undefined) ch.end = full.end;
    if ((full.location ?? "") !== (editing.location ?? "")) ch.location = full.location;
    if ((full.notes ?? "") !== (editing.notes ?? "")) ch.notes = full.notes;
    const curAlert = editing.alerts?.length ? String(editing.alerts[0]) : "none";
    if (d.alert !== curAlert) ch.alerts = full.alerts;
    if (repeatChanged) ch.repeat = full.repeat ?? null;
    return ch;
  };

  const report = (verb: string, title: string, conflicts: CalendarEvent[], activityId?: string) => {
    const body = conflictBody(conflicts);
    toast({ title: `${verb} ${title}`, ...(body ? { body } : {}), level: body ? "warning" : "success", ...undoAction(activityId) }, body ? 7000 : 4200);
  };

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
      onSaved();
      onClose();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setAsking(null);
    } finally {
      setBusy(false);
    }
  };

  const save = (scope?: Scope) => {
    if (invalid) {
      setErr(invalid);
      return;
    }
    if (!editing) {
      const ev = input()!;
      void run(async () => {
        const r = await rpc("calendar.create", { event: ev });
        report("Added", r.event.title, r.conflicts, r.activityId);
      });
      return;
    }
    const ch = changes()!;
    if (!Object.keys(ch).length) {
      onClose();
      return;
    }
    if (recurring && !scope) {
      setAsking("save");
      return;
    }
    void run(async () => {
      const r = await rpc("calendar.update", { eventId: editing.eventId!, ...(editing.occurrence !== undefined ? { occurrence: editing.occurrence } : {}), ...(scope ? { scope } : {}), changes: ch });
      report("Changed", r.event?.title ?? d.title.trim(), r.conflicts, r.activityId);
    });
  };

  const remove = (scope?: Scope) => {
    if (!editing) return;
    if (recurring && !scope) {
      setAsking("delete");
      return;
    }
    void run(async () => {
      const r = await rpc("calendar.delete", { eventId: editing.eventId!, ...(editing.occurrence !== undefined ? { occurrence: editing.occurrence } : {}), ...(scope ? { scope } : {}) });
      toast({ title: `Deleted ${editing.title}`, level: "info", ...undoAction(r.activityId) }, 6000);
    });
  };

  const footer = asking ? (
    <>
      <Button key="back" onClick={() => setAsking(null)} disabled={busy}>
        Back
      </Button>
      {!(asking === "save" && repeatChanged) && (
        <Button variant={asking === "delete" ? "danger" : "secondary"} loading={busy} onClick={() => (asking === "save" ? save("one") : remove("one"))} data-autofocus>
          This event
        </Button>
      )}
      <Button variant={asking === "delete" ? "danger" : "secondary"} disabled={busy} onClick={() => (asking === "save" ? save("following") : remove("following"))}>
        This and following
      </Button>
      <Button variant={asking === "delete" ? "danger" : "primary"} disabled={busy} onClick={() => (asking === "save" ? save("all") : remove("all"))}>
        All events
      </Button>
    </>
  ) : (
    <>
      {editing && (
        <Button key="delete" className="cal-editor__delete" icon={<Trash2 size={14} />} disabled={busy} onClick={() => remove()}>
          Delete
        </Button>
      )}
      <Button onClick={onClose} disabled={busy}>
        Cancel
      </Button>
      <Button variant="primary" loading={busy} onClick={() => save()} disabled={!!invalid}>
        {editing ? "Save" : "Add"}
      </Button>
    </>
  );

  const startForLabels = fromInputs(d.startDate, "00:00") ?? new Date();
  const zoneNote = editing?.tz && localZone && editing.tz !== localZone ? editing.tz : null;

  return (
    <Modal open onClose={onClose} title={editing ? "Edit event" : dialog.kind === "new" && dialog.copy ? "Add an Argus copy" : "New event"} width={520} footer={footer}>
      {asking ? (
        <div className="cal-scope">
          <p className="cal-scope__q">{asking === "delete" ? `Delete “${editing!.title}”, which repeats?` : `“${editing!.title}” repeats. Change which events?`}</p>
          {asking === "save" && repeatChanged && <p className="cal-scope__note">A new repeat applies to the series, so it can't be set on one event.</p>}
          {err && (
            <p className="field-error" role="alert">
              {err}
            </p>
          )}
        </div>
      ) : (
        <form
          className="cal-editor"
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          <TextInput aria-label="Title" placeholder="Title" value={d.title} onChange={(e) => set({ title: e.target.value })} data-autofocus autoFocus maxLength={200} />
          <div className="cal-editor__row">
            <span className="cal-editor__label">All day</span>
            <Switch checked={d.allDay} onChange={(v) => set({ allDay: v })} label="All day" />
          </div>
          <div className="cal-editor__times">
            <label className="cal-editor__pair">
              <span className="cal-editor__label">Starts</span>
              <input type="date" className="act-form__input" value={d.startDate} onChange={(e) => moveStart({ startDate: e.target.value })} required />
              {!d.allDay && <input type="time" className="act-form__input" value={d.startTime} onChange={(e) => moveStart({ startTime: e.target.value })} required />}
            </label>
            <label className="cal-editor__pair">
              <span className="cal-editor__label">Ends</span>
              <input type="date" className="act-form__input" value={d.endDate} min={d.startDate} onChange={(e) => set({ endDate: e.target.value })} required />
              {!d.allDay && <input type="time" className="act-form__input" value={d.endTime} onChange={(e) => set({ endTime: e.target.value })} required />}
            </label>
          </div>
          {zoneNote && <p className="cal-editor__hint">Shown in your time zone. The event keeps {zoneNote}.</p>}

          <div className="cal-editor__grid">
            <div className="cal-editor__sel">
              <Repeat2 size={14} aria-hidden="true" />
              <Select aria-label="Repeat" value={d.repeat} onChange={(e) => set({ repeat: e.target.value as RepeatKind })}>
                <option value="none">Doesn't repeat</option>
                <option value="daily">Daily</option>
                <option value="weekdays">Every weekday (Mon–Fri)</option>
                <option value="weekly">Weekly</option>
                <option value="biweekly">Every 2 weeks</option>
                <option value="monthly">Monthly on day {startForLabels.getDate()}</option>
                <option value="monthlyNth">
                  Monthly on the {nthOf(startForLabels) === -1 ? "last" : ORD[nthOf(startForLabels)]} {WEEKDAYS[startForLabels.getDay()]}
                </option>
                <option value="yearly">Yearly on {dayText(startForLabels, { day: "numeric", month: "long" })}</option>
                {d.repeat === "custom" && <option value="custom">{describeRepeat(editing?.repeat, startForLabels)}</option>}
              </Select>
            </div>
            <div className="cal-editor__sel">
              <Bell size={14} aria-hidden="true" />
              <Select aria-label="Alert" value={d.alert} onChange={(e) => set({ alert: e.target.value })}>
                {ALERTS.map((a) => (
                  <option key={a.value} value={a.value}>
                    {d.allDay && a.value !== "none" && a.value !== "1440" ? `${a.label} 9:00` : a.label}
                  </option>
                ))}
                {!ALERTS.some((a) => a.value === d.alert) && <option value={d.alert}>{d.alert} minutes before</option>}
              </Select>
            </div>
          </div>

          {(d.repeat === "weekly" || d.repeat === "biweekly") && (
            <div className="act-form__days" role="group" aria-label="Repeat on">
              {MON_FIRST.map((i) => (
                <button
                  key={i}
                  type="button"
                  aria-pressed={d.days.includes(i)}
                  className={cx("day-pill", d.days.includes(i) && "is-on")}
                  onClick={() => set({ days: d.days.includes(i) ? (d.days.length > 1 ? d.days.filter((x) => x !== i) : d.days) : [...d.days, i] })}
                >
                  {WEEKDAYS[i]}
                </button>
              ))}
            </div>
          )}
          {d.repeat !== "none" && (
            <div className="cal-editor__ends">
              <span className="cal-editor__label">Ends</span>
              <Segmented<Draft["ends"]>
                size="sm"
                label="Repeat ends"
                value={d.ends}
                onChange={(v) => set({ ends: v })}
                options={[
                  { value: "never", label: "Never" },
                  { value: "until", label: "On" },
                  { value: "count", label: "After" },
                ]}
              />
              {d.ends === "until" && <input type="date" aria-label="Last day" className="act-form__input" value={d.until} min={d.startDate} onChange={(e) => set({ until: e.target.value })} />}
              {d.ends === "count" && (
                <span className="cal-editor__count">
                  <input type="number" aria-label="Times" className="act-form__input" min={1} max={999} value={d.count} onChange={(e) => set({ count: e.target.value })} />
                  times
                </span>
              )}
            </div>
          )}

          <TextInput aria-label="Location" placeholder="Location" icon={<MapPin size={14} />} value={d.location} onChange={(e) => set({ location: e.target.value })} maxLength={300} />
          <TextArea aria-label="Notes" placeholder="Notes" rows={3} value={d.notes} onChange={(e) => set({ notes: e.target.value })} maxLength={4000} />
          {(err || (invalid && d.title.trim() && invalid !== "Give it a title.")) && (
            <p className="field-error" role="alert">
              {err ?? invalid}
            </p>
          )}
          {/* Enter in a text field submits. */}
          <button type="submit" hidden aria-hidden="true" tabIndex={-1} />
        </form>
      )}
    </Modal>
  );
}
