import { test } from "node:test";
import assert from "node:assert/strict";
import { ChatEngine, type ChatDeps } from "../src/chat.ts";
import { Db } from "../src/db.ts";
import { deepMerge } from "../src/util/misc.ts";

/** Any dependency not spelled out is a no-op stub (these tests only exercise chat.send bookkeeping). */
function stub<T = never>(o: object): T {
  return new Proxy(o, { get: (t, k) => (k in t ? (t as Record<PropertyKey, unknown>)[k] : () => undefined) }) as T;
}

function engine() {
  const db = new Db(":memory:");
  const never = (_i: unknown, _h: unknown) => new Promise<never>(() => {});
  const d = stub<ChatDeps>({
    db,
    log: stub({}),
    hub: stub({}),
    settings: stub({ get: () => ({ provider: "local", autonomy: "confirm-risky", voice: { speakReplies: false } }) as never }),
    providers: { local: stub({ id: "local", runTurn: never }) } as never,
    defaultModel: () => "jarvis",
    voice: () => null,
  });
  return { chat: new ChatEngine(d), db };
}

test("chat.send with a clientTurnId is idempotent (a resend after a lost ack never runs twice)", () => {
  const { chat, db } = engine();
  const a = chat.send({ text: "set a timer", clientTurnId: "turn_abcdef12" }, null);
  const b = chat.send({ text: "set a timer", clientTurnId: "turn_abcdef12" }, null);
  assert.deepEqual(b, a);
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM messages WHERE role = 'user'")!.n, 1);
  const c = chat.send({ text: "another", clientTurnId: "turn_other123" }, null);
  assert.notEqual(c.userMessageId, a.userMessageId);
  chat.cancelAll();
  db.close();
});

test("a cancel that arrives before chat.send refuses that send", () => {
  const { chat, db } = engine();
  chat.cancelClientTurn("turn_cancel99");
  assert.throws(() => chat.send({ text: "hi", clientTurnId: "turn_cancel99" }, null), /Cancelled/);
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM messages")!.n, 0);
  db.close();
});

test("settings patches: null clears a key, undefined leaves it", () => {
  const base = { voice: { inputDevice: "Mic A", outputDevice: "Spk" } };
  assert.deepEqual(deepMerge(base, { voice: { inputDevice: null } }), { voice: { outputDevice: "Spk" } });
  assert.deepEqual(deepMerge(base, { voice: { inputDevice: undefined } }), base);
});

test("default provider is Claude Opus; old installs on the old local default move to it once", async () => {
  const { Db } = await import("../src/db.ts");
  const { SettingsStore, defaultSettings } = await import("../src/settings.ts");
  assert.equal(defaultSettings().provider, "claude");
  assert.equal(defaultSettings().model, "claude-opus-5-5");

  const old = new Db(":memory:");
  old.setMeta("settings", JSON.stringify({ ...defaultSettings(), provider: "local", model: "jarvis" }));
  const s = new SettingsStore(old);
  assert.equal(s.get().provider, "claude");
  assert.equal(s.get().model, "claude-opus-5-5");
  // Choosing local afterwards sticks across restarts.
  s.patch({ provider: "local", model: "jarvis" });
  assert.equal(new SettingsStore(old).get().provider, "local");
  old.close();

  const codex = new Db(":memory:");
  codex.setMeta("settings", JSON.stringify({ ...defaultSettings(), provider: "codex", model: "gpt-6.2-sol" }));
  assert.equal(new SettingsStore(codex).get().model, "gpt-6.2-sol");
  codex.close();
});

test("settling a chat files it away; the next message reopens it", () => {
  const { chat, db } = engine();
  const { conversationId: id } = chat.send({ text: "pack for the weekend" }, null);
  chat.cancelAll();
  assert.equal(chat.summary(id)!.settledAt, null);
  assert.ok(chat.settle(id, true).settledAt! > 0);
  assert.ok(chat.list().find((c) => c.id === id)!.settledAt! > 0);
  assert.equal(chat.settle(id, false).settledAt, null);
  chat.settle(id, true);
  chat.send({ conversationId: id, text: "one more thing" }, null);
  chat.cancelAll();
  assert.equal(chat.summary(id)!.settledAt, null);
  assert.throws(() => chat.settle("cv_missing", true), /not found/);
  db.close();
});

test("account plan names", async () => {
  const { claudePlan } = await import("../src/providers/claude.ts");
  const { codexPlan } = await import("../src/providers/codex.ts");
  assert.equal(claudePlan("claude.ai", "pro"), "Claude Pro");
  assert.equal(claudePlan("claude.ai", "max"), "Claude Max");
  assert.equal(claudePlan("api_key", undefined), "API key");
  const jwt = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
  assert.equal(codexPlan({ tokens: { id_token: jwt({ "https://api.openai.com/auth": { chatgpt_plan_type: "plus" } }) } }), "ChatGPT Plus");
  assert.equal(codexPlan({ auth_mode: "apikey" }), "API key");
  assert.equal(codexPlan({ tokens: { id_token: "garbage" } }), undefined);
});
