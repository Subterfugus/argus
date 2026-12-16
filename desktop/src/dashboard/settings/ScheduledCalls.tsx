import { useEffect, useMemo, useState } from "react";
import { Pencil, Phone } from "lucide-react";
import type { ReminderCalls, Repeat, ScheduledCallKind, TimerInfo } from "@jarvis/protocol";
import { Button, Segmented, Select, TextInput, cx } from "@/components/ui";
import { patchSettings, rpc, rpcSafe, toast, useJarvis } from "@/lib/store";
import { cancelTimer, prettyNumber } from "@/lib/timers";
import { repeatText } from "../Activity";
import { untilText } from "@/lib/timers";
import { Group, Row } from "./Settings";

const KINDS: { value: ScheduledCallKind; label: string; purpose: string; placeholder: string }[] = [
  { value: "wake", label: "Wake-up call", purpose: "wake me up", placeholder: "wake me up" },
  { value: "briefing", label: "Briefing", purpose: "my briefing", placeholder: "my briefing" },
  { value: "reminder", label: "Reminder", purpose: "", placeholder: "remind me to leave for the dentist" },
  { value: "checkin", label: "Check-in", purpose: "check in on my day", placeholder: "check in on my week" },
  { value: "custom", label: "Something else", purpose: "", placeholder: "what the call is for" },
];
const KIND_LABEL = Object.fromEntries(KINDS.map((k) => [k.value, k.label])) as Record<ScheduledCallKind, string>;
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function useNow(ms: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

const pad = (n: number) => String(n).padStart(2, "0");
const localInput = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const hhmm = (ms: number) => {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/**
 * Settings → Calls for me → Scheduled calls: the calls Argus makes to Your number (call routines), with pause,
 * a new time, delete, and a form to add one. Each is a routine with TimerInfo.call; asking in chat makes the same thing.
 */
export function ScheduledCallsGroup() {
  const s = useJarvis((x) => x.settings!);
  const all = useJarvis((x) => x.timers);
  const conn = useJarvis((x) => x.conn);
  const calls = useMemo(() => all.filter((t) => t.call), [all]);
  const now = useNow(20_000);
  const [adding, setAdding] = useState(false);
  const name = s.persona.name || "Argus";
  const ready = !!s.calls?.enabled && !!s.calls?.myNumber;
  const why = !s.calls?.enabled ? "Turn on Let Argus make calls first." : !s.calls?.myNumber ? "Enter Your number first." : "";
  return (
    <Group
      title="Scheduled calls"
      description={
        <>
          {name} phones {s.calls?.myNumber ? prettyNumber(s.calls.myNumber) : "your number"} at the times you pick (a wake-up call, your briefing, a reminder or a
          check-in), and whoever answers your phone hears the call, briefing included.
        </>
      }
      more={
        <>
          Ask “call me at 6:30 tomorrow to wake me up”, or add one here. On the call {name} can set a call-back or another call, a reminder, a list item, or a
          check-in on something you said you'd do, and what “On a call with you” allows; the outcome goes in the chat.
        </>
      }
    >
      <Row
        label="When a reminder goes unanswered"
        hint={`${name} can phone you with it 10 minutes later.`}
        more="Answering means Got it, Snooze, closing it, or saying anything to Argus. “Only when I ask” is for “…and call me if I don't respond”. Timers and reminders at a place never call."
      >
        <Segmented<ReminderCalls>
          label="Call when a reminder goes unanswered"
          size="sm"
          value={s.calls?.reminderCalls ?? "asked"}
          options={[
            { value: "asked", label: "Only when I ask" },
            { value: "all", label: "Always" },
            { value: "off", label: "Never" },
          ]}
          onChange={(v) => void patchSettings({ calls: { ...(s.calls ?? { enabled: false, maxMinutes: 3 }), reminderCalls: v } })}
        />
      </Row>
      <Row
        label="On a call with you"
        hint={`What ${name} may do when you ask on the phone, beyond reminders, lists and calls to you.`}
        more={
          <>
            Looking things up reads only: the weather, your email, packages, the news, your PC, a web search. Doing things is anything you'd ask in chat. If you
            were the one who rang, {name} hangs up and rings Your number back first, because a caller's number can be faked. Locking the PC and other harmless
            things are just done. Anything that reaches someone else (a text, a call to a business, a message to a coding agent) is said back and needs your yes.
            PowerShell, deleting files, sign-ins, paying and using your screen can't be approved by voice: they wait for your OK in the phone app or on this PC.
          </>
        }
      >
        <Segmented<"basic" | "look" | "all">
          label="On a call with you"
          size="sm"
          value={s.calls?.onCall ?? "all"}
          options={[
            { value: "basic", label: "Reminders only" },
            { value: "look", label: "Look things up" },
            { value: "all", label: "Look up and do" },
          ]}
          onChange={(v) => void patchSettings({ calls: { ...(s.calls ?? { enabled: false, maxMinutes: 3 }), onCall: v } })}
        />
      </Row>
      {calls.length === 0 ? (
        <p className="settings__note">No calls scheduled.</p>
      ) : (
        <ul className="sched-calls" role="list">
          {calls.map((t) => (
            <CallRow key={t.id} t={t} now={now} />
          ))}
        </ul>
      )}
      {adding ? (
        <AddCall onDone={() => setAdding(false)} />
      ) : (
        <div className="sched-calls__add">
          <Button size="sm" onClick={() => setAdding(true)} disabled={!ready || conn !== "connected"}>
            Add a call
          </Button>
          {!ready && <span className="settings__note">{why}</span>}
        </div>
      )}
    </Group>
  );
}

function CallRow({ t, now }: { t: TimerInfo; now: number }) {
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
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
  const when = t.paused ? "Paused" : untilText(t.dueAt, now);
  const rep = repeatText(t.repeat, !/at \d/.test(when));
  return (
    <li className={cx("sched-call", busy && "is-busy", t.paused && "is-paused")}>
      <Phone size={15} strokeWidth={1.8} className="sched-call__icon" aria-hidden />
      <div className="sched-call__main">
        <div className="sched-call__title">
          {t.label}
          <span className="sched-call__kind">{KIND_LABEL[t.call!.kind] ?? "Call"}</span>
        </div>
        <div className="sched-call__meta">
          <span className="num">{t.paused ? "Paused" : `Next ${when}`}</span>
          {rep && <span>{rep}</span>}
          <span className="sched-call__purpose">For: {t.call!.purpose}</span>
        </div>
        {editing && <EditTime t={t} onDone={() => setEditing(false)} />}
      </div>
      <div className="sched-call__actions">
        {!editing && (
          <Button size="sm" variant="ghost" icon={<Pencil size={13} />} onClick={() => setEditing(true)}>
            Change time
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={() => void run(() => rpc("timers.update", { id: t.id, paused: !t.paused }), t.paused ? "Couldn't resume" : "Couldn't pause")}>
          {t.paused ? "Resume" : "Pause"}
        </Button>
        <Button size="sm" variant="ghost" className="sched-call__delete" onClick={() => void run(() => cancelTimer(t), "Couldn't delete")}>
          Delete
        </Button>
      </div>
    </li>
  );
}

/** A new time: a one-off's date and time, or a repeating call's time of day. */
function EditTime({ t, onDone }: { t: TimerInfo; onDone: () => void }) {
  const [when, setWhen] = useState(() => (t.repeat?.time ? t.repeat.time : localInput(t.dueAt)));
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    let r: unknown;
    if (t.repeat?.time) r = await rpcSafe("timers.update", { id: t.id, repeat: { ...t.repeat, time: when } }, "Couldn't change the time");
    else {
      const at = new Date(when).getTime();
      if (!Number.isFinite(at) || at < Date.now()) {
        setBusy(false);
        return toast({ title: "Pick a time in the future", level: "warning" });
      }
      r = await rpcSafe("timers.update", { id: t.id, at }, "Couldn't change the time");
    }
    setBusy(false);
    if (r) onDone();
  };
  return (
    <form
      className="sched-calls__form sched-calls__form--inline"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <TextInput type={t.repeat?.time ? "time" : "datetime-local"} value={when} onChange={(e) => setWhen(e.target.value)} aria-label="New time" autoFocus />
      <Button size="sm" variant="primary" type="submit" loading={busy}>
        Save
      </Button>
      <Button size="sm" variant="ghost" type="button" onClick={onDone}>
        Cancel
      </Button>
    </form>
  );
}

function AddCall({ onDone }: { onDone: () => void }) {
  const [kind, setKind] = useState<ScheduledCallKind>("wake");
  const [purpose, setPurpose] = useState("wake me up");
  const [freq, setFreq] = useState<"once" | "daily" | "weekdays" | "weekly">("once");
  const [when, setWhen] = useState(() => {
    const d = new Date(Date.now() + 86_400_000);
    d.setHours(6, 30, 0, 0);
    return localInput(d.getTime());
  });
  const [time, setTime] = useState("07:00");
  const [day, setDay] = useState(0);
  const [busy, setBusy] = useState(false);
  const meta = KINDS.find((k) => k.value === kind)!;

  const pickKind = (k: ScheduledCallKind) => {
    // Keep what was typed; swap only a preset purpose.
    if (!purpose.trim() || KINDS.some((x) => x.purpose === purpose)) setPurpose(KINDS.find((x) => x.value === k)!.purpose);
    setKind(k);
  };

  const save = async () => {
    const p = purpose.trim();
    if (!p) return toast({ title: "Say what the call is for", level: "warning" });
    let at: number | undefined;
    let repeat: Repeat | undefined;
    if (freq === "once") {
      at = new Date(when).getTime();
      if (!Number.isFinite(at) || at < Date.now()) return toast({ title: "Pick a time in the future", level: "warning" });
    } else repeat = freq === "weekly" ? { freq, days: [day], time } : { freq, time };
    setBusy(true);
    const r = await rpcSafe("timers.create", { kind: "routine", label: "", ...(at ? { at } : {}), ...(repeat ? { repeat } : {}), call: { purpose: p, kind } }, "Couldn't schedule that call");
    setBusy(false);
    if (r) {
      toast({ title: `Call scheduled: ${r.label}`, body: `First call ${untilText(r.dueAt, Date.now())}`, level: "success" }, 4000);
      onDone();
    }
  };

  return (
    <form
      className="sched-calls__form"
      aria-label="Add a call"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <label className="sched-calls__field">
        <span>Kind</span>
        <Select value={kind} onChange={(e) => pickKind(e.target.value as ScheduledCallKind)}>
          {KINDS.map((k) => (
            <option key={k.value} value={k.value}>
              {k.label}
            </option>
          ))}
        </Select>
      </label>
      <label className="sched-calls__field sched-calls__field--wide">
        <span>What it's for</span>
        <TextInput value={purpose} placeholder={meta.placeholder} onChange={(e) => setPurpose(e.target.value)} />
      </label>
      <label className="sched-calls__field">
        <span>Repeat</span>
        <Select value={freq} onChange={(e) => setFreq(e.target.value as typeof freq)}>
          <option value="once">Once</option>
          <option value="daily">Every day</option>
          <option value="weekdays">Weekdays</option>
          <option value="weekly">Every week</option>
        </Select>
      </label>
      {freq === "weekly" && (
        <label className="sched-calls__field">
          <span>Day</span>
          <Select value={String(day)} onChange={(e) => setDay(Number(e.target.value))}>
            {DAYS.map((d, i) => (
              <option key={d} value={i}>
                {d}
              </option>
            ))}
          </Select>
        </label>
      )}
      <label className="sched-calls__field">
        <span>{freq === "once" ? "When" : "Time"}</span>
        {freq === "once" ? (
          <TextInput type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} />
        ) : (
          <TextInput type="time" value={time} onChange={(e) => setTime(e.target.value || hhmm(Date.now()))} />
        )}
      </label>
      <div className="sched-calls__form-actions">
        <Button size="sm" variant="ghost" type="button" onClick={onDone}>
          Cancel
        </Button>
        <Button size="sm" variant="primary" type="submit" loading={busy}>
          Schedule call
        </Button>
      </div>
    </form>
  );
}
