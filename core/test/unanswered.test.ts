/** A message left without a reply because core stopped or crashed mid-turn is flagged so the UI can offer "Answer this". */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ChatEngine, type ChatDeps } from "../src/chat.ts";
import { Db } from "../src/db.ts";
import type { TurnInput } from "../src/providers/types.ts";

function stub<T = never>(o: object): T {
  return new Proxy(o, { get: (t, k) => (k in t ? (t as Record<PropertyKey, unknown>)[k] : () => undefined) }) as T;
}

function engine(db: Db, hold?: Promise<void>) {
  const provider = stub({
    id: "claude",
    runTurn: async (i: TurnInput, h: { onDelta(d: string): void }) => {
      if (hold) await Promise.race([hold, new Promise((r) => i.signal.addEventListener("abort", r, { once: true }))]);
      if (i.signal.aborted) return { text: "" };
      h.onDelta("hello");
      return { text: "hello" };
    },
  });
  const d = stub<ChatDeps>({
    db,
    log: stub({}),
    hub: stub({}),
    settings: stub({ get: () => ({ provider: "claude", autonomy: "confirm-risky", voice: { speakReplies: false }, persona: { name: "Argus", preset: "butler", userName: "", honorific: "" } }) as never }),
    providers: { claude: provider } as never,
    defaultModel: () => "claude-opus-5-5",
    voice: () => null,
    devices: () => [],
    memory: stub({ pinned: () => [], search: async () => [] }),
    extractor: stub({}),
    registry: stub({ specs: () => [] }),
    fastComplete: async () => "Title",
  });
  return new ChatEngine(d);
}

const last = (chat: ChatEngine, id: string) => chat.get(id).messages.at(-1)!;

test("cut off by a shutdown: no '(stopped)' reply, and the next start offers to answer it", async () => {
  const db = new Db(":memory:");
  const a = engine(db, new Promise(() => {}));
  const r = a.send({ text: "what's the weather?" }, null);
  await new Promise((res) => setImmediate(res));
  a.cancelAll(true);
  await a.turnDone(r.conversationId);
  assert.equal(last(a, r.conversationId).role, "user");

  const b = engine(db); // core starts again
  const m = last(b, r.conversationId);
  assert.equal(m.role, "user");
  assert.equal(m.unanswered, true);
  b.retry({ conversationId: r.conversationId }, null);
  await b.turnDone(r.conversationId);
  const msgs = b.get(r.conversationId).messages;
  assert.deepEqual(msgs.map((x) => [x.role, x.text, x.unanswered]), [
    ["user", "what's the weather?", undefined],
    ["assistant", "hello", undefined],
  ]);
  db.close();
});

test("Stop is not a crash: the stopped reply stays and nothing is offered", async () => {
  const db = new Db(":memory:");
  const a = engine(db, new Promise(() => {}));
  const r = a.send({ text: "tell me a story" }, null);
  await new Promise((res) => setImmediate(res));
  a.cancel(r.conversationId);
  await a.turnDone(r.conversationId);
  const b = engine(db);
  const m = last(b, r.conversationId);
  assert.equal(m.text, "(stopped)");
  assert.equal(b.get(r.conversationId).messages.some((x) => x.unanswered), false);
  db.close();
});

test("a crash (the user message stored, no reply): flagged at start, cleared by a new message", async () => {
  const db = new Db(":memory:");
  db.run("INSERT INTO conversations(id, title, provider, model, created_at, updated_at) VALUES('cv_x', 'x', 'claude', 'claude-opus-5-5', 1, 1)");
  db.run("INSERT INTO messages(id, conversation_id, role, text, created_at, source) VALUES('m_1', 'cv_x', 'user', 'remind me at 5', 2, 'desktop-text')");
  const b = engine(db);
  assert.equal(last(b, "cv_x").unanswered, true);
  b.send({ conversationId: "cv_x", text: "never mind" }, null);
  await b.turnDone("cv_x");
  assert.equal(b.get("cv_x").messages.some((x) => x.unanswered), false);
  db.close();
});
