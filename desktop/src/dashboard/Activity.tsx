import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlarmClock,
  Bell,
  CircleAlert,
  CircleCheck,
  CircleSlash,
  MapPin,
  Pause,
  Pencil,
  Phone,
  Play,
  Plus,
  Repeat2,
  Smartphone,
  Undo2,
  X,
} from "lucide-react";
import type { ActivityItem, Repeat, TimerInfo } from "@jarvis/protocol";
import { Button, Empty, IconButton, Segmented, Select, Skeleton, cx } from "@/components/ui";
import { relativeTime } from "@/lib/format";
import { onCoreEvent, rpc, rpcSafe, toast, useJarvis } from "@/lib/store";
import { cancelTimer, momentText, skipTimer, timerTitle, untimed } from "@/lib/timers";
import { useNav } from "./Dashboard";
import { ListsSection } from "./Lists";
import { ErrandsSection } from "./Errands";
import { WatchersSection } from "./Watchers";
import { CommitmentsSection, GoalsSection } from "./Goals";
import { untilText } from "@/lib/timers";

function useTick(ms: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function repeatText(r?: Repeat, withTime = true): string | null {
  if (!r) return null;
  const at = r.time && withTime ? ` at ${fmtTime(r.time)}` : "";
  switch (r.freq) {
    case "daily":
      return `Every day${at}`;
    case "weekdays":
      return `Weekdays${at}`;
    case "weekly":
      return `${r.interval && r.interval > 1 ? `Every ${r.interval} weeks on ` : "Every "}${(r.days ?? []).map((d) => WEEKDAYS[d]).join(", ") || "week"}${at}`;
    case "monthly":
      return `Monthly on the ${r.nth ? `${r.nth === -1 ? "last" : `${r.nth}${["", "st", "nd", "rd", "th"][r.nth]}`} ${WEEKDAYS[r.days?.[0] ?? 1]}` : r.monthDay === -1 ? "last day" : ordinal(r.monthDay ?? 1)}${r.interval && r.interval > 1 ? ` every ${r.interval} months` : ""}${at}`;
    case "yearly":
      return `Every year on ${(r.monthDay === -1 ? new Date(2028, r.month ?? 1, 0) : new Date(2028, (r.month ?? 1) - 1, r.monthDay ?? 1)).toLocaleDateString([], { day: "numeric", month: "short" })}${at}`;
    case "interval": {
      const m = r.everyMinutes ?? 60;
      return m % 60 === 0 ? `Every ${m / 60 === 1 ? "hour" : `${m / 60} hours`}` : `Every ${m} min`;
    }
    default:
      return "Repeats";
  }
}

const ordinal = (d: number) => `${d}${d % 100 >= 11 && d % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][d % 10] ?? "th")}`;

function fmtTime(hhmm: string) {
  const [h, m] = hhmm.split(":").map(Number);
  const d = new Date();
  d.setHours(h ?? 0, m ?? 0, 0, 0);
  return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

export function ActivityView() {
  const name = useJarvis((s) => s.settings?.persona.name || "Argus");
  const conn = useJarvis((s) => s.conn);
  return (
    <div className="page page--wide activity">
      <header className="page__head">
        <div>
          <h1 className="view-title">Activity</h1>
          <p className="page__sub">What's coming up, and what {name} has done for you.</p>
        </div>
        <div className="page__actions">
          <Button variant="primary" icon={<Plus size={15} />} disabled={conn !== "connected"} onClick={requestNewReminder}>
            New reminder
          </Button>
        </div>
      </header>
      <div className="activity__grid">
        <div className="activity__col">
          <UpcomingSection />
          <ListsSection />
          <CommitmentsSection />
          <ErrandsSection />
          <WatchersSection />
          <GoalsSection />
        </div>
        <LogSection />
      </div>
    </div>
  );
}

// ───────────────────────── Coming up ─────────────────────────

/** Set by "Add a reminder" (Ctrl+K) just before Activity opens: Coming up starts with its form open. */
let newReminderAsked = false;
export function requestNewReminder() {
  newReminderAsked = true;
  window.dispatchEvent(new Event("jarvis:new-reminder"));
}

/** Waiting this long for core before the skeletons give way to a plain "waiting for Argus" line. */
const WAIT_NOTE_MS = 5000;

/** True once core has been out of reach for WAIT_NOTE_MS (starting slowly, or can't start). */
function useLongWait(): boolean {
  const lostAt = useJarvis((s) => (s.conn === "connected" ? null : s.connLostAt));
  const [long, setLong] = useState(false);
  useEffect(() => {
    if (lostAt == null) return setLong(false);
    const left = lostAt + WAIT_NOTE_MS - Date.now();
    if (left <= 0) return setLong(true);
    setLong(false);
    const t = setTimeout(() => setLong(true), left);
    return () => clearTimeout(t);
  }, [lostAt]);
  return long;
}

function UpcomingSection() {
  const all = useJarvis((s) => s.timers);
  const loaded = useJarvis((s) => s.conversationsLoaded);
  const name = useJarvis((s) => s.settings?.persona.name || "Argus");
  const waiting = useLongWait();
  // Place reminders have no time (dueAt 0): after the timed ones, not first.
  const timers = useMemo(() => [...all.filter((t) => !untimed(t)), ...all.filter(untimed)], [all]);
  const now = useTick(20_000);
  const [creating, setCreating] = useState(() => {
    const asked = newReminderAsked;
    newReminderAsked = false;
    return asked;
  });
  useEffect(() => {
    const onAsk = () => {
      newReminderAsked = false;
      setCreating(true);
    };
    window.addEventListener("jarvis:new-reminder", onAsk);
    return () => window.removeEventListener("jarvis:new-reminder", onAsk);
  }, []);
  return (
    <section className="act-card" aria-labelledby="act-upcoming">
      <header className="act-card__head">
        <h2 id="act-upcoming">Coming up</h2>
      </header>
      {creating && <TimerForm onDone={() => setCreating(false)} />}
      {timers.length === 0 && !creating && !loaded ? (
        // Not heard from core yet (starting, or offline): "Nothing set" would be a guess.
        waiting ? (
          <p className="act-card__empty">Waiting for {name}. Your reminders and timers show here once it's running.</p>
        ) : (
          <Skeleton lines={4} />
        )
      ) : timers.length === 0 && !creating ? (
        <p className="act-card__empty">Nothing set. Ask “remind me at 6 to call the dentist”, or “every weekday at 7:30, brief me”.</p>
      ) : (
        <ul className="act-list" role="list">
          {timers.map((t) => (
            <TimerRow key={t.id} t={t} now={now} />
          ))}
        </ul>
      )}
    </section>
  );
}

function TimerRow({ t, now }: { t: TimerInfo; now: number }) {
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const Icon = t.call ? Phone : t.place ? MapPin : t.kind === "timer" ? AlarmClock : t.kind === "routine" ? Repeat2 : Bell;
  const loose = untimed(t);
  const when = t.paused ? "Paused" : loose ? momentText(t) : untilText(t.dueAt, now);
  // "at 7:30 AM · Weekdays" rather than repeating the time twice
  const rep = repeatText(t.repeat, !/at \d/.test(when));
  const run = async (fn: () => Promise<unknown>, fail: string) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      toast({ title: fail, body: e instanceof Error ? e.message : String(e), level: "error" });
    } finally {
      setBusy(false);
    }
  };
  if (editing)
    return (
      <li className="act-row act-row--edit">
        <TimerForm edit={t} onDone={() => setEditing(false)} />
      </li>
    );
  const pausable = !!t.paused || !!t.repeat || t.kind === "routine" || t.kind === "timer";
  return (
    <li className={cx("act-row", busy && "is-busy", t.paused && "is-paused")}>
      <span className={cx("act-row__icon", `is-${t.kind}`)}>
        <Icon size={15} strokeWidth={1.8} />
      </span>
      <div className="act-row__main">
        <div className="act-row__title">{timerTitle(t)}</div>
        <div className="act-row__meta">
          <span className={loose ? undefined : "num"}>{when}</span>
          {t.place && <span>within {Math.round(t.place.radiusM)} m</span>}
          {rep && <span>{rep}</span>}
          {t.callAfterMin && <span>calls you if unanswered</span>}
          {t.prompt && t.prompt !== t.label && <span className="act-row__prompt">“{t.prompt}”</span>}
        </div>
      </div>
      <div className="act-row__actions">
        {/* A place reminder goes off by being there: no snooze, skip or time to edit (change it by asking). */}
        {t.kind !== "routine" && !t.paused && !loose && (
          <Button size="sm" variant="secondary" title="Snooze 10 minutes" onClick={() => void run(() => rpc("timers.snooze", { id: t.id, minutes: 10 }), "Couldn't snooze")}>
            Snooze
          </Button>
        )}
        {t.repeat && !t.paused && (
          <Button size="sm" variant="secondary" title="Skip the next one" onClick={() => void run(() => skipTimer(t), "Couldn't skip")}>
            Skip
          </Button>
        )}
        {t.kind !== "timer" && !loose && <IconButton size="sm" label="Edit" icon={<Pencil size={13} />} onClick={() => setEditing(true)} />}
        {pausable && (
          <IconButton
            size="sm"
            label={t.paused ? "Resume" : "Pause"}
            icon={t.paused ? <Play size={13} /> : <Pause size={13} />}
            onClick={() => void run(() => rpc("timers.update", { id: t.id, paused: !t.paused }), t.paused ? "Couldn't resume" : "Couldn't pause")}
          />
        )}
        <IconButton size="sm" label={t.repeat || t.place?.every ? "Delete" : "Cancel"} icon={<X size={14} />} onClick={() => void run(() => cancelTimer(t), "Couldn't cancel")} />
      </div>
    </li>
  );
}

const pad = (n: number) => String(n).padStart(2, "0");
const localInput = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/** New reminder/routine, or (edit) change one in place: name, prompt, time and repeat. */
function TimerForm({ edit, onDone }: { edit?: TimerInfo; onDone: () => void }) {
  const [kind, setKind] = useState<"reminder" | "routine">(edit?.kind === "routine" ? "routine" : "reminder");
  const [label, setLabel] = useState(edit?.label ?? "");
  const [prompt, setPrompt] = useState(edit?.prompt ?? "");
  const [when, setWhen] = useState(() => {
    if (edit) return localInput(edit.dueAt);
    const d = new Date(Date.now() + 3_600_000);
    d.setMinutes(0, 0, 0);
    return localInput(d.getTime());
  });
  const [freq, setFreq] = useState<"once" | Repeat["freq"]>(edit?.repeat?.freq ?? "once");
  const [time, setTime] = useState(edit?.repeat?.time ?? "07:30");
  const [days, setDays] = useState<number[]>(edit?.repeat?.days ?? [1]);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    const l = label.trim();
    if (!l) return;
    let repeat: Repeat | undefined;
    let at: number | undefined;
    if (freq === "once") {
      at = new Date(when).getTime();
      if (!Number.isFinite(at) || at < Date.now()) return toast({ title: "Pick a time in the future", level: "warning" });
    } else if (edit?.repeat && freq === edit.repeat.freq && (freq === "monthly" || freq === "yearly" || edit.repeat.interval)) repeat = { ...edit.repeat, ...(freq === "weekly" ? { days: [...days].sort() } : {}), time };
    else if (freq === "weekly") repeat = { freq, days: [...days].sort(), time };
    else if (freq === "interval") repeat = { freq, everyMinutes: edit?.repeat?.freq === "interval" ? (edit.repeat.everyMinutes ?? 60) : 60 };
    else repeat = { freq, time };
    setBusy(true);
    let r: unknown;
    if (edit) {
      // Send only what changed, so an unchanged repeat keeps its next run (e.g. after a skip).
      const sameRepeat = JSON.stringify(repeat ?? null) === JSON.stringify(edit.repeat ?? null);
      const p = prompt.trim();
      r = await rpcSafe(
        "timers.update",
        {
          id: edit.id,
          ...(l !== edit.label ? { label: l } : {}),
          ...(edit.kind === "routine" && p && p !== edit.prompt ? { prompt: p } : {}),
          ...(at !== undefined && at !== edit.dueAt ? { at } : {}),
          ...(!sameRepeat ? { repeat: repeat ?? null } : {}),
        },
        "Couldn't save that",
      );
    } else
      r = await rpcSafe(
        "timers.create",
        { kind, label: l, ...(at ? { at } : {}), ...(repeat ? { repeat } : {}), ...(kind === "routine" ? { prompt: prompt.trim() || l } : {}) },
        "Couldn't save that",
      );
    setBusy(false);
    if (r) onDone();
  };

  return (
    <form
      className="act-form"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      onKeyDown={(e) => {
        // Esc cancels, as Cancel does (and as Money's add forms do).
        if (e.key === "Escape") {
          e.stopPropagation();
          onDone();
        }
      }}
    >
      {!edit && (
        <Segmented
          size="sm"
          label="Kind"
          value={kind}
          options={[
            { value: "reminder", label: "Reminder" },
            { value: "routine", label: "Routine" },
          ]}
          onChange={setKind}
        />
      )}
      <input
        className="act-form__input"
        autoFocus
        placeholder={edit?.call ? "Name, e.g. Wake up" : kind === "routine" ? "Name, e.g. Morning briefing" : "What to remind you about"}
        value={label}
        onChange={(e) => setLabel(e.target.value)}
        aria-label="Label"
      />
      {kind === "routine" && (
        <input
          className="act-form__input"
          placeholder={edit?.call ? "What's the call for? e.g. wake me up" : "What should Argus do? e.g. Brief me, then list what's due this week"}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          aria-label={edit?.call ? "What the call is for" : "What Argus should do"}
        />
      )}
      <div className="act-form__when">
        <Select value={freq} onChange={(e) => setFreq(e.target.value as typeof freq)} aria-label="Repeat">
          <option value="once">Once</option>
          <option value="daily">Every day</option>
          <option value="weekdays">Weekdays</option>
          <option value="weekly">Weekly</option>
          <option value="interval">{edit?.repeat?.freq === "interval" ? repeatText(edit.repeat) : "Every hour"}</option>
          {(edit?.repeat?.freq === "monthly" || edit?.repeat?.freq === "yearly") && <option value={edit.repeat.freq}>{repeatText(edit.repeat, false)}</option>}
        </Select>
        {freq === "once" ? (
          <input className="act-form__input act-form__input--time" type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} aria-label="When" />
        ) : freq === "interval" ? null : (
          <input className="act-form__input act-form__input--time" type="time" value={time} onChange={(e) => setTime(e.target.value)} aria-label="Time" />
        )}
      </div>
      {freq === "weekly" && (
        <div className="act-form__days" role="group" aria-label="Days">
          {WEEKDAYS.map((d, i) => (
            <button
              key={d}
              type="button"
              aria-pressed={days.includes(i)}
              className={cx("day-pill", days.includes(i) && "is-on")}
              onClick={() => setDays((cur) => (cur.includes(i) ? (cur.length > 1 ? cur.filter((x) => x !== i) : cur) : [...cur, i]))}
            >
              {d}
            </button>
          ))}
        </div>
      )}
      <div className="act-form__actions">
        <Button size="sm" type="button" onClick={onDone}>
          Cancel
        </Button>
        <Button size="sm" variant="primary" type="submit" loading={busy} disabled={!label.trim()}>
          Save
        </Button>
      </div>
    </form>
  );
}

// ───────────────────────── Log ─────────────────────────

type LogFilter = "all" | "changes" | "phone" | "problems";

function LogSection() {
  const conn = useJarvis((s) => s.conn);
  const devices = useJarvis((s) => s.devices);
  const name = useJarvis((s) => s.settings?.persona.name || "Argus");
  const openChat = useNav((s) => s.openChat);
  const [items, setItems] = useState<ActivityItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<LogFilter>("all");
  const [more, setMore] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const now = useTick(60_000);
  const waiting = useLongWait();

  const load = useCallback(async () => {
    try {
      const r = await rpc("activity.list", { limit: 60 });
      setItems(r);
      setMore(r.length >= 60);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);
  useEffect(() => {
    if (conn === "connected") void load();
  }, [conn, load]);
  useEffect(
    () =>
      onCoreEvent((e) => {
        if (e.ev !== "activity.added") return;
        const a = e.data;
        setItems((cur) => (cur ? (cur.some((x) => x.id === a.id) ? cur.map((x) => (x.id === a.id ? a : x)) : [a, ...cur]) : cur));
      }),
    [],
  );

  const matches = (a: ActivityItem) =>
    filter === "all" ? true : filter === "phone" ? !!a.device || a.tool.startsWith("phone_") : filter === "problems" ? a.status === "error" || a.status === "denied" : a.risk !== "safe";

  /** Older pages, until one has something the current filter shows (at most 10 pages a press) or the log ends. */
  const loadMore = async () => {
    let last = items?.[items.length - 1];
    if (!last || loadingMore) return;
    setLoadingMore(true);
    try {
      for (let page = 0; page < 10 && last; page++) {
        const r: ActivityItem[] = await rpc("activity.list", { limit: 60, before: last.at });
        setItems((cur) => [...(cur ?? []), ...r.filter((x) => !(cur ?? []).some((c) => c.id === x.id))]);
        setMore(r.length >= 60);
        if (r.length < 60 || r.some(matches)) break;
        last = r[r.length - 1];
      }
    } catch (e) {
      toast({ title: "Couldn't load more", body: e instanceof Error ? e.message : String(e), level: "error" });
    } finally {
      setLoadingMore(false);
    }
  };

  const shown = (items ?? []).filter(matches);
  const older = more && (
    <div className="log__more">
      <Button size="sm" variant="secondary" loading={loadingMore} onClick={() => void loadMore()}>
        Show older
      </Button>
    </div>
  );
  const deviceName = (id?: string) => (id ? devices.find((d) => d.id === id)?.name ?? id : null);

  return (
    <section className="act-card act-card--log" aria-labelledby="act-log">
      <header className="act-card__head">
        <h2 id="act-log">What {name} did</h2>
        <Segmented
          size="sm"
          label="Filter"
          value={filter}
          options={[
            { value: "all", label: "All" },
            { value: "changes", label: "Changes" },
            { value: "phone", label: "Phone" },
            { value: "problems", label: "Problems" },
          ]}
          onChange={setFilter}
        />
      </header>
      {error ? (
        <Empty title="Activity didn't load" body={error} action={<Button onClick={() => void load()}>Try again</Button>} />
      ) : items == null ? (
        waiting ? (
          <Empty className="act-empty" title={`Waiting for ${name}`} body={`What ${name} did for you shows here once it's running.`} />
        ) : (
          <Skeleton lines={6} />
        )
      ) : !shown.length ? (
        <>
          <Empty
            className="act-empty"
            title={filter === "all" ? "Nothing yet" : "Nothing here"}
            body={filter === "all" ? `When ${name} opens apps, writes files, sends texts or runs commands for you, it's listed here, with undo where it can.` : more ? "Nothing in the latest entries. Older ones may have some." : "Try another filter."}
          />
          {items.length > 0 && older}
        </>
      ) : (
        <>
          <ol className="log" role="list">
            {shown.map((a) => (
              <LogRow key={a.id} a={a} now={now} device={deviceName(a.device)} onOpen={a.conversationId ? () => openChat(a.conversationId!) : undefined} />
            ))}
          </ol>
          {older}
        </>
      )}
    </section>
  );
}

function LogRow({ a, now, device, onOpen }: { a: ActivityItem; now: number; device: string | null; onOpen?: () => void }) {
  const [busy, setBusy] = useState(false);
  const undo = async () => {
    setBusy(true);
    const r = await rpcSafe("activity.undo", { id: a.id }, "Couldn't undo that");
    setBusy(false);
    if (r) toast({ title: "Undone", body: a.label, level: "success" }, 2500);
  };
  const StatusIcon = a.status === "error" ? CircleAlert : a.status === "denied" ? CircleSlash : a.status === "undone" ? Undo2 : CircleCheck;
  return (
    <li className={cx("log__row", `is-${a.status}`, `risk-${a.risk}`)}>
      <span className="log__dot" aria-hidden="true">
        <StatusIcon size={14} strokeWidth={1.9} />
      </span>
      <div className="log__main">
        <div className="log__label selectable">{a.label}</div>
        <div className="log__meta">
          <span className="num" title={new Date(a.at).toLocaleString()}>
            {now - a.at < 60_000 ? "Just now" : relativeTime(a.at)}
          </span>
          {device && (
            <span className="log__device">
              <Smartphone size={11} /> {device}
            </span>
          )}
          {a.status === "denied" && <span>You said no</span>}
          {a.status === "undone" && <span>Undone</span>}
          {a.detail && <span className="log__detail selectable">{a.detail}</span>}
        </div>
      </div>
      <div className="log__actions">
        {onOpen && (
          <Button size="sm" variant="secondary" onClick={onOpen}>
            Open chat
          </Button>
        )}
        {a.undoable && a.status === "done" && (
          <Button size="sm" variant="secondary" icon={<Undo2 size={13} />} loading={busy} onClick={() => void undo()}>
            Undo
          </Button>
        )}
      </div>
    </li>
  );
}
