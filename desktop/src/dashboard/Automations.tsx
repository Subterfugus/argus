import { useEffect, useMemo, useRef, useState } from "react";
import { AppWindow, Bot, ChevronDown, ChevronUp, Download, FlaskConical, Gamepad2, History, Mail, MapPin, Pause, Pencil, Play, Plus, X, Zap } from "lucide-react";
import type { AutomationAction, AutomationInfo, AutomationRule, AutomationRun, AutomationTrigger } from "@jarvis/protocol";
import { Button, IconButton, Modal, Select, Skeleton, Switch, cx } from "@/components/ui";
import { relativeTime } from "@/lib/format";
import { onCoreEvent, rpc, rpcSafe, toast, useJarvis } from "@/lib/store";
import "@/styles/automations.css";

/** Event automations (the main PC only): "when X happens, do Y", made here or by asking in chat. */

const LABEL_MAX = 80;
const FIELD_MAX = 120;
const NOTE_MAX = 240;
const ACTIONS_MAX = 5;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

type TriggerKind = AutomationTrigger["kind"];
type ActionKind = AutomationAction["kind"];

const TRIGGERS: Record<TriggerKind, { label: string; Icon: typeof Zap }> = {
  download: { label: "A download finishes", Icon: Download },
  app: { label: "An app comes to the front", Icon: AppWindow },
  game: { label: "A game starts", Icon: Gamepad2 },
  place: { label: "I arrive at or leave a place", Icon: MapPin },
  agent: { label: "A coding agent finishes, fails or waits", Icon: Bot },
  mail: { label: "An email arrives", Icon: Mail },
};

const ACTIONS: Record<ActionKind, string> = {
  notify: "Tell me",
  gaming: "Gaming mode",
  quiet: "Quiet for a while",
  lights: "Lights in a room",
  save_pdfs: "Save PDF attachments",
};

function defaultTrigger(kind: TriggerKind): AutomationTrigger {
  switch (kind) {
    case "download":
      return { kind };
    case "app":
      return { kind, name: "" };
    case "game":
      return { kind };
    case "place":
      return { kind, where: "home", on: "arrive" };
    case "agent":
      return { kind, state: "finished" };
    case "mail":
      return { kind };
  }
}

function defaultAction(kind: ActionKind): AutomationAction {
  switch (kind) {
    case "notify":
      return { kind };
    case "gaming":
      return { kind, enabled: true };
    case "quiet":
      return { kind, minutes: 60 };
    case "lights":
      return { kind, room: "", on: false };
    case "save_pdfs":
      return { kind };
  }
}

const STARTERS: { title: string; rule: AutomationRule }[] = [
  { title: "Gaming mode when a game starts", rule: { label: "Gaming mode when I play", trigger: { kind: "game" }, actions: [{ kind: "gaming", enabled: true }] } },
  { title: "Save receipt PDFs from email", rule: { label: "Save receipt PDFs", trigger: { kind: "mail", subject: "receipt" }, actions: [{ kind: "save_pdfs" }, { kind: "notify" }] } },
  { title: "Tell me when an agent keeps failing", rule: { label: "Agent keeps failing", trigger: { kind: "agent", state: "failed", count: 2 }, actions: [{ kind: "notify" }] } },
  { title: "Lights off when I leave home", rule: { label: "Lights off when I leave", trigger: { kind: "place", where: "home", on: "leave" }, actions: [{ kind: "lights", room: "", on: false }] } },
];

const BLANK: AutomationRule = { label: "", trigger: { kind: "download" }, actions: [{ kind: "notify" }] };

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** What stops the rule from being saved, in plain words. Mirrors the limits core checks. */
function problems(r: AutomationRule): string[] {
  const out: string[] = [];
  const label = r.label.trim();
  if (!label) out.push("Give it a name.");
  else if (label.length > LABEL_MAX) out.push(`Keep the name under ${LABEL_MAX} characters.`);
  const t = r.trigger;
  const long = (s?: string) => (s ?? "").trim().length > FIELD_MAX;
  if (t.kind === "app" && !t.name.trim()) out.push("Name the app's program, e.g. spotify.exe.");
  if ((t.kind === "app" && long(t.name)) || (t.kind === "download" && long(t.name)) || (t.kind === "agent" && long(t.name)) || (t.kind === "mail" && (long(t.from) || long(t.subject))))
    out.push(`Keep names, senders and subjects under ${FIELD_MAX} characters.`);
  if (t.kind === "agent" && t.count != null && (!Number.isInteger(t.count) || t.count < 1 || t.count > 10)) out.push("Failures in a row: 1 to 10.");
  if (t.kind === "mail" && t.from?.trim() && !EMAIL_RE.test(t.from.trim())) out.push("The sender should be one exact email address.");
  if (r.actions.length < 1 || r.actions.length > ACTIONS_MAX) out.push(`Add 1 to ${ACTIONS_MAX} actions.`);
  for (const a of r.actions) {
    if (a.kind === "notify" && (a.text ?? "").trim().length > NOTE_MAX) out.push(`Keep the message under ${NOTE_MAX} characters.`);
    if (a.kind === "quiet" && (!Number.isInteger(a.minutes) || a.minutes < 1 || a.minutes > 1440)) out.push("Quiet for 1 to 1440 minutes.");
    if (a.kind === "lights" && !a.room.trim()) out.push("Name the room for the lights.");
    if (a.kind === "lights" && a.room.trim().length > 100) out.push("Keep the room name to 100 characters.");
    if (a.kind === "save_pdfs" && t.kind !== "mail") out.push("Saving PDFs only works when an email arrives.");
  }
  if (!!r.start !== !!r.end) out.push("Give both a start and an end time, or neither.");
  if (r.start && r.end) {
    if (!TIME_RE.test(r.start) || !TIME_RE.test(r.end)) out.push("Times are HH:MM.");
    else if (r.start === r.end) out.push("The start and end times are the same.");
  }
  return [...new Set(out)];
}

/** What it will do by itself, said before saving. */
function warnings(r: AutomationRule, name: string): string[] {
  const out: string[] = [];
  const t = r.trigger;
  if (t.kind === "download" && !t.name?.trim()) out.push("Every finished download in your Downloads folder sets it off.");
  if (t.kind === "mail" && !t.from?.trim() && !t.subject?.trim()) out.push("Every new email sets it off.");
  if (t.kind === "place") out.push(`Save ${t.where} in ${name} and allow precise location all the time on your phone. At most once every three hours.`);
  if (t.kind === "game") out.push("Uses Windows' own game detection, so a game it doesn't know won't count.");
  for (const a of r.actions) {
    if (a.kind === "gaming") out.push(`Turns gaming mode ${a.enabled ? "on" : "off"} and leaves it that way until you change it.`);
    if (a.kind === "quiet") out.push(`Starts quiet hours for ${a.minutes} min. Notices still appear silently.`);
    if (a.kind === "lights") out.push(`Switches real lights${a.room.trim() ? ` in ${a.room.trim()}` : ""} ${a.on ? "on" : "off"} with nobody asking, even when no one is home.`);
    if (a.kind === "save_pdfs") out.push("Saves PDF attachments by month in your Receipts folder. Change it in Settings → Money & my details.");
  }
  if (r.once) out.push("Pauses itself after its first try, whether that works or not.");
  return [...new Set(out)];
}

/** The rule as core wants it: trimmed, empty optionals left out. */
function clean(r: AutomationRule): AutomationRule {
  const s = (v?: string) => (v?.trim() ? v.trim() : undefined);
  const t = r.trigger;
  const trigger: AutomationTrigger =
    t.kind === "download"
      ? { kind: t.kind, ...(s(t.name) ? { name: s(t.name) } : {}) }
      : t.kind === "app"
        ? { kind: t.kind, name: t.name.trim() }
        : t.kind === "agent"
          ? { kind: t.kind, state: t.state, ...(s(t.name) ? { name: s(t.name) } : {}), ...(t.state === "failed" && t.count && t.count > 1 ? { count: t.count } : {}) }
          : t.kind === "mail"
            ? { kind: t.kind, ...(s(t.from) ? { from: s(t.from) } : {}), ...(s(t.subject) ? { subject: s(t.subject) } : {}) }
            : t;
  const actions = r.actions.map((a): AutomationAction => (a.kind === "notify" ? { kind: a.kind, ...(s(a.text) ? { text: s(a.text) } : {}) } : a.kind === "lights" ? { ...a, room: a.room.trim() } : a));
  const days = r.days && r.days.length > 0 && r.days.length < 7 ? [...r.days].sort((a, b) => a - b) : undefined;
  return {
    label: r.label.trim(),
    trigger,
    actions,
    ...(days ? { days } : {}),
    ...(r.start && r.end ? { start: r.start, end: r.end } : {}),
    ...(r.once ? { once: true } : {}),
  };
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function AutomationsSection() {
  const conn = useJarvis((s) => s.conn);
  const elsewhere = useJarvis((s) => s.satellite?.mode === "satellite");
  const name = useJarvis((s) => s.settings?.persona.name || "Argus");
  const [items, setItems] = useState<AutomationInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id?: string; rule: AutomationRule } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [removing, setRemoving] = useState<AutomationInfo | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  const revision = useRef(0);
  const receive = (list: AutomationInfo[]) => {
    revision.current++;
    setItems(list);
    setError(null);
    setEditing((edit) => edit?.id && !list.some((a) => a.id === edit.id) ? null : edit);
  };
  const load = async () => {
    const generation = ++revision.current;
    try {
      const list = await rpc("automations.list", {});
      if (revision.current === generation) receive(list);
    } catch (e) {
      if (revision.current === generation) setError(msg(e));
    }
  };

  useEffect(() => {
    if (elsewhere || conn !== "connected") return;
    void load();
    const unsubscribe = onCoreEvent((e) => {
      if (e.ev === "automations.updated") receive(e.data);
    });
    return () => {
      revision.current++;
      unsubscribe();
    };
  }, [conn, elsewhere]);

  if (elsewhere) return null;

  const act = async (id: string, fn: () => Promise<AutomationInfo[]>, fail: string) => {
    setBusy(id);
    try {
      const generation = revision.current;
      const list = await fn();
      if (revision.current === generation) receive(list);
    } catch (e) {
      toast({ title: fail, body: msg(e), level: "error" });
    } finally {
      setBusy(null);
    }
  };
  const offline = conn !== "connected";

  return (
    <section className="act-card" aria-labelledby="act-automations">
      <header className="act-card__head">
        <h2 id="act-automations">Automations</h2>
        {!editing && (
          <Button size="sm" variant="secondary" icon={<Plus size={14} />} disabled={offline} onClick={() => setEditing({ rule: BLANK })}>
            New
          </Button>
        )}
      </header>
      {editing && !editing.id && <AutomationForm initial={editing.rule} onDone={() => setEditing(null)} onSaved={receive} />}
      {error ? (
        <p className="act-card__empty">
          Automations didn't load: {error}{" "}
          <button type="button" className="auto-link" onClick={() => void load()}>
            Try again
          </button>
        </p>
      ) : items == null ? (
        offline ? <p className="act-card__empty">Your automations show here once {name} is running.</p> : <Skeleton lines={2} />
      ) : items.length === 0 && !editing ? (
        <div className="auto-empty">
          <p className="act-card__empty">
            Pick an example to customize, or ask {name} in chat. Try “When a game starts, turn on gaming mode.”
          </p>
          <div className="auto-starters">
            {STARTERS.map((s) => (
              <Button key={s.title} size="sm" variant="secondary" disabled={offline} onClick={() => setEditing({ rule: s.rule })}>
                {s.title}
              </Button>
            ))}
          </div>
        </div>
      ) : (
        <ul className="act-list" role="list">
          {items.map((a) =>
            editing?.id === a.id ? (
              <li key={a.id} className="act-row act-row--edit">
                <AutomationForm id={a.id} initial={a} onDone={() => setEditing(null)} onSaved={receive} />
              </li>
            ) : (
              <AutomationRow
                key={a.id}
                a={a}
                busy={busy === a.id}
                disabled={offline || !!editing}
                open={open === a.id}
                onToggleHistory={() => setOpen((o) => (o === a.id ? null : a.id))}
                onEdit={() => setEditing({ id: a.id, rule: a })}
                onPause={() => void act(a.id, () => rpc("automations.pause", { id: a.id, paused: !a.paused }), a.paused ? "Couldn't resume" : "Couldn't pause")}
                onRemove={() => setRemoving(a)}
              />
            ),
          )}
        </ul>
      )}
      <Modal
        open={!!removing}
        title="Delete this automation?"
        onClose={() => setRemoving(null)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setRemoving(null)} data-autofocus>
              Cancel
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                const r = removing;
                setRemoving(null);
                if (r) void act(r.id, () => rpc("automations.remove", { id: r.id }), "Couldn't delete it");
              }}
            >
              Delete
            </Button>
          </>
        }
      >
        <p>
          “{removing?.label}” stops for good, and its history goes with it. To stop it for a while, pause it instead.
        </p>
      </Modal>
    </section>
  );
}

const RUN_WORD: Record<AutomationRun["status"], string> = { done: "Done", failed: "Failed", skipped: "Skipped", running: "Running" };

function AutomationRow({
  a,
  busy,
  disabled,
  open,
  onToggleHistory,
  onEdit,
  onPause,
  onRemove,
}: {
  a: AutomationInfo;
  busy: boolean;
  disabled: boolean;
  open: boolean;
  onToggleHistory: () => void;
  onEdit: () => void;
  onPause: () => void;
  onRemove: () => void;
}) {
  const { Icon } = TRIGGERS[a.trigger.kind] ?? { Icon: Zap };
  const last = a.history[0];
  const failed = last?.status === "failed";
  return (
    <li className={cx("act-row", "auto-row", a.paused && "is-paused", busy && "is-busy")}>
      <div className="auto-row__line">
        <span className={cx("act-row__icon", failed && !a.paused && "is-failing")}>
          <Icon size={15} strokeWidth={1.8} />
        </span>
        <div className="act-row__main">
          <div className="act-row__title">{a.label}</div>
          <div className="act-row__meta">
            {a.paused && <span>Paused</span>}
            <span className="auto-row__summary">{a.summary}</span>
            {last ? (
              <span className={cx("num", `auto-run--${last.status}`)} title={new Date(last.at).toLocaleString()}>
                {RUN_WORD[last.status]} {relativeTime(last.at)}
              </span>
            ) : (
              <span>Hasn't run yet</span>
            )}
          </div>
        </div>
        <div className="act-row__actions">
          <IconButton size="sm" label={open ? "Hide history" : "History"} active={open} icon={<History size={13} />} onClick={onToggleHistory} aria-expanded={open} />
          <IconButton size="sm" label="Edit" icon={<Pencil size={13} />} disabled={disabled} onClick={onEdit} />
          <IconButton size="sm" label={a.paused ? "Resume" : "Pause"} icon={a.paused ? <Play size={13} /> : <Pause size={13} />} disabled={disabled} onClick={onPause} />
          <IconButton size="sm" label="Delete" icon={<X size={14} />} disabled={disabled} onClick={onRemove} />
        </div>
      </div>
      {open && (
        <ol className="auto-history" role="list">
          {a.history.length === 0 ? (
            <li className="auto-history__empty">Nothing yet. Each time it goes off shows here.</li>
          ) : (
            a.history.map((h, i) => (
              <li key={`${h.at}-${i}`} className="auto-history__row">
                <span className={cx("auto-history__status", `auto-run--${h.status}`)}>{RUN_WORD[h.status]}</span>
                <span className="num auto-history__when" title={new Date(h.at).toLocaleString()}>
                  {relativeTime(h.at)}
                </span>
                {h.detail && <span className="auto-history__detail selectable">{h.detail}</span>}
              </li>
            ))
          )}
        </ol>
      )}
    </li>
  );
}

// ───────────────────────── Form ─────────────────────────

function AutomationForm({ id, initial, onDone, onSaved }: { id?: string; initial: AutomationRule; onDone: () => void; onSaved: (all: AutomationInfo[]) => void }) {
  const name = useJarvis((s) => s.settings?.persona.name || "Argus");
  const [label, setLabel] = useState(initial.label);
  const [trigger, setTrigger] = useState<AutomationTrigger>(initial.trigger);
  const [actions, setActions] = useState<AutomationAction[]>(initial.actions.length ? initial.actions : [{ kind: "notify" }]);
  const [days, setDays] = useState<number[]>(initial.days ?? []);
  const [windowOn, setWindowOn] = useState(!!(initial.start && initial.end));
  const [start, setStart] = useState(initial.start ?? "09:00");
  const [end, setEnd] = useState(initial.end ?? "17:00");
  const [once, setOnce] = useState(!!initial.once);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [previewFor, setPreview] = useState<{ rule: AutomationRule; text: string } | null>(null);
  const [rooms, setRooms] = useState<string[]>([]);

  // Room names for the lights action, as suggestions (typing one still works if the lights can't be read).
  useEffect(() => {
    if (!actions.some((a) => a.kind === "lights")) return;
    let live = true;
    void rpc("lights.status", {})
      .then((s) => live && setRooms([...new Set(s.devices.filter((d) => !d.ignored && d.room).map((d) => d.room!))].sort()))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [actions.some((a) => a.kind === "lights")]);

  const rule: AutomationRule = useMemo(
    () => ({ label, trigger, actions, days, ...(windowOn ? { start, end } : {}), once }),
    [label, trigger, actions, days, windowOn, start, end, once],
  );
  const blockers = problems(rule);
  const cautions = warnings(rule, name);
  const preview = previewFor?.rule === rule ? previewFor.text : null;

  const setAction = (i: number, a: AutomationAction) => setActions((cur) => cur.map((x, j) => (j === i ? a : x)));
  const move = (i: number, by: number) =>
    setActions((cur) => {
      const j = i + by;
      if (j < 0 || j >= cur.length) return cur;
      const next = [...cur];
      [next[i], next[j]] = [next[j]!, next[i]!];
      return next;
    });
  const setTriggerKind = (k: TriggerKind) => {
    setTrigger(defaultTrigger(k));
    // Saving PDFs needs an email: swap it for "Tell me" rather than leaving a rule that can't be saved.
    if (k !== "mail") setActions((cur) => cur.map((a) => (a.kind === "save_pdfs" ? { kind: "notify" } : a)));
  };

  const save = async () => {
    if (blockers.length || saving) return;
    setSaving(true);
    try {
      // Resolving a saved place can take 30 s while the phone gets a fix.
      const r = await rpc("automations.save", { ...(id ? { id } : {}), rule: clean(rule) }, 45_000);
      onSaved(r);
      onDone();
    } catch (e) {
      toast({ title: "Couldn't save the automation", body: msg(e), level: "error" });
    } finally {
      setSaving(false);
    }
  };
  const test = async () => {
    if (blockers.length) return;
    setTesting(true);
    const r = await rpcSafe("automations.test", { rule: clean(rule) }, "Couldn't test it");
    setTesting(false);
    if (r != null) setPreview({ rule, text: r });
  };

  const field = (value: string | undefined, onChange: (v: string) => void, placeholder: string, aria: string, max = FIELD_MAX) => (
    <input className="act-form__input" value={value ?? ""} maxLength={max} placeholder={placeholder} aria-label={aria} onChange={(e) => onChange(e.target.value)} />
  );

  return (
    <form
      className="act-form auto-form"
      inert={saving}
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onDone();
        }
      }}
    >
      <input className="act-form__input" autoFocus value={label} maxLength={LABEL_MAX} placeholder="Name, e.g. Gaming mode when I play" aria-label="Name" onChange={(e) => setLabel(e.target.value)} />

      <fieldset className="auto-form__group">
        <legend>When</legend>
        <Select value={trigger.kind} onChange={(e) => setTriggerKind(e.target.value as TriggerKind)} aria-label="When this happens">
          {(Object.keys(TRIGGERS) as TriggerKind[]).map((k) => (
            <option key={k} value={k}>
              {TRIGGERS[k].label}
            </option>
          ))}
        </Select>
        {trigger.kind === "download" && field(trigger.name, (v) => setTrigger({ ...trigger, name: v }), "File name contains (optional), e.g. invoice", "File name contains")}
        {trigger.kind === "app" && field(trigger.name, (v) => setTrigger({ ...trigger, name: v }), "Program's process name, e.g. spotify.exe", "Program's process name")}
        {trigger.kind === "place" && (
          <div className="auto-form__pair">
            <Select value={trigger.on} onChange={(e) => setTrigger({ ...trigger, on: e.target.value as "arrive" | "leave" })} aria-label="Arrive or leave">
              <option value="arrive">I arrive at</option>
              <option value="leave">I leave</option>
            </Select>
            <Select value={trigger.where} onChange={(e) => setTrigger({ ...trigger, where: e.target.value as "home" | "work" })} aria-label="Place">
              <option value="home">Home</option>
              <option value="work">Work</option>
            </Select>
          </div>
        )}
        {trigger.kind === "agent" && (
          <>
            <div className="auto-form__pair">
              <Select
                value={trigger.state}
                onChange={(e) => {
                  const state = e.target.value as "finished" | "failed" | "waiting";
                  setTrigger({ kind: "agent", state, ...(trigger.name ? { name: trigger.name } : {}), ...(state === "failed" ? { count: trigger.count ?? 1 } : {}) });
                }}
                aria-label="Agent state"
              >
                <option value="finished">Finishes</option>
                <option value="failed">Fails</option>
                <option value="waiting">Is waiting for me</option>
              </Select>
              {trigger.state === "failed" && (
                <label className="auto-form__num">
                  <input
                    className="act-form__input"
                    type="number"
                    min={1}
                    max={10}
                    value={trigger.count ?? 1}
                    aria-label="Failures in a row"
                    onChange={(e) => setTrigger({ ...trigger, count: e.target.value === "" ? 1 : Math.round(Number(e.target.value)) })}
                  />
                  <span>{(trigger.count ?? 1) === 1 ? "failure" : "failures in a row"}, same thread</span>
                </label>
              )}
            </div>
            {field(trigger.name, (v) => setTrigger({ ...trigger, name: v }), "Agent's name contains (optional)", "Agent's name contains")}
          </>
        )}
        {trigger.kind === "mail" && (
          <div className="auto-form__pair">
            {field(trigger.from, (v) => setTrigger({ ...trigger, from: v }), "From (optional), e.g. orders@shop.com", "From email address")}
            {field(trigger.subject, (v) => setTrigger({ ...trigger, subject: v }), "Subject contains (optional)", "Subject contains")}
          </div>
        )}
      </fieldset>

      <fieldset className="auto-form__group">
        <legend>Do, in this order</legend>
        <ol className="auto-actions" role="list">
          {actions.map((a, i) => (
            <li key={i} className="auto-action">
              <span className="auto-action__n num">{i + 1}</span>
              <Select value={a.kind} onChange={(e) => setAction(i, defaultAction(e.target.value as ActionKind))} aria-label={`Action ${i + 1}`}>
                {(Object.keys(ACTIONS) as ActionKind[]).map((k) => (
                  <option key={k} value={k} disabled={k === "save_pdfs" && trigger.kind !== "mail"}>
                    {ACTIONS[k]}
                    {k === "save_pdfs" && trigger.kind !== "mail" ? " (email only)" : ""}
                  </option>
                ))}
              </Select>
              <div className="auto-action__fields">
                {a.kind === "notify" && field(a.text, (v) => setAction(i, { kind: "notify", text: v }), "Message (optional; says what happened)", "Message", NOTE_MAX)}
                {a.kind === "gaming" && (
                  <Select value={a.enabled ? "on" : "off"} onChange={(e) => setAction(i, { kind: "gaming", enabled: e.target.value === "on" })} aria-label="Gaming mode on or off">
                    <option value="on">On</option>
                    <option value="off">Off</option>
                  </Select>
                )}
                {a.kind === "quiet" && (
                  <label className="auto-form__num">
                    <input
                      className="act-form__input"
                      type="number"
                      min={1}
                      max={1440}
                      value={Number.isFinite(a.minutes) ? a.minutes : ""}
                      aria-label="Minutes of quiet"
                      onChange={(e) => setAction(i, { kind: "quiet", minutes: e.target.value === "" ? NaN : Math.round(Number(e.target.value)) })}
                    />
                    <span>min</span>
                  </label>
                )}
                {a.kind === "lights" && (
                  <>
                    <input className="act-form__input" list="auto-rooms" value={a.room} maxLength={100} placeholder="Room, e.g. Living room" aria-label="Room" onChange={(e) => setAction(i, { ...a, room: e.target.value })} />
                    <Select value={a.on ? "on" : "off"} onChange={(e) => setAction(i, { ...a, on: e.target.value === "on" })} aria-label="Lights on or off">
                      <option value="on">On</option>
                      <option value="off">Off</option>
                    </Select>
                  </>
                )}
                {a.kind === "save_pdfs" && <span className="auto-action__note">to your Receipts folder</span>}
              </div>
              <div className="auto-action__tools">
                <IconButton size="sm" type="button" label="Move up" icon={<ChevronUp size={13} />} disabled={i === 0} onClick={() => move(i, -1)} />
                <IconButton size="sm" type="button" label="Move down" icon={<ChevronDown size={13} />} disabled={i === actions.length - 1} onClick={() => move(i, 1)} />
                <IconButton size="sm" type="button" label="Remove" icon={<X size={13} />} disabled={actions.length === 1} onClick={() => setActions((cur) => cur.filter((_, j) => j !== i))} />
              </div>
            </li>
          ))}
        </ol>
        {actions.length < ACTIONS_MAX && (
          <div>
            <Button size="sm" type="button" variant="ghost" icon={<Plus size={13} />} onClick={() => setActions((cur) => [...cur, { kind: "notify" }])}>
              Add a step
            </Button>
          </div>
        )}
        <datalist id="auto-rooms">
          {rooms.map((r) => (
            <option key={r} value={r} />
          ))}
        </datalist>
      </fieldset>

      <fieldset className="auto-form__group">
        <legend>Only</legend>
        <div className="act-form__days" role="group" aria-label="Days">
          {WEEKDAYS.map((d, i) => (
            <button
              key={d}
              type="button"
              aria-pressed={days.includes(i)}
              className={cx("day-pill", days.includes(i) && "is-on")}
              onClick={() => setDays((cur) => (cur.includes(i) ? cur.filter((x) => x !== i) : [...cur, i]))}
            >
              {d}
            </button>
          ))}
          <span className="auto-form__hint">{days.length === 0 || days.length === 7 ? "Any day" : ""}</span>
        </div>
        <div className="auto-form__switch">
          <Switch checked={windowOn} onChange={setWindowOn} label="Only between two times" />
          <span>Between</span>
          <input className="act-form__input" type="time" value={start} disabled={!windowOn} onChange={(e) => setStart(e.target.value)} aria-label="Start time" />
          <span>and</span>
          <input className="act-form__input" type="time" value={end} disabled={!windowOn} onChange={(e) => setEnd(e.target.value)} aria-label="End time" />
          {windowOn && start && end && end < start && <span className="auto-form__hint">overnight</span>}
        </div>
        <div className="auto-form__switch">
          <Switch checked={once} onChange={setOnce} label="Only once" />
          <span>Only once, then pause</span>
        </div>
      </fieldset>

      {cautions.length > 0 && (
        <ul className="auto-notes" role="list" aria-label="What it will do by itself">
          {cautions.map((c) => (
            <li key={c}>{c}</li>
          ))}
        </ul>
      )}
      {blockers.length > 0 && (
        <ul className="auto-notes auto-notes--problem" role="list" aria-live="polite">
          {blockers.map((b) => (
            <li key={b}>{b}</li>
          ))}
        </ul>
      )}
      {preview != null && (
        <div className="auto-preview" role="status">
          <span className="auto-preview__tag">Test run · nothing was done</span>
          <p className="selectable">{preview}</p>
        </div>
      )}

      <div className="act-form__actions">
        <Button size="sm" type="button" variant="ghost" icon={<FlaskConical size={13} />} loading={testing} disabled={blockers.length > 0} onClick={() => void test()} className="auto-form__test">
          Test run
        </Button>
        <Button size="sm" type="button" onClick={onDone}>
          Cancel
        </Button>
        <Button size="sm" variant="primary" type="submit" loading={saving} disabled={blockers.length > 0}>
          {id ? "Save" : "Create"}
        </Button>
      </div>
    </form>
  );
}
