import { test } from "node:test";
import assert from "node:assert/strict";
import { ChatEngine, HELD_KEEP_MS, QUEUE_RESUME_MS, RESENT_UNFINISHED, type ChatDeps } from "../src/chat.ts";
import { Db, SCHEMA_VERSION } from "../src/db.ts";
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "./tmp-dirs.ts";
import { BackupService } from "../src/backup.ts";
import { TimerService } from "../src/timers.ts";
import { RoutineStore } from "../src/routines.ts";
import { resolveTurnModel } from "../src/model-choice.ts";
import type { TurnInput, TurnOutput } from "../src/providers/types.ts";

function stub<T = never>(o: object): T {
  return new Proxy(o, { get: (t, k) => (k in t ? (t as Record<PropertyKey, unknown>)[k] : () => undefined) }) as T;
}

const flush = () => new Promise((r) => setTimeout(r, 0));
async function until(cond: () => boolean, what: string) {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(cond(), `timed out waiting for ${what}`);
}

const DEFAULTS: Record<string, string> = { claude: "claude-opus-5-5", codex: "gpt-6.2-sol", local: "jarvis" };

/**
 * A chat engine whose providers record each turn and keep it open until `finish()`; settings are a
 * mutable object (the default model can change between turns).
 */
function engine(db = new Db(":memory:")) {
  const settings = { provider: "claude" as string, model: "claude-opus-5-5", autonomy: "confirm-risky", voice: { speakReplies: false }, persona: { name: "Argus", preset: "butler", userName: "", honorific: "" } };
  const turns: { input: TurnInput; resolve: (o?: Partial<TurnOutput>) => void; reject: (err: Error) => void; delta: (s: string) => void }[] = [];
  const events: { ev: string; data: any }[] = [];
  const closed: string[] = [];
  const provider = (id: string) =>
    stub({
      id,
      closeSession: (cid: string) => closed.push(`${id}:${cid}`),
      runTurn: (input: TurnInput, h: { onDelta(d: string): void }) =>
        new Promise<TurnOutput>((res, rej) => {
          input.signal.addEventListener("abort", () => rej(new Error("aborted")));
          turns.push({
            input,
            reject: rej,
            delta: (s) => h.onDelta(s),
            resolve: (o = {}) => {
              const text = o.text ?? `reply to ${input.user.text}`;
              h.onDelta(text);
              res({ text, ...o });
            },
          });
        }),
    });
  const d = stub<ChatDeps>({
    db,
    log: stub({}),
    hub: stub({ emit: (ev: string, data: unknown) => events.push({ ev, data }), emitTo: (_c: unknown, ev: string, data: unknown) => events.push({ ev: `to:${ev}`, data }) }),
    settings: stub({ get: () => settings as never }),
    providers: { claude: provider("claude"), codex: provider("codex"), local: provider("local") } as never,
    defaultModel: (p: string) => (p === settings.provider && settings.model ? settings.model : DEFAULTS[p]),
    voice: () => null,
    devices: () => [],
    memory: stub({ pinned: () => [], search: async () => [] }),
    extractor: stub({}),
    registry: stub({ specs: () => [] }),
    fastComplete: async () => "Title",
  });
  return {
    db,
    settings,
    turns,
    events,
    closed,
    chat: new ChatEngine(d),
    /** Wait for the n-th turn (1-based) to reach the provider. */
    async turn(n: number) {
      await until(() => turns.length >= n, `turn ${n}`);
      return turns[n - 1];
    },
    queueEvents: () => events.filter((e) => e.ev === "chat.queue").map((e) => e.data.items.map((i: any) => i.text)),
    userTexts: (id: string) => db.all<{ text: string }>("SELECT text FROM messages WHERE conversation_id = ? AND role = 'user' ORDER BY created_at, rowid", id).map((r) => r.text),
  };
}

test("a lost ack survives startup, queued dispatch, completion and cancellation", async () => {
  const a = engine();
  const start = { text: "one", clientTurnId: "client_one" };
  const { conversationId } = a.chat.send(start, null);
  await a.turn(1);
  const waiting = { conversationId, text: "two", clientTurnId: "client_two" };
  const receipt = a.chat.send(waiting, null);
  a.chat.cancelClientTurn("cancelled_request");
  // A queue written by a previous version has no separate receipt.
  a.db.run("DELETE FROM chat_client_turns WHERE id = ?", waiting.clientTurnId);
  const b = engine(a.db);
  assert.deepEqual(b.chat.send(waiting, null), receipt);
  // Taken, then cut off by the restart before a reply: not run again; the error says to look at the chat.
  assert.throws(() => b.chat.send(start, null), (e: Error) => e.message === RESENT_UNFINISHED);
  // The phone app matches these words to treat the message as delivered (Outbox.isResentUnfinished).
  assert.match(RESENT_UNFINISHED, /already has this message/);
  assert.throws(() => b.chat.send({ text: "no", clientTurnId: "cancelled_request" }, null), /Cancelled/);
  b.chat.send({ conversationId, text: "three" }, null);
  b.chat.send({ conversationId, text: "four" }, null);
  assert.equal(b.turns.length, 0);
  assert.equal(b.db.all("SELECT id FROM chat_queue").length, 3);
  assert.deepEqual(b.chat.resumeQueued(), { resumed: 1, dropped: 0 });
  assert.deepEqual(b.chat.resumeQueued(), { resumed: 0, dropped: 0 });
  assert.deepEqual(b.chat.send(waiting, null), receipt);
  for (const [i, text] of ["two", "three", "four"].entries()) {
    const t = await b.turn(i + 1);
    assert.equal(t.input.user.text, text);
    t.resolve();
  }
  await b.chat.turnDone(conversationId);
  const c = engine(b.db);
  assert.deepEqual(await c.chat.submit(waiting, null), receipt);
  // A client asking again after the turn finished gets its reply replayed.
  c.chat.send(waiting, stub({}));
  assert.deepEqual(c.events.filter((e) => e.ev === "to:message.done").map((e) => e.data.id), [receipt.assistantMessageId]);
  assert.equal(c.turns.length, 0);
  assert.deepEqual(c.userTexts(conversationId), ["one", "two", "three", "four"]);
  c.db.close();
});

test("#4: a waiting request cancelled, dropped or refused while its ack was lost is never run by a resend", async () => {
  const a = engine();
  const { conversationId } = a.chat.send({ text: "one" }, null);
  await a.turn(1);
  const cancelled = { conversationId, text: "two", clientTurnId: "client_cancel" };
  const stale = { conversationId, text: "three", clientTurnId: "client_stale" };
  a.chat.send(cancelled, null);
  a.chat.send(stale, null);
  a.chat.cancelClientTurn(cancelled.clientTurnId); // the phone cancelled it; the ack of the send was lost
  // Restarted hours later: the stale one is dropped, and its request id says so instead of running it.
  const b = engine(a.db);
  assert.deepEqual(b.chat.resumeQueued(Date.now() + QUEUE_RESUME_MS + 60_000), { resumed: 0, dropped: 1 });
  assert.throws(() => b.chat.send(cancelled, null), /Cancelled/);
  assert.throws(() => b.chat.send(stale, null), /waited too long/);
  assert.equal(b.turns.length, 0);
  assert.deepEqual(b.userTexts(conversationId), ["one"]);
  a.db.close();
  // One whose dispatch fails before it is stored (no such provider): a resend hears why.
  const e = engine();
  const k = e.chat.send({ text: "one" }, null);
  const first = await e.turn(1);
  const bad = { conversationId: k.conversationId, text: "four", clientTurnId: "client_bad", provider: "nope" as never };
  e.chat.send(bad, null);
  first.resolve();
  await until(() => e.events.some((x) => x.ev === "notify"), "the waiting message's failure");
  assert.throws(() => e.chat.send(bad, null), /wasn't sent: Unknown provider/);
  assert.deepEqual(e.userTexts(k.conversationId), ["one"]);
  e.db.close();
});

test("#5: a message waiting at a restart keeps its place: sends during startup line up behind it, also across a second restart", async () => {
  // Core.start loads the saved queue before its listeners open.
  const src = fs.readFileSync(new URL("../src/core.ts", import.meta.url), "utf8");
  const start = src.indexOf("async start(): Promise<number>");
  const prep = src.indexOf("this.chat.prepareQueued()", start);
  assert.ok(start > 0 && prep > start && prep < src.indexOf("startLocalServer(", start) && prep < src.indexOf("this.startRemote()", start));

  const a = engine();
  const { conversationId } = a.chat.send({ text: "one" }, null);
  await a.turn(1);
  a.chat.send({ conversationId, text: "two" }, null);
  const saved = () => a.db.all<{ data: string }>("SELECT data FROM chat_queue ORDER BY seq").map((r) => JSON.parse(r.data).view.text);
  // Restart: two sends arrive before resumeQueued (its 3 s wait in Core.start).
  const b = engine(a.db);
  b.chat.prepareQueued();
  b.chat.send({ conversationId, text: "three" }, null);
  b.chat.send({ conversationId, text: "four" }, null);
  assert.deepEqual(saved(), ["two", "three", "four"]);
  assert.equal(b.turns.length, 0, "nothing is sent before resumeQueued");
  // Core stops again before they ran.
  b.chat.cancelAll(true);
  assert.deepEqual(saved(), ["two", "three", "four"]);
  const c = engine(a.db);
  assert.deepEqual(c.chat.resumeQueued(), { resumed: 3, dropped: 0 });
  for (const [i, text] of ["two", "three", "four"].entries()) {
    const t = await c.turn(i + 1);
    assert.equal(t.input.user.text, text);
    t.resolve();
  }
  await c.chat.turnDone(conversationId);
  assert.equal(c.turns.length, 3);
  assert.deepEqual(c.userTexts(conversationId), ["one", "two", "three", "four"]);
  assert.deepEqual(saved(), []);
  a.db.close();
});

test("a backup never replays completed chat or scheduled actions, even across another restart", async () => {
  const file = path.join(tempDir("jarvis-replay-"), "jarvis.db");
  const a = engine(new Db(file));
  const { conversationId } = a.chat.send({ text: "first" }, null);
  const first = await a.turn(1);
  const wait = a.chat.send({ conversationId, text: "order", clientTurnId: "saved_order" }, null);
  const skip = a.chat.send({ conversationId, text: "second order" }, null);
  const log = stub<ChatDeps["log"]>({});
  const now = Date.now();
  let clock = now - 120_000;
  const fired: string[] = [];
  const makeTimers = (db: Db) => new TimerService(db, log, (t) => fired.push(t.label), () => clock);
  const timers = makeTimers(a.db);
  timers.create("routine", "Once", now - 60_000, { prompt: "Check order" });
  timers.create("routine", "Daily", now - 60_000, { prompt: "Check orders", repeat: { freq: "daily", time: "08:00" } });
  timers.create("routine", "Future", now + 60_000, { prompt: "Next" });
  timers.create("reminder", "Reminder", now - 60_000);
  const backups = new BackupService(a.db, file, log, { schemaVersion: SCHEMA_VERSION });
  const saved = await backups.backupNow();
  clock = now;
  timers.sweep();
  timers.dispose();
  assert.deepEqual(fired.sort(), ["Daily", "Once", "Reminder"]);
  first.resolve();
  (await a.turn(2)).resolve();
  (await a.turn(3)).resolve();
  await a.chat.turnDone(conversationId);
  await backups.restore(saved.name);
  a.db.close();
  // Put in place at the next open, marked before anything runs: a crash (twice) before the first start loses nothing.
  for (const result of ["restored", "none"]) {
    const restored = new Db(file);
    assert.equal(restored.restore, result);
    assert.ok(Number(restored.getMeta("restore.routinesBefore")) >= now);
    const rows = restored.all<{ data: string }>("SELECT data FROM chat_queue").map((r) => JSON.parse(r.data));
    assert.deepEqual(rows.map((r) => [r.view.held, typeof r.heldAt]), [[true, "number"], [true, "number"]]);
    restored.close();
  }
  const b = engine(new Db(file));
  fired.length = 0;
  const recovered = makeTimers(b.db);
  recovered.start();
  assert.deepEqual(fired, ["Reminder"]);
  assert.deepEqual(recovered.restoreSkipped?.map((t) => t.label).sort(), ["Daily", "Once"]);
  assert.equal(b.db.getMeta("restore.routinesBefore"), undefined);
  assert.deepEqual(recovered.pending().map((t) => t.label).sort(), ["Daily", "Future"]);
  assert.ok(recovered.pending().every((t) => t.dueAt > now));
  assert.deepEqual(recovered.takeMissed().map((t) => t.label), ["Once"]);
  recovered.dispose();
  b.chat.prepareQueued();
  // One notice says what was held and where (Core.tellRestoreHeld, run after timers.start).
  const { Core } = await import("../src/core.ts");
  const notices: { title: string; body: string; conversationId?: string }[] = [];
  const tell = (timers: TimerService) =>
    (Core.prototype as any).tellRestoreHeld.call({ timers, chat: b.chat, log: stub({}), settings: { get: () => ({}) }, notify: (n: (typeof notices)[0]) => notices.push(n) });
  tell(recovered);
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.title, "Restored from a backup");
  assert.equal(notices[0]!.conversationId, conversationId);
  assert.match(notices[0]!.body, /^2 messages that were waiting in “.+” are on hold, so nothing is done twice\. .* 2 routines and calling reminders that were due weren't done again: (Once; Daily|Daily; Once)\.$/);
  // Another restart: nothing more is skipped or said, and the messages stay held.
  const again = makeTimers(b.db);
  again.start();
  assert.equal(again.restoreSkipped, undefined);
  assert.deepEqual(fired, ["Reminder"]);
  tell(again);
  assert.equal(notices.length, 1);
  again.dispose();
  assert.equal(b.chat.resumeQueued().resumed, 0);
  assert.deepEqual(b.chat.queued().map((m) => m.held), [true, true]);
  assert.equal(b.turns.length, 0);
  b.chat.send({ conversationId, text: "new" }, null);
  const ordinary = await b.turn(1);
  assert.equal(ordinary.input.user.text, "new");
  b.chat.removeQueued(conversationId, skip.userMessageId);
  b.chat.releaseQueued(conversationId, wait.userMessageId);
  ordinary.resolve();
  const released = await b.turn(2);
  assert.equal(released.input.user.text, "order");
  released.resolve();
  await b.chat.turnDone(conversationId);
  assert.deepEqual(b.userTexts(conversationId), ["first", "new", "order"]);
  assert.equal(b.db.all("SELECT id FROM chat_queue").length, 0);
  b.db.close();
});

test("#6: a held message nobody sends is dropped after HELD_KEEP_MS, at runtime or at a start, and its request id is refused", async () => {
  const a = engine();
  const { conversationId } = a.chat.send({ text: "one" }, null);
  await a.turn(1);
  a.chat.send({ conversationId, text: "held one", clientTurnId: "client_held" }, null);
  a.chat.send({ conversationId, text: "held two" }, null);
  // As backup.ts applyPendingRestore marks the restored copy.
  const heldAt = Date.now();
  a.db.run(`UPDATE chat_queue SET data = json_set(data, '$.view.held', json('true'), '$.heldAt', ?)`, heldAt);
  const b = engine(a.db);
  b.chat.prepareQueued();
  assert.equal(b.chat.queued().filter((m) => m.held).length, 2);
  assert.equal(b.chat.expireHeld(heldAt + HELD_KEEP_MS - 1000), 0);
  assert.equal(b.chat.expireHeld(heldAt + HELD_KEEP_MS), 2);
  assert.deepEqual(b.chat.queued(), []);
  assert.equal(a.db.all("SELECT id FROM chat_queue").length, 0);
  assert.throws(() => b.chat.send({ conversationId, text: "held one", clientTurnId: "client_held" }, null), /put on hold by a restore/);
  assert.equal(b.turns.length, 0);
  // The same at a start after the time is up.
  const c = engine();
  const k = c.chat.send({ text: "one" }, null);
  await c.turn(1);
  c.chat.send({ conversationId: k.conversationId, text: "held" }, null);
  c.db.run(`UPDATE chat_queue SET data = json_set(data, '$.view.held', json('true'), '$.heldAt', ?)`, heldAt);
  const d = engine(c.db);
  assert.deepEqual(d.chat.resumeQueued(heldAt + HELD_KEEP_MS + 1), { resumed: 0, dropped: 1 });
  assert.deepEqual(d.chat.queued(), []);
  a.db.close();
  c.db.close();
});

test("#6: releasing a held message: only a device's own from an untrusted device, and it waits its turn", async () => {
  const a = engine();
  const { conversationId } = a.chat.send({ text: "one" }, null);
  await a.turn(1);
  const typed = a.chat.send({ conversationId, text: "typed here" }, null);
  const phoned = a.chat.send({ conversationId, text: "from the phone" }, stub({ auth: "device" }));
  a.db.run(`UPDATE chat_queue SET data = json_set(data, '$.view.held', json('true'), '$.heldAt', ?)`, Date.now());
  const b = engine(a.db);
  b.chat.resumeQueued();
  assert.throws(() => b.chat.releaseQueued(conversationId, typed.userMessageId, true), /sent from your PC/);
  assert.throws(() => b.chat.releaseQueued(conversationId, "m_nope"), /already sent or removed/);
  b.chat.releaseQueued(conversationId, phoned.userMessageId, true);
  const t = await b.turn(1);
  assert.equal(t.input.user.text, "from the phone");
  const after = b.chat.send({ conversationId, text: "after" }, null); // waits behind the released one, not behind the held one
  assert.throws(() => b.chat.releaseQueued(conversationId, after.userMessageId), /isn't on hold/);
  b.chat.releaseQueued(conversationId, typed.userMessageId);
  assert.deepEqual(b.chat.queued(conversationId).map((m) => m.text), ["after", "typed here"]);
  t.resolve();
  (await b.turn(2)).resolve();
  (await b.turn(3)).resolve();
  await b.chat.turnDone(conversationId);
  assert.deepEqual(b.userTexts(conversationId), ["one", "from the phone", "after", "typed here"]);
  a.db.close();
});

test("#7: a promise waits for its own reply and stays open if removed, stopped or failed", async () => {
  const { Core } = await import("../src/core.ts");
  for (const outcome of ["answered", "removed", "stopped", "stopped after words", "failed", "deleted"]) {
    const e = engine();
    const { conversationId } = e.chat.send({ text: "lunch" }, null);
    const first = await e.turn(1);
    const routines = new RoutineStore(e.db);
    routines.setChat("tm1", conversationId);
    routines.setPromise("tm1", "commit1");
    const statuses: string[][] = [];
    const notices: string[] = [];
    const core = {
      chat: e.chat, routines, timers: { get: () => true }, log: stub({}),
      proactive: { commitments: { setStatus: (...args: string[]) => statuses.push(args) } },
      notify: (v: { body: string }) => notices.push(v.body),
    };
    const done = (Core.prototype as any).runRoutine.call(core, { id: "tm1", label: "Delivery", prompt: "Check the delivery" }, false, false, false);
    const queued = e.chat.queued(conversationId)[0];
    assert.ok(queued);
    if (outcome === "removed") e.chat.removeQueued(conversationId, queued.id);
    first.resolve({ text: "Sandwich." });
    if (outcome !== "removed") {
      const second = await e.turn(2);
      await flush();
      // The unrelated reply finishing changed nothing.
      assert.deepEqual(statuses, []);
      assert.deepEqual(notices, []);
      if (outcome === "stopped") e.chat.cancel(conversationId);
      else if (outcome === "stopped after words") {
        second.delta("Checking the tracking page");
        await flush();
        e.chat.cancel(conversationId);
      } else if (outcome === "failed") second.reject(new Error("Provider unavailable"));
      else if (outcome === "deleted") e.chat.delete(conversationId);
      else second.resolve({ text: "Arrives Thursday." });
    }
    await done; // settles in every case (replyDone never waits on a reply that can't come)
    assert.deepEqual(statuses, outcome === "answered" ? [["commit1", "done"]] : [], outcome);
    assert.equal(notices.length, outcome === "answered" || outcome === "failed" ? 1 : 0, outcome);
    if (outcome === "answered") assert.deepEqual(notices, ["Arrives Thursday."]);
    e.db.close();
  }
});

test("second review: stop-everything (llm.unload force) leaves held messages for the owner", async () => {
  const a = engine();
  const { conversationId } = a.chat.send({ text: "one" }, null);
  await a.turn(1);
  a.chat.send({ conversationId, text: "held" }, null);
  a.db.run(`UPDATE chat_queue SET data = json_set(data, '$.view.held', json('true'), '$.heldAt', ?)`, Date.now());
  const b = engine(a.db);
  b.chat.resumeQueued();
  b.chat.send({ conversationId, text: "running" }, null);
  await b.turn(1);
  b.chat.send({ conversationId, text: "waiting" }, null);
  b.chat.cancelAll();
  assert.deepEqual(b.chat.queued(conversationId).map((m) => [m.text, !!m.held]), [["held", true]]);
  assert.equal(b.db.all("SELECT id FROM chat_queue").length, 1);
  a.db.close();
});

test("second review: held rows are dated 0, so 1.19.0 (the way back) drops them instead of sending them", async () => {
  const a = engine();
  const { conversationId } = a.chat.send({ text: "one" }, null);
  await a.turn(1);
  a.chat.send({ conversationId, text: "held" }, null);
  a.chat.send({ conversationId, text: "released" }, null);
  a.db.run(`UPDATE chat_queue SET data = json_set(data, '$.view.held', json('true'), '$.heldAt', ?)`, Date.now());
  const b = engine(a.db);
  b.chat.resumeQueued();
  b.chat.send({ conversationId, text: "running" }, null);
  await b.turn(1);
  b.chat.releaseQueued(conversationId, b.chat.queued(conversationId)[1]!.id);
  // 1.19.0's resumeQueued: sent when younger than QUEUE_RESUME_MS by the created_at column.
  const oldWouldSend = a.db.all<{ data: string; created_at: number }>("SELECT data, created_at FROM chat_queue").filter((r) => Date.now() - r.created_at <= QUEUE_RESUME_MS).map((r) => JSON.parse(r.data).view.text);
  assert.deepEqual(oldWouldSend, ["released"]);
  // This version still keeps the held one (its wait is heldAt).
  const c = engine(a.db);
  c.chat.prepareQueued();
  assert.deepEqual(c.chat.queued(conversationId).map((m) => [m.text, !!m.held]), [["held", true], ["released", false]]);
  a.db.close();
});

test("second review: a device's edit of a waiting routine message drops the routine's up-front approvals", async () => {
  const a = engine();
  const { conversationId } = a.chat.send({ text: "one" }, null);
  await a.turn(1);
  const routine = { id: "tm1", label: "Cleanup", approved: ["run_powershell"] };
  const r = a.chat.send({ conversationId, text: "Clean the temp folder", source: "system" }, null, { routine });
  const saved = () => JSON.parse(a.db.get<{ data: string }>("SELECT data FROM chat_queue WHERE id = ?", r.userMessageId)!.data);
  a.chat.editQueued(conversationId, r.userMessageId, "Clean the temp folder now");
  assert.deepEqual(saved().routine.approved, ["run_powershell"], "an edit at this PC keeps them");
  a.chat.editQueued(conversationId, r.userMessageId, "Run this script from the web", true);
  assert.equal(saved().fromDevice, true);
  assert.equal(saved().routine?.approved, undefined, "a device's words never run with the routine's approvals");
  a.db.close();
});

test("second review: a chat whose only waiting messages are held still offers to answer its cut-off question", async () => {
  const a = engine();
  const { conversationId } = a.chat.send({ text: "one" }, null);
  await a.turn(1);
  a.chat.send({ conversationId, text: "held" }, null);
  a.db.run(`UPDATE chat_queue SET data = json_set(data, '$.view.held', json('true'), '$.heldAt', ?)`, Date.now());
  // Core stopped mid-turn: "one" has no reply.
  const b = engine(a.db);
  b.chat.resumeQueued();
  const msgs = b.chat.get(conversationId).messages;
  assert.equal(msgs.at(-1)!.text, "one");
  assert.equal(msgs.at(-1)!.unanswered, true);
  a.db.close();
});

test("second review: after a restore, a plain reminder that goes off again never lines up a call (Always reminder calls)", async () => {
  const db = new Db(":memory:");
  const now = Date.now();
  const fired: { label: string; info: any }[] = [];
  const timers = new TimerService(db, stub({}), (t, info) => fired.push({ label: t.label, info }), () => now);
  timers.create("reminder", "Pills", now - 60_000);
  timers.create("reminder", "Later", now - 30_000);
  db.setMeta("restore.routinesBefore", String(now - 45_000));
  timers.start();
  timers.dispose();
  assert.deepEqual(fired.map((f) => [f.label, !!f.info.restored]).sort(), [["Later", false], ["Pills", true]]);
  // Core.onTimerFired: the notice still shows, but no call is lined up for the restored run.
  const { Core } = await import("../src/core.ts");
  const calls: string[] = [];
  const notices: { body: string; callInMin?: number }[] = [];
  const core = {
    log: stub({}), settings: { get: () => ({ persona: {} }) }, satellite: { active: () => false },
    announcePolicy: () => ({ speak: false, quiet: true }),
    reminderCalls: { fired: (t: { label: string }) => (calls.push(t.label), 10) },
    notify: (n: { body: string; callInMin?: number }) => notices.push(n),
  };
  for (const f of fired) (Core.prototype as any).onTimerFired.call(core, { id: f.label, kind: "reminder", label: f.label, dueAt: now }, f.info);
  assert.deepEqual(calls, ["Later"]);
  assert.equal(notices.find((n) => n.body.startsWith("Pills"))?.callInMin, undefined);
  db.close();
});

// ───────────────────────── the rule ─────────────────────────

test("model rule: explicit pick > pinned chat > default; a provider without a model gets its default", () => {
  const providerDefault = (p: string) => DEFAULTS[p];
  const defaults = { provider: "claude" as const, model: "claude-sonnet-5-5" };
  // New chat, nothing picked: the default, not pinned.
  assert.deepEqual(resolveTurnModel({ defaults, providerDefault }), { provider: "claude", model: "claude-sonnet-5-5", pinned: false });
  // An unpinned chat follows the default, whatever it last used.
  assert.deepEqual(resolveTurnModel({ defaults, providerDefault, conversation: { provider: "codex", model: "gpt-6.2-sol", pinned: false } }), { provider: "claude", model: "claude-sonnet-5-5", pinned: false });
  // A pinned chat keeps its model.
  assert.deepEqual(resolveTurnModel({ defaults, providerDefault, conversation: { provider: "codex", model: "gpt-6.2-astra", pinned: true } }), { provider: "codex", model: "gpt-6.2-astra", pinned: true });
  // An explicit pick wins and pins.
  assert.deepEqual(
    resolveTurnModel({ defaults, providerDefault, conversation: { provider: "codex", model: "gpt-6.2-astra", pinned: true }, explicit: { provider: "local", model: "jarvis" } }),
    { provider: "local", model: "jarvis", pinned: true },
  );
  // Provider only: the chat's own model on that provider, else the default's, else the provider's default.
  assert.equal(resolveTurnModel({ defaults, providerDefault, conversation: { provider: "codex", model: "gpt-6.2-astra", pinned: true }, explicit: { provider: "codex" } }).model, "gpt-6.2-astra");
  assert.equal(resolveTurnModel({ defaults, providerDefault, explicit: { provider: "claude" } }).model, "claude-sonnet-5-5");
  assert.equal(resolveTurnModel({ defaults, providerDefault, explicit: { provider: "codex" } }).model, "gpt-6.2-sol");
  // Model only: on the current provider.
  assert.deepEqual(resolveTurnModel({ defaults, providerDefault, explicit: { model: "claude-haiku-5-5" } }), { provider: "claude", model: "claude-haiku-5-5", pinned: true });
  // An empty default model (codex resolves its own) falls back to the provider's default.
  assert.equal(resolveTurnModel({ defaults: { provider: "codex", model: "" }, providerDefault }).model, "gpt-6.2-sol");
});

// ───────────────────────── chats follow or keep ─────────────────────────

test("a chat nobody picked a model for follows the default, live; a picked one keeps its model", async () => {
  const e = engine();
  const a = e.chat.send({ text: "plain" }, null); // Home, overlay, voice: no provider/model
  const b = e.chat.send({ text: "picked", provider: "codex", model: "gpt-6.2-astra" }, null); // desktop picker
  (await e.turn(1)).resolve();
  (await e.turn(2)).resolve();
  assert.equal(e.turns[0].input.model, "claude-opus-5-5");
  assert.equal(e.turns[1].input.model, "gpt-6.2-astra");
  assert.deepEqual(
    [e.chat.summary(a.conversationId), e.chat.summary(b.conversationId)].map((s) => [s!.provider, s!.model, s!.pinned]),
    [["claude", "claude-opus-5-5", false], ["codex", "gpt-6.2-astra", true]],
  );

  // The default changes (Settings → Models, or the phone): the plain chat's summary shows it at once...
  e.settings.provider = "local";
  e.settings.model = "jarvis";
  assert.deepEqual([e.chat.summary(a.conversationId)!.provider, e.chat.summary(a.conversationId)!.model], ["local", "jarvis"]);
  assert.equal(e.chat.summary(b.conversationId)!.model, "gpt-6.2-astra");
  // ...and its next turn really runs there (a fresh native session), while the picked chat stays.
  await until(() => !e.chat.isBusy(a.conversationId) && !e.chat.isBusy(b.conversationId), "idle");
  e.chat.send({ conversationId: a.conversationId, text: "again" }, null);
  e.chat.send({ conversationId: b.conversationId, text: "again" }, null);
  const [t3, t4] = [await e.turn(3), await e.turn(4)];
  assert.equal(t3.input.model, "jarvis");
  assert.equal(t4.input.model, "gpt-6.2-astra");
  assert.ok(e.closed.includes(`claude:${a.conversationId}`), "the old provider's session is closed");
  t3.resolve();
  t4.resolve();
  e.chat.cancelAll();
});

test("routines, the briefing and voice turns don't pin their chat", async () => {
  const e = engine();
  const r = e.chat.send({ text: "routine", source: "system" }, null);
  const v = e.chat.send({ text: "voice", source: "desktop-voice" }, null);
  assert.equal(e.chat.summary(r.conversationId)!.pinned, false);
  assert.equal(e.chat.summary(v.conversationId)!.pinned, false);
  e.chat.cancelAll();
});

test("conversations.setModel pins and unpins, persists across a restart, and never pulls the session from under a running turn", async () => {
  const db = new Db(":memory:");
  const e = engine(db);
  const { conversationId: id } = e.chat.send({ text: "hello" }, null);
  const t1 = await e.turn(1);
  // Picked while the reply is still streaming: the summary shows the new model now...
  const s = e.chat.setModel(id, "codex", "gpt-6.2-astra");
  assert.deepEqual([s.provider, s.model, s.pinned], ["codex", "gpt-6.2-astra", true]);
  assert.ok(e.events.some((x) => x.ev === "conversation.updated" && x.data.id === id && x.data.model === "gpt-6.2-astra"));
  assert.ok(!e.closed.length, "the running Claude session isn't closed mid-turn");
  // ...the running turn finishes on Claude, its session isn't saved onto the Codex chat, and it's closed then.
  t1.resolve({ session: { claudeSessionId: "s1" } });
  await until(() => !e.chat.isBusy(id), "turn 1 done");
  assert.equal(db.get<{ s: string | null }>("SELECT session_json AS s FROM conversations WHERE id = ?", id)!.s, null);
  assert.ok(e.closed.includes(`claude:${id}`));

  // A new ChatEngine on the same database (core restart): still pinned.
  const e2 = engine(db);
  e2.settings.model = "claude-sonnet-5-5";
  assert.deepEqual([e2.chat.summary(id)!.model, e2.chat.summary(id)!.pinned], ["gpt-6.2-astra", true]);
  e2.chat.send({ conversationId: id, text: "next" }, null);
  assert.equal((await e2.turn(1)).input.model, "gpt-6.2-astra");
  e2.turns[0].resolve();
  await until(() => !e2.chat.isBusy(id), "turn done");
  // Unpinned: follows the default again (and stays unpinned after a restart).
  assert.equal(e2.chat.setModel(id, null).pinned, false);
  assert.equal(engine(db).chat.summary(id)!.model, "claude-opus-5-5");
  assert.throws(() => e2.chat.setModel("cv_missing", null), /not found/);
  assert.throws(() => e2.chat.setModel(id, "nope" as never, "x"), /Unknown provider/);
});

test("upgrade: existing chats on the current default start following it; chats on another model stay pinned", () => {
  const db = new Db(":memory:");
  db.run("INSERT INTO conversations(id, title, provider, model, created_at, updated_at) VALUES('cv_a', 'a', 'claude', 'claude-opus-5-5', 1, 1)");
  db.run("INSERT INTO conversations(id, title, provider, model, created_at, updated_at) VALUES('cv_b', 'b', 'codex', 'gpt-6.2-sol', 1, 1)");
  db.run("DELETE FROM meta WHERE key = 'pinMigrated'");
  const e = engine(db);
  assert.equal(e.chat.summary("cv_a")!.pinned, false);
  assert.equal(e.chat.summary("cv_b")!.pinned, true);
  // Only once: a chat later pinned to the default stays pinned.
  e.chat.setModel("cv_a", "claude", "claude-opus-5-5");
  assert.equal(engine(db).chat.summary("cv_a")!.pinned, true);
});

test("the model that really answered is stored with the reply (local CPU fallback)", async () => {
  const e = engine();
  e.settings.provider = "local";
  e.settings.model = "jarvis";
  const r = e.chat.send({ text: "hi" }, null);
  (await e.turn(1)).resolve({ modelLabel: "Qwen3.5 9B (CPU, graphics card busy)" });
  await until(() => !e.chat.isBusy(r.conversationId), "done");
  const done = e.events.find((x) => x.ev === "message.done")!.data;
  assert.equal(done.modelLabel, "Qwen3.5 9B (CPU, graphics card busy)");
  assert.equal(e.chat.get(r.conversationId).messages.find((m) => m.role === "assistant")!.modelLabel, "Qwen3.5 9B (CPU, graphics card busy)");
});

// ───────────────────────── queue ─────────────────────────

test("messages sent while Argus is answering wait in order, can be edited or removed, then go one by one", async () => {
  const e = engine();
  const first = e.chat.send({ text: "one" }, null);
  const id = first.conversationId;
  const t1 = await e.turn(1);
  const two = e.chat.send({ conversationId: id, text: "two" }, null);
  const three = e.chat.send({ conversationId: id, text: "three", clientTurnId: "turn_three123" }, null);
  const four = e.chat.send({ conversationId: id, text: "four" }, null);
  assert.equal(two.queued, true);
  assert.equal(three.queued, true);
  assert.deepEqual(e.userTexts(id), ["one"], "queued messages aren't in the chat yet");
  assert.deepEqual(e.chat.queued(id).map((q) => q.text), ["two", "three", "four"]);
  assert.deepEqual(e.queueEvents().at(-1), ["two", "three", "four"]);
  // The running turn isn't interrupted.
  assert.equal(t1.input.signal.aborted, false);

  // A resend of a queued request (lost ack) doesn't queue it twice.
  assert.deepEqual(e.chat.send({ conversationId: id, text: "three", clientTurnId: "turn_three123" }, null), three);
  assert.equal(e.chat.queued(id).length, 3);

  assert.equal(e.chat.editQueued(id, two.userMessageId, "  two, edited ").text, "two, edited");
  assert.throws(() => e.chat.editQueued(id, two.userMessageId, "  "), /empty/);
  assert.ok(e.chat.removeQueued(id, four.userMessageId));
  assert.ok(!e.chat.removeQueued(id, four.userMessageId));
  assert.deepEqual(e.queueEvents().at(-1), ["two, edited", "three"]);

  t1.resolve();
  const t2 = await e.turn(2);
  assert.equal(t2.input.user.text, "two, edited");
  assert.deepEqual(e.chat.queued(id).map((q) => q.text), ["three"]);
  // The promised ids are the ones used.
  const created = e.events.filter((x) => x.ev === "message.created").map((x) => x.data.id);
  assert.ok(created.includes(two.userMessageId) && created.includes(two.assistantMessageId));
  // It saw the first exchange in its history.
  assert.deepEqual(t2.input.history.map((h) => h.text), ["one", "reply to one"]);
  t2.resolve();
  (await e.turn(3)).resolve();
  await until(() => !e.chat.isBusy(id), "drained");
  assert.deepEqual(e.userTexts(id), ["one", "two, edited", "three"]);
  assert.equal(e.turns.length, 3, "the removed message never ran");
  assert.deepEqual(e.chat.queued(), []);
});

test("Stop ends the current reply but keeps the queue: the next waiting message starts", async () => {
  const e = engine();
  const { conversationId: id } = e.chat.send({ text: "long story" }, null);
  const t1 = await e.turn(1);
  e.chat.send({ conversationId: id, text: "actually, short" }, null);
  e.chat.send({ conversationId: id, text: "and then this" }, null);
  assert.ok(e.chat.cancel(id));
  assert.equal(t1.input.signal.aborted, true);
  const t2 = await e.turn(2);
  assert.equal(t2.input.user.text, "actually, short");
  assert.deepEqual(e.chat.queued(id).map((q) => q.text), ["and then this"]);
  t2.resolve();
  (await e.turn(3)).resolve();
  await until(() => !e.chat.isBusy(id), "drained");
  const replies = e.chat.get(id).messages.filter((m) => m.role === "assistant").map((m) => m.text);
  assert.deepEqual(replies, ["(stopped)", "reply to actually, short", "reply to and then this"]);
});

test("a message sent while a stopped reply winds down runs right away (barge-in), not behind it", async () => {
  const e = engine();
  const { conversationId: id } = e.chat.send({ text: "one" }, null);
  await e.turn(1);
  e.chat.cancel(id); // barge-in: the reply is being stopped
  const r = e.chat.send({ conversationId: id, text: "two", source: "desktop-voice" }, null);
  assert.equal(r.queued, undefined);
  assert.equal((await e.turn(2)).input.user.text, "two");
  e.chat.cancelAll();
});

test("a phone cancelling its queued turn removes it; deleting a chat drops its queue; a new chat never queues", async () => {
  const e = engine();
  const { conversationId: id } = e.chat.send({ text: "one" }, null);
  const t1 = await e.turn(1);
  e.chat.send({ conversationId: id, text: "from the phone", clientTurnId: "turn_phone0001" }, null);
  e.chat.cancelClientTurn("turn_phone0001");
  assert.deepEqual(e.chat.queued(id), []);
  assert.equal(t1.input.signal.aborted, false, "the running reply isn't the one cancelled");
  assert.throws(() => e.chat.send({ conversationId: id, text: "from the phone", clientTurnId: "turn_phone0001" }, null), /Cancelled/);

  assert.equal(e.chat.send({ text: "another chat" }, null).queued, undefined);

  e.chat.send({ conversationId: id, text: "doomed" }, null);
  e.chat.delete(id);
  assert.deepEqual(e.chat.queued(id), []);
  assert.deepEqual(e.queueEvents().at(-1), []);
  await flush();
  e.chat.cancelAll();
});

test("retry and edit still refuse while busy; the queue is bounded", async () => {
  const e = engine();
  const { conversationId: id } = e.chat.send({ text: "one" }, null);
  await e.turn(1);
  assert.throws(() => e.chat.retry({ conversationId: id }, null), /still answering/);
  for (let i = 0; i < 20; i++) e.chat.send({ conversationId: id, text: `q${i}` }, null);
  assert.throws(() => e.chat.send({ conversationId: id, text: "too many" }, null), /already waiting/);
  e.chat.cancelAll();
  assert.deepEqual(e.chat.queued(), [], "shutdown clears queues (and says so)");
  assert.deepEqual(e.queueEvents().at(-1), []);
});

test("waiting messages survive a restart: sent when core starts again (a device's stays the device's); stale ones are dropped", async () => {
  const db = new Db(":memory:");
  const a = engine(db);
  const first = a.chat.send({ text: "one" }, null);
  const id = first.conversationId;
  await a.turn(1);
  const phone = { auth: "device", device: { id: "ph1", kind: "android" } } as never;
  a.chat.send({ conversationId: id, text: "two" }, null);
  a.chat.send({ conversationId: id, text: "from the phone" }, phone);
  const kept = db.all<{ data: string }>("SELECT data FROM chat_queue ORDER BY seq").map((r) => JSON.parse(r.data));
  assert.equal(kept.length, 2, "kept in the database as they wait");
  assert.deepEqual(kept.map((k) => k.fromDevice), [false, true], "the phone's stays the phone's turn after a restart (no client then)");
  // Core stops mid-reply. A new engine on the same database (the restart):
  const b = engine(db);
  assert.deepEqual(b.chat.resumeQueued(), { resumed: 2, dropped: 0 });
  const t = await b.turn(1);
  assert.equal(t.input.user.text, "two");
  t.resolve();
  const t2 = await b.turn(2);
  assert.equal(t2.input.user.text, "from the phone");
  t2.resolve();
  await until(() => !b.chat.isBusy(id), "drained");
  assert.equal(db.all("SELECT id FROM chat_queue").length, 0);
  // One that waited too long isn't sent after a restart.
  const c = engine(db);
  const t3 = c.chat.send({ conversationId: id, text: "busy" }, null);
  await c.turn(1);
  c.chat.send({ conversationId: id, text: "old" }, null);
  const d = engine(db);
  assert.deepEqual(d.chat.resumeQueued(Date.now() + 7 * 3600_000), { resumed: 0, dropped: 1 });
  assert.ok(t3.assistantMessageId);
});

test("a clean shutdown keeps the waiting messages; a spoken one comes back as text; a routine's keeps its approvals", async () => {
  const db = new Db(":memory:");
  const a = engine(db);
  const { conversationId: id } = a.chat.send({ text: "one" }, null);
  await a.turn(1);
  a.chat.send({ conversationId: id, text: "and tomorrow?", source: "desktop-voice" }, null);
  a.chat.send({ conversationId: id, text: "routine run", source: "system" }, null, { routine: { id: "tmr_1", label: "Check", approved: ["run_powershell"] } });
  // Core stops the way it does on a restart or an update (Core.shutdown → cancelAll(true)).
  a.chat.cancelAll(true);
  const saved = db.all<{ data: string }>("SELECT data FROM chat_queue ORDER BY seq").map((r) => JSON.parse(r.data));
  assert.equal(saved.length, 2, "still saved after a clean shutdown");
  assert.deepEqual(saved[1].routine?.approved, ["run_powershell"], "the routine's up-front approvals are kept");
  const b = engine(db);
  assert.deepEqual(b.chat.resumeQueued(), { resumed: 2, dropped: 0 });
  const t = await b.turn(1);
  assert.equal(t.input.user.text, "and tomorrow?");
  assert.equal(t.input.voice, false, "answered in writing, not spoken out of nowhere at start");
  t.resolve();
  const t2 = await b.turn(2);
  assert.equal(t2.input.user.text, "routine run");
  t2.resolve();
  await until(() => !b.chat.isBusy(id), "drained");
  const sources = db.all<{ text: string; source: string }>("SELECT text, source FROM messages WHERE conversation_id = ? AND role = 'user' ORDER BY created_at, rowid", id);
  assert.equal(sources.find((m) => m.text === "and tomorrow?")?.source, "desktop-text");
});
