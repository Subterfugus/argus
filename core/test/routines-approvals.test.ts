/**
 * Routines and approvals (2026-11-24): an unanswered card is "no answer", not "declined"; tools approved up front
 * when a routine is made skip the card until the run reads outside text; set_routine's `approve` shows on its card
 * and is saved with the routine; a routine reuses its own chat.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfirmManager } from "../src/autonomy.ts";
import { ChatEngine, type ChatDeps } from "../src/chat.ts";
import { Db } from "../src/db.ts";
import { approvable, RoutineStore, withRoutineApprovals } from "../src/routines.ts";
import { defaultSettings } from "../src/settings.ts";
import { NO_ANSWER, ToolRegistry, ToolRunner, type TurnToolState } from "../src/tools/runner.ts";
import { defineTool, type ToolDef } from "../src/tools/types.ts";
import { createLogger } from "../src/util/log.ts";

const log = createLogger("test");

function turn(over: Partial<TurnToolState> = {}): TurnToolState {
  return { conversationId: "cv_1", messageId: "m_1", tier: "standard", voice: false, signal: new AbortController().signal, calls: [], emit: () => {}, confirm: async () => true, ...over };
}

const tools: ToolDef[] = [
  defineTool({ name: "write_note", description: "", parameters: { type: "object", properties: {} }, risk: "risky", label: () => "x", run: async () => "written" }),
  defineTool({ name: "send_it", description: "", parameters: { type: "object", properties: {} }, risk: "risky", label: () => "x", alwaysConfirm: true, run: async () => "sent" }),
  defineTool({ name: "read_web", description: "", parameters: { type: "object", properties: {} }, risk: "safe", label: () => "x", untrusted: "a web page", run: async () => "page text" }),
  defineTool({ name: "clock", description: "", parameters: { type: "object", properties: {} }, risk: "safe", label: () => "x", run: async () => "noon" }),
] as ToolDef[];

function runner() {
  const reg = new ToolRegistry(() => [], async () => ({ ok: true, result: "" }));
  reg.register(tools);
  return {
    reg,
    run: new ToolRunner({ registry: reg, log, dataDir: ".", settings: () => ({ ...defaultSettings(), autonomy: "confirm-risky" }), isGranted: () => false, services: null }),
  };
}

test("ConfirmManager: a card nobody answers ends as 'timeout'; a no is 'declined'; a stop is 'cancelled'", async () => {
  const db = new Db(":memory:");
  const cm = new ConfirmManager(db, { request: () => {}, resolved: () => {} });
  const base = { conversationId: "c", toolName: "write_note", title: "t", detail: "d", risk: "risky" as const };
  const a = cm.request(base, { ttlMs: 20 });
  assert.equal(await a.outcome, "timeout");
  assert.equal(await a.promise, false);
  const b = cm.request(base);
  cm.respond(b.confirmId, false, false, "desktop");
  assert.equal(await b.outcome, "declined");
  const ac = new AbortController();
  const c = cm.request(base, { signal: ac.signal });
  ac.abort();
  assert.equal(await c.outcome, "cancelled");
  const d = cm.request(base);
  cm.respond(d.confirmId, true, false, "desktop");
  assert.equal(await d.outcome, "approved");
  assert.equal(await d.promise, true);
  db.close();
});

test("ConfirmManager: remembered grants can be listed and revoked", () => {
  const db = new Db(":memory:");
  const cm = new ConfirmManager(db, { request: () => {}, resolved: () => {} });
  cm.grant("write_note");
  cm.grant("lights_set");
  assert.deepEqual(cm.grants().map((g) => g.name).sort(), ["lights_set", "write_note"]);
  assert.equal(cm.revoke("write_note"), true);
  assert.equal(cm.revoke("write_note"), false);
  assert.equal(cm.isGranted("write_note"), false);
  db.close();
});

test("runner: an unanswered card tells the model 'no answer', not 'declined'", async () => {
  const { run } = runner();
  const r = await run.exec(turn({ confirm: async () => "timeout" }), "write_note", {});
  assert.equal(r.ok, false);
  assert.match(r.result.text, /No answer/);
  assert.ok(!/declined/i.test(r.result.text));
  assert.ok(NO_ANSWER.includes("didn't run"));
  const no = await run.exec(turn({ confirm: async () => false }), "write_note", {});
  assert.match(no.result.text, /declined/);
});

test("runner: tools approved up front skip the card until the turn reads outside text; alwaysConfirm still asks", async () => {
  const { run } = runner();
  let asked: string[] = [];
  const t = turn({ preApproved: { tools: new Set(["write_note", "send_it"]) }, confirm: async (req) => (asked.push(req.toolName), false) });
  const first = await run.exec(t, "write_note", {});
  assert.equal(first.ok, true);
  assert.deepEqual(asked, []);
  const sent = await run.exec(t, "send_it", {});
  assert.equal(sent.ok, false);
  assert.deepEqual(asked, ["send_it"], "always-confirm tools aren't skipped");
  asked = [];
  await run.exec(t, "clock", {});
  assert.equal(t.readOutside, undefined);
  await run.exec(t, "read_web", {});
  assert.equal(t.readOutside, "a web page");
  const after = await run.exec(t, "write_note", {});
  assert.equal(after.ok, false);
  assert.deepEqual(asked, ["write_note"], "after outside text it asks again");
  // Not approved: asks as before.
  asked = [];
  await run.exec(turn({ confirm: async (req) => (asked.push(req.toolName), true) }), "write_note", {});
  assert.deepEqual(asked, ["write_note"]);
});

test("approvable: known, not safe, not always-confirm, not set_routine; at most 8", () => {
  const known = (n: string) => tools.find((t) => t.name === n) ?? (n === "set_routine" ? tools[0] : undefined);
  const r = approvable(["write_note", "write_note", "send_it", "clock", "nope", "set_routine", 3], known);
  assert.deepEqual(r.ok, ["write_note"]);
  assert.deepEqual(r.refused.sort(), ["nope", "send_it", "set_routine"]);
  assert.deepEqual(approvable("write_note", known), { ok: [], refused: [] });
});

test("set_routine with approve: the card names the tools, the list is saved with the new routine", async () => {
  const db = new Db(":memory:");
  const store = new RoutineStore(db);
  const base = defineTool({
    name: "set_routine",
    description: "Schedule a routine.",
    parameters: { type: "object", properties: { label: { type: "string" }, prompt: { type: "string" }, when: { type: "string" } }, required: ["prompt"] },
    risk: "risky",
    label: () => "x",
    run: async () => ({ text: "Routine scheduled.", undo: { kind: "timer", id: "tm_1" } }),
  }) as ToolDef;
  const known = (n: string) => tools.find((t) => t.name === n);
  const def = withRoutineApprovals(base, { known, store });
  assert.ok((def.parameters.properties as Record<string, unknown>).approve);
  const args = { label: "Morning notes", prompt: "Write today's note", when: "every day at 8am", approve: ["write_note", "send_it"] };
  const chk = await def.check!(args, {} as never);
  assert.match(String((chk as { ask?: string }).ask), /Write note/i);
  assert.equal(await def.check!({ prompt: "x" }, {} as never), undefined, "no approve: unchanged");
  const card = await def.prepare!(args, {} as never);
  assert.match(card!.title!, /Morning notes/);
  assert.match(card!.detail!, /Runs without asking: Write note/i);
  assert.ok(!/Send it/i.test(card!.detail!.split("Runs without asking")[1].split(".")[0]));
  const out = await def.run(args, {} as never);
  assert.match(typeof out === "string" ? out : out.text, /without asking/);
  assert.match(typeof out === "string" ? out : out.text, /Not approved up front.*send_it/);
  assert.deepEqual(store.approved("tm_1"), ["write_note"]);
  store.setChat("tm_1", "cv_9");
  assert.equal(store.chat("tm_1"), "cv_9");
  store.prune(() => false);
  assert.deepEqual(store.approved("tm_1"), []);
  assert.equal(store.chat("tm_1"), undefined);
  db.close();
});

function stub<T = never>(o: object): T {
  return new Proxy(o, { get: (t, k) => (k in t ? (t as Record<PropertyKey, unknown>)[k] : () => undefined) }) as T;
}

test("routineChat: a routine's chat is reused until it is full, busy or gone", () => {
  const db = new Db(":memory:");
  const closed: string[] = [];
  const chat = new ChatEngine(
    stub<ChatDeps>({
      db,
      log: stub({}),
      hub: stub({}),
      settings: stub({ get: () => ({ provider: "local", autonomy: "confirm-risky", voice: { speakReplies: false } }) as never }),
      providers: { local: stub({ id: "local", closeSession: (id: string) => closed.push(id) }) } as never,
      defaultModel: () => "jarvis",
      voice: () => null,
    }),
  );
  const id = chat.newConversation("local", "jarvis", "Morning notes");
  assert.equal(chat.routineChat(id, 60), id);
  assert.deepEqual(closed, [id], "a fresh native session each run");
  assert.equal(chat.routineChat(undefined, 60), undefined);
  assert.equal(chat.routineChat("cv_missing", 60), undefined);
  for (let i = 0; i < 3; i++) db.run("INSERT INTO messages(id, conversation_id, role, text, created_at) VALUES(?, ?, 'user', 'x', ?)", `m${i}`, id, i);
  assert.equal(chat.routineChat(id, 3), undefined, "full: the next run starts a new chat");
  db.close();
});

test("promises: a dated Argus promise becomes a routine in its chat, with no 'Shall I do it now?' nudges; a duplicate isn't", async () => {
  const { NoticeEngine } = await import("../src/notices/engine.ts");
  const { ProactiveService, promiseTime } = await import("../src/proactive/service.ts");
  const { TimerService } = await import("../src/timers.ts");
  const { promisePrompt } = await import("../src/routines.ts");
  const { sanitizeSettings } = await import("../src/settings.ts");
  let now = new Date(2026, 10, 24, 15, 0).getTime();
  const db = new Db(":memory:");
  const settings = sanitizeSettings(defaultSettings());
  const timers = new TimerService(db, log, () => {}, () => now);
  const given: string[] = [];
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
    deliver: (n) => given.push(n.body),
    record: () => {},
  });
  const store = new RoutineStore(db);
  const scheduled: { text: string; at: number }[] = [];
  const svc = new ProactiveService({
    db,
    log,
    settings: () => settings,
    now: () => now,
    notices: engine,
    timers,
    events: async () => [],
    postAssistant: () => {},
    isBusy: () => false,
    emitCommitments: () => {},
    emitGoals: () => {},
    record: () => {},
    // As core does: a one-off routine with the promise's prompt, kept to that chat.
    schedulePromise: (c, at) => {
      const t = timers.create("routine", c.text, at, { prompt: promisePrompt(c.text), conversationId: c.conversationId });
      store.setChat(t.id, c.conversationId!);
      store.setPromise(t.id, c.id);
      scheduled.push({ text: c.text, at });
      return true;
    },
  });
  svc.onCommitments([{ text: "I'll check the build results tomorrow", who: "jarvis", due: "tomorrow", importance: 3, confidence: 0.9 }], { conversationId: "cv_7", now });
  assert.equal(scheduled.length, 1);
  assert.equal(new Date(scheduled[0].at).getHours(), 9, "a day without a time: 9:00 that day");
  const r = timers.pending().find((t) => t.kind === "routine")!;
  assert.match(r.prompt!, /Earlier in this chat you said you'd check the build results/);
  assert.equal(store.chat(r.id), "cv_7");
  assert.ok(store.promise(r.id));
  // The same promise again (the next extraction pass) is covered by the routine.
  svc.onCommitments([{ text: "I'll check the build results", who: "jarvis", due: "tomorrow", importance: 3, confidence: 0.9 }], { conversationId: "cv_7", now });
  assert.equal(scheduled.length, 1);
  // No nudges for it, even when it's overdue.
  now += 3 * 86400_000;
  await svc.tick();
  assert.ok(!given.some((b) => /Shall I do it now/.test(b)), given.join(" | "));
  // Undated, today without a time (9:00 has passed) or the user's own: no routine.
  const c = { id: "x", text: "t", who: "jarvis" as const, importance: 3, status: "open" as const, createdAt: 0, origin: "auto" as const, conversationId: "cv" };
  const base = new Date(2026, 10, 24, 15, 0).getTime();
  assert.equal(promiseTime({ ...c }, base), null);
  assert.equal(promiseTime({ ...c, dueAt: new Date(2026, 10, 24).getTime(), dueKind: "day" }, base), null);
  assert.equal(promiseTime({ ...c, dueAt: base + 3600_000, dueKind: "time" }, base), base + 3600_000);
  assert.equal(promiseTime({ ...c, dueAt: base + 3600_000, dueKind: "time", conversationId: undefined }, base), null);
  svc.dispose();
  timers.dispose();
  engine.dispose();
  db.close();
});
