/**
 * ChatEngine.prewarm (1.18) asks the brain for the session the next turn will want. If its prompt, tools or saved
 * session differed from runTurn's, the spare CLI would never be used and every turn would still start its own: the
 * session key it asks for must be the turn's.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { ChatEngine, type ChatDeps } from "../src/chat.ts";
import { Db } from "../src/db.ts";
import { sessionKey, withClaudeSearch } from "../src/providers/claude.ts";
import type { PrewarmInput, TurnInput } from "../src/providers/types.ts";

function stub<T = never>(o: object): T {
  return new Proxy(o, { get: (t, k) => (k in t ? (t as Record<PropertyKey, unknown>)[k] : () => undefined) }) as T;
}

function engine(claudeEffort?: "low" | "medium" | "high") {
  const db = new Db(":memory:");
  const turns: TurnInput[] = [];
  const warms: PrewarmInput[] = [];
  let warmedMemory = 0;
  const p = stub({
    id: "claude",
    prewarm: async (i: PrewarmInput) => void warms.push(i),
    runTurn: async (i: TurnInput, h: { onDelta(d: string): void }) => {
      turns.push(i);
      h.onDelta("ok");
      return { text: "ok", session: { claudeSessionId: `s${turns.length}`, claudeAccount: "1" } };
    },
  });
  const d = stub<ChatDeps>({
    db,
    log: stub({}),
    hub: stub({ emit: () => {} }),
    settings: stub({ get: () => ({ provider: "claude", autonomy: "auto", claudeEffort, voice: { speakReplies: false }, persona: { name: "Argus", preset: "butler", userName: "", honorific: "" } }) as never }),
    providers: { claude: p } as never,
    defaultModel: () => "claude-haiku-5-5",
    voice: () => null,
    devices: () => [],
    memory: stub({ pinned: () => [], search: async () => [], warm: () => void warmedMemory++ }),
    extractor: stub({}),
    registry: stub({
      specs: (f?: (t: { name: string }) => boolean) =>
        [
          { name: "set_timer", description: "", parameters: { type: "object", properties: {} } },
          { name: "web_search", description: "", parameters: { type: "object", properties: {} } },
          { name: "ask_frontier", description: "", parameters: { type: "object", properties: {} } },
        ].filter((t) => !f || f(t)),
    }),
    runner: stub({}),
    fastComplete: async () => "Title",
  });
  return { chat: new ChatEngine(d), db, turns, warms, memory: () => warmedMemory };
}

const key = (i: Pick<TurnInput, "model" | "system" | "tools" | "builtinWeb">) => sessionKey(withClaudeSearch(i));

test("prewarm for a new chat asks for the session the new chat's turn then uses", async () => {
  const e = engine("high");
  e.chat.prewarm({ voice: true });
  assert.equal(e.warms.length, 1);
  assert.equal(e.memory(), 1, "the memory embedder is warmed too");
  const w = e.warms[0]!;
  assert.equal(w.conversationId, "");
  assert.equal(w.session, undefined);
  assert.equal(w.effort, undefined, "a spoken request keeps the quick default");
  const r = e.chat.send({ text: "what's the time", source: "phone-voice" }, null);
  await e.chat.turnDone(r.conversationId);
  const t = e.turns[0]!;
  assert.equal(key(w), key(t), "same model, prompt and tools");
  assert.equal(w.voice, t.voice);
  e.db.close();
});

test("prewarm for the chat on screen carries its saved session; a typed one asks for the chosen effort", async () => {
  const e = engine("high");
  const r = e.chat.send({ text: "hello" }, null);
  await e.chat.turnDone(r.conversationId);
  e.chat.prewarm({ conversationId: r.conversationId, voice: false });
  const w = e.warms[0]!;
  assert.equal(w.conversationId, r.conversationId);
  assert.deepEqual(w.session, { claudeSessionId: "s1", claudeAccount: "1" });
  assert.equal(w.effort, "high");
  const r2 = e.chat.send({ conversationId: r.conversationId, text: "and again" }, null);
  await e.chat.turnDone(r2.conversationId);
  const t = e.turns[1]!;
  assert.equal(key(w), key(t));
  assert.deepEqual(t.session, w.session);
  assert.equal(t.effort, w.effort);
  e.db.close();
});

test("no prewarm for a chat that is gone or has a reply running", async () => {
  const e = engine();
  e.chat.prewarm({ conversationId: "cv_missing", voice: true });
  assert.equal(e.warms.length, 0);
  const r = e.chat.send({ text: "hello" }, null);
  e.chat.prewarm({ conversationId: r.conversationId, voice: true }); // its reply is still running
  await e.chat.turnDone(r.conversationId);
  assert.equal(e.warms.length, 0);
  e.db.close();
});
