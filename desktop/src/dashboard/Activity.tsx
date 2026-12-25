import { useEffect, useMemo, useState } from "react";
import {
  AlarmClock,
  Bell,
  Check,
  ChevronDown,
  ListFilter,
  MapPin,
  Pause,
  Pencil,
  Phone,
  Play,
  Plus,
  Repeat2,
  Search,
  Trash2,
  X,
} from "lucide-react";
import type { Repeat, TimerInfo } from "@jarvis/protocol";
import { Button, MenuButton, Modal, Segmented, Select, Skeleton, cx, type MenuItem } from "@/components/ui";
import { ActivityHistory } from "./ActivityHistoryView";
import { historyFilters, type HistoryFilter } from "./activityHistory";
import "@/styles/activity.css";
import { rpc, rpcSafe, toast, useJarvis } from "@/lib/store";
import { cancelTimer, momentText, skipTimer, timerTitle, untimed, untilText } from "@/lib/timers";
import { ListsSection } from "./Lists";
import { ErrandsSection } from "./Errands";
import { WatchersSection } from "./Watchers";
import { CommitmentsSection, GoalsSection } from "./Goals";
import { AutomationsSection } from "./Automations";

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

const tabs = ["History", "Reminders", "Lists"] as const;
const more = ["Errands", "Watchers", "Goals", "Automations"] as const;
type ActivityTab = (typeof tabs)[number] | (typeof more)[number];

export function ActivityView() {
  const conn = useJarvis((s) => s.conn);
  const satellite = useJarvis((s) => s.satellite?.mode === "satellite");
  const [selected, setSelected] = useState<ActivityTab>(newReminderAsked ? "Reminders" : "History");
  const tab = satellite && selected === "Automations" ? "History" : selected;
  const [creating, setCreating] = useState(newReminderAsked);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<HistoryFilter>("All sources");
  const extra = more.some((t) => t === tab);
  const loadingSlowly = useLongWait();
  useEffect(() => {
    const show = () => {
      newReminderAsked = false;
      setCreating(true);
      setSelected("Reminders");
    };
    if (newReminderAsked) show();
    window.addEventListener("jarvis:new-reminder", show);
    return () => window.removeEventListener("jarvis:new-reminder", show);
  }, []);
  return (
    <div className="activity">
      <header className="activity__top">
        <h1 className="view-title">Activity</h1>
        {tab === "History" && (
          <label className="activity__search">
            <Search size={15} />
            <input type="search" aria-label="Search history" placeholder="Search history" value={query} onChange={(e) => setQuery(e.target.value)} />
          </label>
        )}
        {tab === "Reminders" && (
          <Button variant="primary" icon={<Plus size={15} />} disabled={conn !== "connected"} onClick={requestNewReminder}>
            New reminder
          </Button>
        )}
      </header>
      <nav className="activity__nav" aria-label="Activity sections">
        {tabs.map((t) => (
          <button key={t} aria-current={t === tab ? "page" : undefined} onClick={() => setSelected(t)}>{t}</button>
        ))}
        <MenuButton
          label={extra ? `${tab}, more sections` : "More sections"}
          className={cx("activity__more", extra && "is-current")}
          icon={<>{extra ? tab : "More"} <ChevronDown size={14} /></>}
          items={more.filter((t) => !satellite || t !== "Automations").map((t) => ({
            id: t, label: t, icon: t === tab && <Check size={14} />, onSelect: () => setSelected(t),
          }))}
        />
        {tab === "History" && (
          <label className="history-filter">
            <ListFilter size={16} />{filter}<ChevronDown size={13} />
            <select aria-label="Filter history" value={filter} onChange={(e) => setFilter(e.target.value as HistoryFilter)}>
              {historyFilters.map((f) => <option key={f}>{f}</option>)}
            </select>
          </label>
        )}
      </nav>
      {/* Keep edits and scroll positions when switching sections. */}
      <div className="activity__pane" hidden={tab !== "History"}>
        <ActivityHistory active={tab === "History"} query={query} filter={filter} clear={() => { setQuery(""); setFilter("All sources"); }} waiting={loadingSlowly} />
      </div>
      <div className="activity__pane" hidden={tab !== "Reminders"}>
        <UpcomingSection creating={creating} close={() => setCreating(false)} />
        <CommitmentsSection />
      </div>
      <div className="activity__pane" hidden={tab !== "Lists"}><ListsSection /></div>
      <div className="activity__pane" hidden={tab !== "Errands"}><ErrandsSection /></div>
      <div className="activity__pane" hidden={tab !== "Watchers"}><WatchersSection /></div>
      <div className="activity__pane" hidden={tab !== "Goals"}><GoalsSection /></div>
      {!satellite && <div className="activity__pane" hidden={tab !== "Automations"}><AutomationsSection /></div>}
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

function UpcomingSection({ creating, close }: { creating: boolean; close: () => void }) {
  const all = useJarvis((s) => s.timers);
  const loaded = useJarvis((s) => s.conversationsLoaded);
  const name = useJarvis((s) => s.settings?.persona.name || "Argus");
  const waiting = useLongWait();
  const now = useTick(20_000);
  const today = new Date(now).setHours(0, 0, 0, 0);
  const groups = useMemo(() => {
    const timed = new Map<number, TimerInfo[]>();
    const paused: TimerInfo[] = [];
    const loose: TimerInfo[] = [];
    for (const t of [...all].sort((a, b) => a.dueAt - b.dueAt)) {
      if (t.paused) paused.push(t);
      else if (untimed(t)) loose.push(t);
      else {
        const day = new Date(t.dueAt).setHours(0, 0, 0, 0);
        if (!timed.has(day)) timed.set(day, []);
        timed.get(day)!.push(t);
      }
    }
    const sections = [...timed].map(([day, items]) => {
      // Compare local midnights, including 23- and 25-hour days.
      const ahead = Math.round((day - today) / 86_400_000);
      const date = new Date(day);
      const label = ahead === 0 ? "Today" : ahead === 1 ? "Tomorrow"
        : ahead > 1 && ahead <= 6 ? date.toLocaleDateString([], { weekday: "long" })
        : date.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric",
            year: date.getFullYear() !== new Date(today).getFullYear() ? "numeric" : undefined });
      return { id: String(day), label, items };
    });
    if (loose.length) sections.push({ id: "context", label: "By place or activity", items: loose });
    if (paused.length) sections.push({ id: "paused", label: "Paused", items: paused });
    return sections;
  }, [all, today]);

  return (
    <section className="act-card reminders" aria-label="Coming up">
      {creating && <TimerForm onDone={close} />}
      {!all.length && !loaded ? (
        waiting ? (
          <p className="act-card__empty">Waiting for {name}. Your reminders and timers show here once it's running.</p>
        ) : (
          <Skeleton lines={4} />
        )
      ) : !all.length ? (
        <p className="act-card__empty">No upcoming reminders.</p>
      ) : groups.map(({ id, label, items }) => (
        <section key={id}>
          <header className="act-card__head"><h2>{label}</h2></header>
          <ul className="act-list" role="list">
            {items.map((t) => <TimerRow key={t.id} t={t} now={now} />)}
          </ul>
        </section>
      ))}
    </section>
  );
}

function TimerRow({ t, now }: { t: TimerInfo; now: number }) {
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const Icon = t.call ? Phone : t.place ? MapPin : t.kind === "timer" ? AlarmClock : t.kind === "routine" || t.repeat ? Repeat2 : Bell;
  const loose = untimed(t);
  const when = loose || t.paused ? "" : new Date(t.dueAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const relative = when && untilText(t.dueAt, now);
  const soon = t.dueAt - now < 3_600_000 && relative;
  const meta = [
    t.kind === "routine" && !t.call && "Routine", soon, loose && momentText(t),
    t.place && `within ${Math.round(t.place.radiusM)} m`, repeatText(t.repeat, !!t.paused),
    t.callAfterMin && "Calls you if unanswered", t.prompt && t.prompt !== t.label && `“${t.prompt}”`,
  ].filter(Boolean).join(" · ");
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
  const editable = t.kind !== "timer" && !loose;
  const snooze = () => void run(() => rpc("timers.snooze", { id: t.id, minutes: 10 }), "Couldn't snooze");
  const skip = () => void run(() => skipTimer(t), "Couldn't skip");
  const pause = () => void run(() => rpc("timers.update", { id: t.id, paused: !t.paused }), t.paused ? "Couldn't resume" : "Couldn't pause");
  const canSnooze = t.kind !== "routine" && !loose && !t.paused;
  const actions: MenuItem[] = [];
  if (editable) actions.push({ id: "edit", label: "Edit", icon: <Pencil size={14} />, onSelect: () => setEditing(true) });
  if (t.repeat && canSnooze) actions.push({ id: "snooze", label: "Snooze 10 min", icon: <AlarmClock size={14} />, onSelect: snooze });
  if (!t.paused && (t.repeat || t.kind === "routine" || t.kind === "timer"))
    actions.push({ id: "pause", label: "Pause", icon: <Pause size={14} />, onSelect: pause });
  const recurring = t.repeat || t.place?.every;
  actions.push({
    id: "cancel", label: recurring ? "Delete" : "Cancel", icon: recurring ? <Trash2 size={14} /> : <X size={14} />,
    danger: true, onSelect: () => void run(() => cancelTimer(t), "Couldn't cancel"),
  });
  const title = timerTitle(t);
  const text = (
    <>
      <span className="act-row__title">{title}</span>
      {meta && <span className="act-row__meta">{meta}</span>}
    </>
  );
  return (
    <li className={cx("act-row", busy && "is-busy", t.paused && "is-paused")}>
      {when && <time title={relative}>{when}</time>}
      <span className="act-row__icon"><Icon size={17} strokeWidth={1.7} /></span>
      {editable ? <button className="act-row__main" title="Edit" onClick={() => setEditing(true)}>{text}</button>
        : <div className="act-row__main">{text}</div>}
      <div className="act-row__actions" inert={busy}>
        {t.paused ? <Button variant="ghost" icon={<Play size={14} />} onClick={pause}>Resume</Button>
          : t.repeat ? <Button variant="ghost" onClick={skip}>Skip next</Button>
          : canSnooze && <Button variant="ghost" onClick={snooze}>Snooze 10 min</Button>}
        <MenuButton label={`Options for ${title}`} items={actions} />
      </div>
      {editing && <TimerForm edit={t} onDone={() => setEditing(false)} />}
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
    if (busy || !l) return;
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
    <Modal open title={edit ? `Edit ${edit.call ? "call" : kind}` : `New ${kind}`} onClose={() => !busy && onDone()} width={480}>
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
      <form
        className="act-form reminder-form"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <label>
          {kind === "routine" ? "Name" : "What to remind you about"}
          <input
            className="act-form__input"
            data-autofocus
            placeholder={edit?.call ? "Wake up" : kind === "routine" ? "Morning briefing" : "Pick up groceries"}
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            aria-label="Label"
          />
        </label>
        {kind === "routine" && (
          <label>
            {edit?.call ? "What the call is for" : "What Argus should do"}
            <input
              className="act-form__input"
              placeholder={edit?.call ? "Wake me up" : "Brief me, then list what's due this week"}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
            />
          </label>
        )}
        <div className="act-form__when">
          <label>
            Repeat
            <Select value={freq} onChange={(e) => setFreq(e.target.value as typeof freq)} aria-label="Repeat">
              <option value="once">Once</option>
              <option value="daily">Every day</option>
              <option value="weekdays">Weekdays</option>
              <option value="weekly">Weekly</option>
              <option value="interval">{edit?.repeat?.freq === "interval" ? repeatText(edit.repeat) : "Every hour"}</option>
              {(edit?.repeat?.freq === "monthly" || edit?.repeat?.freq === "yearly") && <option value={edit.repeat.freq}>{repeatText(edit.repeat, false)}</option>}
            </Select>
          </label>
          {freq === "once" ? (
            <label>When
              <input className="act-form__input" type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} />
            </label>
          ) : freq === "interval" ? null : (
            <label>Time
              <input className="act-form__input" type="time" value={time} onChange={(e) => setTime(e.target.value)} />
            </label>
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
          <Button size="sm" type="button" disabled={busy} onClick={onDone}>
            Cancel
          </Button>
          <Button size="sm" variant="primary" type="submit" loading={busy} disabled={!label.trim()}>
            {edit ? "Save" : "Create"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
