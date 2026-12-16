/**
 * A call to the user that couldn't say its message (it failed, nobody answered, voicemail) still delivers it: an
 * urgent notice, on the phone too, with the reason in plain words. Found from the owner's logs, 2026-12-02: a 4 pm
 * reminder call failed at once because Windows' default speaker had fallen to CABLE Input, and the only trace was
 * "The call ran into a problem and was ended", shown on the PC. Stand-in calls only; nothing is dialled.
 */
import "./virtual-time.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { CallInfo, CallLine } from "@jarvis/protocol";
import { fallbackOutcome } from "../src/calls/brain.ts";
import { callLabel, callNote, plainCallProblem, ScheduledCalls, type ScheduledCallDeps } from "../src/calls/scheduled.ts";
import { Db } from "../src/db.ts";
import { ListStore } from "../src/lists.ts";
import { decide, newPolicyState, type Facts, type Notice } from "../src/notices/policy.ts";
import { defaultSettings } from "../src/settings.ts";
import { TimerService, type TimerRow } from "../src/timers.ts";
import { createLogger } from "../src/util/log.ts";

const log = createLogger("call-message-fallback-test");
const CABLE = "Your default speaker is set to CABLE Input, so every sound on the PC would go into the call. Set your normal speakers or headphones as the default output in Windows Sound settings, then try again.";

function rig(o: { problem?: string | null; end?: Partial<CallInfo> }) {
  const db = new Db(":memory:");
  const now = { v: Date.now() };
  const timers = new TimerService(db, log, () => {}, () => now.v);
  const settings = defaultSettings();
  settings.calls = { enabled: true, maxMinutes: 3, via: "gvweb", myNumber: "+14155552100" };
  const notices: { title: string; body: string }[] = [];
  const delivered: { title: string; body: string }[] = [];
  const laters: { ms: number; fn: () => void }[] = [];
  const posts: string[] = [];
  const deps: ScheduledCallDeps = {
    log,
    settings: () => settings,
    timers,
    lists: new ListStore(db),
    calls: {
      ownerCallProblem: async () => o.problem ?? null,
      placeOwnerCall: async (req) => ({ callId: "c", conversationId: req.conversationId, name: "Casey", number: "(415) 555-2100", goal: req.purpose, state: "ended", startedAt: now.v, endedAt: now.v + 22_000, lines: [], endReason: "done", maxSeconds: 180, ...o.end }),
      incomingProblem: () => null,
      answerOwnerCall: async () => {
        throw new Error("not used");
      },
      active: () => false,
    },
    context: async () => undefined,
    conversation: (p) => p ?? "conv",
    post: (_c, text) => posts.push(text),
    record: () => {},
    notify: (title, body) => notices.push({ title, body }),
    deliver: (title, body) => delivered.push({ title, body }),
    clock: () => now.v,
    after: (ms, fn) => void laters.push({ ms, fn }),
  };
  const sc = new ScheduledCalls(deps);
  const fire = (call: NonNullable<TimerRow["call"]>) => {
    const t = timers.create("routine", callLabel(call.kind, call.purpose), now.v + 60_000, { call });
    sc.fire({ ...t, dueAt: now.v }, { late: false });
  };
  return { fire, notices, delivered, laters, posts, done: () => (timers.dispose(), db.close()) };
}

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), "timed out");
}

const note = (text: string): CallLine => ({ who: "note", text, at: Date.now() });

test("the Dec 2 failure: the call audio couldn't start (speaker on CABLE Input) → the reminder goes to the phone with the reason", async () => {
  const r = rig({ end: { endReason: "error", lines: [note(`Couldn't start the call audio: ${CABLE}`)] } });
  r.fire({ purpose: "do your AI assignment", kind: "reminder" });
  await until(() => r.delivered.length === 1 && r.notices.length === 1);
  assert.equal(r.delivered[0]!.title, "Reminder: Do your AI assignment");
  assert.match(r.delivered[0]!.body, /^I couldn't call you: the PC's speaker was set to the call cable \(CABLE Input\).*Your reminder: Do your AI assignment$/);
  // The chat's outcome says why too, not just "ran into a problem".
  assert.match(r.notices[0]!.body, /couldn't go ahead: Your default speaker is set to CABLE Input/);
  r.done();
});

test("can't call at all (pre-dial problem) → the reminder goes out at once, not after the retries, and only once", async () => {
  const r = rig({ problem: "Argus's Google Voice window isn't signed in. Open Argus Settings → Calls for me → Sign in to Google Voice, sign in once, then try again." });
  r.fire({ purpose: "remind me to take the bins out", kind: "reminder" });
  await until(() => r.delivered.length === 1);
  assert.match(r.delivered[0]!.body, /^I couldn't call you: Google Voice on the PC is signed out\. I'll try the call again at .*Your reminder: Take the bins out$/);
  // The retries run out; the "gave up" notice comes, the message isn't sent twice.
  r.laters.shift()!.fn();
  await until(() => r.laters.length === 1);
  r.laters.shift()!.fn();
  await until(() => r.notices.length === 1);
  assert.equal(r.delivered.length, 1);
  r.done();
});

test("nobody answered / voicemail → the message goes to the phone; a call that got through doesn't", async () => {
  for (const [endReason, want] of [
    ["no-answer", /^I called, but you didn't pick up\. Your reminder: Call the dentist$/],
    ["voicemail", /^I called, but it went to voicemail\. Your reminder: Call the dentist$/],
  ] as const) {
    const r = rig({ end: { endReason } });
    r.fire({ purpose: "call the dentist", kind: "reminder" });
    await until(() => r.notices.length === 1);
    assert.equal(r.delivered.length, 1, endReason);
    assert.match(r.delivered[0]!.body, want);
    r.done();
  }
  const ok = rig({ end: { endReason: "done", answeredAt: Date.now(), lines: [{ who: "them", text: "Got it", at: Date.now() }] } });
  ok.fire({ purpose: "call the dentist", kind: "reminder" });
  await until(() => ok.notices.length === 1);
  assert.equal(ok.delivered.length, 0);
  ok.done();
});

test("wake-up calls keep their phone alarm instead; other kinds say what the call was for", async () => {
  const wake = rig({ end: { endReason: "error", lines: [note("Couldn't start the call audio: boom")] } });
  wake.fire({ purpose: "wake me up", kind: "wake" });
  await until(() => wake.notices.length === 1);
  assert.equal(wake.delivered.length, 0);
  wake.done();
  const brief = rig({ end: { endReason: "no-answer" } });
  brief.fire({ purpose: "my briefing", kind: "briefing" });
  await until(() => brief.delivered.length === 1);
  assert.equal(brief.delivered[0]!.title, "Missed call: Briefing");
  assert.match(brief.delivered[0]!.body, /It was your briefing call: My briefing$/);
  brief.done();
});

test("plain reasons and the error outcome", () => {
  assert.match(plainCallProblem(CABLE), /speaker was set to the call cable/);
  assert.match(plainCallProblem("VB-Audio Virtual Cable isn't installed on this PC."), /call cable .* is missing/);
  assert.equal(plainCallProblem("Something odd"), "Something odd.");
  // No phone number ever reaches the notice (it goes to the phone too).
  for (const w of [`Google Voice offered to call a different number ("(415) 555-2100"), so Argus didn't place the call.`,"Not a +E.164 number: +14155552100"]) {
    const p = plainCallProblem(w);
    assert.doesNotMatch(p, /\d{4}|555/, p);
    assert.match(p, /a number/);
  }
  assert.equal(plainCallProblem("Timed out after 30 s"), "Timed out after 30 s.", "short figures stay");
  assert.equal(callNote([note("Couldn't pick up: the ringing stopped first.")]), "the ringing stopped first.");
  assert.equal(callNote([]), undefined);
  assert.match(fallbackOutcome("error", "Casey", []), /no reason was recorded/);
  assert.doesNotMatch(fallbackOutcome("error", "Casey", [note("x")]), /ran into a problem/);
});

test("an urgent notice marked phoneToo goes to the phone even when the PC thinks the user is there", () => {
  const n: Notice = { key: "k", source: "call", title: "Reminder", body: "b", speech: "b", urgent: true, createdAt: 0, phoneToo: true };
  const f: Facts = { now: 1, quiet: false, busy: null, atPc: true, atThisPc: true, phoneOnline: true, phoneDnd: false, canSpeak: true };
  const d = decide(n, f, newPolicyState());
  assert.equal(d.act, "deliver");
  assert.equal(d.act === "deliver" && d.to, "both");
  const away = decide(n, { ...f, atPc: false, atThisPc: false }, newPolicyState());
  assert.equal(away.act === "deliver" && away.to, "phone");
  const plain = decide({ ...n, phoneToo: false }, f, newPolicyState());
  assert.equal(plain.act === "deliver" && plain.to, "pc", "without it, unchanged");
});
