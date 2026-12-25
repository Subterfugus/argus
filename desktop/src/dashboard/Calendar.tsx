import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { AlarmClock, Bell, Check, ChevronLeft, ChevronRight, Copy, Download, Layers, Link2, Lock, MapPin, Plus, Repeat2, Settings2, Timer, Trash2, X } from "lucide-react";
import type { CalendarAlarmInfo, CalendarEvent, CalendarEventInput, CalendarFeed, CalendarRepeat } from "@jarvis/protocol";
import { Button, IconButton, Modal, Segmented, Select, Switch, TextArea, TextInput, cx } from "@/components/ui";
import { rpc, rpcSafe, toast, useJarvis } from "@/lib/store";
import { addDays, allDaySpans, endOf, eventsOn, minuteOfDay, monthRange, sameDay, slotTime, sod, timedBlocks, weekStart } from "./calendarLayout";
import { useLook } from "@/looks/look";
import { useNav } from "./Dashboard";
import "@/styles/calendar.css";

// ───────────────────────── Dates (the PC's local time) ─────────────────────────

const DAY = 86_400_000;
const addMonths = (d: Date, n: number) => {
  const first = new Date(d.getFullYear(), d.getMonth() + n, 1);
  const last = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  return new Date(first.getFullYear(), first.getMonth(), Math.min(d.getDate(), last));
};
const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const hm = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const fromInputs = (date: string, time: string): Date | null => {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const tm = /^(\d{1,2}):(\d{2})/.exec(time || "00:00");
  if (!dm || !tm) return null;
  return new Date(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]), Number(tm[1]), Number(tm[2]));
};
const shortTime = new Intl.DateTimeFormat([], { hour: "numeric", minute: "2-digit" });
const timeText = (ms: number) => shortTime.format(ms);
/** The month grid's short time ("10am", "11:59pm"; a 24-hour clock stays "10:00"), so a title has room beside it. */
function chipTime(ms: number): string {
  const parts = shortTime.formatToParts(ms);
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
    return v === "month" || v === "day" ? v : "week";
  } catch {
    return "week";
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
  const [jump, setJump] = useState(0);
  const focusDay = useRef(false);
  const jumpTo = (d: Date) => {
    setCursor(d);
    setJump((n) => n + 1);
  };
  const now = useNow(30_000);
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
    if (view === "month") return monthRange(cursor);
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

  const go = useNav((s) => s.go);
  const eclipse = useLook() === "eclipse";
  const [feeds, setFeeds] = useState<CalendarFeed[]>([]);
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    if (conn !== "connected") return;
    let stale = false;
    void rpc("calendar.feeds", {})
      .then((f) => !stale && setFeeds(f))
      .catch(() => !stale && setFeeds([]));
    return () => { stale = true; };
  }, [conn, rev]);

  const step = (dir: 1 | -1) => setCursor((c) => (view === "month" ? addMonths(c, dir) : addDays(c, dir * (view === "week" ? 7 : 1))));
  const canEdit = conn === "connected";
  const newAt = (day: Date) => {
    if (!canEdit) return;
    const d = new Date(day);
    if (sameDay(d, now)) {
      // The next whole hour, including midnight after 11 PM.
      d.setHours(new Date(now).getHours() + 1, 0, 0, 0);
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
      if (t?.closest("input, textarea, select, [contenteditable='true'], .cw-menu")) return;
      if (!rootRef.current?.isConnected) return;
      const k = e.key;
      // When the time grid itself has focus, let the browser scroll it with the up and down keys.
      if (t?.classList.contains("cw-scroll") && (k === "ArrowUp" || k === "ArrowDown")) return;
      const move = (n: number) => {
        e.preventDefault();
        focusDay.current = true;
        setCursor((c) => addDays(c, n));
      };
      if (k === "ArrowLeft") move(-1);
      else if (k === "ArrowRight") move(1);
      else if (k === "ArrowUp" && view !== "day") move(-7);
      else if (k === "ArrowDown" && view !== "day") move(7);
      else if (k === "PageUp") {
        e.preventDefault();
        focusDay.current = !!t?.hasAttribute("data-day");
        step(-1);
      } else if (k === "PageDown") {
        e.preventDefault();
        focusDay.current = !!t?.hasAttribute("data-day");
        step(1);
      } else if (k === "t" || k === "T") jumpTo(sod(Date.now()));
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
    if (cell && (focusDay.current || document.activeElement?.hasAttribute("data-day"))) cell.focus();
    focusDay.current = false;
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

  const last = addDays(range.from, range.days - 1);
  const crossMonth = view === "week" && range.from.getMonth() !== last.getMonth();
  const label = crossMonth
    ? [range.from, last].map((d) => dayText(d, { month: "short", year: d.getFullYear() !== last.getFullYear() ? "numeric" : undefined })).join(" – ")
    : dayText(cursor, { month: "long", day: view === "day" ? "numeric" : undefined });
  const year = (crossMonth ? last : cursor).getFullYear();
  const visible = useMemo(() => (events ?? []).filter((e) => !hidden.has(sourceId(e))), [events, hidden]);
  const days = useMemo(() => Array.from({ length: range.days }, (_, i) => addDays(range.from, i)), [range]);
  const onOpenDay = (d: Date) => {
    setCursor(d);
    setView("day");
  };
  const grid = { days, cursor, now, events: visible, loading: events == null, onOpenDay, onOpen: open };
  return (
    <div className="cw-root" ref={rootRef}>
      <div className="cw-page">
        <header className="cw-toolbar">
          <h1 className="view-title cw-range" aria-live="polite">
            <span>{label} {eclipse ? <i>{year}</i> : year}</span>
            {view === "week" && <span className="sr-only">{dayText(range.from)} to {dayText(last)}</span>}
            <input
              type="date" value={ymd(cursor)} aria-label="Jump to date" title="Jump to date"
              onClick={(e) => { if (navigator.userActivation.isActive) e.currentTarget.showPicker?.(); }}
              onChange={(e) => {
                const date = fromInputs(e.target.value, "");
                if (date) jumpTo(date);
              }}
            />
          </h1>
          <div className="cw-nav">
            <IconButton label={`Previous ${view} (PageUp)`} icon={<ChevronLeft size={16} />} onClick={() => step(-1)} />
            <IconButton label={`Next ${view} (PageDown)`} icon={<ChevronRight size={16} />} onClick={() => step(1)} />
            <Button onClick={() => jumpTo(sod(Date.now()))} title="Today (T)">Today</Button>
          </div>
          <CalendarSources
            feeds={feeds}
            events={events ?? []}
            hidden={hidden}
            onToggle={(key) => setHidden((prev) => {
              const next = new Set(prev);
              if (next.has(key)) next.delete(key);
              else next.add(key);
              return next;
            })}
            onSettings={() => go("settings", "calendar")}
            onExport={() => void exportIcs()}
            exporting={exporting}
            canEdit={canEdit}
          />
          <Segmented<CalView>
            size="sm"
            label="Calendar view"
            value={view}
            onChange={setView}
            options={[
              { value: "day", label: "Day", hint: "D" },
              { value: "week", label: "Week", hint: "W" },
              { value: "month", label: "Month", hint: "M" },
            ]}
          />
          <Button variant="primary" icon={<Plus size={15} />} disabled={!canEdit} onClick={() => newAt(cursor)} title="New event (N)">
            New event
          </Button>
        </header>

        {error && (
          <div className="cw-error" role="alert">
            <span>Couldn't load the calendar. {error}</span>
            <Button size="sm" onClick={() => void load()}>Try again</Button>
          </div>
        )}
        {view === "month" ? (
          <MonthGrid {...grid} onPick={setCursor} onNew={newAt} />
        ) : (
          <TimeGrid
            {...grid}
            jump={jump}
            onNew={canEdit ? (start, allDay) => setDialog({ kind: "new", start, allDay }) : undefined}
          />
        )}
      </div>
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

// Linked account calendars may share a feed id. Preserve separately named calendars in the menu.
function sourceId(e: CalendarEvent) {
  if (e.alarm) return "alarms";
  if (isJarvis(e)) return "jarvis";
  return e.feedId.startsWith("acct:") ? `${e.feedId}:${e.calendarName ?? ""}` : e.feedId;
}

function CalendarSources(p: {
  feeds: CalendarFeed[];
  events: CalendarEvent[];
  hidden: Set<string>;
  onToggle: (id: string) => void;
  onSettings: () => void;
  onExport: () => void;
  exporting: boolean;
  canEdit: boolean;
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const ref = useRef<HTMLDivElement>(null);
  const id = useId();
  const close = () => {
    setOpen(false);
    button.current?.focus();
  };
  useEffect(() => {
    if (!open) return;
    const outside = (ev: Event) => {
      if (!ref.current?.contains(ev.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    ref.current?.querySelector<HTMLButtonElement>("[aria-pressed]")?.focus();
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [open]);

  const sources = new Map(p.feeds.map((f) => [f.id, f.name]));
  for (const e of p.events) {
    if (!isJarvis(e) && !e.alarm && !sources.has(sourceId(e))) sources.set(sourceId(e), e.calendarName ?? "Linked calendar");
  }
  sources.set("jarvis", "Argus");
  sources.set("alarms", "Alarms & reminders");
  const filtered = Array.from(sources.keys()).some((key) => p.hidden.has(key));
  return (
    <div className="cw-sources" ref={ref} onKeyDown={(e) => {
      if (open && e.key === "Escape") {
        e.preventDefault();
        close();
      }
    }}>
      <IconButton ref={button} label={filtered ? "Linked calendars (filtered)" : "Linked calendars"} active={filtered || open}
        icon={<Layers size={19} strokeWidth={1.7} />} aria-controls={open ? id : undefined} aria-expanded={open}
        aria-haspopup="dialog" onClick={() => setOpen(!open)} />
      {open && (
        <div className="cw-menu" id={id} role="dialog" aria-label="Linked calendars">
          <header>Show on calendar <IconButton size="sm" label="Close" icon={<X size={14} />} onClick={close} /></header>
          {[...sources].map(([key, name]) => (
            <button key={key} className="cw-filter" data-source={key} aria-pressed={!p.hidden.has(key)} onClick={() => p.onToggle(key)} title={name}>
              <i aria-hidden="true" />
              <span>{name}</span>
              {key !== "jarvis" && key !== "alarms" && <Link2 size={13} aria-hidden="true" />}
              {!p.hidden.has(key) && <Check size={14} aria-hidden="true" />}
            </button>
          ))}
          <hr />
          <button className="cw-filter" onClick={p.onSettings}><Settings2 size={14} /> Manage linked calendars</button>
          <button className="cw-filter" disabled={!p.canEdit || p.exporting} onClick={() => { close(); p.onExport(); }}><Download size={14} /> Download .ics</button>
        </div>
      )}
    </div>
  );
}

interface GridProps {
  days: Date[];
  cursor: Date;
  now: number;
  events: CalendarEvent[];
  loading: boolean;
  onOpenDay: (day: Date) => void;
  onOpen: (e: CalendarEvent) => void;
}

interface EventProps {
  e: CalendarEvent;
  now: number;
  onOpen: (e: CalendarEvent) => void;
  style?: CSSProperties;
  month?: boolean;
  minutes?: number;
  day?: Date;
}

function gridTime(ms: number) {
  return shortTime.formatToParts(ms).filter((p) => p.type !== "dayPeriod").map((p) => p.value).join("").trim();
}

function EventBlock({ e, now, onOpen, style, month, minutes = 0, day }: EventProps) {
  const a = e.alarm;
  const label = a ? alarmLabel(a) || ALARM_KIND[a.kind] : e.title;
  const repeat = e.repeat && describeRepeat(e.repeat, new Date(e.start));
  const title = [
    a ? alarmName(a) : e.title, spanText(e), e.location, repeat, a?.device, a?.repeat, a?.trigger, a && alarmState(a),
    !a && !isJarvis(e) && `${e.calendarName ?? "Linked calendar"} (read-only)`,
  ].filter(Boolean).join(" · ");
  const entered = day && e.start < day.getTime();
  const continues = day && endOf(e) > addDays(day, 1).getTime();
  const tall = minutes >= 60;
  const name = (
    <span className="cw-name">
      {a && <AlarmIcon a={a} size={12} />}
      {!e.allDay && (month || !tall) && <span className="cw-chip-time">{chipTime(e.start)}</span>}
      <span>{e.due && "Due "}{label}</span>
    </span>
  );
  return (
    <button
      type="button"
      className={cx("cw-event", !tall && "cw-short", endOf(e) < now && "cw-past", a && `cw-${a.state}`)}
      data-source={sourceId(e)}
      style={style}
      title={title}
      aria-label={title}
      onClick={(ev) => { ev.stopPropagation(); onOpen(e); }}
      onDoubleClick={(ev) => ev.stopPropagation()}
    >
      {name}
      {tall && (
        <span className="cw-meta">
          {entered ? "← " : timeText(e.start)}
          {continues ? " →" : <span className={entered ? undefined : "cw-end"}>{!entered && " – "}{timeText(endOf(e))}</span>}
        </span>
      )}
      {minutes >= 90 && e.location && <span className="cw-place">{e.location}</span>}
    </button>
  );
}

function MonthGrid(p: GridProps & { onPick: (d: Date) => void; onNew: (d: Date) => void }) {
  const weeks = Array.from({ length: p.days.length / 7 }, (_, w) => p.days.slice(w * 7, w * 7 + 7));
  const max = 3;
  return (
    <div className="cw-month" role="grid" aria-label="Month" aria-busy={p.loading}>
      <div className="cw-month-head" role="row">
        {MON_FIRST.map((d) => <div key={d} role="columnheader">{WEEKDAYS[d]}</div>)}
      </div>
      {weeks.map((week) => (
        <div key={ymd(week[0]!)} className="cw-week" role="row">
          {week.map((d) => {
            const list = eventsOn(p.events, d).sort((x, y) => Number(!!x.alarm) - Number(!!y.alarm));
            const selected = sameDay(d, p.cursor);
            const isToday = sameDay(d, p.now);
            return (
              <div
                key={ymd(d)}
                role="gridcell"
                data-day={ymd(d)}
                tabIndex={selected ? 0 : -1}
                aria-selected={selected}
                aria-current={isToday ? "date" : undefined}
                aria-label={`${dayText(d, { weekday: "long", day: "numeric", month: "long" })}, ${list.length} event${list.length === 1 ? "" : "s"}`}
                className={cx("cw-cell", d.getMonth() !== p.cursor.getMonth() && "cw-other", isToday && "cw-today")}
                onClick={() => p.onPick(d)}
                onDoubleClick={() => p.onNew(d)}
              >
                <button type="button" className="cw-date" tabIndex={-1} onClick={(e) => (e.stopPropagation(), p.onOpenDay(d))} title="Open this day">
                  {d.getDate()}
                </button>
                {list.slice(0, list.length > max ? max - 1 : max).map((e) => (
                  <EventBlock key={e.id} e={e} month now={p.now} onOpen={p.onOpen} />
                ))}
                {list.length > max && (
                  <button type="button" className="cw-more" onClick={(e) => (e.stopPropagation(), p.onOpenDay(d))}>
                    +{list.length - max + 1} more
                  </button>
                )}
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

const percent = (minutes: number) => `${(minutes / 1440) * 100}%`;
const hourFormat = new Intl.DateTimeFormat([], { hour: "numeric" });
const zoneFormat = new Intl.DateTimeFormat([], { timeZoneName: "short" });

function TimeGrid(p: GridProps & { jump: number; onNew?: (d: Date, allDay?: boolean) => void }) {
  const scroll = useRef<HTMLDivElement>(null);
  const single = p.days.length === 1;
  const minute = minuteOfDay(p.now);
  const here = p.days.some((d) => sameDay(d, p.now));
  const zone = zoneFormat.formatToParts(p.cursor).find((part) => part.type === "timeZoneName")?.value;
  const columns = useMemo(() => p.days.map((d) => timedBlocks(p.events, d)), [p.days, p.events]);
  const spans = useMemo(() => allDaySpans(p.events, p.days), [p.days, p.events]);

  // Start with daytime hours. An explicit jump to today also reveals the clock outside that range.
  // Neither new events nor the ticking clock should reset manual scroll.
  useLayoutEffect(() => {
    const el = scroll.current!;
    const hour = el.scrollHeight / 24;
    const current = minuteOfDay(Date.now()) / 60;
    const start = p.jump > 0 && here && (current < 8 || current > 7 + el.clientHeight / hour) ? current - el.clientHeight / hour / 2 : 7.55;
    el.scrollTop = start * hour;
  }, [p.jump, here, single]);

  return (
    <div className={cx("cw-schedule", single && "cw-single")} aria-busy={p.loading}>
      <div className="cw-grid cw-head">
        <span className="cw-axis" title={localZone}>{zone}</span>
        {p.days.map((day) => {
          const isToday = sameDay(day, p.now);
          const selected = sameDay(day, p.cursor);
          return (
            <button
              key={ymd(day)}
              className={cx("cw-day", isToday && "cw-today", !isToday && day.getDay() % 6 === 0 && "cw-weekend")}
              data-day={ymd(day)}
              tabIndex={selected ? 0 : -1}
              aria-current={isToday ? "date" : undefined}
              aria-label={single ? dayText(day) : `Open ${dayText(day)}`}
              onClick={() => p.onOpenDay(day)}
            >
              {WEEKDAYS[day.getDay()]} <span className="cw-date">{day.getDate()}</span>
            </button>
          );
        })}
      </div>
      <div className="cw-grid cw-allday">
        <span className="cw-axis">All day</span>
        {p.days.map((d, i) => spans.some(({ from, to }) => from <= i && i < to) ? null : (
          <button key={ymd(d)} className="cw-add" disabled={!p.onNew} style={{ gridColumn: i + 2, gridRow: 1 }}
            title={`New all-day event on ${dayText(d)}`} onClick={() => p.onNew?.(d, true)}>
            <Plus size={13} aria-hidden="true" />
          </button>
        ))}
        {spans.map(({ e, from, to }) => (
          <EventBlock key={e.id} e={e} now={p.now} onOpen={p.onOpen} style={{ gridColumn: `${from + 2}/${to + 2}` }} />
        ))}
      </div>
      <div className="cw-scroll" ref={scroll} role="region" aria-label={single ? "Day" : "Week"} tabIndex={0}>
        <div className="cw-grid cw-hours">
          <div className="cw-times" aria-hidden="true">
            {Array.from({ length: 24 }, (_, h) => here && Math.abs(h * 60 - minute) < 22 ? null : (
              <span key={h} className={cx("cw-time", h === 0 && "cw-midnight")} style={{ top: percent(h * 60) }}>
                {hourFormat.format(new Date(2000, 0, 1, h))}
              </span>
            ))}
            {here && <span className="cw-time cw-clock" style={{ top: `clamp(8px, ${percent(minute)}, 100% - 8px)` }}>{gridTime(p.now)}</span>}
          </div>
          {p.days.map((day, i) => {
            const isToday = sameDay(day, p.now);
            const selected = sameDay(day, p.cursor);
            return (
              <section
                className={cx("cw-col", isToday ? "cw-current" : day.getDay() % 6 === 0 && "cw-off", selected && !isToday && "cw-selected")}
                key={ymd(day)}
                aria-label={dayText(day)}
              >
                {p.onNew && (
                  <button type="button" className="cw-slot" tabIndex={-1}
                    aria-label={`New event on ${dayText(day)}`}
                    onClick={(ev) => {
                      const rect = ev.currentTarget.getBoundingClientRect();
                      p.onNew?.(slotTime(day, ev.detail ? (ev.clientY - rect.top) / rect.height : 9 / 24));
                    }}
                  />
                )}
                {columns[i]!.map(({ e, start, end, column, columns }) => (
                  <EventBlock key={e.id} e={e} day={day} now={p.now} onOpen={p.onOpen} minutes={end - start}
                    style={{
                      left: `calc(${100 * column / columns}% + 3px)`,
                      width: `calc(${100 / columns}% - ${columns === 1 ? 6 : 4}px)`,
                      top: `calc(${percent(start)} + 1px)`,
                      height: `calc(${percent(end - start)} - 2px)`,
                    }}
                  />
                ))}
                {isToday && <div className="cw-now" style={{ top: percent(minute) }} role="img" aria-label={`Now, ${timeText(p.now)}`} />}
              </section>
            );
          })}
        </div>
      </div>
    </div>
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
