/**
 * jarvis_settings: the user changes quiet hours, announcements, wake word, personality, speech rate and units
 * by voice or chat; refused on routine/briefing turns; logged with undo. Quiet hours "until 7" override.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ActivityLog, entryFromReport } from "../src/activity.ts";
import { ChatEngine, type ChatDeps } from "../src/chat.ts";
import { Db } from "../src/db.ts";
import { defaultSettings, inQuietHours, sanitizeSettings, SettingsStore } from "../src/settings.ts";
import { nextClock, parseClock, planChange, settingsTool, undoSettings } from "../src/tools/jarvis-settings.ts";
import { ToolRegistry, ToolRunner, type TurnToolState } from "../src/tools/runner.ts";
import type { ToolContext, ToolResult } from "../src/tools/types.ts";
import { createLogger } from "../src/util/log.ts";

function stub<T = never>(o: object): T {
  return new Proxy(o, { get: (t, k) => (k in t ? (t as Record<PropertyKey, unknown>)[k] : () => undefined) }) as T;
}

function setup() {
  const db = new Db(":memory:");
  const store = new SettingsStore(db);
  const log = new ActivityLog(db, "", createLogger("a"), {
    cancelTimer: () => false,
    restoreTimer: () => {},
    forgetMemory: () => false,
    restoreMemories: () => 0,
    setClipboard: async () => {},
    restoreSettings: (s) => undoSettings(store, s),
  });
  const reg = new ToolRegistry(() => [], async () => ({ ok: true, result: "" }));
  reg.register([settingsTool(store)]);
  const runner = new ToolRunner({
    registry: reg,
    log: createLogger("t"),
    dataDir: "",
    settings: () => store.get(),
    isGranted: () => false,
    services: null,
    onActivity: (r) => {
      const e = entryFromReport(r);
      if (e) log.record(e);
    },
  });
  const turn = (over: Partial<TurnToolState> = {}): TurnToolState => ({
    conversationId: "cv",
    messageId: "m",
    tier: "standard",
    voice: true,
    signal: new AbortController().signal,
    calls: [],
    emit: () => {},
    confirm: async () => true,
    userText: "please",
    source: "desktop-voice",
    ...over,
  });
  const set = (setting: string, value: string, over: Partial<TurnToolState> = {}) => runner.exec(turn(over), "jarvis_settings", { setting, value });
  return { db, store, log, set };
}

test("parseClock / nextClock: bare hours mean the next time the clock shows them", () => {
  assert.deepEqual(parseClock("7"), { h: 7, m: 0, ambiguous: true });
  assert.deepEqual(parseClock("07:00"), { h: 7, m: 0, ambiguous: false });
  assert.deepEqual(parseClock("7:30 pm"), { h: 19, m: 30, ambiguous: false });
  assert.deepEqual(parseClock("12am"), { h: 0, m: 0, ambiguous: false });
  assert.deepEqual(parseClock("19:00"), { h: 19, m: 0, ambiguous: false });
  assert.equal(parseClock("25:00"), null);
  assert.equal(parseClock("soon"), null);
  const late = new Date(2026, 10, 20, 22, 15);
  const tomorrow7 = new Date(2026, 10, 21, 7, 0).getTime();
  assert.equal(nextClock(parseClock("7")!, late).getTime(), tomorrow7, "22:15 → 07:00 tomorrow");
  assert.equal(nextClock(parseClock("7")!, new Date(2026, 10, 20, 15, 0)).getTime(), new Date(2026, 10, 20, 19, 0).getTime(), "15:00 → 19:00 today");
  assert.equal(nextClock(parseClock("07:00")!, new Date(2026, 10, 20, 15, 0)).getTime(), tomorrow7, "07:00 is explicit");
});

test("quiet hours until: a temporary override that ends by itself and survives sanitizing only while in the future", () => {
  const now = new Date(2026, 10, 20, 22, 15);
  const until = new Date(2026, 10, 21, 7, 0).getTime();
  const s = defaultSettings();
  s.announce!.quietHours.until = until;
  assert.equal(inQuietHours(s, now), true, "quiet although the window is off");
  assert.equal(inQuietHours(s, new Date(until)), false, "over at 7:00");
  assert.equal(sanitizeSettings({ announce: { speak: false, quietHours: { enabled: false, start: "22:30", end: "07:00", until: Date.now() - 1 } } }).announce!.quietHours.until, undefined);
  const future = Date.now() + 3600_000;
  assert.equal(sanitizeSettings({ announce: { speak: false, quietHours: { enabled: false, start: "22:30", end: "07:00", until: future } } }).announce!.quietHours.until, future);
  const db = new Db(":memory:");
  assert.throws(() => new SettingsStore(db).patch({ announce: { quietHours: { until: "7" as never } } }), /until/);
  db.close();
  const plan = planChange("quiet_hours", "until 7", defaultSettings(), now);
  assert.deepEqual(plan.patch, { announce: { quietHours: { until } } });
  assert.equal(plan.said, "Quiet until 07:00 (7 am tomorrow)");
  // At 15:00 a bare "until 7" is this evening: the result says so, so the reply can't turn it into 7 am.
  assert.equal(planChange("quiet_hours", "until 7", defaultSettings(), new Date(2026, 10, 20, 15, 0)).said, "Quiet until 19:00 (7 pm today)");
  assert.equal(planChange("quiet_hours", "until 6:30am", defaultSettings(), new Date(2026, 10, 20, 1, 0)).said, "Quiet until 06:30 (6:30 am today)");
});

test("planChange: every setting maps to the real settings keys", () => {
  const s = defaultSettings();
  assert.deepEqual(planChange("quiet_hours", "10pm-6:30am", s).patch, { announce: { quietHours: { enabled: true, start: "22:00", end: "06:30" } } });
  assert.deepEqual(planChange("quiet_hours", "11 to 7", s).patch, { announce: { quietHours: { enabled: true, start: "23:00", end: "07:00" } } });
  assert.deepEqual(planChange("quiet_hours", "on", s).patch, { announce: { quietHours: { enabled: true } } });
  assert.deepEqual(planChange("announcements", "off", s).patch, { announce: { speak: false } });
  assert.deepEqual(planChange("wake_word", "Off", s).patch, { voice: { wakeWord: false } });
  assert.deepEqual(planChange("units", "imperial", s).patch, { units: "imperial" });
  assert.deepEqual(planChange("speech_rate", "faster", s).patch, { persona: { speechRate: 1.1 } });
  assert.deepEqual(planChange("speech_rate", "9", s).patch, { persona: { speechRate: 2 } });
  assert.deepEqual(planChange("speech_rate", "a bit slower", s).patch, { persona: { speechRate: 0.9 } });
  assert.deepEqual(planChange("speech_rate", "1.25x", s).patch, { persona: { speechRate: 1.25 } });
  assert.deepEqual(planChange("wake_word", "turn off", s).patch, { voice: { wakeWord: false } });
  const eve = new Date(2026, 10, 20, 22, 15);
  assert.equal(planChange("quiet_hours", "until 7 tomorrow", s, eve).said, "Quiet until 07:00 (7 am tomorrow)");
  assert.equal(planChange("quiet_hours", "until 9 in the morning", s, new Date(2026, 10, 20, 20, 0)).said, "Quiet until 09:00 (9 am tomorrow)");
  // A preset brings its suggested voice when the user kept the current preset's suggestion.
  assert.deepEqual(planChange("personality", "Night owl", s).patch, { persona: { preset: "nightowl", voice: "af_achernar", speechRate: 0.9 } });
  assert.deepEqual(planChange("personality", "deadpan", { ...s, persona: { ...s.persona, voice: "bf_erinome" } }).patch, { persona: { preset: "deadpan" } });
  assert.throws(() => planChange("personality", "pirate", s), /Presets: butler, friendly/);
  assert.throws(() => planChange("personality", "custom", s), /Settings/);
  assert.throws(() => planChange("wake_word", "maybe", s), /on or off/);
  assert.throws(() => planChange("quiet_hours", "soonish", s), /until 07:00/);
});

test("jarvis_settings: changes go through settings, are logged and undo puts them back", async () => {
  const { db, store, log, set } = setup();
  const r = await set("announcements", "on");
  assert.equal(r.ok, true);
  assert.match(r.result.text, /Spoken announcements on/);
  assert.equal((r.result as { undo?: unknown }).undo, undefined, "undo data never reaches the model");
  assert.equal(store.get().announce!.speak, true);

  await set("quiet_hours", "until 7");
  assert.ok(store.get().announce!.quietHours.until! > Date.now());
  assert.equal(inQuietHours(store.get()), true);

  const items = log.list();
  assert.deepEqual(items.map((i) => [i.tool, i.label, i.undoable]), [
    ["jarvis_settings", items[0].label, true],
    ["jarvis_settings", "Spoken announcements on", true],
  ]);
  assert.match(items[0].label, /^Quiet until \d\d:\d\d \(\d{1,2}(:\d\d)? [ap]m (today|tomorrow)\)$/);

  // Undo the quiet override: the key goes away again.
  await log.undo(items[0].id);
  assert.equal(store.get().announce!.quietHours.until, undefined);
  assert.equal(inQuietHours(store.get()), false);

  // No change → nothing logged.
  const again = await set("announcements", "on");
  assert.match(again.result.text, /No change/);
  assert.equal(log.list().length, 2);

  // Changed again since: undo refuses rather than clobbering the newer choice.
  store.patch({ announce: { speak: false } });
  await assert.rejects(log.undo(items[1].id), /changed again/);
  store.patch({ announce: { speak: true } });
  await log.undo(items[1].id);
  assert.equal(store.get().announce!.speak, false);

  // Personality with its voice, then undo restores both.
  await set("personality", "hype");
  assert.equal(store.get().persona.preset, "hype");
  assert.equal(store.get().persona.voice, "af_laomedeia");
  await log.undo(log.list()[0].id);
  assert.equal(store.get().persona.preset, "butler");
  assert.equal(store.get().persona.voice, "am_charon");
  assert.equal(store.get().persona.speechRate, 1);

  // quiet hours off clears an override as well.
  await set("quiet_hours", "until 7");
  await set("quiet_hours", "off");
  assert.equal(store.get().announce!.quietHours.until, undefined);
  assert.equal(store.get().announce!.quietHours.enabled, false);
  db.close();
});

test("jarvis_settings: refused on routine and briefing turns (source system) and without a user message", async () => {
  const { db, store, log, set } = setup();
  const before = JSON.stringify(store.get());
  const sys = await set("wake_word", "off", { source: "system" });
  assert.equal(sys.ok, false);
  assert.match(sys.result.text, /only change when the user asks/);
  const none = await set("wake_word", "off", { userText: undefined });
  assert.equal(none.ok, false);
  assert.equal(JSON.stringify(store.get()), before);
  assert.equal(log.list().filter((i) => i.status === "done").length, 0);
  // Direct call with a ToolContext: same rule.
  const tool = settingsTool(store);
  await assert.rejects(tool.run({ setting: "units", value: "imperial" }, { source: "system", userText: "x" } as unknown as ToolContext), /only change/);
  const ok = (await tool.run({ setting: "units", value: "imperial" }, { source: "phone-text", userText: "x" } as unknown as ToolContext)) as ToolResult;
  assert.equal(ok.summary, "Units imperial");
  db.close();
});

test("chat turns tell the tool runner where the message came from (system for routines and the briefing)", async () => {
  const db = new Db(":memory:");
  const seen: (string | undefined)[] = [];
  const provider = stub({
    id: "claude",
    runTurn: async (_i: unknown, h: { exec(n: string, a: unknown): Promise<unknown>; onDelta(d: string): void }) => {
      await h.exec("jarvis_settings", { setting: "units", value: "imperial" });
      h.onDelta("ok");
      return { text: "ok" };
    },
  });
  const chat = new ChatEngine(
    stub<ChatDeps>({
      db,
      log: stub({}),
      hub: stub({}),
      settings: stub({ get: () => ({ ...defaultSettings(), provider: "claude" }) as never }),
      providers: { claude: provider } as never,
      defaultModel: () => "claude-opus-5-5",
      voice: () => null,
      devices: () => [],
      memory: stub({ pinned: () => [], search: async () => [] }),
      extractor: stub({}),
      registry: stub({ specs: () => [] }),
      runner: stub({ exec: async (state: TurnToolState) => (seen.push(state.source), { ok: true, result: { text: "" } }) }),
      fastComplete: async () => "Title",
    }),
  );
  const a = chat.send({ text: "Run my routine", source: "system" }, null);
  await chat.turnDone(a.conversationId);
  const b = chat.send({ text: "use imperial", source: "desktop-text" }, null);
  await chat.turnDone(b.conversationId);
  assert.deepEqual(seen, ["system", "desktop-text"]);
  db.close();
});
