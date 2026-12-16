import "./virtual-time.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { Core, isBriefingPrompt } from "../src/core.ts";
import { createLogger } from "../src/util/log.ts";
import type { TurnInput } from "../src/providers/types.ts";
import { tempDir } from "./tmp-dirs.ts";

/**
 * A real Core in a temp data dir with no voice and no local LLM. Nothing is started (no servers), the
 * brain is a stub, and web/T3 sources used by the briefing are switched off, so nothing is spawned,
 * fetched, spoken or shown.
 */
function makeCore() {
  const dataDir = tempDir("jarvis-core13-");
  const core = new Core({ dataDir, log: createLogger("test"), dev: true, noVoice: true, noLlm: true });
  const events: { ev: string; data: any }[] = [];
  const toasts: string[] = [];
  const overlays: string[] = [];
  const inputs: TurnInput[] = [];
  (core.hub as { emit: unknown }).emit = (ev: string, data: unknown) => events.push({ ev, data });
  (core.audio as { toast: unknown }).toast = (t: string, b: string) => toasts.push(`${t}: ${b}`);
  (core.audio as { overlay: unknown }).overlay = (r: string) => overlays.push(r);
  (core.t3 as { available: unknown }).available = () => false;
  const realGet = core.registry.get.bind(core.registry);
  (core.registry as { get: unknown }).get = (n: string) => (n === "news" || n === "weather" ? undefined : realGet(n));
  core.providers.claude.runTurn = async (i, h) => {
    inputs.push(i);
    h.onDelta("All **done** here.");
    return { text: "All **done** here." };
  };
  core.settings.patch({ ollamaHelpers: false });
  return {
    core,
    events,
    toasts,
    overlays,
    inputs,
    notifies: () => events.filter((e) => e.ev === "notify").map((e) => e.data),
    async done() {
      core.timers.dispose();
      core.chat.cancelAll();
      core.db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("a reminder announces silently by default: toast + notify with timerId, nothing spoken, no popup", async () => {
  const t = makeCore();
  const r = t.core.timers.create("reminder", "Call the dentist", Date.now() + 10, { conversationId: "cv_x" });
  await wait(60);
  const n = t.notifies().find((x) => x.timerId === r.id)!;
  assert.equal(n.title, "Reminder");
  assert.equal(n.body, "Call the dentist");
  assert.equal(n.conversationId, "cv_x");
  assert.equal(n.silent, undefined);
  assert.deepEqual(t.toasts, ["Reminder: Call the dentist"]);
  assert.deepEqual(t.overlays, [], "the popup opens only when speaking");
  const updates = t.events.filter((e) => e.ev === "timers.updated");
  assert.deepEqual(updates[updates.length - 1].data, [], "timers.updated after the fire");
  assert.deepEqual(t.core.announcePolicy(), { speak: false, quiet: false });
  await t.done();
});

test("quiet hours: notify is silent and nothing would be spoken even with announce.speak", async () => {
  const t = makeCore();
  const now = new Date();
  const hh = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  t.core.settings.patch({ announce: { speak: true, quietHours: { enabled: true, start: hh(new Date(now.getTime() - 3600_000)), end: hh(new Date(now.getTime() + 3600_000)) } } });
  assert.deepEqual(t.core.announcePolicy(), { speak: false, quiet: true });
  t.core.timers.create("timer", "Pasta", Date.now() + 10);
  await wait(60);
  const n = t.notifies()[0];
  assert.equal(n.silent, true);
  assert.equal(n.body, "Pasta — time's up.");
  assert.deepEqual(t.overlays, []);
  await t.done();
});

test("a routine runs its prompt in a new chat titled with its label, then notifies with that conversation", async () => {
  const t = makeCore();
  const r = t.core.timers.create("routine", "Week plan", Date.now() + 10, { repeat: { freq: "weekly", days: [0], time: "18:00" }, prompt: "Help me plan my week" });
  await wait(200);
  const n = t.notifies().find((x) => x.title === "Week plan")!;
  assert.ok(n, "notified");
  assert.equal(n.timerId, undefined, "no Snooze on a routine's answer");
  assert.equal(n.body, "All done here.", "markdown stripped");
  assert.ok(n.conversationId);
  assert.equal(t.core.chat.summary(n.conversationId)!.title, "Week plan");
  assert.equal(t.inputs[0].user.text, "Help me plan my week");
  assert.ok(t.core.timers.get(r.id)!.dueAt > Date.now(), "re-armed for next Sunday");
  await t.done();
});

test("a briefing routine runs the real briefing (calendar, reminders and routines included)", async () => {
  const t = makeCore();
  assert.ok(isBriefingPrompt("Give me my briefing"));
  assert.ok(isBriefingPrompt("brief me"));
  assert.ok(!isBriefingPrompt("plan my week"));
  try {
    t.core.timers.create("reminder", "Take the bins out", Date.now() + 3 * 3600_000, { repeat: { freq: "weekly", days: [2], time: "19:00" } });
    const r = t.core.timers.create("routine", "Morning briefing", Date.now() + 10, { repeat: { freq: "weekdays", time: "07:30" }, prompt: "Give me my briefing" });
    // The briefing gathers every registered section in parallel (each bounded), so it takes a moment: wait for it.
    const until = Date.now() + 15_000;
    while (!t.notifies().some((x) => x.title === r.label) && Date.now() < until) await wait(50);
    const n = t.notifies().find((x) => x.title === r.label)!;
    assert.ok(n, "the routine finished and notified");
    assert.equal(t.core.chat.summary(n.conversationId)!.title, "Morning briefing");
    assert.match(t.inputs[0].context, /BRIEFING REQUEST/);
    assert.match(t.inputs[0].context, /Upcoming reminders and routines: .*"Take the bins out"/);
  } finally {
    // Always: a failed assertion must not leave the reminder's timer holding the test runner open.
    await t.done();
  }
});

test("presence.active runs the morning briefing once per day, only in the morning and only when enabled", async () => {
  const t = makeCore();
  const morning = new Date(2026, 10, 19, 8, 15);
  assert.deepEqual(await t.core.onPresence(morning), {}, "off by default");
  t.core.settings.patch({ briefing: { auto: true } });
  assert.deepEqual(await t.core.onPresence(new Date(2026, 10, 19, 13, 0)), {}, "afternoon");
  assert.deepEqual(await t.core.onPresence(new Date(2026, 10, 19, 4, 59)), {}, "too early");
  const r = await t.core.onPresence(morning);
  assert.ok(r.briefing);
  assert.deepEqual(await t.core.onPresence(new Date(2026, 10, 19, 9, 0)), {}, "already ran today");
  await t.core.chat.turnDone(r.briefing!);
  await wait(20);
  const n = t.notifies().find((x) => x.conversationId === r.briefing)!;
  assert.equal(n.title, "Good morning");
  assert.deepEqual(t.overlays, [], "not spoken: announce.speak is off");
  const next = await t.core.onPresence(new Date(2026, 10, 20, 7, 0));
  assert.ok(next.briefing, "next day it runs again");
  await t.core.chat.turnDone(next.briefing!);
  await wait(20);
  await t.done();
});

test("timers.create validates and computes the first run from the repeat", async () => {
  const t = makeCore();
  assert.throws(() => t.core.createTimer({ kind: "timer" as never, label: "x" }), /kind/);
  assert.throws(() => t.core.createTimer({ kind: "reminder", label: "" , at: Date.now() + 1000 }), /name/);
  assert.throws(() => t.core.createTimer({ kind: "reminder", label: "x" }), /time or a repeat/);
  assert.throws(() => t.core.createTimer({ kind: "reminder", label: "x", at: Date.now() - 60_000 }), /past/);
  assert.throws(() => t.core.createTimer({ kind: "reminder", label: "x", repeat: { freq: "daily" } as never }), /needs a time/);
  const r = t.core.createTimer({ kind: "routine", label: "Stretch", repeat: { freq: "interval", everyMinutes: 60 } });
  assert.equal(r.kind, "routine");
  assert.equal(r.prompt, "Stretch", "label doubles as the prompt");
  assert.ok(Math.abs(r.dueAt - (Date.now() + 3600_000)) < 2000);
  await t.done();
});

test("system stats carry RAM in MiB and the local model state", async () => {
  const t = makeCore();
  const s = await t.core.stats.sample();
  assert.ok(s.ramTotalMiB! > 0 && s.ramUsedMiB! > 0 && s.ramUsedMiB! <= s.ramTotalMiB!);
  assert.equal(s.llm, undefined, "no local LLM in this test core");
  await t.done();
});

test("stats feeders run only while a local client watches (system.watchStats), not for every desktop window", async () => {
  const t = makeCore();
  const calls: string[] = [];
  (t.core.stats as { start: unknown }).start = () => void calls.push("start");
  (t.core.stats as { stop: unknown }).stop = () => void calls.push("stop");
  (t.core.hub as { hasDesktopClient: unknown }).hasDesktopClient = () => true;
  const inner = t.core as unknown as { onClientsChanged(c: unknown, ch: string): void };
  const handlers = (t.core.hub as unknown as { handlers: Map<string, (p: unknown, c: unknown) => unknown> }).handlers;
  const overlay = { id: "overlay", auth: "local" };
  const dash = { id: "dash", auth: "local" };
  inner.onClientsChanged(overlay, "connected");
  inner.onClientsChanged(dash, "connected");
  assert.deepEqual(calls, [], "a connected desktop alone starts nothing");
  const r = (await handlers.get("system.watchStats")!({ on: true }, dash)) as { ok: boolean; stats: { ramTotalMiB: number } };
  assert.ok(r.ok && r.stats.ramTotalMiB > 0, "the reply carries a sample to show at once");
  assert.deepEqual(calls, ["start"]);
  await handlers.get("system.watchStats")!({ on: true }, dash);
  assert.deepEqual(calls, ["start"], "watching twice starts once");
  await handlers.get("system.watchStats")!({ on: false }, dash);
  assert.deepEqual(calls, ["start", "stop"]);
  await handlers.get("system.watchStats")!({ on: true }, dash);
  inner.onClientsChanged(dash, "disconnected");
  assert.deepEqual(calls, ["start", "stop", "start", "stop"], "a watcher that goes away stops it");
  await assert.rejects(async () => handlers.get("system.watchStats")!({ on: true }, { id: "p", auth: "device", device: { id: "p", kind: "android" } }), /desktop app/);
  assert.deepEqual(calls, ["start", "stop", "start", "stop"], "a phone can't start them");
  await t.done();
});

test("a notice given before the desktop app connected (as core starts after a restore) reaches its windows once", async () => {
  const t = makeCore();
  const sent: { to: string; data: any }[] = [];
  (t.core.hub as { emitTo: unknown }).emitTo = (c: { device: { id: string } }, ev: string, data: unknown) => ev === "notify" && sent.push({ to: c.device.id, data });
  const inner = t.core as unknown as {
    notify(n: object): void;
    onClientsChanged(c: unknown, ch: string): void;
  };
  inner.notify({ title: "Restored from a backup", body: "2 messages are waiting.", conversationId: "cv_1", quiet: false, level: "warning" });
  inner.notify({ title: "For the phone", body: "x", quiet: false, to: "phone" });
  const win = (kind: string) => ({ id: kind, auth: "local", device: { id: `desktop-1-${kind}`, kind: "desktop" } });
  inner.onClientsChanged(win("overlay"), "connected");
  inner.onClientsChanged(win("dashboard"), "connected");
  assert.deepEqual(sent.map((s) => [s.to, s.data.title, s.data.conversationId]), [
    ["desktop-1-overlay", "Restored from a backup", "cv_1"],
    ["desktop-1-dashboard", "Restored from a backup", "cv_1"],
  ]);
  // The main window closed and opened again: not shown a second time.
  inner.onClientsChanged(win("dashboard"), "disconnected");
  inner.onClientsChanged(win("dashboard"), "connected");
  assert.equal(sent.length, 2);
  // Given while a window is connected: that went out live, nothing is kept for later.
  (t.core.hub as unknown as { clients: Map<string, unknown> }).clients.set("overlay", win("overlay"));
  inner.notify({ title: "Reminder", body: "Later", quiet: false });
  inner.onClientsChanged(win("popup"), "connected");
  assert.deepEqual(sent.slice(2).map((s) => s.data.title), ["Restored from a backup"]);
  (t.core.hub as unknown as { clients: Map<string, unknown> }).clients.clear();
  await t.done();
});
