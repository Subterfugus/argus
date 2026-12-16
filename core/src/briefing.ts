/**
 * Briefing: every section (core/src/briefing/registry.ts) is gathered in parallel and bounded in time: Argus's own
 * (weather, calendar, deadlines, dates, reminders, coding agents, errands, what changed overnight, news picked for
 * the user, the PC) and any another feature registered (mail, watchers…). The default model then composes the
 * SPOKEN briefing, short and natural, in a new conversation; the WRITTEN one is the sections' widgets under that
 * reply, with links. Settings.briefing.length (short / normal / detailed) sets how much both say.
 */
import type { BriefingLength, BriefingPrefs, CalendarEvent, RpcMethods, ToolCallView, Visual } from "@jarvis/protocol";
import type { Core } from "./core.ts";
import type { Client } from "./server.ts";
import { defineTool, type ToolContext, type ToolDef } from "./tools/types.ts";
import { greetingFor } from "./persona.ts";
import { BRIEFING_PROMPT } from "./chat.ts";
import { errMsg, truncate } from "./util/misc.ts";
import { fmtClock } from "./timers.ts";
import { describeRepeat } from "./recurrence.ts";
import { describeEvents } from "./calendar/feeds.ts";
import { describeHit } from "./people/dates.ts";
import { fmtAge } from "./tools/web/rss.ts";
import { guardedFetch } from "./tools/web/guard.ts";
import { awayPlace } from "./tools/web/here.ts";
import { briefingSections, gatherSections, type BriefingSection, type BriefingSectionResult } from "./briefing/registry.ts";
import { applyFeedback, buildInterests, interestsFromChats, interestsFromMemory, normTopic, parseFeedback, type BriefingFeedback } from "./briefing/interests.ts";
import { fetchNews, rankStories, type NewsDeps, type NewsStory } from "./briefing/news.ts";
import { calendarChanges, parseSnapshot, snapshotOf, type BriefingSnapshot } from "./briefing/overnight.ts";
import { briefingSection as pcHealth } from "./monitor/briefing.ts";

export { registerBriefingSection, type BriefingSection, type BriefingSectionResult } from "./briefing/registry.ts";

async function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<T>((r) => (t = setTimeout(() => r(fallback), ms)))]);
  } finally {
    if (t) clearTimeout(t);
  }
}

interface ToolOut {
  text: string;
  visual?: Visual;
}

async function runTool(core: Core, name: string, args: Record<string, unknown>, ms = 8000): Promise<ToolOut | null> {
  const tool = core.registry.get(name);
  if (!tool) return null;
  const ac = new AbortController();
  const ctx: ToolContext = {
    conversationId: "briefing",
    callId: "briefing",
    signal: ac.signal,
    log: core.log.child("briefing"),
    dataDir: "",
    settings: () => core.settings.get(),
    voice: true,
    services: core,
  };
  try {
    const out = await withTimeout(tool.run(args as never, ctx), ms, null);
    if (out === null) {
      ac.abort();
      return null;
    }
    return typeof out === "string" ? { text: out } : { text: out.text, ...(out.visual ? { visual: out.visual } : {}) };
  } catch (e) {
    core.log.debug("briefing source failed", { name, err: errMsg(e) });
    return null;
  }
}

const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

export interface Briefing {
  /** Data for the model (volatile context). */
  lines: string[];
  /** Widgets shown with the reply, in reading order. */
  visuals: { name: string; label: string; visual: Visual }[];
}

/** Widget clock labels follow the system locale, like the desktop's own clocks ("9:30 AM" / "09:30"). */
const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
export function dayAndClock(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const today = new Date(now);
  const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
  if (d.toDateString() === today.toDateString()) return clock(ms);
  const day = d.toDateString() === tomorrow.toDateString() ? "Tomorrow" : d.toLocaleDateString("en-US", { weekday: "short" });
  return `${day} ${clock(ms)}`;
}

/** Headlines out of the news tool's text ("1. Title (BBC, 2h ago)" then an indented link line). */
export function parseHeadlines(text: string): { title: string; meta?: string; url?: string }[] {
  const out: { title: string; meta?: string; url?: string }[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*\d+\.\s+(.*?)(?:\s+\(([^()]*)\))?\s*$/.exec(line);
    if (m) {
      out.push({ title: m[1]!.trim(), ...(m[2] ? { meta: m[2] } : {}) });
      continue;
    }
    const u = /^\s+(https?:\/\/\S+)\s*$/.exec(line);
    if (u && out.length && !out.at(-1)!.url) out.at(-1)!.url = u[1];
  }
  return out;
}

/** The briefing line for coding threads that are waiting on the user. It goes right after the instructions. */
export function needsYouLine(waiting: { title: string; projectName: string }[]): string {
  const n = waiting.length;
  const list = waiting.slice(0, 5).map((t) => `"${t.title}" (${t.projectName})`).join("; ");
  return `NEEDS THE USER: ${n} coding thread${n === 1 ? " is" : "s are"} waiting for their input: ${list}. Say this clearly in the briefing (it's the one thing they must act on); never say nothing needs them.`;
}

// ───────────── length ─────────────

/** `spokenFrom`: sections below this priority are written only (their widget stays; the spoken briefing skips them),
 *  so a short briefing with mail, money, watchers and study all registered still fits in a few sentences. */
export const LENGTH: Record<BriefingLength, { spoken: string; news: number; searches: number; webSearches: number; items: number; spokenFrom: number }> = {
  short: { spoken: "4-5 short spoken sentences", news: 3, searches: 2, webSearches: 0, items: 4, spokenFrom: 55 },
  normal: { spoken: "7-10 short spoken sentences", news: 6, searches: 4, webSearches: 1, items: 6, spokenFrom: 25 },
  detailed: { spoken: "11-15 spoken sentences", news: 10, searches: 5, webSearches: 2, items: 10, spokenFrom: 0 },
};

export function briefingLength(core: Core, override?: BriefingLength): BriefingLength {
  const l = override ?? core.settings.get().briefing?.length;
  return l === "short" || l === "detailed" ? l : "normal";
}

// ───────────── preferences: interests and feedback ─────────────

const FEEDBACK_META = "briefing.feedback";
const SNAPSHOT_META = "briefing.snapshot";

export function loadFeedback(core: Core): BriefingFeedback {
  return parseFeedback(core.db?.getMeta(FEEDBACK_META));
}

export function saveFeedback(core: Core, ch: { more?: string[]; less?: string[]; forget?: string[] }): BriefingFeedback {
  const next = applyFeedback(loadFeedback(core), ch, Date.now());
  core.db.setMeta(FEEDBACK_META, JSON.stringify(next));
  return next;
}

function memoryInterests(core: Core): string[] {
  try {
    return interestsFromMemory(core.memory?.list() ?? []);
  } catch {
    return [];
  }
}

function chatInterests(core: Core): string[] {
  try {
    const since = Date.now() - 14 * 86400_000;
    return interestsFromChats((core.chat?.list(60) ?? []).filter((c) => c.updatedAt > since && !/^(Briefing|Errand)\b/.test(c.title)).map((c) => c.title));
  } catch {
    return [];
  }
}

export function briefingPrefs(core: Core): BriefingPrefs {
  const listed = core.settings.get().briefing?.interests ?? [];
  const fb = loadFeedback(core);
  const have = new Set(listed.map((t) => normTopic(t)));
  const newest = (r: Record<string, number>) => Object.entries(r).sort((a, b) => b[1] - a[1]).map(([k]) => k);
  return {
    interests: listed,
    suggested: memoryInterests(core).filter((t) => !have.has(normTopic(t)) && !fb.less[normTopic(t)]),
    more: newest(fb.more),
    less: newest(fb.less),
  };
}

// ───────────── sections ─────────────

/** The written version for a section that only has lines: a plain card, one line each. */
function linesCard(r: BriefingSectionResult): Visual {
  return { kind: "card", title: r.title, body: r.lines.map((l) => l.replace(/\s+/g, " ")).join("\n") };
}

function weatherSection(core: Core): BriefingSection {
  return {
    id: "weather",
    title: "Weather",
    gather: async () => {
      const s = core.settings.get();
      if (!s.location) return { id: "weather", title: "Weather", priority: 80, lines: ["Weather: no location configured (skip weather)."] };
      // Away from home (the phone more than 30 km off): the weather where the user is.
      const away = await awayPlace(core, s.location, AbortSignal.timeout(3500), 3000).catch(() => null);
      const w = await runTool(core, "weather", away ? { location: `${away.lat},${away.lon}` } : {});
      // Without this line the 35B made weather up when Open-Meteo was overloaded (HTTP 503, 2026-11-20).
      if (!w) return { id: "weather", title: "Weather", priority: 80, lines: ["Weather: the weather service didn't answer just now. Skip the weather; never guess it."] };
      const where = away ? [`The user is away from home: their phone is in ${away.name}. This weather is for there.`] : [];
      return { id: "weather", title: "Weather", label: "Weather", about: "the weather", priority: 80, lines: [...where, `Weather data: ${truncate(w.text.replace(/\s+/g, " "), 700)}`], ...(w.visual ? { visual: w.visual } : {}) };
    },
  };
}

/** Calendar: today's events, deadlines in three days, and what changed since the last briefing. */
function calendarSections(core: Core, last: BriefingSnapshot | null, store: { events: CalendarEvent[] }): BriefingSection[] {
  const fetchOnce = (() => {
    let p: Promise<CalendarEvent[]> | null = null;
    return () => {
      if (!p) {
        const now = Date.now();
        p = core.calendar.hasAny() ? withTimeout(core.calendar.events(now, now + 7 * 86400_000).catch(() => [] as CalendarEvent[]), 9000, [] as CalendarEvent[]) : Promise.resolve([]);
        void p.then((ev) => (store.events = ev));
      }
      return p;
    };
  })();
  const today: BriefingSection = {
    id: "calendar",
    title: "Today",
    gather: async () => {
      if (!core.calendar.hasAny()) return null;
      const now = new Date();
      const endOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
      const ev = (await fetchOnce()).filter((e) => !e.due && e.start < endOfToday);
      const feeds = core.calendar.feeds();
      if (!ev.length) return { id: "calendar", title: "Today", priority: 75, lines: ["Today's calendar: nothing scheduled."] };
      return {
        id: "calendar",
        title: "Today",
        label: "Today",
        about: "today's calendar",
        priority: 75,
        lines: [`Today's calendar:\n${describeEvents(ev.slice(0, 12), feeds)}`],
        visual: { kind: "timeline", title: "Today", items: ev.slice(0, 10).map((e) => ({ date: e.allDay ? "All day" : clock(e.start), title: e.title, ...(e.location ? { detail: e.location } : {}) })) },
      };
    },
  };
  const deadlines: BriefingSection = {
    id: "deadlines",
    title: "Due soon",
    gather: async () => {
      if (!core.calendar.hasAny()) return null;
      const due = (await fetchOnce()).filter((e) => e.due && e.start < Date.now() + 3 * 86400_000);
      if (!due.length) return null;
      return {
        id: "deadlines",
        title: "Due soon",
        label: "Due soon",
        about: "deadlines",
        priority: 72,
        lines: [`Deadlines in the next 3 days:\n${describeEvents(due.slice(0, 10), core.calendar.feeds())}`],
        visual: { kind: "timeline", title: "Due soon", items: due.slice(0, 8).map((e) => ({ date: dayAndClock(e.start), title: e.title, ...(e.location ? { detail: e.location } : {}) })) },
      };
    },
  };
  const changes: BriefingSection = {
    id: "calendar-changes",
    title: "Calendar changes",
    gather: async () => {
      if (!last || !core.calendar.hasAny()) return null;
      const ch = calendarChanges(last, Date.now(), await fetchOnce());
      const lines: string[] = [];
      for (const e of ch.added.slice(0, 6)) lines.push(`New: "${e.title}" ${dayAndClock(e.start)}${e.location ? ` at ${e.location}` : ""}.`);
      for (const m of ch.moved.slice(0, 6)) lines.push(`Moved: "${m.e.title}" from ${dayAndClock(m.from)} to ${dayAndClock(m.e.start)}.`);
      for (const r of ch.removed.slice(0, 6)) lines.push(`Gone from the calendar: "${r.title}" (was ${dayAndClock(r.start)}).`);
      if (!lines.length) return null;
      return { id: "calendar-changes", title: "Calendar changes since your last briefing", label: "Calendar changes", about: "calendar changes", priority: 74, lines: [`Calendar changes since the last briefing (${fmtAge(last.at)}):`, ...lines] };
    },
  };
  return [today, deadlines, changes];
}

function datesSection(core: Core): BriefingSection {
  return {
    id: "dates",
    title: "Birthdays",
    gather: async () => {
      const dates = core.people.dates.upcoming(7);
      if (!dates.length) return null;
      return {
        id: "dates",
        title: "Birthdays and anniversaries",
        about: "birthdays",
        priority: 78,
        lines: [`Birthdays and anniversaries in the next week: ${dates.map(describeHit).join("; ")}. Say today's first; for a person's birthday today, offer to text them (offer only).`],
      };
    },
  };
}

function remindersSection(core: Core): BriefingSection {
  return {
    id: "reminders",
    title: "Coming up",
    gather: async () => {
      const lines: string[] = [];
      let visual: Visual | undefined;
      const missed = core.timers.takeMissed();
      if (missed.length) lines.push(`Missed while Argus was off or the PC slept (say these early; they never went off): ${missed.map((t) => `"${t.label}" (due ${dayAndClock(t.dueAt)})`).join("; ")}.`);
      const timers = core.timers.pending().filter((t) => !t.paused && (t.kind !== "timer" || t.dueAt - Date.now() > 60_000));
      if (timers.length) {
        visual = {
          kind: "timeline",
          title: "Coming up",
          items: timers.slice(0, 6).map((t) => ({ date: dayAndClock(t.dueAt), title: t.label, ...(t.repeat ? { detail: cap(describeRepeat(t.repeat)) } : t.kind === "routine" ? { detail: "Routine" } : {}) })),
        };
        lines.push(
          `Upcoming reminders and routines: ${timers
            .slice(0, 5)
            .map((t) => `${t.kind === "routine" ? "routine " : ""}"${t.label}" at ${fmtClock(t.dueAt)}${t.repeat ? ` (${describeRepeat(t.repeat)})` : ""}`)
            .join("; ")}.`,
        );
      }
      const todo = core.lists.openTodo();
      if (todo.length)
        lines.push(`To-do list: ${todo.length} open item${todo.length === 1 ? "" : "s"} (${todo.slice(0, 3).map((i) => `"${i.text}"`).join(", ")}${todo.length > 3 ? ", …" : ""}). Mention the count in a phrase, with the reminders.`);
      if (!lines.length) return null;
      // Missed reminders are said early; with only the to-do count there's no widget (it isn't a list of times).
      return { id: "reminders", title: "Coming up", label: "Coming up", about: "reminders and routines", priority: missed.length ? 95 : 65, lines, ...(visual ? { visual } : {}) };
    },
  };
}

function agentsSection(core: Core, since: number): BriefingSection {
  return {
    id: "agents",
    title: "Coding agents",
    gather: async () => {
      if (!core.t3.available()) return null;
      const threads = await withTimeout(core.t3.threads(undefined, 40).catch(() => []), 8000, []);
      const running = threads.filter((t) => t.status === "running");
      const waiting = threads.filter((t) => t.status === "waiting");
      const finished = threads.filter((t) => (t.status === "idle" || t.status === "error") && (t.updatedAt ?? 0) > since);
      if (!threads.length) return null;
      const lines: string[] = [];
      // A thread waiting on the user leads, in its own words: buried mid-line ("…; waiting for input: …") the
      // model once told the user nothing needed them while the widget listed one as "Needs you".
      if (waiting.length) lines.push(needsYouLine(waiting));
      const f = (ts: typeof threads) => ts.slice(0, 5).map((t) => `"${t.title}" (${t.projectName})`).join("; ");
      lines.push(
        `T3 coding threads — ${waiting.length ? `NEEDS YOUR INPUT: ${f(waiting)}; ` : "none waiting for the user; "}running: ${running.length ? f(running) : "none"}; finished or failed since the last briefing: ${finished.length ? f(finished.map((t) => ({ ...t, title: t.status === "error" ? `${t.title} [failed]` : t.title }))) : "none"}.`,
      );
      const label = (t: (typeof threads)[number]) => (t.status === "running" ? "Running" : t.status === "waiting" ? "Needs you" : t.status === "error" ? "Failed" : "Finished");
      const rows = [...waiting, ...running, ...finished].slice(0, 8).map((t) => [t.title, t.projectName, label(t)]);
      return {
        id: "agents",
        title: "Coding agents",
        label: "Coding agents",
        about: "coding agents",
        priority: waiting.length ? 90 : finished.length ? 55 : 40,
        lines,
        ...(rows.length ? { visual: { kind: "table" as const, title: "Coding agents", columns: ["Thread", "Project", "Status"], rows } } : {}),
      };
    },
  };
}

function errandsSection(core: Core): BriefingSection {
  return {
    id: "errands",
    title: "Errands",
    gather: async () => {
      const errands = core.errands.forBriefing();
      const lines: string[] = [];
      if (errands.ready.length)
        lines.push(
          `Errands finished since the last briefing (say each in one sentence, like "Your monitor research is ready: top pick is …", and that the full write-up is in its own chat): ${errands.ready
            .map((e) => `${e.status === "failed" ? "[didn't finish] " : ""}"${truncate(e.task, 120)}" → ${e.note ?? "ready"}`)
            .join("; ")}.`,
        );
      if (errands.waiting.length) lines.push(`Errands still waiting: ${errands.waiting.map((e) => `"${truncate(e.task, 100)}"${e.note ? ` (${e.note})` : ""}`).join("; ")}.`);
      errands.mark();
      return lines.length ? { id: "errands", title: "Errands", about: "errands", priority: 58, lines } : null;
    },
  };
}

/** The PC: what the system monitor found wrong (low disk, protection off, a failed backup), then how busy it is now. */
function systemSection(core: Core): BriefingSection {
  return {
    id: "system",
    title: "Your PC",
    gather: async () => {
      const [health, stats] = await Promise.all([pcHealth().catch(() => null), withTimeout(core.stats.sample().catch(() => null), 4000, null)]);
      const notes: string[] = [];
      if (stats && stats.cpu > 70) notes.push(`CPU busy at ${Math.round(stats.cpu)}%`);
      if (stats && stats.ram > 85) notes.push(`memory at ${Math.round(stats.ram)}%`);
      if (stats && stats.batteryPct !== undefined && stats.batteryPct < 25) notes.push(`battery at ${Math.round(stats.batteryPct)}%`);
      const lines = [...(health?.lines ?? []), ...(notes.length ? [`System: ${notes.join(", ")}.`] : [])];
      if (!lines.length) return null;
      return { id: "system", title: "Your PC", about: "your PC", priority: health?.priority ?? 15, lines };
    },
  };
}

/** One story as a widget row: the title links to the first outlet; the line under it says who, when and why. */
export function storyDetail(s: NewsStory, now = Date.now()): string {
  const who = s.sources.map((x) => x.name).join(", ");
  return [who, s.published ? fmtAge(s.published, now) : "", s.why].filter(Boolean).join(" · ");
}

export function newsDeps(core: Core): NewsDeps {
  return {
    fetch: async (url, signal) => {
      const r = await guardedFetch(url, { timeoutMs: 7000, maxBytes: 3 * 1024 * 1024, signal, headers: { Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml, */*" } });
      if (r.status >= 400) throw new Error(`HTTP ${r.status}`);
      return r.text;
    },
    webSearch: async (q) => (await runTool(core, "web_search", { query: q, max_results: 5 }, 9000))?.text ?? null,
  };
}

function newsSection(core: Core, deps: NewsDeps, length?: BriefingLength): BriefingSection {
  return {
    id: "news",
    title: "News for you",
    gather: async () => {
      const s = core.settings.get();
      const len = LENGTH[briefingLength(core, length)];
      const feedback = loadFeedback(core);
      const interests = buildInterests({ listed: s.briefing?.interests ?? [], feedback, memory: memoryInterests(core), chats: chatInterests(core) });
      const place = s.location?.name?.split(",")[0]?.trim() || undefined;
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), 10_000);
      let items;
      try {
        items = (await fetchNews(deps, { interests, feedback, ...(place ? { place } : {}), searches: len.searches, webSearches: len.webSearches, signal: ac.signal })).items;
      } finally {
        clearTimeout(t);
      }
      const now = deps.now ? deps.now() : Date.now();
      const stories = rankStories(items, { interests, feedback, n: len.news, now, ...(place ? { place } : {}) });
      if (!stories.length) return null;
      const lines = [
        `News picked for the user (best first; each says why it's there; weave the why in where it's natural, e.g. "for the AI side of things, …"; give ${len.news <= 3 ? "one or two" : len.news <= 6 ? "three or four" : "five or six"} in a phrase each, the rest are in the written version):`,
        ...stories.map((x, i) => `${i + 1}. "${x.title}" (${x.sources.map((y) => y.name).join(", ")}${x.published ? `, ${fmtAge(x.published, now)}` : ""}) — ${x.why}.`),
      ];
      const followed = interests.filter((i) => i.why === "follow" || i.why === "more").map((i) => i.label);
      return {
        id: "news",
        title: "News for you",
        label: "News",
        about: "news",
        priority: 50,
        lines,
        visual: {
          kind: "card",
          title: "News for you",
          ...(followed.length ? { subtitle: `You follow ${followed.slice(0, 5).join(", ")}${followed.length > 5 ? "…" : ""}` } : {}),
          links: stories.map((x) => ({ label: x.title, url: x.url, detail: storyDetail(x, now) })),
        },
      };
    },
  };
}

/** Argus's own sections for this core (the registry may hold more from other features). */
export function coreSections(core: Core, o: { last: BriefingSnapshot | null; calendar: { events: CalendarEvent[] }; news?: NewsDeps; length?: BriefingLength }): BriefingSection[] {
  const since = o.last?.at ?? Date.now() - 16 * 3600_000;
  return [
    weatherSection(core),
    ...calendarSections(core, o.last, o.calendar),
    datesSection(core),
    remindersSection(core),
    agentsSection(core, since),
    errandsSection(core),
    newsSection(core, o.news ?? newsDeps(core), o.length),
    systemSection(core),
  ];
}

/** When the last briefing ran (for "since your last briefing" in other sections). */
export function lastBriefingAt(core: Core): number | undefined {
  return parseSnapshot(core.db?.getMeta(SNAPSHOT_META))?.at;
}

export async function gatherBriefingFull(core: Core, opts: { news?: NewsDeps; extra?: BriefingSection[]; length?: BriefingLength; written?: boolean } = {}): Promise<Briefing> {
  const s = core.settings.get();
  const now = new Date();
  const len = briefingLength(core, opts.length);
  const last = parseSnapshot(core.db?.getMeta(SNAPSHOT_META));
  const cal = { events: [] as CalendarEvent[] };
  const own = coreSections(core, { last, calendar: cal, length: len, ...(opts.news ? { news: opts.news } : {}) });
  const ids = new Set(own.map((x) => x.id));
  const sections = await gatherSections([...own, ...briefingSections().filter((x) => !ids.has(x.id)), ...(opts.extra ?? [])], {
    timeoutMs: 12_000,
    onError: (id, e) => core.log.debug("briefing section failed", { id, err: errMsg(e) }),
  });
  if (core.db && core.calendar.hasAny()) core.db.setMeta(SNAPSHOT_META, JSON.stringify(snapshotOf(Date.now(), cal.events)));
  else if (core.db) core.db.setMeta(SNAPSHOT_META, JSON.stringify(snapshotOf(Date.now(), [])));

  // A typed request through the `briefing` tool is read, not heard: the same data, written with short headed
  // sections and the links; spoken (the briefing turn, a voice request) it stays plain speech.
  const written = opts.written === true;
  const lines: string[] = [
    "BRIEFING REQUEST. Compose the user's briefing from the data below.",
    `Open with "${greetingFor(now)}${s.persona.userName ? `, ${s.persona.userName}` : ""}" (or a natural variant in your persona). Then go through the sections in the order given, only where there's something worth saying. ${
      written
        ? `This one is read on screen: about as much as ${LENGTH[len].spoken} would carry, as a few short bolded sections with a line or two each, news stories with their links. Don't paste the data rows`
        : `This is spoken: ${LENGTH[len].spoken}, natural speech, no lists, no links, no markdown`
    }. Don't read raw numbers mechanically; don't mention missing sections.${last ? ` The last briefing was ${fmtAge(last.at)}.` : ""}`,
  ];
  const visuals: Briefing["visuals"] = [];
  const writtenOnly: string[] = [];
  for (const r of sections) {
    // What the user must act on leads the data, in its own words, whatever section it came from.
    for (const l of r.lines) if (l.startsWith("NEEDS THE USER")) lines.splice(2, 0, l);
    if (r.priority >= LENGTH[len].spokenFrom) lines.push(`## ${r.title}`, ...r.lines.filter((l) => !l.startsWith("NEEDS THE USER")));
    else writtenOnly.push(r.title);
    const isStatus = r.lines.length === 1 && /^(Weather|Today's calendar): /.test(r.lines[0]!) && !r.visual;
    if (isStatus) continue;
    visuals.push({ name: `briefing_${r.id}`, label: r.label ?? r.title, visual: r.visual ?? linesCard(r) });
  }
  if (writtenOnly.length) lines.push(`(Also in the written briefing, not to be spoken: ${writtenOnly.join(", ")}.)`);
  lines.push(
    `If the user says they want more or less of something in their briefing or its news ("less sport", "more about AI", "no celebrity stuff"), call briefing_feedback; it shapes the next briefing.`,
  );
  if (written) {
    const news = sections.find((r) => r.id === "news");
    // Each story with every outlet that carried it: with only the lead link, the reply credited one outlet.
    if (news)
      lines.push(
        `News links (link the headline; name the outlets that carried it, never one "source" for all): ${(news.visual?.kind === "card" ? (news.visual.links ?? []) : []).map((l) => `${l.label} <${l.url}> [${l.detail?.split(" · ")[0] ?? ""}]`).join(" · ")}`,
      );
  } else if (visuals.length) {
    const about = sections.filter((r) => visuals.some((v) => v.name === `briefing_${r.id}`)).map((r) => r.about ?? r.title.toLowerCase());
    lines.push(
      `The user also sees the written briefing as widgets under your reply (${about.join(", ")}), with links. So don't recite those lists item by item: say what matters (the weather in a phrase, the next thing on the schedule, anything due or needing their input, the news worth hearing) as a short spoken briefing. Never mention the widgets, the screen or "below" — it's also read aloud.`,
    );
  }
  return { lines, visuals };
}

/** What a briefing turn carries: its data for the model and its widgets. Retrying a briefing gathers these again. */
export async function briefingTurnOptions(core: Core): Promise<{ extraContext: string[]; presetCalls: ToolCallView[] }> {
  const { lines, visuals } = await gatherBriefingFull(core);
  return { extraContext: lines, presetCalls: visuals.map((v, i) => ({ id: `briefing_${i}`, name: v.name, label: v.label, args: {}, status: "done", visual: v.visual })) };
}

/**
 * Run the briefing as a new conversation. `client` = who asked (null for automatic runs: the morning
 * auto-briefing or a routine). The desktop app's wantAudio speaks on the PC; a phone's wantAudio streams
 * TTS to that phone. `speakDesktop` forces PC speech (auto runs decide it from Settings.announce).
 */
export async function runBriefing(core: Core, opts: { wantAudio: boolean; client: Client | null; speakDesktop?: boolean; title?: string }): Promise<RpcMethods["briefing.run"]["result"]> {
  const { extraContext: extra, presetCalls } = await briefingTurnOptions(core);
  const speakDesktop = opts.speakDesktop ?? (opts.wantAudio && opts.client?.auth === "local");
  // No provider/model: the briefing uses (and its chat follows) the default model.
  const r = core.chat.send({ text: BRIEFING_PROMPT, source: "system", wantAudio: opts.wantAudio && !speakDesktop }, opts.client, { extraContext: extra, speakDesktop, presetCalls });
  core.chat.rename(r.conversationId, opts.title?.trim() || `Briefing — ${new Date().toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" })}`);
  return { conversationId: r.conversationId };
}

/**
 * `briefing`: the real briefing (every registered section, the user's news) for a request in any chat or voice
 * turn, so "brief me" doesn't get a briefing improvised from the weather and the BBC. `length` is for this
 * one request; Settings.briefing.length stays the default. Spoken on a voice turn, written otherwise.
 */
export function briefingTool(core: Core, news?: NewsDeps): ToolDef {
  return defineTool<{ length?: BriefingLength }>({
    name: "briefing",
    description:
      "The user's briefing (weather, day, reminders, follow-ups, mail, money, PC, their news), gathered fresh. Use it whenever they ask for their briefing or to be briefed. length only if they ask for a short or detailed one.",
    parameters: { type: "object", properties: { length: { type: "string", enum: ["short", "normal", "detailed"] } } },
    risk: "safe",
    untrusted: "the briefing's news and calendar",
    timeoutMs: 40_000,
    label: () => "Gathering your briefing",
    async run(a, ctx) {
      const length = a.length === "short" || a.length === "normal" || a.length === "detailed" ? a.length : undefined;
      const { lines, visuals } = await gatherBriefingFull(core, { ...(length ? { length } : {}), ...(news ? { news } : {}), written: !ctx.voice });
      const newsCard = visuals.find((v) => v.name === "briefing_news")?.visual;
      return { text: lines.join("\n"), summary: `Briefing (${briefingLength(core, length)})`, ...(newsCard ? { visual: newsCard } : {}) };
    },
  }) as ToolDef;
}
