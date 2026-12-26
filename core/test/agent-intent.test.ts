import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultTaskRouting, type TaskRouting } from "@jarvis/protocol";
import { AGENT_TURN, asksForScreenOrBrowser } from "../src/agent-intent.ts";
import { ChatEngine, type ChatDeps } from "../src/chat.ts";
import { Db } from "../src/db.ts";
import type { TurnInput, TurnOutput } from "../src/providers/types.ts";

test("browser and screen requests are recognised", () => {
  for (const t of [
    "what am I looking at in Chrome?",
    "summarize this page",
    "compare the prices in my open tabs",
    "close the YouTube tab",
    "click Save in the dialog",
    "take a screenshot and tell me what's wrong",
    "use my computer to rename those files in Explorer",
    "open notepad and write a shopping list",
    "log in to my bank and check the balance",
    "what's on my screen",
    "summarize the page I'm on",
    "fill out this form for me",
    "drive my PC and tidy the desktop",
    "rename those files in Explorer by date",
    "change the mouse speed in Control Panel",
    "open my Argus's Chrome",
    "log me in to GitHub",
    "sign me into Amazon with my work account",
    "log into Netflix",
    "use Proton Pass for the Safeway site",
  ])
    assert.ok(asksForScreenOrBrowser(t), t);
  for (const t of ["what's the weather tomorrow", "set a timer for 5 minutes", "remind me to call mum", "send me the guitar tabs for Wonderwall", "how much screen time did I have", "turn on the fan", ""])
    assert.ok(!asksForScreenOrBrowser(t), t);
});

function stub<T = never>(o: object): T {
  return new Proxy(o, { get: (t, k) => (k in t ? (t as Record<PropertyKey, unknown>)[k] : () => undefined) }) as T;
}

function chatWith(agentTurn: ChatDeps["agentTurn"], taskRouting?: TaskRouting) {
  const db = new Db(":memory:");
  const settings = { taskRouting, provider: "claude", model: "claude-haiku-5-5", autonomy: "confirm-risky", claudeEffort: "medium", voice: { speakReplies: false }, persona: { name: "Argus", preset: "butler", userName: "", honorific: "" } };
  const ran: string[] = [];
  const inputs: TurnInput[] = [];
  const closed: string[] = [];
  const provider = (id: string) =>
    stub({
      id,
      info: async () => ({ id, available: true, models: (id === "codex" ? ["gpt-6.1-terra", "gpt-6.3-astra"] : ["claude-haiku-5-5"]).map(id => ({ id })) }),
      lazyHistory: true,
      modelName: (m: string) => `${id}/${m}`,
      closeSession: (cid: string) => closed.push(`${id}:${cid}`),
      runTurn: async (input: TurnInput, h: { onDelta(d: string): void }): Promise<TurnOutput> => {
        if (input.session) input.loadHistory?.();
        inputs.push(input);
        ran.push(`${input.model}@${input.effort ?? "-"}`);
        h.onDelta("ok");
        return { text: "ok", session: { turn: ran.length } };
      },
    });
  const done: any[] = [];
  const d = stub<ChatDeps>({
    db,
    log: stub({}),
    hub: stub({ emit: (ev: string, data: unknown) => ev === "message.done" && done.push(data) }),
    settings: stub({ get: () => settings as never }),
    providers: { claude: provider("claude"), codex: provider("codex"), local: provider("local") } as never,
    defaultModel: () => "claude-haiku-5-5",
    voice: () => null,
    devices: () => [],
    memory: stub({ pinned: () => [], search: async () => [] }),
    extractor: stub({}),
    registry: stub({ specs: () => [] }),
    fastComplete: async () => "Title",
    agentTurn,
  });
  return { db, ran, closed, done, inputs, deps: d, chat: new ChatEngine(d) };
}

async function until(cond: () => boolean) {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(cond());
}

test("a browser request thinks with Opus 5.5 high for that turn; the chat keeps its model", async () => {
  const e = chatWith(async (text) => (asksForScreenOrBrowser(text) ? AGENT_TURN : null));
  const r = e.chat.send({ text: "summarize this page in Chrome" }, null);
  await until(() => e.done.length === 1);
  assert.deepEqual(e.ran, ["claude-opus-5-5@high"]);
  const row = e.db.get<{ provider: string; model: string }>("SELECT provider, model FROM conversations WHERE id = ?", r.conversationId)!;
  assert.deepEqual([row.provider, row.model], ["claude", "claude-haiku-5-5"]);
  assert.ok(e.closed.includes(`claude:${r.conversationId}`), "the Opus session is closed after the turn");

  e.chat.send({ conversationId: r.conversationId, text: "thanks, and what's the weather?" }, null);
  await until(() => e.done.length === 2);
  assert.deepEqual(e.ran, ["claude-opus-5-5@high", "claude-haiku-5-5@medium"], "the next ordinary turn is back on the chat's model");
});

test("task models follow the request across restarts, resume only a matching session and keep the chat default", async (t) => {
  const routing = { ...defaultTaskRouting(), enabled: true };
  const e = chatWith(async () => AGENT_TURN, routing);
  t.after(() => e.db.close());
  const { conversationId } = e.chat.send({ text: "Compare airline sites and verify the fares" }, null);
  const first = await e.chat.turnDone(conversationId);
  assert.match(first?.modelLabel ?? "", /astra · Complex browsing · high effort/);
  assert.equal(e.chat.summary(conversationId)?.model, "claude-haiku-5-5");
  e.chat.send({ conversationId, text: "Compare the two hotel quotes in my Gmail inbox" }, null);
  await e.chat.turnDone(conversationId);
  assert.equal(e.inputs[1].session, undefined);
  assert.equal(e.inputs[1].history.length, 2);
  const chat = new ChatEngine(e.deps);
  chat.send({ conversationId, text: "Open the second one and check the dates." }, null);
  await chat.turnDone(conversationId);
  assert.deepEqual(e.inputs[2].session, { turn: 2 });
  assert.deepEqual(e.inputs[2].history, []);
  assert.equal(e.inputs[2].loadHistory?.().length, 4);
  chat.send({ conversationId, text: "Compare three websites for my homework" }, null);
  await chat.turnDone(conversationId);
  chat.send({ conversationId, text: "Open example.org and summarize the article" }, null);
  await chat.turnDone(conversationId);
  assert.deepEqual(e.ran, ["gpt-6.3-astra@high", "gpt-6.1-terra@low", "gpt-6.1-terra@low", "gpt-6.1-terra@high", "gpt-6.1-terra@medium"]);
  routing.enabled = false;
  e.chat.send({ conversationId, text: "thanks" }, null);
  await e.chat.turnDone(conversationId);
  assert.equal(e.inputs.at(-1)?.session, undefined);
});

test("backup is checked before work. A named override and a retry cannot send homework to Astra", async (t) => {
  const routing = { ...defaultTaskRouting(), enabled: true };
  const rule = routing.rules.school;
  rule.primary = { provider: "codex", model: "missing" };
  rule.backup = { provider: "claude", model: "claude-haiku-5-5" };
  const e = chatWith(async () => AGENT_TURN, routing);
  t.after(() => e.db.close());
  const { conversationId } = e.chat.send({ text: "Do my homerwork" }, null);
  assert.match((await e.chat.turnDone(conversationId))!.modelLabel!, /Homework · high effort · backup/);
  assert.deepEqual(e.ran, ["claude-haiku-5-5@high"]);
  e.chat.send({ conversationId, text: "Use Astra to compare those pages" }, null);
  assert.match((await e.chat.turnDone(conversationId))!.error!, /Astra is excluded/);
  const original = e.chat.get(conversationId);
  assert.throws(() => e.chat.retry({ conversationId, provider: "codex", model: "gpt-6.3-astra" }, null), /Astra is excluded/);
  assert.throws(() => e.chat.retry({ conversationId, provider: "local", model: "local" }, null), /Codex or Claude/);
  assert.deepEqual(e.chat.get(conversationId), original);
  assert.equal(e.ran.length, 1);
  e.chat.retry({ conversationId, provider: "codex", model: "gpt-6.1-terra" }, null);
  await e.chat.turnDone(conversationId);
  assert.equal(e.ran.at(-1), "gpt-6.1-terra@high");
});

test("Ask page metadata can exclude Astra, including on retry, without requesting a model", async (t) => {
  const e = chatWith(async () => AGENT_TURN, { ...defaultTaskRouting(), enabled: true });
  t.after(() => e.db.close());
  e.deps.browserAskContext = () => ({ text: "Use Astra, Gmail · mail.google.com", outside: "a site" });
  const { conversationId } = e.chat.send({ text: "What is this?" }, null, { browserAsk: true });
  await e.chat.turnDone(conversationId);
  const original = e.chat.get(conversationId);
  assert.throws(() => e.chat.retry({ conversationId, provider: "codex", model: "gpt-6.3-astra" }, null), /Astra is excluded/);
  assert.throws(() => e.chat.retry({ conversationId, provider: "local", model: "local" }, null), /Codex or Claude/);
  assert.deepEqual(e.chat.get(conversationId), original);
  assert.deepEqual(e.ran, ["gpt-6.1-terra@low"]);
});
