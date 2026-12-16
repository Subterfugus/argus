/**
 * The wake-up call's safety net (calls/waketimer.ts, calls/scheduled.ts): a Windows wake timer per pending wake-up
 * call, a warning when the PC sleeps before the call, and a backup alarm on the phone when the call can't be made or
 * isn't answered. Every Windows call goes to a fake runner: no real task is ever created, no PowerShell is started.
 */
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { CallInfo } from "@jarvis/protocol";
import { LATE_LIMIT_MS, ScheduledCalls, scheduleCallTool, type ScheduledCallDeps } from "../src/calls/scheduled.ts";
import { parseSleepInfo, sleepWarning, WAKE_LEAD_MS, WindowsWakeTimers, type SleepInfo, type WakeTimers } from "../src/calls/waketimer.ts";
import { Db } from "../src/db.ts";
import { ListStore } from "../src/lists.ts";
import { defaultSettings } from "../src/settings.ts";
import { TimerService } from "../src/timers.ts";
import { ToolRegistry } from "../src/tools/runner.ts";
import { createLogger } from "../src/util/log.ts";

const log = createLogger("calls-wake-test");
/** Every rig's cleanup, run after each test even when it failed (timers would keep the process alive). */
const open: (() => void)[] = [];
afterEach(() => {
  for (const f of open.splice(0)) f();
});
const MY_DIAL = "+14155552100";

test("WindowsWakeTimers: the scripts it would run (a fake runner; nothing is registered)", async () => {
  const scripts: string[] = [];
  const w = new WindowsWakeTimers(async (s) => {
    scripts.push(s);
    return { code: 0, stdout: s.includes("Get-ScheduledTask") ? "Wake for call tmr_a1\nWake for call tmr_b2\nSomething else\n" : "", stderr: "", timedOut: false };
  });
  await w.set("tmr_a1", 1_800_000_000_000);
  assert.match(scripts[0]!, /FromUnixTimeMilliseconds\(1800000000000\)/);
  assert.match(scripts[0]!, /-WakeToRun/);
  assert.match(scripts[0]!, /-TaskName 'Wake for call tmr_a1' -TaskPath '\\Argus\\'/);
  assert.match(scripts[0]!, /-DeleteExpiredTaskAfter/);
  assert.match(scripts[0]!, /-Execute 'cmd\.exe' -Argument '\/c exit 0'/);
  await w.clear("tmr_a1");
  assert.match(scripts[1]!, /Unregister-ScheduledTask -TaskName 'Wake for call tmr_a1'/);
  assert.deepEqual(await w.list(), ["tmr_a1", "tmr_b2"]);
  // An id never carries anything into the script but letters, digits, _ and -.
  await w.set("x'; Remove-Item C:\\ -Recurse; '", 1);
  assert.match(scripts.at(-1)!, /-TaskName 'Wake for call xRemove-ItemC-Recurse'/);
  assert.doesNotMatch(scripts.at(-1)!, /; Remove-Item|C:\ /);
  const failing = new WindowsWakeTimers(async () => ({ code: 1, stdout: "", stderr: "Access is denied.\r\nmore", timedOut: false }));
  await assert.rejects(failing.set("tmr_x", 1), /Access is denied\./);
});

test("parseSleepInfo / sleepWarning: what powercfg says, and what the user is told", () => {
  const out = (ac: string, dc: string, wac: string, wdc: string, online = true) =>
    `online=${online ? "True" : "False"}\n    Current AC Power Setting Index: ${ac}\n    Current DC Power Setting Index: ${dc}\n---\n    Current AC Power Setting Index: ${wac}\n    Current DC Power Setting Index: ${wdc}\n`;
  assert.deepEqual(parseSleepInfo(out("0x00000000", "0x00000258", "0x00000001", "0x00000000")), { sleepAfterMin: null, wakeTimers: "on" });
  assert.deepEqual(parseSleepInfo(out("0x00000708", "0x00000258", "0x00000001", "0x00000000")), { sleepAfterMin: 30, wakeTimers: "on" });
  assert.deepEqual(parseSleepInfo(out("0x00000708", "0x00000258", "0x00000001", "0x00000000", false)), { sleepAfterMin: 10, wakeTimers: "off" });
  assert.deepEqual(parseSleepInfo(out("0x00000708", "0x00000258", "0x00000002", "0x00000002")), { sleepAfterMin: 30, wakeTimers: "important" });
  assert.deepEqual(parseSleepInfo("garbage"), { sleepAfterMin: null, wakeTimers: "unknown" });

  const now = 0;
  const in8h = 8 * 3600_000;
  assert.equal(sleepWarning({ sleepAfterMin: null, wakeTimers: "on" }, in8h, now, true), "", "never sleeps: nothing to say");
  assert.equal(sleepWarning({ sleepAfterMin: 30, wakeTimers: "on" }, 10 * 60_000, now, true), "", "the call comes before it sleeps");
  assert.match(sleepWarning({ sleepAfterMin: 30, wakeTimers: "on" }, in8h, now, true), /sleep after 30 minutes.*set a Windows wake timer/);
  assert.match(sleepWarning({ sleepAfterMin: 30, wakeTimers: "off" }, in8h, now, true), /"Allow wake timers".*off.*leave it awake/);
  assert.match(sleepWarning({ sleepAfterMin: 30, wakeTimers: "important" }, in8h, now, true), /important timers only/);
  assert.equal(sleepWarning(null, in8h, now, true), "");
});

/** A fake of the Windows side that remembers the tasks it "has". */
class FakeWake implements WakeTimers {
  tasks = new Map<string, number>();
  ops: string[] = [];
  info: SleepInfo = { sleepAfterMin: 30, wakeTimers: "on" };
  constructor(existing: string[] = []) {
    for (const id of existing) this.tasks.set(id, 0);
  }
  async set(id: string, at: number) {
    this.ops.push(`set ${id}`);
    this.tasks.set(id, at);
  }
  async clear(id: string) {
    this.ops.push(`clear ${id}`);
    this.tasks.delete(id);
  }
  async list() {
    this.ops.push("list");
    return [...this.tasks.keys()];
  }
  async sleepInfo() {
    return this.info;
  }
}

function rig(o: { wake?: FakeWake; phone?: boolean; outcome?: Partial<CallInfo>; problem?: string | null } = {}) {
  const db = new Db(":memory:");
  const now = { v: Date.UTC(2026, 10, 25, 5, 0) };
  const timers = new TimerService(db, log, () => {}, () => now.v);
  const settings = defaultSettings();
  settings.calls = { enabled: true, maxMinutes: 3, via: "gvweb", myNumber: MY_DIAL };
  settings.persona.userName = "Casey";
  const notices: { title: string; body: string }[] = [];
  const posts: string[] = [];
  const alarms: { label: string; at: number }[] = [];
  const laters: (() => void)[] = [];
  const deps: ScheduledCallDeps = {
    log,
    settings: () => settings,
    timers,
    lists: new ListStore(db),
    calls: {
      ownerCallProblem: async () => o.problem ?? null,
      placeOwnerCall: async (req) => ({
        callId: "c",
        conversationId: req.conversationId,
        name: "Casey",
        number: MY_DIAL,
        goal: req.purpose,
        state: "ended",
        startedAt: now.v,
        lines: [],
        outcome: "Casey didn't pick up.",
        endReason: "no-answer",
        maxSeconds: 180,
        ...o.outcome,
      }),
    },
    context: async () => undefined,
    conversation: (p) => p ?? "conv",
    post: (_c, text) => posts.push(text),
    record: () => {},
    notify: (title, body) => notices.push({ title, body }),
    clock: () => now.v,
    after: (_ms, fn) => laters.push(fn),
    ...(o.wake ? { wake: o.wake } : {}),
    backupAlarm: async (label, at) => {
      if (!o.phone) return null;
      alarms.push({ label, at });
      return "Casey's S21 for 06:31";
    },
  };
  const sc = new ScheduledCalls(deps);
  let closed = false;
  const done = () => {
    if (closed) return;
    closed = true;
    timers.dispose();
    db.close();
  };
  open.push(done);
  return { sc, timers, settings, notices, posts, alarms, laters, now, db, done };
}

async function until(cond: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), "timed out waiting");
}

test("syncWake: one wake task per pending wake-up call, a few minutes early; paused, cancelled and other calls get none; stale ones go", async () => {
  const wake = new FakeWake(["tmr_gone"]);
  const r = rig({ wake });
  const wakeCall = r.timers.create("routine", "Wake up", r.now.v + 8 * 3600_000, { call: { purpose: "wake me up", kind: "wake" } });
  r.timers.create("routine", "Briefing", r.now.v + 9 * 3600_000, { call: { purpose: "my briefing", kind: "briefing" } });
  r.timers.create("reminder", "Bins", r.now.v + 3600_000);
  await r.sc.syncWake();
  assert.deepEqual([...wake.tasks.entries()], [[wakeCall.id, wakeCall.dueAt - WAKE_LEAD_MS]]);
  assert.ok(wake.ops.includes("clear tmr_gone"), "a task for a call that's gone is removed");
  // Nothing changed: nothing is run again.
  wake.ops = [];
  await r.sc.syncWake();
  assert.deepEqual(wake.ops, []);
  // Moved: the task moves with it. Cancelled: removed.
  r.timers.update(wakeCall.id, { at: r.now.v + 7 * 3600_000 });
  await r.sc.syncWake();
  assert.equal(wake.tasks.get(wakeCall.id), r.now.v + 7 * 3600_000 - WAKE_LEAD_MS);
  r.timers.cancel(wakeCall.id);
  await r.sc.syncWake();
  assert.equal(wake.tasks.size, 0);
  r.done();
});

test("syncWake: without Windows wake timers (tests, a laptop) nothing happens; a failure is logged and retried next time", async () => {
  const r = rig();
  r.timers.create("routine", "Wake up", r.now.v + 8 * 3600_000, { call: { purpose: "wake me up", kind: "wake" } });
  await r.sc.syncWake(); // no wake dep: a no-op
  const wake = new FakeWake();
  let fail = true;
  wake.set = async (id, at) => {
    if (fail) throw new Error("Access is denied.");
    wake.tasks.set(id, at);
  };
  const r2 = rig({ wake });
  r2.timers.create("routine", "Wake up", r2.now.v + 8 * 3600_000, { call: { purpose: "wake me up", kind: "wake" } });
  await r2.sc.syncWake();
  assert.equal(wake.tasks.size, 0);
  fail = false;
  await r2.sc.syncWake();
  assert.equal(wake.tasks.size, 1);
  r.done();
  r2.done();
});

test("schedule_call: a wake-up call on a PC that sleeps says so (wake timer); other kinds don't", async () => {
  const wake = new FakeWake();
  const r = rig({ wake });
  const registry = new ToolRegistry(() => [], async () => ({ ok: true, result: "" }));
  registry.register([scheduleCallTool({ settings: () => r.settings, timers: r.timers, sleepNote: (at) => r.sc.sleepNote(at) })]);
  const tool = registry.get("schedule_call")!;
  const ctx = { conversationId: "cv1" } as Parameters<typeof tool.run>[1];
  const res = (await tool.run({ purpose: "wake me up", kind: "wake", when: "in 8 hours" }, ctx)) as { text: string };
  assert.match(res.text, /Also tell them: This PC goes to sleep after 30 minutes without use, so I've set a Windows wake timer/);
  const brief = (await tool.run({ purpose: "my briefing", kind: "briefing", when: "in 8 hours" }, ctx)) as { text: string };
  assert.doesNotMatch(brief.text, /sleep/);
  r.done();
});

test("a wake-up call nobody answers, after its last ring: a backup alarm on the phone (told in the outcome)", async () => {
  const r = rig({ phone: true });
  const t = r.timers.create("routine", "Wake up", r.now.v + 1000, { call: { purpose: "wake me up", kind: "wake", retries: 0 } });
  r.sc.fire({ ...t, dueAt: r.now.v }, { late: false });
  await until(() => r.posts.length === 1);
  assert.equal(r.alarms.length, 1);
  assert.equal(r.alarms[0]!.at, r.now.v + 60_000, "rings a minute from now");
  assert.match(r.posts[0]!, /didn't pick up\. I set an alarm on Casey's S21 for 06:31 instead\./);
  r.done();
});

test("the backup alarm is a whole minute at least a minute ahead (the phone rings at hh:mm, else tomorrow)", async () => {
  const r = rig({ phone: true });
  r.now.v += 59_500; // 05:00:59.5: "now + 60 s" would be 05:01, half a second away by the time the phone gets it
  const t = r.timers.create("routine", "Wake up", r.now.v + 1000, { call: { purpose: "wake me up", kind: "wake", retries: 0 } });
  r.sc.fire({ ...t, dueAt: r.now.v }, { late: false });
  await until(() => r.posts.length === 1);
  const at = r.alarms[0]!.at;
  assert.equal(at % 60_000, 0, "on the minute");
  assert.ok(at - r.now.v >= 60_000 && at - r.now.v <= 120_000, `${at - r.now.v} ms ahead`);
  r.done();
});

test("a wake-up call still ringing again gets no alarm yet; other kinds never get one", async () => {
  const r = rig({ phone: true });
  const t = r.timers.create("routine", "Wake up", r.now.v + 1000, { call: { purpose: "wake me up", kind: "wake" } });
  r.sc.fire({ ...t, dueAt: r.now.v }, { late: false });
  await until(() => r.posts.length === 1);
  assert.equal(r.alarms.length, 0, "it rings again first");
  const r2 = rig({ phone: true });
  const t2 = r2.timers.create("routine", "Bins", r2.now.v + 1000, { call: { purpose: "remind me about the bins", kind: "reminder" } });
  r2.sc.fire({ ...t2, dueAt: r2.now.v }, { late: false });
  await until(() => r2.posts.length === 1);
  assert.equal(r2.alarms.length, 0);
  r.done();
  r2.done();
});

test("a wake-up call that can't be placed after its retries, or found late (under an hour): the backup alarm; no phone: just the notice", async () => {
  const r = rig({ phone: true, problem: "Google Voice isn't signed in." });
  const t = r.timers.create("routine", "Wake up", r.now.v + 1000, { call: { purpose: "wake me up", kind: "wake" } });
  r.sc.fire({ ...t, dueAt: r.now.v }, { late: false });
  await until(() => r.laters.length === 1);
  r.laters.shift()!();
  await until(() => r.laters.length === 1);
  r.laters.shift()!();
  await until(() => r.notices.length === 1);
  assert.match(r.notices[0]!.body, /Google Voice isn't signed in\. I set an alarm on Casey's S21 for 06:31 instead\./);

  const late = rig({ phone: true });
  const t2 = late.timers.create("routine", "Wake up", late.now.v + 1000, { call: { purpose: "wake me up", kind: "wake" } });
  late.sc.fire({ ...t2, dueAt: late.now.v - LATE_LIMIT_MS - 60_000 }, { late: true, why: "asleep" });
  await until(() => late.notices.length === 1);
  assert.match(late.notices[0]!.body, /wasn't worth calling\. I set an alarm on/);
  const veryLate = rig({ phone: true });
  const t3 = veryLate.timers.create("routine", "Wake up", veryLate.now.v + 1000, { call: { purpose: "wake me up", kind: "wake" } });
  veryLate.sc.fire({ ...t3, dueAt: veryLate.now.v - 3 * 3600_000 }, { late: true, why: "off" });
  assert.equal(veryLate.notices.length, 1, "three hours late: no alarm, told at once");
  assert.equal(veryLate.alarms.length, 0);

  const noPhone = rig({ phone: false });
  const t4 = noPhone.timers.create("routine", "Wake up", noPhone.now.v + 1000, { call: { purpose: "wake me up", kind: "wake", retries: 0 } });
  noPhone.sc.fire({ ...t4, dueAt: noPhone.now.v }, { late: false });
  await until(() => noPhone.posts.length === 1);
  assert.doesNotMatch(noPhone.posts[0]!, /alarm/);
  for (const x of [r, late, veryLate, noPhone]) x.done();
});
