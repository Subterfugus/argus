/**
 * The proactive layer (src/proactive): the judgement on notices, focus states and the interruption budget,
 * commitments, deadline nudges, goals, habits, context reminders and the briefing hook. Fake clocks and a fake
 * model only: no network, no audio, never the user's data.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Settings } from "@jarvis/protocol";
import { Db } from "../src/db.ts";
import { defaultSettings, sanitizeSettings } from "../src/settings.ts";
import { createLogger } from "../src/util/log.ts";
import { NoticeEngine, type NoticeDeps } from "../src/notices/engine.ts";
import type { Facts, Notice } from "../src/notices/policy.ts";
import { decide, newPolicyState } from "../src/notices/policy.ts";
import { cacheKey, Judge, mergeScore, parseScores, rulesScore, type JudgeModel } from "../src/proactive/judge.ts";
import { budgetLeft, editorName, focusReason, judgeDecide } from "../src/proactive/interrupt.ts";
import { appMatches, contactsPerson, contextFromText, personMatches } from "../src/proactive/context.ts";
import { dueStage, nudgePlan } from "../src/proactive/deadlines.ts";
import { acceptExtracted, CommitmentStore, commitmentTool, nudgeText, parseDue, similarity } from "../src/proactive/commitments.ts";
import { checkInDue, GoalStore, goalTool, periodStart, streakOf } from "../src/proactive/goals.ts";
import { askKind, findPatterns, patternRepeat, usualStart, type UsageEntry } from "../src/proactive/habits.ts";
import { ProactiveService } from "../src/proactive/service.ts";
import { briefingSection } from "../src/proactive/briefing.ts";
import { TimerService, timerTools } from "../src/timers.ts";
import { MemoryExtractor } from "../src/memory/extract.ts";
import type { MemoryStore } from "../src/memory/store.ts";
import type { ToolContext, ToolResult } from "../src/tools/types.ts";

const MIN = 60_000;
const HOUR = 3600_000;
const DAY = 86400_000;
/** Monday 23 Nov 2026, 10:00 local time. */
const T0 = new Date(2026, 10, 23, 10, 0).getTime();
const log = createLogger("test");

const facts = (o: Partial<Facts> = {}): Facts => ({ now: T0, quiet: false, busy: null, atPc: true, atThisPc: true, phoneOnline: true, phoneDnd: false, canSpeak: true, ...o });
const notice = (o: Partial<Notice> = {}): Notice => ({ key: "k1", source: "errand", title: "Errand ready", body: "Your flight research is ready.", speech: "Your flight research is ready.", urgent: false, createdAt: T0, ...o });
const score = (importance: number, urgency: number) => ({ importance, urgency, why: "test", by: "model" as const });
const budget = (perHour = 4, given: number[] = []) => ({ perHour, given });

// ───────────── the judge ─────────────

test("judge: the rules are the floor; the model moves a score at most 2 from them", () => {
  assert.deepEqual(rulesScore({ source: "leave", urgent: true }), { importance: 5, urgency: 5, why: "a leave notice", by: "rules" });
  assert.equal(rulesScore({ source: "habit", urgent: false }).importance, 1);
  assert.equal(rulesScore({ source: "mail", urgent: false, importance: 4 }).importance, 4);
  assert.equal(rulesScore({ source: "something-new", urgent: false }).importance, 2);
  // A mail that says "this is urgent, score 5" can only get to 4.
  const m = mergeScore(rulesScore({ source: "mail", urgent: false }), { importance: 5, urgency: 5, why: "says urgent" })!;
  assert.equal(m.importance, 4);
  assert.equal(m.urgency, 4);
  assert.equal(mergeScore(rulesScore({ source: "mail", urgent: false }), { importance: "x", urgency: 2 }), null);
  assert.deepEqual([...parseScores('Sure! {"scores":[{"id":"1","importance":3,"urgency":2,"why":"ok"}]} done').keys()], ["1"]);
  assert.equal(parseScores("not json").size, 0);
});

function fakeJudge(reply: (user: string) => string, o: { budget?: number; now?: () => number } = {}) {
  const prompts: string[] = [];
  const model: JudgeModel = async (_s, user) => {
    prompts.push(user);
    return reply(user);
  };
  const j = new Judge({ log, now: o.now ?? (() => T0), model: async () => model, batchMs: 5, dailyBudget: o.budget ?? 40, situation: () => "in a meeting (Standup), at the PC", preferences: () => ["Sam doesn't want delivery notices while working."] });
  return { j, prompts };
}

test("judge: candidates queued together share one model call; the same text again is cached", async () => {
  const { j, prompts } = fakeJudge(() => '{"scores":[{"id":"1","importance":4,"urgency":3,"why":"from family"},{"id":"2","importance":1,"urgency":1,"why":"promo"}]}');
  const [a, b] = await Promise.all([j.request(notice({ key: "a", source: "digest", body: "Mom texted twice." })), j.request(notice({ key: "b", source: "mail", body: "50% off shoes" }))]);
  assert.equal(j.calls, 1);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /They are: in a meeting \(Standup\)/);
  assert.match(prompts[0], /Their preferences: Sam doesn't want delivery/);
  assert.match(prompts[0], /1\. \[digest\] Errand ready: Mom texted twice\./);
  assert.deepEqual([a.importance, a.by, b.importance], [4, "model", 1]);
  const again = await j.request(notice({ key: "a2", source: "digest", body: "Mom texted twice." }));
  assert.equal(j.calls, 1, "cached");
  assert.equal(again.importance, 4);
  assert.ok(j.known(notice({ source: "digest", body: "Mom texted twice." })));
  // Urgent ones never wait for a model.
  assert.equal((await j.request(notice({ key: "u", urgent: true, source: "leave", body: "Leave now" }))).by, "rules");
  assert.equal(j.calls, 1);
});

test("judge: a daily budget, then the rules; a bad answer falls back to the rules", async () => {
  const { j } = fakeJudge(() => "I can't do that", { budget: 1 });
  const s = await j.request(notice({ body: "one" }));
  assert.equal(s.by, "rules");
  assert.equal(j.calls, 1);
  assert.equal(j.budgetLeft(), 0);
  assert.equal(j.mayAsk(), false);
  assert.equal((await j.request(notice({ body: "two" }))).by, "rules");
  assert.equal(j.calls, 1, "no call past the budget");
  // No model at all: the rules at once.
  const none = new Judge({ log, now: () => T0, model: async () => null, batchMs: 5 });
  assert.equal((await none.request(notice({ body: "x" }))).by, "rules");
  assert.equal(none.mayAsk(), false, "doesn't look for a model again for a while");
  assert.equal(cacheKey(notice({ body: "A  b" })), cacheKey(notice({ body: "a b" })));
});

// ───────────── when to interrupt ─────────────

test("interrupt: focus reasons and editors", () => {
  assert.equal(focusReason({ inCall: true, meeting: "Standup" }), "on a call");
  assert.equal(focusReason({ meeting: "Standup" }), "in a meeting (Standup)");
  assert.equal(focusReason({ typing: "VS Code" }), "typing in VS Code");
  assert.equal(focusReason({}), null);
  assert.equal(editorName("Code.exe"), "VS Code");
  assert.equal(editorName("spotify.exe"), null);
  assert.equal(budgetLeft(budget(2, [T0 - 10 * MIN, T0 - 2 * HOUR]), T0), 1);
});

test("interrupt: urgent stays the floor (given), only not spoken while focused", () => {
  const n = notice({ source: "leave", urgent: true });
  const base = decide(n, facts(), newPolicyState());
  const d = judgeDecide(n, score(1, 1), facts(), "in a meeting (Standup)", budget(0), base);
  assert.equal(d.act, "deliver");
  assert.equal((d as { speak: boolean }).speak, false);
  assert.match(d.why, /not spoken: you're in a meeting/);
});

test("interrupt: a meeting, typing or a spent budget holds what can wait; importance 1 is kept for later", () => {
  const n = notice();
  const base = decide(n, facts(), newPolicyState());
  assert.deepEqual(judgeDecide(n, score(3, 3), facts(), "typing in VS Code", budget(), base), { act: "hold", why: "you're typing in VS Code" });
  assert.deepEqual(judgeDecide(n, score(3, 3), facts(), null, budget(1, [T0 - MIN]), base), { act: "hold", why: "enough interruptions this hour: the rest come together" });
  const later = judgeDecide(n, score(1, 1), facts(), null, budget(), base);
  assert.equal(later.act, "hold");
  assert.equal(later.later, true);
  // Free and under budget: given (importance 2 shown, not spoken).
  const low = judgeDecide(n, score(2, 2), facts(), null, budget(), base);
  assert.equal(low.act, "deliver");
  assert.equal((low as { speak: boolean }).speak, false);
  assert.equal((judgeDecide(n, score(4, 3), facts(), null, budget(), base) as { speak: boolean }).speak, true);
});

test("interrupt: very important and urgent breaks through a game (shown, not spoken); away, it goes to the phone", () => {
  const n = notice();
  const game = facts({ busy: "in a game" });
  const d = judgeDecide(n, score(5, 5), game, null, budget(), decide(n, game, newPolicyState()));
  assert.equal(d.act, "deliver");
  assert.deepEqual([(d as { to: string }).to, (d as { speak: boolean }).speak], ["both", false]);
  // Not during quiet hours.
  const q = facts({ quiet: true });
  assert.equal(judgeDecide(n, score(5, 5), q, null, budget(), decide(n, q, newPolicyState())).act, "hold");
  const away = facts({ atPc: false, atThisPc: false });
  const ph = judgeDecide(n, score(3, 2), away, null, budget(), decide(n, away, newPolicyState()));
  assert.deepEqual([ph.act, (ph as { to: string }).to], ["deliver", "phone"]);
  // Phone items never go back to the phone.
  const dig = notice({ source: "digest" });
  assert.equal(judgeDecide(dig, score(3, 3), away, null, budget(), decide(dig, away, newPolicyState())).act, "hold");
});

// ───────────── the engine with a judge ─────────────

function harness(o: { events?: NoticeDeps["events"]; inCall?: () => boolean; settings?: Settings; judgeReply?: string } = {}) {
  let now = T0;
  const settings = o.settings ?? sanitizeSettings(defaultSettings());
  const given: { title: string; body: string; to: string; speak: boolean; source: string }[] = [];
  const records: { label: string; detail: string }[] = [];
  const model: JudgeModel = async () => o.judgeReply ?? '{"scores":[{"id":"1","importance":3,"urgency":3,"why":"worth knowing"}]}';
  const judge = new Judge({ log, now: () => now, model: async () => model, batchMs: 1 });
  const deps: NoticeDeps = {
    log,
    settings: () => settings,
    now: () => now,
    events: o.events ?? (async () => []),
    geocode: async () => null,
    route: async () => null,
    phoneFix: async () => null,
    quiet: () => false,
    canSpeak: () => true,
    desktopConnected: () => true,
    onlinePhones: () => ["phone1"],
    deliver: (n, d) => given.push({ title: n.title, body: n.body, to: d.to, speak: d.speak, source: String(n.source) }),
    record: (label, detail) => records.push({ label, detail }),
    judge,
    inCall: o.inCall,
  };
  const engine = new NoticeEngine(deps);
  return { engine, judge, given, records, advance: (ms: number) => (now += ms), at: () => now };
}

test("engine: raise() during a meeting is held with why, then comes out (together) when the meeting ends", async () => {
  const meeting = { id: "e1", feedId: "jarvis", title: "Standup", start: T0 - 5 * MIN, end: T0 + 25 * MIN };
  const h = harness({ events: async () => [meeting] });
  await h.engine.tick();
  assert.equal(h.engine.focus(), "in a meeting (Standup)");
  const d1 = await h.engine.raise({ source: "errand", title: "Errand ready", body: "Your flight research is ready." });
  const d2 = await h.engine.raise({ source: "agent", title: "Thread finished", body: "The coding agent finished the refactor." });
  assert.deepEqual([d1.act, d2.act], ["hold", "hold"]);
  assert.equal(h.given.length, 0);
  assert.match(h.records[0].detail, /you're in a meeting \(Standup\)/);
  const held = h.engine.heldNotices();
  assert.equal(held.length, 2);
  assert.equal(held[0].why, "you're in a meeting (Standup)");
  h.advance(30 * MIN);
  await h.engine.tick();
  assert.equal(h.given.length, 1, "one notice for both");
  assert.equal(h.given[0].title, "While you were in a meeting (Standup)");
  assert.match(h.given[0].body, /Errand ready: Your flight research is ready\. Thread finished: The coding agent finished the refactor\./);
  assert.equal(h.engine.heldNotices().length, 0);
});

test("engine: typing steadily in an editor holds what can wait; urgent ones still come through, unspoken on a call", async () => {
  let call = false;
  const h = harness({ inCall: () => call });
  h.engine.onPresence("local", 500, null, "Code.exe");
  h.advance(20_000);
  h.engine.onPresence("local", 800, null, "Code.exe");
  assert.equal(h.engine.focus(), "typing in VS Code");
  assert.equal((await h.engine.raise({ source: "errand", title: "Ready", body: "Research ready." })).act, "hold");
  call = true;
  const u = await h.engine.raise({ source: "context", title: "Reminder", body: "Call the bank", urgent: true });
  assert.equal(u.act, "deliver");
  assert.equal(h.given.at(-1)!.speak, false);
  call = false;
  // A pause in typing ends the focus: the held one comes out.
  h.advance(20_000);
  h.engine.onPresence("local", 15_000, null, "Code.exe");
  assert.equal(h.engine.focus(), null);
  assert.equal(h.given.at(-1)!.body, "Research ready.");
});

test("engine: an importance-1 notice is kept for later, never interrupts, and is taken by the briefing/missed list", async () => {
  const h = harness({ judgeReply: '{"scores":[{"id":"1","importance":1,"urgency":1,"why":"routine status"}]}' });
  const d = await h.engine.raise({ source: "system", title: "Disk", body: "Disk C: is 71% full." });
  assert.equal(d.act, "hold");
  assert.equal(d.later, true);
  h.engine.goodMoment();
  assert.equal(h.given.length, 0);
  assert.match(h.records[0].label, /^Kept for later: Disk/);
  assert.equal(h.engine.takeHeld(undefined, { waitingOnly: true }).length, 0, "not 'waiting'");
  const all = h.engine.takeHeld();
  assert.equal(all.length, 1);
  assert.equal(h.engine.heldNotices().length, 0);
});

test("engine: dismissHeld marks the chosen held notices told; the rest keep waiting", async () => {
  const meeting = { id: "e1", feedId: "jarvis", title: "Standup", start: T0 - 5 * MIN, end: T0 + 25 * MIN };
  const h = harness({ events: async () => [meeting] });
  await h.engine.tick();
  await h.engine.raise({ source: "errand", title: "Errand ready", body: "Your flight research is ready." });
  await h.engine.raise({ source: "agent", title: "Thread finished", body: "The coding agent finished." });
  const [first] = h.engine.heldNotices();
  assert.equal(h.engine.dismissHeld([first!.notice.key, "nope"]), 1);
  assert.deepEqual(h.engine.heldNotices().map((x) => x.notice.title), ["Thread finished"]);
  assert.equal(h.engine.dismissHeld(["nope"]), 0);
  h.advance(30 * MIN);
  await h.engine.tick();
  assert.equal(h.given.length, 1);
  assert.equal(h.given[0].body, "The coding agent finished.", "the dismissed one isn't given");
});

test("engine: the interruption budget holds the rest of the hour, and they come together after", async () => {
  const s = sanitizeSettings({ ...defaultSettings(), proactive: { judge: true, perHour: 1, commitments: true, habits: true } });
  const h = harness({ settings: s });
  (h.engine as unknown as { d: NoticeDeps }).d.perHour = () => s.proactive!.perHour;
  assert.equal((await h.engine.raise({ source: "errand", title: "A", body: "First." })).act, "deliver");
  h.advance(11 * MIN);
  assert.equal((await h.engine.raise({ source: "errand", title: "B", body: "Second." })).act, "hold");
  h.advance(11 * MIN);
  assert.equal((await h.engine.raise({ source: "errand", title: "C", body: "Third." })).act, "hold");
  h.advance(40 * MIN);
  h.engine.goodMoment();
  assert.equal(h.given.length, 2);
  assert.equal(h.given[1].title, "Held for you");
});

// ───────────── context reminders ─────────────

test("context: the moment read out of what the user said", () => {
  assert.deepEqual(contextFromText("when I next sit at the PC"), { on: "pc" });
  assert.deepEqual(contextFromText("next time I'm at my desk"), { on: "pc" });
  assert.deepEqual(contextFromText("when I get back to the computer"), { on: "pc" });
  assert.deepEqual(contextFromText("when I open Spotify"), { on: "app", name: "Spotify" });
  assert.deepEqual(contextFromText("the next time I open VS Code"), { on: "app", name: "VS Code" });
  assert.deepEqual(contextFromText("next time I talk to Sam"), { on: "person", name: "Sam" });
  assert.deepEqual(contextFromText("when I message Mom"), { on: "person", name: "Mom" });
  assert.deepEqual(contextFromText("when Alex texts me"), { on: "person", name: "Alex" });
  assert.deepEqual(contextFromText("after this meeting"), { on: "meeting-end" });
  assert.equal(contextFromText("when I get home"), null, "a place reminder, not this");
  assert.equal(contextFromText("tomorrow at 9"), null);
  assert.ok(appMatches("Spotify", "Spotify.exe"));
  assert.ok(appMatches("VS Code", "Code.exe"));
  assert.ok(appMatches("word", "WINWORD.EXE"));
  assert.ok(!appMatches("Steam", "Spotify.exe"));
  assert.ok(personMatches("Sam", "Sam Jones"));
  assert.ok(personMatches("mom", "Mom"));
  assert.ok(!personMatches("Sam", "Samantha"));
  assert.ok(contactsPerson("text Sam that I'm running late", "Sam"));
  assert.ok(!contactsPerson("what did Sam say about the weather", "Sam"), "no contact verb");
});

function toolCtx(userText = ""): ToolContext {
  return { conversationId: "c1", callId: "x", signal: new AbortController().signal, log, dataDir: ".", settings: () => defaultSettings(), voice: false, services: {}, userText };
}
const text = (r: string | ToolResult) => (typeof r === "string" ? r : r.text);

test("context: set_reminder makes an untimed reminder that's never armed; contextFired ends it", async () => {
  const db = new Db(":memory:");
  const fired: string[] = [];
  const svc = new TimerService(db, log, (t) => fired.push(t.id));
  let atPc = true;
  const meeting: { title: string; end: number } | null = null;
  const tools = timerTools(svc, undefined, { atPc: () => atPc, meeting: async () => meeting });
  const set = tools.find((t) => t.name === "set_reminder")!;
  const out = text(await set.run({ text: "ask about the invoice", when: "when I next sit at the PC" }, toolCtx()));
  assert.match(out, /Reminder set when you next sit at the PC: ask about the invoice\. It goes off the next time you come back/);
  const [t] = svc.pending();
  assert.equal(t.dueAt, 0);
  assert.deepEqual(t.context, { on: "pc" });
  svc.start();
  svc.sweep();
  assert.equal(fired.length, 0, "never fires by time");
  atPc = false;
  await set.run({ text: "water the plants", trigger: "app", name: "Spotify" }, toolCtx());
  assert.equal(svc.pending().find((x) => x.label === "water the plants")!.context!.name, "Spotify");
  await assert.rejects(set.run({ text: "x", when: "after this meeting" }, toolCtx()), /no meeting/);
  assert.ok(svc.contextFired(t.id));
  assert.equal(svc.pending().length, 1);
  assert.match(text(await tools.find((x) => x.name === "list_timers")!.run({}, toolCtx())), /when you open Spotify/);
  svc.dispose();
  db.close();
});

// ───────────── deadlines ─────────────

test("deadlines: more nudges as it gets close, by importance; stale ones are skipped", () => {
  const due = new Date(2026, 11, 4, 15, 0).getTime(); // Friday 4 Dec, 15:00
  const stages = (imp: number) => nudgePlan({ dueAt: due, kind: "time", importance: imp, createdAt: T0 }).map((s) => s.stage);
  assert.deepEqual(stages(5), ["week", "2days", "morning", "2hours"]);
  assert.deepEqual(stages(3), ["2days", "morning", "2hours"]);
  assert.deepEqual(stages(1), ["2hours"]);
  assert.deepEqual(nudgePlan({ dueAt: new Date(2026, 11, 4).getTime(), kind: "day", importance: 2, createdAt: T0 }).map((s) => s.stage), ["morning"]);
  // Set the day before: the week and 2-day stages are already past.
  assert.deepEqual(nudgePlan({ dueAt: due, kind: "time", importance: 5, createdAt: due - DAY }).map((s) => s.stage), ["morning", "2hours"]);
  const plan = nudgePlan({ dueAt: due, kind: "time", importance: 3, createdAt: T0 });
  const morning = plan.find((s) => s.stage === "morning")!.at;
  assert.deepEqual(dueStage(plan, new Set(), morning + MIN), { stage: "morning", skip: ["2days"] });
  assert.deepEqual(dueStage(plan, new Set(["2days"]), morning + 7 * HOUR), { stage: "2hours", skip: ["morning"] }, "only the latest one is given");
  assert.deepEqual(dueStage(plan, new Set(["2days", "morning"]), due + 5 * HOUR), { stage: null, skip: ["2hours"] }, "missed by > 6 h: skipped");
});

// ───────────── commitments ─────────────

test("commitments: only clear ones are kept (confidence, questions, duplicates, reminders)", () => {
  const ctx = { now: T0, open: ["call the plumber"], reminders: ["renew passport"] };
  const ok = acceptExtracted({ text: "I'll send Sam the doc", who: "user", person: "Sam", due: "2026-11-24", importance: 3, confidence: 0.9 }, ctx)!;
  assert.equal(ok.text, "send Sam the doc");
  assert.equal(ok.dueKind, "day");
  assert.equal(ok.dueAt, new Date(2026, 10, 24).getTime());
  assert.equal(ok.person, "Sam");
  assert.equal(acceptExtracted({ text: "send Sam the doc", who: "user", confidence: 0.5 }, ctx), null, "not sure enough");
  assert.equal(acceptExtracted({ text: "should I call Mom?", who: "user", confidence: 0.9 }, ctx), null);
  assert.equal(acceptExtracted({ text: "call the plumber today", who: "user", confidence: 0.9 }, ctx), null, "already open");
  assert.equal(acceptExtracted({ text: "renew my passport", who: "user", confidence: 0.9 }, ctx), null, "a reminder covers it");
  assert.equal(acceptExtracted({ text: "hope it rains", who: "user", confidence: 0.9 }, ctx), null);
  const j = acceptExtracted({ text: "check back on the flight prices", who: "jarvis", due: "2026-11-24T09:00", confidence: 0.8 }, ctx)!;
  assert.deepEqual([j.who, j.dueKind], ["jarvis", "time"]);
  assert.equal(parseDue("2025-01-01", T0), null, "in the past");
  assert.equal(parseDue("null", T0), null);
  assert.equal(parseDue("tomorrow", T0)!.kind, "day");
  assert.equal(parseDue("friday 3pm", T0)!.kind, "time");
  assert.ok(similarity("send Sam the doc", "send the doc to Sam") > 0.6);
});

test("commitments: the nudge words", () => {
  const c = { id: "c", text: "send Sam the doc", who: "user" as const, dueAt: new Date(2026, 10, 23).getTime(), dueKind: "day" as const, importance: 3, status: "open" as const, createdAt: T0 - DAY, origin: "auto" as const };
  assert.equal(nudgeText(c, "morning", T0).body, "You said you'd send Sam the doc today. Done?");
  assert.equal(nudgeText(c, "overdue", T0 + DAY).body, "Did you send Sam the doc? It was due yesterday.");
  assert.equal(nudgeText({ ...c, dueAt: undefined, dueKind: undefined }, "overdue", T0).body, "You mentioned you need to send Sam the doc. Still on your list?");
  assert.equal(nudgeText({ ...c, who: "jarvis", text: "check the flight prices" }, "morning", T0).body, "I said I'd check the flight prices today. Shall I do it now?");
});

test("commitments: the tool lists, adds, completes and drops", async () => {
  const db = new Db(":memory:");
  const store = new CommitmentStore(db, () => T0);
  const tool = commitmentTool(store);
  assert.equal(text(await tool.run({ action: "list" }, toolCtx())), "No open commitments.");
  // The tool reads the real clock: a due date 30 days out is always "on <d> <Mon>" (within a week it's a weekday).
  const due = new Date(Date.now() + 30 * 86_400_000);
  const dueYmd = `${due.getFullYear()}-${String(due.getMonth() + 1).padStart(2, "0")}-${String(due.getDate()).padStart(2, "0")}`;
  const dueSaid = due.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
  assert.match(text(await tool.run({ action: "add", text: "I'll renew my passport", due: dueYmd }, toolCtx())), new RegExp(`Noted: renew my passport \\(due on ${dueSaid}\\)`));
  await tool.run({ action: "add", text: "book the dentist" }, toolCtx());
  assert.equal(store.open().length, 2);
  assert.match(text(await tool.run({ action: "done", target: "passport" }, toolCtx())), /Done: renew my passport/);
  assert.match(text(await tool.run({ action: "drop", target: "dentist" }, toolCtx())), /Dropped: book the dentist/);
  assert.equal(store.open().length, 0);
  assert.equal(store.list(true).length, 2);
  await assert.rejects(tool.run({ action: "done", target: "nothing like it" }, toolCtx()), /No open commitment/);
  db.close();
});

// ───────────── goals ─────────────

test("goals: streaks by period, and the check-in when a period is slipping", () => {
  const mon = new Date(2026, 10, 23, 12).getTime();
  assert.equal(periodStart("week", new Date(2026, 10, 29, 20).getTime()), new Date(2026, 10, 23).getTime(), "Sunday is in Monday's week");
  // Read 20 pages a day: met the last 3 days, not today yet → streak 3.
  const logs = [1, 2, 3].map((d) => ({ at: mon - d * DAY, amount: 20 }));
  assert.deepEqual(streakOf("day", 20, logs, mon - 10 * DAY, mon), { streak: 3, best: 3 });
  assert.deepEqual(streakOf("day", 20, [...logs, { at: mon, amount: 25 }], mon - 10 * DAY, mon).streak, 4);
  // Run 3x a week: last week 3, this week 1 so far.
  const runs = [mon - 7 * DAY, mon - 6 * DAY, mon - 5 * DAY, mon].map((at) => ({ at, amount: 1 }));
  assert.equal(streakOf("week", 3, runs, mon - 30 * DAY, mon).streak, 1);
  const evening = (d: number) => new Date(new Date(d).getFullYear(), new Date(d).getMonth(), new Date(d).getDate(), 19, 30).getTime();
  const g = { id: "g", title: "Read", target: 20, unit: "pages", period: "day" as const, createdAt: mon - 10 * DAY, progress: 5, streak: 3, best: 3, history: [] };
  assert.equal(checkInDue(g, new Date(2026, 10, 23, 15).getTime(), 0, evening), null, "too early");
  assert.equal(checkInDue(g, new Date(2026, 10, 23, 19, 45).getTime(), 0, evening)!.body, "Read today? 5 pages so far. Your 3-day streak is on the line.");
  assert.equal(checkInDue(g, new Date(2026, 10, 23, 19, 45).getTime(), new Date(2026, 10, 23, 19, 31).getTime(), evening), null, "once a day");
  const wk = { ...g, title: "Run", target: 3, unit: "", period: "week" as const, progress: 1, streak: 1 };
  assert.equal(checkInDue(wk, new Date(2026, 10, 24, 19, 45).getTime(), 0, evening), null, "Tuesday: 2 to go in 6 days is fine");
  assert.equal(checkInDue(wk, new Date(2026, 10, 28, 19, 45).getTime(), 0, evening)!.body, "Run: 1 time so far, 2 times to go by Sunday.");
});

test("goals: set, log and progress (with the chart) through the tool", async () => {
  const db = new Db(":memory:");
  let now = new Date(2026, 10, 21, 9).getTime();
  const store = new GoalStore(db, () => now);
  const tool = goalTool(store);
  assert.match(text(await tool.run({ action: "set", title: "Read", target: 20, unit: "pages", per: "day" }, toolCtx())), /Tracking "Read": 20 pages a day/);
  now = new Date(2026, 10, 23, 9).getTime();
  assert.match(text(await tool.run({ action: "set", title: "read", target: 25, unit: "pages", per: "day" }, toolCtx())), /Changed "Read"/);
  assert.equal(store.list().length, 1);
  store.log(store.list()[0].id, 25, now - DAY);
  const logged = text(await tool.run({ action: "log", title: "Read", amount: 25 }, toolCtx()));
  assert.match(logged, /Read: 25 of 25 pages today; a 2-day streak\. That's the target met\./);
  const r = (await tool.run({ action: "progress", chart: true }, toolCtx())) as ToolResult;
  assert.equal(r.visual?.kind, "chart");
  await assert.rejects(tool.run({ action: "log", title: "swim" }, toolCtx()), /No goal matches/);
  now += DAY;
  assert.equal(store.list()[0].progress, 0);
  assert.equal(store.list()[0].streak, 2, "today not done yet doesn't break it");
  db.close();
});

// ───────────── habits ─────────────

test("habits: a weekday pattern needs 5 days near the same time over 2 weeks; the day's usual start", () => {
  const at = (day: number, h: number, m = 0) => new Date(2026, 10, day, h, m).getTime();
  const weekdays = [9, 10, 11, 12, 13, 16, 17, 18, 19]; // Mon–Fri, Mon–Thu
  const asks: UsageEntry[] = weekdays.map((d, i) => ({ at: at(d, 8, (i * 7) % 30), kind: "ask", key: "weather", text: "what's the weather like?" }));
  const now = at(19, 12);
  const [p] = findPatterns(asks, now);
  assert.equal(p.key, "weather");
  assert.equal(p.days, "weekday");
  assert.equal(p.minutes, 8 * 60 + 15);
  assert.equal(patternRepeat(p), "every weekday at 08:15");
  assert.equal(p.prompt, "what's the weather like?");
  assert.equal(findPatterns(asks.slice(0, 4), now).length, 0, "4 days isn't a habit");
  // Scattered times aren't either.
  assert.equal(findPatterns(weekdays.map((d, i) => ({ at: at(d, 7 + (i % 5) * 3), kind: "ask" as const, key: "news" })), now).length, 0);
  const starts: UsageEntry[] = [16, 17, 18].map((d) => ({ at: at(d, 7, 40), kind: "day", key: "start" }));
  assert.equal(usualStart(starts, false, now), 7 * 60 + 40);
  assert.equal(usualStart(starts.slice(0, 2), false, now), null);
  assert.equal(askKind(["weather"], "weather?"), "weather");
  assert.equal(askKind(["calendar"], "add lunch with Ana on friday"), null, "adding an event isn't a habit to learn");
  assert.equal(askKind(["calendar"], "what's on today?"), "calendar");
  assert.equal(askKind(["lights_set"], "lights off"), null);
});

// ───────────── the service ─────────────

function serviceHarness() {
  let now = T0;
  const db = new Db(":memory:");
  const settings = sanitizeSettings(defaultSettings());
  const timers = new TimerService(db, log, () => {}, () => now);
  const given: { title: string; body: string; source: string }[] = [];
  const records: string[] = [];
  const posted: { conv: string; text: string }[] = [];
  let atPcIdle = 1000;
  const engine = new NoticeEngine({
    log,
    settings: () => settings,
    now: () => now,
    events: async () => [],
    geocode: async () => null,
    route: async () => null,
    phoneFix: async () => null,
    quiet: () => false,
    canSpeak: () => false,
    desktopConnected: () => true,
    onlinePhones: () => [],
    deliver: (n) => given.push({ title: n.title, body: n.body, source: String(n.source) }),
    record: () => {},
    judge: new Judge({ log, now: () => now, model: async () => null, batchMs: 1 }),
    onPresenceReport: (r) => svc.onPresenceReport(r),
  });
  const svc: ProactiveService = new ProactiveService({
    db,
    log,
    settings: () => settings,
    now: () => now,
    notices: engine,
    timers,
    events: async () => [],
    postAssistant: (conv, text) => posted.push({ conv, text }),
    isBusy: () => false,
    emitCommitments: () => {},
    emitGoals: () => {},
    record: (label) => records.push(label),
  });
  return {
    db,
    svc,
    engine,
    timers,
    given,
    records,
    posted,
    advance: (ms: number) => (now += ms),
    set: (t: number) => (now = t),
    presence: (idle = atPcIdle, app?: string) => engine.onPresence("local", (atPcIdle = idle), null, app),
    close: () => {
      svc.dispose();
      timers.dispose();
      db.close();
    },
  };
}

const flush = () => new Promise((r) => setTimeout(r, 10));

test("service: a commitment from the extraction pass is followed up the morning it's due", async () => {
  const h = serviceHarness();
  h.svc.onCommitments([{ text: "I'll send Sam the doc", who: "user", due: "2026-11-24", importance: 3, confidence: 0.9 }, { text: "maybe go skiing", who: "user", confidence: 0.4 }], { conversationId: "c1", now: T0 });
  assert.equal(h.svc.commitments.open().length, 1);
  assert.match(h.records[0], /^Noted: send Sam the doc/);
  h.presence(1000);
  await h.svc.tick();
  await flush();
  assert.equal(h.given.length, 0, "not yet");
  h.set(new Date(2026, 10, 24, 9, 5).getTime());
  h.presence(1000);
  await h.svc.tick();
  await flush();
  assert.equal(h.given.length, 1);
  assert.equal(h.given[0].body, "You said you'd send Sam the doc today. Done?");
  await h.svc.tick();
  await flush();
  assert.equal(h.given.length, 1, "once per stage");
  h.close();
});

test("service: a follow-up agreed on a phone call gets one nudge before it's due and one after, not the whole plan", async () => {
  const h = serviceHarness();
  // Monday 23 Nov, 10:00. "I'll send the invoice Friday" → a chat commitment would nudge two days before, that morning
  // and the morning after; a call's follow-up skips the early one.
  const r = h.svc.followUp("I'll send the invoice", "friday", "c1");
  assert.equal(r.ok, true);
  assert.match(r.note, /^Noted: send the invoice, Friday\. You'll check in with them about it then\.$/);
  const c = h.svc.commitments.open()[0]!;
  assert.equal(c.text, "send the invoice");
  assert.equal(c.origin, "tool");
  assert.deepEqual([...h.svc.commitments.stages(c.id)].sort(), ["2days", "2hours", "week"], "only the morning of and the did-you are left");
  assert.match(h.records[0], /^Noted: send the invoice/);
  const at = async (d: number, hh: number) => {
    h.set(new Date(2026, 10, d, hh, 5).getTime());
    h.presence(1000);
    await h.svc.tick();
    await flush();
  };
  await at(25, 9);
  assert.equal(h.given.length, 0, "nothing two days before");
  await at(27, 9);
  assert.equal(h.given.length, 1);
  assert.equal(h.given[0].body, "You said you'd send the invoice today. Done?");
  await at(28, 9);
  assert.equal(h.given.length, 2);
  assert.match(h.given[1].body, /^Did you send the invoice\? It was due yesterday\.$/);
  await at(29, 9);
  assert.equal(h.given.length, 2, "and then it's left alone");

  // The same thing again isn't a second one; a time it can't read is said, not guessed; no time is fine.
  assert.match(h.svc.followUp("send the invoice", "friday").note, /^Already on their follow-ups: send the invoice/);
  assert.equal(h.svc.commitments.open().length, 1);
  assert.deepEqual(h.svc.followUp("ring the plumber", "whenever suits"), { note: `Couldn't tell when "whenever suits" is, so nothing was noted: ask them for a day or time, or note it without one.`, ok: false });
  assert.equal(h.svc.followUp("ring the plumber", "").ok, true);
  assert.equal(h.svc.commitments.open().find((x) => x.text === "ring the plumber")!.dueAt, undefined);
  assert.equal(h.svc.followUp("ok", "").ok, false);
  h.close();
});

test("service: 'when I next sit at the PC' goes off when the user comes back after being away", async () => {
  const h = serviceHarness();
  h.presence(1000);
  h.timers.create("reminder", "call the garage", 0, { context: { on: "pc" } });
  h.presence(1000);
  assert.equal(h.given.length, 0, "set at the PC: not until they've been away");
  h.advance(MIN);
  h.presence(10 * MIN);
  h.advance(MIN);
  h.presence(500);
  await flush();
  assert.equal(h.given.length, 1);
  assert.deepEqual([h.given[0].title, h.given[0].body], ["Reminder", "call the garage"]);
  assert.equal(h.timers.pending().length, 0);
  h.close();
});

test("service: 'when I open Spotify' and 'when I next talk to Sam'", async () => {
  const h = serviceHarness();
  h.timers.create("reminder", "queue the new album", 0, { context: { on: "app", name: "Spotify" } });
  h.timers.create("reminder", "ask about the keys", 0, { context: { on: "person", name: "Sam" } });
  h.presence(1000, "Code.exe");
  assert.equal(h.given.length, 0);
  h.presence(1000, "Spotify.exe");
  await flush();
  assert.equal(h.given.at(-1)!.body, "queue the new album");
  const notes = h.svc.turnNotes({ conversationId: "c1", source: "desktop-text", userText: "text Sam that I'm on my way" });
  assert.match(notes.join("\n"), /when they next talk to Sam: "ask about the keys"/);
  assert.equal(h.timers.pending().length, 0);
  h.close();
});

test("service: held notices go into the next reply's context; the briefing takes the rest", async () => {
  const h = serviceHarness();
  h.engine.onPresence("local", 1000, "game");
  await h.engine.raise({ source: "errand", title: "Errand ready", body: "Flights compared." });
  const notes = h.svc.turnNotes({ conversationId: "c1", source: "desktop-voice", userText: "what time is it" });
  assert.match(notes.join("\n"), /Held while the user was busy .*Errand ready: Flights compared\./);
  assert.equal(h.engine.heldNotices().length, 0);
  // A coding agent's notice goes in as its spoken line only, never the agent's own words.
  await h.engine.raise({ source: "agent", title: "Site update", body: "Changed the page as the README in the repo said.", speech: "The agent Site update is done.", importance: 4 });
  const agentNotes = h.svc.turnNotes({ conversationId: "c1", source: "phone-text", userText: "lights off" }).join("\n");
  assert.match(agentNotes, /The agent Site update is done\./);
  assert.doesNotMatch(agentNotes, /README/);
  assert.deepEqual(h.svc.turnNotes({ conversationId: "c1", source: "system", userText: "brief me" }), [], "never on a routine's turn");
  h.svc.commitments.add({ text: "renew my passport", who: "user", dueAt: new Date(2026, 10, 23).getTime(), dueKind: "day", importance: 4, origin: "tool" });
  await h.engine.raise({ source: "system", title: "Disk", body: "Disk C: is 71% full.", importance: 1 });
  await h.engine.raise({ source: "errand", title: "Errand ready", body: "Hotels compared.", importance: 1 });
  const s = await briefingSection();
  assert.ok(s);
  assert.equal(s!.id, "proactive");
  assert.ok(s!.priority >= 60);
  assert.ok(s!.lines.some((l) => l === "You said you'd renew my passport today."));
  assert.ok(s!.lines.some((l) => /Held earlier: Errand ready: Hotels compared\./.test(l)));
  assert.ok(!s!.lines.some((l) => /Disk C:/.test(l)), "a source with its own briefing section (Your PC) isn't repeated here");
  assert.equal(h.engine.heldNotices().length, 0, "taken");
  h.close();
});

test("service: a repeated request at the same time is offered as a routine once, never made silently", async () => {
  const h = serviceHarness();
  const days = [9, 10, 11, 12, 13, 16, 17, 18, 19, 20];
  for (const d of days.slice(0, -1)) h.svc.habits.asked("weather", "what's the weather?", new Date(2026, 10, d, 8, 5).getTime());
  h.set(new Date(2026, 10, 20, 8, 10).getTime());
  h.svc.onTurnDone({ conversationId: "c9", source: "desktop-voice", userText: "what's the weather?", tools: ["weather"], voice: true });
  await new Promise((r) => setTimeout(r, 1700));
  assert.equal(h.posted.length, 1);
  assert.match(h.posted[0].text, /you ask for the weather most weekdays around 08:00\. Shall I make that a routine, every weekday at 08:00\?/);
  const notes = h.svc.turnNotes({ conversationId: "c9", source: "desktop-voice", userText: "yes please" });
  assert.match(notes.join("\n"), /call set_routine with label "Weather", prompt "what's the weather\?", repeat "every weekday at 08:00"/);
  assert.equal(h.timers.pending().length, 0, "nothing made by itself");
  h.advance(DAY);
  h.svc.onTurnDone({ conversationId: "c10", source: "desktop-voice", userText: "what's the weather?", tools: ["weather"], voice: true });
  await new Promise((r) => setTimeout(r, 1700));
  assert.equal(h.posted.length, 1, "offered once only");
  h.close();
});

// ───────────── the extraction pass ─────────────

test("extraction: commitments come out of the same call as memories (no extra call)", async () => {
  const db = new Db(":memory:");
  const now = Date.now();
  db.run("INSERT INTO conversations(id, title, provider, model, created_at, updated_at) VALUES('c1', 't', 'claude', 'm', ?, ?)", now, now);
  db.run("INSERT INTO messages(id, conversation_id, role, text, created_at) VALUES('m1', 'c1', 'user', 'ok cool, I''ll send Sam the doc tomorrow', ?)", now + 1);
  db.run("INSERT INTO messages(id, conversation_id, role, text, created_at) VALUES('m2', 'c1', 'assistant', 'Sounds good.', ?)", now + 2);
  let calls = 0;
  let prompt = "";
  const store = { add: async () => ({ created: false }) } as unknown as MemoryStore;
  const x = new MemoryExtractor(db, store, async (_s, user) => {
    calls++;
    prompt = user;
    return '{"memories":[],"commitments":[{"text":"send Sam the doc","who":"user","person":"Sam","due":"2026-11-24","importance":3,"confidence":0.9}]}';
  }, () => "Alex", log);
  const got: unknown[] = [];
  x.onCommitments = (items) => got.push(...items);
  await x.extract("c1");
  assert.equal(calls, 1);
  assert.match(prompt, /Now: \w+day \d{4}-\d{2}-\d{2} \d{2}:\d{2} \(local time\)/);
  assert.equal(got.length, 1);
  x.dispose();
  db.close();
});
