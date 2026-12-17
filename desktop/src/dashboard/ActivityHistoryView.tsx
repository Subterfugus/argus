import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowUpRight, Bell, CalendarDays, ChevronDown, ChevronRight, CircleAlert, CircleCheck, CircleSlash, Code2,
  Lightbulb, ListChecks, ListFilter, Mail, Mic, MicOff, Repeat2, Smartphone, Undo2, Wallet,
} from "lucide-react";
import type { ActivityItem, T3Thread } from "@jarvis/protocol";
import { Button, Empty, Skeleton, cx } from "@/components/ui";
import { isCallCable } from "@/lib/microphone";
import { onCoreEvent, rpc, rpcSafe, toast, useJarvis } from "@/lib/store";
import { ThreadActions } from "./Coding";
import { useNav } from "./Dashboard";
import { activitySource, groupHistory, historyFilters, matchesHistory, mergeHistory, micNotice, type HistoryFilter, type HistoryGroup } from "./activityHistory";

const PAGE = 60;
const time = (at: number) => new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const date = (at: number) => new Date(at).toLocaleDateString([], { weekday: "long", month: "long", day: "numeric", year: "numeric" });

function useWaitingAgents(enabled: boolean) {
  const [threads, setThreads] = useState<T3Thread[]>([]);
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    const refresh = async () => {
      if (document.visibilityState !== "visible") return;
      const result = await rpc("activity.waiting", {}).catch(() => []);
      if (current) setThreads(result);
    };
    void refresh();
    const interval = setInterval(refresh, 15000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      current = false;
      clearInterval(interval);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [enabled]);
  return enabled ? threads : [];
}

export function ActivityHistory({ active, query, clear, waiting }: { active: boolean; query: string; clear: () => void; waiting: boolean }) {
  const conn = useJarvis((s) => s.conn);
  const devices = useJarvis((s) => s.devices);
  const local = useJarvis((s) => s.satellite?.mode !== "satellite");
  const t3 = useJarvis((s) => s.setup?.t3);
  const input = useJarvis((s) => s.audio);
  const voice = useJarvis((s) => s.settings?.voice);
  const [items, setItems] = useState<ActivityItem[] | null>(null);
  const [error, setError] = useState<string>();
  const [reload, setReload] = useState(0);
  const [filter, setFilter] = useState<HistoryFilter>("All sources");
  const [more, setMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const generation = useRef(0);
  const connected = conn === "connected";
  const requests = useWaitingAgents(!!t3 && local && active && connected);
  const [today, setToday] = useState(() => new Date().setHours(0, 0, 0, 0));
  useEffect(() => {
    const t = setInterval(() => setToday(new Date().setHours(0, 0, 0, 0)), 60_000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    const epoch = ++generation.current;
    setItems(null);
    setError(undefined);
    setLoadingMore(false);
    setMore(false);
    if (!connected) return;
    // Changes may arrive before the initial response. Keep those newer versions, especially Undo.
    const off = onCoreEvent((e) => {
      if (e.ev === "activity.added") setItems(cur => mergeHistory(cur ?? [], [e.data]));
    });
    void rpc("activity.list", { limit: PAGE }).then(page => {
      if (generation.current !== epoch) return;
      setItems(cur => mergeHistory(page, cur ?? []));
      setMore(page.length === PAGE);
    }).catch(e => {
      if (generation.current === epoch) setError(String(e instanceof Error ? e.message : e));
    });
    return () => { off(); generation.current++; };
  }, [connected, reload]);

  const search = query.toLowerCase().trim();
  const device = (a: ActivityItem) => a.device && (devices.find(d => d.id === a.device)?.name ?? a.device);
  const matches = (a: ActivityItem) => matchesHistory(a, filter, search, device(a));
  const loadMore = async () => {
    let last = items?.at(-1);
    if (!last || loadingMore) return;
    const epoch = generation.current;
    setLoadingMore(true);
    try {
      for (let page = 0; page < 10 && last; page++) {
        const rows: ActivityItem[] = await rpc("activity.list", { limit: PAGE, before: last.at, beforeId: last.id });
        if (epoch !== generation.current) return;
        setItems(cur => mergeHistory(rows, cur ?? []));
        setMore(rows.length === PAGE);
        if (rows.length < PAGE || rows.some(matches)) break;
        last = rows.at(-1);
      }
    } catch (e) {
      if (epoch === generation.current) toast({ title: "Couldn't load more", body: e instanceof Error ? e.message : String(e), level: "error" });
    } finally {
      if (epoch === generation.current) setLoadingMore(false);
    }
  };

  const alerts = local ? (items ?? []).filter(micNotice) : [];
  // AudioStatus.in tracks the transport to core, not the microphone opened by native capture.
  const warn = input && voice?.enabled && (!input.inputDevice || (isCallCable(input.inputDevice) && !isCallCable(voice.inputDevice)));
  const mic = warn && ["All sources", "Problems", "Notifications"].includes(filter)
    && (!search || "microphone disconnected voice call cable".includes(search) || alerts.some(matches));
  const threads = ["All sources", "Coding"].includes(filter)
    ? requests.filter(t => [t.title, t.projectName, t.lastMessage, "coding"].some(v => v?.toLowerCase().includes(search))) : [];
  const groups = groupHistory((items ?? []).filter(a => matches(a) && !(local && mic && micNotice(a))));
  const attention = mic || threads.length > 0;
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  const picker = <label className="history-filter"><ListFilter size={15} />{filter}<ChevronDown size={13} />
    <select aria-label="Filter history" value={filter} onChange={e => setFilter(e.target.value as HistoryFilter)}>
      {historyFilters.map(f => <option key={f}>{f}</option>)}
    </select>
  </label>;

  return (
    <section aria-label="Activity history">
      {attention && <>
        <header className="history-heading"><h2>Needs attention</h2>{picker}</header>
        {mic && <MicrophoneRow alerts={alerts} cable={isCallCable(input.inputDevice)} />}
        {threads.map(t => <RequestRow key={t.id + ":" + t.updatedAt} thread={t} />)}
      </>}
      {error ? <Empty title="Activity didn't load" body={error} action={<Button onClick={() => setReload(n => n + 1)}>Try again</Button>} />
        : items === null ? (waiting ? <Empty title="Waiting for a connection" /> : <Skeleton lines={6} />)
        : !groups.size && !attention ? <>
          <header className="history-heading"><h2>History</h2>{picker}</header>
          {search || filter !== "All sources"
            ? <Empty title="No matching activity" action={<Button onClick={() => { clear(); setFilter("All sources"); }}>Clear filters</Button>} />
            : <p className="dim">Recent actions and notifications will appear here.</p>}
        </> : [...groups].map(([day, rows], index) => {
          const recent = day === today ? "Today" : day === yesterday.getTime() ? "Yesterday" : "";
          return <section key={day}>
            <header className="history-heading"><h2>{recent || date(day)}{recent && <span>{date(day)}</span>}</h2>
              {!attention && index === 0 && picker}
            </header>
            {rows.map(group => <ActionRow key={group.item.id} group={group} device={device(group.item)} />)}
          </section>;
        })}
      {more && <Button size="sm" variant="secondary" loading={loadingMore} onClick={() => void loadMore()}>Show older</Button>}
    </section>
  );
}

function HistoryRow({ at, icon, title, subtitle, actions, count, children, expanded, onToggle, tone }: {
  at?: number; icon: ReactNode; title: string; subtitle?: string; actions?: ReactNode; count?: string;
  children?: ReactNode; expanded?: boolean; onToggle?: () => void; tone?: string;
}) {
  const [open, setOpen] = useState(false);
  const shown = expanded ?? open;
  return <div className={cx("history-row", tone, subtitle && "is-priority", shown && "is-open")}>
    <div className="history-event">
      <button className="history-core" onClick={onToggle ?? (() => setOpen(!open))} aria-expanded={shown}>
        <time title={at ? new Date(at).toLocaleString() : undefined}>{at ? time(at) : "Now"}</time>
        <span className="history-kind">{icon}</span>
        <span className="history-text">
          <span className="history-title"><span>{title}</span>{count && <small>{count}</small>}{shown ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</span>
          {subtitle && <span className="history-desc">{subtitle}</span>}
        </span>
      </button>
      {actions}
    </div>
    {shown && <div className="history-detail selectable">{children}</div>}
  </div>;
}

function Details({ entries }: { entries: ActivityItem[] }) {
  return <div className="history-entries">{entries.map(e =>
    <div key={e.id}><time>{new Date(e.at).toLocaleString()}</time><div>{e.label}{e.detail && <p>{e.detail}</p>}</div></div>
  )}</div>;
}

function MicrophoneRow({ alerts, cable }: { alerts: ActivityItem[]; cable: boolean }) {
  const go = useNav(s => s.go);
  return <HistoryRow at={alerts[0]?.at} icon={<MicOff size={17} />} title="Microphone disconnected" tone="is-warning"
    subtitle={cable ? "The call cable can’t pick up your voice." : "Connect a microphone or choose a different input."}
    count={alerts.length > 1 ? alerts.length + " alerts" : undefined}
    actions={<Button size="sm" variant="secondary" onClick={() => go("settings", "audio", "Input device")}>Choose input <ArrowUpRight size={14} /></Button>}>
    {alerts.length ? <Details entries={alerts} /> : "Check the input level in Microphone & speakers."}
  </HistoryRow>;
}

function RequestRow({ thread }: { thread: T3Thread }) {
  const [open, setOpen] = useState(false);
  const [live, setLive] = useState<T3Thread | null>();
  const [error, setError] = useState(false);
  const [sent, setSent] = useState(false);
  const generation = useRef(0);
  const toggle = async () => {
    const request = ++generation.current;
    setOpen(!open);
    if (open || sent) return;
    setError(false);
    setLive(undefined);
    try {
      const current = await rpc("activity.request", { threadId: thread.id }, 20_000);
      if (request === generation.current) setLive(current);
    } catch {
      if (request === generation.current) setError(true);
    }
  };
  return <HistoryRow at={thread.updatedAt} icon={<Code2 size={17} />} title={thread.title}
    subtitle={thread.projectName + (sent ? " · Reply sent" : " · Coding agent waiting for you")}
    expanded={open} onToggle={() => void toggle()}
    actions={<Button size="sm" variant="secondary" onClick={() => void toggle()}>{open ? "Close request" : "View request"}</Button>}>
    {sent ? "Reply sent." : error ? "Couldn’t refresh this thread. Check it in Coding." : live === null
      ? "This thread is no longer waiting." : live === undefined ? "Checking the thread…" :
      <><p>{live.lastMessage || "Open T3 Code for the full request."}</p><ThreadActions t={live} onSent={() => setSent(true)} /></>}
  </HistoryRow>;
}

const icons = { Lights: Lightbulb, Calendar: CalendarDays, Reminders: Bell, Phone: Smartphone, Lists: ListChecks, Coding: Code2,
  Mail, Notification: Bell, Money: Wallet, Automations: Repeat2, Voice: Mic };

function ActionRow({ group: { item: a, entries }, device }: { group: HistoryGroup; device?: string }) {
  const [busy, setBusy] = useState(false);
  const openChat = useNav(s => s.openChat);
  const undo = async () => {
    setBusy(true);
    const r = await rpcSafe("activity.undo", { id: a.id }, "Couldn't undo that");
    setBusy(false);
    if (r) toast({ title: "Undone", body: a.label, level: "success" }, 2500);
  };
  const source = activitySource(a);
  const Icon = a.status === "error" ? CircleAlert : a.status === "denied" ? CircleSlash : a.status === "undone" ? Undo2
    : micNotice(a) ? MicOff : icons[source as keyof typeof icons] ?? CircleCheck;
  const status = { error: "Failed", denied: "Denied", undone: "Undone", done: undefined }[a.status];
  return <HistoryRow at={a.at} icon={<Icon size={17} />} title={micNotice(a) ? "No microphone available" : a.label}
    tone={"is-" + a.status} count={status ?? (entries.length > 1 ? entries.length + " notices" : undefined)}
    actions={<span className="history-source" title={device ?? source}>{device ?? source}</span>}>
    {entries.length > 1 ? <Details entries={entries} /> :
      <p>{micNotice(a) && a.label + " "}{a.detail || status || "Done"}</p>}
    <div className="history-actions">
      {a.conversationId && <Button size="sm" variant="secondary" onClick={() => openChat(a.conversationId!)}>Open chat</Button>}
      {a.undoable && a.status === "done" && <Button size="sm" variant="secondary" icon={<Undo2 size={13} />} loading={busy} onClick={() => void undo()}>Undo</Button>}
    </div>
  </HistoryRow>;
}
