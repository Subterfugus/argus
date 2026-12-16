/**
 * Reminders that turn into a phone call when they aren't answered (set_reminder's call_after, calls/escalate.ts):
 * what the reminder keeps, the card and its refusals, the local models' prompt staying as it was, and the waiting
 * call: lined up when the reminder goes off, taken off by any answer, placed once, after a sleep or restart too.
 * No call is placed here: the "call" is a recorder.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { escalationPurpose, ESCALATE_TICK_MS, ReminderCalls } from "../src/calls/escalate.ts";
import { Db } from "../src/db.ts";
import { cpuToolSet, gpuToolSet } from "../src/providers/budget.ts";
import { sanitizeSettings } from "../src/settings.ts";
import { CALL_AFTER_HELP, CALL_AFTER_UPDATE_HELP, cleanCallAfter, describeTimers, firedRunId, TimerService, timerTools, type FireInfo, type ReminderCallEnv, type TimerRow } from "../src/timers.ts";
import { ToolRegistry } from "../src/tools/runner.ts";
import { createLogger } from "../src/util/log.ts";

const log = createLogger("reminder-calls-test");
const MIN = 60_000;
// A fictional number (the dial rules reject 555-01xx).
const MY = "(415) 555-2671";

function setup(o: { problem?: () => string | null; env?: ReminderCallEnv | null; mode?: () => "asked" | "all" | "off" | undefined } = {}) {
  const db = new Db(":memory:");
  const now = { v: new Date(2026, 10, 30, 16, 0).getTime() };
  const timers = new TimerService(db, log, () => {}, () => now.v);
  const called: { row: TimerRow; info: FireInfo }[] = [];
  const told: { title: string; body: string; conversationId?: string }[] = [];
  const problem = o.problem ?? (() => null);
  const make = () =>
    new ReminderCalls({
      db,
      log,
      problem,
      ...(o.mode ? { mode: o.mode } : {}),
      call: (row, info) => void called.push({ row, info }),
      notify: (title, body, conversationId) => void told.push({ title, body, ...(conversationId ? { conversationId } : {}) }),
      clock: () => now.v,
    });
  const rc = make();
  timers.onAnswered = (id) => void rc.ack(id, "test");
  const env = o.env === null ? undefined : (o.env ?? { problem, number: () => MY, ...(o.mode ? { mode: o.mode } : {}) });
  const tools = timerTools(timers, undefined, undefined, undefined, env);
  const tool = (name: string) => tools.find((t) => t.name === name)!;
  return { db, now, timers, rc, make, called, told, tools, tool, done: () => (rc.dispose(), timers.dispose(), db.close()) };
}

const ctx = { conversationId: "c1" } as never;

test("call_after is kept on a timed reminder only: 1 to 120 minutes, through a restart, on a snoozed copy, and in the list", () => {
  assert.equal(cleanCallAfter(10), 10);
  assert.equal(cleanCallAfter("15"), 15);
  assert.equal(cleanCallAfter(1.4), 1);
  assert.equal(cleanCallAfter(600), 120);
  for (const no of [0, 0.4, -5, NaN, "soon", null, undefined, false]) assert.equal(cleanCallAfter(no), undefined, String(no));

  const s = setup();
  const t = s.timers.create("reminder", "take the chicken out", s.now.v + 60 * MIN, { callAfterMin: 10, conversationId: "c1" });
  assert.equal(t.callAfterMin, 10);
  assert.equal(s.timers.get(t.id)!.callAfterMin, 10);
  assert.equal(new TimerService(s.db, log, () => {}, () => s.now.v).get(t.id)!.callAfterMin, 10, "read back from the database");
  assert.match(describeTimers(s.timers.pending(), s.now.v), /take the chicken out.* — phones you if it isn't answered in 10 min/);
  assert.equal(s.timers.create("reminder", "plain", s.now.v + MIN).callAfterMin, undefined);
  assert.throws(() => s.timers.create("timer", "pasta", s.now.v + MIN, { callAfterMin: 10 }), /Only a reminder with a time can call you/);

  // Snooze on one run of a repeating reminder: the copy can still call, and the run counts as answered.
  const daily = s.timers.create("reminder", "meds", s.now.v + MIN, { callAfterMin: 5, repeat: { freq: "daily", time: "16:01" } });
  assert.equal(s.rc.fired(daily), 5);
  const copy = s.timers.snooze(firedRunId(daily), 10);
  assert.equal(copy.callAfterMin, 5);
  assert.notEqual(copy.id, daily.id);
  assert.deepEqual(s.rc.waiting(), [], "snoozing answered it");
  s.done();
});

test("set_reminder call_after: asked about with the number on the card, refused where Argus can't call, never for a place or a moment", async () => {
  const s = setup();
  const set = s.tool("set_reminder");
  assert.equal(await set.check!({ text: "x", when: "5pm" }, ctx), undefined, "a plain reminder is as before");
  assert.deepEqual(set.confirm!({ text: "take the chicken out", when: "5pm" }), { title: "Set a reminder?", detail: "take the chicken out (5pm)" });
  assert.deepEqual(await set.check!({ text: "x", when: "5pm", call_after: 10 }, ctx), { risk: "risky", ownerOnly: true }, "risky, but only ever rings the owner: no card on their own clean request in auto (1.18)");
  const card = set.confirm!({ text: "take the chicken out", when: "5pm", call_after: 10 });
  assert.equal(card.title, "Set a reminder that can call you?");
  assert.match(card.detail, /^take the chicken out \(5pm\)\n\nIf you don't answer it within 10 minutes \(Done, Snooze, dismissing it, or talking to me\), I'll call you at \(415\) 555-2671 with it\. It only ever calls your own number/);

  const r = (await set.run({ text: "take the chicken out", when: "17:00", call_after: 10 }, ctx)) as { text: string; summary: string };
  assert.match(r.text, /^Reminder set for .*: take the chicken out\. If they don't answer it within 10 minutes, you'll phone them with it: tell them so\.$/);
  assert.equal(r.summary, "Set a reminder: take the chicken out (calls if unanswered)");
  const made = s.timers.pending().find((t) => t.label === "take the chicken out")!;
  assert.equal(made.callAfterMin, 10);
  assert.equal(made.kind, "reminder", "a reminder, not a scheduled call: nothing dials unless it goes unanswered");
  assert.equal(made.call, undefined);
  await assert.rejects(async () => set.run({ text: "milk", where: "Safeway", call_after: 10 }, ctx), /call_after only works on a reminder with a time/);
  await assert.rejects(async () => set.run({ text: "stretch", trigger: "pc", call_after: 10 }, ctx), /call_after only works on a reminder with a time/);
  s.done();

  // Calls for me off, or no number: said at once, with the way out, and nothing is set.
  const off = setup({ problem: () => "Calls to you are off (Settings → Calls for me)." });
  await assert.rejects(async () => off.tool("set_reminder").check!({ text: "x", when: "5pm", call_after: 10 }, ctx), /Calls to you are off \(Settings → Calls for me\)\. Until then, set the reminder without call_after\./);
  off.done();
  // A core that can't place calls at all (a paired laptop's own tools).
  const none = setup({ env: null });
  await assert.rejects(async () => none.tool("set_reminder").check!({ text: "x", when: "5pm", call_after: 10 }, ctx), /Reminders can't call you from here/);
  none.done();
});

test("the local models' set_reminder is unchanged: no call_after argument or help in the CPU or GPU tool set", () => {
  const s = setup();
  const registry = new ToolRegistry(() => [], async () => ({ ok: true, result: "" }));
  registry.register(s.tools);
  const specs = registry.specs();
  const cloud = specs.find((t) => t.name === "set_reminder")!;
  assert.ok(cloud.description.endsWith(CALL_AFTER_HELP), "cloud models get it");
  assert.ok("call_after" in (cloud.parameters as { properties: object }).properties);
  for (const [name, set] of [["cpu", cpuToolSet(specs)], ["gpu", gpuToolSet(specs)]] as const) {
    const local = set.find((t) => t.name === "set_reminder")!;
    assert.ok(local, name);
    assert.ok(!/call_after/.test(JSON.stringify(set)), `${name}: nothing about call_after, in update_timer either`);
  }
  const update = specs.find((t) => t.name === "update_timer")!;
  assert.ok(update.description.endsWith(CALL_AFTER_UPDATE_HELP), "cloud models can change it later");
  assert.ok("call_after" in (update.parameters as { properties: object }).properties);
  s.done();
});

test("an unanswered reminder becomes one call to the user, about that reminder, in its chat", () => {
  const s = setup();
  const t = s.timers.create("reminder", "take the chicken out", s.now.v + MIN, { callAfterMin: 10, conversationId: "c1" });
  assert.equal(s.rc.fired(s.timers.create("reminder", "plain", s.now.v + MIN)), undefined, "only one that asked for it");
  s.now.v += MIN;
  const firedAt = s.now.v;
  assert.equal(s.rc.fired(t), 10, "the minutes until the call, for the notice's words");
  assert.deepEqual(s.rc.waiting(), [{ key: t.id, label: "take the chicken out", firedAt, callAt: firedAt + 10 * MIN, conversationId: "c1" }]);
  s.now.v += 9 * MIN + 50_000;
  s.rc.tick();
  assert.equal(s.called.length, 0, "not before its time");
  s.now.v += 15_000;
  s.rc.tick();
  assert.equal(s.called.length, 1);
  const { row, info } = s.called[0]!;
  assert.deepEqual(info, { late: false });
  assert.match(row.id, /^rc_/);
  assert.equal(row.kind, "routine");
  assert.equal(row.label, "take the chicken out");
  assert.equal(row.conversationId, "c1");
  assert.equal(row.repeat, undefined);
  assert.deepEqual(row.call, { purpose: escalationPurpose("take the chicken out", firedAt, s.now.v), kind: "reminder" });
  assert.match(row.call!.purpose, /^Remind them: take the chicken out\. \(Their .* reminder went unanswered, and they want a call when that happens\.\)$/);
  assert.equal(s.timers.pending().filter((x) => x.call).length, 0, "the call isn't a routine on the calendar");
  s.rc.tick();
  assert.equal(s.called.length, 1, "once");
  assert.deepEqual(s.rc.waiting(), []);
  s.done();
});

test("anything that shows the reminder was seen calls it off: Got it, snooze, cancelling it, or talking to Argus", () => {
  const s = setup();
  const mk = (label: string, repeat?: TimerRow["repeat"]) => s.timers.create("reminder", label, s.now.v + MIN, { callAfterMin: 10, ...(repeat ? { repeat } : {}) });
  const a = mk("a");
  const b = mk("b", { freq: "daily", time: "16:01" });
  const c = mk("c");
  for (const t of [a, b, c]) s.rc.fired(t);
  assert.equal(s.rc.waiting().length, 3);
  // timers.ack with the notification's id; a repeating one's is "<id>~<dueAt>".
  assert.equal(s.rc.ack(a.id, "Got it"), true);
  assert.equal(s.rc.ack(a.id, "Got it"), false, "nothing left to call off");
  assert.equal(s.rc.ack("", "x"), false);
  assert.equal(s.rc.ack("%", "x"), false, "not a pattern");
  assert.equal(s.rc.waiting().length, 2);
  // Cancelling the series takes its run's call with it (TimerService.onAnswered → ack by the series id).
  s.timers.cancel(b.id);
  assert.deepEqual(s.rc.waiting().map((w) => w.label), ["c"]);
  // A turn of any kind: they're there.
  s.rc.fired(a);
  assert.equal(s.rc.ackAll("talked to Argus"), 2);
  assert.equal(s.rc.ackAll("talked to Argus"), 0);
  s.now.v += 30 * MIN;
  s.rc.tick();
  assert.equal(s.called.length, 0);
  s.done();
});

test("the wait survives a restart and a sleep (late calls are flagged for ScheduledCalls to judge); a burst is capped at five", () => {
  const s = setup();
  const t = s.timers.create("reminder", "leave for the airport", s.now.v + MIN, { callAfterMin: 5 });
  s.rc.fired(t);
  // Argus restarts: the waiting call is in the database.
  const again = s.make();
  assert.equal(again.waiting().length, 1);
  // The PC slept past the moment.
  s.now.v += 5 * MIN + 3 * ESCALATE_TICK_MS;
  again.tick();
  assert.deepEqual(s.called[0]!.info, { late: true, why: "asleep" });
  assert.equal(s.called[0]!.row.dueAt, s.now.v - 3 * ESCALATE_TICK_MS, "due when it should have rung, so the 15-minute rule can skip it");
  again.dispose();

  for (let i = 0; i < 7; i++) s.rc.fired(s.timers.create("reminder", `r${i}`, s.now.v + MIN, { callAfterMin: 5 }));
  assert.equal(s.rc.waiting().length, 5);
  s.done();
});

test("calls switched off since the reminder was set: it says so where the reminder is, and no call waits", () => {
  let problem: string | null = null;
  const s = setup({ problem: () => problem });
  const t = s.timers.create("reminder", "take the chicken out", s.now.v + MIN, { callAfterMin: 10, conversationId: "c1" });
  problem = "Calls to you are off (Settings → Calls for me).";
  assert.equal(s.rc.fired(t), undefined);
  assert.deepEqual(s.told, [{ title: "No call for: take the chicken out", body: "You asked me to call if this reminder went unanswered, but I can't: Calls to you are off (Settings → Calls for me).", conversationId: "c1" }]);
  assert.deepEqual(s.rc.waiting(), []);
  s.done();
});

test("update_timer call_after: a reminder can be made to call (asked about, as when it's set) or stopped from calling (not asked)", async () => {
  const s = setup();
  const up = s.tool("update_timer");
  const t = s.timers.create("reminder", "take the chicken out", s.now.v + 60 * MIN, { conversationId: "c1" });
  assert.equal(await up.check!({ target: t.id, when: "6pm" }, ctx), undefined, "any other change is as before");
  assert.deepEqual(await up.check!({ target: t.id, call_after: 15 }, ctx), { risk: "risky", ownerOnly: true });
  const card = up.confirm!({ target: "take the chicken out", call_after: 15 });
  assert.equal(card.title, "Let this reminder call you?");
  assert.match(card.detail, /^take the chicken out\n\nIf you don't answer it within 15 minutes .* I'll call you at \(415\) 555-2671 with it\./);
  const on = (await up.run({ target: t.id, call_after: 15 }, ctx)) as { text: string };
  assert.match(on.text, /If they don't answer it within 15 minutes, you'll phone them with it\.$/);
  assert.equal(s.timers.get(t.id)!.callAfterMin, 15);
  assert.equal(new TimerService(s.db, log, () => {}, () => s.now.v).get(t.id)!.callAfterMin, 15, "saved");

  assert.equal(await up.check!({ target: t.id, call_after: 0 }, ctx), undefined, "taking the call off isn't asked about");
  const off = (await up.run({ target: t.id, call_after: 0 }, ctx)) as { text: string };
  assert.match(off.text, /It won't phone them any more\.$/);
  assert.equal(s.timers.get(t.id)!.callAfterMin, undefined);
  assert.equal(new TimerService(s.db, log, () => {}, () => s.now.v).get(t.id)!.callAfterMin, undefined);
  assert.equal(await up.run({ target: t.id, call_after: 0 }, ctx), `"take the chicken out" doesn't call them as it is.`);

  const pasta = s.timers.create("timer", "pasta", s.now.v + 5 * MIN);
  await assert.rejects(async () => up.run({ target: pasta.id, call_after: 10 }, ctx), /Only a reminder with a time can call you/);
  s.done();
  const none = setup({ problem: () => "Calls to you are off (Settings → Calls for me)." });
  await assert.rejects(async () => none.tool("update_timer").check!({ target: "x", call_after: 10 }, ctx), /^ToolError: Calls to you are off|Calls to you are off/);
  none.done();
});

test("Calls for me → When a reminder goes unanswered: Always = every timed reminder calls after ten minutes; Never = none does and asking is refused", async () => {
  let mode: "asked" | "all" | "off" = "all";
  let problem: string | null = null;
  const s = setup({ mode: () => mode, problem: () => problem });
  const plain = s.timers.create("reminder", "water the plants", s.now.v + MIN, { conversationId: "c1" });
  const own = s.timers.create("reminder", "pills", s.now.v + MIN, { callAfterMin: 3 });
  const place = s.timers.create("reminder", "milk", 0, { place: { name: "Safeway", lat: 39.74, lon: -104.99, radiusM: 300, on: "arrive", deviceId: "phone1" } });
  assert.equal(s.rc.fired(plain), 10, "nobody asked for it: the usual ten minutes");
  assert.equal(s.rc.fired(own), 3, "its own wait wins");
  assert.equal(s.rc.fired(place), undefined, "a reminder at a place never calls");
  assert.equal(s.rc.fired(s.timers.create("timer", "pasta", s.now.v + MIN)), undefined, "nor does a countdown");
  s.now.v += 10 * MIN;
  s.rc.tick();
  assert.deepEqual(s.called.map((c) => c.row.label).sort(), ["pills", "water the plants"]);
  assert.match(s.called.find((c) => c.row.label === "water the plants")!.row.call!.purpose, /^Remind them: water the plants\. \(Their .* reminder went unanswered, and they want a call when that happens\.\)$/);

  // Calls for me switched off meanwhile: with Always there's no notice on every reminder, only on one that asked.
  problem = "Calls to you are off (Settings → Calls for me).";
  assert.equal(s.rc.fired(s.timers.create("reminder", "bins", s.now.v + MIN)), undefined);
  assert.deepEqual(s.told, []);
  problem = null;

  mode = "off";
  const asked = s.timers.create("reminder", "take the chicken out", s.now.v + MIN, { callAfterMin: 10 });
  assert.equal(s.rc.fired(asked), undefined, "Never: not even one that asked before the switch");
  assert.deepEqual(s.rc.waiting(), []);
  assert.deepEqual(s.told, []);
  const set = s.tool("set_reminder");
  await assert.rejects(async () => set.check!({ text: "x", when: "5pm", call_after: 10 }, ctx), /switched off \(Settings → Calls for me → When a reminder goes unanswered\)\. Set the reminder without call_after and tell them\./);
  assert.equal(await set.check!({ text: "x", when: "5pm" }, ctx), undefined);
  await assert.rejects(async () => s.tool("update_timer").check!({ target: asked.id, call_after: 10 }, ctx), /switched off \(Settings → Calls for me/);

  mode = "asked";
  assert.equal(s.rc.fired(s.timers.create("reminder", "plain again", s.now.v + MIN)), undefined);
  assert.equal(s.rc.fired(asked), 10);
  s.done();

  const kept = (v: unknown) => sanitizeSettings({ calls: { reminderCalls: v } } as never).calls!.reminderCalls;
  assert.equal(kept("all"), "all");
  assert.equal(kept("off"), "off");
  assert.equal(kept("asked"), undefined, "the default isn't stored");
  assert.equal(kept("sometimes"), undefined);
});

test("Speaking up → Coding agents is kept only as 'waiting' or 'off' (absent = all)", () => {
  const agents = (v: unknown) => sanitizeSettings({ notices: { agents: v } }).notices!.agents;
  assert.equal(agents("waiting"), "waiting");
  assert.equal(agents("off"), "off");
  assert.equal(agents("all"), undefined);
  assert.equal(agents("loud"), undefined);
  assert.equal(agents(7), undefined);
  assert.equal(sanitizeSettings({}).notices?.agents, undefined);
});
