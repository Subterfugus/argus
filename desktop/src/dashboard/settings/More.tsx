import { useCallback, useEffect, useState } from "react";
import { BellOff, CalendarDays, DatabaseBackup, EyeOff, History, Lightbulb, LightbulbOff, Plus, RefreshCw, Smartphone, Trash2, X } from "lucide-react";
import type { AgentNotices, QuietSource, BackupInfo, BackupMirror, BackupRestoreResult, BriefingLength, BriefingPrefs, CalendarFeed, LightPreset, LightsStatus, NoticeSettings } from "@jarvis/protocol";
import { Button, IconButton, Modal, MoreText, Segmented, Select, Switch, TextInput, cx } from "@/components/ui";
import { formatBytes, relativeTime } from "@/lib/format";
import { onCoreEvent, patchSettings, rpc, rpcSafe, toast, useJarvis } from "@/lib/store";
import { Group, Row } from "./Settings";
import { pcName, useMainPc } from "../Satellite";

// ───────────────────────── Reminders and quiet hours ─────────────────────────

export function NotificationsSection() {
  const s = useJarvis((x) => x.settings!);
  const main = useMainPc();
  const name = s.persona.name || "Argus";
  const announce = s.announce ?? { speak: false, quietHours: { enabled: false, start: "22:30", end: "07:00" } };
  const q = announce.quietHours;
  const setQuiet = (patch: Partial<typeof q>) => void patchSettings({ announce: { ...announce, quietHours: { ...q, ...patch } } });
  // "Quiet hours until 7" (asked by voice or chat): a temporary override; null in a patch clears it.
  const quietUntil = q.until && q.until > Date.now() ? new Date(q.until).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : null;
  return (
    <>
      <Group title="Reminders and timers" description={`How ${name} gets your attention when something is due. You always get a notification on this PC and your phone.`}>
        <Row label="Say it out loud" hint={`${name} also speaks reminders and timers on ${pcName(main)} and opens the popup.`} htmlFor="announce-speak">
          <Switch id="announce-speak" label="Say reminders out loud" checked={announce.speak} onChange={(v) => void patchSettings({ announce: { ...announce, speak: v } })} />
        </Row>
      </Group>
      <Group title="Quiet hours" description={`During quiet hours ${name} never speaks up, the wake word is off and phone notifications are silent. Push-to-talk still works.`}>
        {quietUntil && (
          <Row label={`Quiet until ${quietUntil}`} hint="You asked for this; it ends by itself.">
            <Button size="sm" onClick={() => void patchSettings({ announce: { quietHours: { until: null as unknown as number } } })}>
              End now
            </Button>
          </Row>
        )}
        <Row label="Use quiet hours" htmlFor="quiet-on">
          <Switch id="quiet-on" label="Use quiet hours" checked={q.enabled} onChange={(v) => setQuiet({ enabled: v })} />
        </Row>
        <Row label="From" htmlFor="quiet-start">
          <TextInput id="quiet-start" type="time" className="time-input" value={q.start} disabled={!q.enabled} onChange={(e) => e.target.value && setQuiet({ start: e.target.value })} />
        </Row>
        <Row label="Until" htmlFor="quiet-end">
          <TextInput id="quiet-end" type="time" className="time-input" value={q.end} disabled={!q.enabled} onChange={(e) => e.target.value && setQuiet({ end: e.target.value })} />
        </Row>
      </Group>
      <Group
        title="Morning briefing"
        description="Weather, today's plans and what changed overnight, reminders, coding agents and news picked for you."
        more="It's spoken short; the written version, with links, is in its chat."
      >
        <Row label="Brief me when I sit down" hint={`The first time you use ${pcName(main)} between 5 am and noon. Once a day.`} htmlFor="brief-auto">
          <Switch id="brief-auto" label="Brief me when I sit down" checked={s.briefing?.auto ?? false} onChange={(v) => void patchSettings({ briefing: { auto: v } })} />
        </Row>
        <Row label="Length" hint="How much it says. Detailed reads more news and searches more of your topics.">
          <Segmented<BriefingLength>
            label="Briefing length"
            size="sm"
            value={s.briefing?.length ?? "normal"}
            options={[
              { value: "short", label: "Short" },
              { value: "normal", label: "Normal" },
              { value: "detailed", label: "Detailed" },
            ]}
            onChange={(v) => void patchSettings({ briefing: { length: v } })}
          />
        </Row>
        <Row label="Brief me now">
          <Button size="sm" onClick={() => void rpcSafe("briefing.run", {}, "Couldn't start the briefing").then((r) => r && toast({ title: "Briefing started", body: "It's in Conversations.", level: "success" }, 2500))}>
            Brief me
          </Button>
        </Row>
      </Group>
      <BriefingNewsGroup />
    </>
  );
}

/** The topics the briefing's news follows, suggestions from memory (added only on a click), and "more/less of". */
function BriefingNewsGroup() {
  const s = useJarvis((x) => x.settings!);
  const name = s.persona.name || "Argus";
  const interests = s.briefing?.interests ?? [];
  const [prefs, setPrefs] = useState<BriefingPrefs | null>(null);
  const [draft, setDraft] = useState("");
  const load = useCallback(() => void rpcSafe("briefing.prefs", {}, "Couldn't read the briefing's topics").then((p) => p && setPrefs(p)), []);
  useEffect(load, [load, interests.length]);
  const save = (list: string[]) => void patchSettings({ briefing: { interests: list } });
  const add = (t: string) => {
    const v = t.replace(/\s+/g, " ").trim();
    if (!v || interests.some((x) => x.toLowerCase() === v.toLowerCase())) return;
    save([...interests, v]);
  };
  const feedback = [...(prefs?.more ?? []).map((t) => `more ${t}`), ...(prefs?.less ?? []).map((t) => `less ${t}`)];
  return (
    <Group
      title="Your news"
      description={`Topics ${name} follows for your briefing: it reads outlets for them and searches each one, and says why each story is there.`}
      more="You can also just say “less sport” or “more about AI”."
    >
      {interests.length > 0 && (
        <ul className="feed-list" role="list">
          {interests.map((t) => (
            <li key={t} className="feed">
              <div className="feed__main">
                <div className="feed__name">{t}</div>
              </div>
              <IconButton size="sm" label={`Stop following ${t}`} icon={<X size={14} />} onClick={() => save(interests.filter((x) => x !== t))} />
            </li>
          ))}
        </ul>
      )}
      <Row label="Follow a topic" htmlFor="brief-topic">
        <form
          className="inline-form"
          onSubmit={(e) => {
            e.preventDefault();
            add(draft);
            setDraft("");
          }}
        >
          <TextInput id="brief-topic" placeholder="e.g. Formula 1, astronomy, Austin" value={draft} maxLength={60} onChange={(e) => setDraft(e.target.value)} />
          <Button size="sm" type="submit" disabled={!draft.trim()}>
            Follow
          </Button>
        </form>
      </Row>
      {!!prefs?.suggested.length && (
        <Row label="From what I know about you" hint={`${name} found these in its memory. Nothing is followed until you add it.`}>
          <div className="suggest-list">
            {prefs.suggested.map((t) => (
              <Button key={t} size="sm" variant="ghost" icon={<Plus size={13} />} onClick={() => add(t)}>
                {t}
              </Button>
            ))}
          </div>
        </Row>
      )}
      {feedback.length > 0 && (
        <Row label="You asked for" hint={feedback.join(" · ")}>
          <Button size="sm" variant="ghost" onClick={() => void rpcSafe("briefing.forgetFeedback", {}, "Couldn't forget that").then((p) => p && setPrefs(p))}>
            Forget these
          </Button>
        </Row>
      )}
    </Group>
  );
}

// ───────────────────────── Speaking up (notices) ─────────────────────────

const NOTICE_DEFAULTS: NoticeSettings = { leaveTime: true, deliveries: true, digest: false, apps: [], muted: [] };

/** Kinds of notice that can be switched off one by one (Settings.notices.quiet). */
const QUIET_ROWS: { id: QuietSource; label: string; hint: string }[] = [
  { id: "mail", label: "Email and meetings", hint: "Mail that needs you, clashes on your calendar, a meeting someone moved or cancelled." },
  { id: "watcher", label: "Watchers", hint: "A price, a headline, a package or a flight you asked to be told about." },
  { id: "money", label: "Money", hint: "Bills coming due, unusual charges, a budget near its limit." },
  { id: "system", label: "This PC's health", hint: "Low disk space, a failing drive, updates waiting on a restart." },
  { id: "study", label: "Study", hint: "One nudge in the evening when cards are due." },
];

export function NoticesSection() {
  const s = useJarvis((x) => x.settings!);
  const name = s.persona.name || "Argus";
  const n = s.notices ?? NOTICE_DEFAULTS;
  const set = (patch: Partial<NoticeSettings>) => void patchSettings({ notices: { ...n, ...patch } });
  const spoken = s.announce?.speak ? "Said out loud too when you're at this PC and free." : "Shown, not spoken (turn on “Say it out loud” in Briefing & reminders to hear them).";
  return (
    <>
      <Group
        title="What to tell you"
        description={`${name} speaks up only when something is worth the interruption, and holds the rest while you're in a fullscreen game, away or in quiet hours.`}
        more={`Everything it tells you or holds back is listed in Activity. ${spoken}`}
      >
        <Row
          label="When to leave"
          hint={
            <>
              For calendar events with an address: a heads-up 10 minutes before you need to set off, and “leave now” if you're still here.
              {!s.location && <span className="row__hint-warn"> Set your home in Location &amp; units (or connect your phone) so {name} knows where you're leaving from.</span>}
            </>
          }
          more="Drive times are typical, without live traffic."
          htmlFor="notice-leave"
        >
          <Switch id="notice-leave" label="When to leave" checked={n.leaveTime} onChange={(v) => set({ leaveTime: v })} />
        </Row>
        <Row
          label="Deliveries"
          hint="“Your package was delivered”, from Amazon, UPS, FedEx, USPS, DHL and other delivery apps on your phone."
          more="Needs notification access in the Argus app on the phone."
          htmlFor="notice-deliveries"
        >
          <Switch id="notice-deliveries" label="Deliveries" checked={n.deliveries} onChange={(v) => set({ deliveries: v })} />
        </Row>
        <Row
          label="Phone digest"
          hint={
            n.apps.length ? (
              <MoreText more="Codes, banking and anything sensitive-looking never leave the phone.">
                Texts and missed calls from the apps below, grouped by person (“Mom texted twice”). Only names and counts, never the message.
              </MoreText>
            ) : (
              <>
                Texts and missed calls, grouped by person (“Mom texted twice”). <span className="row__hint-warn">Pick the apps first on your phone: Argus app, Settings, Speaking up.</span>
              </>
            )
          }
          htmlFor="notice-digest"
        >
          <Switch id="notice-digest" label="Phone digest" checked={n.digest} disabled={!n.apps.length && !n.digest} onChange={(v) => set({ digest: v })} />
        </Row>
        <Row
          label="Coding agents"
          hint="T3 Code agents: when one finishes, stops with an error, or is waiting for you."
          more="“Only when one needs me” leaves out the finished and failed ones. The agent wall and “what are my agents doing?” work either way."
        >
          <Segmented<AgentNotices>
            label="Coding agent notices"
            size="sm"
            value={n.agents ?? "all"}
            options={[
              { value: "all", label: "All" },
              { value: "waiting", label: "Only when one needs me" },
              { value: "off", label: "Off" },
            ]}
            onChange={(v) => set({ agents: v })}
          />
        </Row>
      </Group>
      <Group title="Also tell me about" description={`Switch one off and ${name} says nothing about it. It stays in your briefing and on its own page.`}>
        {QUIET_ROWS.map((q) => (
          <Row key={q.id} label={q.label} hint={q.hint} htmlFor={`notice-${q.id}`}>
            <Switch
              id={`notice-${q.id}`}
              label={q.label}
              checked={!n.quiet?.includes(q.id)}
              onChange={(on) => set({ quiet: QUIET_ROWS.map((x) => x.id).filter((id) => (id === q.id ? !on : !!n.quiet?.includes(id))) })}
            />
          </Row>
        ))}
      </Group>
      {n.apps.length > 0 && (
        <Group title="Apps the digest reads" description="Picked on the phone. Remove one here to stop it.">
          <ul className="feed-list" role="list">
            {n.apps.map((a) => (
              <li key={a.pkg} className="feed">
                <Smartphone size={16} className="feed__icon" />
                <div className="feed__main">
                  <div className="feed__name">{a.name}</div>
                  <div className="feed__meta">
                    <span>{a.pkg}</span>
                  </div>
                </div>
                <IconButton size="sm" label={`Stop reading ${a.name}`} icon={<Trash2 size={14} />} onClick={() => set({ apps: n.apps.filter((x) => x.pkg !== a.pkg) })} />
              </li>
            ))}
          </ul>
        </Group>
      )}
      {n.muted.length > 0 && (
        <Group title="Muted" description={`People and apps you told ${name} to stop telling you about.`}>
          <ul className="feed-list" role="list">
            {n.muted.map((m) => (
              <li key={m} className="feed">
                <BellOff size={16} className="feed__icon" />
                <div className="feed__main">
                  <div className="feed__name">{m.charAt(0).toUpperCase() + m.slice(1)}</div>
                </div>
                <IconButton size="sm" label={`Unmute ${m}`} icon={<X size={14} />} onClick={() => set({ muted: n.muted.filter((x) => x !== m) })} />
              </li>
            ))}
          </ul>
        </Group>
      )}
    </>
  );
}

// ───────────────────────── Calendar ─────────────────────────

export function CalendarSettingsSection() {
  const conn = useJarvis((x) => x.conn);
  // On a PC connected to a main PC: the main PC's calendars (relayed).
  const main = useMainPc();
  const [feeds, setFeeds] = useState<CalendarFeed[] | null>(null);
  const [url, setUrl] = useState("");
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    void rpc("calendar.feeds", {}).then(setFeeds, () => setFeeds([]));
  }, []);
  useEffect(() => {
    if (conn === "connected") load();
  }, [conn, load]);

  const add = async () => {
    const u = url.trim();
    if (!u) return;
    setBusy(true);
    try {
      const f = await rpc("calendar.addFeed", { url: u, ...(label.trim() ? { name: label.trim() } : {}) }, 30_000);
      setFeeds((cur) => [...(cur ?? []).filter((x) => x.id !== f.id), f]);
      setUrl("");
      setLabel("");
      toast({ title: `Added ${f.name}`, body: f.eventCount != null ? `${f.eventCount} events found.` : undefined, level: "success" }, 2500);
    } catch (e) {
      toast({ title: "Couldn't add that calendar", body: e instanceof Error ? e.message : String(e), level: "error" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Group title="Your calendars" description="Classes, events and deadlines from these calendars show up in Calendar and your briefing, and Argus can answer “what's due this week?”.">
        {feeds == null ? null : feeds.length === 0 ? (
          <p className="settings__note">No calendars yet.</p>
        ) : (
          <ul className="feed-list" role="list">
            {feeds.map((f) => (
              <li key={f.id} className="feed">
                <CalendarDays size={16} className={cx("feed__icon", !f.ok && "is-bad")} />
                <div className="feed__main">
                  <div className="feed__name">{f.name}</div>
                  <div className="feed__meta">
                    <span>{f.host}</span>
                    {f.ok ? (
                      <span>
                        {f.eventCount ?? 0} events{f.lastFetchedAt ? `, updated ${relativeTime(f.lastFetchedAt)}` : ""}
                      </span>
                    ) : (
                      <span className="feed__error">{f.lastError ?? "Couldn't load"}</span>
                    )}
                  </div>
                </div>
                <IconButton
                  size="sm"
                  label={`Remove ${f.name}`}
                  icon={<Trash2 size={14} />}
                  onClick={() =>
                    void rpcSafe("calendar.removeFeed", { id: f.id }, "Couldn't remove it").then((r) => r && setFeeds((cur) => (cur ?? []).filter((x) => x.id !== f.id)))
                  }
                />
              </li>
            ))}
          </ul>
        )}
      </Group>
      <Group title="Add a calendar" description={`Paste a private calendar link (it ends in .ics or starts with webcal://). The link stays on ${pcName(main)}.`}>
        <Row label="Calendar link" htmlFor="cal-url">
          <TextInput id="cal-url" className="wide-input" placeholder="https://…/calendar.ics" spellCheck={false} autoComplete="off" value={url} onChange={(e) => setUrl(e.target.value)} />
        </Row>
        <Row label="Name" hint="Optional, e.g. School" htmlFor="cal-name">
          <div className="inline-field">
            <TextInput id="cal-name" placeholder="School" value={label} onChange={(e) => setLabel(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void add()} />
            <Button variant="primary" loading={busy} disabled={!url.trim() || conn !== "connected"} onClick={() => void add()}>
              Add
            </Button>
          </div>
        </Row>
        <details className="howto">
          <summary>Where do I find the link?</summary>
          <ul>
            <li>
              <b>Canvas:</b> Calendar, then Calendar Feed at the bottom right. Copy the link.
            </li>
            <li>
              <b>Google Calendar:</b> Settings, pick the calendar, then “Secret address in iCal format”.
            </li>
            <li>
              <b>Outlook:</b> Settings, Calendar, Shared calendars, Publish a calendar, then copy the ICS link.
            </li>
          </ul>
        </details>
      </Group>
    </>
  );
}

// ───────────────────────── Lights ─────────────────────────

const COUNTRIES: { code: string; name: string }[] = [
  { code: "US", name: "United States" },
  { code: "CA", name: "Canada" },
  { code: "GB", name: "United Kingdom" },
  { code: "AU", name: "Australia" },
  { code: "DE", name: "Germany" },
  { code: "FR", name: "France" },
  { code: "IN", name: "India" },
  { code: "JP", name: "Japan" },
  { code: "CN", name: "China" },
  { code: "BR", name: "Brazil" },
  { code: "MX", name: "Mexico" },
];

export function LightsSection() {
  const conn = useJarvis((x) => x.conn);
  const name = useJarvis((x) => x.settings?.persona.name || "Argus");
  const [status, setStatus] = useState<LightsStatus | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [country, setCountry] = useState("CA");
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    if (conn !== "connected") return;
    void rpc("lights.status", {}).then(setStatus, () => setStatus(null));
  }, [conn]);
  useEffect(() => onCoreEvent((e) => e.ev === "lights.updated" && setStatus(e.data)), []);

  const run = async (key: string, fn: () => Promise<LightsStatus>, fail: string) => {
    setBusy(key);
    try {
      setStatus(await fn());
      return true;
    } catch (e) {
      toast({ title: fail, body: e instanceof Error ? e.message : String(e), level: "error" });
      return false;
    } finally {
      setBusy(null);
    }
  };

  if (!status) return null;

  // A sign-in form, so it works from a PC connected to the main PC too (the main PC signs in).
  if (!status.signedIn)
    return (
      <Group
        title="AiDot lights"
        description={`Sign in with your AiDot app account and ${name} can turn your lights on and off, dim them and change their colour, by voice or text, from this PC or your phone.`}
        more="Your password is used once to sign in and isn't saved."
      >
        <>
            {status.error && <p className="settings__note settings__note--warn">{status.error}</p>}
            <Row label="Email" htmlFor="aidot-email">
              <TextInput id="aidot-email" type="email" autoComplete="off" spellCheck={false} value={email} onChange={(e) => setEmail(e.target.value)} />
            </Row>
            <Row label="Password" htmlFor="aidot-password">
              <TextInput id="aidot-password" type="password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} />
            </Row>
            <Row label="Country" hint="The one you picked in the AiDot app." htmlFor="aidot-country">
              <Select id="aidot-country" value={country} onChange={(e) => setCountry(e.target.value)}>
                {COUNTRIES.map((c) => (
                  <option key={c.code} value={c.code}>
                    {c.name}
                  </option>
                ))}
              </Select>
            </Row>
            <Row label="">
              <Button
                variant="primary"
                loading={busy === "in"}
                disabled={!email.trim() || !password || conn !== "connected"}
                onClick={() =>
                  void run("in", () => rpc("lights.signIn", { email: email.trim(), password, country }, 45_000), "Couldn't sign in to AiDot").then((ok) => ok && setPassword(""))
                }
              >
                Sign in
              </Button>
            </Row>
        </>
      </Group>
    );

  const shown = status.devices.filter((d) => !d.ignored);
  const ignored = status.devices.filter((d) => d.ignored);
  const rooms = [...new Set(shown.map((d) => d.room ?? "Other"))];
  const ignore = (id: string, on: boolean, label: string) =>
    void run(`ignore:${id}`, () => rpc("lights.ignore", { id, ignored: on }), on ? `Couldn't ignore ${label}` : `Couldn't bring back ${label}`);
  return (
    <>
      <Group title="AiDot lights" description={`Signed in as ${status.account ?? "your AiDot account"}. Ask ${name} things like “dim the bedroom to 30%” or “lights off”.`}>
        <Row label="Lights">
          <div className="inline-field">
            <Button size="sm" variant="ghost" icon={<RefreshCw size={13} />} loading={busy === "refresh"} onClick={() => void run("refresh", () => rpc("lights.refresh", {}, 30_000), "Couldn't refresh")}>
              Refresh
            </Button>
            <Button size="sm" variant="ghost" loading={busy === "out"} onClick={() => void run("out", () => rpc("lights.signOut", {}), "Couldn't sign out")}>
              Sign out
            </Button>
          </div>
        </Row>
        {status.error && <p className="settings__note settings__note--warn">{status.error}</p>}
      </Group>
      {shown.length > 0 && <LightPresetsGroup name={name} onStatus={setStatus} />}
      {status.devices.length === 0 ? (
        <Group title="No lights found" description="Add your bulbs in the AiDot app first, then press Refresh.">
          <span />
        </Group>
      ) : (
        rooms.map((room) => (
          <Group key={room} title={room}>
            <ul className="light-list" role="list">
              {shown
                .filter((d) => (d.room ?? "Other") === room)
                .map((d) => (
                  <li key={d.id} className={cx("light", d.on && "is-on", !d.online && "is-offline")}>
                    <span className="light__icon">{d.on ? <Lightbulb size={16} /> : <LightbulbOff size={16} />}</span>
                    <span className="light__name">{d.name}</span>
                    {!d.online ? (
                      <span className="light__offline" title={d.unreachableSince ? new Date(d.unreachableSince).toLocaleString() : undefined}>
                        {d.unreachableSince ? `Hasn't answered since ${sinceText(d.unreachableSince)}` : "Offline"}
                      </span>
                    ) : (
                      <>
                        <LightLevel id={d.id} name={d.name} value={d.brightness ?? 100} disabled={!d.on} onSet={setStatus} />
                        <Switch label={`${d.name} on`} checked={!!d.on} onChange={(v) => void rpc("lights.set", { id: d.id, on: v }).then(setStatus, (e) => toast({ title: "Couldn't change the light", body: String(e?.message ?? e), level: "error" }))} />
                      </>
                    )}
                    <IconButton className="light__ignore" size="sm" icon={<EyeOff size={14} />} label={`Ignore ${d.name}`} title={`Ignore ${d.name}: ${name} won't count or control it`} disabled={!!busy} onClick={() => ignore(d.id, true, d.name)} />
                  </li>
                ))}
            </ul>
          </Group>
        ))
      )}
      {ignored.length > 0 && (
        <Group title="Ignored" description={`${name} acts as if these aren't there: they're left out of “all the lights”, rooms and presets.`} more="Handy for a bulb you've thrown away that's still on the AiDot account.">
          <ul className="light-list" role="list">
            {ignored.map((d) => (
              <li key={d.id} className="light is-ignored">
                <span className="light__icon">
                  <LightbulbOff size={16} />
                </span>
                <span className="light__name">
                  {d.name}
                  {d.room && <span className="light__room">{d.room}</span>}
                </span>
                <Button size="sm" variant="ghost" loading={busy === `ignore:${d.id}`} disabled={!!busy && busy !== `ignore:${d.id}`} onClick={() => ignore(d.id, false, d.name)}>
                  Stop ignoring
                </Button>
              </li>
            ))}
          </ul>
        </Group>
      )}
    </>
  );
}

/** Rough colour of white light at a temperature (kelvin), for the preset swatches. */
function kelvinRgb(k: number): string {
  const t = Math.max(1000, Math.min(10000, k)) / 100;
  const r = t <= 66 ? 255 : 329.7 * Math.pow(t - 60, -0.1332);
  const g = t <= 66 ? 99.47 * Math.log(t) - 161.12 : 288.12 * Math.pow(t - 60, -0.0755);
  const b = t >= 66 ? 255 : t <= 19 ? 0 : 138.52 * Math.log(t - 10) - 305.04;
  const c = (v: number) => Math.round(Math.max(0, Math.min(255, v)));
  return `rgb(${c(r)}, ${c(g)}, ${c(b)})`;
}

/** What a preset looks like: one glow for a look, a ring of each light's colour for a saved preset. */
function presetSwatch(p: LightPreset): { fill: string; level: number } {
  const tone = (l: { on: boolean; colorTemp?: number; color?: string }) => (!l.on ? "rgb(40, 40, 46)" : l.color ?? kelvinRgb(l.colorTemp ?? 3500));
  if (p.look) return { fill: tone(p.look), level: p.look.on ? (p.look.brightness ?? 100) / 100 : 0 };
  const ls = p.lights ?? [];
  const on = ls.filter((l) => l.on);
  const level = on.length ? on.reduce((s, l) => s + (l.brightness ?? 100), 0) / on.length / 100 : 0;
  if (ls.length <= 1) return { fill: ls[0] ? tone(ls[0]) : "rgb(40, 40, 46)", level };
  const step = 360 / ls.length;
  return { fill: `conic-gradient(${ls.map((l, i) => `${tone(l)} ${i * step}deg ${(i + 1) * step}deg`).join(", ")})`, level };
}

/** "Nov 20, 14:05" (the year too when it isn't this year): when a light stopped answering. */
function sinceText(ts: number, now = new Date()): string {
  const d = new Date(ts);
  const date = d.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(d.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}) });
  return `${date}, ${d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}`;
}

/** Lighting presets: built-in looks plus saved ones. One tap applies; "Save current" snapshots the lights. */
function LightPresetsGroup({ name, onStatus }: { name: string; onStatus: (s: LightsStatus) => void }) {
  const conn = useJarvis((x) => x.conn);
  const [presets, setPresets] = useState<LightPreset[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState("");

  useEffect(() => {
    if (conn !== "connected") return;
    void rpc("lights.presets", {}).then(setPresets, () => setPresets(null));
  }, [conn]);
  useEffect(() => onCoreEvent((e) => e.ev === "lights.presets" && setPresets(e.data)), []);

  if (!presets) return null;
  const apply = async (p: LightPreset) => {
    setBusy(p.id);
    try {
      onStatus(await rpc("lights.applyPreset", { id: p.id }, 20_000));
    } catch (e) {
      toast({ title: `Couldn't apply ${p.name}`, body: e instanceof Error ? e.message : String(e), level: "error" });
    } finally {
      setBusy(null);
    }
  };
  const save = async () => {
    setBusy("save");
    try {
      setPresets(await rpc("lights.savePreset", { name: draft.trim() }));
      toast({ title: `Saved "${draft.trim()}"`, body: `Tap it here, or ask ${name} for it by name.`, level: "success" });
      setDraft("");
      setSaving(false);
    } catch (e) {
      toast({ title: "Couldn't save the preset", body: e instanceof Error ? e.message : String(e), level: "error" });
    } finally {
      setBusy(null);
    }
  };
  const remove = async (p: LightPreset) => {
    try {
      setPresets(await rpc("lights.deletePreset", { id: p.id }));
    } catch (e) {
      toast({ title: `Couldn't delete ${p.name}`, body: e instanceof Error ? e.message : String(e), level: "error" });
    }
  };

  return (
    <Group title="Presets" description={`Tap one to set every light. Ask ${name} for a preset by name, or for one room only: “movie mode in the bedroom”.`}>
      <ul className="lp-grid" role="list">
        {presets.map((p) => {
          const sw = presetSwatch(p);
          return (
            <li key={p.id} className="lp">
              <button className={cx("lp__btn", busy === p.id && "is-busy")} disabled={!!busy || conn !== "connected"} onClick={() => void apply(p)}>
                <span className="lp__swatch" style={{ ["--fill" as string]: sw.fill, ["--level" as string]: String(sw.level) }} aria-hidden="true" />
                <span className="lp__name">{p.name}</span>
                <span className="lp__meta">
                  {p.look
                    ? p.look.on
                      ? `${p.look.brightness ?? 100}%`
                      : "Off"
                    : `${p.lights?.length ?? 0} light${p.lights?.length === 1 ? "" : "s"}${p.room ? ` · ${p.room}` : ""}`}
                </span>
              </button>
              {!p.builtIn && (
                <IconButton className="lp__del" size="sm" label={`Delete ${p.name}`} icon={<X size={12} />} onClick={() => void remove(p)} />
              )}
            </li>
          );
        })}
        <li className="lp">
          {saving ? (
            <form
              className="lp__save"
              onSubmit={(e) => {
                e.preventDefault();
                if (draft.trim()) void save();
              }}
            >
              <TextInput autoFocus placeholder="Name, e.g. Reading" aria-label="Preset name" value={draft} maxLength={40} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => e.key === "Escape" && setSaving(false)} />
              <div className="lp__save-actions">
                <Button size="sm" variant="primary" type="submit" loading={busy === "save"} disabled={!draft.trim()}>
                  Save
                </Button>
                <Button size="sm" variant="ghost" type="button" onClick={() => setSaving(false)}>
                  Cancel
                </Button>
              </div>
            </form>
          ) : (
            <button className="lp__btn lp__btn--add" disabled={!!busy || conn !== "connected"} onClick={() => setSaving(true)}>
              <span className="lp__swatch lp__swatch--add" aria-hidden="true">
                <Plus size={16} />
              </span>
              <span className="lp__name">Save current</span>
              <span className="lp__meta">How the lights are now</span>
            </button>
          )}
        </li>
      </ul>
    </Group>
  );
}

/** Brightness that only reaches the bulb when you let go (not on every pixel of the drag). */
function LightLevel({ id, name, value, disabled, onSet }: { id: string; name: string; value: number; disabled: boolean; onSet: (s: LightsStatus) => void }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  const commit = () => {
    if (v !== value) void rpc("lights.set", { id, brightness: v }).then(onSet, () => setV(value));
  };
  return (
    <input
      type="range"
      className="light__range"
      aria-label={`${name} brightness`}
      min={1}
      max={100}
      value={v}
      disabled={disabled}
      style={{ ["--pct" as string]: `${v}%` }}
      onChange={(e) => setV(Number(e.target.value))}
      onPointerUp={commit}
      onKeyUp={commit}
    />
  );
}

// ───────────────────────── Backups ─────────────────────────

const BACKUP_KIND: Record<BackupInfo["kind"], string> = {
  daily: "Daily",
  manual: "Made by you",
  "before-update": "Before an update",
  "before-restore": "Before a restore",
};

const failed = (title: string, e: unknown) => toast({ title, body: e instanceof Error ? e.message : String(e), level: "error" });

const backupWhen = (t: number) => new Date(t).toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
/** A backup's time from its name ("jarvis-20261124-151304-daily.db"), or the name. */
const backupWhenName = (n: string) => {
  const m = /^jarvis-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-/.exec(n);
  return m ? backupWhen(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!)) : n;
};

/** The optional second folder (another drive, OneDrive) every new backup is copied to. */
function MirrorRow({ mirror, editable, onChange }: { mirror: BackupMirror | null; editable: boolean; onChange: (m: BackupMirror) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const save = async (dir: string | null) => {
    setSaving(true);
    const m = await rpc("backups.setMirror", { dir }, 120_000).catch((e) => (failed("Couldn't use that folder", e), null));
    setSaving(false);
    if (m) {
      onChange(m);
      setDraft(null);
    }
  };
  const dir = mirror?.dir ?? null;
  const hint = mirror?.lastError
    ? mirror.lastError
    : dir
      ? `Each backup is copied to ${dir}${mirror?.lastAt ? `; the newest there is from ${backupWhen(mirror.lastAt)}` : ""}. Mail sign-ins and the pairing key stay on this PC.`
      : "Also copy each backup to another drive or a OneDrive folder, in case this disk fails. Mail sign-ins and the pairing key stay on this PC.";
  return (
    <Row label="Second copy" hint={hint}>
      {editable && draft === null && (
        <>
          <Button size="sm" variant="ghost" onClick={() => setDraft(dir ?? "")}>
            {dir ? "Change" : "Choose folder"}
          </Button>
          {dir && (
            <Button size="sm" variant="ghost" loading={saving} onClick={() => void save(null)}>
              Stop
            </Button>
          )}
        </>
      )}
      {editable && draft !== null && (
        <>
          <TextInput
            autoFocus
            className="wide-input"
            placeholder="D:\Argus backups"
            aria-label="Second backup folder"
            spellCheck={false}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => (e.key === "Enter" ? void save(draft) : e.key === "Escape" && setDraft(null))}
          />
          <Button size="sm" loading={saving} disabled={!draft.trim()} onClick={() => void save(draft)}>
            Save
          </Button>
          <Button size="sm" variant="ghost" disabled={saving} onClick={() => setDraft(null)}>
            Cancel
          </Button>
        </>
      )}
    </Row>
  );
}

function restoreAccessNote(r: BackupRestoreResult): string {
  // Older cores could report success after skipping a missing table. Only trust per-list results.
  if (!r.carriedLists) return "This restore didn't record the source of each list. Check Devices and the remembered approvals in Settings → Autonomy.";
  if (r.carriedLists.devices && r.carriedLists.grants) return "Paired devices and remembered approvals stayed as they were before the restore.";
  if (r.carriedLists.devices) return "Paired devices stayed current. Review the backup's remembered approvals in Settings → Autonomy.";
  if (r.carriedLists.grants) return "Remembered approvals stayed current. Review the backup's paired devices in Devices.";
  return "Review the backup's paired devices in Devices and remembered approvals in Settings → Autonomy. Removed access may have returned.";
}

/** Copies of Argus's database (chats, memories, lists, calendar, timers, paired devices) and restoring one. */
export function BackupsSection() {
  const conn = useJarvis((x) => x.conn);
  const name = useJarvis((x) => x.settings?.persona.name) || "Argus";
  // On a PC connected to a main PC these are the main PC's backups, and a restore restarts Argus there.
  const main = useMainPc();
  const who = main ? `${name} on ${main}` : name;
  const [list, setList] = useState<BackupInfo[] | null>(null);
  const [making, setMaking] = useState(false);
  const [restoring, setRestoring] = useState<BackupInfo | null>(null);
  const [working, setWorking] = useState(false);
  const [lastError, setLastError] = useState<string | null>(null);
  const [lastRestore, setLastRestore] = useState<BackupRestoreResult | null>(null);
  const [mirror, setMirror] = useState<BackupMirror | null>(null);

  const load = useCallback(() => {
    void rpc("backups.list", {}).then(
      (r) => {
        setList(r.backups);
        setLastError(r.lastError ?? null);
        setLastRestore(r.lastRestore ?? null);
        setMirror(r.mirror ?? null);
      },
      () => setList([]),
    );
  }, []);
  useEffect(() => {
    if (conn === "connected") load();
  }, [conn, load]);

  const backUp = async () => {
    setMaking(true);
    const b = await rpc("backups.create", {}, 120_000).catch((e) => (failed("Couldn't back up", e), null));
    setMaking(false);
    if (b) {
      toast({ title: "Backed up", body: `${formatBytes(b.bytes)} saved.`, level: "success" }, 2500);
      load();
    }
  };

  const restore = async () => {
    if (!restoring) return;
    setWorking(true);
    const r = await rpc("backups.restore", { name: restoring.name }, 120_000).catch((e) => (failed("Couldn't restore that backup", e), null));
    setWorking(false);
    setRestoring(null);
    if (r)
      toast(
        r.restarting
          ? { title: `Restoring the backup from ${backupWhen(restoring.at)}`, body: `${who} restarts to finish. It takes a few seconds${main ? "; this PC reconnects by itself" : ""}.`, level: "info" }
          : { title: "Backup ready to restore", body: `Restart ${who} to finish.`, level: "info" },
      );
  };

  const last = list?.[0];
  return (
    <>
      <Group
        description={`Once a day ${name} keeps a copy of your chats, memories, lists, calendar, timers and paired devices on ${pcName(main)}, with the mail settings and sign-ins and the pairing key beside it.`}
        more="Kept: the last 7 days, one a week for the month before, and the ones you make. Other keys and sign-ins aren't in it."
      >
        <Row label="Last backup" hint={last ? `${backupWhen(last.at)}, ${formatBytes(last.bytes)}` : list ? "None yet" : undefined}>
          <Button size="sm" icon={<DatabaseBackup size={14} />} loading={making} disabled={conn !== "connected"} onClick={() => void backUp()}>
            Back up now
          </Button>
        </Row>
        {lastError && (
          <Row label="Daily backup" hint={<span className="row__hint-warn">The last one didn't happen: {lastError}</span>}>
            {null}
          </Row>
        )}
        {lastRestore?.result === "failed" && (
          <Row
            label="Last restore"
            hint={
              <span className="row__hint-warn">
                The restore {lastRestore.name ? `of the backup from ${backupWhenName(lastRestore.name)} ` : ""}on {backupWhen(lastRestore.at)} didn't happen: {(lastRestore.error ?? "no reason given").replace(/\.$/, "")}. Nothing was changed.
              </span>
            }
          >
            {null}
          </Row>
        )}
        {lastRestore?.result === "restored" && Date.now() - lastRestore.at < 7 * 86_400_000 && (
          <Row
            label="Last restore"
            hint={<>
              The backup {lastRestore.name ? `from ${backupWhenName(lastRestore.name)} ` : ""}was restored on {backupWhen(lastRestore.at)}.{" "}
              <span className={lastRestore.carriedLists?.devices && lastRestore.carriedLists.grants ? undefined : "row__hint-warn"}>{restoreAccessNote(lastRestore)}</span>
            </>}
          >
            {null}
          </Row>
        )}
        <MirrorRow mirror={mirror} editable={!main && conn === "connected"} onChange={setMirror} />
      </Group>
      {!!list?.length && (
        <Group title="Restore" description={`Puts ${who} back to how it was then. What changed since is saved as one more backup first.`}>
          <ul className="feed-list" role="list">
            {list.map((b) => (
              <li key={b.name} className="feed">
                <History size={16} className="feed__icon" />
                <div className="feed__main">
                  <div className="feed__name">{backupWhen(b.at)}</div>
                  <div className="feed__meta">
                    <span>{BACKUP_KIND[b.kind]}</span>
                    <span>{formatBytes(b.bytes)}</span>
                  </div>
                </div>
                <Button size="sm" variant="ghost" disabled={conn !== "connected"} onClick={() => setRestoring(b)}>
                  Restore
                </Button>
              </li>
            ))}
          </ul>
        </Group>
      )}
      <Modal
        open={!!restoring}
        onClose={() => !working && setRestoring(null)}
        title="Restore this backup?"
        footer={
          <>
            <Button variant="ghost" disabled={working} onClick={() => setRestoring(null)}>
              Cancel
            </Button>
            <Button variant="danger" loading={working} onClick={() => void restore()} data-autofocus>
              Restore
            </Button>
          </>
        }
      >
        {restoring && (
          <p>
            Chats, memories, lists and everything else go back to {backupWhen(restoring.at)}. {who} keeps today's as a backup first, then restarts{main ? "; this PC reconnects when it's back" : ""}.
            {" "}If a current device or approval list is unreadable, the backup's copy can bring back access you removed.
          </p>
        )}
      </Modal>
    </>
  );
}
