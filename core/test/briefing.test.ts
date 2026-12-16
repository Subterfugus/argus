import { test } from "node:test";
import assert from "node:assert/strict";
import type { CalendarEvent, TableVisual, TimelineVisual, ToolCallView, CardVisual, WeatherVisual } from "@jarvis/protocol";
import { briefingTool, gatherBriefingFull, parseHeadlines } from "../src/briefing.ts";
import { BRIEFING_PROMPT, ChatEngine, type ChatDeps } from "../src/chat.ts";
import { Db } from "../src/db.ts";
import { defaultSettings } from "../src/settings.ts";
import type { TurnInput } from "../src/providers/types.ts";
import { weatherWidget, type Forecast } from "../src/tools/web/weather.ts";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { clearNewsCache, type NewsDeps } from "../src/briefing/news.ts";

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "briefing");
/** Recorded BBC feeds (top and world); every other feed is down. "Now" is when they were recorded. */
const news: NewsDeps = {
  now: () => Date.parse("2026-11-22T21:00:00Z"),
  fetch: async (url) => {
    const f = { "https://feeds.bbci.co.uk/news/rss.xml": "bbc-top.xml", "https://feeds.bbci.co.uk/news/world/rss.xml": "bbc-world.xml" }[url];
    if (!f) throw new Error("HTTP 404");
    return fs.readFileSync(path.join(FIX, f), "utf8");
  },
};
const noNews: NewsDeps = { fetch: async () => Promise.reject(new Error("offline")) };

function stub<T = never>(o: object): T {
  return new Proxy(o, { get: (t, k) => (k in t ? (t as Record<PropertyKey, unknown>)[k] : () => undefined) }) as T;
}

/** Two days of hourly data from midnight on the 18th; "now" is 3:20pm, sunset 4:45pm, sunrise 7:40am. */
function forecast(): Forecast {
  const time = Array.from({ length: 48 }, (_, i) => `2026-11-${i < 24 ? "18" : "19"}T${String(i % 24).padStart(2, "0")}:00`);
  return {
    current: { time: "2026-11-18T15:20", temperature_2m: 11.6, apparent_temperature: 9.4, relative_humidity_2m: 71, weather_code: 61, wind_speed_10m: 14.2, is_day: 1 },
    hourly: {
      time,
      temperature_2m: time.map((_, i) => 4 + (i % 24) / 2),
      precipitation_probability: time.map((_, i) => (i >= 15 && i <= 17 ? 70 : 5)),
      weather_code: time.map((_, i) => (i >= 15 && i <= 17 ? 61 : 3)),
    },
    daily: {
      time: ["2026-11-18", "2026-11-19", "2026-11-20", "2026-11-21"],
      weather_code: [61, 3, 0, 71],
      temperature_2m_max: [14.2, 11, 9, 2],
      temperature_2m_min: [6.6, 5, 1, -3],
      precipitation_probability_max: [73, 10, 0, 60],
      sunrise: ["2026-11-18T07:38", "2026-11-19T07:40", "2026-11-20T07:41", "2026-11-21T07:43"],
      sunset: ["2026-11-18T16:45", "2026-11-19T16:44", "2026-11-20T16:43", "2026-11-21T16:42"],
    },
  };
}

test("weatherWidget: now, today, hours from Now with night hours, the next days, units", () => {
  const v = weatherWidget("Paris, France", forecast(), "metric")!;
  assert.equal(v.kind, "weather");
  assert.equal(v.place, "Paris, France");
  assert.equal(v.unit, "°C");
  assert.deepEqual(v.now, { temp: 12, feels: 9, code: 61, isDay: true, condition: "Light rain", humidity: 71, wind: "14 km/h" });
  assert.equal(v.today?.high, 14);
  assert.equal(v.today?.low, 7);
  assert.equal(v.today?.precipChance, 73);
  assert.equal(v.today?.sunset, "4:45pm");
  assert.equal(v.today?.sunrise, "7:38am");
  assert.match(v.today?.rain ?? "", /^Rain likely 3pm–5pm/);

  const hours = v.hours!;
  assert.equal(hours.length, 12);
  assert.deepEqual(hours[0], { time: "Now", temp: 12, code: 61, isDay: true, precip: 70 }, "the current hour is labelled Now");
  assert.equal(hours[1]!.time, "4pm");
  assert.equal(hours[1]!.isDay, true, "4pm is before the 4:45pm sunset");
  assert.equal(hours[2]!.time, "5pm");
  assert.equal(hours[2]!.isDay, false, "after sunset is night");
  assert.equal(hours[11]!.time, "2am");
  assert.equal(hours[11]!.isDay, false, "the small hours of the next day are night too");
  assert.equal(hours[3]!.precip, 5);

  assert.deepEqual(v.days, [
    { day: "Thu", high: 11, low: 5, code: 3, precipChance: 10 },
    { day: "Fri", high: 9, low: 1, code: 0, precipChance: 0 },
    { day: "Sat", high: 2, low: -3, code: 71, precipChance: 60 },
  ]);

  const us = weatherWidget("Austin, TX", forecast(), "imperial")!;
  assert.equal(us.unit, "°F");
  assert.equal(us.now.wind, "14 mph");

  // Night now: a clear sky reads as night; without current data there's no widget.
  const night = forecast();
  night.current = { ...night.current!, time: "2026-11-18T22:05", is_day: 0, weather_code: 0 };
  const n = weatherWidget("Paris", night, "metric")!;
  assert.equal(n.now.isDay, false);
  assert.equal(n.now.condition, "Clear");
  assert.equal(n.hours![0]!.isDay, false);
  assert.equal(n.hours![10]!.time, "8am");
  assert.equal(n.hours![10]!.isDay, true, "after sunrise the next morning is day");
  assert.equal(weatherWidget("Paris", { ...forecast(), current: undefined }, "metric"), null);
});

test("parseHeadlines reads the news tool's numbered list and its link lines", () => {
  const text = [
    "Top headlines (BBC):",
    "1. Bank of Canada holds rates (BBC, 2h ago)",
    "   https://www.bbc.co.uk/news/a",
    "2. Storm (and floods) hit the coast",
    "   https://www.bbc.co.uk/news/b",
    "3. No link here (BBC, 5h ago)",
    "4. Last one (BBC)",
    "   https://www.bbc.co.uk/news/d",
  ].join("\n");
  assert.deepEqual(parseHeadlines(text), [
    { title: "Bank of Canada holds rates", meta: "BBC, 2h ago", url: "https://www.bbc.co.uk/news/a" },
    { title: "Storm (and floods) hit the coast", url: "https://www.bbc.co.uk/news/b" },
    { title: "No link here", meta: "BBC, 5h ago" },
    { title: "Last one", meta: "BBC", url: "https://www.bbc.co.uk/news/d" },
  ]);
  assert.deepEqual(parseHeadlines("The news feed is empty right now."), []);
});

/** A Core with just what the briefing reads: tools (weather, news), T3 threads, stats, calendar and timers. */
function fakeCore(opts: { location?: boolean; calendar?: boolean; timers?: boolean; threads?: boolean } = {}) {
  const now = Date.now();
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  const at = (d: number, h: number) => midnight.getTime() + d * 86400_000 + h * 3600_000;
  const settings = { ...defaultSettings(), location: opts.location === false ? undefined : { name: "Paris", lat: 48.85, lon: 2.35 } };
  const news = "Top headlines (BBC):\n1. First story (BBC, 1h ago)\n   https://www.bbc.co.uk/news/1\n2. Second story (BBC, 3h ago)\n   https://www.bbc.co.uk/news/2";
  const tools: Record<string, { run: () => Promise<unknown> }> = {
    weather: { run: async () => ({ text: "Paris now: 12°C, light rain.", visual: weatherWidget("Paris", forecast(), "metric") }) },
    news: { run: async () => news },
  };
  const events: CalendarEvent[] = [
    // Later today whatever time the test runs (and tomorrow's lab isn't today).
    { id: "e1", feedId: "f1", title: "Lecture", start: Math.min(now + 60_000, at(1, 0) - 1000), end: at(1, 0), location: "ST 140" },
    { id: "e2", feedId: "f1", title: "Lab", start: at(1, 14), end: at(1, 16) },
    { id: "e3", feedId: "f1", title: "Essay", start: at(2, 23.9), due: true },
  ];
  const log = stub<never>({ child: () => log, debug: () => {} });
  clearNewsCache();
  return stub<never>({
    db: new Db(":memory:"),
    memory: { list: () => [] },
    chat: { list: () => [] },
    settings: { get: () => settings },
    registry: { get: (name: string) => tools[name] },
    log,
    t3: {
      available: () => opts.threads !== false,
      threads: async () => [
        { id: "t1", projectName: "jarvis", title: "Voice pipeline", status: "running", updatedAt: now },
        { id: "t2", projectName: "website", title: "Blog migration", status: "waiting", updatedAt: now },
        { id: "t3", projectName: "jarvis", title: "Old thing", status: "idle", updatedAt: now - 3 * 86400_000 },
      ],
    },
    stats: { sample: async () => ({ cpu: 5, ram: 40 }) },
    lists: { openTodo: () => [] },
    people: { dates: { upcoming: () => [] } },
    errands: { forBriefing: () => ({ ready: [], waiting: [], mark: () => {} }) },
    calendar: { feeds: () => (opts.calendar === false ? [] : [{ id: "f1", name: "School" }]), hasAny: () => opts.calendar !== false, events: async () => events },
    timers: {
      takeMissed: () => (opts.timers === false ? [] : [{ id: "m1", kind: "reminder", label: "Renew passport", dueAt: now - 20 * 3600_000 }]),
      pending: () =>
        opts.timers === false
          ? []
          : [
              { id: "r1", kind: "reminder", label: "Call the bank", dueAt: now + 2 * 3600_000 },
              { id: "r2", kind: "routine", label: "Morning briefing", dueAt: now + 20 * 3600_000, repeat: { freq: "weekdays", time: "07:30" } },
              { id: "r3", kind: "timer", label: "Tea", dueAt: now + 30_000 },
            ],
    },
  });
}

test("gatherBriefingFull: widgets in priority order (what needs the user first), built from each source", async () => {
  const b = await gatherBriefingFull(fakeCore(), { news });
  assert.deepEqual(
    b.visuals.map((v) => [v.name, v.label]),
    [
      // A missed reminder, then a thread waiting on the user, then the day, then the world.
      ["briefing_reminders", "Coming up"],
      ["briefing_agents", "Coding agents"],
      ["briefing_weather", "Weather"],
      ["briefing_calendar", "Today"],
      ["briefing_deadlines", "Due soon"],
      ["briefing_news", "News"],
    ],
  );
  const by = Object.fromEntries(b.visuals.map((v) => [v.name, v.visual]));
  assert.equal((by.briefing_weather as WeatherVisual).kind, "weather");
  const today = by.briefing_calendar as TimelineVisual;
  assert.deepEqual(
    today.items.map((i) => [i.title, i.detail]),
    [["Lecture", "ST 140"]],
    "only today's events, not tomorrow's",
  );
  const due = by.briefing_deadlines as TimelineVisual;
  assert.equal(due.kind, "timeline", "deadlines aren't a tickable checklist (ticks would do nothing)");
  assert.equal(due.items[0]!.title, "Essay");
  assert.match(due.items[0]!.date, /^\w{3} /, "a day name for a deadline after tomorrow");
  const upcoming = by.briefing_reminders as TimelineVisual;
  assert.deepEqual(
    upcoming.items.map((i) => [i.title, i.detail]),
    [
      ["Call the bank", undefined],
      ["Morning briefing", "Every weekday at 07:30"],
    ],
    "a timer about to go off isn't 'coming up'",
  );
  const agents = by.briefing_agents as TableVisual;
  assert.deepEqual(agents.rows, [
    ["Blog migration", "website", "Needs you"],
    ["Voice pipeline", "jarvis", "Running"],
  ]);
  const heads = by.briefing_news as CardVisual;
  assert.equal(heads.title, "News for you");
  assert.equal(heads.links!.length, 6, "normal length: six stories");
  assert.ok(heads.links!.every((l) => /^https:\/\/www\.bbc\./.test(l.url) && /^BBC News · \d+[mh] ago · /.test(l.detail!)), JSON.stringify(heads.links));
  assert.equal(new Set(heads.links!.map((l) => l.label)).size, 6, "the same story from the top and world feeds is one story");

  // The model is told the widgets exist, and not to mention them (the briefing is also spoken).
  const text = b.lines.join("\n");
  assert.match(text, /widgets under your reply \(reminders and routines, coding agents, the weather, today's calendar, deadlines, news\), with links/);
  assert.match(text, /This is spoken: 7-10 short spoken sentences/);
  assert.match(text, /News picked for the user/);
  assert.match(text, /call briefing_feedback/);
  assert.match(text, /Never mention the widgets/);
  assert.match(text, /Weather data: Paris now/);
  assert.match(text, /Missed while Argus was off .*"Renew passport"/, "a one-off missed while core was off is in the briefing");
});

test("gatherBriefingFull: missing sources mean missing widgets (and no widget note when there are none)", async () => {
  const b = await gatherBriefingFull(fakeCore({ location: false, calendar: false, timers: false, threads: false }), { news });
  assert.deepEqual(
    b.visuals.map((v) => v.name),
    ["briefing_news"],
  );
  const none = await gatherBriefingFull(
    stub<never>({ ...(fakeCore({ location: false, calendar: false, timers: false, threads: false }) as object), registry: { get: () => undefined } }),
    { news: noNews },
  );
  assert.equal(none.visuals.length, 0);
  assert.doesNotMatch(none.lines.join("\n"), /widgets/);
  assert.match(none.lines.join("\n"), /no location configured/);
  // A location but no answer from the weather service: the model is told so instead of left to guess.
  const core = fakeCore() as unknown as { registry: { get: (n: string) => unknown } };
  const get = core.registry.get;
  core.registry.get = (n: string) => (n === "weather" ? stub({ run: async () => Promise.reject(new Error("HTTP 503")) }) : get(n));
  const down = await gatherBriefingFull(core as never, { news });
  assert.ok(!down.visuals.some((v) => v.name === "briefing_weather"));
  assert.match(down.lines.join("\n"), /weather service didn't answer.*never guess/);
});

test("presetCalls show on the reply from the start, are stored with it, and never reach the model as history", async () => {
  const db = new Db(":memory:");
  const inputs: TurnInput[] = [];
  const events: { ev: string; data: any }[] = [];
  const provider = stub({
    id: "claude",
    runTurn: async (i: TurnInput, h: { onDelta(d: string): void }) => {
      inputs.push(i);
      h.onDelta("Good evening.");
      return { text: "Good evening." };
    },
  });
  const chat = new ChatEngine(
    stub<ChatDeps>({
      db,
      log: stub({}),
      hub: stub({ emit: (ev: string, data: unknown) => events.push({ ev, data }) }),
      settings: stub({ get: () => ({ ...defaultSettings(), provider: "claude" }) as never }),
      providers: { claude: provider } as never,
      defaultModel: () => "claude-opus-5-5",
      voice: () => null,
      devices: () => [],
      memory: stub({ pinned: () => [], search: async () => [] }),
      extractor: stub({}),
      registry: stub({ specs: () => [] }),
      fastComplete: async () => "Title",
    }),
  );
  const visual: TimelineVisual = { kind: "timeline", title: "Today", items: [{ date: "9:00", title: "Standup" }] };
  const preset: ToolCallView = { id: "briefing_0", name: "briefing_calendar", label: "Today", args: {}, status: "done", visual };
  const r = chat.send({ text: "Briefing, please.", source: "system" }, null, { extraContext: ["BRIEFING REQUEST."], presetCalls: [preset] });
  await chat.turnDone(r.conversationId);

  const firstDelta = events.findIndex((e) => e.ev === "message.delta");
  const update = events.findIndex((e) => e.ev === "tool.update" && e.data.call.id === "briefing_0");
  assert.ok(update >= 0 && update < firstDelta, "the widget is emitted before the reply streams");
  assert.equal(events[update]!.data.messageId, r.assistantMessageId);
  const done = events.find((e) => e.ev === "message.done")!.data;
  assert.deepEqual(done.toolCalls, [preset]);
  const stored = chat.get(r.conversationId).messages.find((m) => m.role === "assistant")!;
  assert.deepEqual(stored.toolCalls, [preset], "stored with the reply, so reopening the chat shows the widgets");
  assert.match(inputs[0]!.context ?? "", /BRIEFING REQUEST/);

  chat.send({ conversationId: r.conversationId, text: "thanks" }, null);
  await chat.turnDone(r.conversationId);
  assert.doesNotMatch(JSON.stringify(inputs[1]!.history), /briefing_|Standup/, "widgets aren't replayed to the model");
  db.close();
});

test("gatherBriefingFull: a coding thread waiting on the user leads the data, unmissably", async () => {
  const b = await gatherBriefingFull(fakeCore(), { news });
  // Right after the two instruction lines, before weather and everything else.
  assert.match(b.lines[2]!, /^NEEDS THE USER: 1 coding thread is waiting for their input: "Blog migration" \(website\)/);
  assert.match(b.lines[2]!, /never say nothing needs them/);
  const t3 = b.lines.find((l) => l.startsWith("T3 coding threads"))!;
  assert.match(t3, /^T3 coding threads — NEEDS YOUR INPUT: "Blog migration" \(website\); running: "Voice pipeline"/, "waiting threads come first in the threads line too");
  // The widget says the same thing.
  const agents = b.visuals.find((v) => v.name === "briefing_agents")!.visual as TableVisual;
  assert.deepEqual(agents.rows[0], ["Blog migration", "website", "Needs you"]);

  // Nobody waiting: no lead line, and the threads line says so outright.
  const quiet = stub<never>({
    ...(fakeCore() as object),
    t3: { available: () => true, threads: async () => [{ id: "t1", projectName: "jarvis", title: "Voice pipeline", status: "running", updatedAt: Date.now() }] },
  });
  const q = await gatherBriefingFull(quiet, { news });
  assert.ok(!q.lines.some((l) => l.startsWith("NEEDS THE USER")));
  assert.match(q.lines.find((l) => l.startsWith("T3 coding threads"))!, /none waiting for the user/);
});

test("retrying a briefing gathers its data and widgets again; retrying anything else doesn't", async () => {
  const db = new Db(":memory:");
  const inputs: TurnInput[] = [];
  let gathered = 0;
  const provider = stub({
    id: "claude",
    runTurn: async (i: TurnInput, h: { onDelta(d: string): void }) => {
      inputs.push(i);
      h.onDelta("Good evening.");
      return { text: "Good evening." };
    },
  });
  const visual: TimelineVisual = { kind: "timeline", title: "Today", items: [{ date: "9:00", title: "Standup" }] };
  const preset = (n: number): ToolCallView => ({ id: `briefing_${n}`, name: "briefing_calendar", label: "Today", args: {}, status: "done", visual });
  const chat = new ChatEngine(
    stub<ChatDeps>({
      db,
      log: stub({}),
      hub: stub({ emit: () => {} }),
      settings: stub({ get: () => ({ ...defaultSettings(), provider: "claude" }) as never }),
      providers: { claude: provider } as never,
      defaultModel: () => "claude-opus-5-5",
      voice: () => null,
      devices: () => [],
      memory: stub({ pinned: () => [], search: async () => [] }),
      extractor: stub({}),
      registry: stub({ specs: () => [] }),
      fastComplete: async () => "Title",
      briefingOptions: async () => ({ extraContext: [`BRIEFING REQUEST, gathered again (${++gathered}).`], presetCalls: [preset(9)] }),
    }),
  );
  const r = chat.send({ text: BRIEFING_PROMPT, source: "system" }, null, { extraContext: ["BRIEFING REQUEST, first."], presetCalls: [preset(0)] });
  await chat.turnDone(r.conversationId);
  chat.retry({ conversationId: r.conversationId }, null);
  await chat.turnDone(r.conversationId);
  assert.equal(gathered, 1);
  assert.match(inputs[1]!.context, /BRIEFING REQUEST, gathered again \(1\)/, "the retried reply sees the briefing data");
  const reply = chat.get(r.conversationId).messages.find((m) => m.role === "assistant")!;
  assert.deepEqual(reply.toolCalls, [preset(9)], "and keeps its widgets");

  // An ordinary message's retry is untouched.
  const o = chat.send({ text: "hello" }, null);
  await chat.turnDone(o.conversationId);
  chat.retry({ conversationId: o.conversationId }, null);
  await chat.turnDone(o.conversationId);
  assert.equal(gathered, 1);
  assert.doesNotMatch(inputs.at(-1)!.context, /BRIEFING/);
  db.close();
});

test("briefing tool: a request in any chat gets the real briefing at the length asked for, written or spoken", async () => {
  clearNewsCache();
  const tool = briefingTool(fakeCore(), news);
  const ctx = (voice: boolean) => ({ conversationId: "c", callId: "k", signal: new AbortController().signal, log: stub({}), dataDir: "", settings: () => defaultSettings(), voice, services: {} }) as never;
  assert.equal(tool.untrusted, "the briefing's news and calendar", "news headlines are outside text");
  const typed = await tool.run({ length: "detailed" }, ctx(false));
  const t = typeof typed === "string" ? { text: typed } : typed;
  assert.match(t.text, /^BRIEFING REQUEST/);
  assert.match(t.text, /11-15 spoken sentences/, "the length asked for, not the setting's");
  assert.match(t.text, /read on screen/);
  assert.match(t.text, /News links \(.+\): .+<https?:\/\/[^>]+> \[BBC News/, "a written briefing has the stories' links and their outlets");
  assert.equal((t as { visual?: CardVisual }).visual?.title, "News for you", "the news widget comes with the reply");
  clearNewsCache();
  const spoken = await tool.run({}, ctx(true));
  const s = typeof spoken === "string" ? spoken : spoken.text;
  assert.match(s, /This is spoken: 7-10 short spoken sentences, natural speech, no lists, no links/, "no length asked: the setting's (normal)");
  assert.doesNotMatch(s, /News links/);
});
